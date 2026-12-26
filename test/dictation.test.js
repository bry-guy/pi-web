import assert from "node:assert/strict";
import { test } from "node:test";
import { Dictation, insertSpoken, speechRecognizer } from "../public/js/dictation.js";

class FakeRecognizer {
  start() { this.started = true; }
  stop() { this.stopped = true; }
  abort() { this.aborted = true; }
}
const heard = (...parts) => ({ results: parts.map(transcript => [{ transcript }]) });

function setup() {
  const log = { text: [], states: [], problems: [] };
  const dictation = new Dictation(FakeRecognizer, { lang: "en-US", onText: t => log.text.push(t), onState: s => log.states.push(s), onProblem: p => log.problems.push(p) });
  return { dictation, log };
}

test("only Apple's recognizer is used", () => {
  const view = (vendor, extra = {}) => ({ webkitSpeechRecognition: FakeRecognizer, navigator: { vendor }, isSecureContext: true, ...extra });
  assert.equal(speechRecognizer(view("Apple Computer, Inc.")), FakeRecognizer);
  assert.equal(speechRecognizer(view("Google Inc.")), null);
  assert.equal(speechRecognizer(view("Apple Computer, Inc.", { isSecureContext: false })), null);
  assert.equal(speechRecognizer({ navigator: { vendor: "Apple Computer, Inc." } }), null);
});

test("spoken words go in at the cursor without running into the text around them", () => {
  assert.deepEqual(insertSpoken("Check", " the  pods ", "now"), { text: "Check the pods now", caret: 14 });
  assert.deepEqual(insertSpoken("", "Hi", ""), { text: "Hi", caret: 2 });
  assert.deepEqual(insertSpoken("a", " ", "b"), { text: "ab", caret: 1 });
});

test("stopping keeps the last words; cancelling drops whatever comes later", () => {
  const { dictation, log } = setup();
  dictation.start();
  const first = dictation.active;
  assert.equal(first.continuous && first.interimResults && first.lang, "en-US");
  first.onresult(heard("list", " the pods"));
  dictation.stop();
  first.onresult(heard("list", " the pods", "please"));
  first.onend();
  assert.deepEqual(log.text, ["list the pods", "list the pods please"]);
  assert.deepEqual(log.states, [true, false]);

  dictation.start();
  const second = dictation.active;
  dictation.cancel();
  assert.equal(second.aborted, true);
  second.onresult(heard("late"));
  second.onend();
  assert.equal(log.text.length, 2);
  assert.deepEqual(log.states, [true, false, true, false]);
});

test("a refusal says what to do, and silence says nothing", () => {
  const { dictation, log } = setup();
  dictation.start();
  dictation.active.onerror({ error: "no-speech" });
  dictation.active.onerror({ error: "service-not-allowed" });
  dictation.active.onend();
  assert.equal(log.problems.length, 1);
  assert.match(log.problems[0], /Enable Dictation/);
  assert.equal(dictation.listening, false);
});
