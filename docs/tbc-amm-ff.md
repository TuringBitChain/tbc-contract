# TBC AMM FF 开发指南

`TBCAMMFF` 为两种 TBC20 Standard 资产构建 FT/FT 池交易。公开池使用 `apc-contract/pool_ftft.json`，公钥哈希锁池使用 `apc-contract/pool_ftft_hash_lock.json`。两者都使用 236 字节池 Tape，编译时未启用 `--fill`。本地构建、签名和逐输入验证均不广播交易。

## 资产和输入

- 按固定顺序提供 A、B 两笔可信的创世交易，Code 和 Tape 分别在 vout 0 和 1。两种 FT 身份必须不同，Tape 长度相同。各自的扩展数据可以不同。
- 两种授权方式都支持普通 LP 和锁仓 LP。普通 LP 支持 61 到 127 字节的 FT Tape，锁仓 LP 支持 66 到 127 字节。LP 与两个 FT 共用同一长度。锁仓池加池须提供 `lpLockTime`，包括显式的 `0`。
- FT 和 LP 均传 `bigint` 最小单位。矿工费以 satoshi 计，池 Code 固定 1500 satoshi。每组 FT 或 LP 的 Code 和 Tape 分别为 500 和 0 satoshi。
- `funding` 为独立的 P2PKH 资金输入。每个用户资产只使用一个已选 UTXO，分散余额请先整理。每个 FT 或 LP 输入都带签名器和 `ancestors`。后者可为交易数组、按 txid 索引的 Map 或同步查找函数。
- `pool.parentTx` 是当前池交易，`pool.ancestorTx` 是其 vin 0 引用的父交易。池控 A 和 B 固定取同一笔池交易的 vout 2 和 4。两个 `poolFT*` 参数只需提供签名器与祖交易查找器，显式传入的父交易和 vout 也会被核对。

## 建池与首次加池

下例传入真实 FT 创世交易、两笔不同的资金输入、可核验的用户 FT 输入和本地交易缓存。费率只用于示范。应按业务配置费率和按用户确认的价格设置滑点限制。

```ts
import { TBCAMMFF } from 'tbc-contract';
import type {
  TBCAMMAssetInput, TBCAMMSignedInput, TBCAMMSigningIdentity,
} from 'tbc-contract';
import type { Transaction } from 'tbc-lib-js';

async function openPair(
  ftAGenesisTx: Transaction, ftBGenesisTx: Transaction,
  mintFunding: TBCAMMSignedInput, addFunding: TBCAMMSignedInput,
  userFTA: TBCAMMAssetInput, userFTB: TBCAMMAssetInput,
  signer: TBCAMMSigningIdentity, ancestors: Map<string, Transaction>,
  feeAddress: string, lpReceiverAddress: string
) {
  const amm = new TBCAMMFF({
    ftAGenesisTx, ftBGenesisTx, feeAddress,
    lp: { kind: 'plain' }, serviceProviderTag: 'Example',
    lpFeeRate: 25, taxFeeRate: 0, serviceProviderFeeRate: 5, protocolFeeRate: 5,
  });
  const mint = await amm.mintTbcAmmFF({ funding: mintFunding });
  for (const tx of mint.transactions) ancestors.set(tx.id, tx);
  for (const ref of [userFTA, userFTB]) ancestors.set(ref.parentTx.id, ref.parentTx);

  const amounts = { incrementFtARaw: 5_000_000n, incrementFtBRaw: 20_000_000n };
  const quote = amm.quoteAddLP(mint.transaction, amounts);
  const first = await amm.addLP({
    pool: { parentTx: mint.transaction, ancestorTx: mint.source.transaction },
    poolFTA: { signer, ancestors }, poolFTB: { signer, ancestors },
    funding: addFunding, userFTA, userFTB, lpReceiverAddress,
    ...amounts, minLpOutRaw: quote.ftLpIncrementRaw,
    expectedSnapshotHash: quote.snapshotHash,
  });
  ancestors.set(first.txid, first.transaction);
  return { amm, first, ordered: [...mint.transactions, first.transaction] };
}
```

`mintTbcAmmFF` 先生成 Source，再生成 Mint。手动选好建池根输出时可调用 `prepareMintTbcAmmFF` 只构建 Mint。私钥签名器使用包根导出的 `privateKeySigner(key)`。外部签名使用对应的 `prepare*` 方法，在 `signingRequests` 中按 `inputIndex` 区分两侧输入，使用低 S 的 DER 签名加 `0x41`，再调用 `finalize(signatures)`。签名器实现了 `sign` 时也可直接调用准备结果的 `sign()`。

## 公钥哈希锁与签名

省略 `authorization` 或传 `{ kind: 'public' }` 会创建公开池。要限制池操作，建池时设置 `kind: 'controller'` 并提供 **1 到 5 个不同的公钥哈希**。每项是 33 字节压缩公钥的 HASH160，用 40 位十六进制字符串表示。SDK 统一转为小写、检查重复并排序。任意一名成员签名即可授权。建池只需要资金方签名。

```ts
import { TBCAMMFF, privateKeySigner } from 'tbc-contract';
import type { TBCAMMFFConfig, TBCAMMFFAddLPOptions } from 'tbc-contract';
import type { PrivateKey, PublicKey } from 'tbc-lib-js';

function controllerPool(config: TBCAMMFFConfig, members: PublicKey[]) {
  if (members.some(pk => !pk.compressed)) throw new Error('请使用压缩公钥');
  const controllerPubKeyHashes = members.map(pk => pk.toAddress().hashBuffer.toString('hex'));
  return new TBCAMMFF({
    ...config,
    authorization: { kind: 'controller', controllerPubKeyHashes },
  });
}

function addWithController(amm: TBCAMMFF, options: TBCAMMFFAddLPOptions, member: PrivateKey) {
  return amm.addLP({ ...options, controllerSigner: privateKeySigner(member) });
}
```

哈希锁池的 `addLP`、`removeLP`、`swapFTA`、`swapFTB` 及对应的 `prepare*` 方法都需要 `controllerSigner`。公开池应省略该参数。池授权、两侧储备输入和用户资产各自签名，`feeAddress` 只指定收费方。独立的 LP 转账和解锁不花费池输入，无需控制者签名。

使用外部签名时，`controllerSigner` 可只传 `{ publicKey }`。在 `signingRequests` 中，控制者对应 `inputIndex: 0` 和 `role: 'pool-controller'`。用准备时指定的成员密钥签名，再与其他输入签名一起交给 `finalize`。

`TBCAMMFF.fromPool` 从完整 Pool Code 恢复白名单。`amm.readPoolState(parentTx).controllerPubKeyHashes` 返回排序后的列表，公开池返回空数组。白名单参与 Pool Code 哈希，后继池须沿用相同脚本。已有公开池无法通过修改 Tape 标志切换为哈希锁池。

## 恢复、报价与兑换

```ts
import { TBCAMMFF } from 'tbc-contract';
import type { TBCAMMFFOperationOptions, TBCAMMAssetInput } from 'tbc-contract';
import type { Transaction } from 'tbc-lib-js';

async function buyA(
  ftAGenesisTx: Transaction, ftBGenesisTx: Transaction, expectedFeeAddress: string,
  inputs: TBCAMMFFOperationOptions, userFTB: TBCAMMAssetInput, receiverAddress: string,
  inputFtBRaw: bigint, minFtAOutRaw: bigint
) {
  const { parentTx } = inputs.pool;
  const amm = TBCAMMFF.fromPool(parentTx, ftAGenesisTx, ftBGenesisTx, expectedFeeAddress);
  const quote = amm.quoteSwapFTA(parentTx, inputFtBRaw, minFtAOutRaw);
  return amm.swapFTA({
    ...inputs, userFTB, inputFtBRaw, minFtAOutRaw, receiverAddress,
    expectedSnapshotHash: quote.snapshotHash,
  });
}
```

| 操作 | 报价 | 主要参数 |
|---|---|---|
| 加池 `addLP` | `quoteAddLP(tx, budgets)` | 首次提供 `incrementFtARaw` 和 `incrementFtBRaw`。续加可任选一侧或同时限定两侧，支持 `minLpOutRaw`、`maxFtAInRaw`、`maxFtBInRaw` |
| 撤池 `removeLP` | `quoteRemoveLP(tx, burnAmountRaw)` | `userLP`、`burnAmountRaw`、`receiverAddress`、可选 `minFtAOutRaw` 和 `minFtBOutRaw` |
| B 换 A `swapFTA` | `quoteSwapFTA(tx, inputFtBRaw)` | `userFTB`、`inputFtBRaw`、`minFtAOutRaw`、`receiverAddress` |
| A 换 B `swapFTB` | `quoteSwapFTB(tx, inputFtARaw)` | `userFTA`、`inputFtARaw`、`minFtBOutRaw`、`receiverAddress` |

`quoteAddLP(tx, amountA, amountB)` 也支持位置参数。首加的 LP 数量是 `floor(sqrt(A × B))`。续加先按实额预算确定可铸造的最大整份 LP，再分别对实际投入和账面增量向上取整。撤池时两个余额分别按份额向下取整，`ftADecrementRaw` 和 `ftBDecrementRaw` 是实付量。撤出后再按原额加回可能产生账面取整偏差，每一步使用最新的父交易重新报价。

`readPoolState(tx)` 返回账面储备 `ftAAmount`、`ftBAmount` 和实际储备 `actualFtAAmount`、`actualFtBAmount`。兑换的输入必须小于输入侧账面储备。理论输出 `grossOutRaw` 按账面储备计算，用户收到 `outputRaw`。四项费率以基点计，总和小于 10000。总费用和 LP 费用各自向下取整，两者之差支付给收费地址。费用使用换出的 FT，零费用也会保留收费 Code/Tape 对。若 LP 留池费用取整为零，合约的严格差额条件无法满足，SDK 会在签名前拒绝。

通过 `layout.assetOutputs` 按角色查找 `codeVout` 和 `tapeVout`。用户找零角色为 `ft-a-change`、`ft-b-change` 或 `lp-change`。TBC 找零看 `changeVout`，可能不存在。LP 可单独使用 `transferLP` 转账或合并，锁仓 LP 可调用 `unlockLP`。这些方法与 [TBC AMM 的 LP 操作](tbc-amm.md#10-lp-转移合并与解锁) 共用输入和签名规则。

## 链上布局与验证范围

`decodePoolFFTape` 解析 236 字节池 Tape。前缀为 `006a4cdd`，后接 221 字节数据和 `0a || POOLFFTAPE`。数据区前三个 34 字节身份依次为 LP、A、B，三个 8 字节金额依次为 LP 供应和 A、B 账面余额。下表按完整脚本从零开始计数，列出最后 95 字节固定数据 `suffixData`。

| 偏移 | 字节数 | 字段 | 编码 |
|---|---:|---|---|
| 130–161 | 32 | `ftAContractId` | FT A 创世交易 txid，按显示顺序写入 |
| 162–193 | 32 | `ftBContractId` | FT B 创世交易 txid，按显示顺序写入 |
| 194–201 | 8 | `fee_rates` | 依次为 `lpFeeRate`、`taxFeeRate`、`serviceProviderFeeRate`、`protocolFeeRate`，各占两个字节，使用 uint16LE |
| 202–221 | 20 | `feeAddress` | P2PKH 公钥哈希，须与 Code 的 `FeeController` 一致 |
| 222–224 | 3 | `flags` | 依次为 `withSwapHashLock`、`withLpLocktime`、`withLpHashLock`，各用一个字节 `00` 或 `01` |

| 授权 | 普通 LP | 锁仓 LP |
|---|---|---|
| 公开池 | `00 00 00` | `00 01 00` |
| 公钥哈希锁池 | `01 00 01` | `01 01 01` |

SDK 核对两个哈希锁标志与 Code 的授权方式一致，根据中间标志恢复 LP 模板，并核验 LP 身份、A 和 B 的创世交易及收费地址。合约逐字节核对父池和后继池的 95 字节配置。服务商标签保留在 Code 中，支持 UTF-8 文本或 Buffer，默认文本为 `NULL`。

新版合约的 Code 哈希已变化。旧版 179 字节池及其关联 LP 仍需使用原模板，不能通过修改后继 Tape 切换到新版。

合约约束收费控制者和金额关系，四项费率的计算由 SDK 执行。离线验证不检查节点收录、锁是否已成熟或输入是否已花费。调用方应核对预期 Pool Code 哈希、当前 outpoint 和接收人，按父子顺序提交交易，串行更新同一池。运行 `npm run test:tbc-amm-ff` 可执行严格类型检查和离线交易测试。
