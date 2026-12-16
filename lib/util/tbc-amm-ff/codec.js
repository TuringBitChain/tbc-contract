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
exports.instantiateFFCode = instantiateFFCode;
exports.parseFFCode = parseFFCode;
exports.encodePoolFFTape = encodePoolFFTape;
exports.decodePoolFFTape = decodePoolFFTape;
const node_crypto_1 = require("node:crypto");
const tbc = __importStar(require("tbc-lib-js"));
const artifacts_1 = require("../tbc-amm/artifacts");
const authorization_1 = require("../tbc-amm/authorization");
const tape_1 = require("../tbc-amm/tape");
const transaction_1 = require("../tbc-amm/transaction");
// apc-contract, utxo_compiler 1.0.0 --asa, without --fill.
function pinnedTemplate(artifact, digest) {
    if ((0, node_crypto_1.createHash)('sha256').update(JSON.stringify(artifact)).digest('hex') !== digest)
        (0, transaction_1.tbcAmmFail)('FT/FT Pool artifact integrity check failed');
    return artifact.lock.hex;
}
// pool_ftft.ct SHA256 0645c0162122414745548e062d300e53e76df0c1102695e2cfb062a5a47778d3
const publicTemplate = pinnedTemplate(require('./artifacts/pool_ftft.json'), '0deb6e5a948bdfd05d1321fc0a24e36b05fe67668a948c1f72f41b5c05cfbfe2');
// pool_ftft_hash_lock.ct SHA256 6720e5cf85688b8488ce5529e041be16d5069cc446707d696dd4144d035d240a
const lockedTemplate = pinnedTemplate(require('./artifacts/pool_ftft_hash_lock.json'), '8b98f3c8e90802edfd945516487f5f1a399213ed017c0f345178d48f8260ce72');
const flag = new tbc.Script().add(Buffer.from('POOLFFCODE2')).toBuffer();
const tail = '<self.ServiceProviderTag>' + flag.toString('hex');
// Only replace the controller comparison between HASH160 and CHECKSIGVERIFY.
// The locked template has distinct stack offsets even before this fragment.
const controllerReturn = Buffer.from('ad516a', 'hex');
const lockedEnd = controllerReturn.toString('hex') + tail;
const comparison = '<self.Controller20>88';
if (!publicTemplate.endsWith(tail) || !lockedTemplate.endsWith('76a9' + comparison + lockedEnd))
    (0, transaction_1.tbcAmmFail)('unexpected FT/FT Pool authorization boundary');
const lockedPrefix = lockedTemplate.slice(0, -(comparison.length + lockedEnd.length));
const header = Buffer.from('006a4cdd', 'hex');
const marker = new tbc.Script().add(Buffer.from('POOLFFTAPE')).toBuffer();
const CONFIG_OFFSET = 130;
const MARKER_OFFSET = CONFIG_OFFSET + 95;
const TAPE_BYTES = MARKER_OFFSET + marker.length;
const amounts = ['ftLpAmount', 'ftAAmount', 'ftBAmount'];
function instantiateFFCode(params) {
    const { originalUTXO, feeController, ftTapeSize, serviceProviderTag } = params;
    (0, artifacts_1.assertPoolFtTapeSize)(ftTapeSize);
    if (originalUTXO.length !== 36 || feeController.length !== 20 || !Buffer.isBuffer(serviceProviderTag))
        (0, transaction_1.tbcAmmFail)('invalid pool_ftft constructor parameters');
    const authorization = (0, authorization_1.normalizePoolAuthorization)(params.authorization === undefined ? { kind: 'public' } : params.authorization);
    const template = authorization.kind === 'public'
        ? publicTemplate
        : lockedPrefix +
            (0, authorization_1.buildControllerMembershipScript)(authorization.controllerPubKeyHashes).toString('hex') +
            lockedEnd;
    const hex = template
        .replaceAll('<self.OriginalUTXO36>', '24' + originalUTXO.toString('hex'))
        .replaceAll('<self.FeeController20>', '14' + feeController.toString('hex'))
        .replaceAll('<self.FtTapeSize1>', '01' + ftTapeSize.toString(16))
        .replace('<self.ServiceProviderTag>', new tbc.Script().add(serviceProviderTag).toHex());
    if (hex.includes('<'))
        (0, transaction_1.tbcAmmFail)('unresolved pool_ftft constructor parameter');
    return tbc.Script.fromHex(hex);
}
function parseFFCode(script) {
    const bytes = script.toBuffer();
    const { serviceProviderTag, bodyBytes } = (0, artifacts_1.parsePoolCodeTail)(bytes, flag);
    const locked = bodyBytes.subarray(-controllerReturn.length).equals(controllerReturn);
    const { offset, values } = (0, artifacts_1.parsePoolCodeBody)(bodyBytes, locked ? lockedPrefix : publicTemplate.slice(0, -tail.length));
    const authorization = locked
        ? {
            kind: 'controller',
            controllerPubKeyHashes: (0, authorization_1.parseControllerMembershipScript)(bodyBytes.subarray(offset, -controllerReturn.length)),
        }
        : { kind: 'public' };
    const params = {
        originalUTXO: values.get('<self.OriginalUTXO36>'),
        feeController: values.get('<self.FeeController20>'),
        ftTapeSize: values.get('<self.FtTapeSize1>')[0],
        serviceProviderTag,
        authorization,
    };
    if (!instantiateFFCode(params).toBuffer().equals(bytes))
        (0, transaction_1.tbcAmmFail)('unexpected FT/FT Pool Code');
    return { ...params, poolCodeHash: tbc.crypto.Hash.sha256(bytes) };
}
/** 221-byte data push followed by the 10-byte POOLFFTAPE marker push. */
function encodePoolFFTape(fields) {
    const data = Buffer.alloc(TAPE_BYTES);
    header.copy(data);
    const identities = [
        [fields.ftLpPartialHash, fields.ftLpCodeSize],
        [fields.ftAPartialHash, fields.ftACodeSize],
        [fields.ftBPartialHash, fields.ftBCodeSize],
    ];
    identities.forEach(([hash, size], i) => {
        if (!Buffer.isBuffer(hash) ||
            hash.length !== 32 ||
            !Number.isInteger(size) ||
            size < 256 ||
            size > 32767)
            (0, transaction_1.tbcAmmFail)('invalid FT/FT Pool token identity');
        hash.copy(data, 4 + 34 * i);
        data.writeUInt16LE(size, 36 + 34 * i);
    });
    amounts.forEach((key, i) => {
        (0, tape_1.assertPoolAmount)(fields[key], key);
        data.writeBigUInt64LE(fields[key], 106 + 8 * i);
    });
    (0, tape_1.writePoolContractId)(data, CONFIG_OFFSET, fields.ftAContractId, 'ftAContractId');
    (0, tape_1.writePoolContractId)(data, CONFIG_OFFSET + 32, fields.ftBContractId, 'ftBContractId');
    (0, tape_1.writePoolSettings)(data, CONFIG_OFFSET + 64, fields);
    marker.copy(data, MARKER_OFFSET);
    return data;
}
function decodePoolFFTape(script) {
    const data = Buffer.from(Buffer.isBuffer(script) ? script : script.toBuffer());
    if (data.length !== TAPE_BYTES ||
        !data.subarray(0, 4).equals(header) ||
        !data.subarray(MARKER_OFFSET).equals(marker))
        (0, transaction_1.tbcAmmFail)('expected 236-byte Pool Tape with 006a4cdd header and 0a POOLFFTAPE marker');
    const fields = {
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
        ...(0, tape_1.readPoolSettings)(data, CONFIG_OFFSET + 64),
    };
    encodePoolFFTape(fields);
    return {
        ...fields,
        suffixData: Buffer.from(data.subarray(CONFIG_OFFSET, MARKER_OFFSET)),
        flag: 'POOLFFTAPE',
        variant: (0, tape_1.poolVariant)(fields),
    };
}
