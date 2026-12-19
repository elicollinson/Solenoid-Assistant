import { describe, expect, test } from "bun:test";
import { newPcmCarry, upsamplePcm16 } from "./pcm";

const pcm = (...samples: number[]) => Buffer.from(new Int16Array(samples).buffer);
const read = (bytes: Buffer) => Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));

describe("upsamplePcm16", () => {
  test("doubles the rate, landing on each source sample with the midpoint before it", () => {
    const carry = newPcmCarry();
    expect(read(upsamplePcm16(pcm(0, 100, -100), 2, carry))).toEqual([0, 0, 50, 100, 0, -100]);
    expect(carry.last).toBe(-100);
  });

  test("is one continuous stream however it is chunked, odd byte counts included", () => {
    const source = pcm(...Array.from({ length: 200 }, (_, i) => Math.round(8000 * Math.sin(i / 7))));
    const whole = upsamplePcm16(source, 2, newPcmCarry());
    const carry = newPcmCarry();
    const pieces = [source.subarray(0, 31), source.subarray(31, 32), source.subarray(32, 255), source.subarray(255)];
    const joined = Buffer.concat(pieces.map((piece) => upsamplePcm16(piece, 2, carry)));
    expect(joined.equals(whole)).toBe(true);
    expect(whole.length).toBe(source.length * 2);
  });

  test("triples for 16 kHz, and leaves audio already at the target rate untouched", () => {
    expect(read(upsamplePcm16(pcm(0, 300), 3, newPcmCarry()))).toEqual([0, 0, 0, 100, 200, 300]);
    const same = pcm(1, 2, 3);
    expect(upsamplePcm16(same, 1, newPcmCarry()).equals(same)).toBe(true);
  });
});
