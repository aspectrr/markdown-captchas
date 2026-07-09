// Eval harness — the closed loop. Runs N challenges through the agent, records
// per-challenge traces, and prints a solve-rate summary.
//
//   bun run scripts/eval.ts                 # real LLM (needs OPENROUTER_API_KEY)
//   bun run scripts/eval.ts --mock          # ground-truth mock, no key needed
//   bun run scripts/eval.ts --n 20
//   bun run scripts/eval.ts --seed cafe     # single reproducible challenge
//   bun run scripts/eval.ts --headed        # show the browser
//   bun run scripts/eval.ts --verbose       # stream every turn + action live
import { ToyAdapter } from "../src/adapter/toyAdapter.ts";
import { runChallenge, type AskFn } from "../src/agent/loop.ts";
import { chromium, type Browser } from "playwright";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.CAPTCHA_PORT ?? 4319);
const URL = `http://localhost:${PORT}`;

const args = process.argv.slice(2);
const mock = args.includes("--mock");
const headed = args.includes("--headed");
const verbose = args.includes("--verbose") || args.includes("-v");
const photos = args.includes("--photos");
const nIdx = args.indexOf("--n");
const nArg = nIdx >= 0 ? args[nIdx + 1] : undefined;
const N = nArg ? Number(nArg) : 8;
const seedIdx = args.indexOf("--seed");
const seedArg = seedIdx >= 0 ? args[seedIdx + 1] : undefined;
const singleSeed = seedArg ? parseInt(seedArg, 16) : undefined;

interface CaseResult {
  seed: number;
  challengeId: string;
  goal: string;
  solved: boolean;
  reason: string;
  turns: number;
  finalSelection: string[] | null;
}

// Mock LLM: pulls challenge_id out of the content, fetches ground truth from
// the server, returns the correct clicks + verify(). Lets us validate the
// harness (and get a baseline solve rate) without spending tokens.
function makeMockAsk(): AskFn {
  return async (_system, content) => {
    const textPart = content.find((p) => p.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    const idLine = (textPart?.text ?? "")
      .split("\n")
      .find((l) => l.startsWith("challenge_id:"));
    const id = idLine?.split(":")[1]?.trim();
    if (!id) return "verify()";
    const modeQ = photos ? "&mode=photo" : "";
    const ch = (await (await fetch(`${URL}/challenge?seed=${id}${modeQ}`)).json()) as {
      solution: string[];
    };
    return [...ch.solution.map((k) => `click(${k})`), "verify()"].join("\n");
  };
}

function fmtAction(a: { type: string; r?: number; c?: number }): string {
  if (a.type === "click") return `click(${a.r},${a.c})`;
  return `${a.type}()`;
}

// Live, human-readable streaming of a single challenge run.
function makeHooks() {
  return {
    onStart: (obs: { challengeId: string; goal: string; gridSize: number }) => {
      console.log(`\n┌─ challenge ${obs.challengeId} (${obs.gridSize}x${obs.gridSize})`);
      console.log(`│  goal: ${obs.goal}`);
    },
    onTurn: (i: number, t: { raw: string; actions: { type: string; r?: number; c?: number }[] }) => {
      const acts = t.actions.map(fmtAction).join("  ");
      console.log(`│  [turn ${i + 1}] model → ${acts || "(no actions parsed)"}`);
      if (t.raw.trim() && !acts) console.log(`│          raw: ${t.raw.trim().slice(0, 120)}`);
    },
    onAction: (
      a: { type: string; r?: number; c?: number },
      obs: { solved: boolean | null; resultText: string | null; selection: string[]; attemptsRemaining: number },
    ) => {
      if (a.type === "verify") {
        const tag = obs.solved ? "✓ PASSED" : `✗ ${obs.resultText ?? "failed"}`;
        console.log(`│          verify → ${tag}`);
      } else if (a.type === "click") {
        console.log(`│          clicked ${fmtAction(a)} → sel=[${obs.selection.join(" ")}]`);
      }
    },
  };
}

async function runOne(seed: number, ask: AskFn, browser?: Browser): Promise<CaseResult> {
  const adapter = new ToyAdapter({
    serverUrl: URL,
    headless: !headed,
    maxVerifyAttempts: 3,
    browser,
  });
  try {
    const res = await runChallenge(adapter, {
      seed,
      ask,
      // Photos make the reasoning model slow + variable; cap turns so one
      // challenge is time-bounded.
      maxTurns: photos ? 3 : 6,
      actionDelay: headed ? 350 : 0,
      ...(verbose ? makeHooks() : {}),
    });
    const lastTurn = res.turns[res.turns.length - 1];
    const finalSel = lastTurn
      ? (lastTurn.observation.match(/selection: \[(.*)\]/)?.[1] ?? "")
          .split(" ")
          .filter(Boolean)
      : null;
    if (verbose) {
      console.log(`└─ ${res.solved ? "✓ SOLVED" : "✗ " + res.reason}  (${res.turns.length} turn${res.turns.length === 1 ? "" : "s"})`);
    }
    return {
      seed,
      challengeId: res.challengeId,
      goal: res.goal,
      solved: res.solved,
      reason: res.reason,
      turns: res.turns.length,
      finalSelection: finalSel,
    };
  } finally {
    await adapter.close();
  }
}

const server = spawn("bun", ["run", "src/captcha-server/server.ts"], {
  env: { ...process.env, CAPTCHA_PORT: String(PORT), CAPTCHA_MODE: photos ? "photo" : "shapes" },
  stdio: "ignore",
});

try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL}/challenge`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const ask = mock ? makeMockAsk() : undefined; // undefined → real kimi-k2.5
  const seeds =
    singleSeed !== undefined
      ? [singleSeed]
      : Array.from({ length: N }, () => Math.floor(Math.random() * 0xffffffff));

  console.log(
    `eval: ${seeds.length} challenge(s) | mode=${mock ? "mock" : "live(kimi-k2.5)"} | data=${photos ? "photo(COCO)" : "shapes"} | port=${PORT}`,
  );

  // Launch ONE browser for the whole batch and reuse it across challenges —
  // per-challenge Chromium startup (~15s) was the dominant cost once the model
  // got fast. (Mock mode doesn't need a browser, so skip it.)
  const browser = mock ? undefined : await chromium.launch({ headless: !headed });
  const results: CaseResult[] = [];
  try {
    for (let i = 0; i < seeds.length; i++) {
      const r = await runOne(seeds[i]!, ask!, browser);
      results.push(r);
      console.log(
        `  [${i + 1}/${seeds.length}] ${r.challengeId}  ${r.solved ? "✓" : "✗"}  ` +
          `(${r.reason}, ${r.turns}t)  ${r.goal}`,
      );
    }
  } finally {
    await browser?.close();
  }

  const solved = results.filter((r) => r.solved).length;
  const avgTurns =
    results.reduce((s, r) => s + r.turns, 0) / (results.length || 1);
  console.log("\n=== summary ===");
  console.log(`solved: ${solved}/${results.length}  (${((solved / results.length) * 100).toFixed(0)}%)`);
  console.log(`avg turns: ${avgTurns.toFixed(1)}`);
  const byReason = results.reduce<Record<string, number>>((m, r) => {
    m[r.reason] = (m[r.reason] ?? 0) + 1;
    return m;
  }, {});
  console.log("outcomes:", byReason);

  mkdirSync("traces", { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(
    `traces/eval-${ts}.json`,
    JSON.stringify({ mode: mock ? "mock" : "live", results }, null, 2),
  );
  console.log(`traces written: traces/eval-${ts}.json`);
} finally {
  server.kill();
}
