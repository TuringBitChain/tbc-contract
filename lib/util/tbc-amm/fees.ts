import * as tbc from 'tbc-lib-js';
import { assertPoolAmount, PoolFeeRates } from './tape';

/** TBC AMM P2PKH outputs, including positive service fees, use the 10-sat floor. */
export const TBC_AMM_MIN_TBC_OUTPUT_SAT = 10n;

export interface SwapFeePolicy extends PoolFeeRates {
  readonly totalFeeBps: number;
  readonly lpFeeBps: number;
  readonly serviceFeeAddress: string;
  readonly servicePayoutThresholdSat: 10n;
}
export interface SwapFeeBreakdown {
  readonly baseTbcSat: bigint;
  readonly totalFeeSat: bigint;
  readonly lpFeeSat: bigint;
  readonly serviceFeeAccruedSat: bigint;
  readonly serviceFeePaidSat: bigint;
  readonly serviceFeeRetainedSat: bigint;
  readonly poolFeeRetainedSat: bigint;
  readonly netAmountSat: bigint;
}
/** Resolve explicit rates and the single recipient for the non-LP fee shares. */
export function resolveSwapFeePolicy(rates: PoolFeeRates, feeAddress: string): SwapFeePolicy {
  if (!rates || typeof rates !== 'object')
    throw new Error('TBC AMM: Pool fee rates are required');
  let totalFeeBps = 0;
  for (const key of ['lpFeeRate', 'taxFeeRate', 'serviceProviderFeeRate', 'protocolFeeRate'] as const) {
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
    servicePayoutThresholdSat: TBC_AMM_MIN_TBC_OUTPUT_SAT,
  });
}
function validatePolicy(supplied: SwapFeePolicy): SwapFeePolicy {
  if (!supplied || typeof supplied !== 'object')
    throw new Error('TBC AMM: Swap fee policy is required');
  const canonical = resolveSwapFeePolicy(supplied, supplied.serviceFeeAddress);
  if (
    supplied.totalFeeBps !== canonical.totalFeeBps ||
    supplied.lpFeeBps !== canonical.lpFeeBps ||
    supplied.serviceFeeAddress !== canonical.serviceFeeAddress ||
    supplied.servicePayoutThresholdSat !== TBC_AMM_MIN_TBC_OUTPUT_SAT
  ) {
    throw new Error('TBC AMM: unsupported or modified Swap fee policy');
  }
  return canonical;
}

/** Non-LP fees use floor(total) - floor(LP), not floor(the combined non-LP rate). */
export function calculateSwapFees(baseTbcSat: bigint, supplied: SwapFeePolicy): SwapFeeBreakdown {
  assertPoolAmount(baseTbcSat, 'Swap fee baseTbcSat');
  const selected = validatePolicy(supplied);
  const totalFeeSat = (baseTbcSat * BigInt(selected.totalFeeBps)) / 10_000n;
  const lpFeeSat = (baseTbcSat * BigInt(selected.lpFeeBps)) / 10_000n;
  const serviceFeeAccruedSat = totalFeeSat - lpFeeSat;
  const serviceFeePaidSat =
    serviceFeeAccruedSat >= selected.servicePayoutThresholdSat ? serviceFeeAccruedSat : 0n;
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

export interface FeeRecipient {
  readonly address: string;
  readonly feePubKeyHash20: Buffer;
  readonly feeP2pkhScript25: tbc.Script;
  readonly feeScriptHash32: Buffer;
}

export function deriveFeeRecipient(address: string): FeeRecipient {
  if (typeof address !== 'string') throw new Error('TBC AMM: fee recipient must be a P2PKH address');
  const parsed = tbc.Address.fromString(address);
  if (!(parsed as tbc.Address & { isPayToPublicKeyHash(): boolean }).isPayToPublicKeyHash())
    throw new Error('TBC AMM: fee recipient must be P2PKH, not P2SH');
  const feePubKeyHash20 = Buffer.from(parsed.hashBuffer);
  if (feePubKeyHash20.length !== 20)
    throw new Error('TBC AMM: fee recipient public-key hash must be 20 bytes');
  const feeP2pkhScript25 = tbc.Script.fromBuffer(
    Buffer.concat([Buffer.from('76a914', 'hex'), feePubKeyHash20, Buffer.from('88ac', 'hex')])
  );
  return {
    address: parsed.toString(),
    feePubKeyHash20,
    feeP2pkhScript25,
    feeScriptHash32: tbc.crypto.Hash.sha256(feeP2pkhScript25.toBuffer()),
  };
}

export function assertPoolFeeRecipient(scriptHash: Buffer, supplied: SwapFeePolicy): FeeRecipient {
  const recipient = deriveFeeRecipient(validatePolicy(supplied).serviceFeeAddress);
  if (
    !Buffer.isBuffer(scriptHash) ||
    scriptHash.length !== 32 ||
    !scriptHash.equals(recipient.feeScriptHash32)
  ) {
    throw new Error(
      "TBC AMM: TbcFeeScriptHash must equal SHA256 of the fee recipient's full P2PKH script"
    );
  }
  return recipient;
}

/** Zero-fee outputs remain present at the operation's fixed vout. */
export function buildPoolServiceFeeOutput(
  fees: SwapFeeBreakdown,
  recipient: FeeRecipient
): tbc.Transaction.Output {
  assertPoolAmount(fees.serviceFeePaidSat, 'serviceFeePaidSat');
  if (fees.serviceFeePaidSat > 0n && fees.serviceFeePaidSat < TBC_AMM_MIN_TBC_OUTPUT_SAT)
    throw new Error('TBC AMM: positive service fee output must be at least 10 sat');
  if (fees.serviceFeePaidSat > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('TBC AMM: service fee cannot be represented safely in Transaction.Output');
  const expected = deriveFeeRecipient(recipient.address);
  if (
    !expected.feeP2pkhScript25.toBuffer().equals(recipient.feeP2pkhScript25.toBuffer()) ||
    !expected.feeScriptHash32.equals(recipient.feeScriptHash32)
  )
    throw new Error('TBC AMM: inconsistent fee recipient');
  return new tbc.Transaction.Output({
    satoshis: Number(fees.serviceFeePaidSat),
    script: fees.serviceFeePaidSat === 0n ? tbc.Script.fromHex('006a') : expected.feeP2pkhScript25,
  });
}
