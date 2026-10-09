"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.indexError = indexError;
exports.selectionError = selectionError;
exports.fetchUtxoRecords = fetchUtxoRecords;
function indexError(error, code) {
    return !!error && typeof error === 'object' && error.code === code;
}
/** Retains the index error code, HTTP status and request ID for callers. */
function selectionError(error, insufficient, fragmented) {
    const message = indexError(error, 'INSUFFICIENT_BALANCE') ? insufficient
        : indexError(error, 'UTXO_TOO_FRAGMENTED') ? fragmented : undefined;
    if (message)
        throw Object.assign(new Error(message), error);
    throw error;
}
/** Cursor pages are unordered. Deduplicate overlapping pages, and reject cursor cycles. */
async function fetchUtxoRecords(query, path, options = {}) {
    const { target, singlePage = false, allowNull = false } = options;
    if (target !== undefined && (typeof target !== 'bigint' || target <= 0n))
        throw new Error('Contract API: target must be a positive bigint in raw units');
    const limit = options.limit ?? (target === undefined ? 1000 : undefined);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000))
        throw new Error('Contract API: limit must be an integer from 1 to 1000');
    const all = [];
    const seen = new Set();
    const cursors = new Set();
    let cursor = '';
    for (;;) {
        const params = [];
        if (target !== undefined)
            params.push(`target=${target}`);
        if (limit !== undefined)
            params.push(`limit=${limit}`);
        if (cursor)
            params.push(`after=${encodeURIComponent(cursor)}`);
        const data = await query.data(`${path}?${params.join('&')}`);
        const records = allowNull && data.utxos === null ? [] : data.utxos;
        if (!Array.isArray(records))
            throw new Error(options.arrayError ?? 'Contract API: missing UTXO array');
        const page = new Set();
        for (const record of records) {
            const index = record?.index === undefined ? record?.vout : record.index;
            // Leave malformed records to the family-specific validators.
            const point = typeof record?.txid === 'string' && /^\d+$/.test(String(index))
                ? `${record.txid.toLowerCase()}:${BigInt(index)}` : undefined;
            if (point !== undefined) {
                if (page.has(point))
                    throw new Error('Contract API: duplicate UTXO outpoint within a page');
                page.add(point);
                if (seen.has(point))
                    continue;
                seen.add(point);
            }
            all.push(record);
        }
        if (target !== undefined)
            return all; // Older indexes may return the full list: select locally too.
        if (singlePage)
            return all.slice(0, limit);
        if (data.next_cursor === undefined || data.next_cursor === '')
            return all;
        if (typeof data.next_cursor !== 'string')
            throw new Error('Contract API: invalid next_cursor');
        cursor = data.next_cursor;
        if (cursors.has(cursor))
            throw new Error('Contract API: repeated UTXO pagination cursor');
        cursors.add(cursor);
    }
}
