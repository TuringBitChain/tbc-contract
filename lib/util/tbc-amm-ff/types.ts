import type * as tbc from 'tbc-lib-js';
import type {
  TBCAMMAssetInput,
  TBCAMMAssetOutput,
  TBCAMMConfig,
  TBCAMMMintOptions,
  TBCAMMPoolInput,
} from '../tbc-amm/types';
import type {
  TBCAMMInputReference,
  TBCAMMSigningIdentity,
  TBCAMMTransactionResult,
} from '../tbc-amm/transaction';
import type { PoolFFTape } from './codec';
import type {
  PoolFFMathState,
  TBCAMMFFAddLPAmount,
  quoteFFAddLP,
  quoteFFRemoveLP,
  quoteFFSwap,
} from './math';
import type { PreparedTBCAMMOperation } from '../tbc-amm/assets';

export interface TBCAMMFFConfig extends Omit<TBCAMMConfig, 'ftGenesisTx' | 'feeAddress'> {
  /** P2PKH recipient stored in Tape and checked against FeeController in Code. */
  feeAddress: string;
  ftAGenesisTx: tbc.Transaction;
  ftBGenesisTx: tbc.Transaction;
}

export interface TBCAMMFFState extends PoolFFMathState {
  tape: PoolFFTape;
  poolValue: bigint;
  feeAddress: string;
  serviceProviderTag: Buffer;
  poolCodeHash: Buffer;
  controllerPubKeyHashes: readonly string[];
  codeScript: tbc.Script;
  withLpLocktime: boolean;
  outpoint: { txId: string; outputIndex: 0 };
  snapshotHash: string;
}

export type TBCAMMFFReserveInput = Omit<TBCAMMAssetInput, 'parentTx' | 'outputIndex'> &
  Partial<TBCAMMInputReference>;

export interface TBCAMMFFOperationOptions extends TBCAMMMintOptions {
  pool: TBCAMMPoolInput;
  /** The parent transaction and reserve vouts are implicit and verified if supplied. */
  poolFTA: TBCAMMFFReserveInput;
  poolFTB: TBCAMMFFReserveInput;
  /** Required for a controller pool. One of the 1–5 members signs input 0. */
  controllerSigner?: TBCAMMSigningIdentity;
  expectedSnapshotHash?: string;
}

export interface TBCAMMFFAddLPOptions extends TBCAMMFFOperationOptions, TBCAMMFFAddLPAmount {
  userFTA: TBCAMMAssetInput;
  userFTB: TBCAMMAssetInput;
  lpReceiverAddress: string;
  lpLockTime?: number;
  minLpOutRaw?: bigint;
  maxFtAInRaw?: bigint;
  maxFtBInRaw?: bigint;
}

export interface TBCAMMFFRemoveLPOptions extends TBCAMMFFOperationOptions {
  userLP: TBCAMMAssetInput;
  burnAmountRaw: bigint;
  receiverAddress: string;
  minFtAOutRaw?: bigint;
  minFtBOutRaw?: bigint;
  lockTime?: number;
}

/** Swap names describe the token received, as in TBCAMM.swapFT. */
export interface TBCAMMFFSwapFTAOptions extends TBCAMMFFOperationOptions {
  userFTB: TBCAMMAssetInput;
  inputFtBRaw: bigint;
  minFtAOutRaw: bigint;
  receiverAddress: string;
}

export interface TBCAMMFFSwapFTBOptions extends TBCAMMFFOperationOptions {
  userFTA: TBCAMMAssetInput;
  inputFtARaw: bigint;
  minFtBOutRaw: bigint;
  receiverAddress: string;
}

export interface TBCAMMFFAssetOutput extends Omit<TBCAMMAssetOutput, 'role'> {
  role:
    | 'pool-ft-a'
    | 'pool-ft-b'
    | 'user-ft-a'
    | 'user-ft-b'
    | 'ft-a-change'
    | 'ft-b-change'
    | 'new-lp'
    | 'lp-burn'
    | 'lp-change'
    | 'ft-fee';
}

export interface TBCAMMFFLayout {
  operation: 'mint' | 'addLP' | 'removeLP' | 'swapFTA' | 'swapFTB';
  inputRoles: readonly string[];
  assetOutputs: readonly TBCAMMFFAssetOutput[];
  poolCodeVout: 0;
  serviceFeeVout?: 8;
}

export type PoolFFSnapshot = Pick<TBCAMMFFState, 'snapshotHash' | 'outpoint'>;
export type TBCAMMFFAddLPQuote = ReturnType<typeof quoteFFAddLP> & PoolFFSnapshot;
export type TBCAMMFFRemoveLPQuote = ReturnType<typeof quoteFFRemoveLP> & PoolFFSnapshot;
export type TBCAMMFFSwapQuote = ReturnType<typeof quoteFFSwap> & PoolFFSnapshot;
export type TBCAMMFFQuote = TBCAMMFFAddLPQuote | TBCAMMFFRemoveLPQuote | TBCAMMFFSwapQuote;
export type PreparedTBCAMMFFOperation = PreparedTBCAMMOperation<
  TBCAMMFFLayout,
  TBCAMMFFQuote,
  TBCAMMFFState
>;

export interface TBCAMMFFBuildResult extends TBCAMMTransactionResult {
  layout: TBCAMMFFLayout;
  nextState?: TBCAMMFFState;
  quote?: TBCAMMFFQuote;
}
export interface TBCAMMFFMintResult extends TBCAMMFFBuildResult {
  source: TBCAMMTransactionResult;
  transactions: readonly tbc.Transaction[];
}
