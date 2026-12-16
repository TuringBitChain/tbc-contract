import type { SwapFeePolicy } from '../tbc-amm/fees';
import { assertPoolAmount } from '../tbc-amm/tape';
import { tbcAmmFail } from '../tbc-amm/transaction';
import type { PoolFFTape } from './codec';

export interface PoolFFMathState extends Pick<PoolFFTape, 'ftLpAmount' | 'ftAAmount' | 'ftBAmount'> {
  readonly actualFtAAmount: bigint;
  readonly actualFtBAmount: bigint;
}

export interface TBCAMMFFAddLPAmount {
  /** Both budgets set the initial price. Subsequent deposits may specify either or both. */
  incrementFtARaw?: bigint;
  incrementFtBRaw?: bigint;
}

function positive(amount: bigint, label: string): void {
  assertPoolAmount(amount, label);
  if (!amount) tbcAmmFail(label + ' must be positive');
}

export function checkFFState(state: PoolFFMathState): PoolFFMathState {
  const { ftLpAmount, ftAAmount, ftBAmount, actualFtAAmount, actualFtBAmount } = state;
  const values = { ftLpAmount, ftAAmount, ftBAmount, actualFtAAmount, actualFtBAmount };
  for (const [name, value] of Object.entries(values)) assertPoolAmount(value, name);
  if (ftLpAmount === 0n) {
    if (Object.values(values).some((v) => v !== 0n)) tbcAmmFail('empty Pool must have zero reserves');
  } else if (!ftAAmount || !ftBAmount || actualFtAAmount < ftAAmount || actualFtBAmount < ftBAmount) {
    tbcAmmFail('actual FT reserves must cover both positive pricing reserves');
  }
  return Object.freeze(values);
}

function sqrtFloor(n: bigint): bigint {
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

export function quoteFFAddLP(state: PoolFFMathState, amount: TBCAMMFFAddLPAmount) {
  const {
    ftLpAmount: supply,
    ftAAmount,
    ftBAmount,
    actualFtAAmount,
    actualFtBAmount,
  } = checkFFState(state);
  const { incrementFtARaw: a, incrementFtBRaw: b } = amount;
  if (a !== undefined) positive(a, 'incrementFtARaw');
  if (b !== undefined) positive(b, 'incrementFtBRaw');
  let shares: bigint;
  if (supply === 0n) {
    if (a === undefined || b === undefined) tbcAmmFail('first AddLP requires both FT amounts');
    shares = sqrtFloor(a * b);
  } else {
    if (a === undefined && b === undefined) tbcAmmFail('AddLP requires an FT budget');
    const budgets: bigint[] = [];
    if (a !== undefined) budgets.push((a * supply) / actualFtAAmount);
    if (b !== undefined) budgets.push((b * supply) / actualFtBAmount);
    shares = budgets.reduce((x, y) => (x < y ? x : y));
  }
  positive(shares, 'LP increment');
  const ceil = (reserve: bigint) => (reserve * shares + supply - 1n) / supply;
  const ftAIncrementRaw = supply ? ceil(actualFtAAmount) : a!;
  const ftBIncrementRaw = supply ? ceil(actualFtBAmount) : b!;
  const ftAReserveIncrementRaw = supply ? ceil(ftAAmount) : ftAIncrementRaw;
  const ftBReserveIncrementRaw = supply ? ceil(ftBAmount) : ftBIncrementRaw;
  return {
    isFirstAddLP: supply === 0n,
    ftLpIncrementRaw: shares,
    ftAIncrementRaw,
    ftBIncrementRaw,
    ftAReserveIncrementRaw,
    ftBReserveIncrementRaw,
    nextState: checkFFState({
      ftLpAmount: supply + shares,
      ftAAmount: ftAAmount + ftAReserveIncrementRaw,
      ftBAmount: ftBAmount + ftBReserveIncrementRaw,
      actualFtAAmount: actualFtAAmount + ftAIncrementRaw,
      actualFtBAmount: actualFtBAmount + ftBIncrementRaw,
    }),
  };
}

export function quoteFFRemoveLP(state: PoolFFMathState, burnRaw: bigint) {
  const { ftLpAmount, ftAAmount, ftBAmount, actualFtAAmount, actualFtBAmount } = checkFFState(state);
  positive(burnRaw, 'LP burn amount');
  if (burnRaw > ftLpAmount) tbcAmmFail('LP burn amount exceeds Pool supply');
  const share = (balance: bigint) => (balance * burnRaw) / ftLpAmount;
  const ftADecrementRaw = share(actualFtAAmount);
  const ftBDecrementRaw = share(actualFtBAmount);
  if (!ftADecrementRaw && !ftBDecrementRaw) tbcAmmFail('LP burn would return no tokens');
  return {
    ftLpBurnRaw: burnRaw,
    ftADecrementRaw,
    ftBDecrementRaw,
    ftAReserveDecrementRaw: share(ftAAmount),
    ftBReserveDecrementRaw: share(ftBAmount),
    nextState: checkFFState({
      ftLpAmount: ftLpAmount - burnRaw,
      ftAAmount: ftAAmount - share(ftAAmount),
      ftBAmount: ftBAmount - share(ftBAmount),
      actualFtAAmount: actualFtAAmount - ftADecrementRaw,
      actualFtBAmount: actualFtBAmount - ftBDecrementRaw,
    }),
  };
}

/** Both directions charge in the outgoing token. No TBC change/dust rules apply to FT fees. */
export function quoteFFSwap(
  state: PoolFFMathState,
  direction: 'B_TO_A' | 'A_TO_B',
  inputRaw: bigint,
  policy: SwapFeePolicy,
  minOutRaw: bigint
) {
  const { ftLpAmount, ftAAmount, ftBAmount, actualFtAAmount, actualFtBAmount } = checkFFState(state);
  positive(inputRaw, 'Swap input');
  assertPoolAmount(minOutRaw, 'minimum FT payout');
  const bForA = direction === 'B_TO_A';
  const bookIn = bForA ? ftBAmount : ftAAmount;
  const bookOut = bForA ? ftAAmount : ftBAmount;
  if (inputRaw >= bookIn) tbcAmmFail('Swap input must be strictly below the pricing reserve');
  const grossOutRaw = (bookOut * inputRaw) / (bookIn + inputRaw);
  const totalFeeRaw = (grossOutRaw * BigInt(policy.totalFeeBps)) / 10000n;
  const lpFeeRaw = (grossOutRaw * BigInt(policy.lpFeeBps)) / 10000n;
  if (lpFeeRaw === 0n) tbcAmmFail('Swap requires a strictly positive retained LP fee after rounding');
  const serviceFeeRaw = totalFeeRaw - lpFeeRaw;
  const outputRaw = grossOutRaw - totalFeeRaw;
  if (outputRaw < minOutRaw) tbcAmmFail('FT payout is below the requested minimum');
  const paid = outputRaw + serviceFeeRaw;
  return {
    direction,
    inputRaw,
    grossOutRaw,
    outputRaw,
    fees: { totalFeeRaw, lpFeeRaw, serviceFeeRaw },
    nextState: checkFFState({
      ftLpAmount,
      ftAAmount: ftAAmount + (bForA ? -grossOutRaw : inputRaw),
      ftBAmount: ftBAmount + (bForA ? inputRaw : -grossOutRaw),
      actualFtAAmount: actualFtAAmount + (bForA ? -paid : inputRaw),
      actualFtBAmount: actualFtBAmount + (bForA ? inputRaw : -paid),
    }),
  };
}
