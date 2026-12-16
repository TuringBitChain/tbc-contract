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
exports.TBCAMM = exports.PreparedTBCAMMOperation = void 0;
const tbc = __importStar(require("tbc-lib-js"));
const tbc20_standard_1 = require("./tbc20-standard");
const tbc20_lp_1 = require("./tbc20-lp");
const tbc20_standard_unlock_1 = require("../util/tbc20-standard/tbc20-standard-unlock");
const assets_1 = require("../util/tbc-amm/assets");
const artifacts_1 = require("../util/tbc-amm/artifacts");
const tape_1 = require("../util/tbc-amm/tape");
const fees_1 = require("../util/tbc-amm/fees");
const math_1 = require("../util/tbc-amm/math");
const witness_1 = require("../util/tbc-amm/witness");
const transaction_1 = require("../util/tbc-amm/transaction");
var assets_2 = require("../util/tbc-amm/assets");
Object.defineProperty(exports, "PreparedTBCAMMOperation", { enumerable: true, get: function () { return assets_2.PreparedTBCAMMOperation; } });
const sha = (data) => tbc.crypto.Hash.sha256(data);
const h160 = (data) => tbc.crypto.Hash.sha256ripemd160(data);
/** Immutable pool configuration; each operation explicitly consumes a fresh Pool snapshot. */
class TBCAMM extends assets_1.AMMAssets {
    feePolicy;
    feeRecipient;
    constructor(options) {
        super(options);
        this.feePolicy = (0, fees_1.resolveSwapFeePolicy)(options, options.feeAddress);
        this.feeRecipient = (0, fees_1.deriveFeeRecipient)(this.feePolicy.serviceFeeAddress);
    }
    static fromPool(poolTx, ftGenesisTx, feeAddress) {
        if (poolTx.outputs.length < 2)
            (0, transaction_1.tbcAmmFail)('Pool Code/Tape outputs are required');
        const code = (0, artifacts_1.parsePoolCode)(poolTx.outputs[0].script);
        const tape = (0, tape_1.decodePoolTape)(poolTx.outputs[1].script.toBuffer());
        const instance = new TBCAMM({
            ftGenesisTx,
            authorization: code.authorization,
            lp: { kind: tape.withLpLocktime ? 'timelocked' : 'plain' },
            serviceProviderTag: code.serviceProviderTag,
            lpFeeRate: tape.lpFeeRate,
            taxFeeRate: tape.taxFeeRate,
            serviceProviderFeeRate: tape.serviceProviderFeeRate,
            protocolFeeRate: tape.protocolFeeRate,
            feeAddress: feeAddress === undefined
                ? tbc.Address.fromPublicKeyHash(tape.feeAddress).toString()
                : feeAddress,
        });
        instance.readPoolState(poolTx);
        return instance;
    }
    readPoolState(poolTx) {
        const code = (0, transaction_1.referenceOutput)({ parentTx: poolTx, outputIndex: 0 });
        if (poolTx.outputs.length < 2 || poolTx.outputs[1].satoshis !== 0)
            (0, transaction_1.tbcAmmFail)('Pool Tape must follow Code with zero satoshis');
        const parsed = (0, artifacts_1.parsePoolCode)(code.script);
        const tape = (0, tape_1.decodePoolTape)(poolTx.outputs[1].script.toBuffer());
        if (parsed.ftTapeSize !== this.tapeSize ||
            tape.ftAContractId !== this.ftA.genesis.id ||
            tape.lpFeeRate !== this.feePolicy.lpFeeRate ||
            tape.taxFeeRate !== this.feePolicy.taxFeeRate ||
            tape.serviceProviderFeeRate !== this.feePolicy.serviceProviderFeeRate ||
            tape.protocolFeeRate !== this.feePolicy.protocolFeeRate ||
            !tape.feeAddress.equals(this.feeRecipient.feePubKeyHash20) ||
            !parsed.tbcFeeScriptHash.equals(this.feeRecipient.feeScriptHash32))
            (0, transaction_1.tbcAmmFail)('Pool FT identity, Tape size or fee configuration mismatch');
        if (!parsed.serviceProviderTag.equals(this.serviceProviderTag))
            (0, transaction_1.tbcAmmFail)('Pool service provider tag does not match the configured Code');
        const controllerPubKeyHashes = this.validatePoolAuthorization(parsed.authorization, tape);
        if (!tape.ftAPartialHash.equals(this.ftA.identity.subarray(0, 32)) ||
            tape.ftACodeSize !== this.ftA.code.toBuffer().length)
            (0, transaction_1.tbcAmmFail)('Pool underlying FT partial identity mismatch');
        const lp = this.makeLPCode(parsed.poolCodeHash, Buffer.alloc(21));
        const lpIdentity = tbc20_lp_1.TBC20LP.getCodeIdentity(lp);
        if (!tape.ftLpPartialHash.equals(lpIdentity.subarray(0, 32)) ||
            tape.ftLpCodeSize !== lp.toBuffer().length)
            (0, transaction_1.tbcAmmFail)('LP identity does not bind the final Pool Code');
        const poolValue = BigInt(code.satoshis);
        if (poolValue < math_1.TBC_AMM_CODE_DUST)
            (0, transaction_1.tbcAmmFail)('Pool Code is below its reserve dust');
        const encodedValue = Buffer.alloc(8);
        encodedValue.writeBigUInt64LE(poolValue);
        const snapshotHash = sha(Buffer.concat([
            Buffer.from(poolTx.id, 'hex'),
            parsed.poolCodeHash,
            encodedValue,
            poolTx.outputs[1].script.toBuffer(),
        ])).toString('hex');
        return {
            ftLpAmount: tape.ftLpAmount,
            ftAAmount: tape.ftAAmount,
            tbcAmount: tape.tbcAmount,
            poolValue,
            tape,
            serviceProviderTag: Buffer.from(parsed.serviceProviderTag),
            poolCodeHash: parsed.poolCodeHash,
            codeScript: tbc.Script.fromBuffer(Buffer.from(code.script.toBuffer())),
            outpoint: { txId: poolTx.id, outputIndex: 0 },
            snapshotHash,
            controllerPubKeyHashes,
        };
    }
    quoteAddLP(poolTx, amount, firstFtAmountRaw) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_1.quoteAddLP)(state, amount, firstFtAmountRaw),
            outpoint: state.outpoint,
            snapshotHash: state.snapshotHash,
        };
    }
    quoteRemoveLP(poolTx, burnRaw) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_1.quoteRemoveLP)(state, burnRaw),
            outpoint: state.outpoint,
            snapshotHash: state.snapshotHash,
        };
    }
    quoteSwapFT(poolTx, inputTbcSat, minFtOutRaw = 0n) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_1.quoteSwapFT)(state, inputTbcSat, this.swapFeePolicy(state), minFtOutRaw),
            outpoint: state.outpoint,
            snapshotHash: state.snapshotHash,
        };
    }
    quoteSwapTBC(poolTx, inputFtRaw, minTbcOutSat = 0n) {
        const state = this.readPoolState(poolTx);
        return {
            ...(0, math_1.quoteSwapTBC)(state, inputFtRaw, this.swapFeePolicy(state), minTbcOutSat),
            outpoint: state.outpoint,
            snapshotHash: state.snapshotHash,
        };
    }
    swapFeePolicy(state) {
        // Reuse the current Pool transaction's decoded Tape; fee lookup needs no network request.
        return (0, fees_1.resolveSwapFeePolicy)(state.tape, this.feeRecipient.address);
    }
    operation(options, option, quote, outputs, layout, userInput, lockTime) {
        const state = this.readPoolState(options.pool.parentTx);
        if (options.expectedSnapshotHash !== undefined &&
            options.expectedSnapshotHash !== state.snapshotHash)
            (0, transaction_1.tbcAmmFail)('STALE_POOL_STATE: quote snapshot differs from consumed Pool');
        this.ftA.validate(options.poolFT, state);
        this.validateControllerSigner(options.controllerSigner);
        const auxiliary = option === 3
            ? [options.funding, options.poolFT]
            : [userInput, options.poolFT, options.funding];
        const plans = [
            {
                reference: { parentTx: options.pool.parentTx, outputIndex: 0 },
                role: 'pool-controller',
                signer: options.controllerSigner,
                unlock: (tx, signature, publicKey) => (0, witness_1.buildPoolUnlockScript)({
                    tx,
                    preTx: options.pool.parentTx,
                    prePreTx: options.pool.ancestorTx,
                    inputTxs: auxiliary.map((i) => i.parentTx),
                    option,
                    signature,
                    publicKey,
                }),
            },
        ];
        if (option === 3)
            plans.push((0, transaction_1.p2pkhInputPlan)(options.funding));
        else
            plans.push(this.tokenPlan(userInput, 1, option === 2 ? 'tbc20-lp' : 'tbc20-standard', layout.assetOutputs, options.pool, false, option === 2 && this.lp.kind === 'timelocked' ? 0xfffffffe : undefined));
        plans.push(this.tokenPlan(options.poolFT, 2, 'tbc20-standard', layout.assetOutputs, options.pool, true));
        if (option !== 3)
            plans.push((0, transaction_1.p2pkhInputPlan)(options.funding));
        const prepared = new transaction_1.PreparedTBCAMMTransaction({
            inputs: plans,
            outputs,
            changeAddress: options.changeAddress ?? (0, assets_1.signerAddress)(options.funding),
            lockTime,
            feePolicy: options.feePolicy,
        });
        return new assets_1.PreparedTBCAMMOperation(prepared, layout, quote, (tx) => this.readPoolState(tx));
    }
    poolOutputs(state, quote) {
        return [
            (0, transaction_1.addTbcAmmOutput)(state.codeScript, quote.nextState.poolValue),
            (0, transaction_1.addTbcAmmOutput)(tbc.Script.fromBuffer((0, tape_1.replacePoolTapeAmounts)((0, tape_1.encodePoolTape)(state.tape), quote.nextState)), 0n),
        ];
    }
    payment(address, value) {
        (0, assets_1.ownerController)(address);
        return (0, transaction_1.addTbcAmmOutput)(tbc.Script.buildPublicKeyHashOut(address), value);
    }
    serviceFeeOutput(amountSat) {
        // The contract reserves this vout even when the service fee rounds to zero.
        const script = amountSat > 0n ? this.feeRecipient.feeP2pkhScript25 : tbc.Script.fromHex('006a');
        return (0, transaction_1.addTbcAmmOutput)(script, amountSat);
    }
    /** Low-level genesis preparation: funding is the already selected mint root. */
    prepareMintTbcAmm(options) {
        const hashLocked = this.authorization.kind === 'controller';
        const code = (0, artifacts_1.instantiatePoolCode)({
            originalUTXO: tbc20_standard_1.TBC20Standard.encodeOriginalUtxo({
                txId: options.funding.parentTx.id,
                outputIndex: options.funding.outputIndex,
            }),
            tbcFeeScriptHash: this.feeRecipient.feeScriptHash32,
            ftTapeSize: this.tapeSize,
            authorization: this.authorization,
            serviceProviderTag: this.serviceProviderTag,
        });
        const poolHash = sha(code.toBuffer());
        const lp = this.makeLPCode(poolHash, Buffer.alloc(21));
        const lpIdentity = tbc20_lp_1.TBC20LP.getCodeIdentity(lp);
        const tape = (0, tape_1.encodePoolTape)({
            ftLpPartialHash: lpIdentity.subarray(0, 32),
            ftLpCodeSize: lp.toBuffer().length,
            ftAPartialHash: this.ftA.identity.subarray(0, 32),
            ftACodeSize: this.ftA.code.toBuffer().length,
            ftLpAmount: 0n,
            ftAAmount: 0n,
            tbcAmount: 0n,
            ftAContractId: this.ftA.genesis.id,
            lpFeeRate: this.feePolicy.lpFeeRate,
            taxFeeRate: this.feePolicy.taxFeeRate,
            serviceProviderFeeRate: this.feePolicy.serviceProviderFeeRate,
            protocolFeeRate: this.feePolicy.protocolFeeRate,
            feeAddress: Buffer.from(this.feeRecipient.feePubKeyHash20),
            withSwapHashLock: hashLocked,
            withLpLocktime: this.lp.kind === 'timelocked',
            withLpHashLock: hashLocked,
        });
        const outputs = [
            (0, transaction_1.addTbcAmmOutput)(code, math_1.TBC_AMM_CODE_DUST),
            (0, transaction_1.addTbcAmmOutput)(tbc.Script.fromBuffer(tape), 0n),
        ];
        const assets = [];
        this.addAsset(outputs, assets, 'pool-ft', 'tbc20-standard', tbc20_standard_1.TBC20Standard.replaceController(this.ftA.code, Buffer.concat([h160(poolHash), Buffer.from([1])])), (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(this.ftA.tape, assets_1.ZERO_SLOTS), assets_1.ZERO_SLOTS);
        const prepared = new transaction_1.PreparedTBCAMMTransaction({
            inputs: [(0, transaction_1.p2pkhInputPlan)(options.funding)],
            outputs,
            changeAddress: options.changeAddress ?? (0, assets_1.signerAddress)(options.funding),
            feePolicy: options.feePolicy,
        });
        return new assets_1.PreparedTBCAMMOperation(prepared, { operation: 'mint', inputRoles: ['funding'], assetOutputs: assets, poolCodeVout: 0 }, undefined, (tx) => this.readPoolState(tx));
    }
    async mintTbcAmm(options) {
        // Source's only output returns funding minus its miner fee to the same signer.
        const sourcePreparation = new transaction_1.PreparedTBCAMMTransaction({
            inputs: [(0, transaction_1.p2pkhInputPlan)(options.funding)],
            outputs: [],
            changeAddress: (0, assets_1.signerAddress)(options.funding),
            feePolicy: options.feePolicy,
        });
        if (sourcePreparation.changeVout !== 0)
            (0, transaction_1.tbcAmmFail)('insufficient funding for mint Source');
        const source = await sourcePreparation.sign();
        const genesis = await this.prepareMintTbcAmm({
            ...options,
            funding: { parentTx: source.transaction, outputIndex: 0, signer: options.funding.signer },
        }).sign();
        return { ...genesis, source, transactions: [source.transaction, genesis.transaction] };
    }
    prepareAddLP(options) {
        const state = this.readPoolState(options.pool.parentTx);
        const quote = (0, math_1.quoteAddLP)(state, options);
        if (options.minLpOutRaw !== undefined) {
            (0, tape_1.assertPoolAmount)(options.minLpOutRaw, 'minLpOutRaw');
            if (quote.ftLpIncrementRaw < options.minLpOutRaw)
                (0, transaction_1.tbcAmmFail)('LP output is below minLpOutRaw');
        }
        if (options.maxFtInRaw !== undefined) {
            (0, tape_1.assertPoolAmount)(options.maxFtInRaw, 'maxFtInRaw');
            if (quote.ftAIncrementRaw > options.maxFtInRaw)
                (0, transaction_1.tbcAmmFail)('FT input exceeds maxFtInRaw');
        }
        if (options.maxTbcInSat !== undefined) {
            (0, tape_1.assertPoolAmount)(options.maxTbcInSat, 'maxTbcInSat');
            if (quote.tbcIncrementSat > options.maxTbcInSat)
                (0, transaction_1.tbcAmmFail)('TBC input exceeds maxTbcInSat');
        }
        const user = this.ftA.validate(options.userFT);
        const pool = this.ftA.validate(options.poolFT, state);
        if (user.balance < quote.ftAIncrementRaw)
            (0, transaction_1.tbcAmmFail)('insufficient user FT; consolidate into one input explicitly');
        const outputs = this.poolOutputs(state, quote);
        const assets = [];
        const poolSlots = (0, assets_1.slots)([
            [1, quote.ftAIncrementRaw],
            [2, state.ftAAmount],
        ]);
        this.addAsset(outputs, assets, 'pool-ft', 'tbc20-standard', pool.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, poolSlots), poolSlots);
        const lpSlots = (0, assets_1.slots)([[0, quote.ftLpIncrementRaw]]);
        this.addAsset(outputs, assets, 'new-lp', 'tbc20-lp', this.makeLPCode(state.poolCodeHash, (0, assets_1.ownerController)(options.lpReceiverAddress)), this.makeLPTape(lpSlots, options.lpLockTime), lpSlots);
        if (user.balance > quote.ftAIncrementRaw) {
            const change = (0, assets_1.slots)([[1, user.balance - quote.ftAIncrementRaw]]);
            this.addAsset(outputs, assets, 'ft-change', 'tbc20-standard', user.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(user.tape, change), change);
        }
        return this.operation(options, 1, quote, outputs, {
            operation: 'addLP',
            inputRoles: ['pool-controller', 'user-ft', 'pool-ft', 'funding'],
            assetOutputs: assets,
            poolCodeVout: 0,
        }, options.userFT);
    }
    async addLP(options) {
        return this.prepareAddLP(options).sign();
    }
    prepareRemoveLP(options) {
        const state = this.readPoolState(options.pool.parentTx);
        const quote = (0, math_1.quoteRemoveLP)(state, options.burnAmountRaw);
        const lp = this.validateLP(options.userLP, state);
        const pool = this.ftA.validate(options.poolFT, state);
        if (lp.tape.balance < options.burnAmountRaw)
            (0, transaction_1.tbcAmmFail)('insufficient LP; consolidate into one input explicitly');
        if (options.minFtOutRaw !== undefined) {
            (0, tape_1.assertPoolAmount)(options.minFtOutRaw, 'minFtOutRaw');
            if (quote.ftADecrementRaw < options.minFtOutRaw)
                (0, transaction_1.tbcAmmFail)('FT payout is below minimum');
        }
        if (options.minTbcOutSat !== undefined) {
            (0, tape_1.assertPoolAmount)(options.minTbcOutSat, 'minTbcOutSat');
            if (quote.poolValueDecrementSat < options.minTbcOutSat)
                (0, transaction_1.tbcAmmFail)('TBC payout is below minimum');
        }
        const outputs = this.poolOutputs(state, quote);
        const assets = [];
        outputs.push(this.payment(options.receiverAddress, quote.poolValueDecrementSat));
        const ftOut = (0, assets_1.slots)([[2, quote.ftADecrementRaw]]);
        this.addAsset(outputs, assets, 'user-ft', 'tbc20-standard', tbc20_standard_1.TBC20Standard.replaceController(pool.code, (0, assets_1.ownerController)(options.receiverAddress)), (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, ftOut), ftOut);
        const burn = (0, assets_1.slots)([[1, options.burnAmountRaw]]);
        this.addAsset(outputs, assets, 'lp-burn', 'tbc20-lp', tbc20_lp_1.TBC20LP.replaceController(lp.codeScript, assets_1.BURN_CONTROLLER), this.makeLPTape(burn, this.lp.kind === 'timelocked' ? 0 : undefined), burn);
        const poolChange = (0, assets_1.slots)([[2, quote.nextState.ftAAmount]]);
        this.addAsset(outputs, assets, 'pool-ft', 'tbc20-standard', pool.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, poolChange), poolChange);
        if (lp.tape.balance > options.burnAmountRaw) {
            const change = (0, assets_1.slots)([[1, lp.tape.balance - options.burnAmountRaw]]);
            this.addAsset(outputs, assets, 'lp-change', 'tbc20-lp', lp.codeScript, this.makeLPTape(change, lp.code.timelocked ? lp.tape.lockTime : undefined), change);
        }
        return this.operation(options, 2, quote, outputs, {
            operation: 'removeLP',
            inputRoles: ['pool-controller', 'lp-owner', 'pool-ft', 'funding'],
            assetOutputs: assets,
            poolCodeVout: 0,
            userTbcVout: 2,
        }, options.userLP, options.lockTime ?? lp.tape.lockTime);
    }
    async removeLP(options) {
        return this.prepareRemoveLP(options).sign();
    }
    prepareSwapFT(options) {
        (0, tape_1.assertPoolAmount)(options.minFtOutRaw, 'minFtOutRaw');
        const state = this.readPoolState(options.pool.parentTx);
        const quote = (0, math_1.quoteSwapFT)(state, options.inputTbcSat, this.swapFeePolicy(state), options.minFtOutRaw);
        const pool = this.ftA.validate(options.poolFT, state);
        const outputs = this.poolOutputs(state, quote);
        const assets = [];
        const userSlots = (0, assets_1.slots)([[2, quote.ftOutRaw]]);
        this.addAsset(outputs, assets, 'user-ft', 'tbc20-standard', tbc20_standard_1.TBC20Standard.replaceController(pool.code, (0, assets_1.ownerController)(options.receiverAddress)), (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, userSlots), userSlots);
        outputs.push(this.serviceFeeOutput(quote.fees.serviceFeePaidSat));
        const poolSlots = (0, assets_1.slots)([[2, quote.nextState.ftAAmount]]);
        this.addAsset(outputs, assets, 'pool-ft', 'tbc20-standard', pool.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, poolSlots), poolSlots);
        return this.operation(options, 3, quote, outputs, {
            operation: 'swapFT',
            inputRoles: ['pool-controller', 'funding', 'pool-ft'],
            assetOutputs: assets,
            poolCodeVout: 0,
            serviceFeeVout: 4,
        });
    }
    async swapFT(options) {
        return this.prepareSwapFT(options).sign();
    }
    prepareSwapTBC(options) {
        (0, tape_1.assertPoolAmount)(options.minTbcOutSat, 'minTbcOutSat');
        const state = this.readPoolState(options.pool.parentTx);
        const quote = (0, math_1.quoteSwapTBC)(state, options.inputFtRaw, this.swapFeePolicy(state), options.minTbcOutSat);
        const user = this.ftA.validate(options.userFT);
        const pool = this.ftA.validate(options.poolFT, state);
        if (user.balance < options.inputFtRaw)
            (0, transaction_1.tbcAmmFail)('insufficient user FT');
        const outputs = this.poolOutputs(state, quote);
        const assets = [];
        outputs.push(this.payment(options.receiverAddress, quote.tbcOutSat));
        outputs.push(this.serviceFeeOutput(quote.fees.serviceFeePaidSat));
        const poolSlots = (0, assets_1.slots)([
            [1, options.inputFtRaw],
            [2, state.ftAAmount],
        ]);
        this.addAsset(outputs, assets, 'pool-ft', 'tbc20-standard', pool.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(pool.tape, poolSlots), poolSlots);
        if (user.balance > options.inputFtRaw) {
            const change = (0, assets_1.slots)([[1, user.balance - options.inputFtRaw]]);
            this.addAsset(outputs, assets, 'ft-change', 'tbc20-standard', user.code, (0, tbc20_standard_unlock_1.replaceTbc20StandardTapeAmounts)(user.tape, change), change);
        }
        return this.operation(options, 4, quote, outputs, {
            operation: 'swapTBC',
            inputRoles: ['pool-controller', 'user-ft', 'pool-ft', 'funding'],
            assetOutputs: assets,
            poolCodeVout: 0,
            serviceFeeVout: 3,
            userTbcVout: 2,
        }, options.userFT);
    }
    async swapTBC(options) {
        return this.prepareSwapTBC(options).sign();
    }
}
exports.TBCAMM = TBCAMM;
exports.default = TBCAMM;
