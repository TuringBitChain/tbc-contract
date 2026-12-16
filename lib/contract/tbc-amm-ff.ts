import * as tbc from 'tbc-lib-js';
import { TBC20Standard } from './tbc20-standard';
import { TBC20LP } from './tbc20-lp';
import {
  AMMAssets,
  AMMToken,
  BURN_CONTROLLER,
  ZERO_SLOTS,
  PreparedTBCAMMOperation,
  ownerController,
  signerAddress,
  slots,
} from '../util/tbc-amm/assets';
import { TBC_AMM_CODE_DUST } from '../util/tbc-amm/math';
import { deriveFeeRecipient, resolveSwapFeePolicy } from '../util/tbc-amm/fees';
import { assertPoolAmount } from '../util/tbc-amm/tape';
import {
  PreparedTBCAMMTransaction,
  addTbcAmmOutput,
  p2pkhInputPlan,
  referenceOutput,
  tbcAmmFail,
} from '../util/tbc-amm/transaction';
import type { TBCAMMInputPlan } from '../util/tbc-amm/transaction';
import type { TBCAMMAssetInput, TBCAMMMintOptions } from '../util/tbc-amm/types';
import { replaceTbc20StandardTapeAmounts } from '../util/tbc20-standard/tbc20-standard-unlock';
import {
  decodePoolFFTape,
  encodePoolFFTape,
  instantiateFFCode,
  parseFFCode,
} from '../util/tbc-amm-ff/codec';
import type { PoolFFTape, PoolFFTapeFields } from '../util/tbc-amm-ff/codec';
import { checkFFState, quoteFFAddLP, quoteFFRemoveLP, quoteFFSwap } from '../util/tbc-amm-ff/math';
import type { TBCAMMFFAddLPAmount } from '../util/tbc-amm-ff/math';
import { buildFFUnlockScript } from '../util/tbc-amm-ff/witness';
import type {
  TBCAMMFFConfig,
  TBCAMMFFState,
  TBCAMMFFLayout,
  TBCAMMFFAssetOutput,
  TBCAMMFFQuote,
  TBCAMMFFMintResult,
  TBCAMMFFOperationOptions,
  TBCAMMFFAddLPOptions,
  TBCAMMFFRemoveLPOptions,
  TBCAMMFFSwapFTAOptions,
  TBCAMMFFSwapFTBOptions,
  TBCAMMFFReserveInput,
  PreparedTBCAMMFFOperation,
} from '../util/tbc-amm-ff/types';

const sha = (bytes: Buffer) => tbc.crypto.Hash.sha256(bytes);
type Output = tbc.Transaction.Output;
type Draft = { outputs: Output[]; assets: TBCAMMFFAssetOutput[] };
const snapshot = ({ outpoint, snapshotHash }: TBCAMMFFState) => ({ outpoint, snapshotHash });

function limit(value: bigint, bound: bigint | undefined, label: string, minimum = true) {
  if (bound === undefined) return;
  assertPoolAmount(bound, label);
  if (minimum ? value < bound : value > bound) tbcAmmFail('quote violates ' + label);
}

function matchesLP(tape: PoolFFTape, code: tbc.Script): boolean {
  return (
    tape.ftLpCodeSize === code.toBuffer().length &&
    TBC20LP.getCodeIdentity(code).subarray(0, 32).equals(tape.ftLpPartialHash)
  );
}

/** A and B keep their original order throughout the lifetime of the FT/FT pool. */
export class TBCAMMFF extends AMMAssets {
  private readonly ftB: AMMToken;
  private readonly policy: ReturnType<typeof resolveSwapFeePolicy>;
  private readonly feeController: Buffer;

  constructor(options: TBCAMMFFConfig) {
    super({
      ftGenesisTx: options?.ftAGenesisTx,
      authorization: options?.authorization,
      lp: options?.lp,
      serviceProviderTag: options?.serviceProviderTag,
    });
    this.ftB = new AMMToken(options.ftBGenesisTx);
    if (this.ftB.tapeSize !== this.tapeSize) tbcAmmFail('FT A and B must have the same Tape size');
    if (this.ftB.identity.equals(this.ftA.identity)) tbcAmmFail('FT A and B must be distinct');
    this.policy = resolveSwapFeePolicy(options, options.feeAddress);
    this.feeController = deriveFeeRecipient(options.feeAddress).feePubKeyHash20;
  }

  static fromPool(
    poolTx: tbc.Transaction,
    ftAGenesisTx: tbc.Transaction,
    ftBGenesisTx: tbc.Transaction,
    feeAddress?: string
  ): TBCAMMFF {
    const code = parseFFCode(referenceOutput({ parentTx: poolTx, outputIndex: 0 }).script);
    const tape = decodePoolFFTape(referenceOutput({ parentTx: poolTx, outputIndex: 1 }).script);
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

  readPoolState(poolTx: tbc.Transaction): TBCAMMFFState {
    const code = referenceOutput({ parentTx: poolTx, outputIndex: 0 });
    const tapeOutput = referenceOutput({ parentTx: poolTx, outputIndex: 1 });
    if (code.satoshis !== Number(TBC_AMM_CODE_DUST) || tapeOutput.satoshis !== 0)
      tbcAmmFail('FT/FT Pool Code/Tape must be 1500/0 sat');
    const parsed = parseFFCode(code.script);
    const { poolCodeHash, serviceProviderTag } = parsed;
    const tape = decodePoolFFTape(tapeOutput.script);
    if (
      parsed.ftTapeSize !== this.tapeSize ||
      !parsed.feeController.equals(this.feeController) ||
      !tape.feeAddress.equals(this.feeController) ||
      !serviceProviderTag.equals(this.serviceProviderTag) ||
      tape.lpFeeRate !== this.policy.lpFeeRate ||
      tape.taxFeeRate !== this.policy.taxFeeRate ||
      tape.serviceProviderFeeRate !== this.policy.serviceProviderFeeRate ||
      tape.protocolFeeRate !== this.policy.protocolFeeRate
    )
      tbcAmmFail('FT/FT Pool fee configuration, tag or Tape size mismatch');
    if (
      tape.ftAContractId !== this.ftA.genesis.id ||
      tape.ftBContractId !== this.ftB.genesis.id ||
      !this.ftA.identity.subarray(0, 32).equals(tape.ftAPartialHash) ||
      !this.ftB.identity.subarray(0, 32).equals(tape.ftBPartialHash) ||
      this.ftA.code.toBuffer().length !== tape.ftACodeSize ||
      this.ftB.code.toBuffer().length !== tape.ftBCodeSize
    )
      tbcAmmFail('FT A/B identity or order mismatch');
    const controllerPubKeyHashes = this.validatePoolAuthorization(parsed.authorization, tape);
    if (!matchesLP(tape, this.makeLPCode(poolCodeHash, Buffer.alloc(21))))
      tbcAmmFail('LP identity does not bind the FT/FT Pool Code');
    const a = this.ftA.readReserve({ parentTx: poolTx, outputIndex: 2 }, poolCodeHash);
    const b = this.ftB.readReserve({ parentTx: poolTx, outputIndex: 4 }, poolCodeHash);
    const balances = checkFFState({ ...tape, actualFtAAmount: a.balance, actualFtBAmount: b.balance });
    const txId = poolTx.id;
    const snapshotHash = sha(Buffer.concat([Buffer.from(txId, 'hex'), poolCodeHash])).toString('hex');
    return {
      ...balances,
      tape,
      poolValue: TBC_AMM_CODE_DUST,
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

  quoteAddLP(poolTx: tbc.Transaction, amount: TBCAMMFFAddLPAmount | bigint, incrementFtBRaw?: bigint) {
    if (typeof amount !== 'bigint' && incrementFtBRaw !== undefined)
      tbcAmmFail('specify both AddLP budgets in the same object');
    const budgets = typeof amount === 'bigint' ? { incrementFtARaw: amount, incrementFtBRaw } : amount;
    const state = this.readPoolState(poolTx);
    return { ...quoteFFAddLP(state, budgets), ...snapshot(state) };
  }
  quoteRemoveLP(poolTx: tbc.Transaction, burnRaw: bigint) {
    const state = this.readPoolState(poolTx);
    return { ...quoteFFRemoveLP(state, burnRaw), ...snapshot(state) };
  }
  quoteSwapFTA(poolTx: tbc.Transaction, inputFtBRaw: bigint, minFtAOutRaw = 0n) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteFFSwap(state, 'B_TO_A', inputFtBRaw, this.policy, minFtAOutRaw),
      ...snapshot(state),
    };
  }
  quoteSwapFTB(poolTx: tbc.Transaction, inputFtARaw: bigint, minFtBOutRaw = 0n) {
    const state = this.readPoolState(poolTx);
    return {
      ...quoteFFSwap(state, 'A_TO_B', inputFtARaw, this.policy, minFtBOutRaw),
      ...snapshot(state),
    };
  }

  private addFT(
    draft: Draft,
    role: TBCAMMFFAssetOutput['role'],
    token: AMMToken,
    controller: Buffer,
    amounts: readonly bigint[]
  ): void {
    this.addAsset(
      draft.outputs,
      draft.assets,
      role,
      'tbc20-standard',
      TBC20Standard.replaceController(token.code, controller),
      replaceTbc20StandardTapeAmounts(token.tape, amounts),
      amounts
    );
  }

  private poolOutputs(
    code: tbc.Script,
    tape: PoolFFTapeFields,
    a: readonly bigint[],
    b: readonly bigint[]
  ): Draft {
    const draft: Draft = {
      outputs: [
        addTbcAmmOutput(code, TBC_AMM_CODE_DUST),
        addTbcAmmOutput(tbc.Script.fromBuffer(encodePoolFFTape(tape)), 0n),
      ],
      assets: [],
    };
    const controller = TBC20Standard.contractController(code);
    this.addFT(draft, 'pool-ft-a', this.ftA, controller, a);
    this.addFT(draft, 'pool-ft-b', this.ftB, controller, b);
    return draft;
  }

  private ftChange(
    draft: Draft,
    side: 'A' | 'B',
    input: TBCAMMAssetInput,
    vin: number,
    used: bigint
  ): void {
    const token = side === 'A' ? this.ftA : this.ftB;
    const { balance, controller } = token.validate(input);
    if (balance < used) tbcAmmFail('insufficient user FT ' + side);
    if (balance > used)
      this.addFT(
        draft,
        side === 'A' ? 'ft-a-change' : 'ft-b-change',
        token,
        controller,
        slots([[vin, balance - used]])
      );
  }

  private prepare(
    options: TBCAMMMintOptions,
    plans: TBCAMMInputPlan[],
    draft: Draft,
    operation: TBCAMMFFLayout['operation'],
    quote?: TBCAMMFFQuote,
    lockTime?: number
  ): PreparedTBCAMMFFOperation {
    const inputRoles = plans.map((p, i) => {
      if (p.role === 'pool-ft') return p.reference.outputIndex === 2 ? 'pool-ft-a' : 'pool-ft-b';
      if (p.role === 'user-ft') return operation === 'swapFTA' || i === 2 ? 'user-ft-b' : 'user-ft-a';
      return p.role;
    });
    const layout: TBCAMMFFLayout = {
      operation,
      inputRoles,
      assetOutputs: draft.assets,
      poolCodeVout: 0,
    };
    if (operation === 'swapFTA' || operation === 'swapFTB') layout.serviceFeeVout = 8;
    const prepared = new PreparedTBCAMMTransaction({
      inputs: plans,
      outputs: draft.outputs,
      feePolicy: options.feePolicy,
      lockTime,
      changeAddress: options.changeAddress ?? signerAddress(options.funding),
    });
    return new PreparedTBCAMMOperation(prepared, layout, quote, (tx) => this.readPoolState(tx));
  }

  prepareMintTbcAmmFF(options: TBCAMMMintOptions): PreparedTBCAMMFFOperation {
    const { parentTx, outputIndex } = options.funding;
    const hashLocked = this.authorization.kind === 'controller';
    const code = instantiateFFCode({
      originalUTXO: TBC20Standard.encodeOriginalUtxo({ txId: parentTx.id, outputIndex }),
      authorization: this.authorization,
      ftTapeSize: this.tapeSize,
      feeController: this.feeController,
      serviceProviderTag: this.serviceProviderTag,
    });
    const lp = this.makeLPCode(sha(code.toBuffer()), Buffer.alloc(21));
    const tape: PoolFFTapeFields = {
      ftLpPartialHash: TBC20LP.getCodeIdentity(lp).subarray(0, 32),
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
    return this.prepare(
      options,
      [p2pkhInputPlan(options.funding)],
      this.poolOutputs(code, tape, ZERO_SLOTS, ZERO_SLOTS),
      'mint'
    );
  }

  async mintTbcAmmFF(options: TBCAMMMintOptions): Promise<TBCAMMFFMintResult> {
    const preparation = new PreparedTBCAMMTransaction({
      inputs: [p2pkhInputPlan(options.funding)],
      outputs: [],
      changeAddress: signerAddress(options.funding),
      feePolicy: options.feePolicy,
    });
    if (preparation.changeVout !== 0) tbcAmmFail('insufficient funding for mint Source');
    const source = await preparation.sign();
    const mint = await this.prepareMintTbcAmmFF({
      ...options,
      funding: { parentTx: source.transaction, outputIndex: 0, signer: options.funding.signer },
    }).sign();
    return { ...mint, source, transactions: [source.transaction, mint.transaction] };
  }

  private operation(
    options: TBCAMMFFOperationOptions,
    state: TBCAMMFFState,
    option: 1 | 2 | 3 | 4,
    quote: TBCAMMFFQuote,
    draft: Draft,
    users: TBCAMMAssetInput[],
    lockTime?: number
  ): PreparedTBCAMMFFOperation {
    this.validateControllerSigner(options.controllerSigner);
    if (
      options.expectedSnapshotHash !== undefined &&
      options.expectedSnapshotHash !== state.snapshotHash
    )
      tbcAmmFail('STALE_POOL_STATE: quote snapshot differs from consumed Pool');
    const { parentTx, ancestorTx } = options.pool;
    const reserve = (ref: TBCAMMFFReserveInput, outputIndex: number): TBCAMMAssetInput => {
      if (
        (ref.outputIndex !== undefined && ref.outputIndex !== outputIndex) ||
        (ref.parentTx && !ref.parentTx.toBuffer().equals(parentTx.toBuffer()))
      )
        tbcAmmFail('reserve must spend the current Pool parent at vout ' + outputIndex);
      return { parentTx, outputIndex, signer: ref.signer, ancestors: ref.ancestors };
    };
    const reserves = [reserve(options.poolFTA, 2), reserve(options.poolFTB, 4)];
    const inputs = [...users, ...reserves, options.funding];
    const plans: TBCAMMInputPlan[] = [
      {
        reference: { parentTx, outputIndex: 0 },
        role: 'pool-controller',
        signer: options.controllerSigner,
        unlock: (tx, signature, publicKey) =>
          buildFFUnlockScript(
            {
              tx,
              preTx: parentTx,
              prePreTx: ancestorTx,
              inputTxs: inputs.map((i) => i.parentTx),
              option,
              signature,
              publicKey,
            },
            draft.assets
          ),
      },
    ];
    for (const input of users) {
      plans.push(
        this.tokenPlan(
          input,
          plans.length,
          option === 2 ? 'tbc20-lp' : 'tbc20-standard',
          draft.assets,
          options.pool,
          false,
          option === 2 && state.withLpLocktime ? 0xfffffffe : undefined
        )
      );
    }
    for (const input of reserves)
      plans.push(
        this.tokenPlan(input, plans.length, 'tbc20-standard', draft.assets, options.pool, true)
      );
    plans.push(p2pkhInputPlan(options.funding));
    const name = ({ 1: 'addLP', 2: 'removeLP', 3: 'swapFTA', 4: 'swapFTB' } as const)[option];
    return this.prepare(options, plans, draft, name, quote, lockTime);
  }

  prepareAddLP(options: TBCAMMFFAddLPOptions): PreparedTBCAMMFFOperation {
    const state = this.readPoolState(options.pool.parentTx);
    const quote = { ...quoteFFAddLP(state, options), ...snapshot(state) };
    limit(quote.ftLpIncrementRaw, options.minLpOutRaw, 'minLpOutRaw');
    limit(quote.ftAIncrementRaw, options.maxFtAInRaw, 'maxFtAInRaw', false);
    limit(quote.ftBIncrementRaw, options.maxFtBInRaw, 'maxFtBInRaw', false);
    const draft = this.poolOutputs(
      state.codeScript,
      { ...state.tape, ...quote.nextState },
      slots([
        [1, quote.ftAIncrementRaw],
        [3, state.actualFtAAmount],
      ]),
      slots([
        [2, quote.ftBIncrementRaw],
        [4, state.actualFtBAmount],
      ])
    );
    const issued = slots([[0, quote.ftLpIncrementRaw]]);
    this.addAsset(
      draft.outputs,
      draft.assets,
      'new-lp',
      'tbc20-lp',
      this.makeLPCode(state.poolCodeHash, ownerController(options.lpReceiverAddress)),
      this.makeLPTape(issued, options.lpLockTime),
      issued
    );
    this.ftChange(draft, 'A', options.userFTA, 1, quote.ftAIncrementRaw);
    this.ftChange(draft, 'B', options.userFTB, 2, quote.ftBIncrementRaw);
    return this.operation(options, state, 1, quote, draft, [options.userFTA, options.userFTB]);
  }
  async addLP(options: TBCAMMFFAddLPOptions) {
    return this.prepareAddLP(options).sign();
  }

  prepareRemoveLP(options: TBCAMMFFRemoveLPOptions): PreparedTBCAMMFFOperation {
    const state = this.readPoolState(options.pool.parentTx);
    const quote = { ...quoteFFRemoveLP(state, options.burnAmountRaw), ...snapshot(state) };
    limit(quote.ftADecrementRaw, options.minFtAOutRaw, 'minFtAOutRaw');
    limit(quote.ftBDecrementRaw, options.minFtBOutRaw, 'minFtBOutRaw');
    const lp = this.validateLP(options.userLP, state);
    const changeRaw = lp.tape.balance - options.burnAmountRaw;
    if (changeRaw < 0n) tbcAmmFail('insufficient LP balance');
    const draft = this.poolOutputs(
      state.codeScript,
      { ...state.tape, ...quote.nextState },
      slots([[2, quote.nextState.actualFtAAmount]]),
      slots([[3, quote.nextState.actualFtBAmount]])
    );
    const receiver = ownerController(options.receiverAddress);
    this.addFT(draft, 'user-ft-a', this.ftA, receiver, slots([[2, quote.ftADecrementRaw]]));
    this.addFT(draft, 'user-ft-b', this.ftB, receiver, slots([[3, quote.ftBDecrementRaw]]));
    const burned = slots([[1, options.burnAmountRaw]]);
    this.addAsset(
      draft.outputs,
      draft.assets,
      'lp-burn',
      'tbc20-lp',
      TBC20LP.replaceController(lp.codeScript, BURN_CONTROLLER),
      this.makeLPTape(burned, state.withLpLocktime ? 0 : undefined),
      burned
    );
    if (changeRaw > 0n) {
      const change = slots([[1, changeRaw]]);
      this.addAsset(
        draft.outputs,
        draft.assets,
        'lp-change',
        'tbc20-lp',
        lp.codeScript,
        this.makeLPTape(change, state.withLpLocktime ? lp.tape.lockTime : undefined),
        change
      );
    }
    return this.operation(
      options,
      state,
      2,
      quote,
      draft,
      [options.userLP],
      options.lockTime ?? lp.tape.lockTime
    );
  }
  async removeLP(options: TBCAMMFFRemoveLPOptions) {
    return this.prepareRemoveLP(options).sign();
  }

  private prepareSwap(
    options: TBCAMMFFSwapFTAOptions | TBCAMMFFSwapFTBOptions,
    direction: 'B_TO_A' | 'A_TO_B',
    user: TBCAMMAssetInput,
    amount: bigint,
    minimum: bigint
  ): PreparedTBCAMMFFOperation {
    const state = this.readPoolState(options.pool.parentTx);
    const quote = { ...quoteFFSwap(state, direction, amount, this.policy, minimum), ...snapshot(state) };
    const bForA = direction === 'B_TO_A';
    const draft = this.poolOutputs(
      state.codeScript,
      { ...state.tape, ...quote.nextState },
      bForA
        ? slots([[2, quote.nextState.actualFtAAmount]])
        : slots([
            [1, amount],
            [2, state.actualFtAAmount],
          ]),
      bForA
        ? slots([
            [1, amount],
            [3, state.actualFtBAmount],
          ])
        : slots([[3, quote.nextState.actualFtBAmount]])
    );
    const token = bForA ? this.ftA : this.ftB;
    const vin = bForA ? 2 : 3;
    this.addFT(
      draft,
      bForA ? 'user-ft-a' : 'user-ft-b',
      token,
      ownerController(options.receiverAddress),
      slots([[vin, quote.outputRaw]])
    );
    // The fee Code/Tape pair is mandatory even when its FT amount rounds to zero.
    this.addFT(
      draft,
      'ft-fee',
      token,
      Buffer.concat([this.feeController, Buffer.from([0])]),
      slots([[vin, quote.fees.serviceFeeRaw]])
    );
    this.ftChange(draft, bForA ? 'B' : 'A', user, 1, amount);
    return this.operation(options, state, bForA ? 3 : 4, quote, draft, [user]);
  }
  prepareSwapFTA(options: TBCAMMFFSwapFTAOptions) {
    return this.prepareSwap(
      options,
      'B_TO_A',
      options.userFTB,
      options.inputFtBRaw,
      options.minFtAOutRaw
    );
  }
  async swapFTA(options: TBCAMMFFSwapFTAOptions) {
    return this.prepareSwapFTA(options).sign();
  }
  prepareSwapFTB(options: TBCAMMFFSwapFTBOptions) {
    return this.prepareSwap(
      options,
      'A_TO_B',
      options.userFTA,
      options.inputFtARaw,
      options.minFtBOutRaw
    );
  }
  async swapFTB(options: TBCAMMFFSwapFTBOptions) {
    return this.prepareSwapFTB(options).sign();
  }
}

export default TBCAMMFF;
