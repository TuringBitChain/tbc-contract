import * as tbc from 'tbc-lib-js';

export const TBC_AMM_TAPE_BYTES = 168;
export const TBC_AMM_MAX_AMOUNT = (1n << 63n) - 1n;
const PREFIX = Buffer.from('006a4c9b', 'hex');
const SUFFIX = Buffer.from('08504f4f4c54415045', 'hex');
const MARKER_OFFSET = 159;
// Earlier SDKs allowed 128..255 in the fixed two-byte Code size fields.
const LEGACY_MIN_CODE_SIZE = 128;

/** Raw uint16LE fee rates in basis points; Swap policy validates their combined rate. */
export interface PoolFeeRates {
  readonly lpFeeRate: number;
  readonly taxFeeRate: number;
  readonly serviceProviderFeeRate: number;
  readonly protocolFeeRate: number;
}
export interface PoolTapeAmounts {
  readonly ftLpAmount: bigint;
  readonly ftAAmount: bigint;
  readonly tbcAmount: bigint;
}
export interface PoolTapeFields extends PoolTapeAmounts, PoolFeeRates {
  readonly ftLpPartialHash: Buffer;
  readonly ftLpCodeSize: number;
  readonly ftAPartialHash: Buffer;
  readonly ftACodeSize: number;
  /** Display txid byte order, not the reversed outpoint encoding. */
  readonly ftAContractId: string;
  /** The fee recipient's 20-byte public-key hash, without a network/address prefix. */
  readonly feeAddress: Buffer;
  readonly withSwapHashLock: boolean;
  readonly withLpLocktime: boolean;
  readonly withLpHashLock: boolean;
}
export interface DecodedPoolTape extends PoolTapeFields {
  readonly suffixData: Buffer;
  readonly flag: 'POOLTAPE';
  readonly variant: 'public' | 'public-timelocked' | 'controller' | 'controller-timelocked';
}

export function assertPoolAmount(value: bigint, label: string): void {
  if (typeof value !== 'bigint' || value < 0n || value > TBC_AMM_MAX_AMOUNT) {
    throw new Error(`TBC AMM: ${label} must be a bigint in [0, 2^63-1]`);
  }
}
function assertSize(size: number, label: string, minimum: number): void {
  // Pool change-output branches also compare the same bytes to zero as a ScriptNum.
  if (!Number.isSafeInteger(size) || size < minimum || size > 0x7fff) {
    throw new Error(`TBC AMM: ${label} must be in [${minimum}, 32767] for the two-byte Code size field`);
  }
}
function assertFlags(
  fields: Pick<PoolTapeFields, 'withSwapHashLock' | 'withLpLocktime' | 'withLpHashLock'>
): void {
  for (const field of ['withSwapHashLock', 'withLpLocktime', 'withLpHashLock'] as const) {
    if (typeof fields[field] !== 'boolean') throw new Error(`TBC AMM: ${field} must be boolean`);
  }
  if (fields.withSwapHashLock !== fields.withLpHashLock)
    throw new Error('TBC AMM: unsupported Pool authorization flag combination');
}

type PoolSettings = PoolFeeRates &
  Pick<PoolTapeFields, 'feeAddress' | 'withSwapHashLock' | 'withLpLocktime' | 'withLpHashLock'>;

export function writePoolContractId(bytes: Buffer, offset: number, id: string, label: string): void {
  if (typeof id !== 'string' || !/^[0-9a-fA-F]{64}$/.test(id))
    throw new Error(`TBC AMM: ${label} must be 32-byte display-order hex`);
  Buffer.from(id, 'hex').copy(bytes, offset);
}

/** Both AMM tapes end their data push with the same 31 bytes of fees, recipient and flags. */
export function writePoolSettings(bytes: Buffer, offset: number, fields: PoolSettings): void {
  if (!Buffer.isBuffer(fields.feeAddress) || fields.feeAddress.length !== 20)
    throw new Error('TBC AMM: feeAddress must be exactly 20 bytes of public-key hash');
  assertFlags(fields);
  // Tape is a lossless codec. A combined fee-rate limit belongs to Swap policy.
  for (const key of ['lpFeeRate', 'taxFeeRate', 'serviceProviderFeeRate', 'protocolFeeRate'] as const) {
    if (!Number.isSafeInteger(fields[key]) || fields[key] < 0 || fields[key] > 0xffff)
      throw new Error(`TBC AMM: ${key} must be uint16`);
  }
  bytes.writeUInt16LE(fields.lpFeeRate, offset);
  bytes.writeUInt16LE(fields.taxFeeRate, offset + 2);
  bytes.writeUInt16LE(fields.serviceProviderFeeRate, offset + 4);
  bytes.writeUInt16LE(fields.protocolFeeRate, offset + 6);
  fields.feeAddress.copy(bytes, offset + 8);
  bytes[offset + 28] = Number(fields.withSwapHashLock);
  bytes[offset + 29] = Number(fields.withLpLocktime);
  bytes[offset + 30] = Number(fields.withLpHashLock);
}

export function readPoolSettings(bytes: Buffer, offset: number): PoolSettings {
  if (bytes.subarray(offset + 28, offset + 31).some((flag) => flag > 1))
    throw new Error('TBC AMM: Tape boolean flags must be 00 or 01');
  return {
    lpFeeRate: bytes.readUInt16LE(offset),
    taxFeeRate: bytes.readUInt16LE(offset + 2),
    serviceProviderFeeRate: bytes.readUInt16LE(offset + 4),
    protocolFeeRate: bytes.readUInt16LE(offset + 6),
    feeAddress: Buffer.from(bytes.subarray(offset + 8, offset + 28)),
    withSwapHashLock: bytes[offset + 28] === 1,
    withLpLocktime: bytes[offset + 29] === 1,
    withLpHashLock: bytes[offset + 30] === 1,
  };
}

export function poolVariant(fields: PoolSettings): DecodedPoolTape['variant'] {
  return fields.withSwapHashLock
    ? fields.withLpLocktime
      ? 'controller-timelocked'
      : 'controller'
    : fields.withLpLocktime
      ? 'public-timelocked'
      : 'public';
}

function amountFields(fields: PoolTapeAmounts): void {
  for (const key of ['ftLpAmount', 'ftAAmount', 'tbcAmount'] as const)
    assertPoolAmount(fields[key], key);
}

/** Canonical framing: OP_FALSE OP_RETURN OP_PUSHDATA1(155) + 155 bytes + 08POOLTAPE. */
export function encodePoolTape(fields: PoolTapeFields): Buffer {
  // A new Pool commits the exact two bytes that its FT/LP proof must push.
  return serializePoolTape(fields, 256);
}

function serializePoolTape(fields: PoolTapeFields, minimumCodeSize: number): Buffer {
  if (!fields || typeof fields !== 'object') throw new Error('TBC AMM: Tape fields are required');
  for (const key of ['ftLpPartialHash', 'ftAPartialHash'] as const) {
    if (!Buffer.isBuffer(fields[key]) || fields[key].length !== 32)
      throw new Error(`TBC AMM: ${key} must be exactly 32 bytes`);
  }
  assertSize(fields.ftLpCodeSize, 'LP Code size', minimumCodeSize);
  assertSize(fields.ftACodeSize, 'FT Code size', minimumCodeSize);
  amountFields(fields);
  const bytes = Buffer.alloc(TBC_AMM_TAPE_BYTES);
  PREFIX.copy(bytes);
  fields.ftLpPartialHash.copy(bytes, 4);
  bytes.writeUInt16LE(fields.ftLpCodeSize, 36);
  fields.ftAPartialHash.copy(bytes, 38);
  bytes.writeUInt16LE(fields.ftACodeSize, 70);
  bytes.writeBigUInt64LE(fields.ftLpAmount, 72);
  bytes.writeBigUInt64LE(fields.ftAAmount, 80);
  bytes.writeBigUInt64LE(fields.tbcAmount, 88);
  writePoolContractId(bytes, 96, fields.ftAContractId, 'ftAContractId');
  writePoolSettings(bytes, 128, fields);
  SUFFIX.copy(bytes, MARKER_OFFSET);
  return bytes;
}

/**
 * Read the contract's fixed byte layout. The contract checks the final POOLTAPE
 * bytes but does not constrain their preceding byte, so accept that byte as-is.
 * Only newly encoded outputs normalize it to the canonical 08 push opcode;
 * never rewrite a parent transaction's raw Tape used in ancestry proofs.
 */
export function decodePoolTape(tape: Buffer | tbc.Script): DecodedPoolTape {
  const bytes = Buffer.isBuffer(tape)
    ? tape
    : tape instanceof tbc.Script
      ? tape.toBuffer()
      : undefined;
  if (
    !bytes ||
    bytes.length !== TBC_AMM_TAPE_BYTES ||
    !bytes.subarray(0, 4).equals(PREFIX) ||
    !bytes.subarray(MARKER_OFFSET + 1).equals(SUFFIX.subarray(1))
  ) {
    throw new Error(
      'TBC AMM: Tape must be exactly 168 bytes with the canonical 006a4c9b header and POOLTAPE marker'
    );
  }
  const fields: PoolTapeFields = {
    ftLpPartialHash: Buffer.from(bytes.subarray(4, 36)),
    ftLpCodeSize: bytes.readUInt16LE(36),
    ftAPartialHash: Buffer.from(bytes.subarray(38, 70)),
    ftACodeSize: bytes.readUInt16LE(70),
    ftLpAmount: bytes.readBigUInt64LE(72),
    ftAAmount: bytes.readBigUInt64LE(80),
    tbcAmount: bytes.readBigUInt64LE(88),
    ftAContractId: bytes.subarray(96, 128).toString('hex'),
    ...readPoolSettings(bytes, 128),
  };
  // Validate every field while allowing only the unconstrained marker byte.
  serializePoolTape(fields, LEGACY_MIN_CODE_SIZE);
  return {
    ...fields,
    suffixData: Buffer.from(bytes.subarray(96, MARKER_OFFSET)),
    flag: 'POOLTAPE',
    variant: poolVariant(fields),
  };
}

/** Preserves token identities and all 63 configuration bytes; emits a canonical marker. */
export function replacePoolTapeAmounts(
  tape: Buffer | tbc.Script,
  amounts: PoolTapeAmounts
): Buffer {
  if (!amounts || typeof amounts !== 'object')
    throw new Error('TBC AMM: replacement amounts are required');
  return encodePoolTape({
    ...decodePoolTape(tape),
    ftLpAmount: amounts.ftLpAmount,
    ftAAmount: amounts.ftAAmount,
    tbcAmount: amounts.tbcAmount,
  });
}

export function assertPoolTapeConfigurationUnchanged(
  previous: Buffer | tbc.Script,
  next: Buffer | tbc.Script
): void {
  const oldBytes = serializePoolTape(decodePoolTape(previous), LEGACY_MIN_CODE_SIZE);
  const newBytes = serializePoolTape(decodePoolTape(next), LEGACY_MIN_CODE_SIZE);
  if (
    !oldBytes.subarray(0, 72).equals(newBytes.subarray(0, 72)) ||
    !oldBytes.subarray(96).equals(newBytes.subarray(96))
  ) {
    throw new Error('TBC AMM: a Pool transition cannot change token identities or configuration');
  }
}
