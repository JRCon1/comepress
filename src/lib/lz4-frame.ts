const MAGIC = 0x184d2204;
const MAX_OUTPUT = 256 * 1024 * 1024;
const damaged = () => new Error("The LZ4 data is damaged.");

/** Expands LZ4 frames, the default compression of Feather files written by pandas and PyArrow. */
export function decodeLz4Frame(input: Uint8Array): Uint8Array {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  if (input.length < 7 || view.getUint32(0, true) !== MAGIC) throw damaged();
  const flags = view.getUint8(4);
  const hasBlockChecksum = (flags & 0x10) !== 0;
  const hasContentSize = (flags & 0x08) !== 0;
  if (flags & 0x01) throw new Error("LZ4 dictionaries are not supported.");

  let output = new Uint8Array(input.length * 4);
  let length = 0;
  const reserve = (extra: number) => {
    const needed = length + extra;
    if (needed <= output.length) return;
    if (needed > MAX_OUTPUT) throw new Error("The file expands beyond the safety limit.");
    const larger = new Uint8Array(Math.min(MAX_OUTPUT, Math.max(output.length * 2, needed)));
    larger.set(output.subarray(0, length));
    output = larger;
  };

  // Blocks may refer back to earlier blocks, so they all share one output buffer.
  const decodeBlock = (block: Uint8Array) => {
    let i = 0;
    const readLength = (nibble: number) => {
      let total = nibble;
      let byte = nibble === 15 ? 255 : 0;
      while (byte === 255) {
        byte = block[i++] ?? 0;
        total += byte;
      }
      return total;
    };
    while (i < block.length) {
      const token = block[i++] ?? 0;
      const literals = readLength(token >> 4);
      if (i + literals > block.length) throw damaged();
      reserve(literals);
      output.set(block.subarray(i, i + literals), length);
      i += literals;
      length += literals;
      if (i >= block.length) return; // The last sequence has no match.

      const distance = (block[i] ?? 0) | ((block[i + 1] ?? 0) << 8);
      i += 2;
      const match = readLength(token & 15) + 4;
      if (!distance || distance > length) throw damaged();
      reserve(match);
      for (let n = 0; n < match; n++, length++) output[length] = output[length - distance] ?? 0;
    }
  };

  let offset = hasContentSize ? 15 : 7;
  for (;;) {
    if (offset + 4 > input.length) throw damaged();
    const header = view.getUint32(offset, true);
    offset += 4;
    if (header === 0) return output.subarray(0, length);
    const size = header & 0x7fffffff;
    const block = input.subarray(offset, offset + size);
    if (block.length !== size) throw damaged();
    const isStored = header >>> 31 === 1;
    if (isStored) {
      reserve(size);
      output.set(block, length);
      length += size;
    } else {
      decodeBlock(block);
    }
    offset += size + (hasBlockChecksum ? 4 : 0);
  }
}
