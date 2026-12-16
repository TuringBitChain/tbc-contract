import * as tbc from 'tbc-lib-js';
import { TBC20Standard } from '../../contract/tbc20-standard';
import { TBC20LP } from '../../contract/tbc20-lp';
import { buildTbc20LpUnlockScriptWithSignature } from './tbc20-lp-unlock';
import {
  buildTbc20StandardUnlockScriptWithSignature,
  getTbc20StandardCodeIdentity,
  getTbc20StandardController,
} from '../tbc20-standard/tbc20-standard-unlock';
import type { TBC20StandardCurrentOutputGroup } from '../tbc20-standard/tbc20-standard-unlock';
import { assertPoolFtTapeSize } from './artifacts';
import { assertPoolControllerPublicKey, normalizePoolAuthorization } from './authorization';
import type { PoolAuthorization } from './authorization';
import { assertPoolAmount } from './tape';
import type { PoolTapeFields } from './tape';
import {
  addTbcAmmOutput,
  p2pkhInputPlan,
  tbcAmmFail,
  PreparedTBCAMMTransaction,
  publicKeyBytes,
  referenceOutput,
} from './transaction';
import type {
  TBCAMMInputPlan,
  TBCAMMInputReference,
  TBCAMMSignature,
  TBCAMMTransactionResult,
  TBCAMMSigningIdentity,
  TBCAMMSigningRequest,
  TBCAMMSignedInput,
} from './transaction';
import type {
  TBCAMMConfig,
  TBCAMMAssetInput,
  TBCAMMAssetOutput,
  TBCAMMBuildResult,
  TBCAMMLayout,
  TBCAMMPoolInput,
  TBCAMMState,
  TBCAMMTransferLPOptions,
  TBCAMMUnlockLPOptions,
} from './types';
import type { TBCAMMQuote } from '../../contract/tbc-amm';

const h160 = (data: Buffer): Buffer => tbc.crypto.Hash.sha256ripemd160(data);
export const ZERO_SLOTS = [0n, 0n, 0n, 0n, 0n, 0n] as const;
export const BURN_CONTROLLER = Buffer.from('759d6677091e973b9e9d99f19c68fbf43e3f05f900', 'hex');
export const slots = (entries: readonly (readonly [number, bigint])[]): bigint[] => {
  const amounts = [...ZERO_SLOTS] as bigint[];
  for (const [index, amount] of entries) {
    assertPoolAmount(amount, 'amount slot');
    amounts[index] = amount;
  }
  return amounts;
};
export const signerAddress = (input: TBCAMMSignedInput): string =>
  tbc.PublicKey.fromBuffer(publicKeyBytes(input.signer.publicKey)).toAddress().toString();
export const ownerController = (address: string): Buffer => TBC20Standard.addressController(address);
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
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyDetails(item)])) as T;
  return value;
}

type BuildResult<L, Q, S> = TBCAMMTransactionResult & { layout: L; quote?: Q; nextState?: S };

/** The two Pool variants share fee reservation, transaction snapshots and external signing. */
export class PreparedTBCAMMOperation<L = TBCAMMLayout, Q = TBCAMMQuote, S = TBCAMMState> {
  private readonly layoutValue: L;
  private readonly quoteValue: Q | undefined;
  constructor(
    private readonly prepared: PreparedTBCAMMTransaction,
    layout: L,
    quote: Q | undefined,
    private readonly readState?: (tx: tbc.Transaction) => S
  ) {
    this.layoutValue = copyDetails(layout);
    this.quoteValue = copyDetails(quote);
  }
  get layout(): L {
    return copyDetails(this.layoutValue);
  }
  get quote(): Q | undefined {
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
  private result(result: TBCAMMTransactionResult): BuildResult<L, Q, S> {
    return {
      ...result,
      layout: this.layout,
      quote: this.quote,
      nextState: this.readState?.(result.transaction),
    };
  }
  finalize(signatures: readonly TBCAMMSignature[]): BuildResult<L, Q, S> {
    return this.result(this.prepared.finalize(signatures));
  }
  async sign(): Promise<BuildResult<L, Q, S>> {
    return this.result(await this.prepared.sign());
  }
}

/** A verified TBC20 genesis pins the identity and extension of every subsequent input. */
export class AMMToken {
  readonly genesis: tbc.Transaction;
  readonly code: tbc.Script;
  readonly tape: tbc.Script;
  readonly identity: Buffer;
  readonly tapeSize: number;

  constructor(ftGenesisTx: tbc.Transaction) {
    if (!(ftGenesisTx instanceof tbc.Transaction)) tbcAmmFail('ftGenesisTx is required');
    this.genesis = cloneTransaction(ftGenesisTx);
    if (
      this.genesis.inputs.length !== 1 ||
      this.genesis.outputs.length < 2 ||
      this.genesis.outputs.length > 3
    )
      tbcAmmFail('expected canonical TBC20Standard genesis Code/Tape at vout 0/1');
    const root = { parentTx: this.genesis, outputIndex: 0 };
    this.code = referenceOutput(root).script;
    this.tape = this.genesis.outputs[1].script;
    if (this.genesis.outputs[0].satoshis !== 500 || this.genesis.outputs[1].satoshis !== 0)
      tbcAmmFail('FT genesis Code/Tape must be 500/0 sat');
    const tape = TBC20Standard.parseTape(this.tape);
    this.tapeSize = tape.size;
    TBC20Standard.validateCode(this.code, this.tapeSize);
    const input = this.genesis.inputs[0];
    const expectedCode = TBC20Standard.instantiateCode({
      originalUTXO: { txId: input.prevTxId.toString('hex'), outputIndex: input.outputIndex },
      tapeSize: this.tapeSize,
      controller: getTbc20StandardController(this.code),
    });
    if (!expectedCode.toBuffer().equals(this.code.toBuffer()))
      tbcAmmFail('FT reference is not its genesis transaction');
    if (tape.amounts[0] <= 0n || tape.amounts.slice(1).some((a) => a !== 0n))
      tbcAmmFail('invalid canonical FT genesis amounts');
    this.identity = getTbc20StandardCodeIdentity(this.code);
  }

  private read(input: TBCAMMInputReference) {
    const code = referenceOutput(input);
    const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
    if (code.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
      tbcAmmFail('FT Code/Tape must be adjacent 500/0 outputs');
    TBC20Standard.validateCode(code.script, this.tapeSize);
    const tape = TBC20Standard.parseTape(tapeOutput.script);
    if (
      tape.size !== this.tapeSize ||
      !tape.extensionData.equals(TBC20Standard.parseTape(this.tape).extensionData) ||
      !getTbc20StandardCodeIdentity(code.script).equals(this.identity)
    )
      tbcAmmFail('wrong underlying FT identity or metadata');
    const controller = getTbc20StandardController(code.script);
    return { balance: tape.balance, code: code.script, tape: tapeOutput.script, controller };
  }

  readReserve(input: TBCAMMInputReference, poolCodeHash: Buffer) {
    const asset = this.read(input);
    if (!asset.controller.equals(Buffer.concat([h160(poolCodeHash), Buffer.from([1])])))
      tbcAmmFail('pool FT owner or balance does not match Pool state');
    return asset;
  }

  validate(input: TBCAMMAssetInput, state?: Pick<TBCAMMState, 'poolCodeHash' | 'ftAAmount'>) {
    if (state) {
      const asset = this.readReserve(input, state.poolCodeHash);
      if (asset.balance !== state.ftAAmount)
        tbcAmmFail('pool FT owner or balance does not match Pool state');
      return asset;
    }
    const asset = this.read(input);
    const { controller } = asset;
    if (
      controller[20] !== 0 ||
      !controller.subarray(0, 20).equals(h160(publicKeyBytes(input.signer.publicKey)))
    ) {
      tbcAmmFail('user FT must be owned by its supplied signer');
    }
    return asset;
  }
}

/** Shared FT/LP plans. Only Pool-specific output order and witnesses belong to the subclasses. */
export abstract class AMMAssets {
  protected readonly ftA: AMMToken;
  protected readonly authorization: PoolAuthorization;
  protected readonly lp: NonNullable<TBCAMMConfig['lp']>;
  protected readonly serviceProviderTag: Buffer;
  readonly tapeSize: number;

  protected constructor(
    options: Pick<TBCAMMConfig, 'ftGenesisTx' | 'lp' | 'serviceProviderTag' | 'authorization'>
  ) {
    this.serviceProviderTag = encodeServiceProviderTag(options?.serviceProviderTag);
    this.ftA = new AMMToken(options?.ftGenesisTx);
    this.tapeSize = this.ftA.tapeSize;
    const lp = options.lp ?? { kind: 'plain' as const };
    if (lp.kind !== 'plain' && lp.kind !== 'timelocked') tbcAmmFail('unsupported LP kind');
    assertPoolFtTapeSize(this.tapeSize, lp.kind === 'timelocked');
    this.lp = Object.freeze({ kind: lp.kind });
    this.authorization = normalizePoolAuthorization(
      options.authorization === undefined ? { kind: 'public' } : options.authorization
    );
  }

  /** Both lists are canonical. Check the actual Code against the configured pool and its Tape. */
  protected validatePoolAuthorization(
    parsed: PoolAuthorization,
    tape: Pick<PoolTapeFields, 'withSwapHashLock' | 'withLpHashLock' | 'withLpLocktime'>
  ): readonly string[] {
    const locked = parsed.kind === 'controller';
    const hashes = locked ? parsed.controllerPubKeyHashes : [];
    const expected =
      this.authorization.kind === 'controller' ? this.authorization.controllerPubKeyHashes : [];
    if (
      parsed.kind !== this.authorization.kind ||
      hashes.length !== expected.length ||
      hashes.some((hash, i) => hash !== expected[i]) ||
      tape.withSwapHashLock !== locked ||
      tape.withLpHashLock !== locked ||
      tape.withLpLocktime !== (this.lp.kind === 'timelocked')
    )
      tbcAmmFail('Pool flags or authorization do not match the trusted Code profile');
    return hashes.slice();
  }

  protected validateControllerSigner(signer?: TBCAMMSigningIdentity): void {
    if (this.authorization.kind === 'controller') {
      if (!signer) tbcAmmFail('hash-locked Pool requires a Controller signer');
      assertPoolControllerPublicKey(this.authorization, publicKeyBytes(signer.publicKey));
    } else if (signer !== undefined) {
      tbcAmmFail('public Pool has no Controller signature field');
    }
  }

  protected makeLPCode(poolCodeHash: Buffer, controller: Buffer): tbc.Script {
    return TBC20LP.instantiateCode({
      poolCodeHash,
      controller,
      tapeSize: this.tapeSize,
      timelocked: this.lp.kind === 'timelocked',
    });
  }
  protected makeLPTape(amounts: readonly bigint[], lockTime?: number): tbc.Script {
    return TBC20LP.buildTape({
      amounts,
      tapeSize: this.tapeSize,
      timelocked: this.lp.kind === 'timelocked',
      lockTime,
    });
  }
  protected validateLP(
    input: TBCAMMAssetInput,
    state?: { poolCodeHash: Buffer; tape: { ftLpPartialHash: Buffer } }
  ) {
    const output = referenceOutput(input);
    const tapeOutput = input.parentTx.outputs[input.outputIndex + 1];
    if (output.satoshis !== 500 || !tapeOutput || tapeOutput.satoshis !== 0)
      tbcAmmFail('LP Code/Tape must be adjacent 500/0 outputs');
    const code = TBC20LP.validateCode(output.script, {
      tapeSize: this.tapeSize,
      timelocked: this.lp.kind === 'timelocked',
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
  protected addAsset<Role extends string>(
    outputs: tbc.Transaction.Output[],
    assets: (Omit<TBCAMMAssetOutput, 'role'> & { role: Role })[],
    role: Role,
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
    assets: readonly Pick<TBCAMMAssetOutput, 'codeVout'>[],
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
  protected tokenPlan(
    input: TBCAMMAssetInput,
    inputIndex: number,
    family: 'tbc20-standard' | 'tbc20-lp',
    assets: readonly Pick<TBCAMMAssetOutput, 'codeVout'>[],
    pool?: TBCAMMPoolInput,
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
      this.lp.kind === 'timelocked' ? (options.outputLockTime ?? requiredLock) : undefined;
    if (this.lp.kind === 'plain' && options.outputLockTime !== undefined)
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
        this.makeLPTape(changeSlots, this.lp.kind === 'timelocked' ? requiredLock : undefined),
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
        this.lp.kind === 'timelocked' ? 0xfffffffe : undefined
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
    return new PreparedTBCAMMOperation<TBCAMMLayout>(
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
    if (this.lp.kind !== 'timelocked') tbcAmmFail('unlockLP requires the timelocked LP template');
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
