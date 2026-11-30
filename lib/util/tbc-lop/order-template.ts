import * as tbc from "tbc-lib-js";
import { modernCodeOffsets } from "./token";

type OrderKind = "orderBookBuy" | "orderBookSell";
type TokenOrderKind = "token_buy" | "token_sell";
type TemplateKind = OrderKind | TokenOrderKind;

// Generated from APC's order contracts by scripts/compile_lop.py --sdk.
const templates: Record<TemplateKind, { prefixBytes: number; lockHex: string }> =
  require("./order-templates.json");

const orderDataBytes = 114;
const tokenOrderDataBytes = 180;
const orderOffsets = new Map<number, number>();
const tokenOrderSizes = new Set<number>();

// Keep proofs for orders created by previous SDKs at their original split.
for (const prefix of [832, 960, templates.orderBookSell.prefixBytes, templates.orderBookBuy.prefixBytes]) {
  orderOffsets.set(prefix + orderDataBytes, prefix);
}
for (const prefix of [1152, templates.token_sell.prefixBytes, templates.token_buy.prefixBytes]) {
  orderOffsets.set(prefix + tokenOrderDataBytes, prefix);
  tokenOrderSizes.add(prefix + tokenOrderDataBytes);
}

export function getOrderPartialOffset(codeBytes: number): number {
  return orderOffsets.get(codeBytes) ?? 0;
}

export function isTokenOrderSize(codeBytes: number): boolean {
  return tokenOrderSizes.has(codeBytes);
}

function marker(modern: boolean): Buffer {
  return Buffer.from(modern ? "0TAPE" : "FTape", "ascii");
}

function instantiate(kind: TemplateKind, fields: Record<string, Buffer>): tbc.Script {
  const template = templates[kind];
  const hex = template.lockHex.replace(/<self\.([a-zA-Z_]+)(\d+)>/g, (_, field, width) => {
    const value = fields[field];
    if (!value || value.length !== Number(width)) throw new Error(`TBC LOP: invalid ${kind}.${field}`);
    return new tbc.Script().add(value).toHex();
  });
  if (!/^(?:[0-9a-f]{2})+$/.test(hex) || hex.length !== 2 * template.prefixBytes) {
    throw new Error(`TBC LOP: invalid compiled template for ${kind}`);
  }
  return tbc.Script.fromHex(hex);
}

export function buildOrderPrefix(kind: OrderKind, owner: string, tax: string, ftCodeSize: string): tbc.Script {
  if (!/^[0-9a-f]{4}$/i.test(ftCodeSize)) throw new Error("TBC LOP: expected a two-byte FT Code size");
  const size = Buffer.from(ftCodeSize, "hex");
  if (size[1] === 0) throw new Error("TBC LOP: FT Code size must use two minimal unsigned little-endian bytes");
  return instantiate(kind, {
    pubKeyH: new tbc.Address(owner).hashBuffer,
    tax_address: tbc.Address.fromString(tax).hashBuffer,
    ftCodeSize: size,
    tapeMarker: marker(modernCodeOffsets.has(size.readUInt16LE())),
  });
}

export function buildTokenOrderPrefix(kind: TokenOrderKind, owner: string, tax: string,
  modernA: boolean, modernB: boolean): tbc.Script {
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
