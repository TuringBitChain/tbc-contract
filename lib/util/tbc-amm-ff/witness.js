"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildFFUnlockScript = buildFFUnlockScript;
const witness_1 = require("../tbc-amm/witness");
const transaction_1 = require("../tbc-amm/transaction");
const leafCounts = { 1: 96, 2: 94, 3: 88, 4: 88 };
/** The active ABI is ordered by field, even when only the second change pair exists. */
function buildFFUnlockScript(options, assets) {
    const { tx, preTx, option } = options;
    const reserveVin = option === 1 ? 3 : 2;
    for (const [i, vout] of [2, 4].entries()) {
        const input = tx.inputs[reserveVin + i];
        if (!input || input.prevTxId.toString('hex') !== preTx.id || input.outputIndex !== vout)
            (0, transaction_1.tbcAmmFail)('FT reserves must spend the current Pool parent at vout 2 and 4');
    }
    return (0, witness_1.serializePoolWitness)(options, option === 1 ? 5 : 4, leafCounts[option], () => {
        const leaves = (0, witness_1.poolOutputLeaves)(tx);
        let nextVout = 2;
        function pair(role, optional = false) {
            const asset = assets.find((a) => a.role === role);
            if (!asset && !optional)
                (0, transaction_1.tbcAmmFail)('missing output ' + role);
            if (asset) {
                if (asset.codeVout !== nextVout || asset.tapeVout !== nextVout + 1)
                    (0, transaction_1.tbcAmmFail)('out of order FT output ' + role);
                nextVout += 2;
            }
            leaves.push(...(0, witness_1.pairLeaves)(tx, asset?.codeVout));
        }
        pair('pool-ft-a');
        pair('pool-ft-b');
        if (option === 1) {
            pair('new-lp');
            pair('ft-a-change', true);
            pair('ft-b-change', true);
        }
        else if (option === 2) {
            pair('user-ft-a');
            pair('user-ft-b');
            pair('lp-burn');
            pair('lp-change', true);
        }
        else {
            pair(option === 3 ? 'user-ft-a' : 'user-ft-b');
            pair('ft-fee');
            pair(option === 3 ? 'ft-b-change' : 'ft-a-change', true);
        }
        if (tx.outputs.length !== nextVout &&
            (tx.outputs.length !== nextVout + 1 || !tx.outputs[nextVout].script.isPublicKeyHashOut()))
            (0, transaction_1.tbcAmmFail)('unexpected FT/FT output after asset pairs');
        leaves.push(...(0, witness_1.outputLeaves)(tx, tx.outputs.length > nextVout ? nextVout : undefined));
        return leaves;
    }, [3, 5]);
}
