import assert from "node:assert/strict";
import { test } from "node:test";
import { cutText, Reveal, tidyMarkdown } from "../public/js/reveal.js";

const user = (id, text, extra) => ({ id, role: "user", text, ...extra });
const reply = (id, text, extra) => ({ id, role: "assistant", text, ...extra });
const words = n => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const look = ({ shown, held }) => [shown.map(r => `${r.id}:${r.text.length}`), held.map(r => r.id)];

/** Types until the reply on turn is complete; returns how long that took and the largest single step. */
function type(reveal, from = 0) {
  let now = from, largest = 0;
  while (!reveal.done && now < from + 60_000) {
    const before = reveal.tip.n;
    reveal.step(0.016, now += 16);
    largest = Math.max(largest, reveal.tip.n - before);
  }
  return { now, largest };
}

test("an opened conversation is whole; what a reload adds plays in order from what was on screen", () => {
  const reveal = new Reveal();
  const before = [user("u1", "go"), reply("a1", "Half a", { streaming: true })];
  reveal.sync(before, true);
  assert.deepEqual(look(reveal.view(before, 0)), [["u1:2", "a1:6"], []]);

  const full = [user("u1", "go"), reply("a1", "Half a reply, now finished."), user("u2", "next"), reply("a2", words(40)), { id: "e", role: "error", text: "x" }];
  reveal.sync(full);
  assert.deepEqual(look(reveal.view(full, 0)), [["u1:2", "a1:4"], ["u2", "a2", "e"]]);
  let { now } = type(reveal);
  let view = reveal.view(full, now);
  assert.deepEqual(look(view), [["u1:2", "a1:27", "u2:4", "a2:0"], ["e"]]);
  assert.equal(view.shown[2].arrived, true);
  reveal.step(0.016, now + 100);
  assert.equal(reveal.tip.n, 0, "the reply starts a moment after its question");
  const typed = type(reveal, now);
  assert.ok(typed.largest < 20, `no jumps: ${typed.largest}`);
  view = reveal.view(full, typed.now);
  assert.deepEqual([view.held.length, view.shown.at(-1).id, reveal.tip], [0, "e", null]);
});

test("a saved copy with other ids is the same text, and earlier or unrelated records are never replayed", () => {
  const reveal = new Reveal();
  reveal.sync([user("live-u", "go"), reply("live-a", "Hello there", { streaming: true })], true);
  const saved = [user("u1", "go"), reply("think", ""), { id: "t", role: "tool" }, reply("a1", "Hello there, friend")];
  reveal.sync(saved);
  assert.deepEqual(look(reveal.view(saved.filter(r => r.text != null), 0)), [["u1:2", "think:0", "a1:5"], []]);
  assert.equal(reveal.tip.n, 11);
  const other = [user("x", "other"), reply("y", "A different conversation")];
  reveal.sync(other);
  assert.deepEqual(look(reveal.view(other, 0)), [["x:5", "y:24"], []]);
});

test("the user's own message shows at once, even while a reply is still being typed", () => {
  const reveal = new Reveal();
  reveal.sync([user("u1", "go")], true);
  const records = [user("u1", "go"), reply("a1", words(50)), user("p", "wait", { pending: true })];
  reveal.sync(records);
  assert.deepEqual(look(reveal.view(records, 0)), [["u1:2", "a1:0", "p:4"], []]);
});

test("a steady stream is trailed closely; a burst is typed, not dumped; reduced motion shows text as it comes", () => {
  const reveal = new Reveal();
  const live = reply("a", "", { streaming: true });
  reveal.sync([user("u", "go"), live], true);
  let worst = 0;
  for (let now = 0; now < 5_000; now += 16) {
    if (now % 160 === 0) live.text += "token ".repeat(8); // 300 characters a second, in chunks
    if (reveal.wake()) reveal.step(0.016, now);
    if (now > 1_000) worst = Math.max(worst, live.text.length - reveal.tip.n);
  }
  assert.ok(worst < 180, `trails by ${worst} characters`);
  live.text += words(300);
  const burst = type(reveal, 5_000);
  assert.ok(burst.largest < 25 && burst.now < 9_000, JSON.stringify(burst));
  live.text += words(300);
  reveal.instant = true;
  reveal.wake();
  reveal.step(0.016, 9_000);
  assert.equal(reveal.done, true);
});

test("half-typed markdown is not shown as symbols", () => {
  const tidy = { "One\n\n- ": "One\n\n", "One\n\n2.": "One\n\n", "a **bold": "a **bold**", "a **": "a ", "run `npm": "run `npm`", "a **b** c": "a **b** c", "```js\n- ": "```js\n- ", "5 - ": "5 - " };
  for (const [text, expected] of Object.entries(tidy)) assert.equal(tidyMarkdown(text), expected, text);
});

test("text is cut at words, but long unbroken text still moves", () => {
  assert.equal(cutText("one two three", 9), "one two");
  assert.equal(cutText("one two", 7), "one two");
  assert.equal(cutText("a".repeat(100), 50).length, 50);
  assert.equal(cutText("😀😀", 1), "");
});
