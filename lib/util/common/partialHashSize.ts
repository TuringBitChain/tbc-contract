/** Shortest unsigned little-endian Size for OP_PARTIAL_HASH. An actual zero is 00. */
export function encodePartialHashSize(length: number): Buffer {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError("Script length must be a non-negative safe integer");
  }
  const bytes: number[] = [];
  do {
    bytes.push(length % 256);
    length = Math.floor(length / 256);
  } while (length > 0);
  return Buffer.from(bytes);
}
