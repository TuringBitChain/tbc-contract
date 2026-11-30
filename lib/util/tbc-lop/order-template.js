"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.getOrderPartialOffset = getOrderPartialOffset;
exports.isTokenOrderSize = isTokenOrderSize;
exports.buildOrderPrefix = buildOrderPrefix;
exports.buildTokenOrderPrefix = buildTokenOrderPrefix;
const tbc = __importStar(require("tbc-lib-js"));
const token_1 = require("./token");
// Generated from APC's order contracts by scripts/compile_lop.py --sdk.
const templates = require("./order-templates.json");
const orderDataBytes = 114;
const tokenOrderDataBytes = 180;
const orderOffsets = new Map();
const tokenOrderSizes = new Set();
// Keep proofs for orders created by previous SDKs at their original split.
for (const prefix of [832, 960, templates.orderBookSell.prefixBytes, templates.orderBookBuy.prefixBytes]) {
    orderOffsets.set(prefix + orderDataBytes, prefix);
}
for (const prefix of [1152, templates.token_sell.prefixBytes, templates.token_buy.prefixBytes]) {
    orderOffsets.set(prefix + tokenOrderDataBytes, prefix);
    tokenOrderSizes.add(prefix + tokenOrderDataBytes);
}
function getOrderPartialOffset(codeBytes) {
    return orderOffsets.get(codeBytes) ?? 0;
}
function isTokenOrderSize(codeBytes) {
    return tokenOrderSizes.has(codeBytes);
}
function marker(modern) {
    return Buffer.from(modern ? "0TAPE" : "FTape", "ascii");
}
function instantiate(kind, fields) {
    const template = templates[kind];
    const hex = template.lockHex.replace(/<self\.([a-zA-Z_]+)(\d+)>/g, (_, field, width) => {
        const value = fields[field];
        if (!value || value.length !== Number(width))
            throw new Error(`TBC LOP: invalid ${kind}.${field}`);
        return new tbc.Script().add(value).toHex();
    });
    if (!/^(?:[0-9a-f]{2})+$/.test(hex) || hex.length !== 2 * template.prefixBytes) {
        throw new Error(`TBC LOP: invalid compiled template for ${kind}`);
    }
    return tbc.Script.fromHex(hex);
}
function buildOrderPrefix(kind, owner, tax, ftCodeSize) {
    if (!/^[0-9a-f]{4}$/i.test(ftCodeSize))
        throw new Error("TBC LOP: expected a two-byte FT Code size");
    const size = Buffer.from(ftCodeSize, "hex");
    if (size[1] === 0)
        throw new Error("TBC LOP: FT Code size must use two minimal unsigned little-endian bytes");
    return instantiate(kind, {
        pubKeyH: new tbc.Address(owner).hashBuffer,
        tax_address: tbc.Address.fromString(tax).hashBuffer,
        ftCodeSize: size,
        tapeMarker: marker(token_1.modernCodeOffsets.has(size.readUInt16LE())),
    });
}
function buildTokenOrderPrefix(kind, owner, tax, modernA, modernB) {
    const isBuy = kind === "token_buy";
    const counterpart = isBuy ? templates.token_sell : templates.token_buy;
    const size = Buffer.alloc(4);
    size.writeUInt32LE(counterpart.prefixBytes + tokenOrderDataBytes);
    return instantiate(kind, {
        publicKeyHash: new tbc.Address(owner).hashBuffer,
        tax_address: tbc.Address.fromString(tax).hashBuffer,
        [isBuy ? "sell_code_size" : "buy_code_size"]: size,
        markerA: marker(modernA),
        markerB: marker(modernB),
    });
}
