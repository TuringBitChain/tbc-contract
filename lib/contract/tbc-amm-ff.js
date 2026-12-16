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
exports.TBCAMMFF = void 0;
const tbc = __importStar(require("tbc-lib-js"));
const tbc20_standard_1 = require("./tbc20-standard");
const tbc20_lp_1 = require("./tbc20-lp");
const assets_1 = require("../util/tbc-amm/assets");
const math_1 = require("../util/tbc-amm/math");
const fees_1 = require("../util/tbc-amm/fees");
const tape_1 = require("../util/tbc-amm/tape");
const transaction_1 = require("../util/tbc-amm/transaction");
const tbc20_standard_unlock_1 = require("../util/tbc20-standard/tbc20-standard-unlock");
const codec_1 = require("../util/tbc-amm-ff/codec");
const math_2 = require("../util/tbc-amm-ff/math");
const witness_1 = require("../util/tbc-amm-ff/witness");
const sha = (bytes) => tbc.crypto.Hash.sha256(bytes);
const snapshot = ({ outpoint, snapshotHash }) => ({ outpoint, snapshotHash });
function limit(value, bound, label, minimum = true) {
    if (bound === undefined)
        return;
    (0, tape_1.assertPoolAmount)(bound, label);
    if (minimum ? value < bound : value > bound)
        (0, transaction_1.tbcAmmFail)('quote violates ' + label);
}
function matchesLP(tape, code) {
    return (tape.ftLpCodeSize === code.toBuffer().length &&
        tbc20_lp_1.TBC20LP.getCodeIdentity(code).subarray(0, 32).equals(tape.ftLpPartialHash));
}
/** A and B keep their original order throughout the lifetime of the FT/FT pool. */
class TBCAMMFF extends assets_1.AMMAssets {
    ftB;
    policy;
    feeController;
    constructor(options) {
        super({
            ftGenesisTx: options?.ftAGenesisTx,
            authorization: options?.authorization,
            lp: options?.lp,
            serviceProviderTag: options?.serviceProviderTag,
        });
        this.ftB = new assets_1.AMMToken(options.ftBGenesisTx);
        if (this.ftB.tapeSize !== this.tapeSize)
            (0, transaction_1.tbcAmmFail)('FT A and B must have the same Tape size');
        if (this.ftB.identity.equals(this.ftA.identity))
            (0, transaction_1.tbcAmmFail)('FT A and B must be distinct');
        this.policy = (0, fees_1.resolveSwapFeePolicy)(options, options.feeAddress);
        this.feeController = (0, fees_1.deriveFeeRecipient)(options.feeAddress).feePubKeyHash20;
    }
    static fromPool(poolTx, ftAGenesisTx, ftBGenesisTx, feeAddress) {
        const code = (0, codec_1.parseFFCode)((0, transaction_1.referenceOutput)({ parentTx: poolTx, outputIndex: 0 }).script);
        const tape = (0, codec_1.decodePoolFFTape)((0, transaction_1.referenceOutput)({ parentTx: poolTx, outputIndex: 1 }).script);
        const pool = new TBCAMMFF({
            ftAGenesisTx,
            ftBGenesisTx,
            authorization: code.authorization,
            feeAddress: feeAddress ?? tbc.Address.fromPublicKeyHash(tape.feeAddress).toString(),
            lp: { kind: tape.withLpLocktime ? 'timelocked' : 'plain' },
            serviceProviderTag: code.serviceProviderTag,
            lpFeeRate: tape.lpFeeRate,
            taxFeeRate: tape.taxFeeRate,
            serviceProviderFeeRate: tape.serviceProviderFeeRate,
            protocolFeeRate: tape.protocolFeeRate,
        });
        pool.readPoolState(poolTx);
        return pool;
    }
    readPoolState(poolTx) {
        const code = (0, transaction_1.referenceOutput)({ parentTx: poolTx, outputIndex: 0 });
        const tapeOutput = (0, transaction_1.referenceOutput)({ parentTx: poolTx, outputIndex: 1 });
        if (code.satoshis !== Number(math_1.TBC_AMM_CODE_DUST) || tapeOutput.satoshis !== 0)
            (0, transaction_1.tbcAmmFail)('FT/FT Pool Code/Tape must be 1500/0 sat');
        const parsed = (0, codec_1.parseFFCode)(code.script);
        const { poolCodeHash, serviceProviderTag } = parsed;
        const tape = (0, codec_1.decodePoolFFTape)(tapeOutput.script);
        if (parsed.ftTapeSize !== this.tapeSize ||
            !parsed.feeController.equals(this.feeController) ||
            !tape.feeAddress.equals(this.feeController) ||
            !serviceProviderTag.equals(this.serviceProviderTag) ||
            tape.lpFeeRate !== this.policy.lpFeeRate ||
            tape.taxFeeRate !== this.policy.taxFeeRate ||
            tape.serviceProviderFeeRate !== this.policy.serviceProviderFeeRate ||
            tape.protocolFeeRate !== this.policy.protocolFeeRate)
            (0, transaction_1.tbcAmmFail)('FT/FT Pool fee configuration, tag or Tape size mismatch');
        if (tape.ftAContractId !== this.ftA.genesis.id ||
            tape.ftBContractId !== this.ftB.genesis.id ||
            !this.ftA.identity.subarray(0, 32).equals(tape.ftAPartialHash) ||
            !this.ftB.identity.subarray(0, 32).equals(tape.ftBPartialHash) ||
            this.ftA.code.toBuffer().length !== tape.ftACodeSize ||
            this.ftB.code.toBuffer().length !== tape.ftBCodeSize)
            (0, transaction_1.tbcAmmFail)('FT A/B identity or order mismatch');
        const controllerPubKeyHashes = this.validatePoolAuthorization(parsed.authorization, tape);
        if (!matchesLP(tape, this.makeLPCode(poolCodeHash, Buffer.alloc(21))))
            (0, transaction_1.tbcAmmFail)('LP identity does not bind the FT/FT Pool Code');
        const a = this.ftA.readReserve({ parentTx: poolTx, outputIndex: 2 }, poolCodeHash);
        const b = this.ftB.readReserve({ parentTx: poolTx, outputIndex: 4 }, poolCodeHash);
        const balances = (0, math_2.checkFFState)({ ...tape, actualFtAAmount: a.balance, actualFtBAmount: b.balance });
        const txId = poolTx.id;
        const snapshotHash = sha(Buffer.concat([Buffer.from(txId, 'hex'), poolCodeHash])).toString('hex');
        return {
            ...balances,
            tape,
            poolValue: math_1.TBC_AMM_CODE_DUST,
            feeAddress: this.policy.serviceFeeAddress,
            serviceProviderTag,
            poolCodeHash,
            controllerPubKeyHashes,
            codeScript: tbc.Script.fromBuffer(Buffer.from(code.script.toBuffer())),
            withLpLocktime: tape.withLpLocktime,
            outpoint: { txId, outputIndex: 0 },
            snapshotHash,
        };
    }
    quoteAddLP(poolTx, amount, incrementFtBRaw) {
        if (typeof amount !== 'bigint' && incrementFtBRaw !== undefined)
            (0, transaction_1.tbcAmmFail)('specify both AddLP budgets in the same object');
        const budgets = typeof amount === 'bigint' ? { incrementFtARaw: amount, incrementFtBRaw } : amount;
        const state = this.readPoolState(poolTx);
        return { ...(0, math_2.quoteFFAddLP)(state, budgets), ...snapshot(state) };
    }
    quoteRemoveLP(poolTx, burnRaw) {
        const state = this.readPoolState(poolTx);
        return { ...(0, math_2.quoteFFRemoveLP)(state, burnRaw), ...snapshot(state) };
    }
    quoteSwapFTA(poolTx, inputFtBRaw, minFtAOutRaw = 0n) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_2.quoteFFSwap)(state, 'B_TO_A', inputFtBRaw, this.policy, minFtAOutRaw),
            ...snapshot(state),
        };
    }
    quoteSwapFTB(poolTx, inputFtARaw, minFtBOutRaw = 0n) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_2.quoteFFSwap)(state, 'A_TO_B', inputFtARaw, this.policy, minFtBOutRaw),
            ...snapshot(state),
        };
    }
    addFT(draft, role, token, controller, amounts) {
        this.addAsset(draft.outputs, draft.assets, role, 'tbc20-standard', tbc20_standard_1.TBC20Standard.replaceController(token.code, controller), (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(token.tape, amounts), amounts);
    }
    poolOutputs(code, tape, a, b) {
        const draft = {
            outputs: [
                (0, transaction_1.addTbcAmmOutput)(code, math_1.TBC_AMM_CODE_DUST),
                (0, transaction_1.addTbcAmmOutput)(tbc.Script.fromBuffer((0, codec_1.encodePoolFFTape)(tape)), 0n),
            ],
            assets: [],
        };
        const controller = tbc20_standard_1.TBC20Standard.contractController(code);
        this.addFT(draft, 'pool-ft-a', this.ftA, controller, a);
        this.addFT(draft, 'pool-ft-b', this.ftB, controller, b);
        return draft;
    }
    ftChange(draft, side, input, vin, used) {
        const token = side === 'A' ? this.ftA : this.ftB;
        const { balance, controller } = token.validate(input);
        if (balance < used)
            (0, transaction_1.tbcAmmFail)('insufficient user FT ' + side);
        if (balance > used)
            this.addFT(draft, side === 'A' ? 'ft-a-change' : 'ft-b-change', token, controller, (0, assets_1.slots)([[vin, balance - used]]));
    }
    prepare(options, plans, draft, operation, quote, lockTime) {
        const inputRoles = plans.map((p, i) => {
            if (p.role === 'pool-ft')
                return p.reference.outputIndex === 2 ? 'pool-ft-a' : 'pool-ft-b';
            if (p.role === 'user-ft')
                return operation === 'swapFTA' || i === 2 ? 'user-ft-b' : 'user-ft-a';
            return p.role;
        });
        const layout = {
            operation,
            inputRoles,
            assetOutputs: draft.assets,
            poolCodeVout: 0,
        };
        if (operation === 'swapFTA' || operation === 'swapFTB')
            layout.serviceFeeVout = 8;
        const prepared = new transaction_1.PreparedTBCAMMTransaction({
            inputs: plans,
            outputs: draft.outputs,
            feePolicy: options.feePolicy,
            lockTime,
            changeAddress: options.changeAddress ?? (0, assets_1.signerAddress)(options.funding),
        });
        return new assets_1.PreparedTBCAMMOperation(prepared, layout, quote, (tx) => this.readPoolState(tx));
    }
    prepareMintTbcAmmFF(options) {
        const { parentTx, outputIndex } = options.funding;
        const hashLocked = this.authorization.kind === 'controller';
        const code = (0, codec_1.instantiateFFCode)({
            originalUTXO: tbc20_standard_1.TBC20Standard.encodeOriginalUtxo({ txId: parentTx.id, outputIndex }),
            authorization: this.authorization,
            ftTapeSize: this.tapeSize,
            feeController: this.feeController,
            serviceProviderTag: this.serviceProviderTag,
        });
        const lp = this.makeLPCode(sha(code.toBuffer()), Buffer.alloc(21));
        const tape = {
            ftLpPartialHash: tbc20_lp_1.TBC20LP.getCodeIdentity(lp).subarray(0, 32),
            ftLpCodeSize: lp.toBuffer().length,
            ftAPartialHash: this.ftA.identity.subarray(0, 32),
            ftACodeSize: this.ftA.code.toBuffer().length,
            ftBPartialHash: this.ftB.identity.subarray(0, 32),
            ftBCodeSize: this.ftB.code.toBuffer().length,
            ftLpAmount: 0n,
            ftAAmount: 0n,
            ftBAmount: 0n,
            ftAContractId: this.ftA.genesis.id,
            ftBContractId: this.ftB.genesis.id,
            lpFeeRate: this.policy.lpFeeRate,
            taxFeeRate: this.policy.taxFeeRate,
            serviceProviderFeeRate: this.policy.serviceProviderFeeRate,
            protocolFeeRate: this.policy.protocolFeeRate,
            feeAddress: this.feeController,
            withSwapHashLock: hashLocked,
            withLpLocktime: this.lp.kind === 'timelocked',
            withLpHashLock: hashLocked,
        };
        return this.prepare(options, [(0, transaction_1.p2pkhInputPlan)(options.funding)], this.poolOutputs(code, tape, assets_1.ZERO_SLOTS, assets_1.ZERO_SLOTS), 'mint');
    }
    async mintTbcAmmFF(options) {
        const preparation = new transaction_1.PreparedTBCAMMTransaction({
            inputs: [(0, transaction_1.p2pkhInputPlan)(options.funding)],
            outputs: [],
            changeAddress: (0, assets_1.signerAddress)(options.funding),
            feePolicy: options.feePolicy,
        });
        if (preparation.changeVout !== 0)
            (0, transaction_1.tbcAmmFail)('insufficient funding for mint Source');
        const source = await preparation.sign();
        const mint = await this.prepareMintTbcAmmFF({
            ...options,
            funding: { parentTx: source.transaction, outputIndex: 0, signer: options.funding.signer },
        }).sign();
        return { ...mint, source, transactions: [source.transaction, mint.transaction] };
    }
    operation(options, state, option, quote, draft, users, lockTime) {
        this.validateControllerSigner(options.controllerSigner);
        if (options.expectedSnapshotHash !== undefined &&
            options.expectedSnapshotHash !== state.snapshotHash)
            (0, transaction_1.tbcAmmFail)('STALE_POOL_STATE: quote snapshot differs from consumed Pool');
        const { parentTx, ancestorTx } = options.pool;
        const reserve = (ref, outputIndex) => {
            if ((ref.outputIndex !== undefined && ref.outputIndex !== outputIndex) ||
                (ref.parentTx && !ref.parentTx.toBuffer().equals(parentTx.toBuffer())))
                (0, transaction_1.tbcAmmFail)('reserve must spend the current Pool parent at vout ' + outputIndex);
            return { parentTx, outputIndex, signer: ref.signer, ancestors: ref.ancestors };
        };
        const reserves = [reserve(options.poolFTA, 2), reserve(options.poolFTB, 4)];
        const inputs = [...users, ...reserves, options.funding];
        const plans = [
            {
                reference: { parentTx, outputIndex: 0 },
                role: 'pool-controller',
                signer: options.controllerSigner,
                unlock: (tx, signature, publicKey) => (0, witness_1.buildFFUnlockScript)({
                    tx,
                    preTx: parentTx,
                    prePreTx: ancestorTx,
                    inputTxs: inputs.map((i) => i.parentTx),
                    option,
                    signature,
                    publicKey,
                }, draft.assets),
            },
        ];
        for (const input of users) {
            plans.push(this.tokenPlan(input, plans.length, option === 2 ? 'tbc20-lp' : 'tbc20-standard', draft.assets, options.pool, false, option === 2 && state.withLpLocktime ? 0xfffffffe : undefined));
        }
        for (const input of reserves)
            plans.push(this.tokenPlan(input, plans.length, 'tbc20-standard', draft.assets, options.pool, true));
        plans.push((0, transaction_1.p2pkhInputPlan)(options.funding));
        const name = { 1: 'addLP', 2: 'removeLP', 3: 'swapFTA', 4: 'swapFTB' }[option];
        return this.prepare(options, plans, draft, name, quote, lockTime);
    }
    prepareAddLP(options) {
        const state = this.readPoolState(options.pool.parentTx);
        const quote = { ...(0, math_2.quoteFFAddLP)(state, options), ...snapshot(state) };
        limit(quote.ftLpIncrementRaw, options.minLpOutRaw, 'minLpOutRaw');
        limit(quote.ftAIncrementRaw, options.maxFtAInRaw, 'maxFtAInRaw', false);
        limit(quote.ftBIncrementRaw, options.maxFtBInRaw, 'maxFtBInRaw', false);
        const draft = this.poolOutputs(state.codeScript, { ...state.tape, ...quote.nextState }, (0, assets_1.slots)([
            [1, quote.ftAIncrementRaw],
            [3, state.actualFtAAmount],
        ]), (0, assets_1.slots)([
            [2, quote.ftBIncrementRaw],
            [4, state.actualFtBAmount],
        ]));
        const issued = (0, assets_1.slots)([[0, quote.ftLpIncrementRaw]]);
        this.addAsset(draft.outputs, draft.assets, 'new-lp', 'tbc20-lp', this.makeLPCode(state.poolCodeHash, (0, assets_1.ownerController)(options.lpReceiverAddress)), this.makeLPTape(issued, options.lpLockTime), issued);
        this.ftChange(draft, 'A', options.userFTA, 1, quote.ftAIncrementRaw);
        this.ftChange(draft, 'B', options.userFTB, 2, quote.ftBIncrementRaw);
        return this.operation(options, state, 1, quote, draft, [options.userFTA, options.userFTB]);
    }
    async addLP(options) {
        return this.prepareAddLP(options).sign();
    }
    prepareRemoveLP(options) {
        const state = this.readPoolState(options.pool.parentTx);
        const quote = { ...(0, math_2.quoteFFRemoveLP)(state, options.burnAmountRaw), ...snapshot(state) };
        limit(quote.ftADecrementRaw, options.minFtAOutRaw, 'minFtAOutRaw');
        limit(quote.ftBDecrementRaw, options.minFtBOutRaw, 'minFtBOutRaw');
        const lp = this.validateLP(options.userLP, state);
        const changeRaw = lp.tape.balance - options.burnAmountRaw;
        if (changeRaw < 0n)
            (0, transaction_1.tbcAmmFail)('insufficient LP balance');
        const draft = this.poolOutputs(state.codeScript, { ...state.tape, ...quote.nextState }, (0, assets_1.slots)([[2, quote.nextState.actualFtAAmount]]), (0, assets_1.slots)([[3, quote.nextState.actualFtBAmount]]));
        const receiver = (0, assets_1.ownerController)(options.receiverAddress);
        this.addFT(draft, 'user-ft-a', this.ftA, receiver, (0, assets_1.slots)([[2, quote.ftADecrementRaw]]));
        this.addFT(draft, 'user-ft-b', this.ftB, receiver, (0, assets_1.slots)([[3, quote.ftBDecrementRaw]]));
        const burned = (0, assets_1.slots)([[1, options.burnAmountRaw]]);
        this.addAsset(draft.outputs, draft.assets, 'lp-burn', 'tbc20-lp', tbc20_lp_1.TBC20LP.replaceController(lp.codeScript, assets_1.BURN_CONTROLLER), this.makeLPTape(burned, state.withLpLocktime ? 0 : undefined), burned);
        if (changeRaw > 0n) {
            const change = (0, assets_1.slots)([[1, changeRaw]]);
            this.addAsset(draft.outputs, draft.assets, 'lp-change', 'tbc20-lp', lp.codeScript, this.makeLPTape(change, state.withLpLocktime ? lp.tape.lockTime : undefined), change);
        }
        return this.operation(options, state, 2, quote, draft, [options.userLP], options.lockTime ?? lp.tape.lockTime);
    }
    async removeLP(options) {
        return this.prepareRemoveLP(options).sign();
    }
    prepareSwap(options, direction, user, amount, minimum) {
        const state = this.readPoolState(options.pool.parentTx);
        const quote = { ...(0, math_2.quoteFFSwap)(state, direction, amount, this.policy, minimum), ...snapshot(state) };
        const bForA = direction === 'B_TO_A';
        const draft = this.poolOutputs(state.codeScript, { ...state.tape, ...quote.nextState }, bForA
            ? (0, assets_1.slots)([[2, quote.nextState.actualFtAAmount]])
            : (0, assets_1.slots)([
                [1, amount],
                [2, state.actualFtAAmount],
            ]), bForA
            ? (0, assets_1.slots)([
                [1, amount],
                [3, state.actualFtBAmount],
            ])
            : (0, assets_1.slots)([[3, quote.nextState.actualFtBAmount]]));
        const token = bForA ? this.ftA : this.ftB;
        const vin = bForA ? 2 : 3;
        this.addFT(draft, bForA ? 'user-ft-a' : 'user-ft-b', token, (0, assets_1.ownerController)(options.receiverAddress), (0, assets_1.slots)([[vin, quote.outputRaw]]));
        // The fee Code/Tape pair is mandatory even when its FT amount rounds to zero.
        this.addFT(draft, 'ft-fee', token, Buffer.concat([this.feeController, Buffer.from([0])]), (0, assets_1.slots)([[vin, quote.fees.serviceFeeRaw]]));
        this.ftChange(draft, bForA ? 'B' : 'A', user, 1, amount);
        return this.operation(options, state, bForA ? 3 : 4, quote, draft, [user]);
    }
    prepareSwapFTA(options) {
        return this.prepareSwap(options, 'B_TO_A', options.userFTB, options.inputFtBRaw, options.minFtAOutRaw);
    }
    async swapFTA(options) {
        return this.prepareSwapFTA(options).sign();
    }
    prepareSwapFTB(options) {
        return this.prepareSwap(options, 'A_TO_B', options.userFTA, options.inputFtARaw, options.minFtBOutRaw);
    }
    async swapFTB(options) {
        return this.prepareSwapFTB(options).sign();
    }
}
exports.TBCAMMFF = TBCAMMFF;
exports.default = TBCAMMFF;
