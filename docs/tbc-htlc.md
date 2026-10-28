# TBC HTLC

TBC HTLC 支持 TBC、FT、StableCoin、TBC20 Standard 和 TBC20 Stablecoin。`deployTbcHtlcToken`、`withdrawTbcHtlcToken`、`refundTbcHtlcToken` 的外部签名接口与 `WithSign` 接口均自动识别代币脚本。

`prepreTxData` 的类型为 `TBCHTLCTokenProof`：旧版 FT / StableCoin 继续传 `API.fetchFtPrePreTxData` 返回的 hex；TBC20 Standard / TBC20 Stablecoin 必须传真实祖先交易，可以使用交易数组、以 txid 为键的 `ReadonlyMap`，或同步解析函数 `(txid) => Transaction | undefined`。部署时每个代币输入对应一份证明；领取、退款时传入部署交易所引用的代币父交易。数组、Map 和解析函数必须覆盖对应 Tape 中非零金额槽位所引用的祖先交易。

`ftAmount` 保留现有的固定六位小数换算：`"1"` 表示 `1_000_000` 个代币最小单位。代币自身 decimal 不会被自动读取；对其他精度的代币，请先将目标最小单位数量用字符串换算成六位小数参数。部署支持最多 5 个同种代币输入，加 1 个手续费输入。TBC20 Stablecoin 会保留 Tape 中的锁定时间，领取时设置相应的 nLockTime 和 sequence，退款时取 TBC20 Stablecoin 与 TBC HTLC 锁定时间的较大值；非零高度锁与时间戳锁不能混合。

所有部署接口现在生成 **v2 脚本**（`TBCHTLC.SCRIPT_VERSION === 2`），原生 TBC 与代币部署的 0 号输出均在领取分支开头执行 `OP_SIZE 20 OP_EQUALVERIFY`，要求原像恰好 32 字节。ASM 中 `20` 是十六进制 `0x20`，序列化为 `82 01 20 88`，增加 4 字节。退款分支和解锁栈格式不变。

四个接收 `secret` 的接口（`fillSigWithdraw`、`withdrawWithSign`、`fillSigWithdrawTbcHtlcToken`、`withdrawTbcHtlcTokenWithSign`）默认要求 64 个十六进制字符，不带 `0x`，支持大小写。哈希锁仍为原像字节的 SHA256；部署时只有哈希，无法检查未公开的原像长度。

已有链上输出不会升级。处理已部署的 v1 HTLC 时，仍使用真实旧 UTXO 的脚本签名；上述四个领取接口可在最后显式传 `scriptVersion = 1`，兼容历史非 32 字节原像（仍须为完整字节的 hex）。退款接口原样兼容。新部署没有 v1 选项；即使领取时传 1，也不能绕过 v2 锁定脚本的长度检查。应用应记录部署版本；旧脚本以 `OP_IF OP_SHA256` 开头，v2 以 `OP_IF OP_SIZE 20 OP_EQUALVERIFY OP_SHA256` 开头。

跨链对端也必须要求恰好 32 字节，并协调上线；仅修改 TBC 一侧不能保证两个方向的原像规则一致。

下面展示 TBC20 Standard 与 TBC20 Stablecoin 祖交易证明的准备方式；后面的完整示例使用 FT 证明。

```ts
import { API, TBCHTLC, TBCHTLCTokenProof, buildUTXO } from "tbc-contract";
import * as tbc from "tbc-lib-js";

// 读取真实祖先交易；多带不参与代币金额的手续费祖先也是允许的。
async function modernProof(parent: tbc.Transaction, network: string): Promise<TBCHTLCTokenProof> {
  const ids = [...new Set(parent.inputs.map(input => input.prevTxId.toString("hex")))];
  return Promise.all(ids.map(id => API.fetchTXraw(id, network)));
}

// ftutxos 为待锁定的代币 UTXO，ftBalance 使用最小单位；feeUTXO 为 TBC 手续费 UTXO。
const preTXs = await Promise.all(ftutxos.map(input => API.fetchTXraw(input.txId, network)));
const proofs = await Promise.all(preTXs.map(parent => modernProof(parent, network)));
const raw = TBCHTLC.deployTbcHtlcTokenWithSign(
  sender, receiver, hashlock, timelock, "1", ftutxos, feeUTXO,
  preTXs, proofs, senderPrivateKey.toString(),
);

// 部署交易输出：0 = TBC HTLC，1 = Code，2 = Tape。
const deployTX = new tbc.Transaction(raw);
const withdrawRaw = TBCHTLC.withdrawTbcHtlcTokenWithSign(
  receiverPrivateKey.toString(), receiver,
  buildUTXO(deployTX, 0), buildUTXO(deployTX, 1, true), deployTX,
  preTXs, receiverFeeUTXO, secret,
);
// 外部签名时，fillSigDeployTbcHtlcToken 接收同一个 proofs；
// fillSigWithdrawTbcHtlcToken / fillSigRefundTbcHtlcToken 接收同一个 preTXs。
```

```ts
import * as tbc from "tbc-lib-js";
import * as crypto from "crypto";
import {
  API,
  TBCHTLC,
  FT,
  parseDecimalToBigInt,
} from "tbc-contract";

const network = "testnet";
const privateKey_sender = tbc.PrivateKey.fromString(""); // 发送方私钥
const addressSender = tbc.Address.fromPrivateKey(privateKey_sender).toString();

const privateKey_receiver = tbc.PrivateKey.fromString(""); // 接收方私钥
const addressReceiver = tbc.Address.fromPrivateKey(privateKey_receiver).toString();

// 生成 secret 和 hashlock
const secret = crypto.randomBytes(32).toString("hex"); // 随机生成 32 字节原像
const hashlock = crypto.createHash("sha256")
  .update(Buffer.from(secret, "hex"))
  .digest("hex"); // SHA256(secret)

const timelock = 1774427165; // 时间锁（unix时间），超过该时间后发送方可退款
const amount = 0.001; // 锁定金额（TBC），精度 6 位
const fee = 0.001; // 交易gas手续费
async function main() {
  try {
    // ==================== 带私钥签名的用法 ====================

    // deployTbcHtlc（部署 TBC HTLC 合约）
    // 发送方创建一个 TBC HTLC 合约，将资金锁定在合约中。
    // 接收方需提供 secret 原像才能提取；超过 timelock 后发送方可退款。
    {
      const utxo = await API.fetchUTXO(privateKey_sender, amount + fee, network);
      const deployTXRaw = TBCHTLC.deployTbcHtlcWithSign(
        addressSender,                  // 发送方地址
        addressReceiver,                // 接收方地址
        hashlock,                       // SHA256 哈希锁
        timelock,                       // 时间锁（unix时间戳）
        amount,                         // 锁定金额
        utxo,                           // UTXO
        privateKey_sender.toString(),   // 发送方私钥
      );
      const txid = await API.broadcastTXraw(deployTXRaw, network);
      console.log("TBC HTLC 合约部署成功，TXID:", txid);
      // 记录 txid 和 secret，后续 withdraw 或 refund 需要用到
    }

    // Withdraw（接收方提取资金）
    // 接收方使用 secret 原像解锁 TBC HTLC 合约，提取资金。
    // 必须在 timelock 到期之前完成。
    {
      const htlcTxid = ""; // deployTbcHtlc 返回的 txid
      const outputIndex = 0;
      // 从链上获取 TBC HTLC 交易，构造 UTXO
      const htlcTX = await API.fetchTXraw(htlcTxid, network);
      const htlcUtxo = {
        txId: htlcTxid,
        outputIndex: outputIndex,
        script: htlcTX.outputs[outputIndex].script.toHex(),
        satoshis: htlcTX.outputs[outputIndex].satoshis,
      };
      const withdrawTXRaw = TBCHTLC.withdrawWithSign(
        privateKey_receiver.toString(), // 接收方私钥
        addressReceiver,                // 接收方地址
        htlcUtxo,                       // TBC HTLC 合约 UTXO
        secret,                         // 原像（preimage）
      );
      const txid = await API.broadcastTXraw(withdrawTXRaw, network);
      console.log("提取成功，TXID:", txid);
    }

    // Refund（发送方退款）
    // 超过 timelock（unix时间戳）之后，发送方可以将锁定的资金退回。
    {
      const htlcTxid = ""; // deployTbcHtlc 返回的 txid
      const outputIndex = 0;
      const htlcTX = await API.fetchTXraw(htlcTxid, network);
      const htlcUtxo = {
        txId: htlcTxid,
        outputIndex: outputIndex,
        script: htlcTX.outputs[outputIndex].script.toHex(),
        satoshis: htlcTX.outputs[outputIndex].satoshis,
      };
      const refundTXRaw = TBCHTLC.refundWithSign(
        addressSender,                  // 发送方地址
        htlcUtxo,                       // TBC HTLC 合约 UTXO
        privateKey_sender.toString(),   // 发送方私钥
        timelock,                       // 时间锁（需与部署时一致）
      );
      const txid = await API.broadcastTXraw(refundTXRaw, network);
      console.log("退款成功，TXID:", txid);
    }

    // ==================== 不带私钥签名的用法（前端构建交易钱包签名场景） ====================

    // deployTbcHtlc（部署 TBC HTLC 合约，不签名）
    // 返回未签名的交易原文，需调用 fillSigDeploy 填入签名后再广播。
    {
      const utxo = await API.fetchUTXO(privateKey_sender, amount + fee, network);
      const deployTXRaw = TBCHTLC.deployTbcHtlc(
        addressSender,
        addressReceiver,
        hashlock,
        timelock,
        amount,
        utxo,
      );
      const sig = ""; // 前端对交易签名后获得
      const publicKey = privateKey_sender.toPublicKey().toHex();
      const signedTXRaw = TBCHTLC.fillSigDeploy(deployTXRaw, sig, publicKey);
      const txid = await API.broadcastTXraw(signedTXRaw, network);
      console.log("TBC HTLC 合约部署成功，TXID:", txid);
    }

    // Withdraw（接收方提取，不签名）
    {
      const htlcTxid = "";
      const outputIndex = 0;
      const htlcTX = await API.fetchTXraw(htlcTxid, network);
      const htlcUtxo = {
        txId: htlcTxid,
        outputIndex: outputIndex,
        script: htlcTX.outputs[outputIndex].script.toHex(),
        satoshis: htlcTX.outputs[outputIndex].satoshis,
      };
      const withdrawTXRaw = TBCHTLC.withdraw(addressReceiver, htlcUtxo);
      const sig = "";
      const publicKey = privateKey_receiver.toPublicKey().toHex();
      const signedTXRaw = TBCHTLC.fillSigWithdraw(withdrawTXRaw, secret, sig, publicKey);
      const txid = await API.broadcastTXraw(signedTXRaw, network);
      console.log("提取成功，TXID:", txid);
    }

    // Refund（发送方退款，不签名）
    {
      const htlcTxid = "";
      const outputIndex = 0;
      const htlcTX = await API.fetchTXraw(htlcTxid, network);
      const htlcUtxo = {
        txId: htlcTxid,
        outputIndex: outputIndex,
        script: htlcTX.outputs[outputIndex].script.toHex(),
        satoshis: htlcTX.outputs[outputIndex].satoshis,
      };
      const refundTXRaw = TBCHTLC.refund(addressSender, htlcUtxo, timelock);
      const sig = "";
      const publicKey = privateKey_sender.toPublicKey().toHex();
      const signedTXRaw = TBCHTLC.fillSigRefund(refundTXRaw, sig, publicKey);
      const txid = await API.broadcastTXraw(signedTXRaw, network);
      console.log("退款成功，TXID:", txid);
    }


    // ==================== Token 版 TBC HTLC（FT / StableCoin） ====================

    const tokenContractTxid = ""; // FT 或 StableCoin 合约 txid
    const tokenAmount = "1000"; // 锁定 token 数量，建议大数使用 string
    const tokenFee = 0.01; // Token TBC HTLC 需要额外 TBC UTXO 支付手续费

    // deployTbcHtlcToken（部署 Token TBC HTLC，带私钥签名）
    // 输出结构：0 为 TBC HTLC 脚本，1 为锁到 TBC HTLC hash160 的 FT Code，2 为对应 FT Tape。
    {
      const Token = new FT(tokenContractTxid);
      const tokenInfo = await API.fetchFtInfo(Token.contractTxid, network);
      Token.initialize(tokenInfo);

      const ftAmountBN = parseDecimalToBigInt(tokenAmount, Token.decimal);
      const ftCodeScript = FT.buildFTtransferCode(Token.codeScript, addressSender)
        .toBuffer()
        .toString("hex");
      const ftutxos = await API.fetchFtUTXOs(
        Token.contractTxid,
        addressSender,
        ftCodeScript,
        network,
        ftAmountBN,
      );
      const preTXs: tbc.Transaction[] = [];
      const prepreTxDatas: string[] = [];
      for (let i = 0; i < ftutxos.length; i++) {
        preTXs.push(await API.fetchTXraw(ftutxos[i].txId, network));
        prepreTxDatas.push(
          await API.fetchFtPrePreTxData(preTXs[i], ftutxos[i].outputIndex, network),
        );
      }

      const utxo = await API.fetchUTXO(privateKey_sender, tokenFee, network);
      const deployTokenTXRaw = TBCHTLC.deployTbcHtlcTokenWithSign(
        addressSender,
        addressReceiver,
        hashlock,
        timelock,
        tokenAmount,
        ftutxos,
        utxo,
        preTXs,
        prepreTxDatas,
        privateKey_sender.toString(),
      );
      const txid = await API.broadcastTXraw(deployTokenTXRaw, network);
      console.log("Token TBC HTLC 合约部署成功，TXID:", txid);
    }

    // withdrawTbcHtlcToken（接收方提取 Token，带私钥签名）
    {
      const deployTokenTxid = ""; // deployTbcHtlcToken 返回的 txid
      const deployTX = await API.fetchTXraw(deployTokenTxid, network);
      const htlcUtxo = {
        txId: deployTokenTxid,
        outputIndex: 0,
        script: deployTX.outputs[0].script.toHex(),
        satoshis: deployTX.outputs[0].satoshis,
      };
      const ftutxo = {
        txId: deployTokenTxid,
        outputIndex: 1,
        script: deployTX.outputs[1].script.toHex(),
        satoshis: deployTX.outputs[1].satoshis,
      };
      const prepreTxData = await API.fetchFtPrePreTxData(
        deployTX,
        ftutxo.outputIndex,
        network,
      );
      const utxo = await API.fetchUTXO(privateKey_receiver, tokenFee, network);
      const withdrawTokenTXRaw = TBCHTLC.withdrawTbcHtlcTokenWithSign(
        privateKey_receiver.toString(),
        addressReceiver,
        htlcUtxo,
        ftutxo,
        deployTX,
        prepreTxData,
        utxo,
        secret,
      );
      const txid = await API.broadcastTXraw(withdrawTokenTXRaw, network);
      console.log("Token 提取成功，TXID:", txid);
    }

    // refundTbcHtlcToken（发送方取回 Token，带私钥签名）
    // 超过 timelock 后可执行；StableCoin 会同时满足自身 lockTime。
    {
      const deployTokenTxid = ""; // deployTbcHtlcToken 返回的 txid
      const deployTX = await API.fetchTXraw(deployTokenTxid, network);
      const htlcUtxo = {
        txId: deployTokenTxid,
        outputIndex: 0,
        script: deployTX.outputs[0].script.toHex(),
        satoshis: deployTX.outputs[0].satoshis,
      };
      const ftutxo = {
        txId: deployTokenTxid,
        outputIndex: 1,
        script: deployTX.outputs[1].script.toHex(),
        satoshis: deployTX.outputs[1].satoshis,
      };
      const prepreTxData = await API.fetchFtPrePreTxData(
        deployTX,
        ftutxo.outputIndex,
        network,
      );
      const utxo = await API.fetchUTXO(privateKey_sender, tokenFee, network);
      const refundTokenTXRaw = TBCHTLC.refundTbcHtlcTokenWithSign(
        privateKey_sender.toString(),
        addressSender,
        htlcUtxo,
        ftutxo,
        deployTX,
        prepreTxData,
        utxo,
        timelock,
      );
      const txid = await API.broadcastTXraw(refundTokenTXRaw, network);
      console.log("Token 退款成功，TXID:", txid);
    }

    // Token 版不带私钥签名的用法（前端构建交易、钱包外部签名场景）
    // sigs 顺序：deploy 为 [每个 FT 输入签名..., 手续费 UTXO 签名]；withdraw/refund 为 [TBC HTLC 签名, FT Code 签名, 手续费 UTXO 签名]。
    {
      const Token = new FT(tokenContractTxid);
      const tokenInfo = await API.fetchFtInfo(Token.contractTxid, network);
      Token.initialize(tokenInfo);
      const ftAmountBN = parseDecimalToBigInt(tokenAmount, Token.decimal);
      const ftCodeScript = FT.buildFTtransferCode(Token.codeScript, addressSender)
        .toBuffer()
        .toString("hex");
      const ftutxos = await API.fetchFtUTXOs(
        Token.contractTxid,
        addressSender,
        ftCodeScript,
        network,
        ftAmountBN,
      );
      const preTXs: tbc.Transaction[] = [];
      const prepreTxDatas: string[] = [];
      for (let i = 0; i < ftutxos.length; i++) {
        preTXs.push(await API.fetchTXraw(ftutxos[i].txId, network));
        prepreTxDatas.push(
          await API.fetchFtPrePreTxData(preTXs[i], ftutxos[i].outputIndex, network),
        );
      }

      const utxo = await API.fetchUTXO(privateKey_sender, tokenFee, network);
      const deployRaw = TBCHTLC.deployTbcHtlcToken(
        addressSender,
        addressReceiver,
        hashlock,
        timelock,
        tokenAmount,
        ftutxos,
        utxo,
        preTXs,
        prepreTxDatas,
      );
      const deploySigs: string[] = []; // 外部钱包按输入顺序签名后填入
      const deployPublicKey = privateKey_sender.toPublicKey().toHex();
      const signedDeployRaw = TBCHTLC.fillSigDeployTbcHtlcToken(
        deployRaw,
        deploySigs,
        deployPublicKey,
        preTXs,
        prepreTxDatas,
      );
      console.log("Token TBC HTLC 已填入部署签名:", signedDeployRaw);
    }

    // Token withdraw/refund 不带私钥签名时，先构建 raw，再用 fillSig* 填入外部签名。
    {
      const deployTokenTxid = "";
      const deployTX = await API.fetchTXraw(deployTokenTxid, network);
      const htlcUtxo = {
        txId: deployTokenTxid,
        outputIndex: 0,
        script: deployTX.outputs[0].script.toHex(),
        satoshis: deployTX.outputs[0].satoshis,
      };
      const ftutxo = {
        txId: deployTokenTxid,
        outputIndex: 1,
        script: deployTX.outputs[1].script.toHex(),
        satoshis: deployTX.outputs[1].satoshis,
      };
      const prepreTxData = await API.fetchFtPrePreTxData(
        deployTX,
        ftutxo.outputIndex,
        network,
      );

      const receiverFeeUtxo = await API.fetchUTXO(privateKey_receiver, tokenFee, network);
      const withdrawRaw = TBCHTLC.withdrawTbcHtlcToken(
        addressReceiver,
        htlcUtxo,
        ftutxo,
        deployTX,
        receiverFeeUtxo,
      );
      const withdrawSigs: string[] = []; // [TBC HTLC, FTCode, tbcFee]
      const receiverPublicKey = privateKey_receiver.toPublicKey().toHex();
      const signedWithdrawRaw = TBCHTLC.fillSigWithdrawTbcHtlcToken(
        withdrawRaw,
        withdrawSigs,
        receiverPublicKey,
        secret,
        deployTX,
        prepreTxData,
      );
      console.log("Token TBC HTLC 已填入提取签名:", signedWithdrawRaw);

      const senderFeeUtxo = await API.fetchUTXO(privateKey_sender, tokenFee, network);
      const refundRaw = TBCHTLC.refundTbcHtlcToken(
        addressSender,
        htlcUtxo,
        ftutxo,
        deployTX,
        senderFeeUtxo,
        timelock,
      );
      const refundSigs: string[] = []; // [TBC HTLC, FTCode, tbcFee]
      const senderPublicKey = privateKey_sender.toPublicKey().toHex();
      const signedRefundRaw = TBCHTLC.fillSigRefundTbcHtlcToken(
        refundRaw,
        refundSigs,
        senderPublicKey,
        deployTX,
        prepreTxData,
      );
      console.log("Token TBC HTLC 已填入退款签名:", signedRefundRaw);
    }

  } catch (error: any) {
    console.error("Error:", error);
  }
}

main();
```
