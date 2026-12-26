// Voice to text with Apple's own speech recognition, which Safari and home-screen apps expose. Other engines send audio to
// their own cloud service, so they get no microphone here.
export function speechRecognizer(view = globalThis) {
  const Recognizer = view.SpeechRecognition || view.webkitSpeechRecognition;
  return Recognizer && /^Apple/.test(view.navigator?.vendor || "") && view.isSecureContext !== false ? Recognizer : null;
}

const PROBLEMS = {
  "not-allowed": "Allow the microphone for this site to dictate.",
  "service-not-allowed": "Dictation is off. Turn on Enable Dictation in the device's Keyboard settings.",
  "audio-capture": "No microphone is available.",
  network: "Dictation needs a network connection.",
  "language-not-supported": "Dictation does not support this device's language.",
};

/** Text spoken between `before` and `after`, spaced so words never run together. */
export function insertSpoken(before, spoken, after) {
  const words = spoken.replace(/\s+/g, " ").trim();
  if (!words) return { text: before + after, caret: before.length };
  const head = before + (before && !/\s$/.test(before) ? " " : "") + words;
  return { text: head + (after && !/^\s/.test(after) ? " " : "") + after, caret: head.length };
}

/** One recording at a time. `onText(spoken)` gets everything heard so far; `onState(listening)`; `onProblem(message)`. */
export class Dictation {
  constructor(Recognizer, { lang = "", onText, onState, onProblem }) {
    Object.assign(this, { Recognizer, lang, onText, onState, onProblem, active: null });
  }
  get listening() { return !!this.active; }

  start() {
    if (this.active) return;
    const recognizer = new this.Recognizer();
    recognizer.continuous = true;
    recognizer.interimResults = true;
    if (this.lang) recognizer.lang = this.lang;
    const current = () => this.active === recognizer;
    recognizer.onresult = e => {
      if (current()) this.onText(Array.from(e.results, result => result[0]?.transcript?.trim() || "").filter(Boolean).join(" "));
    };
    recognizer.onerror = e => {
      if (current() && e.error !== "aborted" && e.error !== "no-speech") this.onProblem(PROBLEMS[e.error] || "Dictation stopped unexpectedly.");
    };
    recognizer.onend = () => { if (current()) this.finish(); };
    this.active = recognizer;
    try { recognizer.start(); } catch {
      this.finish();
      this.onProblem("Dictation could not start. Try again.");
      return;
    }
    this.onState(true);
  }

  /** Ends the recording but still takes the last words, which arrive a moment later. */
  stop() { try { this.active?.stop(); } catch { this.finish(); } }

  /** Ends the recording now; nothing heard afterwards is used. */
  cancel() {
    const recognizer = this.active;
    if (!recognizer) return;
    this.finish();
    try { recognizer.abort(); } catch { /* already over */ }
  }
  finish() { this.active = null; this.onState(false); }
}
