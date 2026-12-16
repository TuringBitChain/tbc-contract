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
exports.AMMAssets = exports.AMMToken = exports.PreparedTBCAMMOperation = exports.ownerController = exports.signerAddress = exports.slots = exports.BURN_CONTROLLER = exports.ZERO_SLOTS = void 0;
const tbc = __importStar(require("tbc-lib-js"));
const tbc20_standard_1 = require("../../contract/tbc20-standard");
const tbc20_lp_1 = require("../../contract/tbc20-lp");
const tbc20_lp_unlock_1 = require("./tbc20-lp-unlock");
const tbc20_standard_unlock_1 = require("../tbc20-standard/tbc20-standard-unlock");
const artifacts_1 = require("./artifacts");
const authorization_1 = require("./authorization");
const tape_1 = require("./tape");
const transaction_1 = require("./transaction");
const h160 = (data) => tbc.crypto.Hash.sha256ripemd160(data);
exports.ZERO_SLOTS = [0n, 0n, 0n, 0n, 0n, 0n];
exports.BURN_CONTROLLER = Buffer.from('759d6677091e973b9e9d99f19c68fbf43e3f05f900', 'hex');
const slots = (entries) => {
    const amounts = [...exports.ZERO_SLOTS];
    for (const [index, amount] of entries) {
        (0, tape_1.assertPoolAmount)(amount, 'amount slot');
        amounts[index] = amount;
    }
    return amounts;
};
exports.slots = slots;
const signerAddress = (input) => tbc.PublicKey.fromBuffer((0, transaction_1.publicKeyBytes)(input.signer.publicKey)).toAddress().toString();
exports.signerAddress = signerAddress;
const ownerController = (address) => tbc20_standard_1.TBC20Standard.addressController(address);
exports.ownerController = ownerController;
const cloneTransaction = (tx) => new tbc.Transaction(tx.uncheckedSerialize());
function encodeServiceProviderTag(tag) {
    if (tag === undefined)
        return Buffer.from('NULL', 'utf8');
    if (Buffer.isBuffer(tag))
        return Buffer.from(tag);
    if (typeof tag !== 'string')
        (0, transaction_1.tbcAmmFail)('serviceProviderTag must be UTF-8 text or a Buffer');
    const bytes = Buffer.from(tag, 'utf8');
    if (bytes.toString('utf8') !== tag)
        (0, transaction_1.tbcAmmFail)('serviceProviderTag contains invalid Unicode text; use a Buffer for raw bytes');
    return bytes;
}
function copyDetails(value) {
    if (Buffer.isBuffer(value))
        return Buffer.from(value);
    if (Array.isArray(value))
        return value.map((item) => copyDetails(item));
    if (value !== null && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyDetails(item)]));
    return value;
}
/** The two Pool variants share fee reservation, transaction snapshots and external signing. */
class PreparedTBCAMMOperation {
    prepared;
    readState;
    layoutValue;
    quoteValue;
    constructor(prepared, layout, quote, readState) {
        this.prepared = prepared;
        this.readState = readState;
        this.layoutValue = copyDetails(layout);
        this.quoteValue = copyDetails(quote);
    }
    get layout() {
        return copyDetails(this.layoutValue);
    }
    get quote() {
        return copyDetails(this.quoteValue);
    }
    get transaction() {
        return this.prepared.transaction;
    }
    get signingRequests() {
        return this.prepared.signingRequests;
    }
    get feeSat() {
        return this.prepared.feeSat;
    }
    get changeVout() {
        return this.prepared.changeVout;
    }
    result(result) {
        return {
            ...result,
            layout: this.layout,
            quote: this.quote,
            nextState: this.readState?.(result.transaction),
        };
    }
    finalize(signatures) {
        return this.result(this.prepared.finalize(signatures));
    }
    async sign() {
        return this.result(await this.prepared.sign());
    }
}
exports.PreparedTBCAMMOperation = PreparedTBCAMMOperation;
/** A verified TBC20 genesis pins the identity and extension of every subsequent input. */
class AMMToken {
    genesis;
    code;
    tape;
    identity;
    tapeSize;
    constructor(ftGenesisTx) {
        if (!(ftGenesisTx instanceof tbc.Transaction))
            (0, transaction_1.tbcAmmFail)('ftGenesisTx is required');
        this.genesis = cloneTransaction(ftGenesisTx);
        if (this.genesis.inputs.length !== 1 ||
            this.genesis.outputs.length < 2 ||
            this.genesis.outputs.length > 3)
            (0, transaction_1.tbcAmmFail)('expected canonical TBC20Standard genesis Code/Tape at vout 0/1');
        const root = { parentTx: this.genesis, outputIndex: 0 };
        this.code = (0, transaction_1.referenceOutput)(root).script;
        this.tape = this.genesis.outputs[1].script;
        if (this.genesis.outputs[0].satoshis !== 500 || this.genesis.outputs[1].satoshis !== 0)
            (0, transaction_1.tbcAmmFail)('FT genesis Code/Tape must be 500/0 sat');
        const tape = tbc20_standard_1.TBC20Standard.parseTape(this.tape);
        this.tapeSize = tape.size;
        tbc20_standard_1.TBC20Standard.validateCode(this.code, this.tapeSize);
        const input = this.genesis.inputs[0];
        const expectedCode = tbc20_standard_1.TBC20Standard.instantiateCode({
            originalUTXO: { txId: input.prevTxId.toString('hex'), outputIndex: input.outputIndex },
            tapeSize: this.tapeSize,
            controller: (0, tbc20_standard_unlock_1.getTbc20StandardController)(this.code),
        });
        if (!expectedCode.toBuffer().equals(this.code.toBuffer()))
            (0, transaction_1.tbcAmmFail)('FT reference is not its genesis transaction');
        if (tape.amounts[0] <= 0n || tape.amounts.slice(1).some((a) => a !== 0n))
            (0, transaction_1.tbcAmmFail)('invalid canonical FT genesis amounts');
        this.identity = (0, tbc20_standard_unlock_1.getTbc20StandardCodeIdentity)(this.code);
    }
    read(input) {
        const code = (0, transaction_1.referenceOutput)(input);
        const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
        if (code.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
            (0, transaction_1.tbcAmmFail)('FT Code/Tape must be adjacent 500/0 outputs');
        tbc20_standard_1.TBC20Standard.validateCode(code.script, this.tapeSize);
        const tape = tbc20_standard_1.TBC20Standard.parseTape(tapeOutput.script);
        if (tape.size !== this.tapeSize ||
            !tape.extensionData.equals(tbc20_standard_1.TBC20Standard.parseTape(this.tape).extensionData) ||
            !(0, tbc20_standard_unlock_1.getTbc20StandardCodeIdentity)(code.script).equals(this.identity))
            (0, transaction_1.tbcAmmFail)('wrong underlying FT identity or metadata');
        const controller = (0, tbc20_standard_unlock_1.getTbc20StandardController)(code.script);
        return { balance: tape.balance, code: code.script, tape: tapeOutput.script, controller };
    }
    readReserve(input, poolCodeHash) {
        const asset = this.read(input);
        if (!asset.controller.equals(Buffer.concat([h160(poolCodeHash), Buffer.from([1])])))
            (0, transaction_1.tbcAmmFail)('pool FT owner or balance does not match Pool state');
        return asset;
    }
    validate(input, state) {
        if (state) {
            const asset = this.readReserve(input, state.poolCodeHash);
            if (asset.balance !== state.ftAAmount)
                (0, transaction_1.tbcAmmFail)('pool FT owner or balance does not match Pool state');
            return asset;
        }
        const asset = this.read(input);
        const { controller } = asset;
        if (controller[20] !== 0 ||
            !controller.subarray(0, 20).equals(h160((0, transaction_1.publicKeyBytes)(input.signer.publicKey)))) {
            (0, transaction_1.tbcAmmFail)('user FT must be owned by its supplied signer');
        }
        return asset;
    }
}
exports.AMMToken = AMMToken;
/** Shared FT/LP plans. Only Pool-specific output order and witnesses belong to the subclasses. */
class AMMAssets {
    ftA;
    authorization;
    lp;
    serviceProviderTag;
    tapeSize;
    constructor(options) {
        this.serviceProviderTag = encodeServiceProviderTag(options?.serviceProviderTag);
        this.ftA = new AMMToken(options?.ftGenesisTx);
        this.tapeSize = this.ftA.tapeSize;
        const lp = options.lp ?? { kind: 'plain' };
        if (lp.kind !== 'plain' && lp.kind !== 'timelocked')
            (0, transaction_1.tbcAmmFail)('unsupported LP kind');
        (0, artifacts_1.assertPoolFtTapeSize)(this.tapeSize, lp.kind === 'timelocked');
        this.lp = Object.freeze({ kind: lp.kind });
        this.authorization = (0, authorization_1.normalizePoolAuthorization)(options.authorization === undefined ? { kind: 'public' } : options.authorization);
    }
    /** Both lists are canonical. Check the actual Code against the configured pool and its Tape. */
    validatePoolAuthorization(parsed, tape) {
        const locked = parsed.kind === 'controller';
        const hashes = locked ? parsed.controllerPubKeyHashes : [];
        const expected = this.authorization.kind === 'controller' ? this.authorization.controllerPubKeyHashes : [];
        if (parsed.kind !== this.authorization.kind ||
            hashes.length !== expected.length ||
            hashes.some((hash, i) => hash !== expected[i]) ||
            tape.withSwapHashLock !== locked ||
            tape.withLpHashLock !== locked ||
            tape.withLpLocktime !== (this.lp.kind === 'timelocked'))
            (0, transaction_1.tbcAmmFail)('Pool flags or authorization do not match the trusted Code profile');
        return hashes.slice();
    }
    validateControllerSigner(signer) {
        if (this.authorization.kind === 'controller') {
            if (!signer)
                (0, transaction_1.tbcAmmFail)('hash-locked Pool requires a Controller signer');
            (0, authorization_1.assertPoolControllerPublicKey)(this.authorization, (0, transaction_1.publicKeyBytes)(signer.publicKey));
        }
        else if (signer !== undefined) {
            (0, transaction_1.tbcAmmFail)('public Pool has no Controller signature field');
        }
    }
    makeLPCode(poolCodeHash, controller) {
        return tbc20_lp_1.TBC20LP.instantiateCode({
            poolCodeHash,
            controller,
            tapeSize: this.tapeSize,
            timelocked: this.lp.kind === 'timelocked',
        });
    }
    makeLPTape(amounts, lockTime) {
        return tbc20_lp_1.TBC20LP.buildTape({
            amounts,
            tapeSize: this.tapeSize,
            timelocked: this.lp.kind === 'timelocked',
            lockTime,
        });
    }
    validateLP(input, state) {
        const output = (0, transaction_1.referenceOutput)(input);
        const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
        if (output.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
            (0, transaction_1.tbcAmmFail)('LP Code/Tape must be adjacent 500/0 outputs');
        const code = tbc20_lp_1.TBC20LP.validateCode(output.script, {
            tapeSize: this.tapeSize,
            timelocked: this.lp.kind === 'timelocked',
        });
        if (code.controller[20] !== 0 ||
            !code.controller.subarray(0, 20).equals(h160((0, transaction_1.publicKeyBytes)(input.signer.publicKey))))
            (0, transaction_1.tbcAmmFail)('LP must be owned by its supplied signer');
        if (state &&
            (!code.poolCodeHash.equals(state.poolCodeHash) ||
                !code.identity.subarray(0, 32).equals(state.tape.ftLpPartialHash)))
            (0, transaction_1.tbcAmmFail)('LP belongs to a different Pool');
        const tape = tbc20_lp_1.TBC20LP.parseTape(tapeOutput.script, {
            timelocked: code.timelocked,
            tapeSize: this.tapeSize,
        });
        return { code, tape, codeScript: output.script };
    }
    addAsset(outputs, assets, role, family, code, tape, amounts) {
        const codeVout = outputs.length;
        outputs.push((0, transaction_1.addTbcAmmOutput)(code, 500n), (0, transaction_1.addTbcAmmOutput)(tape, 0n));
        assets.push({
            role,
            family,
            codeVout,
            tapeVout: codeVout + 1,
            amountRaw: amounts.reduce((sum, a) => sum + a, 0n),
            amountsByInput: amounts.slice(),
        });
    }
    groups(tx, assets, hasPool) {
        const paired = new Set(assets.map((a) => a.codeVout));
        if (hasPool)
            paired.add(0);
        const result = [];
        for (let i = 0; i < tx.outputs.length; i++) {
            if (paired.has(i)) {
                result.push({ codeVout: i, tapeVout: i + 1 });
                i++;
            }
            else
                result.push({ codeVout: i });
        }
        return result;
    }
    tokenPlan(input, inputIndex, family, assets, pool, poolOwned = false, sequence) {
        return {
            reference: input,
            role: poolOwned ? 'pool-ft' : family === 'tbc20-lp' ? 'lp-owner' : 'user-ft',
            signer: input.signer,
            sequence,
            unlock: (tx, signature, publicKey) => {
                const options = {
                    currentTx: tx,
                    inputIndex,
                    preTx: input.parentTx,
                    preTxVout: input.outputIndex,
                    ancestorTransactions: input.ancestors,
                    outputGroups: this.groups(tx, assets, !!pool),
                    signature: signature,
                    publicKey: publicKey,
                    contractController: poolOwned
                        ? { transaction: pool.parentTx, currentInputIndex: 0 }
                        : undefined,
                };
                return family === 'tbc20-lp'
                    ? (0, tbc20_lp_unlock_1.buildTbc20LpUnlockScriptWithSignature)(options)
                    : (0, tbc20_standard_unlock_1.buildTbc20StandardUnlockScriptWithSignature)(options);
            },
        };
    }
    prepareTransferLP(options) {
        return this.prepareLPTransfer(options, 'transferLP');
    }
    prepareLPTransfer(options, operation) {
        if (!Array.isArray(options.inputs) || options.inputs.length < 1 || options.inputs.length > 5)
            (0, transaction_1.tbcAmmFail)('LP transfer requires 1–5 LP inputs and one funding input');
        (0, tape_1.assertPoolAmount)(options.amountRaw, 'amountRaw');
        if (options.amountRaw === 0n)
            (0, transaction_1.tbcAmmFail)('LP transfer amount must be positive');
        const inputs = options.inputs.map((input) => this.validateLP(input));
        if (inputs.some((input) => !input.code.identity.equals(inputs[0].code.identity)))
            (0, transaction_1.tbcAmmFail)('LP inputs must share one Pool and template identity');
        const locks = inputs.map((i) => i.tape.lockTime);
        const requiredLock = tbc20_lp_1.TBC20LP.getRequiredLockTime(locks);
        const lockTime = options.lockTime ?? requiredLock;
        const outputLockTime = this.lp.kind === 'timelocked' ? (options.outputLockTime ?? requiredLock) : undefined;
        if (this.lp.kind === 'plain' && options.outputLockTime !== undefined)
            (0, transaction_1.tbcAmmFail)('plain LP has no lockTime field');
        let remaining = options.amountRaw;
        const receiverSlots = [...exports.ZERO_SLOTS];
        const changeSlots = [...exports.ZERO_SLOTS];
        inputs.forEach((input, i) => {
            const used = input.tape.balance < remaining ? input.tape.balance : remaining;
            receiverSlots[i] = used;
            changeSlots[i] = input.tape.balance - used;
            remaining -= used;
        });
        if (remaining > 0n)
            (0, transaction_1.tbcAmmFail)('insufficient LP balance');
        const outputs = [];
        const assets = [];
        this.addAsset(outputs, assets, 'lp-transfer', 'tbc20-lp', tbc20_lp_1.TBC20LP.replaceController(inputs[0].codeScript, (0, exports.ownerController)(options.receiverAddress)), this.makeLPTape(receiverSlots, outputLockTime), receiverSlots);
        if (changeSlots.some((a) => a > 0n)) {
            const ownerHashes = inputs
                .filter((_, i) => changeSlots[i] > 0n)
                .map((i) => i.code.controller.toString('hex'));
            if (!options.lpChangeAddress && new Set(ownerHashes).size > 1)
                (0, transaction_1.tbcAmmFail)('multiple LP change owners require an explicit lpChangeAddress');
            const changeController = options.lpChangeAddress
                ? (0, exports.ownerController)(options.lpChangeAddress)
                : inputs[changeSlots.findIndex((a) => a > 0n)].code.controller;
            this.addAsset(outputs, assets, 'lp-change', 'tbc20-lp', tbc20_lp_1.TBC20LP.replaceController(inputs[0].codeScript, changeController), this.makeLPTape(changeSlots, this.lp.kind === 'timelocked' ? requiredLock : undefined), changeSlots);
        }
        const plans = options.inputs.map((input, i) => this.tokenPlan(input, i, 'tbc20-lp', assets, undefined, false, this.lp.kind === 'timelocked' ? 0xfffffffe : undefined));
        plans.push((0, transaction_1.p2pkhInputPlan)(options.funding));
        const prepared = new transaction_1.PreparedTBCAMMTransaction({
            inputs: plans,
            outputs,
            changeAddress: options.changeAddress ?? (0, exports.signerAddress)(options.funding),
            lockTime,
            feePolicy: options.feePolicy,
        });
        return new PreparedTBCAMMOperation(prepared, {
            operation,
            inputRoles: [...options.inputs.map(() => 'lp-owner'), 'funding'],
            assetOutputs: assets,
        }, undefined);
    }
    async transferLP(options) {
        return this.prepareTransferLP(options).sign();
    }
    prepareUnlockLP(options) {
        if (this.lp.kind !== 'timelocked')
            (0, transaction_1.tbcAmmFail)('unlockLP requires the timelocked LP template');
        const controller = (0, exports.ownerController)(options.receiverAddress);
        const inputs = options.inputs.map((input) => this.validateLP(input));
        if (inputs.some((i) => !i.code.controller.equals(controller)))
            (0, transaction_1.tbcAmmFail)('unlockLP preserves ownership; use transferLP for another recipient');
        const amountRaw = inputs.reduce((sum, i) => sum + i.tape.balance, 0n);
        return this.prepareLPTransfer({ ...options, amountRaw, outputLockTime: 0 }, 'unlockLP');
    }
    async unlockLP(options) {
        return this.prepareUnlockLP(options).sign();
    }
}
exports.AMMAssets = AMMAssets;
