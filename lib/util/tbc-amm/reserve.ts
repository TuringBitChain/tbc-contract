import * as tbc from 'tbc-lib-js';
import { TBC20Standard } from '../../contract/tbc20-standard';
import { getTbc20StandardController } from '../tbc20-standard/tbc20-standard-unlock';
import { parsePoolCode } from './artifacts';

/** Locate the unique Pool-owned TBC20 Standard Code output in this Pool transaction. */
export function locatePoolFT(poolTx: tbc.Transaction): number {
  const poolCode = poolTx.outputs[0];
  if (!poolCode) throw new Error('TBC AMM: missing Pool Code at vout 0');
  const { poolCodeHash } = parsePoolCode(poolCode.script);
  const holder = Buffer.concat([tbc.crypto.Hash.sha256ripemd160(poolCodeHash), Buffer.from([1])]);
  const matches: number[] = [];
  for (const [vout, output] of poolTx.outputs.entries()) {
    if (vout < 2 || output.script?.toBuffer().length !== TBC20Standard.codeBytes) continue;
    try {
      TBC20Standard.validateCode(output.script);
    } catch {
      continue;
    }
    if (getTbc20StandardController(output.script).equals(holder)) matches.push(vout);
  }
  if (matches.length !== 1) {
    throw new Error(`TBC AMM: expected exactly one Pool FT reserve output, found ${matches.length}`);
  }
  return matches[0];
}
