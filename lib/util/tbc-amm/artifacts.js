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
exports.TBC_AMM_ARTIFACT_MANIFEST = void 0;
exports.getTbcAmmArtifact = getTbcAmmArtifact;
exports.assertPoolFtTapeSize = assertPoolFtTapeSize;
exports.instantiatePoolCode = instantiatePoolCode;
exports.parsePoolCodeBody = parsePoolCodeBody;
exports.parsePoolCodeTail = parsePoolCodeTail;
exports.parsePoolCode = parsePoolCode;
const node_crypto_1 = require("node:crypto");
const tbc = __importStar(require("tbc-lib-js"));
const authorization_1 = require("./authorization");
const SOURCE_BASE_COMMIT = 'bb28a36c4c7aeb061c0ac811f539097684854d83';
const COMPILER_COMMIT = '8bc16116ce28868ccd671413026c545660b557cd';
exports.TBC_AMM_ARTIFACT_MANIFEST = Object.freeze({
    // Pool templates are pinned to the source worktree with a 168-byte Tape and a variable tag.
    sourceCommit: null,
    sourceBaseCommit: SOURCE_BASE_COMMIT,
    sourceRevision: 'worktree',
    sourceChanges: Object.freeze(['src/pool.ct', 'src/pool_hash_lock.ct']),
    compiler: Object.freeze({ name: 'utxo_compiler', version: '1.0.0', commit: COMPILER_COMMIT }),
    whitelistProfile: authorization_1.TBC_AMM_WHITELIST_PROFILE,
    artifacts: Object.freeze({
        pool: Object.freeze({
            sourceSha256: '828f6cdce0ae54e5f0e8aa4cf7acb97e94fb6c93d10b1cc4ffec626f189e570a',
            sourceArtifactSha256: 'ecc47489086b5f2dc700f4f6820182c49420bfbbe2d77b35113e9800d12fcf04',
            artifactSha256: 'ecc47489086b5f2dc700f4f6820182c49420bfbbe2d77b35113e9800d12fcf04',
            canonicalArtifactSha256: '00e41320f5f5bb07c2c43d68f51e0d31de80ce372bb53f9c11f1a1daa0878538',
            templateSha256: 'a821abdb280268430ad7ea7a9421068a719a8e959b84c11265d4456e8d740db7',
            fill: true,
            codeBytes: 5387, // Minimum with an explicit empty tag; the default UTF-8 "NULL" tag gives 5391 bytes.
            activeAbiFields: Object.freeze([66, 76, 56, 68]),
        }),
        pool_hash_lock: Object.freeze({
            sourceSha256: '3328e9039e270b26fa1916d17becc9b5d8bc221c43db265d6a4a74e1a0d18b87',
            sourceArtifactSha256: 'bb10165f6e70a7ef76caf3eb81f3387309350777319a782ab7af282c9ff5991a',
            artifactSha256: 'bb10165f6e70a7ef76caf3eb81f3387309350777319a782ab7af282c9ff5991a',
            canonicalArtifactSha256: 'c3e79fd27a4da94579762b7218461defddc61373a901144a4ce295e9834f0820',
            templateSha256: '834610c0726fa0829c50aaa75c3a0b58c046105248f0b023257437a22f8aca22',
            fill: true,
            // One Controller: explicit empty tag gives 5387 bytes, default "NULL" gives 5391.
            codeBytes: 5387, // Each extra Controller adds 27 bytes.
            activeAbiFields: Object.freeze([68, 78, 58, 70]),
        }),
        'tbc20-lp': Object.freeze({
            sourceSha256: '578b40b052dddddf500e1a4db03cd8c45f5160568900d6e3e4242445940ddd7b',
            sourceArtifactSha256: '11aaa0a25012b77e2a36d07455997ecf706689f4bb351e81789494ad12da7ef0',
            artifactSha256: '58b4a58251d365261be9411df711c5f54c7cc758316593fc1c614f418b37f75d',
            canonicalArtifactSha256: '25eebbe10d2aed9c35a8e3c6c7f5ac73b3d10ab023bf382b094022990d444849',
            templateSha256: '7a6c905a0b0dcfceebc859de67b4212e2e17ed9ce348b50aec4a5c184a59ced4',
            fill: true,
            codeBytes: 2659,
            partialOffset: 2624,
            activeAbiFields: Object.freeze([123]),
        }),
        'tbc20-lp-locktime': Object.freeze({
            sourceSha256: 'ba0a56d68b1c76b8d8db3f8a174cdf8b42a2e15291a01379ed529c49f2a9ed01',
            sourceArtifactSha256: 'ee9ecb880916ff60004a36ab37a412baa5d0e97e78a7a182d00f44d0bf204795',
            artifactSha256: 'd908137b0354f87409ce36a8792f4d74745c6e0f21b673b85e62f304cfd970ec',
            canonicalArtifactSha256: '44f76c2c7dcbd439859010c69f9b179aa53f6033af3ef03846c5e19ed681de5f',
            templateSha256: '116e6c843ebe4737e8cab0bb2a1da35a51883aaf01d35b1a0db1919700ff4f1f',
            fill: true,
            codeBytes: 2851,
            partialOffset: 2816,
            activeAbiFields: Object.freeze([123]),
        }),
    }),
});
const ARTIFACTS = Object.freeze({
    pool: require('./artifacts/pool.json'),
    pool_hash_lock: require('./artifacts/pool_hash_lock.json'),
    'tbc20-lp': require('./artifacts/tbc20-lp.json'),
    'tbc20-lp-locktime': require('./artifacts/tbc20-lp-locktime.json'),
});
const sha256 = (data) => (0, node_crypto_1.createHash)('sha256').update(data).digest();
const verifiedArtifacts = new Set();
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value))
            deepFreeze(child);
        Object.freeze(value);
    }
}
/** Validates the entire JSON (including ABI), then returns an immutable artifact. */
function getTbcAmmArtifact(name) {
    if (!Object.prototype.hasOwnProperty.call(ARTIFACTS, name))
        throw new Error('TBC AMM: unknown artifact profile');
    const artifact = ARTIFACTS[name];
    if (verifiedArtifacts.has(name))
        return artifact;
    const manifest = exports.TBC_AMM_ARTIFACT_MANIFEST.artifacts[name];
    if (sha256(JSON.stringify(artifact)).toString('hex') !== manifest.canonicalArtifactSha256 ||
        sha256(artifact.lock.hex).toString('hex') !== manifest.templateSha256 ||
        artifact.metadata.git_commit_hash !== COMPILER_COMMIT ||
        artifact.metadata.compiler_version !== '1.0.0') {
        throw new Error(`TBC AMM: frozen artifact integrity check failed: ${name}`);
    }
    deepFreeze(artifact);
    verifiedArtifacts.add(name);
    return artifact;
}
const TAG_PLACEHOLDER = '<self.ServiceProviderTag>';
const CODE_FLAG = Buffer.from('09504f4f4c434f444532', 'hex');
const TAG_TEMPLATE_END = TAG_PLACEHOLDER + CODE_FLAG.toString('hex');
// Preserve the pinned compiler's post-OP_RETURN padding when expanding the whitelist.
const CONTROLLER_RETURN = Buffer.from('ad516a11ffffffffffffffffffffffffffffffffff', 'hex');
const CONTROLLER_CODE_END = CONTROLLER_RETURN.toString('hex') + TAG_TEMPLATE_END;
const CONTROLLER_TAIL = '76a9<self.Controller20>88' + CONTROLLER_CODE_END;
const TOKENS = /(<self\.(?:OriginalUTXO36|TbcFeeScriptHash32|FeeController20|FtTapeSize1)>)/;
function assertBytes(bytes, length, label) {
    if (!Buffer.isBuffer(bytes) || bytes.length !== length)
        throw new Error(`TBC AMM: ${label} must be exactly ${length} bytes`);
}
function assertPoolFtTapeSize(size, withLpLocktime = false) {
    const minimum = withLpLocktime ? 66 : 61;
    if (!Number.isSafeInteger(size) || size < minimum || size > 127)
        throw new Error(`TBC AMM: FT/LP Tape size must be ${minimum}-127 bytes`);
}
function templateFor(authorization) {
    if (authorization.kind === 'public')
        return getTbcAmmArtifact('pool').lock.hex;
    const template = getTbcAmmArtifact('pool_hash_lock').lock.hex;
    if (!template.endsWith(CONTROLLER_TAIL) ||
        (template.match(/<self\.Controller20>/g) ?? []).length !== 1) {
        throw new Error('TBC AMM: controller authorization replacement boundary changed');
    }
    return (template.slice(0, -CONTROLLER_TAIL.length) +
        '76a9' +
        (0, authorization_1.buildControllerMembershipScript)(authorization.controllerPubKeyHashes).toString('hex') +
        CONTROLLER_CODE_END);
}
/** Instantiates only the pinned compiler template and the audited whitelist tail. */
function instantiatePoolCode(options) {
    if (!options || typeof options !== 'object')
        throw new Error('TBC AMM: Pool Code parameters are required');
    assertBytes(options.originalUTXO, 36, 'OriginalUTXO');
    assertBytes(options.tbcFeeScriptHash, 32, 'TbcFeeScriptHash (SHA256 of the P2PKH script)');
    assertPoolFtTapeSize(options.ftTapeSize);
    const serviceProviderTag = options.serviceProviderTag === undefined
        ? Buffer.from('NULL', 'utf8')
        : options.serviceProviderTag;
    if (!Buffer.isBuffer(serviceProviderTag))
        throw new Error('TBC AMM: ServiceProviderTag must be a Buffer');
    const authorization = (0, authorization_1.normalizePoolAuthorization)(options.authorization);
    const hex = templateFor(authorization)
        .replaceAll('<self.OriginalUTXO36>', `24${options.originalUTXO.toString('hex')}`)
        .replaceAll('<self.TbcFeeScriptHash32>', `20${options.tbcFeeScriptHash.toString('hex')}`)
        .replaceAll('<self.FtTapeSize1>', `01${options.ftTapeSize.toString(16).padStart(2, '0')}`)
        .replace(TAG_PLACEHOLDER, new tbc.Script().add(serviceProviderTag).toHex());
    if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0)
        throw new Error('TBC AMM: unresolved constructor placeholder');
    return tbc.Script.fromHex(hex);
}
function parsePoolCodeBody(bytes, template) {
    let offset = 0;
    const values = new Map();
    for (const segment of template.split(TOKENS)) {
        if (TOKENS.test(segment)) {
            const length = Number(segment.match(/(\d+)>$/)[1]);
            if (bytes[offset] !== length || offset + 1 + length > bytes.length)
                throw new Error('TBC AMM: noncanonical constructor push');
            const value = Buffer.from(bytes.subarray(offset + 1, offset + 1 + length));
            const previous = values.get(segment);
            if (previous && !previous.equals(value))
                throw new Error('TBC AMM: inconsistent repeated constructor parameter');
            values.set(segment, value);
            offset += length + 1;
        }
        else {
            const expected = Buffer.from(segment, 'hex');
            if (!bytes.subarray(offset, offset + expected.length).equals(expected))
                throw new Error(`TBC AMM: unrecognized Pool template at byte ${offset}`);
            offset += expected.length;
        }
    }
    return { offset, values };
}
function parsePoolCodeTail(bytes, codeFlag) {
    let serviceProviderTag;
    let bodyBytes;
    try {
        // Read pushes, not marker-like bytes inside the tag. The library decoder permits
        // truncated pushes, so compare the exact serialized tail with our canonical encoding.
        const chunks = tbc.Script.fromBuffer(bytes).chunks;
        if (chunks.length < 2)
            throw new Error('Missing Pool tag');
        const tag = chunks[chunks.length - 2];
        if (tag.opcodenum === 0) {
            serviceProviderTag = Buffer.alloc(0);
        }
        else if (Buffer.isBuffer(tag.buf) && tag.len === tag.buf.length) {
            serviceProviderTag = Buffer.from(tag.buf);
        }
        else {
            throw new Error('Invalid Pool tag push');
        }
        const canonicalTail = Buffer.concat([
            new tbc.Script().add(serviceProviderTag).toBuffer(),
            codeFlag,
        ]);
        const actualTail = tbc.Script.fromChunks(chunks.slice(-2)).toBuffer();
        if (!actualTail.equals(canonicalTail) || !bytes.subarray(-actualTail.length).equals(actualTail))
            throw new Error('Invalid Pool tag or marker');
        bodyBytes = bytes.subarray(0, bytes.length - actualTail.length);
    }
    catch (_error) {
        throw new Error('TBC AMM: script does not match a supported canonical Pool Code template');
    }
    return { serviceProviderTag, bodyBytes };
}
/** Rejects any changed body, extra branch, noncanonical push, or forged marker. */
function parsePoolCode(script) {
    const bytes = Buffer.isBuffer(script)
        ? Buffer.from(script)
        : script instanceof tbc.Script
            ? script.toBuffer()
            : undefined;
    if (!bytes)
        throw new Error('TBC AMM: Pool Code must be a Buffer or Script');
    const { serviceProviderTag, bodyBytes } = parsePoolCodeTail(bytes, CODE_FLAG);
    for (const name of ['pool', 'pool_hash_lock']) {
        const artifact = getTbcAmmArtifact(name);
        try {
            const template = name === 'pool'
                ? artifact.lock.hex.slice(0, -TAG_TEMPLATE_END.length)
                : artifact.lock.hex.slice(0, -CONTROLLER_TAIL.length) + '76a9';
            const body = parsePoolCodeBody(bodyBytes, template);
            let authorization;
            if (name === 'pool') {
                if (!artifact.lock.hex.endsWith(TAG_TEMPLATE_END) || body.offset !== bodyBytes.length)
                    continue;
                authorization = { kind: 'public' };
            }
            else {
                if (!artifact.lock.hex.endsWith(CONTROLLER_TAIL) ||
                    body.offset > bodyBytes.length - CONTROLLER_RETURN.length ||
                    !bodyBytes.subarray(-CONTROLLER_RETURN.length).equals(CONTROLLER_RETURN))
                    continue;
                const hashes = (0, authorization_1.parseControllerMembershipScript)(bodyBytes.subarray(body.offset, bodyBytes.length - CONTROLLER_RETURN.length));
                authorization = { kind: 'controller', controllerPubKeyHashes: hashes };
            }
            const originalUTXO = body.values.get('<self.OriginalUTXO36>');
            const tbcFeeScriptHash = body.values.get('<self.TbcFeeScriptHash32>');
            const tape = body.values.get('<self.FtTapeSize1>');
            if (!originalUTXO || !tbcFeeScriptHash || !tape)
                continue;
            const parameters = {
                originalUTXO,
                tbcFeeScriptHash,
                ftTapeSize: tape[0],
                authorization,
                serviceProviderTag,
            };
            if (!instantiatePoolCode(parameters).toBuffer().equals(bytes))
                continue;
            return {
                ...parameters,
                serviceProviderTag,
                poolCodeHash: sha256(bytes),
                profile: name === 'pool' ? 'tbc-amm-public-v1' : authorization_1.TBC_AMM_WHITELIST_PROFILE,
            };
        }
        catch (_error) {
            /* Try the other pinned profile, never an arbitrary script. */
        }
    }
    throw new Error('TBC AMM: script does not match a supported canonical Pool Code template');
}
