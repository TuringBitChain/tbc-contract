import * as tbc from 'tbc-lib-js';
import { TBC20Standard } from './tbc20-standard';
import { TBC20LP } from './tbc20-lp';
import { buildTbc20LpUnlockScriptWithSignature } from '../util/tbc-amm/tbc20-lp-unlock';
import {
  buildTbc20StandardUnlockScriptWithSignature,
  getTbc20StandardCodeIdentity,
  getTbc20StandardController,
  replaceTbc20StandardTapeAmounts,
} from '../util/tbc20-standard/tbc20-standard-unlock';
import {
  assertPoolControllerPublicKey,
  normalizePoolAuthorization,
} from '../util/tbc-amm/authorization';
import {
  assertPoolFtTapeSize,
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
  publicKeyBytes,
  referenceOutput,
} from '../util/tbc-amm/transaction';
import type { TBC20StandardCurrentOutputGroup } from '../util/tbc20-standard/tbc20-standard-unlock';
import type {
  TBCAMMInputPlan,
  TBCAMMSignature,
  TBCAMMTransactionResult,
  TBCAMMSigningRequest,
  TBCAMMSignedInput,
} from '../util/tbc-amm/transaction';
import type {
  TBCAMMConfig,
  TBCAMMAddLPAmount,
  TBCAMMAddLPOptions,
  TBCAMMRemoveLPOptions,
  TBCAMMSwapFTOptions,
  TBCAMMSwapTBCOptions,
  TBCAMMTransferLPOptions,
  TBCAMMUnlockLPOptions,
  TBCAMMMintOptions,
  TBCAMMOperationOptions,
  TBCAMMAssetInput,
  TBCAMMAssetOutput,
  TBCAMMBuildResult,
  TBCAMMLayout,
  TBCAMMMintResult,
  TBCAMMState,
} from '../util/tbc-amm/types';

export type TBCAMMQuote =
  | ReturnType<typeof quoteAddLP>
  | ReturnType<typeof quoteRemoveLP>
  | ReturnType<typeof quoteSwapFT>
  | ReturnType<typeof quoteSwapTBC>;
const sha = (data: Buffer): Buffer => tbc.crypto.Hash.sha256(data);
const h160 = (data: Buffer): Buffer => tbc.crypto.Hash.sha256ripemd160(data);
const ZERO_SLOTS = [0n, 0n, 0n, 0n, 0n, 0n] as const;
const BURN_CONTROLLER = Buffer.from('759d6677091e973b9e9d99f19c68fbf43e3f05f900', 'hex');
const slots = (entries: readonly (readonly [number, bigint])[]): bigint[] => {
  const amounts = [...ZERO_SLOTS] as bigint[];
  for (const [index, amount] of entries) {
    assertPoolAmount(amount, 'amount slot');
    amounts[index] = amount;
  }
  return amounts;
};
const signerAddress = (input: TBCAMMSignedInput): string =>
  tbc.PublicKey.fromBuffer(publicKeyBytes(input.signer.publicKey)).toAddress().toString();
const ownerController = (address: string): Buffer => TBC20Standard.addressController(address);
const cloneTransaction = (tx: tbc.Transaction): tbc.Transaction =>
  new tbc.Transaction(tx.uncheckedSerialize());
function encodeServiceProviderTag(tag: string | Buffer | undefined): Buffer {
  if (tag === undefined) return Buffer.from('NULL', 'utf8');
  if (Buffer.isBuffer(tag)) return Buffer.from(tag);
  if (typeof tag !== 'string') tbcAmmFail('serviceProviderTag must be UTF-8 text or a Buffer');
  const bytes = Buffer.from(tag, 'utf8');
  if (bytes.toString('utf8') !== tag)
    tbcAmmFail('serviceProviderTag contains invalid Unicode text; use a Buffer for raw bytes');
  return bytes;
}
function copyDetails<T>(value: T): T {
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  if (Array.isArray(value)) return value.map((item) => copyDetails(item)) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, copyDetails(item)])
    ) as T;
  return value;
}

export class PreparedTBCAMMOperation {
  private readonly layoutValue: TBCAMMLayout;
  private readonly quoteValue: TBCAMMQuote | undefined;
  constructor(
    private readonly prepared: PreparedTBCAMMTransaction,
    layout: TBCAMMLayout,
    quote: TBCAMMQuote | undefined,
    private readonly readState?: (tx: tbc.Transaction) => TBCAMMState
  ) {
    this.layoutValue = copyDetails(layout);
    this.quoteValue = copyDetails(quote);
  }
  get layout(): TBCAMMLayout {
    return copyDetails(this.layoutValue);
  }
  get quote(): TBCAMMQuote | undefined {
    return copyDetails(this.quoteValue);
  }
  get transaction(): tbc.Transaction {
    return this.prepared.transaction;
  }
  get signingRequests(): readonly TBCAMMSigningRequest[] {
    return this.prepared.signingRequests;
  }
  get feeSat(): bigint {
    return this.prepared.feeSat;
  }
  get changeVout(): number | undefined {
    return this.prepared.changeVout;
  }
  private result(result: TBCAMMTransactionResult): TBCAMMBuildResult {
    return {
      ...result,
      layout: this.layout,
      quote: this.quote,
      nextState: this.readState?.(result.transaction),
    };
  }
  finalize(signatures: readonly TBCAMMSignature[]): TBCAMMBuildResult {
    return this.result(this.prepared.finalize(signatures));
  }
  async sign(): Promise<TBCAMMBuildResult> {
    return this.result(await this.prepared.sign());
  }
}

/** Immutable pool configuration; each operation explicitly consumes a fresh Pool snapshot. */
export class TBCAMM {
  private readonly ftGenesis: tbc.Transaction;
  private readonly ftCode: tbc.Script;
  private readonly ftTape: tbc.Script;
  private readonly ftIdentity: Buffer;
  private readonly config: Required<Pick<TBCAMMConfig, 'authorization' | 'lp'>>;
  private readonly feePolicy: ReturnType<typeof resolveSwapFeePolicy>;
  private readonly feeRecipient: ReturnType<typeof deriveFeeRecipient>;
  private readonly serviceProviderTag: Buffer;
  readonly tapeSize: number;

  constructor(options: TBCAMMConfig) {
    if (!options || !(options.ftGenesisTx instanceof tbc.Transaction))
      tbcAmmFail('ftGenesisTx is required');
    this.serviceProviderTag = encodeServiceProviderTag(options.serviceProviderTag);
    this.ftGenesis = cloneTransaction(options.ftGenesisTx);
    if (
      this.ftGenesis.inputs.length !== 1 ||
      this.ftGenesis.outputs.length < 2 ||
      this.ftGenesis.outputs.length > 3
    )
      tbcAmmFail('expected canonical TBC20Standard genesis Code/Tape at vout 0/1');
    const root = { parentTx: this.ftGenesis, outputIndex: 0 };
    this.ftCode = referenceOutput(root).script;
    this.ftTape = this.ftGenesis.outputs[1].script;
    if (this.ftGenesis.outputs[0].satoshis !== 500 || this.ftGenesis.outputs[1].satoshis !== 0)
      tbcAmmFail('FT genesis Code/Tape must be 500/0 sat');
    const tape = TBC20Standard.parseTape(this.ftTape);
    this.tapeSize = tape.size;
    TBC20Standard.validateCode(this.ftCode, this.tapeSize);
    const input = this.ftGenesis.inputs[0];
    const expectedCode = TBC20Standard.instantiateCode({
      originalUTXO: { txId: input.prevTxId.toString('hex'), outputIndex: input.outputIndex },
      tapeSize: this.tapeSize,
      controller: getTbc20StandardController(this.ftCode),
    });
    if (!expectedCode.toBuffer().equals(this.ftCode.toBuffer()))
      tbcAmmFail('FT reference is not its genesis transaction');
    if (tape.amounts[0] <= 0n || tape.amounts.slice(1).some((a) => a !== 0n))
      tbcAmmFail('invalid canonical FT genesis amounts');
    const lp = options.lp ?? { kind: 'plain' as const };
    if (lp.kind !== 'plain' && lp.kind !== 'timelocked') tbcAmmFail('unsupported LP kind');
    assertPoolFtTapeSize(this.tapeSize, lp.kind === 'timelocked');
    this.feePolicy = resolveSwapFeePolicy(options, options.feeAddress);
    this.feeRecipient = deriveFeeRecipient(this.feePolicy.serviceFeeAddress);
    this.config = {
      authorization: normalizePoolAuthorization(options.authorization ?? { kind: 'public' }),
      lp: Object.freeze({ kind: lp.kind }),
    };
    this.ftIdentity = getTbc20StandardCodeIdentity(this.ftCode);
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
      tape.ftAContractId !== this.ftGenesis.id ||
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
    if (
      JSON.stringify(parsed.authorization) !== JSON.stringify(this.config.authorization) ||
      tape.withSwapHashLock !== (parsed.authorization.kind === 'controller') ||
      tape.withLpHashLock !== (parsed.authorization.kind === 'controller') ||
      tape.withLpLocktime !== (this.config.lp.kind === 'timelocked')
    )
      tbcAmmFail('Pool flags or authorization do not match the trusted Code profile');
    if (
      !tape.ftAPartialHash.equals(this.ftIdentity.subarray(0, 32)) ||
      tape.ftACodeSize !== this.ftCode.toBuffer().length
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
      controllerPubKeyHashes:
        parsed.authorization.kind === 'controller'
          ? parsed.authorization.controllerPubKeyHashes.slice()
          : [],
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

  private makeLPCode(poolCodeHash: Buffer, controller: Buffer): tbc.Script {
    return TBC20LP.instantiateCode({
      poolCodeHash,
      controller,
      tapeSize: this.tapeSize,
      timelocked: this.config.lp.kind === 'timelocked',
    });
  }
  private makeLPTape(amounts: readonly bigint[], lockTime?: number): tbc.Script {
    return TBC20LP.buildTape({
      amounts,
      tapeSize: this.tapeSize,
      timelocked: this.config.lp.kind === 'timelocked',
      lockTime,
    });
  }
  private validateFT(
    input: TBCAMMAssetInput,
    state?: TBCAMMState
  ): { balance: bigint; code: tbc.Script; tape: tbc.Script } {
    const code = referenceOutput(input);
    const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
    if (code.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
      tbcAmmFail('FT Code/Tape must be adjacent 500/0 outputs');
    TBC20Standard.validateCode(code.script, this.tapeSize);
    const tape = TBC20Standard.parseTape(tapeOutput.script);
    if (
      tape.size !== this.tapeSize ||
      !tape.extensionData.equals(TBC20Standard.parseTape(this.ftTape).extensionData) ||
      !getTbc20StandardCodeIdentity(code.script).equals(this.ftIdentity)
    )
      tbcAmmFail('wrong underlying FT identity or metadata');
    const controller = getTbc20StandardController(code.script);
    if (state) {
      if (
        !controller.equals(Buffer.concat([h160(state.poolCodeHash), Buffer.from([1])])) ||
        tape.balance !== state.ftAAmount
      )
        tbcAmmFail('pool FT owner or balance does not match Pool state');
    } else if (
      controller[20] !== 0 ||
      !controller.subarray(0, 20).equals(h160(publicKeyBytes(input.signer.publicKey)))
    ) {
      tbcAmmFail('user FT must be owned by its supplied signer');
    }
    return { balance: tape.balance, code: code.script, tape: tapeOutput.script };
  }
  private validateLP(input: TBCAMMAssetInput, state?: TBCAMMState) {
    const output = referenceOutput(input);
    const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
    if (output.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
      tbcAmmFail('LP Code/Tape must be adjacent 500/0 outputs');
    const code = TBC20LP.validateCode(output.script, {
      tapeSize: this.tapeSize,
      timelocked: this.config.lp.kind === 'timelocked',
    });
    if (
      code.controller[20] !== 0 ||
      !code.controller.subarray(0, 20).equals(h160(publicKeyBytes(input.signer.publicKey)))
    )
      tbcAmmFail('LP must be owned by its supplied signer');
    if (
      state &&
      (!code.poolCodeHash.equals(state.poolCodeHash) ||
        !code.identity.subarray(0, 32).equals(state.tape.ftLpPartialHash))
    )
      tbcAmmFail('LP belongs to a different Pool');
    const tape = TBC20LP.parseTape(tapeOutput.script, {
      timelocked: code.timelocked,
      tapeSize: this.tapeSize,
    });
    return { code, tape, codeScript: output.script };
  }
  private addAsset(
    outputs: tbc.Transaction.Output[],
    assets: TBCAMMAssetOutput[],
    role: TBCAMMAssetOutput['role'],
    family: TBCAMMAssetOutput['family'],
    code: tbc.Script,
    tape: tbc.Script,
    amounts: readonly bigint[]
  ): void {
    const codeVout = outputs.length;
    outputs.push(addTbcAmmOutput(code, 500n), addTbcAmmOutput(tape, 0n));
    assets.push({
      role,
      family,
      codeVout,
      tapeVout: codeVout + 1,
      amountRaw: amounts.reduce((sum, a) => sum + a, 0n),
      amountsByInput: amounts.slice(),
    });
  }
  private groups(
    tx: tbc.Transaction,
    assets: readonly TBCAMMAssetOutput[],
    hasPool: boolean
  ): TBC20StandardCurrentOutputGroup[] {
    const paired = new Set(assets.map((a) => a.codeVout));
    if (hasPool) paired.add(0);
    const result: TBC20StandardCurrentOutputGroup[] = [];
    for (let i = 0; i < tx.outputs.length; i++) {
      if (paired.has(i)) {
        result.push({ codeVout: i, tapeVout: i + 1 });
        i++;
      } else result.push({ codeVout: i });
    }
    return result;
  }
  private tokenPlan(
    input: TBCAMMAssetInput,
    inputIndex: number,
    family: 'tbc20-standard' | 'tbc20-lp',
    assets: readonly TBCAMMAssetOutput[],
    pool?: TBCAMMOperationOptions['pool'],
    poolOwned = false,
    sequence?: number
  ): TBCAMMInputPlan {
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
          signature: signature!,
          publicKey: publicKey!,
          contractController: poolOwned
            ? { transaction: pool!.parentTx, currentInputIndex: 0 }
            : undefined,
        };
        return family === 'tbc20-lp'
          ? buildTbc20LpUnlockScriptWithSignature(options)
          : buildTbc20StandardUnlockScriptWithSignature(options);
      },
    };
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
    this.validateFT(options.poolFT, state);
    const hashLocked = this.config.authorization.kind === 'controller';
    if (hashLocked) {
      if (!options.controllerSigner) tbcAmmFail('hash-locked Pool requires a Controller signer');
      assertPoolControllerPublicKey(
        this.config.authorization,
        publicKeyBytes(options.controllerSigner.publicKey)
      );
    } else if (options.controllerSigner !== undefined)
      tbcAmmFail('public Pool has no Controller signature field');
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
          option === 2 && this.config.lp.kind === 'timelocked' ? 0xfffffffe : undefined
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
    const hashLocked = this.config.authorization.kind === 'controller';
    const code = instantiatePoolCode({
      originalUTXO: TBC20Standard.encodeOriginalUtxo({
        txId: options.funding.parentTx.id,
        outputIndex: options.funding.outputIndex,
      }),
      tbcFeeScriptHash: this.feeRecipient.feeScriptHash32,
      ftTapeSize: this.tapeSize,
      authorization: this.config.authorization,
      serviceProviderTag: this.serviceProviderTag,
    });
    const poolHash = sha(code.toBuffer());
    const lp = this.makeLPCode(poolHash, Buffer.alloc(21));
    const lpIdentity = TBC20LP.getCodeIdentity(lp);
    const tape = encodePoolTape({
      ftLpPartialHash: lpIdentity.subarray(0, 32),
      ftLpCodeSize: lp.toBuffer().length,
      ftAPartialHash: this.ftIdentity.subarray(0, 32),
      ftACodeSize: this.ftCode.toBuffer().length,
      ftLpAmount: 0n,
      ftAAmount: 0n,
      tbcAmount: 0n,
      ftAContractId: this.ftGenesis.id,
      lpFeeRate: this.feePolicy.lpFeeRate,
      taxFeeRate: this.feePolicy.taxFeeRate,
      serviceProviderFeeRate: this.feePolicy.serviceProviderFeeRate,
      protocolFeeRate: this.feePolicy.protocolFeeRate,
      feeAddress: Buffer.from(this.feeRecipient.feePubKeyHash20),
      withSwapHashLock: hashLocked,
      withLpLocktime: this.config.lp.kind === 'timelocked',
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
      TBC20Standard.replaceController(this.ftCode, Buffer.concat([h160(poolHash), Buffer.from([1])])),
      replaceTbc20StandardTapeAmounts(this.ftTape, ZERO_SLOTS),
      ZERO_SLOTS
    );
    const prepared = new PreparedTBCAMMTransaction({
      inputs: [p2pkhInputPlan(options.funding)],
      outputs,
      changeAddress: options.changeAddress ?? signerAddress(options.funding),
      feePolicy: options.feePolicy,
    });
    return new PreparedTBCAMMOperation(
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
    const user = this.validateFT(options.userFT);
    const pool = this.validateFT(options.poolFT, state);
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
    const pool = this.validateFT(options.poolFT, state);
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
      this.makeLPTape(burn, this.config.lp.kind === 'timelocked' ? 0 : undefined),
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
    const pool = this.validateFT(options.poolFT, state);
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
    const user = this.validateFT(options.userFT);
    const pool = this.validateFT(options.poolFT, state);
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

  prepareTransferLP(options: TBCAMMTransferLPOptions): PreparedTBCAMMOperation {
    return this.prepareLPTransfer(options, 'transferLP');
  }
  private prepareLPTransfer(
    options: TBCAMMTransferLPOptions,
    operation: 'transferLP' | 'unlockLP'
  ): PreparedTBCAMMOperation {
    if (!Array.isArray(options.inputs) || options.inputs.length < 1 || options.inputs.length > 5)
      tbcAmmFail('LP transfer requires 1–5 LP inputs and one funding input');
    assertPoolAmount(options.amountRaw, 'amountRaw');
    if (options.amountRaw === 0n) tbcAmmFail('LP transfer amount must be positive');
    const inputs = options.inputs.map((input) => this.validateLP(input));
    if (inputs.some((input) => !input.code.identity.equals(inputs[0].code.identity)))
      tbcAmmFail('LP inputs must share one Pool and template identity');
    const locks = inputs.map((i) => i.tape.lockTime);
    const requiredLock = TBC20LP.getRequiredLockTime(locks);
    const lockTime = options.lockTime ?? requiredLock;
    const outputLockTime =
      this.config.lp.kind === 'timelocked' ? (options.outputLockTime ?? requiredLock) : undefined;
    if (this.config.lp.kind === 'plain' && options.outputLockTime !== undefined)
      tbcAmmFail('plain LP has no lockTime field');
    let remaining = options.amountRaw;
    const receiverSlots = [...ZERO_SLOTS] as bigint[];
    const changeSlots = [...ZERO_SLOTS] as bigint[];
    inputs.forEach((input, i) => {
      const used = input.tape.balance < remaining ? input.tape.balance : remaining;
      receiverSlots[i] = used;
      changeSlots[i] = input.tape.balance - used;
      remaining -= used;
    });
    if (remaining > 0n) tbcAmmFail('insufficient LP balance');
    const outputs: tbc.Transaction.Output[] = [];
    const assets: TBCAMMAssetOutput[] = [];
    this.addAsset(
      outputs,
      assets,
      'lp-transfer',
      'tbc20-lp',
      TBC20LP.replaceController(inputs[0].codeScript, ownerController(options.receiverAddress)),
      this.makeLPTape(receiverSlots, outputLockTime),
      receiverSlots
    );
    if (changeSlots.some((a) => a > 0n)) {
      const ownerHashes = inputs
        .filter((_, i) => changeSlots[i] > 0n)
        .map((i) => i.code.controller.toString('hex'));
      if (!options.lpChangeAddress && new Set(ownerHashes).size > 1)
        tbcAmmFail('multiple LP change owners require an explicit lpChangeAddress');
      const changeController = options.lpChangeAddress
        ? ownerController(options.lpChangeAddress)
        : inputs[changeSlots.findIndex((a) => a > 0n)].code.controller;
      this.addAsset(
        outputs,
        assets,
        'lp-change',
        'tbc20-lp',
        TBC20LP.replaceController(inputs[0].codeScript, changeController),
        this.makeLPTape(
          changeSlots,
          this.config.lp.kind === 'timelocked' ? requiredLock : undefined
        ),
        changeSlots
      );
    }
    const plans = options.inputs.map((input, i) =>
      this.tokenPlan(
        input,
        i,
        'tbc20-lp',
        assets,
        undefined,
        false,
        this.config.lp.kind === 'timelocked' ? 0xfffffffe : undefined
      )
    );
    plans.push(p2pkhInputPlan(options.funding));
    const prepared = new PreparedTBCAMMTransaction({
      inputs: plans,
      outputs,
      changeAddress: options.changeAddress ?? signerAddress(options.funding),
      lockTime,
      feePolicy: options.feePolicy,
    });
    return new PreparedTBCAMMOperation(
      prepared,
      {
        operation,
        inputRoles: [...options.inputs.map(() => 'lp-owner'), 'funding'],
        assetOutputs: assets,
      },
      undefined
    );
  }
  async transferLP(options: TBCAMMTransferLPOptions): Promise<TBCAMMBuildResult> {
    return this.prepareTransferLP(options).sign();
  }

  prepareUnlockLP(options: TBCAMMUnlockLPOptions): PreparedTBCAMMOperation {
    if (this.config.lp.kind !== 'timelocked')
      tbcAmmFail('unlockLP requires the timelocked LP template');
    const controller = ownerController(options.receiverAddress);
    const inputs = options.inputs.map((input) => this.validateLP(input));
    if (inputs.some((i) => !i.code.controller.equals(controller)))
      tbcAmmFail('unlockLP preserves ownership; use transferLP for another recipient');
    const amountRaw = inputs.reduce((sum, i) => sum + i.tape.balance, 0n);
    return this.prepareLPTransfer({ ...options, amountRaw, outputLockTime: 0 }, 'unlockLP');
  }
  async unlockLP(options: TBCAMMUnlockLPOptions): Promise<TBCAMMBuildResult> {
    return this.prepareUnlockLP(options).sign();
  }
}

export default TBCAMM;
