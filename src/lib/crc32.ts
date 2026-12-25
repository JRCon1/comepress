/**
 * The CRC-32 checksum a gzip file ends with. Pieces of a file compressed by separate workers each
 * have their own checksum; combining them, as zlib does, gives the checksum of the whole.
 */

const POLYNOMIAL = 0xedb88320;

// Eight tables read eight bytes per step.
const TABLES = (() => {
  const tables = Array.from({ length: 8 }, () => new Uint32Array(256));
  const [first] = tables;
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? POLYNOMIAL ^ (c >>> 1) : c >>> 1;
    first![n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++)
    for (let t = 1; t < 8; t++) {
      const previous = tables[t - 1]![n]!;
      tables[t]![n] = (previous >>> 8) ^ first![previous & 0xff]!;
    }
  return tables as [Uint32Array, ...Uint32Array[]];
})();

/** The CRC-32 of these bytes, continuing from the checksum of those before them. */
export function crc32(bytes: Uint8Array, crc = 0): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = TABLES as Uint32Array[] as [
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
  ];
  let c = ~crc >>> 0;
  let i = 0;
  const end8 = bytes.length - (bytes.length % 8);
  for (; i < end8; i += 8) {
    const low =
      (c ^ (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24))) >>>
      0;
    c =
      t7[low & 0xff]! ^
      t6[(low >>> 8) & 0xff]! ^
      t5[(low >>> 16) & 0xff]! ^
      t4[low >>> 24]! ^
      t3[bytes[i + 4]!]! ^
      t2[bytes[i + 5]!]! ^
      t1[bytes[i + 6]!]! ^
      t0[bytes[i + 7]!]!;
  }
  for (; i < bytes.length; i++) c = t0[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

function times(matrix: Uint32Array, vector: number): number {
  let sum = 0;
  for (let i = 0; vector; i++, vector >>>= 1) if (vector & 1) sum ^= matrix[i]!;
  return sum >>> 0;
}

function square(target: Uint32Array, matrix: Uint32Array) {
  for (let n = 0; n < 32; n++) target[n] = times(matrix, matrix[n]!);
}

/** The CRC-32 of two pieces one after the other, from each one's checksum and the second's length. */
export function crc32Combine(first: number, second: number, secondLength: number): number {
  if (secondLength <= 0) return first;
  const even = new Uint32Array(32);
  const odd = new Uint32Array(32);
  // The operator for one zero bit, then for two, then four: squared once per bit of the length.
  odd[0] = POLYNOMIAL;
  for (let n = 1, row = 1; n < 32; n++, row <<= 1) odd[n] = row >>> 0;
  square(even, odd);
  square(odd, even);
  let crc = first;
  let length = secondLength;
  for (;;) {
    square(even, odd);
    if (length % 2) crc = times(even, crc);
    length = Math.floor(length / 2);
    if (!length) break;
    square(odd, even);
    if (length % 2) crc = times(odd, crc);
    length = Math.floor(length / 2);
    if (!length) break;
  }
  return (crc ^ second) >>> 0;
}
