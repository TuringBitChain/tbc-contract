import * as tbc from "tbc-lib-js";
import { encodePartialHashSize } from "../common/partialHashSize";

const partialSha256 = require("tbc-lib-js/lib/util/partial-sha256");

export const TBC20_STANDARD_MAX_INPUTS = 6;
export const TBC20_STANDARD_MAX_OUTPUT_GROUPS = 8;
export const TBC20_STANDARD_MAX_OUTPUTS = TBC20_STANDARD_MAX_OUTPUT_GROUPS * 2;
export const TBC20_STANDARD_CODE_SATOSHIS = 500;
export const TBC20_STANDARD_TAPE_SATOSHIS = 0;
export const TBC20_STANDARD_AMOUNT_SLOTS = 6;
export const TBC20_STANDARD_AMOUNT_BYTES = TBC20_STANDARD_AMOUNT_SLOTS * 8;
export const TBC20_STANDARD_CODE_MARKER = Buffer.from("TBC20CODE2", "ascii");
export const TBC20_STANDARD_TAPE_PREFIX = Buffer.from("006a30", "hex");
export const TBC20_STANDARD_TAPE_MARKER = Buffer.from("TBC20TAPE", "ascii");
export const TBC20_STANDARD_MIN_TAPE_BYTES = TBC20_STANDARD_TAPE_PREFIX.length + TBC20_STANDARD_AMOUNT_BYTES + TBC20_STANDARD_TAPE_MARKER.length;
export const TBC20_STANDARD_MAX_TAPE_BYTES = 127;

// OP_BIN2NUM uses signed magnitude. The sign bit alone encodes zero.
const TBC20_NEGATIVE_ZERO = 1n << 63n;
export const TBC20_STANDARD_MAX_SLOT_AMOUNT = TBC20_NEGATIVE_ZERO - 1n;

export type TBC20StandardTransactionResolver =
  | ReadonlyMap<string, tbc.Transaction>
  | readonly tbc.Transaction[]
  | ((txid: string) => tbc.Transaction | undefined);

export interface TBC20StandardPartialScriptData {
  suffixData: Buffer;
  partialHash: Buffer;
  size: Buffer;
}

export interface TBC20StandardOutputData {
  value: Buffer;
  lockingScript: TBC20StandardPartialScriptData;
}

export interface TBC20StandardTapeOutputData {
  value: Buffer;
  lockingScript: Buffer;
}

export interface TBC20StandardOutputGroupData {
  code: TBC20StandardOutputData;
  tape: TBC20StandardTapeOutputData;
}

/**
 * One logical CurrentTX.FTOutput entry. A group consumes either one physical
 * output (Code only) or two consecutive physical outputs (Code then Tape).
 * Every present Code/Tape value witness is encoded as exactly eight-byte
 * UInt64LE; only the padded fields for an absent output remain empty.
 */
export interface TBC20StandardCurrentOutputGroup {
  codeVout: number;
  tapeVout?: number;
}

export interface TBC20StandardPrePreTxData {
  vlio: Buffer;
  txInputsHashData: Buffer;
  outputsFirstPart: Buffer;
  outputsVerifiedData: TBC20StandardOutputData;
  outputsLastPart: Buffer;
}

export interface TBC20StandardPreTxData {
  vlio: Buffer;
  inputs: Buffer[];
  unlockingScriptHash: Buffer;
  outputsFirstPart: Buffer;
  outputsGotData: TBC20StandardOutputGroupData;
  outputsLastPart: Buffer;
}

export interface TBC20StandardContractTxData {
  vlio: Buffer;
  txInputsHashData: Buffer;
  outputsFirstPart: Buffer;
  outputsMiddlePart: {
    value: Buffer;
    lockingScript: Buffer;
  };
  outputsLastPart: Buffer;
}

export interface TBC20StandardContractControllerWitness {
  /** Transaction that created the controlling contract UTXO. */
  transaction: tbc.Transaction;
  /** Current transaction vin that spends the controlling contract UTXO. */
  currentInputIndex: number;
}

export interface TBC20StandardUnlockCommonOptions {
  currentTx: tbc.Transaction;
  inputIndex: number;
  preTx: tbc.Transaction;
  preTxVout: number;
  /** Ordered logical groups that must cover every current physical output. */
  outputGroups: readonly TBC20StandardCurrentOutputGroup[];
  ancestorTransactions: TBC20StandardTransactionResolver;
  contractController?: TBC20StandardContractControllerWitness;
}

export interface TBC20StandardUnlockWithSignatureOptions
  extends TBC20StandardUnlockCommonOptions {
  signature: string | Buffer;
  publicKey: string | Buffer | tbc.PublicKey;
}

export interface TBC20StandardUnlockWithPrivateKeyOptions
  extends TBC20StandardUnlockCommonOptions {
  privateKey: tbc.PrivateKey;
}

const EMPTY_PARTIAL_SCRIPT: TBC20StandardPartialScriptData = Object.freeze({
  suffixData: Buffer.alloc(0),
  partialHash: Buffer.alloc(0),
  size: Buffer.alloc(0),
});

function fail(message: string): never {
  throw new Error(`TBC20Standard unlock: ${message}`);
}

function assertTransaction(value: unknown, name: string): asserts value is tbc.Transaction {
  if (!(value instanceof tbc.Transaction)) {
    fail(`${name} must be a tbc.Transaction`);
  }
}

function assertIndex(value: number, upperExclusive: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value >= upperExclusive) {
    fail(`${name} must be an integer in [0, ${upperExclusive - 1}]`);
  }
}

function assertVersion10Transaction(tx: tbc.Transaction, name: string): void {
  assertTransaction(tx, name);
  const version = (tx as any).version;
  if (version !== 10) {
    fail(`${name}.version must be exactly 10`);
  }
  if (tx.inputs.length < 1 || tx.inputs.length > 0x7fffffff) {
    fail(`${name} must contain 1-2147483647 inputs`);
  }
  if (tx.outputs.length < 1 || tx.outputs.length > 0x7fffffff) {
    fail(`${name} must contain 1-2147483647 outputs`);
  }
}

function toBuffer(value: string | Buffer, name: string): Buffer {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  if (typeof value !== "string" || value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    fail(`${name} must be an even-length hexadecimal string or Buffer`);
  }
  return Buffer.from(value, "hex");
}

function toPublicKeyBuffer(value: string | Buffer | tbc.PublicKey): Buffer {
  let buffer: Buffer;
  if (value instanceof tbc.PublicKey) {
    buffer = value.toBuffer();
  } else {
    buffer = toBuffer(value, "publicKey");
  }
  if (buffer.length !== 33) {
    fail(`publicKey must be a compressed 33-byte public key, got ${buffer.length} bytes`);
  }
  try {
    tbc.PublicKey.fromBuffer(buffer);
  } catch (error) {
    fail(`publicKey is invalid: ${(error as Error).message}`);
  }
  return buffer;
}

function toSignatureBuffer(value: string | Buffer): Buffer {
  const buffer = toBuffer(value, "signature");
  if (buffer.length === 65 || buffer.length > 72 || !tbc.crypto.Signature.isTxDER(buffer)) {
    fail("signature must be a canonical DER transaction signature, low-S, and at most 72 bytes");
  }
  let signature: any;
  try {
    signature = tbc.crypto.Signature.fromTxFormat(buffer);
  } catch (error) {
    fail(`signature cannot be decoded: ${(error as Error).message}`);
  }
  if (!signature.hasLowS() || !signature.hasDefinedHashtype() || signature.nhashtype !== 0x41) {
    fail("signature must be low-S and use SIGHASH_ALL | SIGHASH_FORKID (0x41)");
  }
  return buffer;
}

function assertSatoshis(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${name} must be a non-negative safe integer`);
  }
}

/** Minimal non-negative ScriptNum encoding used by APC `number` fields. */
export function encodeTbc20StandardUnsignedLe(value: number | bigint): Buffer {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) {
    fail("unsigned integer number must be a non-negative safe integer");
  }
  if (typeof value !== "number" && typeof value !== "bigint") {
    fail("unsigned integer must be a number or bigint");
  }
  const numeric = typeof value === "bigint" ? value : BigInt(value);
  if (numeric < 0n) {
    fail("unsigned integer cannot be negative");
  }
  if (numeric === 0n) {
    return Buffer.alloc(0);
  }
  const bytes: number[] = [];
  let remaining = numeric;
  while (remaining > 0n) {
    bytes.push(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  // ScriptNum uses signed magnitude. Preserve a non-negative sign whenever
  // the most significant data byte has its high bit set.
  if ((bytes[bytes.length - 1] & 0x80) !== 0) {
    bytes.push(0);
  }
  return Buffer.from(bytes);
}

export function encodeTbc20StandardUint64Le(value: bigint, name = "amount"): Buffer {
  if (typeof value !== "bigint" || value < 0n || value > ((1n << 64n) - 1n)) {
    fail(`${name} must be a uint64 bigint`);
  }
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer;
}

function outputValueBuffer(output: tbc.Transaction.Output, name: string): Buffer {
  assertSatoshis(output.satoshis, `${name}.satoshis`);
  return encodeTbc20StandardUint64Le(BigInt(output.satoshis), `${name}.satoshis`);
}

function inputRecord(input: any): Buffer {
  if (!Buffer.isBuffer(input.prevTxId) || input.prevTxId.length !== 32) {
    fail("transaction input prevTxId must be 32 bytes");
  }
  if (!Number.isSafeInteger(input.outputIndex) || input.outputIndex < 0 || input.outputIndex > 0xffffffff) {
    fail("transaction input outputIndex must be uint32");
  }
  if (!Number.isSafeInteger(input.sequenceNumber) || input.sequenceNumber < 0 || input.sequenceNumber > 0xffffffff) {
    fail("transaction input sequenceNumber must be uint32");
  }
  const writer = new tbc.encoding.BufferWriter();
  writer.writeReverse(input.prevTxId);
  writer.writeUInt32LE(input.outputIndex);
  writer.writeUInt32LE(input.sequenceNumber);
  return writer.toBuffer();
}

function txVLIO(tx: tbc.Transaction): Buffer {
  const writer = new tbc.encoding.BufferWriter();
  writer.writeUInt32LE((tx as any).version);
  writer.writeUInt32LE(tx.nLockTime);
  writer.writeInt32LE(tx.inputs.length);
  writer.writeInt32LE(tx.outputs.length);
  return writer.toBuffer();
}

function txInputRecords(tx: tbc.Transaction): Buffer {
  return Buffer.concat(tx.inputs.map((input: any) => inputRecord(input)));
}

function txUnlockingScriptsHash(tx: tbc.Transaction): Buffer {
  const hashes = tx.inputs.map((input: any) => {
    if (!(input.script instanceof tbc.Script)) {
      fail("transaction input is missing its unlocking script");
    }
    return tbc.crypto.Hash.sha256(input.script.toBuffer());
  });
  return tbc.crypto.Hash.sha256(Buffer.concat(hashes));
}

function txInputsHashData(tx: tbc.Transaction): Buffer {
  return Buffer.concat([
    tbc.crypto.Hash.sha256(txInputRecords(tx)),
    txUnlockingScriptsHash(tx),
  ]);
}

function outputHashRecord(output: tbc.Transaction.Output, name: string): Buffer {
  if (!(output.script instanceof tbc.Script)) {
    fail(`${name}.script must be a tbc.Script`);
  }
  return Buffer.concat([
    outputValueBuffer(output, name),
    tbc.crypto.Hash.sha256(output.script.toBuffer()),
  ]);
}

function outputHashRecords(
  tx: tbc.Transaction,
  startInclusive: number,
  endExclusive: number,
): Buffer {
  const records: Buffer[] = [];
  for (let index = startInclusive; index < endExclusive; index += 1) {
    records.push(outputHashRecord(tx.outputs[index], `outputs[${index}]`));
  }
  return Buffer.concat(records);
}

export function getTbc20StandardPartialScriptData(script: tbc.Script): TBC20StandardPartialScriptData {
  if (!(script instanceof tbc.Script)) {
    fail("locking script must be a tbc.Script");
  }
  const lockingScript = script.toBuffer();
  if (lockingScript.length === 0) {
    fail("a physical output cannot use an empty locking script in this ABI");
  }
  const partialOffset = Math.floor(lockingScript.length / 64) * 64;
  if (partialOffset === 0) {
    return {
      suffixData: Buffer.from(lockingScript),
      partialHash: Buffer.alloc(0),
      size: encodePartialHashSize(lockingScript.length),
    };
  }
  const partialHashHex = partialSha256.calculate_partial_hash(
    lockingScript.subarray(0, partialOffset),
  );
  const partialHash = Buffer.from(partialHashHex, "hex");
  if (partialHash.length !== 32) {
    fail("partial SHA-256 implementation returned a non-32-byte state");
  }
  return {
    suffixData: Buffer.from(lockingScript.subarray(partialOffset)),
    partialHash,
    size: encodePartialHashSize(lockingScript.length),
  };
}

function outputData(output: tbc.Transaction.Output, name: string): TBC20StandardOutputData {
  return {
    value: outputValueBuffer(output, name),
    lockingScript: getTbc20StandardPartialScriptData(output.script),
  };
}

function emptyOutputData(): TBC20StandardOutputData {
  return {
    value: Buffer.alloc(0),
    lockingScript: {
      suffixData: Buffer.from(EMPTY_PARTIAL_SCRIPT.suffixData),
      partialHash: Buffer.from(EMPTY_PARTIAL_SCRIPT.partialHash),
      size: Buffer.from(EMPTY_PARTIAL_SCRIPT.size),
    },
  };
}

function emptyOutputGroupData(): TBC20StandardOutputGroupData {
  return {
    code: emptyOutputData(),
    tape: { value: Buffer.alloc(0), lockingScript: Buffer.alloc(0) },
  };
}

function outputGroupData(
  codeOutput: tbc.Transaction.Output,
  tapeOutput: tbc.Transaction.Output | undefined,
  label: string,
): TBC20StandardOutputGroupData {
  return {
    code: outputData(codeOutput, `${label}.Code`),
    tape: tapeOutput
      ? {
          value: outputValueBuffer(tapeOutput, `${label}.Tape`),
          lockingScript: Buffer.from(tapeOutput.script.toBuffer()),
        }
      : { value: Buffer.alloc(0), lockingScript: Buffer.alloc(0) },
  };
}

export function getTbc20StandardCurrentOutputData(
  tx: tbc.Transaction,
  outputGroups: readonly TBC20StandardCurrentOutputGroup[],
): TBC20StandardOutputGroupData[] {
  assertVersion10Transaction(tx, "currentTx");
  if (tx.outputs.length < 1 || tx.outputs.length > TBC20_STANDARD_MAX_OUTPUTS) {
    fail(`currentTx must contain 1-${TBC20_STANDARD_MAX_OUTPUTS} outputs`);
  }
  if (!Array.isArray(outputGroups) || outputGroups.length < 1 || outputGroups.length > TBC20_STANDARD_MAX_OUTPUT_GROUPS) {
    fail(`outputGroups must contain 1-${TBC20_STANDARD_MAX_OUTPUT_GROUPS} logical groups`);
  }
  const groups: TBC20StandardOutputGroupData[] = [];
  let nextPhysicalVout = 0;
  outputGroups.forEach((group, groupIndex) => {
    if (!group || typeof group !== "object") {
      fail(`outputGroups[${groupIndex}] must be an object`);
    }
    if (group.codeVout !== nextPhysicalVout) {
      fail(`outputGroups[${groupIndex}].codeVout must be ${nextPhysicalVout} to preserve physical output order`);
    }
    assertIndex(group.codeVout, tx.outputs.length, `outputGroups[${groupIndex}].codeVout`);
    let tapeOutput: tbc.Transaction.Output | undefined;
    if (group.tapeVout !== undefined) {
      if (group.tapeVout !== group.codeVout + 1) {
        fail(`outputGroups[${groupIndex}].tapeVout must immediately follow codeVout`);
      }
      assertIndex(group.tapeVout, tx.outputs.length, `outputGroups[${groupIndex}].tapeVout`);
      tapeOutput = tx.outputs[group.tapeVout];
      nextPhysicalVout += 2;
    } else {
      nextPhysicalVout += 1;
    }
    groups.push(outputGroupData(
      tx.outputs[group.codeVout],
      tapeOutput,
      `currentTX.Outputs[${groupIndex}]`,
    ));
  });
  if (nextPhysicalVout !== tx.outputs.length) {
    fail(`outputGroups cover ${nextPhysicalVout} physical outputs, but currentTx has ${tx.outputs.length}`);
  }
  while (groups.length < TBC20_STANDARD_MAX_OUTPUT_GROUPS) {
    groups.push(emptyOutputGroupData());
  }
  return groups;
}

export function getTbc20StandardCurrentInputsData(tx: tbc.Transaction): Buffer {
  assertVersion10Transaction(tx, "currentTx");
  if (tx.inputs.length < 1) {
    fail("currentTx must contain at least one input");
  }
  return txInputRecords(tx);
}

/** Decode the six on-wire slots without changing the bytes used in transaction proofs. */
export function readTbc20AmountSlots(bytes: Buffer, offset: number): bigint[] {
  return Array.from({ length: TBC20_STANDARD_AMOUNT_SLOTS }, (_, index) => {
    const raw = bytes.readBigUInt64LE(offset + index * 8);
    if (raw === TBC20_NEGATIVE_ZERO) return 0n;
    if (raw > TBC20_STANDARD_MAX_SLOT_AMOUNT) {
      throw new RangeError(`TBC20 Tape amount slot ${index} is negative (outside the contract-safe signed-63-bit range)`);
    }
    return raw;
  });
}

export function readTbc20StandardTapeAmounts(script: tbc.Script | string | Buffer): bigint[] {
  let tape: Buffer;
  if (script instanceof tbc.Script) {
    tape = script.toBuffer();
  } else {
    tape = toBuffer(script, "tape script");
  }
  if (tape.length < TBC20_STANDARD_MIN_TAPE_BYTES || tape.length > TBC20_STANDARD_MAX_TAPE_BYTES) {
    fail(`tape script must be ${TBC20_STANDARD_MIN_TAPE_BYTES}-${TBC20_STANDARD_MAX_TAPE_BYTES} bytes, got ${tape.length}`);
  }
  if (!tape.subarray(0, TBC20_STANDARD_TAPE_PREFIX.length).equals(TBC20_STANDARD_TAPE_PREFIX)) {
    fail("tape script must start with OP_FALSE OP_RETURN PUSH48 (006a30)");
  }
  if (!tape.subarray(tape.length - TBC20_STANDARD_TAPE_MARKER.length).equals(TBC20_STANDARD_TAPE_MARKER)) {
    fail("tape script must end with ASCII TBC20TAPE");
  }
  return readTbc20AmountSlots(tape, TBC20_STANDARD_TAPE_PREFIX.length);
}

export function replaceTbc20StandardTapeAmounts(
  script: tbc.Script | string | Buffer,
  amounts: readonly bigint[],
): tbc.Script {
  if (!Array.isArray(amounts) || amounts.length !== TBC20_STANDARD_AMOUNT_SLOTS) {
    fail(`amounts must contain exactly ${TBC20_STANDARD_AMOUNT_SLOTS} bigint entries`);
  }
  const source = script instanceof tbc.Script ? script.toBuffer() : toBuffer(script, "tape script");
  // Validate the immutable envelope before copying it.
  readTbc20StandardTapeAmounts(source);
  const result = Buffer.from(source);
  amounts.forEach((amount, index) => {
    if (typeof amount !== "bigint" || amount < 0n || amount > TBC20_STANDARD_MAX_SLOT_AMOUNT) {
      fail(`amounts[${index}] must be a bigint in [0, ${TBC20_STANDARD_MAX_SLOT_AMOUNT}]`);
    }
    result.writeBigUInt64LE(amount, TBC20_STANDARD_TAPE_PREFIX.length + index * 8);
  });
  return tbc.Script.fromBuffer(result);
}

export function getTbc20StandardPreTxData(tx: tbc.Transaction, codeVout: number): TBC20StandardPreTxData {
  assertVersion10Transaction(tx, "preTx");
  assertIndex(codeVout, tx.outputs.length, "preTxVout");
  if (tx.inputs.length > TBC20_STANDARD_MAX_INPUTS) {
    fail(`preTx must contain at most ${TBC20_STANDARD_MAX_INPUTS} inputs`);
  }
  if (codeVout + 1 >= tx.outputs.length) {
    fail("preTx TBC20Standard code output must be immediately followed by its tape output");
  }
  if (tx.outputs[codeVout].satoshis !== TBC20_STANDARD_CODE_SATOSHIS) {
    fail(`preTx code output must contain exactly ${TBC20_STANDARD_CODE_SATOSHIS} satoshis`);
  }
  if (tx.outputs[codeVout + 1].satoshis !== TBC20_STANDARD_TAPE_SATOSHIS) {
    fail("preTx tape output must contain exactly 0 satoshis");
  }
  readTbc20StandardTapeAmounts(tx.outputs[codeVout + 1].script);

  const inputs: Buffer[] = [];
  for (let index = 0; index < TBC20_STANDARD_MAX_INPUTS; index += 1) {
    // Every fixed ABI leaf must be either empty or one exact 40-byte record.
    inputs.push(index < tx.inputs.length ? inputRecord(tx.inputs[index]) : Buffer.alloc(0));
  }
  return {
    vlio: txVLIO(tx),
    inputs,
    unlockingScriptHash: txUnlockingScriptsHash(tx),
    outputsFirstPart: outputHashRecords(tx, 0, codeVout),
    outputsGotData: outputGroupData(
      tx.outputs[codeVout],
      tx.outputs[codeVout + 1],
      "preTX.OutputsGotData",
    ),
    outputsLastPart: outputHashRecords(tx, codeVout + 2, tx.outputs.length),
  };
}

function getTbc20StandardPrePreTxData(tx: tbc.Transaction, verifiedVout: number): TBC20StandardPrePreTxData {
  assertVersion10Transaction(tx, "prepreTx");
  assertIndex(verifiedVout, tx.outputs.length, "prepreTx vout");
  const verifiedOutput = tx.outputs[verifiedVout];
  if (verifiedOutput.script.toBuffer().length === 0) {
    fail("prepreTx verified output cannot use an empty locking script");
  }
  return {
    vlio: txVLIO(tx),
    txInputsHashData: txInputsHashData(tx),
    outputsFirstPart: outputHashRecords(tx, 0, verifiedVout),
    outputsVerifiedData: outputData(verifiedOutput, "prepreTX.OutputsVerifiedData"),
    outputsLastPart: outputHashRecords(tx, verifiedVout + 1, tx.outputs.length),
  };
}

function emptyPrePreTxData(): TBC20StandardPrePreTxData {
  return {
    vlio: Buffer.alloc(0),
    txInputsHashData: Buffer.alloc(0),
    outputsFirstPart: Buffer.alloc(0),
    outputsVerifiedData: emptyOutputData(),
    outputsLastPart: Buffer.alloc(0),
  };
}

function resolverLookup(
  resolver: TBC20StandardTransactionResolver,
  txid: string,
): tbc.Transaction | undefined {
  const normalized = txid.toLowerCase();
  if (typeof resolver === "function") {
    return resolver(normalized);
  }
  if (resolver instanceof Map) {
    return resolver.get(normalized) ?? resolver.get(txid);
  }
  if (Array.isArray(resolver)) {
    return resolver.find((tx) => tx instanceof tbc.Transaction && tx.hash.toLowerCase() === normalized);
  }
  fail("ancestorTransactions must be a transaction array, Map, or resolver function");
}

export function getTbc20StandardPrePreTxArray(
  preTx: tbc.Transaction,
  codeVout: number,
  resolver: TBC20StandardTransactionResolver,
): TBC20StandardPrePreTxData[] {
  const preData = getTbc20StandardPreTxData(preTx, codeVout);
  const amounts = readTbc20StandardTapeAmounts(preData.outputsGotData.tape.lockingScript);
  const result = Array.from({ length: TBC20_STANDARD_MAX_INPUTS }, () => emptyPrePreTxData());

  // The contract scans amount slots 5..0 and writes them into prepreTX[0..5].
  // Therefore parent vin k is authenticated by prepreTX[5-k].
  for (let parentInputIndex = 0; parentInputIndex < TBC20_STANDARD_MAX_INPUTS; parentInputIndex += 1) {
    if (amounts[parentInputIndex] === 0n) {
      continue;
    }
    if (parentInputIndex >= preTx.inputs.length) {
      fail(`tape slot ${parentInputIndex} is non-zero but preTx has no matching input`);
    }
    const parentInput: any = preTx.inputs[parentInputIndex];
    const txid = parentInput.prevTxId.toString("hex").toLowerCase();
    const ancestor = resolverLookup(resolver, txid);
    if (!ancestor) {
      fail(`missing ancestor transaction ${txid} for preTx input ${parentInputIndex}`);
    }
    assertTransaction(ancestor, `ancestorTransactions[${txid}]`);
    if (ancestor.hash.toLowerCase() !== txid) {
      fail(`ancestor transaction hash does not match preTx input ${parentInputIndex}`);
    }
    assertIndex(parentInput.outputIndex, ancestor.outputs.length, `preTx.inputs[${parentInputIndex}].outputIndex`);
    result[TBC20_STANDARD_MAX_INPUTS - 1 - parentInputIndex] = getTbc20StandardPrePreTxData(
      ancestor,
      parentInput.outputIndex,
    );
  }
  return result;
}

export function getTbc20StandardContractTxData(
  tx: tbc.Transaction,
  contractVout: number,
): TBC20StandardContractTxData {
  assertVersion10Transaction(tx, "contractTx");
  assertIndex(contractVout, tx.outputs.length, "contractTx vout");
  const middle = tx.outputs[contractVout];
  if (middle.script.toBuffer().length === 0) {
    fail("contractTx controlling output cannot have an empty locking script");
  }
  return {
    vlio: txVLIO(tx),
    txInputsHashData: txInputsHashData(tx),
    outputsFirstPart: outputHashRecords(tx, 0, contractVout),
    outputsMiddlePart: {
      value: outputValueBuffer(middle, "contractTX.OutputsMiddlePart"),
      // Despite the field name, ContractTX.LockingScript is concatenated
      // directly into the 40-byte output record in the contract and therefore
      // carries SHA256(actual locking script), not the full script.
      lockingScript: tbc.crypto.Hash.sha256(middle.script.toBuffer()),
    },
    outputsLastPart: outputHashRecords(tx, contractVout + 1, tx.outputs.length),
  };
}

function emptyContractTxData(): TBC20StandardContractTxData {
  return {
    vlio: Buffer.alloc(0),
    txInputsHashData: Buffer.alloc(0),
    outputsFirstPart: Buffer.alloc(0),
    outputsMiddlePart: { value: Buffer.alloc(0), lockingScript: Buffer.alloc(0) },
    outputsLastPart: Buffer.alloc(0),
  };
}

/** Return the terminal 21-byte controller: hash160 || controlOption. */
export function getTbc20StandardController(codeScript: tbc.Script | string | Buffer): Buffer {
  const code = codeScript instanceof tbc.Script ? codeScript.toBuffer() : toBuffer(codeScript, "code script");
  const terminalMarker = Buffer.concat([
    Buffer.from([TBC20_STANDARD_CODE_MARKER.length]),
    TBC20_STANDARD_CODE_MARKER,
  ]);
  const terminalSuffixBytes = 1 + 21 + terminalMarker.length;
  if (code.length < terminalSuffixBytes ||
      !code.subarray(code.length - terminalMarker.length).equals(terminalMarker)) {
    fail("code script is missing the terminal TBC20CODE2 marker");
  }
  const controllerPushOffset = code.length - terminalSuffixBytes;
  if (code[controllerPushOffset] !== 21) {
    fail("code script terminal controller must be a direct 21-byte push");
  }
  return Buffer.from(code.subarray(controllerPushOffset + 1, controllerPushOffset + 22));
}

export function getTbc20StandardCodeIdentity(codeScript: tbc.Script | string | Buffer): Buffer {
  const script = codeScript instanceof tbc.Script
    ? codeScript
    : tbc.Script.fromBuffer(toBuffer(codeScript, "code script"));
  const partial = getTbc20StandardPartialScriptData(script);
  return Buffer.concat([partial.partialHash, partial.size]);
}

function assertCurrentInputLinksPreTx(
  currentTx: tbc.Transaction,
  inputIndex: number,
  preTx: tbc.Transaction,
  preTxVout: number,
): void {
  assertIndex(inputIndex, currentTx.inputs.length, "inputIndex");
  assertIndex(preTxVout, preTx.outputs.length, "preTxVout");
  const input: any = currentTx.inputs[inputIndex];
  if (input.prevTxId.toString("hex").toLowerCase() !== preTx.hash.toLowerCase()) {
    fail("currentTx input does not spend preTx");
  }
  if (input.outputIndex !== preTxVout) {
    fail(`currentTx input spends vout ${input.outputIndex}, not preTxVout ${preTxVout}`);
  }
  if (!input.output || !(input.output.script instanceof tbc.Script)) {
    fail("currentTx input is missing authenticated previous-output metadata");
  }
  const expectedOutput = preTx.outputs[preTxVout];
  if (!input.output.script.equals(expectedOutput.script)) {
    fail("currentTx input previous-output script differs from preTx output script");
  }
  if (input.output.satoshis !== expectedOutput.satoshis) {
    fail("currentTx input previous-output satoshis differ from preTx output");
  }
}

function resolveContractWitness(
  currentTx: tbc.Transaction,
  controller: Buffer,
  witness: TBC20StandardContractControllerWitness | undefined,
): { data: TBC20StandardContractTxData; currentInputIndex: number } {
  const controllerHash = controller.subarray(0, 20);
  const controlOption = controller[20];
  if (controlOption === 0) {
    if (witness) {
      fail("contractController must be omitted for address-controlled TBC20Standard inputs");
    }
    return { data: emptyContractTxData(), currentInputIndex: 0 };
  }
  if (controlOption === 0x80) {
    fail("controller option 80 is non-canonical ScriptNum negative zero");
  }
  if (!witness) {
    fail("contract-controlled TBC20Standard input requires contractController witness data");
  }
  assertTransaction(witness.transaction, "contractController.transaction");
  assertIndex(witness.currentInputIndex, currentTx.inputs.length, "contractController.currentInputIndex");
  const currentInput: any = currentTx.inputs[witness.currentInputIndex];
  const contractTxid = currentInput.prevTxId.toString("hex").toLowerCase();
  if (contractTxid !== witness.transaction.hash.toLowerCase()) {
    fail("contractController current input does not spend contractController.transaction");
  }
  assertIndex(currentInput.outputIndex, witness.transaction.outputs.length, "contract controller vout");
  const controllingOutput = witness.transaction.outputs[currentInput.outputIndex];
  if (!currentInput.output || !(currentInput.output.script instanceof tbc.Script)) {
    fail("contractController current input is missing previous-output metadata");
  }
  if (!currentInput.output.script.equals(controllingOutput.script) || currentInput.output.satoshis !== controllingOutput.satoshis) {
    fail("contractController current input previous-output metadata differs from its transaction");
  }
  const controllingScript = controllingOutput.script.toBuffer();
  const controllingScriptHash = tbc.crypto.Hash.sha256(controllingScript);
  if (!tbc.crypto.Hash.sha256ripemd160(controllingScriptHash).equals(controllerHash)) {
    fail("contract controller hash160 does not match the controlling output script");
  }
  return {
    data: getTbc20StandardContractTxData(witness.transaction, currentInput.outputIndex),
    currentInputIndex: witness.currentInputIndex,
  };
}

function addBuffer(script: tbc.Script, value: Buffer): void {
  // Small byte strings must use canonical number opcodes under MINIMALDATA.
  // In particular a Pool's zero-fee OP_FALSE OP_RETURN script has Size=02.
  // OP_0 cannot replace the one-byte 00 string: those are different values.
  if (value.length === 1 && value[0] >= 1 && value[0] <= 16) {
    script.add(tbc.Opcode.smallInt(value[0]));
  } else if (value.length === 1 && value[0] === 0x81) {
    script.add(tbc.Opcode.OP_1NEGATE);
  } else {
    script.add(value);
  }
}

function addSmallScriptNumber(script: tbc.Script, value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 16) {
    fail(`${name} must be an integer in [0, 16]`);
  }
  script.add(tbc.Opcode.smallInt(value));
}

function addScriptNumber(script: tbc.Script, value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${name} must be a non-negative safe integer`);
  }
  if (value <= 16) {
    addSmallScriptNumber(script, value, name);
  } else {
    addBuffer(script, encodeTbc20StandardUnsignedLe(value));
  }
}

function addOutputData(script: tbc.Script, output: TBC20StandardOutputData): void {
  addBuffer(script, output.value);
  addBuffer(script, output.lockingScript.suffixData);
  addBuffer(script, output.lockingScript.partialHash);
  addBuffer(script, output.lockingScript.size);
}

function addOutputGroupData(script: tbc.Script, output: TBC20StandardOutputGroupData): void {
  addOutputData(script, output.code);
  addBuffer(script, output.tape.value);
  addBuffer(script, output.tape.lockingScript);
}

function addPrePreTxData(script: tbc.Script, tx: TBC20StandardPrePreTxData): void {
  addBuffer(script, tx.vlio);
  addBuffer(script, tx.txInputsHashData);
  addBuffer(script, tx.outputsFirstPart);
  addOutputData(script, tx.outputsVerifiedData);
  addBuffer(script, tx.outputsLastPart);
}

function addContractTxData(script: tbc.Script, tx: TBC20StandardContractTxData): void {
  addBuffer(script, tx.vlio);
  addBuffer(script, tx.txInputsHashData);
  addBuffer(script, tx.outputsFirstPart);
  addBuffer(script, tx.outputsMiddlePart.value);
  addBuffer(script, tx.outputsMiddlePart.lockingScript);
  addBuffer(script, tx.outputsLastPart);
}

function addPreTxData(script: tbc.Script, tx: TBC20StandardPreTxData): void {
  addBuffer(script, tx.vlio);
  tx.inputs.forEach((input) => addBuffer(script, input));
  addBuffer(script, tx.unlockingScriptHash);
  addBuffer(script, tx.outputsFirstPart);
  addOutputGroupData(script, tx.outputsGotData);
  addBuffer(script, tx.outputsLastPart);
}

export function buildTbc20StandardUnlockScriptWithSignature(
  options: TBC20StandardUnlockWithSignatureOptions,
): tbc.Script {
  if (!options || typeof options !== "object") {
    fail("options are required");
  }
  const { currentTx, inputIndex, preTx, preTxVout } = options;
  assertVersion10Transaction(currentTx, "currentTx");
  assertVersion10Transaction(preTx, "preTx");
  if (currentTx.inputs.length < 1) {
    fail("currentTx must contain at least one input");
  }
  if (options.inputIndex >= TBC20_STANDARD_AMOUNT_SLOTS) {
    fail(`a TBC20Standard input must be in current vin 0-${TBC20_STANDARD_AMOUNT_SLOTS - 1}`);
  }
  assertCurrentInputLinksPreTx(currentTx, inputIndex, preTx, preTxVout);

  const signature = toSignatureBuffer(options.signature);
  const publicKey = toPublicKeyBuffer(options.publicKey);
  const preTxData = getTbc20StandardPreTxData(preTx, preTxVout);
  const controller = getTbc20StandardController(preTx.outputs[preTxVout].script);
  if (controller[20] === 0) {
    const expectedHash = controller.subarray(0, 20);
    if (!tbc.crypto.Hash.sha256ripemd160(publicKey).equals(expectedHash)) {
      fail("publicKey hash160 does not match the address controller in preTx code");
    }
  }
  const contract = resolveContractWitness(currentTx, controller, options.contractController);
  const currentOutputs = getTbc20StandardCurrentOutputData(currentTx, options.outputGroups);
  const currentInputs = getTbc20StandardCurrentInputsData(currentTx);
  const ancestors = getTbc20StandardPrePreTxArray(
    preTx,
    preTxVout,
    options.ancestorTransactions,
  );

  const unlockingScript = new tbc.Script();
  // This order is copied from tbc20.json unlock.main. Do not reverse arrays:
  // APC expands each struct and fixed array in declaration order.
  currentOutputs.forEach((output) => addOutputGroupData(unlockingScript, output));
  addBuffer(unlockingScript, currentInputs);
  addSmallScriptNumber(unlockingScript, inputIndex, "inputIndex");
  ancestors.forEach((ancestor) => addPrePreTxData(unlockingScript, ancestor));
  addBuffer(unlockingScript, signature);
  addBuffer(unlockingScript, publicKey);
  addContractTxData(unlockingScript, contract.data);
  addScriptNumber(
    unlockingScript,
    contract.currentInputIndex,
    "contractController.currentInputIndex",
  );
  addPreTxData(unlockingScript, preTxData);

  if (unlockingScript.chunks.length !== 123) {
    fail(`internal ABI error: expected 123 pushes, built ${unlockingScript.chunks.length}`);
  }
  return unlockingScript;
}

export function buildTbc20StandardUnlockScript(
  options: TBC20StandardUnlockWithPrivateKeyOptions,
): tbc.Script {
  if (!options || !(options.privateKey instanceof tbc.PrivateKey)) {
    fail("privateKey must be a tbc.PrivateKey");
  }
  const signature = options.currentTx.getSignature(options.inputIndex, options.privateKey);
  if (typeof signature !== "string") {
    fail("privateKey did not produce exactly one transaction signature");
  }
  return buildTbc20StandardUnlockScriptWithSignature({
    currentTx: options.currentTx,
    inputIndex: options.inputIndex,
    preTx: options.preTx,
    preTxVout: options.preTxVout,
    outputGroups: options.outputGroups,
    ancestorTransactions: options.ancestorTransactions,
    contractController: options.contractController,
    signature,
    publicKey: options.privateKey.toPublicKey(),
  });
}
