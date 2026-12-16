import * as tbc from 'tbc-lib-js';
import { TBC20Standard } from './tbc20-standard';
import { TBC20LP } from './tbc20-lp';
import { replaceTbc20StandardTapeAmounts } from '../util/tbc20-standard/tbc20-standard-unlock';
import {
  AMMAssets, PreparedTBCAMMOperation, BURN_CONTROLLER, ZERO_SLOTS, ownerController, signerAddress, slots,
} from '../util/tbc-amm/assets';
import {
  instantiatePoolCode,
  parsePoolCode,
} from '../util/tbc-amm/artifacts';
import {
  assertPoolAmount,
  decodePoolTape,
  encodePoolTape,
  replacePoolTapeAmounts,
} from '../util/tbc-amm/tape';
import { deriveFeeRecipient, resolveSwapFeePolicy } from '../util/tbc-amm/fees';
import {
  TBC_AMM_CODE_DUST,
  quoteAddLP,
  quoteRemoveLP,
  quoteSwapFT,
  quoteSwapTBC,
} from '../util/tbc-amm/math';
import { buildPoolUnlockScript } from '../util/tbc-amm/witness';
import {
  addTbcAmmOutput,
  p2pkhInputPlan,
  tbcAmmFail,
  PreparedTBCAMMTransaction,
  referenceOutput,
} from '../util/tbc-amm/transaction';
import type { TBCAMMInputPlan } from '../util/tbc-amm/transaction';
import type {
  TBCAMMConfig,
  TBCAMMAddLPAmount,
  TBCAMMAddLPOptions,
  TBCAMMRemoveLPOptions,
  TBCAMMSwapFTOptions,
  TBCAMMSwapTBCOptions,
  TBCAMMMintOptions,
  TBCAMMOperationOptions,
  TBCAMMAssetInput,
  TBCAMMAssetOutput,
  TBCAMMBuildResult,
  TBCAMMLayout,
  TBCAMMMintResult,
  TBCAMMState,
} from '../util/tbc-amm/types';

export { PreparedTBCAMMOperation } from '../util/tbc-amm/assets';
export type TBCAMMQuote =
  | ReturnType<typeof quoteAddLP>
  | ReturnType<typeof quoteRemoveLP>
  | ReturnType<typeof quoteSwapFT>
  | ReturnType<typeof quoteSwapTBC>;
const sha = (data: Buffer): Buffer => tbc.crypto.Hash.sha256(data);
const h160 = (data: Buffer): Buffer => tbc.crypto.Hash.sha256ripemd160(data);

/** Immutable pool configuration; each operation explicitly consumes a fresh Pool snapshot. */
export class TBCAMM extends AMMAssets {
  private readonly feePolicy: ReturnType<typeof resolveSwapFeePolicy>;
  private readonly feeRecipient: ReturnType<typeof deriveFeeRecipient>;

  constructor(options: TBCAMMConfig) {
    super(options);
    this.feePolicy = resolveSwapFeePolicy(options, options.feeAddress);
    this.feeRecipient = deriveFeeRecipient(this.feePolicy.serviceFeeAddress);
  }

  static fromPool(
    poolTx: tbc.Transaction,
    ftGenesisTx: tbc.Transaction,
    feeAddress?: string
  ): TBCAMM {
    if (poolTx.outputs.length < 2) tbcAmmFail('Pool Code/Tape outputs are required');
    const code = parsePoolCode(poolTx.outputs[0].script);
    const tape = decodePoolTape(poolTx.outputs[1].script.toBuffer());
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

  readPoolState(poolTx: tbc.Transaction): TBCAMMState {
    const code = referenceOutput({ parentTx: poolTx, outputIndex: 0 });
    if (poolTx.outputs.length < 2 || poolTx.outputs[1].satoshis !== 0)
      tbcAmmFail('Pool Tape must follow Code with zero satoshis');
    const parsed = parsePoolCode(code.script);
    const tape = decodePoolTape(poolTx.outputs[1].script.toBuffer());
    if (
      parsed.ftTapeSize !== this.tapeSize ||
      tape.ftAContractId !== this.ftA.genesis.id ||
      tape.lpFeeRate !== this.feePolicy.lpFeeRate ||
      tape.taxFeeRate !== this.feePolicy.taxFeeRate ||
      tape.serviceProviderFeeRate !== this.feePolicy.serviceProviderFeeRate ||
      tape.protocolFeeRate !== this.feePolicy.protocolFeeRate ||
      !tape.feeAddress.equals(this.feeRecipient.feePubKeyHash20) ||
      !parsed.tbcFeeScriptHash.equals(this.feeRecipient.feeScriptHash32)
    )
      tbcAmmFail('Pool FT identity, Tape size or fee configuration mismatch');
    if (!parsed.serviceProviderTag.equals(this.serviceProviderTag))
      tbcAmmFail('Pool service provider tag does not match the configured Code');
    const controllerPubKeyHashes = this.validatePoolAuthorization(parsed.authorization, tape);
    if (
      !tape.ftAPartialHash.equals(this.ftA.identity.subarray(0, 32)) ||
      tape.ftACodeSize !== this.ftA.code.toBuffer().length
    )
      tbcAmmFail('Pool underlying FT partial identity mismatch');
    const lp = this.makeLPCode(parsed.poolCodeHash, Buffer.alloc(21));
    const lpIdentity = TBC20LP.getCodeIdentity(lp);
    if (
      !tape.ftLpPartialHash.equals(lpIdentity.subarray(0, 32)) ||
      tape.ftLpCodeSize !== lp.toBuffer().length
    )
      tbcAmmFail('LP identity does not bind the final Pool Code');
    const poolValue = BigInt(code.satoshis);
    if (poolValue < TBC_AMM_CODE_DUST) tbcAmmFail('Pool Code is below its reserve dust');
    const encodedValue = Buffer.alloc(8);
    encodedValue.writeBigUInt64LE(poolValue);
    const snapshotHash = sha(
      Buffer.concat([
        Buffer.from(poolTx.id, 'hex'),
        parsed.poolCodeHash,
        encodedValue,
        poolTx.outputs[1].script.toBuffer(),
      ])
    ).toString('hex');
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

  quoteAddLP(
    poolTx: tbc.Transaction,
    incrementSat: bigint,
    firstFtAmountRaw?: bigint
  ): ReturnType<typeof quoteAddLP> & Pick<TBCAMMState, 'outpoint' | 'snapshotHash'>;
  quoteAddLP(
    poolTx: tbc.Transaction,
    amount: TBCAMMAddLPAmount
  ): ReturnType<typeof quoteAddLP> & Pick<TBCAMMState, 'outpoint' | 'snapshotHash'>;
  quoteAddLP(
    poolTx: tbc.Transaction,
    amount: bigint | TBCAMMAddLPAmount,
    firstFtAmountRaw?: bigint
  ) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteAddLP(state, amount, firstFtAmountRaw),
      outpoint: state.outpoint,
      snapshotHash: state.snapshotHash,
    };
  }
  quoteRemoveLP(poolTx: tbc.Transaction, burnRaw: bigint) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteRemoveLP(state, burnRaw),
      outpoint: state.outpoint,
      snapshotHash: state.snapshotHash,
    };
  }
  quoteSwapFT(poolTx: tbc.Transaction, inputTbcSat: bigint, minFtOutRaw = 0n) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteSwapFT(state, inputTbcSat, this.swapFeePolicy(state), minFtOutRaw),
      outpoint: state.outpoint,
      snapshotHash: state.snapshotHash,
    };
  }
  quoteSwapTBC(poolTx: tbc.Transaction, inputFtRaw: bigint, minTbcOutSat = 0n) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteSwapTBC(state, inputFtRaw, this.swapFeePolicy(state), minTbcOutSat),
      outpoint: state.outpoint,
      snapshotHash: state.snapshotHash,
    };
  }

  private swapFeePolicy(state: TBCAMMState): ReturnType<typeof resolveSwapFeePolicy> {
    // Reuse the current Pool transaction's decoded Tape; fee lookup needs no network request.
    return resolveSwapFeePolicy(state.tape, this.feeRecipient.address);
  }

  private operation(
    options: TBCAMMOperationOptions,
    option: 1 | 2 | 3 | 4,
    quote: TBCAMMQuote,
    outputs: tbc.Transaction.Output[],
    layout: TBCAMMLayout,
    userInput?: TBCAMMAssetInput,
    lockTime?: number
  ): PreparedTBCAMMOperation {
    const state = this.readPoolState(options.pool.parentTx);
    if (
      options.expectedSnapshotHash !== undefined &&
      options.expectedSnapshotHash !== state.snapshotHash
    )
      tbcAmmFail('STALE_POOL_STATE: quote snapshot differs from consumed Pool');
    this.ftA.validate(options.poolFT, state);
    this.validateControllerSigner(options.controllerSigner);
    const auxiliary =
      option === 3
        ? [options.funding, options.poolFT]
        : [userInput!, options.poolFT, options.funding];
    const plans: TBCAMMInputPlan[] = [
      {
        reference: { parentTx: options.pool.parentTx, outputIndex: 0 },
        role: 'pool-controller',
        signer: options.controllerSigner,
        unlock: (tx, signature, publicKey) =>
          buildPoolUnlockScript({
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
    if (option === 3) plans.push(p2pkhInputPlan(options.funding));
    else
      plans.push(
        this.tokenPlan(
          userInput!,
          1,
          option === 2 ? 'tbc20-lp' : 'tbc20-standard',
          layout.assetOutputs,
          options.pool,
          false,
          option === 2 && this.lp.kind === 'timelocked' ? 0xfffffffe : undefined
        )
      );
    plans.push(this.tokenPlan(options.poolFT, 2, 'tbc20-standard', layout.assetOutputs, options.pool, true));
    if (option !== 3) plans.push(p2pkhInputPlan(options.funding));
    const prepared = new PreparedTBCAMMTransaction({
      inputs: plans,
      outputs,
      changeAddress: options.changeAddress ?? signerAddress(options.funding),
      lockTime,
      feePolicy: options.feePolicy,
    });
    return new PreparedTBCAMMOperation(prepared, layout, quote, (tx) => this.readPoolState(tx));
  }
  private poolOutputs(state: TBCAMMState, quote: TBCAMMQuote): tbc.Transaction.Output[] {
    return [
      addTbcAmmOutput(state.codeScript, quote.nextState.poolValue),
      addTbcAmmOutput(
        tbc.Script.fromBuffer(replacePoolTapeAmounts(encodePoolTape(state.tape), quote.nextState)),
        0n
      ),
    ];
  }
  private payment(address: string, value: bigint): tbc.Transaction.Output {
    ownerController(address);
    return addTbcAmmOutput(tbc.Script.buildPublicKeyHashOut(address), value);
  }

  private serviceFeeOutput(amountSat: bigint): tbc.Transaction.Output {
    // The contract reserves this vout even when the service fee rounds to zero.
    const script = amountSat > 0n ? this.feeRecipient.feeP2pkhScript25 : tbc.Script.fromHex('006a');
    return addTbcAmmOutput(script, amountSat);
  }

  /** Low-level genesis preparation: funding is the already selected mint root. */
  prepareMintTbcAmm(options: TBCAMMMintOptions): PreparedTBCAMMOperation {
    const hashLocked = this.authorization.kind === 'controller';
    const code = instantiatePoolCode({
      originalUTXO: TBC20Standard.encodeOriginalUtxo({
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
    const lpIdentity = TBC20LP.getCodeIdentity(lp);
    const tape = encodePoolTape({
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
      addTbcAmmOutput(code, TBC_AMM_CODE_DUST),
      addTbcAmmOutput(tbc.Script.fromBuffer(tape), 0n),
    ];
    const assets: TBCAMMAssetOutput[] = [];
    this.addAsset(
      outputs,
      assets,
      'pool-ft',
      'tbc20-standard',
      TBC20Standard.replaceController(this.ftA.code, Buffer.concat([h160(poolHash), Buffer.from([1])])),
      replaceTbc20StandardTapeAmounts(this.ftA.tape, ZERO_SLOTS),
      ZERO_SLOTS
    );
    const prepared = new PreparedTBCAMMTransaction({
      inputs: [p2pkhInputPlan(options.funding)],
      outputs,
      changeAddress: options.changeAddress ?? signerAddress(options.funding),
      feePolicy: options.feePolicy,
    });
    return new PreparedTBCAMMOperation<TBCAMMLayout>(
      prepared,
      { operation: 'mint', inputRoles: ['funding'], assetOutputs: assets, poolCodeVout: 0 },
      undefined,
      (tx) => this.readPoolState(tx)
    );
  }
  async mintTbcAmm(options: TBCAMMMintOptions): Promise<TBCAMMMintResult> {
    // Source's only output returns funding minus its miner fee to the same signer.
    const sourcePreparation = new PreparedTBCAMMTransaction({
      inputs: [p2pkhInputPlan(options.funding)],
      outputs: [],
      changeAddress: signerAddress(options.funding),
      feePolicy: options.feePolicy,
    });
    if (sourcePreparation.changeVout !== 0) tbcAmmFail('insufficient funding for mint Source');
    const source = await sourcePreparation.sign();
    const genesis = await this.prepareMintTbcAmm({
      ...options,
      funding: { parentTx: source.transaction, outputIndex: 0, signer: options.funding.signer },
    }).sign();
    return { ...genesis, source, transactions: [source.transaction, genesis.transaction] };
  }

  prepareAddLP(options: TBCAMMAddLPOptions): PreparedTBCAMMOperation {
    const state = this.readPoolState(options.pool.parentTx);
    const quote = quoteAddLP(state, options);
    if (options.minLpOutRaw !== undefined) {
      assertPoolAmount(options.minLpOutRaw, 'minLpOutRaw');
      if (quote.ftLpIncrementRaw < options.minLpOutRaw) tbcAmmFail('LP output is below minLpOutRaw');
    }
    if (options.maxFtInRaw !== undefined) {
      assertPoolAmount(options.maxFtInRaw, 'maxFtInRaw');
      if (quote.ftAIncrementRaw > options.maxFtInRaw) tbcAmmFail('FT input exceeds maxFtInRaw');
    }
    if (options.maxTbcInSat !== undefined) {
      assertPoolAmount(options.maxTbcInSat, 'maxTbcInSat');
      if (quote.tbcIncrementSat > options.maxTbcInSat)
        tbcAmmFail('TBC input exceeds maxTbcInSat');
    }
    const user = this.ftA.validate(options.userFT);
    const pool = this.ftA.validate(options.poolFT, state);
    if (user.balance < quote.ftAIncrementRaw)
      tbcAmmFail('insufficient user FT; consolidate into one input explicitly');
    const outputs = this.poolOutputs(state, quote);
    const assets: TBCAMMAssetOutput[] = [];
    const poolSlots = slots([
      [1, quote.ftAIncrementRaw],
      [2, state.ftAAmount],
    ]);
    this.addAsset(
      outputs,
      assets,
      'pool-ft',
      'tbc20-standard',
      pool.code,
      replaceTbc20StandardTapeAmounts(pool.tape, poolSlots),
      poolSlots
    );
    const lpSlots = slots([[0, quote.ftLpIncrementRaw]]);
    this.addAsset(
      outputs,
      assets,
      'new-lp',
      'tbc20-lp',
      this.makeLPCode(state.poolCodeHash, ownerController(options.lpReceiverAddress)),
      this.makeLPTape(lpSlots, options.lpLockTime),
      lpSlots
    );
    if (user.balance > quote.ftAIncrementRaw) {
      const change = slots([[1, user.balance - quote.ftAIncrementRaw]]);
      this.addAsset(
        outputs,
        assets,
        'ft-change',
        'tbc20-standard',
        user.code,
        replaceTbc20StandardTapeAmounts(user.tape, change),
        change
      );
    }
    return this.operation(
      options,
      1,
      quote,
      outputs,
      {
        operation: 'addLP',
        inputRoles: ['pool-controller', 'user-ft', 'pool-ft', 'funding'],
        assetOutputs: assets,
        poolCodeVout: 0,
      },
      options.userFT
    );
  }
  async addLP(options: TBCAMMAddLPOptions): Promise<TBCAMMBuildResult> {
    return this.prepareAddLP(options).sign();
  }

  prepareRemoveLP(options: TBCAMMRemoveLPOptions): PreparedTBCAMMOperation {
    const state = this.readPoolState(options.pool.parentTx);
    const quote = quoteRemoveLP(state, options.burnAmountRaw);
    const lp = this.validateLP(options.userLP, state);
    const pool = this.ftA.validate(options.poolFT, state);
    if (lp.tape.balance < options.burnAmountRaw)
      tbcAmmFail('insufficient LP; consolidate into one input explicitly');
    if (options.minFtOutRaw !== undefined) {
      assertPoolAmount(options.minFtOutRaw, 'minFtOutRaw');
      if (quote.ftADecrementRaw < options.minFtOutRaw) tbcAmmFail('FT payout is below minimum');
    }
    if (options.minTbcOutSat !== undefined) {
      assertPoolAmount(options.minTbcOutSat, 'minTbcOutSat');
      if (quote.poolValueDecrementSat < options.minTbcOutSat)
        tbcAmmFail('TBC payout is below minimum');
    }
    const outputs = this.poolOutputs(state, quote);
    const assets: TBCAMMAssetOutput[] = [];
    outputs.push(this.payment(options.receiverAddress, quote.poolValueDecrementSat));
    const ftOut = slots([[2, quote.ftADecrementRaw]]);
    this.addAsset(
      outputs,
      assets,
      'user-ft',
      'tbc20-standard',
      TBC20Standard.replaceController(pool.code, ownerController(options.receiverAddress)),
      replaceTbc20StandardTapeAmounts(pool.tape, ftOut),
      ftOut
    );
    const burn = slots([[1, options.burnAmountRaw]]);
    this.addAsset(
      outputs,
      assets,
      'lp-burn',
      'tbc20-lp',
      TBC20LP.replaceController(lp.codeScript, BURN_CONTROLLER),
      this.makeLPTape(burn, this.lp.kind === 'timelocked' ? 0 : undefined),
      burn
    );
    const poolChange = slots([[2, quote.nextState.ftAAmount]]);
    this.addAsset(
      outputs,
      assets,
      'pool-ft',
      'tbc20-standard',
      pool.code,
      replaceTbc20StandardTapeAmounts(pool.tape, poolChange),
      poolChange
    );
    if (lp.tape.balance > options.burnAmountRaw) {
      const change = slots([[1, lp.tape.balance - options.burnAmountRaw]]);
      this.addAsset(
        outputs,
        assets,
        'lp-change',
        'tbc20-lp',
        lp.codeScript,
        this.makeLPTape(change, lp.code.timelocked ? lp.tape.lockTime : undefined),
        change
      );
    }
    return this.operation(
      options,
      2,
      quote,
      outputs,
      {
        operation: 'removeLP',
        inputRoles: ['pool-controller', 'lp-owner', 'pool-ft', 'funding'],
        assetOutputs: assets,
        poolCodeVout: 0,
        userTbcVout: 2,
      },
      options.userLP,
      options.lockTime ?? lp.tape.lockTime
    );
  }
  async removeLP(options: TBCAMMRemoveLPOptions): Promise<TBCAMMBuildResult> {
    return this.prepareRemoveLP(options).sign();
  }

  prepareSwapFT(options: TBCAMMSwapFTOptions): PreparedTBCAMMOperation {
    assertPoolAmount(options.minFtOutRaw, 'minFtOutRaw');
    const state = this.readPoolState(options.pool.parentTx);
    const quote = quoteSwapFT(
      state, options.inputTbcSat, this.swapFeePolicy(state), options.minFtOutRaw
    );
    const pool = this.ftA.validate(options.poolFT, state);
    const outputs = this.poolOutputs(state, quote);
    const assets: TBCAMMAssetOutput[] = [];
    const userSlots = slots([[2, quote.ftOutRaw]]);
    this.addAsset(
      outputs,
      assets,
      'user-ft',
      'tbc20-standard',
      TBC20Standard.replaceController(pool.code, ownerController(options.receiverAddress)),
      replaceTbc20StandardTapeAmounts(pool.tape, userSlots),
      userSlots
    );
    outputs.push(this.serviceFeeOutput(quote.fees.serviceFeePaidSat));
    const poolSlots = slots([[2, quote.nextState.ftAAmount]]);
    this.addAsset(
      outputs,
      assets,
      'pool-ft',
      'tbc20-standard',
      pool.code,
      replaceTbc20StandardTapeAmounts(pool.tape, poolSlots),
      poolSlots
    );
    return this.operation(options, 3, quote, outputs, {
      operation: 'swapFT',
      inputRoles: ['pool-controller', 'funding', 'pool-ft'],
      assetOutputs: assets,
      poolCodeVout: 0,
      serviceFeeVout: 4,
    });
  }
  async swapFT(options: TBCAMMSwapFTOptions): Promise<TBCAMMBuildResult> {
    return this.prepareSwapFT(options).sign();
  }

  prepareSwapTBC(options: TBCAMMSwapTBCOptions): PreparedTBCAMMOperation {
    assertPoolAmount(options.minTbcOutSat, 'minTbcOutSat');
    const state = this.readPoolState(options.pool.parentTx);
    const quote = quoteSwapTBC(
      state, options.inputFtRaw, this.swapFeePolicy(state), options.minTbcOutSat
    );
    const user = this.ftA.validate(options.userFT);
    const pool = this.ftA.validate(options.poolFT, state);
    if (user.balance < options.inputFtRaw) tbcAmmFail('insufficient user FT');
    const outputs = this.poolOutputs(state, quote);
    const assets: TBCAMMAssetOutput[] = [];
    outputs.push(this.payment(options.receiverAddress, quote.tbcOutSat));
    outputs.push(this.serviceFeeOutput(quote.fees.serviceFeePaidSat));
    const poolSlots = slots([
      [1, options.inputFtRaw],
      [2, state.ftAAmount],
    ]);
    this.addAsset(
      outputs,
      assets,
      'pool-ft',
      'tbc20-standard',
      pool.code,
      replaceTbc20StandardTapeAmounts(pool.tape, poolSlots),
      poolSlots
    );
    if (user.balance > options.inputFtRaw) {
      const change = slots([[1, user.balance - options.inputFtRaw]]);
      this.addAsset(
        outputs,
        assets,
        'ft-change',
        'tbc20-standard',
        user.code,
        replaceTbc20StandardTapeAmounts(user.tape, change),
        change
      );
    }
    return this.operation(
      options,
      4,
      quote,
      outputs,
      {
        operation: 'swapTBC',
        inputRoles: ['pool-controller', 'user-ft', 'pool-ft', 'funding'],
        assetOutputs: assets,
        poolCodeVout: 0,
        serviceFeeVout: 3,
        userTbcVout: 2,
      },
      options.userFT
    );
  }
  async swapTBC(options: TBCAMMSwapTBCOptions): Promise<TBCAMMBuildResult> {
    return this.prepareSwapTBC(options).sign();
  }
}

export default TBCAMM;
