import { expect, test } from "bun:test";
import { isEndRequest } from "./chat";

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
