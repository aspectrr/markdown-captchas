// The adapter contract. Toy captcha implements this today; a real-vendor
// adapter (reCAPTCHA test keys, hCaptcha test mode) implements the same
// surface so the agent loop is vendor-agnostic.

export type Action =
  | { type: "click"; r: number; c: number }
  | { type: "verify" }
  | { type: "reload" };

// A tile image the vision model will see. base64 is raw image bytes (no data: prefix).
export interface TileImage {
  r: number;
  c: number;
  base64: string;
  mime: string;
}

export interface Observation {
  challengeId: string;
  goal: string;
  gridSize: number;
  selection: string[]; // "r,c" currently selected
  tiles: TileImage[];
  // null until a verify() resolves it; true = passed, false = failed.
  solved: boolean | null;
  resultText: string | null; // what the page reported after verify
  attemptsRemaining: number;
  done: boolean; // terminal — no further actions useful
}

export interface Adapter {
  start(seed?: number): Promise<Observation>;
  act(action: Action): Promise<Observation>;
  close(): Promise<void>;
}

export function actionToString(a: Action): string {
  if (a.type === "click") return `click(${a.r},${a.c})`;
  if (a.type === "verify") return "verify()";
  return "reload()";
}

const CLICK = /^click\(\s*(\d+)\s*,\s*(\d+)\s*\)$/;
const VERIFY = /^verify\(\s*\)$/;
const RELOAD = /^reload\(\s*\)$/;

// Parse a free-form model reply into a list of actions. Ignores junk lines.
export function parseActions(text: string): Action[] {
  const out: Action[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let m = line.match(CLICK);
    if (m) {
      out.push({ type: "click", r: Number(m[1]), c: Number(m[2]) });
      continue;
    }
    if (VERIFY.test(line)) {
      out.push({ type: "verify" });
      continue;
    }
    if (RELOAD.test(line)) {
      out.push({ type: "reload" });
    }
  }
  return out;
}
