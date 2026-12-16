import type { Transaction } from 'tbc-lib-js';
import type * as SDK from '../../index';
import type { TBCAMMFF } from '../../lib/contract/tbc-amm-ff';
import type { decodePoolFFTape } from '../../lib/util/tbc-amm-ff/codec';
import type { PreparedTBCAMMFFOperation } from '../../lib/util/tbc-amm-ff/types';
import type { PreparedTBCAMMOperation } from '../../lib/contract/tbc-amm';

type Public<T> = Pick<T, keyof T>;
type Surface<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R extends PreparedTBCAMMFFOperation | PreparedTBCAMMOperation ? Public<R> : R
    : T[K];
};
declare let runtime: {
  config: ConstructorParameters<typeof TBCAMMFF>;
  pool: Surface<TBCAMMFF>;
  decode: typeof decodePoolFFTape;
  fromPool: Parameters<typeof TBCAMMFF.fromPool>;
};
declare let published: {
  config: ConstructorParameters<typeof SDK.TBCAMMFF>;
  pool: Surface<SDK.TBCAMMFF>;
  decode: typeof SDK.decodePoolFFTape;
  fromPool: Parameters<typeof SDK.TBCAMMFF.fromPool>;
};
published = runtime;
runtime = published;

declare const poolTx: Transaction;
const quote: SDK.TBCAMMFFSwapQuote = published.pool.quoteSwapFTB(poolTx, 5n);
const expected: bigint = quote.nextState.actualFtBAmount;
// @ts-expect-error Raw amounts must be bigint.
published.pool.quoteSwapFTB(poolTx, 5);

const tape = published.decode(poolTx.outputs[1].script);
const ids: string[] = [tape.ftAContractId, tape.ftBContractId];
const feeAddress: Buffer = tape.feeAddress;
const flags: boolean[] = [tape.withSwapHashLock, tape.withLpLocktime, tape.withLpHashLock];
declare const signer: SDK.TBCAMMSigningIdentity;
declare const swap: SDK.TBCAMMFFSwapFTAOptions;
const hashes: readonly string[] = published.pool.readPoolState(poolTx).controllerPubKeyHashes;
const locked: SDK.TBCAMMFFConfig = {
  ...published.config[0],
  authorization: { kind: 'controller', controllerPubKeyHashes: hashes },
};
published.pool.prepareSwapFTA({ ...swap, controllerSigner: signer });
// @ts-expect-error Controller authorization requires a list of public-key hashes.
locked.authorization = { kind: 'controller' };
// @ts-expect-error The old 30-byte reserved area was replaced by typed fields.
tape.reserved;
