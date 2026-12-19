import { expect, test } from "bun:test";
import { isEndRequest, satelliteCapture } from "./chat";

test("a short spoken request to end the session is recognised without the model", () => {
  for (const heard of [
    "Goodbye.",
    "good bye",
    "Hey Rocky, end the conversation.",
    "OK, stop listening",
    "End this session please",
  ]) {
    expect([heard, isEndRequest(heard)]).toEqual([heard, true]);
  }
  for (const heard of [
    "",
    "What's on my calendar?",
    "Move it to the last workflow.",
    "Tell Sam I said goodbye when you answer his email about the trip tomorrow",
  ]) {
    expect([heard, isEndRequest(heard)]).toEqual([heard, false]);
  }
});

test("the satellite capture keeps a session's mic audio only while switched on, and serves it as a WAV", () => {
  satelliteCapture.on = false;
  satelliteCapture.begin("off");
  satelliteCapture.add(new Uint8Array([1, 0, 2, 0]));
  expect(satelliteCapture.wav()).toBeNull();

  try {
    satelliteCapture.on = true;
    satelliteCapture.begin("conversation-1");
    const frame = new Uint8Array([1, 0, 2, 0]);
    satelliteCapture.add(frame);
    frame[0] = 9; // the socket reuses its buffer
    satelliteCapture.add(new Uint8Array([3, 0]));

    const wav = satelliteCapture.wav()!;
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect([wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)]).toEqual([1, 16_000, 16]);
    expect(wav.readUInt32LE(40)).toBe(6);
    expect([...wav.subarray(44)]).toEqual([1, 0, 2, 0, 3, 0]);

    // A new session replaces the last one's audio.
    satelliteCapture.begin("conversation-2");
    expect(satelliteCapture.wav()).toBeNull();
  } finally {
    satelliteCapture.on = false;
    satelliteCapture.begin();
  }
});
