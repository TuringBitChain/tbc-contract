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
exports.TBC_AMM_MIN_TBC_OUTPUT_SAT = void 0;
exports.resolveSwapFeePolicy = resolveSwapFeePolicy;
exports.calculateSwapFees = calculateSwapFees;
exports.deriveFeeRecipient = deriveFeeRecipient;
exports.assertPoolFeeRecipient = assertPoolFeeRecipient;
exports.buildPoolServiceFeeOutput = buildPoolServiceFeeOutput;
const tbc = __importStar(require("tbc-lib-js"));
const tape_1 = require("./tape");
/** TBC AMM P2PKH outputs, including positive service fees, use the 10-sat floor. */
exports.TBC_AMM_MIN_TBC_OUTPUT_SAT = 10n;
/** Resolve explicit rates and the single recipient for the non-LP fee shares. */
function resolveSwapFeePolicy(rates, feeAddress) {
    if (!rates || typeof rates !== 'object')
        throw new Error('TBC AMM: Pool fee rates are required');
    let totalFeeBps = 0;
    for (const key of ['lpFeeRate', 'taxFeeRate', 'serviceProviderFeeRate', 'protocolFeeRate']) {
        if (!Number.isSafeInteger(rates[key]) || rates[key] < 0 || rates[key] > 0xffff)
            throw new Error(`TBC AMM: ${key} must be uint16`);
        totalFeeBps += rates[key];
    }
    if (totalFeeBps >= 10_000)
        throw new Error('TBC AMM: total Swap fee rate must be less than 10000 basis points');
    const recipient = deriveFeeRecipient(feeAddress);
    return Object.freeze({
        lpFeeRate: rates.lpFeeRate,
        taxFeeRate: rates.taxFeeRate,
        serviceProviderFeeRate: rates.serviceProviderFeeRate,
        protocolFeeRate: rates.protocolFeeRate,
        totalFeeBps,
        lpFeeBps: rates.lpFeeRate,
        serviceFeeAddress: recipient.address,
        servicePayoutThresholdSat: exports.TBC_AMM_MIN_TBC_OUTPUT_SAT,
    });
}
function validatePolicy(supplied) {
    if (!supplied || typeof supplied !== 'object')
        throw new Error('TBC AMM: Swap fee policy is required');
    const canonical = resolveSwapFeePolicy(supplied, supplied.serviceFeeAddress);
    if (supplied.totalFeeBps !== canonical.totalFeeBps ||
        supplied.lpFeeBps !== canonical.lpFeeBps ||
        supplied.serviceFeeAddress !== canonical.serviceFeeAddress ||
        supplied.servicePayoutThresholdSat !== exports.TBC_AMM_MIN_TBC_OUTPUT_SAT) {
        throw new Error('TBC AMM: unsupported or modified Swap fee policy');
    }
    return canonical;
}
/** Non-LP fees use floor(total) - floor(LP), not floor(the combined non-LP rate). */
function calculateSwapFees(baseTbcSat, supplied) {
    (0, tape_1.assertPoolAmount)(baseTbcSat, 'Swap fee baseTbcSat');
    const selected = validatePolicy(supplied);
    const totalFeeSat = (baseTbcSat * BigInt(selected.totalFeeBps)) / 10000n;
    const lpFeeSat = (baseTbcSat * BigInt(selected.lpFeeBps)) / 10000n;
    const serviceFeeAccruedSat = totalFeeSat - lpFeeSat;
    const serviceFeePaidSat = serviceFeeAccruedSat >= selected.servicePayoutThresholdSat ? serviceFeeAccruedSat : 0n;
    const serviceFeeRetainedSat = serviceFeeAccruedSat - serviceFeePaidSat;
    return Object.freeze({
        baseTbcSat,
        totalFeeSat,
        lpFeeSat,
        serviceFeeAccruedSat,
        serviceFeePaidSat,
        serviceFeeRetainedSat,
        poolFeeRetainedSat: totalFeeSat - serviceFeePaidSat,
        netAmountSat: baseTbcSat - totalFeeSat,
    });
}
function deriveFeeRecipient(address) {
    if (typeof address !== 'string')
        throw new Error('TBC AMM: fee recipient must be a P2PKH address');
    const parsed = tbc.Address.fromString(address);
    if (!parsed.isPayToPublicKeyHash())
        throw new Error('TBC AMM: fee recipient must be P2PKH, not P2SH');
    const feePubKeyHash20 = Buffer.from(parsed.hashBuffer);
    if (feePubKeyHash20.length !== 20)
        throw new Error('TBC AMM: fee recipient public-key hash must be 20 bytes');
    const feeP2pkhScript25 = tbc.Script.fromBuffer(Buffer.concat([Buffer.from('76a914', 'hex'), feePubKeyHash20, Buffer.from('88ac', 'hex')]));
    return {
        address: parsed.toString(),
        feePubKeyHash20,
        feeP2pkhScript25,
        feeScriptHash32: tbc.crypto.Hash.sha256(feeP2pkhScript25.toBuffer()),
    };
}
function assertPoolFeeRecipient(scriptHash, supplied) {
    const recipient = deriveFeeRecipient(validatePolicy(supplied).serviceFeeAddress);
    if (!Buffer.isBuffer(scriptHash) ||
        scriptHash.length !== 32 ||
        !scriptHash.equals(recipient.feeScriptHash32)) {
        throw new Error("TBC AMM: TbcFeeScriptHash must equal SHA256 of the fee recipient's full P2PKH script");
    }
    return recipient;
}
/** Zero-fee outputs remain present at the operation's fixed vout. */
function buildPoolServiceFeeOutput(fees, recipient) {
    (0, tape_1.assertPoolAmount)(fees.serviceFeePaidSat, 'serviceFeePaidSat');
    if (fees.serviceFeePaidSat > 0n && fees.serviceFeePaidSat < exports.TBC_AMM_MIN_TBC_OUTPUT_SAT)
        throw new Error('TBC AMM: positive service fee output must be at least 10 sat');
    if (fees.serviceFeePaidSat > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error('TBC AMM: service fee cannot be represented safely in Transaction.Output');
    const expected = deriveFeeRecipient(recipient.address);
    if (!expected.feeP2pkhScript25.toBuffer().equals(recipient.feeP2pkhScript25.toBuffer()) ||
        !expected.feeScriptHash32.equals(recipient.feeScriptHash32))
        throw new Error('TBC AMM: inconsistent fee recipient');
    return new tbc.Transaction.Output({
        satoshis: Number(fees.serviceFeePaidSat),
        script: fees.serviceFeePaidSat === 0n ? tbc.Script.fromHex('006a') : expected.feeP2pkhScript25,
    });
}
