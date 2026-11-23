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
const tbc = __importStar(require("tbc-lib-js"));
const tbc_lop_unlock_1 = require("../util/tbc-lop/tbc-lop-unlock");
const util_1 = require("../util/common/util");
const token_1 = require("../util/tbc-lop/token");
const order_template_1 = require("../util/tbc-lop/order-template");
const tbc20_stablecoin_codec_1 = require("../util/tbc20-stablecoin/tbc20-stablecoin-codec");
const API = require("../api/api");
const stableCoin = require("./stableCoin");
const partialSha256 = require("tbc-lib-js/lib/util/partial-sha256");
const BN = tbc.crypto.BN;
const zeroFtTapeAmount = "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
const utxoFee = 0.01;
const MAX_ORDER_INPUTS = 10;
const MAX_FT_INPUTS = 5;
const tokenUnlockEstimate = (code) => (0, token_1.tokenKind)(code) === "legacy" ? 2000 : 12000;
const validateSellOrderInputCount = (utxoCount) => {
    if (utxoCount > MAX_ORDER_INPUTS) {
        throw new Error(`Sell order UTXO count must not exceed ${MAX_ORDER_INPUTS}`);
    }
};
const validateBuyOrderInputCount = (utxoCount, ftUtxoCount) => {
    if (ftUtxoCount > MAX_FT_INPUTS) {
        throw new Error(`Buy order FT UTXO count must not exceed ${MAX_FT_INPUTS}`);
    }
    if (utxoCount + ftUtxoCount > MAX_ORDER_INPUTS) {
        throw new Error(`Buy order total input count must not exceed ${MAX_ORDER_INPUTS}`);
    }
};
const getCoinInputLockTime = (context) => {
    const tapeOutput = context.preTX?.outputs[context.preTxVout + 1];
    if (!tapeOutput) {
        throw new Error(`Missing StableCoin Tape output for input ${context.inputIndex}`);
    }
    return (0, token_1.tokenKind)(context.preTX.outputs[context.preTxVout].script.toHex()) === "tbc20-stablecoin"
        ? tbc20_stablecoin_codec_1.TBC20StablecoinCodec.parseTape(tapeOutput.script).lockTime
        : stableCoin.getLockTimeFromTape(tapeOutput.script);
};
const applyCoinInputLockTimes = (tx, contexts) => {
    const hasModernInput = contexts.some(context => (0, token_1.tokenKind)(context.preTX.outputs[context.preTxVout].script.toHex()) !== "legacy");
    if (hasModernInput && tx.inputs.length > 6)
        throw new Error("TBC LOP: TBC20Standard transactions must have at most six inputs to remain spendable");
    let hasCoinInput = false;
    let lockTimeMax = tx.nLockTime;
    for (const context of contexts) {
        if (!context.isCoin)
            continue;
        hasCoinInput = true;
        tx.setInputSequence(context.inputIndex, 4294967294);
        const required = getCoinInputLockTime(context);
        if (required && lockTimeMax && (required < 500000000) !== (lockTimeMax < 500000000))
            throw new Error("TBC LOP: cannot combine height and timestamp locks");
        lockTimeMax = Math.max(lockTimeMax, required);
    }
    if (hasCoinInput)
        tx.setLockTime(lockTimeMax);
};
const validateCoinInputLockTimes = (tx, contexts) => {
    for (const context of contexts) {
        if (!context.isCoin)
            continue;
        if (tx.inputs[context.inputIndex]?.sequenceNumber !== 4294967294) {
            throw new Error(`StableCoin input ${context.inputIndex} sequence must be 4294967294 before signing`);
        }
        const requiredLockTime = getCoinInputLockTime(context);
        if (tx.nLockTime < requiredLockTime || (requiredLockTime > 0 && (tx.nLockTime < 500000000) !== (requiredLockTime < 500000000))) {
            throw new Error(`StableCoin input ${context.inputIndex} requires lockTime ${requiredLockTime}, got ${tx.nLockTime}`);
        }
    }
};
const getFtCodeSizeHex = (codeScript) => {
    return Buffer.from((codeScript.length / 2).toString(16).padStart(4, "0"), "hex")
        .reverse()
        .toString("hex");
};
// Match transactions put fee change before optional continuation outputs.
// Size the complete witnesses before the final signatures, including DER-size slack.
const finalizeMatch = (tx, key, changeIndex) => {
    tx.sign(key);
    const requiredFee = Math.max(80, Math.ceil((tx.toBuffer().length + 2 * tx.inputs.length) * 0.08));
    const paidFee = tx.inputs.reduce((sum, input) => sum + input.output.satoshis, 0)
        - tx.outputs.reduce((sum, output) => sum + output.satoshis, 0);
    if (paidFee < requiredFee) {
        const change = tx.outputs[changeIndex].satoshis - (requiredFee - paidFee);
        if (change < 24)
            throw new Error("Insufficient TBC fee UTXO for match order");
        tx.outputs[changeIndex].satoshis = change;
        tx._outputAmount = undefined;
    }
    tx.seal();
};
class TBCLOP {
    type;
    holdAddress;
    saleVolume;
    feeRate;
    unitPrice;
    saleVolumeNumber;
    feeRateNumber;
    unitPriceNumber;
    ftAContractPartialHash;
    ftAContractId;
    ftBContractPartialHash;
    ftBContractId;
    contractVersion;
    buyCodeDust = 300;
    tokenAModern = false;
    tokenBModern = false;
    precision = BigInt(1000000);
    constructor() {
        this.contractVersion = 1;
    }
    buildSellOrderTx(holdAddress, taxAddress, saleVolume, unitPrice, feeRate, ftId, ftCodeScript, utxos) {
        if (!tbc.Address.isValid(holdAddress) || !tbc.Address.isValid(taxAddress))
            throw new Error("Invalid HoldAddress or TaxAddress");
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftId))
            throw new Error("FTID must be valid SHA256 hash strings");
        validateSellOrderInputCount(utxos.length);
        this.type = "sell";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftId;
        const isCoin = (0, token_1.isCoinCodeScript)(ftCodeScript);
        const partialOffset = (0, token_1.getFTPartialOffset)(ftCodeScript);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(ftCodeScript, "hex").subarray(0, partialOffset));
        const tx = new tbc.Transaction();
        tx.from(utxos);
        tx.addOutput(new tbc.Transaction.Output({
            script: this.getSellOrderCode(isCoin, taxAddress, getFtCodeSizeHex(ftCodeScript)),
            satoshis: Number(saleVolume),
        }));
        tx.change(holdAddress);
        const txSize = tx.getEstimateSize();
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    buildCancelSellOrderTx(sellutxo, utxos) {
        const sellData = TBCLOP.getOrderData(sellutxo.script);
        const tx = new tbc.Transaction();
        tx.from(sellutxo).from(utxos);
        tx.to(sellData.holdAddress, sellutxo.satoshis);
        tx.change(sellData.holdAddress);
        const txSize = tx.getEstimateSize();
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    fillSigsSellOrder(sellOrderTxRaw, sigs, publicKey, type) {
        if (!(0, util_1._isValidHexString)(sellOrderTxRaw))
            throw new Error("Invalid SellOrderTxRaw hex string");
        if (!tbc.PublicKey.isValid(publicKey))
            throw new Error("Invalid PublicKey");
        if (!Array.isArray(sigs) || sigs.some((sig) => !(0, util_1._isValidHexString)(sig)))
            throw new Error("Invalid Signatures array");
        const tx = new tbc.Transaction(sellOrderTxRaw);
        sigs.forEach((sig, i) => {
            const scriptASM = type === "cancel" && i === 0
                ? `${sig} ${publicKey} OP_2`
                : `${sig} ${publicKey}`;
            tx.setInputScript({ inputIndex: i }, tbc.Script.fromASM(scriptASM));
        });
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    buildBuyOrderTx(holdAddress, taxAddress, saleVolume, unitPrice, feeRate, ftId, utxos, ftutxos, preTXs) {
        if (!tbc.Address.isValid(holdAddress) || !tbc.Address.isValid(taxAddress))
            throw new Error("Invalid HoldAddress or TaxAddress");
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftId))
            throw new Error("FTID must be a valid SHA256 hash string");
        validateBuyOrderInputCount(utxos.length, ftutxos.length);
        this.type = "buy";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftId;
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxos[0].script);
        const partialOffset = (0, token_1.getFTPartialOffset)(ftutxos[0].script);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(ftutxos[0].script, "hex").subarray(0, partialOffset));
        const tx = new tbc.Transaction();
        tx.from(ftutxos);
        tx.from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        // Buy Order Output
        const buyOrder = this.getBuyOrderCode(isCoin, taxAddress, getFtCodeSizeHex(ftutxos[0].script));
        tx.addOutput(new tbc.Transaction.Output({
            script: buyOrder,
            satoshis: this.buyCodeDust,
        }));
        //FT Code Buy Output
        const ftAmount = (saleVolume * unitPrice) / this.precision;
        const tapeAmountSetIn = [];
        let tapeAmountSum = BigInt(0);
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        let { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftAmount, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const buyOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(buyOrder.toBuffer())).toString("hex");
        const ftCodeBuy = token_1.TBCLOPToken.buildFTtransferCode(ftCode, buyOrderHash160);
        const ftTapeBuy = token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex);
        const ftCodeDust = ftutxos[0].satoshis;
        tx.addOutput(new tbc.Transaction.Output({
            script: ftCodeBuy,
            satoshis: ftCodeDust,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: ftTapeBuy,
            satoshis: 0,
        }));
        if (ftAmount < tapeAmountSum) {
            const ftCodeChange = token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress);
            const ftTapeChange = token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex);
            tx.addOutput(new tbc.Transaction.Output({
                script: ftCodeChange,
                satoshis: ftCodeDust,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: ftTapeChange,
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        const txSize = tx.getEstimateSize() + ftutxos.reduce((sum, input) => sum + tokenUnlockEstimate(input.script), 0);
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    buildCancelBuyOrderTx(buyutxo, ftutxo, ftPreTX, utxos) {
        const buyData = TBCLOP.getOrderData(buyutxo.script);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(ftutxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(tapeAmountSum, tapeAmountSetIn, 1);
        if (changeHex !=
            "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000") {
            throw new Error("Change amount is not zero");
        }
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, buyData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex(), amountHex),
            satoshis: 0,
        }));
        tx.change(buyData.holdAddress);
        const txSize = tx.getEstimateSize() + tokenUnlockEstimate(ftutxo.script);
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    fillSigsMakeBuyOrder(buyOrderTxRaw, sigs, publicKey, preTXs, prepreTxData) {
        if (!(0, util_1._isValidHexString)(buyOrderTxRaw))
            throw new Error("Invalid BuyOrderTxRaw hex string");
        if (!tbc.PublicKey.isValid(publicKey))
            throw new Error("Invalid PublicKey");
        if (!Array.isArray(sigs) || sigs.some((sig) => !(0, util_1._isValidHexString)(sig)))
            throw new Error("Invalid Signatures array");
        if (prepreTxData.some((data) => !(0, token_1.isTokenProof)(data)))
            throw new Error("Invalid PrePreTxData array");
        const tx = new tbc.Transaction(buyOrderTxRaw);
        const isCoin = (0, token_1.isCoinCodeScript)(tx.outputs[1].script.toHex());
        validateCoinInputLockTimes(tx, preTXs.map((preTX, i) => ({
            inputIndex: i,
            isCoin,
            preTX,
            preTxVout: tx.inputs[i].outputIndex,
        })));
        for (let i = 0; i < preTXs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, (tx) => {
                const unlockingScript = token_1.TBCLOPToken.getFTunlock(sigs[i], publicKey, tx, preTXs[i], prepreTxData[i], i, tx.inputs[i].outputIndex, isCoin);
                return unlockingScript;
            });
        }
        for (let i = preTXs.length; i < tx.inputs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, tbc.Script.fromASM(`${sigs[i]} ${publicKey}`));
        }
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    fillSigsCancelBuyOrder(buyOrderTxRaw, sigs, publicKey, buyPreTX, ftPreTX, ftPrePreTxData) {
        if (!(0, util_1._isValidHexString)(buyOrderTxRaw))
            throw new Error("Invalid BuyOrderTxRaw hex string");
        if (!tbc.PublicKey.isValid(publicKey))
            throw new Error("Invalid PublicKey");
        if (!Array.isArray(sigs) || sigs.some((sig) => !(0, util_1._isValidHexString)(sig)))
            throw new Error("Invalid Signatures array");
        if (!(0, token_1.isTokenProof)(ftPrePreTxData))
            throw new Error("Invalid FtPrePreTxData string");
        const tx = new tbc.Transaction(buyOrderTxRaw);
        const isCoin = (0, token_1.isCoinCodeScript)(tx.outputs[0].script.toHex());
        const ftVersion = (0, token_1.getFTVersion)(tx.outputs[0].script.toHex(), isCoin);
        validateCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: tx.inputs[1].outputIndex,
            },
        ]);
        tx.setInputScript({
            inputIndex: 0,
        }, tbc.Script.fromASM(`${sigs[0]} ${publicKey} OP_2`));
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = token_1.TBCLOPToken.getFTunlockSwap(sigs[1], publicKey, tx, ftPreTX, ftPrePreTxData, buyPreTX, 1, tx.inputs[1].outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        for (let i = 2; i < tx.inputs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, tbc.Script.fromASM(`${sigs[i]} ${publicKey}`));
        }
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    matchOrder(privateKey, buyutxo, buyPreTX, ftutxo, ftPreTX, ftPrePreTxData, sellutxo, sellPreTX, utxos, ftFeeAddress, tbcFeeAddress) {
        if (!(0, token_1.isTokenProof)(ftPrePreTxData))
            throw new Error("Invalid FtPrePreTxData string");
        if (!tbc.Address.isValid(ftFeeAddress) ||
            !tbc.Address.isValid(tbcFeeAddress))
            throw new Error("Invalid fee address");
        const buyData = TBCLOP.getOrderData(buyutxo.script);
        const sellData = TBCLOP.getOrderData(sellutxo.script);
        //计算，默认精度6
        const buyOrderTBCAmount = buyData.saleVolume; //买单的tbc数量
        const sellOrderTBCAmount = sellData.saleVolume; //卖单的tbc数量
        const matchedTBCAmount = buyOrderTBCAmount < sellOrderTBCAmount
            ? buyOrderTBCAmount
            : sellOrderTBCAmount;
        console.log("Matched TBC Amount:", matchedTBCAmount);
        const tbcSellAmount = matchedTBCAmount; //tbcSellAmount是卖出tbc总数量
        const tbcTaxAmount = (tbcSellAmount * buyData.feeRate) / this.precision; //tbcTaxAmount是卖家扣除的手续费数量
        const tbcBuyerAmount = tbcSellAmount - tbcTaxAmount; //tbcBuyerAmount是买家实际收到的tbc数量
        const newSellOrderTBCAmount = sellOrderTBCAmount - matchedTBCAmount; //卖单剩余tbc数量
        console.log("tbcSellAmount, tbcTaxAmount, tbcBuyerAmount, newSellOrderTBCAmount", tbcSellAmount, tbcTaxAmount, tbcBuyerAmount, newSellOrderTBCAmount);
        const ftPayAmount = (tbcSellAmount * sellData.unitPrice) / this.precision; //ftPayAmount是支付ft总数量
        const ftTaxAmount = (ftPayAmount * sellData.feeRate) / this.precision; //ftTaxAmount是买家扣除的手续费数量
        const ftSellerAmount = ftPayAmount - ftTaxAmount; //ftSellerAmount是卖家实际收到的ft数量
        const newBuyOrderTBCAmount = buyOrderTBCAmount - matchedTBCAmount; //买单剩余tbc数量
        console.log("ftPayAmount, ftTaxAmount, ftSellerAmount, newBuyOrderTBCAmount", ftPayAmount, ftTaxAmount, ftSellerAmount, newBuyOrderTBCAmount);
        //构建交易
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(ftutxo).from(sellutxo).from(utxos);
        //处理ft输出
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        console.log("FT Balance:", ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex: ftSellerAmountHex, changeHex: noUseHex } = token_1.TBCLOPToken.buildTapeAmount(ftSellerAmount, tapeAmountSetIn, 1);
        tapeAmountSetIn.pop();
        tapeAmountSetIn.push(ftutxo.ftBalance - ftSellerAmount);
        let { amountHex: ftTaxAmountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftTaxAmount, tapeAmountSetIn, 1);
        //**********FT Seller输出**********
        const ftTape = ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex();
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, sellData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, ftSellerAmountHex),
            satoshis: 0,
        }));
        //**********FT Tax输出**********
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, ftFeeAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, ftTaxAmountHex),
            satoshis: 0,
        }));
        //**********TBC Buyer输出**********
        tx.to(buyData.holdAddress, Number(tbcBuyerAmount));
        //**********TBC Tax输出**********
        if (buyData.feeRate === 0n && tbcTaxAmount === 0n) {
            tx.addOutput(new tbc.Transaction.Output({
                script: TBCLOP.placeHolderP2pkhOutput(),
                satoshis: 0,
            }));
        }
        else if (tbcTaxAmount < 10n) {
            throw new Error("TBC tax amount is less than dust limit");
        }
        else {
            tx.to(tbcFeeAddress, Number(tbcTaxAmount));
        }
        //**********交易手续费找零**********
        let inputsFee = 0;
        for (const utxo of utxos) {
            inputsFee += utxo.satoshis;
        }
        console.log("UTXOs Total Satoshis:", tx.getUnspentValue());
        console.log("Inputs Value:", inputsFee);
        const txSize = tx.getEstimateSize() + 2 * 1000 + 2000;
        const fee = txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80);
        console.log("tx fee", fee);
        tx.to(tbc.Script.fromHex(utxos[0].script).toAddress().toString(), inputsFee - fee - 1300);
        // tx.change(tbc.Script.fromHex(utxos[0].script).toAddress().toString());
        //部分成交
        if (newSellOrderTBCAmount > 0n) {
            //卖单部分成交
            //**********SELL CHANGE输出**********
            tx.addOutput(new tbc.Transaction.Output({
                script: TBCLOP.updateSaleVolume(sellutxo.script, newSellOrderTBCAmount),
                satoshis: Number(newSellOrderTBCAmount),
            }));
        }
        else if (newBuyOrderTBCAmount > 0n && tapeAmountSum - ftPayAmount > 0n) {
            //买单部分成交
            //**********BUY CHANGE输出**********
            const newBuyOrderCodeScript = TBCLOP.updateSaleVolume(buyutxo.script, newBuyOrderTBCAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newBuyOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            //**********FT CHANGE输出**********
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newBuyOrderCodeScript.toBuffer())).toString("hex")),
                satoshis: ftutxo.satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex),
                satoshis: 0,
            }));
        }
        //设置解锁脚本
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const unlockingScript = this.getOrderUnlock(tx, buyPreTX, buyutxo.outputIndex);
            return unlockingScript;
        });
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const ftVersion = (0, token_1.getFTVersion)(ftutxo.script, isCoin);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = new token_1.TBCLOPToken(buyData.ftId).getFTunlockSwap(privateKey, tx, ftPreTX, ftPrePreTxData, buyPreTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        tx.setInputScript({
            inputIndex: 2,
        }, (tx) => {
            const unlockingScript = this.getOrderUnlock(tx, sellPreTX, sellutxo.outputIndex);
            return unlockingScript;
        });
        // tx.feePerKb(80);
        // const txSize = tx.getEstimateSize() + 3 * 2000;
        // tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        finalizeMatch(tx, privateKey, 6);
        console.log("tx fee", tx.getFee());
        // console.log(tx.toObject());
        // console.log(tx.verifyScript(0));
        // console.log(tx.verify());
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async makeSellOrderWithPrivateKeyOnline(privateKey, taxAddress, saleVolume, unitPrice, feeRate, ftId) {
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftId))
            throw new Error("FTID must be a valid SHA256 hash string");
        const network = "https://api.tbcdev.org/api/tbc/";
        const Token = new token_1.TBCLOPToken(ftId);
        let TokenInfo;
        try {
            TokenInfo = (await API.fetchCoinInfo(Token.contractTxid, network))
                .coinInfo;
        }
        catch {
            TokenInfo = await API.fetchFtInfo(Token.contractTxid, network);
        }
        const utxos = await API.fetchUTXO(privateKey, Number(saleVolume) / 1e6 + utxoFee, network);
        const holdAddress = privateKey.toAddress().toString();
        this.type = "sell";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftId;
        const isCoin = (0, token_1.isCoinCodeScript)(TokenInfo.codeScript);
        const partialOffset = (0, token_1.getFTPartialOffset)(TokenInfo.codeScript);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(TokenInfo.codeScript, "hex").subarray(0, partialOffset));
        const tx = new tbc.Transaction();
        tx.from(utxos);
        tx.addOutput(new tbc.Transaction.Output({
            script: this.getSellOrderCode(isCoin, taxAddress, getFtCodeSizeHex(TokenInfo.codeScript)),
            satoshis: Number(saleVolume),
        }));
        tx.change(holdAddress);
        const txSize = tx.getEstimateSize();
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async cancelSellOrderWithPrivateKeyOnline(privateKey, sellutxo) {
        const network = "https://api.tbcdev.org/api/tbc/";
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const sellData = TBCLOP.getOrderData(sellutxo.script);
        const tx = new tbc.Transaction();
        tx.from(sellutxo).from(utxos);
        tx.to(sellData.holdAddress, sellutxo.satoshis);
        tx.change(sellData.holdAddress);
        const txSize = tx.getEstimateSize();
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const sig = tx.getSignature(0, privateKey);
            const pubKey = privateKey.toPublicKey().toString();
            return tbc.Script.fromASM(`${sig} ${pubKey} OP_2`);
        });
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async makeBuyOrderWithPrivateKeyOnline(privateKey, taxAddress, saleVolume, unitPrice, feeRate, ftId) {
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftId))
            throw new Error("FTID must be a valid SHA256 hash string");
        const network = "https://api.tbcdev.org/api/tbc/";
        const Token = new token_1.TBCLOPToken(ftId);
        let TokenInfo;
        let isCoin = false;
        try {
            TokenInfo = (await API.fetchCoinInfo(Token.contractTxid, network))
                .coinInfo;
            isCoin = true;
        }
        catch {
            TokenInfo = await API.fetchFtInfo(Token.contractTxid, network);
        }
        const ftutxo_codeScript = token_1.TBCLOPToken
            .buildFTtransferCode(TokenInfo.codeScript, privateKey.toAddress().toString())
            .toBuffer()
            .toString("hex");
        const requiredAmount = (saleVolume * unitPrice) / 1000000n;
        const ftutxos = isCoin
            ? await API.fetchCoinUTXOs(Token.contractTxid, privateKey.toAddress().toString(), requiredAmount, ftutxo_codeScript, network, 5)
            : await API.fetchFtUTXOs(ftId, privateKey.toAddress().toString(), ftutxo_codeScript, network, requiredAmount);
        validateBuyOrderInputCount(1, ftutxos.length);
        let preTXs = [];
        let prepreTxData = [];
        for (let i = 0; i < ftutxos.length; i++) {
            preTXs.push(await API.fetchTXraw(ftutxos[i].txId, network)); //获取每个ft输入的父交易
            prepreTxData.push(await (0, token_1.fetchTokenProof)(preTXs[i], ftutxos[i].outputIndex, network)); //获取每个ft输入的爷交易
        }
        const utxos = await API.fetchUTXO(privateKey, utxoFee, network);
        const holdAddress = privateKey.toAddress().toString();
        this.type = "buy";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftId;
        const partialOffset = (0, token_1.getFTPartialOffset)(ftutxos[0].script);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(ftutxos[0].script, "hex").subarray(0, partialOffset));
        const tx = new tbc.Transaction();
        tx.from(ftutxos);
        tx.from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        // Buy Order Output
        const buyOrder = this.getBuyOrderCode(isCoin, taxAddress, getFtCodeSizeHex(ftutxos[0].script));
        tx.addOutput(new tbc.Transaction.Output({
            script: buyOrder,
            satoshis: this.buyCodeDust,
        }));
        //FT Code Buy Output
        const ftAmount = (saleVolume * unitPrice) / this.precision;
        const tapeAmountSetIn = [];
        let tapeAmountSum = BigInt(0);
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        let { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftAmount, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const buyOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(buyOrder.toBuffer())).toString("hex");
        const ftCodeBuy = token_1.TBCLOPToken.buildFTtransferCode(ftCode, buyOrderHash160);
        const ftTapeBuy = token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex);
        const ftCodeDust = ftutxos[0].satoshis;
        tx.addOutput(new tbc.Transaction.Output({
            script: ftCodeBuy,
            satoshis: ftCodeDust,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: ftTapeBuy,
            satoshis: 0,
        }));
        if (ftAmount < tapeAmountSum) {
            const ftCodeChange = token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress);
            const ftTapeChange = token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex);
            tx.addOutput(new tbc.Transaction.Output({
                script: ftCodeChange,
                satoshis: ftCodeDust,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: ftTapeChange,
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        // const txSize = tx.getEstimateSize();
        // tx.fee(txSize < 1000 ? 80 : Math.ceil(txSize / 1000 * 80));
        tx.feePerKb(80);
        for (let i = 0; i < ftutxos.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, (tx) => {
                const unlockingScript = new token_1.TBCLOPToken(ftId).getFTunlock(privateKey, tx, preTXs[i], prepreTxData[i], i, ftutxos[i].outputIndex, isCoin);
                return unlockingScript;
            });
        }
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        // console.log(tx.verify());
        // console.log(tx.toObject());
        return txraw;
    }
    async cancelBuyOrderWithPrivateKeyOnline(privateKey, buyutxo) {
        const network = "https://api.tbcdev.org/api/tbc/";
        const buyPreTX = await API.fetchTXraw(buyutxo.txId, network);
        const ftutxo = (0, util_1.buildUTXO)(buyPreTX, buyutxo.outputIndex + 1, true);
        const ftPreTX = buyPreTX;
        const ftPrePreTxData = await (0, token_1.fetchTokenProof)(ftPreTX, ftutxo.outputIndex, network);
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const buyData = TBCLOP.getOrderData(buyutxo.script);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const ftVersion = (0, token_1.getFTVersion)(ftutxo.script, isCoin);
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(ftutxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(tapeAmountSum, tapeAmountSetIn, 1);
        if (changeHex !=
            "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000") {
            throw new Error("Change amount is not zero");
        }
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, buyData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex(), amountHex),
            satoshis: 0,
        }));
        tx.change(buyData.holdAddress);
        tx.feePerKb(80);
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const sig = tx.getSignature(0, privateKey);
            const pubKey = privateKey.toPublicKey().toString();
            return tbc.Script.fromASM(`${sig} ${pubKey} OP_2`);
        });
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = new token_1.TBCLOPToken(buyData.ftId).getFTunlockSwap(privateKey, tx, ftPreTX, ftPrePreTxData, buyPreTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        tx.sign(privateKey);
        tx.seal();
        // console.log(tx.verify());
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async matchOrderOnline(privateKey, buyutxo, sellutxo, ftFeeAddress, tbcFeeAddress) {
        if (!tbc.Address.isValid(ftFeeAddress) ||
            !tbc.Address.isValid(tbcFeeAddress))
            throw new Error("Invalid fee address");
        const network = "https://api.tbcdev.org/api/tbc/";
        const sellPreTX = await API.fetchTXraw(sellutxo.txId, network);
        const buyPreTX = await API.fetchTXraw(buyutxo.txId, network);
        const ftutxo = (0, util_1.buildUTXO)(buyPreTX, buyutxo.outputIndex + 1, true);
        const ftPreTX = buyPreTX;
        const ftPrePreTxData = await (0, token_1.fetchTokenProof)(ftPreTX, ftutxo.outputIndex, network);
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const buyData = TBCLOP.getOrderData(buyutxo.script);
        const sellData = TBCLOP.getOrderData(sellutxo.script);
        //计算，默认精度6
        const buyOrderTBCAmount = buyData.saleVolume; //买单的tbc数量
        const sellOrderTBCAmount = sellData.saleVolume; //卖单的tbc数量
        const matchedTBCAmount = buyOrderTBCAmount < sellOrderTBCAmount
            ? buyOrderTBCAmount
            : sellOrderTBCAmount;
        console.log("Matched TBC Amount:", matchedTBCAmount);
        const tbcSellAmount = matchedTBCAmount; //tbcSellAmount是卖出tbc总数量
        const tbcTaxAmount = (tbcSellAmount * buyData.feeRate) / this.precision; //tbcTaxAmount是卖家扣除的手续费数量
        const tbcBuyerAmount = tbcSellAmount - tbcTaxAmount; //tbcBuyerAmount是买家实际收到的tbc数量
        const newSellOrderTBCAmount = sellOrderTBCAmount - matchedTBCAmount; //卖单剩余tbc数量
        console.log("tbcSellAmount, tbcTaxAmount, tbcBuyerAmount, newSellOrderTBCAmount", tbcSellAmount, tbcTaxAmount, tbcBuyerAmount, newSellOrderTBCAmount);
        const ftPayAmount = (tbcSellAmount * sellData.unitPrice) / this.precision; //ftPayAmount是支付ft总数量
        const ftTaxAmount = (ftPayAmount * sellData.feeRate) / this.precision; //ftTaxAmount是买家扣除的手续费数量
        const ftSellerAmount = ftPayAmount - ftTaxAmount; //ftSellerAmount是卖家实际收到的ft数量
        const newBuyOrderTBCAmount = buyOrderTBCAmount - matchedTBCAmount; //买单剩余tbc数量
        console.log("ftPayAmount, ftTaxAmount, ftSellerAmount, newBuyOrderTBCAmount", ftPayAmount, ftTaxAmount, ftSellerAmount, newBuyOrderTBCAmount);
        //构建交易
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(ftutxo).from(sellutxo).from(utxos);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const ftVersion = (0, token_1.getFTVersion)(ftutxo.script, isCoin);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        //处理ft输出
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        console.log("FT Balance:", ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex: ftSellerAmountHex, changeHex: noUseHex } = token_1.TBCLOPToken.buildTapeAmount(ftSellerAmount, tapeAmountSetIn, 1);
        tapeAmountSetIn.pop();
        tapeAmountSetIn.push(ftutxo.ftBalance - ftSellerAmount);
        let { amountHex: ftTaxAmountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftTaxAmount, tapeAmountSetIn, 1);
        //**********FT Seller输出**********
        const ftTape = ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex();
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, sellData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, ftSellerAmountHex),
            satoshis: 0,
        }));
        //**********FT Tax输出**********
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, ftFeeAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, ftTaxAmountHex),
            satoshis: 0,
        }));
        //**********TBC Buyer输出**********
        tx.to(buyData.holdAddress, Number(tbcBuyerAmount));
        //**********TBC Tax输出**********
        if (buyData.feeRate === 0n && tbcTaxAmount === 0n) {
            tx.addOutput(new tbc.Transaction.Output({
                script: TBCLOP.placeHolderP2pkhOutput(),
                satoshis: 0,
            }));
        }
        else if (tbcTaxAmount < 10n) {
            throw new Error("TBC tax amount is less than dust limit");
        }
        else {
            tx.to(tbcFeeAddress, Number(tbcTaxAmount));
        }
        //**********交易手续费找零**********
        let inputsFee = 0;
        for (const utxo of utxos) {
            inputsFee += utxo.satoshis;
        }
        // console.log("UTXOs Total Satoshis:", tx.getUnspentValue());
        // console.log("Inputs Value:", inputsFee);
        const txSize = tx.getEstimateSize() + 2 * 1000 + 2000;
        const fee = txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80);
        console.log("tx fee", fee);
        tx.to(tbc.Script.fromHex(utxos[0].script).toAddress().toString(), inputsFee - fee - 1300);
        // tx.change(tbc.Script.fromHex(utxos[0].script).toAddress().toString());
        //部分成交
        if (newSellOrderTBCAmount > 0n) {
            //卖单部分成交
            //**********SELL CHANGE输出**********
            tx.addOutput(new tbc.Transaction.Output({
                script: TBCLOP.updateSaleVolume(sellutxo.script, newSellOrderTBCAmount),
                satoshis: Number(newSellOrderTBCAmount),
            }));
        }
        else if (newBuyOrderTBCAmount > 0n && tapeAmountSum - ftPayAmount > 0n) {
            //买单部分成交
            //**********BUY CHANGE输出**********
            const newBuyOrderCodeScript = TBCLOP.updateSaleVolume(buyutxo.script, newBuyOrderTBCAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newBuyOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            //**********FT CHANGE输出**********
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newBuyOrderCodeScript.toBuffer())).toString("hex")),
                satoshis: ftutxo.satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex),
                satoshis: 0,
            }));
        }
        //设置解锁脚本
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const unlockingScript = this.getOrderUnlock(tx, buyPreTX, buyutxo.outputIndex);
            return unlockingScript;
        });
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = new token_1.TBCLOPToken(buyData.ftId).getFTunlockSwap(privateKey, tx, ftPreTX, ftPrePreTxData, buyPreTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        tx.setInputScript({
            inputIndex: 2,
        }, (tx) => {
            const unlockingScript = this.getOrderUnlock(tx, sellPreTX, sellutxo.outputIndex);
            return unlockingScript;
        });
        // tx.feePerKb(80);
        // const txSize = tx.getEstimateSize() + 3 * 2000;
        // tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        finalizeMatch(tx, privateKey, 6);
        console.log("tx fee", tx.getFee());
        // console.log(tx.toObject());
        // console.log(tx.verifyScript(1));
        // console.log(tx.verifyScript(2));
        // console.log(tx.verify());
        const txraw = tx.uncheckedSerialize();
        console.log("Transaction Raw:", txraw.length / 2000, "KB");
        return txraw;
    }
    getTokenPartialHash(codeScript) {
        if (!(0, util_1._isValidHexString)(codeScript))
            throw new Error("Invalid FT code script hex string");
        const partialOffset = (0, token_1.getFTPartialOffset)(codeScript);
        return partialSha256.calculate_partial_hash(Buffer.from(codeScript, "hex").subarray(0, partialOffset));
    }
    buildTokenSellOrderTx(holdAddress, taxAddress, saleVolume, unitPrice, feeRate, ftAId, ftBId, ftaCodeScript, ftbCodeScript, utxos, ftutxos, preTXs) {
        if (!tbc.Address.isValid(holdAddress) || !tbc.Address.isValid(taxAddress))
            throw new Error("Invalid HoldAddress or TaxAddress");
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftAId) || !(0, util_1._isValidSHA256Hash)(ftBId))
            throw new Error("FTID must be a valid SHA256 hash string");
        if (ftutxos.length === 0 || preTXs.length !== ftutxos.length)
            throw new Error("FT UTXOs and preTXs length mismatch");
        this.type = "sell";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftAId;
        this.ftBContractId = ftBId;
        this.tokenAModern = (0, token_1.tokenKind)(ftaCodeScript) !== "legacy";
        this.tokenBModern = (0, token_1.tokenKind)(ftbCodeScript) !== "legacy";
        this.ftAContractPartialHash = this.getTokenPartialHash(ftaCodeScript);
        this.ftBContractPartialHash = this.getTokenPartialHash(ftbCodeScript);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxos[0].script);
        const tx = new tbc.Transaction();
        tx.from(ftutxos).from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        const sellOrder = this.getTokenSellOrderCode(taxAddress);
        tx.addOutput(new tbc.Transaction.Output({
            script: sellOrder,
            satoshis: this.buyCodeDust,
        }));
        const tapeAmountSetIn = [];
        let tapeAmountSum = 0n;
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        if (saleVolume > tapeAmountSum)
            throw new Error("Sell order FT balance is insufficient");
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(saleVolume, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const sellOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(sellOrder.toBuffer())).toString("hex");
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftCode, sellOrderHash160),
            satoshis: ftutxos[0].satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex),
            satoshis: 0,
        }));
        if (saleVolume < tapeAmountSum) {
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress),
                satoshis: ftutxos[0].satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex),
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        const txSize = tx.getEstimateSize() + ftutxos.reduce((sum, input) => sum + tokenUnlockEstimate(input.script), 0);
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        return tx.uncheckedSerialize();
    }
    buildTokenBuyOrderTx(holdAddress, taxAddress, saleVolume, unitPrice, feeRate, ftAId, ftBId, ftaCodeScript, ftbCodeScript, utxos, ftutxos, preTXs) {
        if (!tbc.Address.isValid(holdAddress) || !tbc.Address.isValid(taxAddress))
            throw new Error("Invalid HoldAddress or TaxAddress");
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftAId) || !(0, util_1._isValidSHA256Hash)(ftBId))
            throw new Error("FTID must be a valid SHA256 hash string");
        if (ftutxos.length === 0 || preTXs.length !== ftutxos.length)
            throw new Error("FT UTXOs and preTXs length mismatch");
        this.type = "buy";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftAId;
        this.ftBContractId = ftBId;
        this.tokenAModern = (0, token_1.tokenKind)(ftaCodeScript) !== "legacy";
        this.tokenBModern = (0, token_1.tokenKind)(ftbCodeScript) !== "legacy";
        this.ftAContractPartialHash = this.getTokenPartialHash(ftaCodeScript);
        this.ftBContractPartialHash = this.getTokenPartialHash(ftbCodeScript);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxos[0].script);
        const tx = new tbc.Transaction();
        tx.from(ftutxos).from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        const buyOrder = this.getTokenBuyOrderCode(taxAddress);
        tx.addOutput(new tbc.Transaction.Output({
            script: buyOrder,
            satoshis: this.buyCodeDust,
        }));
        const ftAmount = (saleVolume * unitPrice) / this.precision;
        if (ftAmount <= 0n)
            throw new Error("Buy order FT amount is too small");
        const tapeAmountSetIn = [];
        let tapeAmountSum = 0n;
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        if (ftAmount > tapeAmountSum)
            throw new Error("Buy order FT balance is insufficient");
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftAmount, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const buyOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(buyOrder.toBuffer())).toString("hex");
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftCode, buyOrderHash160),
            satoshis: ftutxos[0].satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex),
            satoshis: 0,
        }));
        if (ftAmount < tapeAmountSum) {
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress),
                satoshis: ftutxos[0].satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex),
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        const txSize = tx.getEstimateSize() + ftutxos.reduce((sum, input) => sum + tokenUnlockEstimate(input.script), 0);
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        return tx.uncheckedSerialize();
    }
    fillSigsMakeTokenOrderTx(tokenOrderTxRaw, sigs, publicKey, preTXs, prepreTxData) {
        if (!(0, util_1._isValidHexString)(tokenOrderTxRaw))
            throw new Error("Invalid TokenOrderTxRaw hex string");
        if (!tbc.PublicKey.isValid(publicKey))
            throw new Error("Invalid PublicKey");
        if (!Array.isArray(sigs) || sigs.some((sig) => !(0, util_1._isValidHexString)(sig)))
            throw new Error("Invalid Signatures array");
        if (preTXs.length === 0 || preTXs.length !== prepreTxData.length)
            throw new Error("PreTXs and PrePreTxData length mismatch");
        if (prepreTxData.some((data) => !(0, token_1.isTokenProof)(data)))
            throw new Error("Invalid PrePreTxData array");
        const tx = new tbc.Transaction(tokenOrderTxRaw);
        if (sigs.length < tx.inputs.length)
            throw new Error("Signatures length is less than inputs length");
        const isCoin = (0, token_1.isCoinCodeScript)(tx.outputs[1].script.toHex());
        validateCoinInputLockTimes(tx, preTXs.map((preTX, i) => ({
            inputIndex: i,
            isCoin,
            preTX,
            preTxVout: tx.inputs[i].outputIndex,
        })));
        for (let i = 0; i < preTXs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, (tx) => token_1.TBCLOPToken.getFTunlock(sigs[i], publicKey, tx, preTXs[i], prepreTxData[i], i, tx.inputs[i].outputIndex, isCoin));
        }
        for (let i = preTXs.length; i < tx.inputs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, tbc.Script.fromASM(`${sigs[i]} ${publicKey}`));
        }
        return tx.uncheckedSerialize();
    }
    fillSigsMakeTokenSellOrder(sellOrderTxRaw, sigs, publicKey, preTXs, prepreTxData) {
        return this.fillSigsMakeTokenOrderTx(sellOrderTxRaw, sigs, publicKey, preTXs, prepreTxData);
    }
    fillSigsMakeTokenBuyOrder(buyOrderTxRaw, sigs, publicKey, preTXs, prepreTxData) {
        return this.fillSigsMakeTokenOrderTx(buyOrderTxRaw, sigs, publicKey, preTXs, prepreTxData);
    }
    buildCancelTokenOrderTx(tokenOrderUtxo, ftutxo, ftPreTX, utxos) {
        const tokenOrderData = TBCLOP.getTokenOrderData(tokenOrderUtxo.script);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const tx = new tbc.Transaction();
        tx.from(tokenOrderUtxo).from(ftutxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        const tapeAmountSetIn = [ftutxo.ftBalance];
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(tapeAmountSum, tapeAmountSetIn, 1);
        if (changeHex !== zeroFtTapeAmount)
            throw new Error("Change amount is not zero");
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, tokenOrderData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex(), amountHex),
            satoshis: 0,
        }));
        tx.change(tokenOrderData.holdAddress);
        const txSize = tx.getEstimateSize() + tokenUnlockEstimate(ftutxo.script);
        tx.fee(txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80));
        return tx.uncheckedSerialize();
    }
    buildCancelTokenSellOrderTx(sellutxo, ftutxo, ftPreTX, utxos) {
        return this.buildCancelTokenOrderTx(sellutxo, ftutxo, ftPreTX, utxos);
    }
    buildCancelTokenBuyOrderTx(buyutxo, ftutxo, ftPreTX, utxos) {
        return this.buildCancelTokenOrderTx(buyutxo, ftutxo, ftPreTX, utxos);
    }
    fillSigsCancelTokenOrderTx(tokenOrderTxRaw, sigs, publicKey, tokenOrderPreTX, ftPreTX, ftPrePreTxData) {
        if (!(0, util_1._isValidHexString)(tokenOrderTxRaw))
            throw new Error("Invalid TokenOrderTxRaw hex string");
        if (!tbc.PublicKey.isValid(publicKey))
            throw new Error("Invalid PublicKey");
        if (!Array.isArray(sigs) || sigs.some((sig) => !(0, util_1._isValidHexString)(sig)))
            throw new Error("Invalid Signatures array");
        if (!(0, token_1.isTokenProof)(ftPrePreTxData))
            throw new Error("Invalid FtPrePreTxData string");
        const tx = new tbc.Transaction(tokenOrderTxRaw);
        if (sigs.length < tx.inputs.length)
            throw new Error("Signatures length is less than inputs length");
        const isCoin = (0, token_1.isCoinCodeScript)(tx.outputs[0].script.toHex());
        const ftVersion = (0, token_1.getFTVersion)(tx.outputs[0].script.toHex(), isCoin);
        validateCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: tx.inputs[1].outputIndex,
            },
        ]);
        tx.setInputScript({
            inputIndex: 0,
        }, tbc.Script.fromASM(`${sigs[0]} ${publicKey} OP_2`));
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => token_1.TBCLOPToken.getFTunlockSwap(sigs[1], publicKey, tx, ftPreTX, ftPrePreTxData, tokenOrderPreTX, 1, tx.inputs[1].outputIndex, ftVersion, isCoin));
        for (let i = 2; i < tx.inputs.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, tbc.Script.fromASM(`${sigs[i]} ${publicKey}`));
        }
        return tx.uncheckedSerialize();
    }
    fillSigsCancelTokenSellOrder(cancelSellOrderTxRaw, sigs, publicKey, sellPreTX, ftPreTX, ftPrePreTxData) {
        return this.fillSigsCancelTokenOrderTx(cancelSellOrderTxRaw, sigs, publicKey, sellPreTX, ftPreTX, ftPrePreTxData);
    }
    fillSigsCancelTokenBuyOrder(cancelBuyOrderTxRaw, sigs, publicKey, buyPreTX, ftPreTX, ftPrePreTxData) {
        return this.fillSigsCancelTokenOrderTx(cancelBuyOrderTxRaw, sigs, publicKey, buyPreTX, ftPreTX, ftPrePreTxData);
    }
    buildMatchTokenOrderTransaction(buyutxo, buyPreTX, buyFtUtxo, buyFtPreTX, sellutxo, sellPreTX, sellFtUtxo, sellFtPreTX, utxos, ftaFeeAddress, ftbFeeAddress) {
        if (!tbc.Address.isValid(ftaFeeAddress) ||
            !tbc.Address.isValid(ftbFeeAddress))
            throw new Error("Invalid fee address");
        if (utxos.length === 0)
            throw new Error("TBC fee UTXOs required");
        const buyData = TBCLOP.getTokenOrderData(buyutxo.script);
        const sellData = TBCLOP.getTokenOrderData(sellutxo.script);
        if (buyData.ftAId !== sellData.ftAId || buyData.ftBId !== sellData.ftBId)
            throw new Error("Token order pair mismatch");
        if (buyData.ftAPartialHash !== sellData.ftAPartialHash ||
            buyData.ftBPartialHash !== sellData.ftBPartialHash)
            throw new Error("Token order code hash mismatch");
        if (buyData.unitPrice !== sellData.unitPrice)
            throw new Error("Token order unitPrice mismatch");
        const matchedAAmount = buyData.saleVolume < sellData.saleVolume
            ? buyData.saleVolume
            : sellData.saleVolume;
        const tokenATaxAmount = (matchedAAmount * buyData.feeRate) / this.precision;
        const tokenABuyerAmount = matchedAAmount - tokenATaxAmount;
        const newSellOrderAmount = sellData.saleVolume - matchedAAmount;
        const tokenBPayAmount = (matchedAAmount * sellData.unitPrice) / this.precision;
        const tokenBTaxAmount = (tokenBPayAmount * sellData.feeRate) / this.precision;
        const tokenBSellerAmount = tokenBPayAmount - tokenBTaxAmount;
        const newBuyOrderAmount = buyData.saleVolume - matchedAAmount;
        if (tokenABuyerAmount <= 0n || tokenBSellerAmount <= 0n)
            throw new Error("Matched amount is too small after fee");
        if (BigInt(sellFtUtxo.ftBalance) < matchedAAmount)
            throw new Error("Sell order FT balance is insufficient");
        if (BigInt(buyFtUtxo.ftBalance) < tokenBPayAmount)
            throw new Error("Buy order FT balance is insufficient");
        const tx = new tbc.Transaction();
        tx.from(buyutxo)
            .from(buyFtUtxo)
            .from(sellutxo)
            .from(sellFtUtxo)
            .from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin: (0, token_1.isCoinCodeScript)(buyFtUtxo.script),
                preTX: buyFtPreTX,
                preTxVout: buyFtUtxo.outputIndex,
            },
            {
                inputIndex: 3,
                isCoin: (0, token_1.isCoinCodeScript)(sellFtUtxo.script),
                preTX: sellFtPreTX,
                preTxVout: sellFtUtxo.outputIndex,
            },
        ]);
        const addFTPair = (codeScript, tapeScript, amountHex, addressOrHash, satoshis) => {
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(codeScript, addressOrHash),
                satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(tapeScript, amountHex),
                satoshis: 0,
            }));
        };
        const tokenATape = sellFtPreTX.outputs[sellFtUtxo.outputIndex + 1].script.toHex();
        const tokenBTape = buyFtPreTX.outputs[buyFtUtxo.outputIndex + 1].script.toHex();
        const tokenABalance = BigInt(sellFtUtxo.ftBalance);
        const tokenBBalance = BigInt(buyFtUtxo.ftBalance);
        const { amountHex: tokenABuyerAmountHex } = token_1.TBCLOPToken.buildTapeAmount(tokenABuyerAmount, [tokenABalance], 3);
        const { amountHex: tokenATaxAmountHex, changeHex: tokenAChangeHex, } = token_1.TBCLOPToken.buildTapeAmount(tokenATaxAmount, [tokenABalance - tokenABuyerAmount], 3);
        const { amountHex: tokenBSellerAmountHex } = token_1.TBCLOPToken.buildTapeAmount(tokenBSellerAmount, [tokenBBalance], 1);
        const { amountHex: tokenBTaxAmountHex, changeHex: tokenBChangeHex, } = token_1.TBCLOPToken.buildTapeAmount(tokenBTaxAmount, [tokenBBalance - tokenBSellerAmount], 1);
        addFTPair(buyFtUtxo.script, tokenBTape, tokenBSellerAmountHex, sellData.holdAddress, buyFtUtxo.satoshis);
        addFTPair(buyFtUtxo.script, tokenBTape, tokenBTaxAmountHex, ftbFeeAddress, buyFtUtxo.satoshis);
        addFTPair(sellFtUtxo.script, tokenATape, tokenABuyerAmountHex, buyData.holdAddress, sellFtUtxo.satoshis);
        addFTPair(sellFtUtxo.script, tokenATape, tokenATaxAmountHex, ftaFeeAddress, sellFtUtxo.satoshis);
        const feeChangeAddress = tbc.Script.fromHex(utxos[0].script)
            .toAddress()
            .toString();
        const changeOutputIndex = tx.outputs.length;
        tx.to(feeChangeAddress, 1);
        if (newSellOrderAmount > 0n) {
            if (tokenAChangeHex === zeroFtTapeAmount)
                throw new Error("Sell order remains but TokenA change is zero");
            const newSellOrderCodeScript = TBCLOP.updateTokenSaleVolume(sellutxo.script, newSellOrderAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newSellOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            addFTPair(sellFtUtxo.script, tokenATape, tokenAChangeHex, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newSellOrderCodeScript.toBuffer())).toString("hex"), sellFtUtxo.satoshis);
        }
        else if (newBuyOrderAmount > 0n) {
            if (tokenBChangeHex === zeroFtTapeAmount)
                throw new Error("Buy order remains but TokenB change is zero");
            const newBuyOrderCodeScript = TBCLOP.updateTokenSaleVolume(buyutxo.script, newBuyOrderAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newBuyOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            addFTPair(buyFtUtxo.script, tokenBTape, tokenBChangeHex, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newBuyOrderCodeScript.toBuffer())).toString("hex"), buyFtUtxo.satoshis);
        }
        const inputSatoshis = buyutxo.satoshis +
            buyFtUtxo.satoshis +
            sellutxo.satoshis +
            sellFtUtxo.satoshis +
            utxos.reduce((sum, utxo) => sum + utxo.satoshis, 0);
        const outputSatoshisWithoutChange = tx.outputs.reduce((sum, output, index) => index === changeOutputIndex ? sum : sum + output.satoshis, 0);
        const txSize = tx.getEstimateSize() + 2 * 1000 + 2 * 2000;
        const fee = txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80);
        const changeAmount = inputSatoshis - outputSatoshisWithoutChange - fee;
        if (changeAmount < 24)
            throw new Error("Insufficient TBC fee UTXO for token match order");
        tx.outputs[changeOutputIndex].satoshis = changeAmount;
        return { tx, buyData, sellData };
    }
    matchTokenOrder(privateKey, buyutxo, buyPreTX, buyFtUtxo, buyFtPreTX, buyFtPrePreTxData, sellutxo, sellPreTX, sellFtUtxo, sellFtPreTX, sellFtPrePreTxData, utxos, ftaFeeAddress, ftbFeeAddress) {
        if (!(0, token_1.isTokenProof)(buyFtPrePreTxData))
            throw new Error("Invalid BuyFtPrePreTxData string");
        if (!(0, token_1.isTokenProof)(sellFtPrePreTxData))
            throw new Error("Invalid SellFtPrePreTxData string");
        const { tx, buyData, sellData } = this.buildMatchTokenOrderTransaction(buyutxo, buyPreTX, buyFtUtxo, buyFtPreTX, sellutxo, sellPreTX, sellFtUtxo, sellFtPreTX, utxos, ftaFeeAddress, ftbFeeAddress);
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => this.getTokenOrderUnlock(tx, buyPreTX, buyutxo.outputIndex));
        const buyFtIsCoin = (0, token_1.isCoinCodeScript)(buyFtUtxo.script);
        const buyFtVersion = (0, token_1.getFTVersion)(buyFtUtxo.script, buyFtIsCoin);
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => new token_1.TBCLOPToken(buyData.ftBId).getFTunlockSwap(privateKey, tx, buyFtPreTX, buyFtPrePreTxData, buyPreTX, 1, buyFtUtxo.outputIndex, buyFtVersion, buyFtIsCoin, true));
        tx.setInputScript({
            inputIndex: 2,
        }, (tx) => this.getTokenOrderUnlock(tx, sellPreTX, sellutxo.outputIndex));
        const sellFtIsCoin = (0, token_1.isCoinCodeScript)(sellFtUtxo.script);
        const sellFtVersion = (0, token_1.getFTVersion)(sellFtUtxo.script, sellFtIsCoin);
        tx.setInputScript({
            inputIndex: 3,
        }, (tx) => new token_1.TBCLOPToken(sellData.ftAId).getFTunlockSwap(privateKey, tx, sellFtPreTX, sellFtPrePreTxData, sellPreTX, 3, sellFtUtxo.outputIndex, sellFtVersion, sellFtIsCoin, true));
        finalizeMatch(tx, privateKey, 8);
        return tx.uncheckedSerialize();
    }
    async makeTokenSellOrderWithPrivateKeyOnline(privateKey, taxAddress, saleVolume, unitPrice, feeRate, ftAId, ftBId) {
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftAId) || !(0, util_1._isValidSHA256Hash)(ftBId))
            throw new Error("FTID must be a valid SHA256 hash string");
        const network = "https://api.tbcdev.org/api/tbc/";
        const TokenA = new token_1.TBCLOPToken(ftAId);
        const TokenB = new token_1.TBCLOPToken(ftBId);
        let TokenInfoA;
        try {
            TokenInfoA = (await API.fetchCoinInfo(TokenA.contractTxid, network))
                .coinInfo;
        }
        catch {
            TokenInfoA = await API.fetchFtInfo(TokenA.contractTxid, network);
        }
        let TokenInfoB;
        try {
            TokenInfoB = (await API.fetchCoinInfo(TokenB.contractTxid, network))
                .coinInfo;
        }
        catch {
            TokenInfoB = await API.fetchFtInfo(TokenB.contractTxid, network);
        }
        const ftautxo_codeScript = token_1.TBCLOPToken.buildFTtransferCode(TokenInfoA.codeScript, privateKey.toAddress().toString())
            .toBuffer()
            .toString("hex");
        this.tokenAModern = (0, token_1.tokenKind)(TokenInfoA.codeScript) !== "legacy";
        this.tokenBModern = (0, token_1.tokenKind)(TokenInfoB.codeScript) !== "legacy";
        const isCoinA = (0, token_1.isCoinCodeScript)(TokenInfoA.codeScript);
        const partialOffsetA = (0, token_1.getFTPartialOffset)(TokenInfoA.codeScript);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(TokenInfoA.codeScript, "hex").subarray(0, partialOffsetA));
        const isCoinB = (0, token_1.isCoinCodeScript)(TokenInfoB.codeScript);
        const partialOffsetB = (0, token_1.getFTPartialOffset)(TokenInfoB.codeScript);
        this.ftBContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(TokenInfoB.codeScript, "hex").subarray(0, partialOffsetB));
        const ftutxos = isCoinA
            ? await API.fetchCoinUTXOs(TokenA.contractTxid, privateKey.toAddress().toString(), saleVolume, ftautxo_codeScript, network, 5)
            : await API.fetchFtUTXOs(ftAId, privateKey.toAddress().toString(), ftautxo_codeScript, network, saleVolume);
        let preTXs = [];
        let prepreTxData = [];
        for (let i = 0; i < ftutxos.length; i++) {
            preTXs.push(await API.fetchTXraw(ftutxos[i].txId, network)); //获取每个ft输入的父交易
            prepreTxData.push(await (0, token_1.fetchTokenProof)(preTXs[i], ftutxos[i].outputIndex, network)); //获取每个ft输入的爷交易
        }
        const utxos = await API.fetchUTXO(privateKey, utxoFee, network);
        const holdAddress = privateKey.toAddress().toString();
        this.type = "sell";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftAId;
        this.ftBContractId = ftBId;
        const tx = new tbc.Transaction();
        tx.from(ftutxos).from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin: isCoinA,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        //Sell Order Output
        const sellOrder = this.getTokenSellOrderCode(taxAddress);
        tx.addOutput(new tbc.Transaction.Output({
            script: sellOrder,
            satoshis: this.buyCodeDust,
        }));
        //FT Code Sell Output
        const ftAmount = saleVolume;
        const tapeAmountSetIn = [];
        let tapeAmountSum = BigInt(0);
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        let { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftAmount, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const sellOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(sellOrder.toBuffer())).toString("hex");
        const ftCodeSell = token_1.TBCLOPToken.buildFTtransferCode(ftCode, sellOrderHash160);
        const ftTapeSell = token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex);
        const ftCodeDust = ftutxos[0].satoshis;
        tx.addOutput(new tbc.Transaction.Output({
            script: ftCodeSell,
            satoshis: ftCodeDust,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: ftTapeSell,
            satoshis: 0,
        }));
        if (ftAmount < tapeAmountSum) {
            const ftCodeChange = token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress);
            const ftTapeChange = token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex);
            tx.addOutput(new tbc.Transaction.Output({
                script: ftCodeChange,
                satoshis: ftCodeDust,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: ftTapeChange,
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        tx.feePerKb(80);
        for (let i = 0; i < ftutxos.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, (tx) => {
                const unlockingScript = new token_1.TBCLOPToken(ftAId).getFTunlock(privateKey, tx, preTXs[i], prepreTxData[i], i, ftutxos[i].outputIndex, isCoinA);
                return unlockingScript;
            });
        }
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async cancelTokenSellOrderWithPrivateKeyOnline(privateKey, sellutxo) {
        const network = "https://api.tbcdev.org/api/tbc/";
        const sellPreTX = await API.fetchTXraw(sellutxo.txId, network);
        const ftutxo = (0, util_1.buildUTXO)(sellPreTX, sellutxo.outputIndex + 1, true);
        const ftPreTX = sellPreTX;
        const ftPrePreTxData = await (0, token_1.fetchTokenProof)(ftPreTX, ftutxo.outputIndex, network);
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const sellData = TBCLOP.getTokenOrderData(sellutxo.script);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const ftVersion = (0, token_1.getFTVersion)(ftutxo.script, isCoin);
        const tx = new tbc.Transaction();
        tx.from(sellutxo).from(ftutxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(tapeAmountSum, tapeAmountSetIn, 1);
        if (changeHex !=
            "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000") {
            throw new Error("Change amount is not zero");
        }
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, sellData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex(), amountHex),
            satoshis: 0,
        }));
        tx.change(sellData.holdAddress);
        tx.feePerKb(80);
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const sig = tx.getSignature(0, privateKey);
            const pubKey = privateKey.toPublicKey().toString();
            return tbc.Script.fromASM(`${sig} ${pubKey} OP_2`);
        });
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = new token_1.TBCLOPToken(sellData.ftAId).getFTunlockSwap(privateKey, tx, ftPreTX, ftPrePreTxData, sellPreTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async makeTokenBuyOrderWithPrivateKeyOnline(privateKey, taxAddress, saleVolume, unitPrice, feeRate, ftAId, ftBId) {
        if (!isPositiveBigInt(saleVolume) || !isPositiveBigInt(unitPrice))
            throw new Error("SaleVolume and UnitPrice must be positive bigint");
        if (isNegativeBigInt(feeRate))
            throw new Error("FeeRate must be non-negative bigint");
        if (!(0, util_1._isValidSHA256Hash)(ftAId) || !(0, util_1._isValidSHA256Hash)(ftBId))
            throw new Error("FTID must be a valid SHA256 hash string");
        const network = "https://api.tbcdev.org/api/tbc/";
        const TokenA = new token_1.TBCLOPToken(ftAId);
        const TokenB = new token_1.TBCLOPToken(ftBId);
        let TokenInfoA;
        try {
            TokenInfoA = (await API.fetchCoinInfo(TokenA.contractTxid, network))
                .coinInfo;
        }
        catch {
            TokenInfoA = await API.fetchFtInfo(TokenA.contractTxid, network);
        }
        let TokenInfoB;
        try {
            TokenInfoB = (await API.fetchCoinInfo(TokenB.contractTxid, network))
                .coinInfo;
        }
        catch {
            TokenInfoB = await API.fetchFtInfo(TokenB.contractTxid, network);
        }
        const ftbutxo_codeScript = stableCoin
            .buildFTtransferCode(TokenInfoB.codeScript, privateKey.toAddress().toString())
            .toBuffer()
            .toString("hex");
        this.tokenAModern = (0, token_1.tokenKind)(TokenInfoA.codeScript) !== "legacy";
        this.tokenBModern = (0, token_1.tokenKind)(TokenInfoB.codeScript) !== "legacy";
        const isCoinA = (0, token_1.isCoinCodeScript)(TokenInfoA.codeScript);
        const partialOffsetA = (0, token_1.getFTPartialOffset)(TokenInfoA.codeScript);
        this.ftAContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(TokenInfoA.codeScript, "hex").subarray(0, partialOffsetA));
        const isCoinB = (0, token_1.isCoinCodeScript)(TokenInfoB.codeScript);
        const partialOffsetB = (0, token_1.getFTPartialOffset)(TokenInfoB.codeScript);
        this.ftBContractPartialHash = partialSha256.calculate_partial_hash(Buffer.from(TokenInfoB.codeScript, "hex").subarray(0, partialOffsetB));
        const requiredAmount = (saleVolume * unitPrice) / this.precision;
        const ftutxos = isCoinB
            ? await API.fetchCoinUTXOs(TokenB.contractTxid, privateKey.toAddress().toString(), requiredAmount, ftbutxo_codeScript, network, 5)
            : await API.fetchFtUTXOs(ftBId, privateKey.toAddress().toString(), ftbutxo_codeScript, network, requiredAmount);
        let preTXs = [];
        let prepreTxData = [];
        for (let i = 0; i < ftutxos.length; i++) {
            preTXs.push(await API.fetchTXraw(ftutxos[i].txId, network)); //获取每个ft输入的父交易
            prepreTxData.push(await (0, token_1.fetchTokenProof)(preTXs[i], ftutxos[i].outputIndex, network)); //获取每个ft输入的爷交易
        }
        const utxos = await API.fetchUTXO(privateKey, utxoFee, network);
        const holdAddress = privateKey.toAddress().toString();
        this.type = "buy";
        this.holdAddress = holdAddress;
        this.saleVolume = saleVolume;
        this.unitPrice = unitPrice;
        this.feeRate = feeRate;
        this.ftAContractId = ftAId;
        this.ftBContractId = ftBId;
        const tx = new tbc.Transaction();
        tx.from(ftutxos);
        tx.from(utxos);
        applyCoinInputLockTimes(tx, ftutxos.map((ftutxo, i) => ({
            inputIndex: i,
            isCoin: isCoinB,
            preTX: preTXs[i],
            preTxVout: ftutxo.outputIndex,
        })));
        // Buy Order Output
        const buyOrder = this.getTokenBuyOrderCode(taxAddress);
        tx.addOutput(new tbc.Transaction.Output({
            script: buyOrder,
            satoshis: this.buyCodeDust,
        }));
        //FT Code Buy Output
        const ftAmount = requiredAmount;
        const tapeAmountSetIn = [];
        let tapeAmountSum = BigInt(0);
        for (let i = 0; i < ftutxos.length; i++) {
            tapeAmountSetIn.push(ftutxos[i].ftBalance);
            tapeAmountSum += BigInt(tapeAmountSetIn[i]);
        }
        let { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(ftAmount, tapeAmountSetIn);
        const ftCode = ftutxos[0].script;
        const ftTape = preTXs[0].outputs[ftutxos[0].outputIndex + 1].script.toHex();
        const buyOrderHash160 = tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(buyOrder.toBuffer())).toString("hex");
        const ftCodeBuy = token_1.TBCLOPToken.buildFTtransferCode(ftCode, buyOrderHash160);
        const ftTapeBuy = token_1.TBCLOPToken.buildFTtransferTape(ftTape, amountHex);
        const ftCodeDust = ftutxos[0].satoshis;
        tx.addOutput(new tbc.Transaction.Output({
            script: ftCodeBuy,
            satoshis: ftCodeDust,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: ftTapeBuy,
            satoshis: 0,
        }));
        if (ftAmount < tapeAmountSum) {
            const ftCodeChange = token_1.TBCLOPToken.buildFTtransferCode(ftCode, holdAddress);
            const ftTapeChange = token_1.TBCLOPToken.buildFTtransferTape(ftTape, changeHex);
            tx.addOutput(new tbc.Transaction.Output({
                script: ftCodeChange,
                satoshis: ftCodeDust,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: ftTapeChange,
                satoshis: 0,
            }));
        }
        tx.change(holdAddress);
        tx.feePerKb(80);
        for (let i = 0; i < ftutxos.length; i++) {
            tx.setInputScript({
                inputIndex: i,
            }, (tx) => {
                const unlockingScript = new token_1.TBCLOPToken(ftBId).getFTunlock(privateKey, tx, preTXs[i], prepreTxData[i], i, ftutxos[i].outputIndex, isCoinB);
                return unlockingScript;
            });
        }
        tx.sign(privateKey);
        tx.seal();
        const txraw = tx.uncheckedSerialize();
        // console.log(tx.verify());
        // console.log(tx.toObject());
        return txraw;
    }
    async cancelTokenBuyOrderWithPrivateKeyOnline(privateKey, buyutxo) {
        const network = "https://api.tbcdev.org/api/tbc/";
        const buyPreTX = await API.fetchTXraw(buyutxo.txId, network);
        const ftutxo = (0, util_1.buildUTXO)(buyPreTX, buyutxo.outputIndex + 1, true);
        const ftPreTX = buyPreTX;
        const ftPrePreTxData = await (0, token_1.fetchTokenProof)(ftPreTX, ftutxo.outputIndex, network);
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const buyData = TBCLOP.getTokenOrderData(buyutxo.script);
        const isCoin = (0, token_1.isCoinCodeScript)(ftutxo.script);
        const ftVersion = (0, token_1.getFTVersion)(ftutxo.script, isCoin);
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(ftutxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin,
                preTX: ftPreTX,
                preTxVout: ftutxo.outputIndex,
            },
        ]);
        const tapeAmountSetIn = [];
        tapeAmountSetIn.push(ftutxo.ftBalance);
        const tapeAmountSum = BigInt(tapeAmountSetIn[0]);
        const { amountHex, changeHex } = token_1.TBCLOPToken.buildTapeAmount(tapeAmountSum, tapeAmountSetIn, 1);
        if (changeHex !=
            "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000") {
            throw new Error("Change amount is not zero");
        }
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferCode(ftutxo.script, buyData.holdAddress),
            satoshis: ftutxo.satoshis,
        }));
        tx.addOutput(new tbc.Transaction.Output({
            script: token_1.TBCLOPToken.buildFTtransferTape(ftPreTX.outputs[ftutxo.outputIndex + 1].script.toHex(), amountHex),
            satoshis: 0,
        }));
        tx.change(buyData.holdAddress);
        tx.feePerKb(80);
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => {
            const sig = tx.getSignature(0, privateKey);
            const pubKey = privateKey.toPublicKey().toString();
            return tbc.Script.fromASM(`${sig} ${pubKey} OP_2`);
        });
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => {
            const unlockingScript = new token_1.TBCLOPToken(buyData.ftBId).getFTunlockSwap(privateKey, tx, ftPreTX, ftPrePreTxData, buyPreTX, 1, ftutxo.outputIndex, ftVersion, isCoin);
            return unlockingScript;
        });
        tx.sign(privateKey);
        tx.seal();
        // console.log(tx.verify());
        const txraw = tx.uncheckedSerialize();
        return txraw;
    }
    async matchTokenOrderOnline(privateKey, buyutxo, sellutxo, ftaFeeAddress, ftbFeeAddress) {
        if (!tbc.Address.isValid(ftaFeeAddress) ||
            !tbc.Address.isValid(ftbFeeAddress))
            throw new Error("Invalid fee address");
        const network = "https://api.tbcdev.org/api/tbc/";
        const buyPreTX = await API.fetchTXraw(buyutxo.txId, network);
        const sellPreTX = await API.fetchTXraw(sellutxo.txId, network);
        const buyFtUtxo = (0, util_1.buildUTXO)(buyPreTX, buyutxo.outputIndex + 1, true);
        const sellFtUtxo = (0, util_1.buildUTXO)(sellPreTX, sellutxo.outputIndex + 1, true);
        const buyFtPrePreTxData = await (0, token_1.fetchTokenProof)(buyPreTX, buyFtUtxo.outputIndex, network);
        const sellFtPrePreTxData = await (0, token_1.fetchTokenProof)(sellPreTX, sellFtUtxo.outputIndex, network);
        const utxos = [await API.fetchUTXO(privateKey, utxoFee, network)];
        const buyData = TBCLOP.getTokenOrderData(buyutxo.script);
        const sellData = TBCLOP.getTokenOrderData(sellutxo.script);
        if (buyData.ftAId !== sellData.ftAId || buyData.ftBId !== sellData.ftBId)
            throw new Error("Token order pair mismatch");
        if (buyData.ftAPartialHash !== sellData.ftAPartialHash ||
            buyData.ftBPartialHash !== sellData.ftBPartialHash)
            throw new Error("Token order code hash mismatch");
        if (buyData.unitPrice !== sellData.unitPrice)
            throw new Error("Token order unitPrice mismatch");
        const matchedAAmount = buyData.saleVolume < sellData.saleVolume
            ? buyData.saleVolume
            : sellData.saleVolume;
        const tokenATaxAmount = (matchedAAmount * buyData.feeRate) / this.precision;
        const tokenABuyerAmount = matchedAAmount - tokenATaxAmount;
        const newSellOrderAmount = sellData.saleVolume - matchedAAmount;
        const tokenBPayAmount = (matchedAAmount * sellData.unitPrice) / this.precision;
        const tokenBTaxAmount = (tokenBPayAmount * sellData.feeRate) / this.precision;
        const tokenBSellerAmount = tokenBPayAmount - tokenBTaxAmount;
        const newBuyOrderAmount = buyData.saleVolume - matchedAAmount;
        if (tokenABuyerAmount <= 0n || tokenBSellerAmount <= 0n)
            throw new Error("Matched amount is too small after fee");
        if (BigInt(sellFtUtxo.ftBalance) < matchedAAmount)
            throw new Error("Sell order FT balance is insufficient");
        if (BigInt(buyFtUtxo.ftBalance) < tokenBPayAmount)
            throw new Error("Buy order FT balance is insufficient");
        const tx = new tbc.Transaction();
        tx.from(buyutxo).from(buyFtUtxo).from(sellutxo).from(sellFtUtxo).from(utxos);
        applyCoinInputLockTimes(tx, [
            {
                inputIndex: 1,
                isCoin: (0, token_1.isCoinCodeScript)(buyFtUtxo.script),
                preTX: buyPreTX,
                preTxVout: buyFtUtxo.outputIndex,
            },
            {
                inputIndex: 3,
                isCoin: (0, token_1.isCoinCodeScript)(sellFtUtxo.script),
                preTX: sellPreTX,
                preTxVout: sellFtUtxo.outputIndex,
            },
        ]);
        const addFTPair = (codeScript, tapeScript, amountHex, addressOrHash, satoshis) => {
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferCode(codeScript, addressOrHash),
                satoshis,
            }));
            tx.addOutput(new tbc.Transaction.Output({
                script: token_1.TBCLOPToken.buildFTtransferTape(tapeScript, amountHex),
                satoshis: 0,
            }));
        };
        const tokenATape = sellPreTX.outputs[sellFtUtxo.outputIndex + 1].script.toHex();
        const tokenBTape = buyPreTX.outputs[buyFtUtxo.outputIndex + 1].script.toHex();
        const tokenABalance = BigInt(sellFtUtxo.ftBalance);
        const tokenBBalance = BigInt(buyFtUtxo.ftBalance);
        const { amountHex: tokenABuyerAmountHex } = token_1.TBCLOPToken.buildTapeAmount(tokenABuyerAmount, [tokenABalance], 3);
        const { amountHex: tokenATaxAmountHex, changeHex: tokenAChangeHex, } = token_1.TBCLOPToken.buildTapeAmount(tokenATaxAmount, [tokenABalance - tokenABuyerAmount], 3);
        const { amountHex: tokenBSellerAmountHex } = token_1.TBCLOPToken.buildTapeAmount(tokenBSellerAmount, [tokenBBalance], 1);
        const { amountHex: tokenBTaxAmountHex, changeHex: tokenBChangeHex, } = token_1.TBCLOPToken.buildTapeAmount(tokenBTaxAmount, [tokenBBalance - tokenBSellerAmount], 1);
        addFTPair(buyFtUtxo.script, tokenBTape, tokenBSellerAmountHex, sellData.holdAddress, buyFtUtxo.satoshis);
        addFTPair(buyFtUtxo.script, tokenBTape, tokenBTaxAmountHex, ftbFeeAddress, buyFtUtxo.satoshis);
        addFTPair(sellFtUtxo.script, tokenATape, tokenABuyerAmountHex, buyData.holdAddress, sellFtUtxo.satoshis);
        addFTPair(sellFtUtxo.script, tokenATape, tokenATaxAmountHex, ftaFeeAddress, sellFtUtxo.satoshis);
        const feeChangeAddress = tbc.Script.fromHex(utxos[0].script)
            .toAddress()
            .toString();
        const changeOutputIndex = tx.outputs.length;
        tx.to(feeChangeAddress, 1);
        if (newSellOrderAmount > 0n) {
            if (tokenAChangeHex === zeroFtTapeAmount)
                throw new Error("Sell order remains but TokenA change is zero");
            const newSellOrderCodeScript = TBCLOP.updateTokenSaleVolume(sellutxo.script, newSellOrderAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newSellOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            addFTPair(sellFtUtxo.script, tokenATape, tokenAChangeHex, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newSellOrderCodeScript.toBuffer())).toString("hex"), sellFtUtxo.satoshis);
        }
        else if (newBuyOrderAmount > 0n) {
            if (tokenBChangeHex === zeroFtTapeAmount)
                throw new Error("Buy order remains but TokenB change is zero");
            const newBuyOrderCodeScript = TBCLOP.updateTokenSaleVolume(buyutxo.script, newBuyOrderAmount);
            tx.addOutput(new tbc.Transaction.Output({
                script: newBuyOrderCodeScript,
                satoshis: this.buyCodeDust,
            }));
            addFTPair(buyFtUtxo.script, tokenBTape, tokenBChangeHex, tbc.crypto.Hash.sha256ripemd160(tbc.crypto.Hash.sha256(newBuyOrderCodeScript.toBuffer())).toString("hex"), buyFtUtxo.satoshis);
        }
        const inputSatoshis = buyutxo.satoshis +
            buyFtUtxo.satoshis +
            sellutxo.satoshis +
            sellFtUtxo.satoshis +
            utxos.reduce((sum, utxo) => sum + utxo.satoshis, 0);
        const outputSatoshisWithoutChange = tx.outputs.reduce((sum, output, index) => index === changeOutputIndex ? sum : sum + output.satoshis, 0);
        const txSize = tx.getEstimateSize() + 2 * 1000 + 2 * 2000;
        const fee = txSize < 1000 ? 80 : Math.ceil((txSize / 1000) * 80);
        const changeAmount = inputSatoshis - outputSatoshisWithoutChange - fee;
        if (changeAmount < 24)
            throw new Error("Insufficient TBC fee UTXO for token match order");
        tx.outputs[changeOutputIndex].satoshis = changeAmount;
        tx.setInputScript({
            inputIndex: 0,
        }, (tx) => this.getTokenOrderUnlock(tx, buyPreTX, buyutxo.outputIndex));
        const buyFtIsCoin = (0, token_1.isCoinCodeScript)(buyFtUtxo.script);
        const buyFtVersion = (0, token_1.getFTVersion)(buyFtUtxo.script, buyFtIsCoin);
        tx.setInputScript({
            inputIndex: 1,
        }, (tx) => new token_1.TBCLOPToken(buyData.ftBId).getFTunlockSwap(privateKey, tx, buyPreTX, buyFtPrePreTxData, buyPreTX, 1, buyFtUtxo.outputIndex, buyFtVersion, buyFtIsCoin, true));
        tx.setInputScript({
            inputIndex: 2,
        }, (tx) => this.getTokenOrderUnlock(tx, sellPreTX, sellutxo.outputIndex));
        const sellFtIsCoin = (0, token_1.isCoinCodeScript)(sellFtUtxo.script);
        const sellFtVersion = (0, token_1.getFTVersion)(sellFtUtxo.script, sellFtIsCoin);
        tx.setInputScript({
            inputIndex: 3,
        }, (tx) => new token_1.TBCLOPToken(sellData.ftAId).getFTunlockSwap(privateKey, tx, sellPreTX, sellFtPrePreTxData, sellPreTX, 3, sellFtUtxo.outputIndex, sellFtVersion, sellFtIsCoin, true));
        finalizeMatch(tx, privateKey, 8);
        return tx.uncheckedSerialize();
    }
    getOrderUnlock(currentTX, preTX, preTxVout) {
        const preTxData = (0, tbc_lop_unlock_1.getPreTxData)(preTX, preTxVout, 1);
        const currentTxData = (0, tbc_lop_unlock_1.getCurrentTxOutputsData)(currentTX);
        const optionHex = "51";
        const unlockingScript = tbc.Script.fromHex(`${currentTxData}${preTxData}${optionHex}`);
        // console.log("Unlocking Script:", unlockingScript.toASM());
        return unlockingScript;
    }
    getTokenOrderUnlock(currentTX, preTX, preTxVout) {
        const preTxData = (0, tbc_lop_unlock_1.getPreTxData)(preTX, preTxVout, 1);
        const currentTxData = (0, tbc_lop_unlock_1.getCurrentTxOutputsData)(currentTX, 12);
        const optionHex = "51";
        const unlockingScript = tbc.Script.fromHex(`${currentTxData}${preTxData}${optionHex}`);
        return unlockingScript;
    }
    getSellOrderCode(isCoin, taxAddress, ftCodeSize = isCoin ? "dc07" : "5c07") {
        return (0, order_template_1.buildOrderPrefix)("orderBookSell", this.holdAddress, taxAddress, ftCodeSize)
            .add(this.buildOrderData());
    }
    getBuyOrderCode(isCoin, taxAddress, ftCodeSize = isCoin ? "dc07" : "5c07") {
        return (0, order_template_1.buildOrderPrefix)("orderBookBuy", this.holdAddress, taxAddress, ftCodeSize)
            .add(this.buildOrderData());
    }
    // Token covenants consume twelve parent outputs (four witness fields each).
    // Current outputs are B recipient/fee, A recipient/fee, TBC change, then optional
    // order + Code/Tape continuation. Both orders verify the asset pair. The order
    // being continued also verifies its owner, fee and price.
    getTokenSellOrderCode(taxAddress, modernA = this.tokenAModern, modernB = this.tokenBModern) {
        return (0, order_template_1.buildTokenOrderPrefix)("token_sell", this.holdAddress, taxAddress, modernA, modernB)
            .add(this.buildTokenOrderData());
    }
    getTokenBuyOrderCode(taxAddress, modernA = this.tokenAModern, modernB = this.tokenBModern) {
        return (0, order_template_1.buildTokenOrderPrefix)("token_buy", this.holdAddress, taxAddress, modernA, modernB)
            .add(this.buildTokenOrderData());
    }
    buildOrderData() {
        const amountLength = "08";
        const addressLength = "14";
        const hashLength = "20";
        const writer = new tbc.encoding.BufferWriter();
        writer.write(Buffer.from(addressLength, "hex"));
        writer.write(Buffer.from(new tbc.Address(this.holdAddress).hashBuffer.toString("hex"), "hex"));
        writer.write(Buffer.from(amountLength, "hex"));
        const saleVolumeBN = new BN(this.saleVolume.toString());
        writer.writeUInt64LEBN(saleVolumeBN);
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftAContractPartialHash, "hex"));
        writer.write(Buffer.from(amountLength, "hex"));
        const feeRateBN = new BN(this.feeRate.toString());
        writer.writeUInt64LEBN(feeRateBN);
        writer.write(Buffer.from(amountLength, "hex"));
        const unitPriceBN = new BN(this.unitPrice.toString());
        writer.writeUInt64LEBN(unitPriceBN);
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftAContractId, "hex"));
        const orderData = tbc.Script.fromBuffer(writer.toBuffer());
        return orderData;
    }
    buildTokenOrderData() {
        const amountLength = "08";
        const addressLength = "14";
        const hashLength = "20";
        const writer = new tbc.encoding.BufferWriter();
        writer.write(Buffer.from(addressLength, "hex"));
        writer.write(Buffer.from(new tbc.Address(this.holdAddress).hashBuffer.toString("hex"), "hex"));
        writer.write(Buffer.from(amountLength, "hex"));
        const saleVolumeBN = new BN(this.saleVolume.toString());
        writer.writeUInt64LEBN(saleVolumeBN);
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftAContractPartialHash, "hex"));
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftBContractPartialHash, "hex"));
        writer.write(Buffer.from(amountLength, "hex"));
        const feeRateBN = new BN(this.feeRate.toString());
        writer.writeUInt64LEBN(feeRateBN);
        writer.write(Buffer.from(amountLength, "hex"));
        const unitPriceBN = new BN(this.unitPrice.toString());
        writer.writeUInt64LEBN(unitPriceBN);
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftAContractId, "hex"));
        writer.write(Buffer.from(hashLength, "hex"));
        writer.write(Buffer.from(this.ftBContractId, "hex"));
        const orderData = tbc.Script.fromBuffer(writer.toBuffer());
        return orderData;
    }
    static updateSaleVolume(codeScript, newSaleVolume) {
        const script = tbc.Script.fromHex(codeScript);
        const dataStartIndex = script.chunks.length - 6;
        const newSaleVolumeBN = new BN(newSaleVolume.toString());
        const newSaleVolumeBuf = new tbc.encoding.BufferWriter()
            .writeUInt64LEBN(newSaleVolumeBN)
            .toBuffer();
        script.chunks[dataStartIndex + 1].buf = newSaleVolumeBuf;
        const newCodeScript = tbc.Script.fromASM(script.toASM());
        return newCodeScript;
    }
    static updateTokenSaleVolume(codeScript, newSaleVolume) {
        const script = tbc.Script.fromHex(codeScript);
        const dataStartIndex = script.chunks.length - 8;
        const newSaleVolumeBN = new BN(newSaleVolume.toString());
        const newSaleVolumeBuf = new tbc.encoding.BufferWriter()
            .writeUInt64LEBN(newSaleVolumeBN)
            .toBuffer();
        script.chunks[dataStartIndex + 1].buf = newSaleVolumeBuf;
        const newCodeScript = tbc.Script.fromASM(script.toASM());
        return newCodeScript;
    }
    static getOrderData(codeScript) {
        const script = tbc.Script.fromHex(codeScript);
        const dataStartIndex = script.chunks.length - 6;
        const holdAddressHash = script.chunks[dataStartIndex].buf.toString("hex");
        const holdAddress = tbc.Address.fromHex("00" + holdAddressHash).toString();
        // console.log(holdAddressHash, holdAddress);
        const saleVolume = BigInt(new BN(script.chunks[dataStartIndex + 1].buf, 10, "le").toString());
        const ftPartialHash = script.chunks[dataStartIndex + 2].buf.toString("hex");
        const feeRate = BigInt(new BN(script.chunks[dataStartIndex + 3].buf, 10, "le").toString());
        const unitPrice = BigInt(new BN(script.chunks[dataStartIndex + 4].buf, 10, "le").toString());
        const ftId = script.chunks[dataStartIndex + 5].buf.toString("hex");
        // console.log(saleVolume, ftPartialHash, feeRate, unitPrice, ftId);
        return {
            holdAddress: holdAddress,
            saleVolume: saleVolume,
            ftPartialHash: ftPartialHash,
            feeRate: feeRate,
            unitPrice: unitPrice,
            ftId: ftId,
        };
    }
    static getTokenOrderData(codeScript) {
        const script = tbc.Script.fromHex(codeScript);
        const dataStartIndex = script.chunks.length - 8;
        const holdAddressHash = script.chunks[dataStartIndex].buf.toString("hex");
        const holdAddress = tbc.Address.fromHex("00" + holdAddressHash).toString();
        // console.log(holdAddressHash, holdAddress);
        const saleVolume = BigInt(new BN(script.chunks[dataStartIndex + 1].buf, 10, "le").toString());
        const ftAPartialHash = script.chunks[dataStartIndex + 2].buf.toString("hex");
        const ftBPartialHash = script.chunks[dataStartIndex + 3].buf.toString("hex");
        const feeRate = BigInt(new BN(script.chunks[dataStartIndex + 4].buf, 10, "le").toString());
        const unitPrice = BigInt(new BN(script.chunks[dataStartIndex + 5].buf, 10, "le").toString());
        const ftAId = script.chunks[dataStartIndex + 6].buf.toString("hex");
        const ftBId = script.chunks[dataStartIndex + 7].buf.toString("hex");
        // console.log(saleVolume, ftAPartialHash, ftBPartialHash, feeRate, unitPrice, ftAId, ftBId);
        return {
            holdAddress: holdAddress,
            saleVolume: saleVolume,
            ftAPartialHash: ftAPartialHash,
            ftBPartialHash: ftBPartialHash,
            feeRate: feeRate,
            unitPrice: unitPrice,
            ftAId: ftAId,
            ftBId: ftBId,
        };
    }
    static placeHolderP2pkhOutput() {
        return tbc.Script.fromASM(`OP_FALSE OP_RETURN ffffffffffffffffffffffffffffffffffffffffffff`);
    }
}
function isPositiveBigInt(param) {
    if (param > 0n)
        return true;
    return false;
}
function isNegativeBigInt(param) {
    if (param < 0n)
        return true;
    return false;
}
module.exports = TBCLOP;
