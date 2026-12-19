/** What one chunk of a PCM stream owes the next: its last sample, and an odd trailing byte. */
export interface PcmCarry {
  last: number | null;
  odd: number | null;
}

export const newPcmCarry = (): PcmCarry => ({ last: null, odd: null });

/**
 * Raises 16-bit little-endian mono PCM to `factor` times its sample rate by
 * linear interpolation: Gemini Live's 24 kHz to the 48 kHz an Echo's speaker
 * stream runs at. `carry` keeps the stream continuous across chunks.
 */
// ponytail: linear interpolation leaves images above the source's Nyquist
// (about -11 dB at worst for 24 kHz to 48 kHz). A half-band FIR if that is ever audible.
export function upsamplePcm16(chunk: Uint8Array, factor: number, carry: PcmCarry): Buffer {
  let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (carry.odd !== null) {
    bytes = Buffer.concat([Buffer.from([carry.odd]), bytes]);
    carry.odd = null;
  }
  if (bytes.length % 2 === 1) {
    carry.odd = bytes[bytes.length - 1]!;
    bytes = bytes.subarray(0, bytes.length - 1);
  }
  const samples = bytes.length / 2;
  if (factor <= 1 || samples === 0) return bytes;

  const out = Buffer.allocUnsafe(samples * factor * 2);
  let previous = carry.last ?? bytes.readInt16LE(0);
  for (let i = 0; i < samples; i++) {
    const current = bytes.readInt16LE(i * 2);
    for (let step = 1; step <= factor; step++) {
      const value = Math.round(previous + ((current - previous) * step) / factor);
      out.writeInt16LE(value, (i * factor + step - 1) * 2);
    }
    previous = current;
  }
  carry.last = previous;
  return out;
}
