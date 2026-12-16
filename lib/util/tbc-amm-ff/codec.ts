import { createHash } from 'node:crypto';
import * as tbc from 'tbc-lib-js';
import { assertPoolFtTapeSize, parsePoolCodeBody, parsePoolCodeTail } from '../tbc-amm/artifacts';
import type { TBCAMMArtifact } from '../tbc-amm/artifacts';
import {
  buildControllerMembershipScript,
  normalizePoolAuthorization,
  parseControllerMembershipScript,
} from '../tbc-amm/authorization';
import type { PoolAuthorization } from '../tbc-amm/authorization';
import {
  assertPoolAmount,
  poolVariant,
  readPoolSettings,
  writePoolContractId,
  writePoolSettings,
} from '../tbc-amm/tape';
import type { DecodedPoolTape, PoolTapeFields } from '../tbc-amm/tape';
import { tbcAmmFail } from '../tbc-amm/transaction';

// apc-contract, utxo_compiler 1.0.0 --asa, without --fill.
function pinnedTemplate(artifact: TBCAMMArtifact, digest: string): string {
  if (createHash('sha256').update(JSON.stringify(artifact)).digest('hex') !== digest)
    tbcAmmFail('FT/FT Pool artifact integrity check failed');
  return artifact.lock.hex;
}

// pool_ftft.ct SHA256 0645c0162122414745548e062d300e53e76df0c1102695e2cfb062a5a47778d3
const publicTemplate = pinnedTemplate(
  require('./artifacts/pool_ftft.json'),
  '0deb6e5a948bdfd05d1321fc0a24e36b05fe67668a948c1f72f41b5c05cfbfe2'
);
// pool_ftft_hash_lock.ct SHA256 6720e5cf85688b8488ce5529e041be16d5069cc446707d696dd4144d035d240a
const lockedTemplate = pinnedTemplate(
  require('./artifacts/pool_ftft_hash_lock.json'),
  '8b98f3c8e90802edfd945516487f5f1a399213ed017c0f345178d48f8260ce72'
);
const flag = new tbc.Script().add(Buffer.from('POOLFFCODE2')).toBuffer();
const tail = '<self.ServiceProviderTag>' + flag.toString('hex');
// Only replace the controller comparison between HASH160 and CHECKSIGVERIFY.
// The locked template has distinct stack offsets even before this fragment.
const controllerReturn = Buffer.from('ad516a', 'hex');
const lockedEnd = controllerReturn.toString('hex') + tail;
const comparison = '<self.Controller20>88';
if (!publicTemplate.endsWith(tail) || !lockedTemplate.endsWith('76a9' + comparison + lockedEnd))
  tbcAmmFail('unexpected FT/FT Pool authorization boundary');
const lockedPrefix = lockedTemplate.slice(0, -(comparison.length + lockedEnd.length));
const header = Buffer.from('006a4cdd', 'hex');
const marker = new tbc.Script().add(Buffer.from('POOLFFTAPE')).toBuffer();
const CONFIG_OFFSET = 130;
const MARKER_OFFSET = CONFIG_OFFSET + 95;
const TAPE_BYTES = MARKER_OFFSET + marker.length;
const amounts = ['ftLpAmount', 'ftAAmount', 'ftBAmount'] as const;

interface FFCode {
  originalUTXO: Buffer;
  feeController: Buffer;
  ftTapeSize: number;
  serviceProviderTag: Buffer;
  authorization?: PoolAuthorization;
}

export function instantiateFFCode(params: FFCode): tbc.Script {
  const { originalUTXO, feeController, ftTapeSize, serviceProviderTag } = params;
  assertPoolFtTapeSize(ftTapeSize);
  if (originalUTXO.length !== 36 || feeController.length !== 20 || !Buffer.isBuffer(serviceProviderTag))
    tbcAmmFail('invalid pool_ftft constructor parameters');
  const authorization = normalizePoolAuthorization(
    params.authorization === undefined ? { kind: 'public' } : params.authorization
  );
  const template =
    authorization.kind === 'public'
      ? publicTemplate
      : lockedPrefix +
        buildControllerMembershipScript(authorization.controllerPubKeyHashes).toString('hex') +
        lockedEnd;
  const hex = template
    .replaceAll('<self.OriginalUTXO36>', '24' + originalUTXO.toString('hex'))
    .replaceAll('<self.FeeController20>', '14' + feeController.toString('hex'))
    .replaceAll('<self.FtTapeSize1>', '01' + ftTapeSize.toString(16))
    .replace('<self.ServiceProviderTag>', new tbc.Script().add(serviceProviderTag).toHex());
  if (hex.includes('<')) tbcAmmFail('unresolved pool_ftft constructor parameter');
  return tbc.Script.fromHex(hex);
}

export function parseFFCode(script: tbc.Script) {
  const bytes = script.toBuffer();
  const { serviceProviderTag, bodyBytes } = parsePoolCodeTail(bytes, flag);
  const locked = bodyBytes.subarray(-controllerReturn.length).equals(controllerReturn);
  const { offset, values } = parsePoolCodeBody(
    bodyBytes,
    locked ? lockedPrefix : publicTemplate.slice(0, -tail.length)
  );
  const authorization: PoolAuthorization = locked
    ? {
        kind: 'controller',
        controllerPubKeyHashes: parseControllerMembershipScript(
          bodyBytes.subarray(offset, -controllerReturn.length)
        ),
      }
    : { kind: 'public' };
  const params = {
    originalUTXO: values.get('<self.OriginalUTXO36>')!,
    feeController: values.get('<self.FeeController20>')!,
    ftTapeSize: values.get('<self.FtTapeSize1>')![0],
    serviceProviderTag,
    authorization,
  };
  if (!instantiateFFCode(params).toBuffer().equals(bytes))
    tbcAmmFail('unexpected FT/FT Pool Code');
  return { ...params, poolCodeHash: tbc.crypto.Hash.sha256(bytes) };
}

export interface PoolFFTapeFields extends Omit<PoolTapeFields, 'tbcAmount'> {
  readonly ftBPartialHash: Buffer;
  readonly ftBCodeSize: number;
  readonly ftBAmount: bigint;
  /** Both contract IDs use the display byte order of the trusted FT genesis txids. */
  readonly ftBContractId: string;
}

export interface PoolFFTape extends PoolFFTapeFields {
  /** The immutable 95 bytes between the pricing amounts and the marker push. */
  readonly suffixData: Buffer;
  readonly flag: 'POOLFFTAPE';
  readonly variant: DecodedPoolTape['variant'];
}

/** 221-byte data push followed by the 10-byte POOLFFTAPE marker push. */
export function encodePoolFFTape(fields: PoolFFTapeFields): Buffer {
  const data = Buffer.alloc(TAPE_BYTES);
  header.copy(data);
  const identities = [
    [fields.ftLpPartialHash, fields.ftLpCodeSize],
    [fields.ftAPartialHash, fields.ftACodeSize],
    [fields.ftBPartialHash, fields.ftBCodeSize],
  ] as const;
  identities.forEach(([hash, size], i) => {
    if (
      !Buffer.isBuffer(hash) ||
      hash.length !== 32 ||
      !Number.isInteger(size) ||
      size < 256 ||
      size > 32767
    )
      tbcAmmFail('invalid FT/FT Pool token identity');
    hash.copy(data, 4 + 34 * i);
    data.writeUInt16LE(size, 36 + 34 * i);
  });
  amounts.forEach((key, i) => {
    assertPoolAmount(fields[key], key);
    data.writeBigUInt64LE(fields[key], 106 + 8 * i);
  });
  writePoolContractId(data, CONFIG_OFFSET, fields.ftAContractId, 'ftAContractId');
  writePoolContractId(data, CONFIG_OFFSET + 32, fields.ftBContractId, 'ftBContractId');
  writePoolSettings(data, CONFIG_OFFSET + 64, fields);
  marker.copy(data, MARKER_OFFSET);
  return data;
}

export function decodePoolFFTape(script: Buffer | tbc.Script): PoolFFTape {
  const data = Buffer.from(Buffer.isBuffer(script) ? script : script.toBuffer());
  if (
    data.length !== TAPE_BYTES ||
    !data.subarray(0, 4).equals(header) ||
    !data.subarray(MARKER_OFFSET).equals(marker)
  )
    tbcAmmFail('expected 236-byte Pool Tape with 006a4cdd header and 0a POOLFFTAPE marker');
  const fields: PoolFFTapeFields = {
    ftLpPartialHash: data.subarray(4, 36),
    ftLpCodeSize: data.readUInt16LE(36),
    ftAPartialHash: data.subarray(38, 70),
    ftACodeSize: data.readUInt16LE(70),
    ftBPartialHash: data.subarray(72, 104),
    ftBCodeSize: data.readUInt16LE(104),
    ftLpAmount: data.readBigUInt64LE(106),
    ftAAmount: data.readBigUInt64LE(114),
    ftBAmount: data.readBigUInt64LE(122),
    ftAContractId: data.subarray(CONFIG_OFFSET, CONFIG_OFFSET + 32).toString('hex'),
    ftBContractId: data.subarray(CONFIG_OFFSET + 32, CONFIG_OFFSET + 64).toString('hex'),
    ...readPoolSettings(data, CONFIG_OFFSET + 64),
  };
  encodePoolFFTape(fields);
  return {
    ...fields,
    suffixData: Buffer.from(data.subarray(CONFIG_OFFSET, MARKER_OFFSET)),
    flag: 'POOLFFTAPE',
    variant: poolVariant(fields),
  };
}
