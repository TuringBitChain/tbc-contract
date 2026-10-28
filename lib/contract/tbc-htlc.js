"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.SCRIPT_VERSION = void 0;
exports.deployTbcHtlc = deployTbcHtlc;
exports.withdraw = withdraw;
exports.refund = refund;
exports.fillSigDeploy = fillSigDeploy;
exports.fillSigWithdraw = fillSigWithdraw;
exports.fillSigRefund = fillSigRefund;
exports.deployTbcHtlcWithSign = deployTbcHtlcWithSign;
exports.withdrawWithSign = withdrawWithSign;
exports.refundWithSign = refundWithSign;
exports.deployTbcHtlcToken = deployTbcHtlcToken;
exports.fillSigDeployTbcHtlcToken = fillSigDeployTbcHtlcToken;
exports.withdrawTbcHtlcToken = withdrawTbcHtlcToken;
exports.fillSigWithdrawTbcHtlcToken = fillSigWithdrawTbcHtlcToken;
exports.refundTbcHtlcToken = refundTbcHtlcToken;
exports.fillSigRefundTbcHtlcToken = fillSigRefundTbcHtlcToken;
exports.deployTbcHtlcTokenWithSign = deployTbcHtlcTokenWithSign;
exports.withdrawTbcHtlcTokenWithSign = withdrawTbcHtlcTokenWithSign;
exports.refundTbcHtlcTokenWithSign = refundTbcHtlcTokenWithSign;
const tbc = __importStar(require("tbc-lib-js"));
const util_1 = require("../util/common/util");
const ftscript_1 = require("../util/ft/ftscript");
const contractToken_1 = require("../util/common/contractToken");
const tbc20_stablecoin_codec_1 = require("../util/tbc20-stablecoin/tbc20-stablecoin-codec");
/** All deployment functions create v2 HTLCs with a 32-byte preimage. */
exports.SCRIPT_VERSION = 2;
const stableCoin = require("./stableCoin");
const validateSecret = (secret, scriptVersion) => {
    if (scriptVersion !== 1 && scriptVersion !== 2) {
        throw new Error("Invalid HTLC script version");
    }
    if (typeof secret !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(secret)) {
        throw new Error("Invalid secret hex string");
    }
    if (scriptVersion === 2 && secret.length !== 64) {
        throw new Error("Invalid secret length: expected exactly 32 bytes (64 hex characters)");
    }
};
const withdrawUnlock = (sig, publicKey, secret) => new tbc.Script()
    .add(Buffer.from(sig, "hex"))
    .add(Buffer.from(publicKey, "hex"))
    .add(Buffer.from(secret, "hex"))
    .add(tbc.Opcode.OP_TRUE);
const SUPPORTED_FT_CODE_LENGTHS = [
    ftscript_1.FT_V2_CODE_LENGTH,
    ftscript_1.LEGACY_COIN_CODE_LENGTH,
    ftscript_1.FT_V4_CODE_LENGTH,
    ...contractToken_1.modernCodeOffsets.keys(),
];
const validateFtCodeLength = (codeLength) => {
    if (!SUPPORTED_FT_CODE_LENGTHS.includes(codeLength)) {
        throw new Error(`Unsupported FT code length ${codeLength}; expected ${SUPPORTED_FT_CODE_LENGTHS.join(", ")}`);
    }
};
const tokenLockTime = (code, tape) => (0, contractToken_1.tokenKind)(code) === "tbc20-stablecoin"
    ? tbc20_stablecoin_codec_1.TBC20StablecoinCodec.parseTape(tape).lockTime
    : stableCoin.getLockTimeFromTape(tape);
const mergeLockTimes = (a, b) => {
    if (a && b && (a < 500000000) !== (b < 500000000))
        throw new Error("TBC HTLC: cannot combine height and timestamp locks");
    return Math.max(a, b);
};
const tokenUnlockEstimate = (code) => (0, contractToken_1.tokenKind)(code) === "legacy" ? 2000 : 12000;
// Authenticate the Code/Tape pair before allocating balances or binding it to TBC HTLC.
const validateTokenInputs = (utxos, parents) => {
    const identity = Buffer.from(utxos[0].script, "hex").subarray(0, (0, contractToken_1.getFTPartialOffset)(utxos[0].script));
    utxos.forEach((utxo, i) => {
        const parent = parents[i], code = parent?.outputs[utxo.outputIndex], tape = parent?.outputs[utxo.outputIndex + 1];
        if (!code || !tape || parent.hash !== utxo.txId || code.script.toHex() !== utxo.script || code.satoshis !== utxo.satoshis)
            throw new Error("TBC HTLC: token UTXO does not match its parent Code/Tape");
        const prefix = Buffer.from(utxo.script, "hex").subarray(0, (0, contractToken_1.getFTPartialOffset)(utxo.script));
        if (!prefix.equals(identity))
            throw new Error("TBC HTLC: token inputs must have the same identity");
        if (BigInt(utxo.ftBalance) !== (0, util_1.getFtBalanceFromTape)(tape.script.toHex()))
            throw new Error("TBC HTLC: token balance differs from parent Tape");
    });
};
// ==================== TBC HTLC with TBC ====================
function deployTbcHtlc(sender, receiver, hashlock, timelock, amount, utxo) {
    if (!tbc.Address.isValid(sender) || !tbc.Address.isValid(receiver)) {
        throw new Error("Invalid sender or receiver address");
    }
    if (!(0, util_1._isValidSHA256Hash)(hashlock)) {
        throw new Error("Invalid hashlock");
    }
    if (!Number.isInteger(timelock) || timelock <= 0) {
        throw new Error("Invalid timelock");
    }
    const senderPubHash = tbc.Address.fromString(sender).hashBuffer.toString("hex");
    const receiverPubHash = tbc.Address.fromString(receiver).hashBuffer.toString("hex");
    const script = getCode(senderPubHash, receiverPubHash, hashlock, timelock);
    const amountBN = (0, util_1.parseDecimalToBigInt)(amount, 6);
    const tx = new tbc.Transaction();
    tx.from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: script,
        satoshis: Number(amountBN),
    }));
    tx.change(sender);
    tx.fee(80);
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function withdraw(receiver, htlcUtxo) {
    if (!tbc.Address.isValid(receiver)) {
        throw new Error("Invalid receiver address");
    }
    const tx = new tbc.Transaction();
    tx.from(htlcUtxo);
    tx.to(receiver, htlcUtxo.satoshis - 80);
    tx.fee(80);
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function refund(sender, htlcUtxo, timelock) {
    if (!tbc.Address.isValid(sender)) {
        throw new Error("Invalid sender address");
    }
    if (!Number.isInteger(timelock) || timelock <= 0) {
        throw new Error("Invalid timelock");
    }
    const tx = new tbc.Transaction();
    tx.from(htlcUtxo);
    tx.to(sender, htlcUtxo.satoshis - 80);
    tx.fee(80);
    tx.setInputSequence(0, 4294967294);
    tx.setLockTime(timelock);
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function fillSigDeploy(deployTbcHtlcTxRaw, sig, publicKey) {
    if (!(0, util_1._isValidHexString)(deployTbcHtlcTxRaw))
        throw new Error("Invalid deployTbcHtlcTxRaw hex string");
    if (!tbc.PublicKey.isValid(publicKey))
        throw new Error("Invalid PublicKey");
    if (!(0, util_1._isValidHexString)(sig))
        throw new Error("Invalid Signature");
    const tx = new tbc.Transaction(deployTbcHtlcTxRaw);
    const scriptASM = `${sig} ${publicKey}`;
    tx.setInputScript({ inputIndex: 0 }, tbc.Script.fromASM(scriptASM));
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function fillSigWithdraw(withdrawTxRaw, secret, sig, publicKey, scriptVersion = exports.SCRIPT_VERSION) {
    validateSecret(secret, scriptVersion);
    if (!(0, util_1._isValidHexString)(withdrawTxRaw))
        throw new Error("Invalid WithdrawTxRaw hex string");
    if (!tbc.PublicKey.isValid(publicKey))
        throw new Error("Invalid PublicKey");
    if (!(0, util_1._isValidHexString)(sig))
        throw new Error("Invalid Signature");
    const tx = new tbc.Transaction(withdrawTxRaw);
    tx.setInputScript({ inputIndex: 0 }, withdrawUnlock(sig, publicKey, secret));
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function fillSigRefund(refundTxRaw, sig, publicKey) {
    if (!(0, util_1._isValidHexString)(refundTxRaw))
        throw new Error("Invalid RefundTxRaw hex string");
    if (!tbc.PublicKey.isValid(publicKey))
        throw new Error("Invalid PublicKey");
    if (!(0, util_1._isValidHexString)(sig))
        throw new Error("Invalid Signature");
    const tx = new tbc.Transaction(refundTxRaw);
    const scriptASM = `${sig} ${publicKey} 0`;
    tx.setInputScript({ inputIndex: 0 }, tbc.Script.fromASM(scriptASM));
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function getCode(senderPubHash, receiverPubHash, hashlock, timelock) {
    const writer = new tbc.encoding.BufferWriter();
    const timelockHex = writer.writeUInt32LE(timelock).toBuffer().toString("hex");
    const script = tbc.Script.fromASM(`OP_IF OP_SIZE 20 OP_EQUALVERIFY OP_SHA256 ${hashlock} OP_EQUALVERIFY OP_DUP OP_HASH160 ${receiverPubHash} OP_ELSE ${timelockHex} OP_BIN2NUM OP_2 OP_PUSH_META OP_BIN2NUM OP_2DUP OP_GREATERTHAN OP_NOTIF OP_2DUP 0065cd1d OP_GREATERTHANOREQUAL OP_IF 0065cd1d OP_GREATERTHANOREQUAL OP_VERIFY OP_LESSTHANOREQUAL OP_ELSE OP_2DROP OP_DROP OP_TRUE OP_ENDIF OP_ELSE OP_FALSE OP_ENDIF OP_VERIFY OP_6 OP_PUSH_META 24 OP_SPLIT OP_NIP OP_BIN2NUM ffffffff OP_NUMNOTEQUAL OP_VERIFY OP_DUP OP_HASH160 ${senderPubHash} OP_ENDIF OP_EQUALVERIFY OP_CHECKSIG`);
    return script;
}
function deployTbcHtlcWithSign(sender, receiver, hashlock, timelock, amount, utxo, privateKey) {
    if (!tbc.Address.isValid(sender) || !tbc.Address.isValid(receiver)) {
        throw new Error("Invalid sender or receiver address");
    }
    if (!(0, util_1._isValidSHA256Hash)(hashlock)) {
        throw new Error("Invalid hashlock");
    }
    if (!Number.isInteger(timelock) || timelock < 0) {
        throw new Error("Invalid timelock");
    }
    const senderPubHash = tbc.Address.fromString(sender).hashBuffer.toString("hex");
    const receiverPubHash = tbc.Address.fromString(receiver).hashBuffer.toString("hex");
    const script = getCode(senderPubHash, receiverPubHash, hashlock, timelock);
    const amountBN = (0, util_1.parseDecimalToBigInt)(amount, 6);
    const tx = new tbc.Transaction();
    tx.from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: script,
        satoshis: Number(amountBN),
    }));
    tx.change(sender);
    tx.fee(80);
    tx.sign(privateKey);
    const txraw = tx.serialize();
    return txraw;
}
function withdrawWithSign(privateKey, receiver, htlcUtxo, secret, scriptVersion = exports.SCRIPT_VERSION) {
    validateSecret(secret, scriptVersion);
    if (!tbc.Address.isValid(receiver)) {
        throw new Error("Invalid receiver address");
    }
    const tx = new tbc.Transaction();
    tx.from(htlcUtxo);
    tx.to(receiver, htlcUtxo.satoshis - 80);
    tx.fee(80);
    const privateKeyObj = new tbc.PrivateKey(privateKey);
    const publicKey = privateKeyObj.toPublicKey().toHex();
    const sig = tx.getSignature(0, privateKeyObj);
    tx.setInputScript({ inputIndex: 0 }, withdrawUnlock(sig, publicKey, secret));
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function refundWithSign(sender, htlcUtxo, privateKey, timelock) {
    if (!tbc.Address.isValid(sender)) {
        throw new Error("Invalid sender address");
    }
    const tx = new tbc.Transaction();
    tx.from(htlcUtxo);
    tx.to(sender, htlcUtxo.satoshis - 80);
    tx.fee(80);
    tx.setInputSequence(0, 4294967294);
    tx.setLockTime(timelock);
    const privateKeyObj = new tbc.PrivateKey(privateKey);
    const publicKey = privateKeyObj.toPublicKey().toHex();
    const sig = tx.getSignature(0, privateKeyObj);
    const scriptASM = `${sig} ${publicKey} OP_FALSE`;
    tx.setInputScript({ inputIndex: 0 }, tbc.Script.fromASM(scriptASM));
    console.log(tx.verify());
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
// ==================== TBC HTLC with Token (FT / StableCoin / TBC20Standard / TBC20 Stablecoin) ====================
// ========== Non-sign variants (build + fillSig pattern) ==========
// build functions return an unsigned raw tx with all SIGHASH-relevant fields
// frozen (inputs, outputs incl. change, sequences, lockTime). Only input
// scriptSigs are placeholders. fillSig functions slot in the externally-
// computed sigs without touching anything that affects SIGHASH.
function deployTbcHtlcToken(sender, receiver, hashlock, timelock, ftAmount, ftutxos, utxo, preTX, prepreTxData) {
    if (!tbc.Address.isValid(sender) || !tbc.Address.isValid(receiver)) {
        throw new Error("Invalid sender or receiver address");
    }
    if (!(0, util_1._isValidSHA256Hash)(hashlock)) {
        throw new Error("Invalid hashlock");
    }
    if (!Number.isInteger(timelock) || timelock < 0 || timelock > 0xffffffff) {
        throw new Error("Invalid timelock");
    }
    if (!ftutxos || ftutxos.length === 0) {
        throw new Error("ftutxos must be non-empty");
    }
    if (ftutxos.length > 5) {
        throw new Error("ftutxos length must be <= 5");
    }
    if (preTX.length !== ftutxos.length || prepreTxData.length !== ftutxos.length) {
        throw new Error("preTX/prepreTxData length must match ftutxos length");
    }
    const senderPubHash = tbc.Address.fromString(sender).hashBuffer.toString("hex");
    const receiverPubHash = tbc.Address.fromString(receiver).hashBuffer.toString("hex");
    const htlcScript = getCode(senderPubHash, receiverPubHash, hashlock, timelock);
    const htlcHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(htlcScript.toBuffer())).toString("hex");
    validateTokenInputs(ftutxos, preTX);
    const ftCodeLen = ftutxos[0].script.length / 2;
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftutxos[0].script);
    validateFtCodeLength(ftCodeLen);
    const amountbn = (0, util_1.parseDecimalToBigInt)(ftAmount, 6);
    if (amountbn <= 0n) {
        throw new Error("ftAmount must be positive");
    }
    const tapeAmountSetIn = [];
    let tapeAmountSum = 0n;
    for (let i = 0; i < ftutxos.length; i++) {
        tapeAmountSetIn.push(BigInt(ftutxos[i].ftBalance));
        tapeAmountSum += tapeAmountSetIn[i];
    }
    if (amountbn > tapeAmountSum) {
        throw new Error("Insufficient FT balance, please add more FT UTXOs");
    }
    let lockTimeMax = 0;
    if (isCoin) {
        for (let i = 0; i < ftutxos.length; i++) {
            lockTimeMax = mergeLockTimes(lockTimeMax, tokenLockTime(ftutxos[i].script, preTX[i].outputs[ftutxos[i].outputIndex + 1].script));
        }
    }
    const { amountHex, changeHex } = contractToken_1.ContractToken.buildTapeAmount(amountbn, tapeAmountSetIn);
    const ftCodeTemplate = ftutxos[0].script;
    const ftTapeTemplate = preTX[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
    const tx = new tbc.Transaction().from(ftutxos).from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: htlcScript,
        satoshis: 100,
    }));
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftCodeTemplate, htlcHash160),
        satoshis: 500,
    }));
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    if (amountbn < tapeAmountSum) {
        tx.addOutput(new tbc.Transaction.Output({
            script: contractToken_1.ContractToken.buildFTtransferCode(ftCodeTemplate, sender),
            satoshis: 500,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, changeHex),
            satoshis: 0,
        }));
    }
    // Sequences + lockTime must be set BEFORE fee/change so they are frozen
    // in the SIGHASH that the external signer computes against this raw.
    if (isCoin) {
        for (let i = 0; i < ftutxos.length; i++) {
            tx.setInputSequence(i, 4294967294);
        }
        tx.setLockTime(lockTimeMax);
    }
    // Fee accounting: tx.getEstimateSize() does not know the eventual size of
    // token unlock scripts. Reserve more space for modern ancestor proofs.
    tx.change(sender);
    const txSize = tx.getEstimateSize() + ftutxos.reduce((sum, input) => sum + tokenUnlockEstimate(input.script), 0);
    tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
    return tx.uncheckedSerialize();
}
function fillSigDeployTbcHtlcToken(deployRaw, sigs, publicKey, preTX, prepreTxData) {
    if (!(0, util_1._isValidHexString)(deployRaw)) {
        throw new Error("Invalid deployRaw hex string");
    }
    if (!tbc.PublicKey.isValid(publicKey)) {
        throw new Error("Invalid publicKey");
    }
    if (!Array.isArray(sigs) || sigs.some((s) => !(0, util_1._isValidHexString)(s))) {
        throw new Error("Invalid sigs array");
    }
    if (preTX.length === 0 || preTX.length > 5 || preTX.length !== prepreTxData.length) {
        throw new Error("preTX/prepreTxData length mismatch");
    }
    if (sigs.length !== preTX.length + 1) {
        throw new Error(`sigs length must be ${preTX.length + 1} (one per FT input + one TBC fee)`);
    }
    const tx = new tbc.Transaction(deployRaw);
    const ftInputCount = preTX.length;
    if (tx.inputs.length !== ftInputCount + 1) {
        throw new Error("TBC HTLC: input count must match token parents plus one fee input");
    }
    const ftCodeScript = preTX[0].outputs[tx.inputs[0].outputIndex].script.toHex();
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftCodeScript);
    for (let i = 0; i < ftInputCount; i++) {
        tx.setInputScript({ inputIndex: i }, (currentTX) => {
            return contractToken_1.ContractToken.getFTunlock(sigs[i], publicKey, currentTX, preTX[i], prepreTxData[i], i, tx.inputs[i].outputIndex, isCoin);
        });
    }
    // TBC fee input: standard P2PKH
    tx.setInputScript({ inputIndex: ftInputCount }, tbc.Script.fromASM(`${sigs[ftInputCount]} ${publicKey}`));
    return tx.uncheckedSerialize();
}
function withdrawTbcHtlcToken(receiver, htlcUtxo, ftutxo, deployTX, utxo) {
    if (!tbc.Address.isValid(receiver)) {
        throw new Error("Invalid receiver address");
    }
    const ftCodeLen = ftutxo.script.length / 2;
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftutxo.script);
    validateFtCodeLength(ftCodeLen);
    const ftTapeScript = deployTX.outputs[ftutxo.outputIndex + 1].script;
    const ftTapeTemplate = ftTapeScript.toHex();
    const totalAmount = (0, util_1.getFtBalanceFromTape)(ftTapeTemplate);
    if (totalAmount <= 0n) {
        throw new Error("FT tape encodes zero balance");
    }
    const { amountHex } = contractToken_1.ContractToken.buildTapeAmount(totalAmount, [totalAmount], 1);
    const tx = new tbc.Transaction().from(htlcUtxo).from(ftutxo).from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftutxo.script, receiver),
        satoshis: 500,
    }));
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    if (isCoin) {
        tx.setInputSequence(1, 4294967294);
        tx.setLockTime(tokenLockTime(ftutxo.script, ftTapeScript));
    }
    tx.change(receiver);
    const txSize = tx.getEstimateSize() + tokenUnlockEstimate(ftutxo.script) + 1000;
    tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
    return tx.uncheckedSerialize();
}
function fillSigWithdrawTbcHtlcToken(withdrawRaw, sigs, publicKey, secret, deployTX, prepreTxData, scriptVersion = exports.SCRIPT_VERSION) {
    validateSecret(secret, scriptVersion);
    if (!(0, util_1._isValidHexString)(withdrawRaw)) {
        throw new Error("Invalid withdrawRaw hex string");
    }
    if (!tbc.PublicKey.isValid(publicKey)) {
        throw new Error("Invalid publicKey");
    }
    if (!(0, contractToken_1.isTokenProof)(prepreTxData)) {
        throw new Error("Invalid token ancestor proof");
    }
    if (!Array.isArray(sigs) || sigs.length !== 3 || sigs.some((s) => !(0, util_1._isValidHexString)(s))) {
        throw new Error("sigs must be 3 valid hex strings: [TBC HTLC, FTCode, tbcFee]");
    }
    const tx = new tbc.Transaction(withdrawRaw);
    const ftCodeScript = deployTX.outputs[tx.inputs[1].outputIndex].script.toHex();
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftCodeScript);
    const ftVersion = (0, contractToken_1.getFTVersion)(ftCodeScript, isCoin);
    const ftCodeOutputIndex = tx.inputs[1].outputIndex;
    // [0] TBC HTLC unlock
    tx.setInputScript({ inputIndex: 0 }, withdrawUnlock(sigs[0], publicKey, secret));
    // [1] FT Code unlock via getFTunlockSwap (callback to avoid early sig commit)
    tx.setInputScript({ inputIndex: 1 }, (currentTX) => {
        return contractToken_1.ContractToken.getFTunlockSwap(sigs[1], publicKey, currentTX, deployTX, prepreTxData, deployTX, 1, ftCodeOutputIndex, ftVersion, isCoin);
    });
    // [2] TBC fee P2PKH
    tx.setInputScript({ inputIndex: 2 }, tbc.Script.fromASM(`${sigs[2]} ${publicKey}`));
    return tx.uncheckedSerialize();
}
function refundTbcHtlcToken(sender, htlcUtxo, ftutxo, deployTX, utxo, timelock) {
    if (!tbc.Address.isValid(sender)) {
        throw new Error("Invalid sender address");
    }
    if (!Number.isInteger(timelock) || timelock < 0 || timelock > 0xffffffff) {
        throw new Error("Invalid timelock");
    }
    const ftCodeLen = ftutxo.script.length / 2;
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftutxo.script);
    validateFtCodeLength(ftCodeLen);
    const ftTapeScript = deployTX.outputs[ftutxo.outputIndex + 1].script;
    const ftTapeTemplate = ftTapeScript.toHex();
    const totalAmount = (0, util_1.getFtBalanceFromTape)(ftTapeTemplate);
    if (totalAmount <= 0n) {
        throw new Error("FT tape encodes zero balance");
    }
    const { amountHex } = contractToken_1.ContractToken.buildTapeAmount(totalAmount, [totalAmount], 1);
    const tx = new tbc.Transaction().from(htlcUtxo).from(ftutxo).from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftutxo.script, sender),
        satoshis: 500,
    }));
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    tx.setInputSequence(0, 4294967294);
    if (isCoin) {
        tx.setInputSequence(1, 4294967294);
    }
    let txLockTime = timelock;
    if (isCoin) {
        const coinLockTime = tokenLockTime(ftutxo.script, ftTapeScript);
        txLockTime = mergeLockTimes(timelock, coinLockTime);
    }
    tx.setLockTime(txLockTime);
    tx.change(sender);
    const txSize = tx.getEstimateSize() + tokenUnlockEstimate(ftutxo.script) + 1000;
    tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
    return tx.uncheckedSerialize();
}
function fillSigRefundTbcHtlcToken(refundRaw, sigs, publicKey, deployTX, prepreTxData) {
    if (!(0, util_1._isValidHexString)(refundRaw)) {
        throw new Error("Invalid refundRaw hex string");
    }
    if (!tbc.PublicKey.isValid(publicKey)) {
        throw new Error("Invalid publicKey");
    }
    if (!(0, contractToken_1.isTokenProof)(prepreTxData)) {
        throw new Error("Invalid token ancestor proof");
    }
    if (!Array.isArray(sigs) || sigs.length !== 3 || sigs.some((s) => !(0, util_1._isValidHexString)(s))) {
        throw new Error("sigs must be 3 valid hex strings: [TBC HTLC, FTCode, tbcFee]");
    }
    const tx = new tbc.Transaction(refundRaw);
    const ftCodeScript = deployTX.outputs[tx.inputs[1].outputIndex].script.toHex();
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftCodeScript);
    const ftVersion = (0, contractToken_1.getFTVersion)(ftCodeScript, isCoin);
    const ftCodeOutputIndex = tx.inputs[1].outputIndex;
    tx.setInputScript({ inputIndex: 0 }, tbc.Script.fromASM(`${sigs[0]} ${publicKey} OP_FALSE`));
    tx.setInputScript({ inputIndex: 1 }, (currentTX) => {
        return contractToken_1.ContractToken.getFTunlockSwap(sigs[1], publicKey, currentTX, deployTX, prepreTxData, deployTX, 1, ftCodeOutputIndex, ftVersion, isCoin);
    });
    tx.setInputScript({ inputIndex: 2 }, tbc.Script.fromASM(`${sigs[2]} ${publicKey}`));
    return tx.uncheckedSerialize();
}
function deployTbcHtlcTokenWithSign(sender, receiver, hashlock, timelock, ftAmount, ftutxos, utxo, preTX, prepreTxData, privateKey) {
    if (!tbc.Address.isValid(sender) || !tbc.Address.isValid(receiver)) {
        throw new Error("Invalid sender or receiver address");
    }
    if (!(0, util_1._isValidSHA256Hash)(hashlock)) {
        throw new Error("Invalid hashlock");
    }
    if (!Number.isInteger(timelock) || timelock < 0 || timelock > 0xffffffff) {
        throw new Error("Invalid timelock");
    }
    if (!ftutxos || ftutxos.length === 0) {
        throw new Error("ftutxos must be non-empty");
    }
    if (ftutxos.length > 5) {
        throw new Error("ftutxos length must be <= 5");
    }
    if (preTX.length !== ftutxos.length || prepreTxData.length !== ftutxos.length) {
        throw new Error("preTX/prepreTxData length must match ftutxos length");
    }
    const senderPubHash = tbc.Address.fromString(sender).hashBuffer.toString("hex");
    const receiverPubHash = tbc.Address.fromString(receiver).hashBuffer.toString("hex");
    const htlcScript = getCode(senderPubHash, receiverPubHash, hashlock, timelock);
    const htlcHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(htlcScript.toBuffer())).toString("hex");
    validateTokenInputs(ftutxos, preTX);
    const ftCodeLen = ftutxos[0].script.length / 2;
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftutxos[0].script);
    validateFtCodeLength(ftCodeLen);
    const amountbn = (0, util_1.parseDecimalToBigInt)(ftAmount, 6);
    if (amountbn <= 0n) {
        throw new Error("ftAmount must be positive");
    }
    const tapeAmountSetIn = [];
    let tapeAmountSum = 0n;
    for (let i = 0; i < ftutxos.length; i++) {
        tapeAmountSetIn.push(BigInt(ftutxos[i].ftBalance));
        tapeAmountSum += tapeAmountSetIn[i];
    }
    if (amountbn > tapeAmountSum) {
        throw new Error("Insufficient FT balance, please add more FT UTXOs");
    }
    let lockTimeMax = 0;
    if (isCoin) {
        for (let i = 0; i < ftutxos.length; i++) {
            lockTimeMax = mergeLockTimes(lockTimeMax, tokenLockTime(ftutxos[i].script, preTX[i].outputs[ftutxos[i].outputIndex + 1].script));
        }
    }
    const { amountHex, changeHex } = contractToken_1.ContractToken.buildTapeAmount(amountbn, tapeAmountSetIn);
    const ftCodeTemplate = ftutxos[0].script;
    const ftTapeTemplate = preTX[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
    const tx = new tbc.Transaction().from(ftutxos).from(utxo);
    // [0] TBC HTLC output
    tx.addOutput(new tbc.Transaction.Output({
        script: htlcScript,
        satoshis: 100,
    }));
    // [1] FT Code with destination = hash160(sha256(htlcScript))
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftCodeTemplate, htlcHash160),
        satoshis: 500,
    }));
    // [2] FT Tape with locked amount
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    // [3,4] FT change Code+Tape back to sender (if any)
    if (amountbn < tapeAmountSum) {
        tx.addOutput(new tbc.Transaction.Output({
            script: contractToken_1.ContractToken.buildFTtransferCode(ftCodeTemplate, sender),
            satoshis: 500,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, changeHex),
            satoshis: 0,
        }));
    }
    tx.feePerKb(80);
    tx.change(sender);
    // setInputSequence + setLockTime for stableCoin before signing
    if (isCoin) {
        for (let i = 0; i < ftutxos.length; i++) {
            tx.setInputSequence(i, 4294967294);
        }
        tx.setLockTime(lockTimeMax);
    }
    const privateKeyObj = new tbc.PrivateKey(privateKey);
    const publicKey = privateKeyObj.toPublicKey().toHex();
    for (let i = 0; i < ftutxos.length; i++) {
        tx.setInputScript({ inputIndex: i }, (currentTX) => {
            const sig = currentTX.getSignature(i, privateKeyObj);
            return contractToken_1.ContractToken.getFTunlock(sig, publicKey, currentTX, preTX[i], prepreTxData[i], i, ftutxos[i].outputIndex, isCoin);
        });
    }
    tx.sign(privateKeyObj);
    tx.seal();
    console.log("deployTbcHtlcTokenWithSign fee:", tx.getFee(), "sat, size:", tx.toBuffer().length, "bytes");
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function withdrawTbcHtlcTokenWithSign(privateKey, receiver, htlcUtxo, ftutxo, deployTX, prepreTxData, utxo, secret, scriptVersion = exports.SCRIPT_VERSION) {
    validateSecret(secret, scriptVersion);
    if (!tbc.Address.isValid(receiver)) {
        throw new Error("Invalid receiver address");
    }
    if (!(0, contractToken_1.isTokenProof)(prepreTxData)) {
        throw new Error("Invalid token ancestor proof");
    }
    const ftCodeLen = ftutxo.script.length / 2;
    const ftCodeScript = deployTX.outputs[ftutxo.outputIndex].script.toHex();
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftCodeScript);
    const ftVersion = (0, contractToken_1.getFTVersion)(ftCodeScript, isCoin);
    validateFtCodeLength(ftCodeLen);
    const ftTapeScript = deployTX.outputs[ftutxo.outputIndex + 1].script;
    const ftTapeTemplate = ftTapeScript.toHex();
    const totalAmount = (0, util_1.getFtBalanceFromTape)(ftTapeTemplate);
    if (totalAmount <= 0n) {
        throw new Error("FT tape encodes zero balance");
    }
    const { amountHex } = contractToken_1.ContractToken.buildTapeAmount(totalAmount, [totalAmount], 1);
    const tx = new tbc.Transaction().from(htlcUtxo).from(ftutxo).from(utxo);
    // [0] Receiver FT Code
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftutxo.script, receiver),
        satoshis: 500,
    }));
    // [1] Receiver FT Tape
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    tx.feePerKb(80);
    tx.change(receiver);
    let lockTimeMax = 0;
    if (isCoin) {
        tx.setInputSequence(1, 4294967294);
        lockTimeMax = tokenLockTime(ftutxo.script, ftTapeScript);
        tx.setLockTime(lockTimeMax);
    }
    const privateKeyObj = new tbc.PrivateKey(privateKey);
    const publicKey = privateKeyObj.toPublicKey().toHex();
    // [0] TBC HTLC unlock: <sig> <pubKey> <secret> OP_TRUE — callback so sig
    // commits to the final tx state (after tx.change recomputes and tx.sign
    // fills the P2PKH input). See TBCLOP.matchOrder for the same pattern.
    tx.setInputScript({ inputIndex: 0 }, (currentTX) => {
        const sig = currentTX.getSignature(0, privateKeyObj);
        return withdrawUnlock(sig, publicKey, secret);
    });
    // [1] FT Code unlock via getFTunlockSwap
    tx.setInputScript({ inputIndex: 1 }, (currentTX) => {
        const sig = currentTX.getSignature(1, privateKeyObj);
        return contractToken_1.ContractToken.getFTunlockSwap(sig, publicKey, currentTX, deployTX, prepreTxData, deployTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
    });
    tx.sign(privateKeyObj);
    tx.seal();
    console.log("withdrawTbcHtlcTokenWithSign fee:", tx.getFee(), "sat, size:", tx.toBuffer().length, "bytes");
    // console.log(tx.verify());
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
function refundTbcHtlcTokenWithSign(privateKey, sender, htlcUtxo, ftutxo, deployTX, prepreTxData, utxo, timelock) {
    if (!tbc.Address.isValid(sender)) {
        throw new Error("Invalid sender address");
    }
    if (!Number.isInteger(timelock) || timelock < 0 || timelock > 0xffffffff) {
        throw new Error("Invalid timelock");
    }
    if (!(0, contractToken_1.isTokenProof)(prepreTxData)) {
        throw new Error("Invalid token ancestor proof");
    }
    const ftCodeLen = ftutxo.script.length / 2;
    const ftCodeScript = deployTX.outputs[ftutxo.outputIndex].script.toHex();
    const isCoin = (0, contractToken_1.isCoinCodeScript)(ftCodeScript);
    const ftVersion = (0, contractToken_1.getFTVersion)(ftCodeScript, isCoin);
    validateFtCodeLength(ftCodeLen);
    const ftTapeScript = deployTX.outputs[ftutxo.outputIndex + 1].script;
    const ftTapeTemplate = ftTapeScript.toHex();
    const totalAmount = (0, util_1.getFtBalanceFromTape)(ftTapeTemplate);
    if (totalAmount <= 0n) {
        throw new Error("FT tape encodes zero balance");
    }
    const { amountHex } = contractToken_1.ContractToken.buildTapeAmount(totalAmount, [totalAmount], 1);
    const tx = new tbc.Transaction().from(htlcUtxo).from(ftutxo).from(utxo);
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferCode(ftutxo.script, sender),
        satoshis: 500,
    }));
    tx.addOutput(new tbc.Transaction.Output({
        script: contractToken_1.ContractToken.buildFTtransferTape(ftTapeTemplate, amountHex),
        satoshis: 0,
    }));
    tx.feePerKb(80);
    tx.change(sender);
    // Sequence: TBC HTLC input must be != 0xFFFFFFFF (htlc OP_ELSE branch enforces),
    // and stableCoin FT Code input also needs 0xFFFFFFFE.
    tx.setInputSequence(0, 4294967294);
    if (isCoin) {
        tx.setInputSequence(1, 4294967294);
    }
    let txLockTime = timelock;
    if (isCoin) {
        const coinLockTime = tokenLockTime(ftutxo.script, ftTapeScript);
        txLockTime = mergeLockTimes(timelock, coinLockTime);
    }
    tx.setLockTime(txLockTime);
    const privateKeyObj = new tbc.PrivateKey(privateKey);
    const publicKey = privateKeyObj.toPublicKey().toHex();
    // [0] TBC HTLC unlock: <sig> <pubKey> OP_FALSE — callback so sig commits to
    // the final tx state (matchOrder pattern).
    tx.setInputScript({ inputIndex: 0 }, (currentTX) => {
        const sig = currentTX.getSignature(0, privateKeyObj);
        return tbc.Script.fromASM(`${sig} ${publicKey} OP_FALSE`);
    });
    // [1] FT Code unlock via getFTunlockSwap
    tx.setInputScript({ inputIndex: 1 }, (currentTX) => {
        const sig = currentTX.getSignature(1, privateKeyObj);
        return contractToken_1.ContractToken.getFTunlockSwap(sig, publicKey, currentTX, deployTX, prepreTxData, deployTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
    });
    tx.sign(privateKeyObj);
    tx.seal();
    console.log("refundTbcHtlcTokenWithSign fee:", tx.getFee(), "sat, size:", tx.toBuffer().length, "bytes");
    const txraw = tx.uncheckedSerialize();
    return txraw;
}
