// Proves the agent loop end-to-end with a mock LLM (ground-truth actions).
// No API key required — validates snapshot→content→parse→act→verify plumbing.
import { ToyAdapter } from "../src/adapter/toyAdapter.ts";
import { runChallenge, type AskFn } from "../src/agent/loop.ts";
import { spawn } from "node:child_process";

const PORT = 4322;
const URL = `http://localhost:${PORT}`;

const server = spawn("bun", ["run", "src/captcha-server/server.ts"], {
  env: { ...process.env, CAPTCHA_PORT: String(PORT) },
  stdio: "ignore",
});

try {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${URL}/challenge`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const seed = 0xfacefeed;

  // Mock LLM: parses the goal out of the content text, looks up ground truth
  // from the server, and returns the correct clicks + verify(). Proves the
  // loop plumbing without spending tokens.
  const mockAsk: AskFn = async (_system, content) => {
    const textPart = content.find((p) => p.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    const head = textPart?.text ?? "";
    const goalLine = head.split("\n").find((l) => l.startsWith("goal:")) ?? "";
    // challengeId appears in the observation via the loop only in text logs,
    // not in user content — so derive seed from the original seed we passed.
    const ch = (await (
      await fetch(`${URL}/challenge?seed=${seed.toString(16)}`)
    ).json()) as { solution: string[] };
    const lines = ch.solution.map((k) => {
      const [r, c] = k.split(",");
      return `click(${r},${c})`;
    });
    lines.push("verify()");
    return lines.join("\n");
  };

  const adapter = new ToyAdapter({ serverUrl: URL, headless: true, maxVerifyAttempts: 3 });
  const result = await runChallenge(adapter, { seed, ask: mockAsk, maxTurns: 4 });
  await adapter.close();

  console.log("solved:", result.solved, "| reason:", result.reason);
  console.log("goal:", result.goal);
  console.log("turns:", result.turns.length);
  for (const t of result.turns) {
    console.log(
      "  actions:",
      t.actions.map((a) =>
        a.type === "click" ? `click(${a.r},${a.c})` : a.type,
      ),
    );
  }
  console.log(result.solved ? "PASS: loop solved via mock LLM" : "FAIL: loop did not solve");
  process.exit(result.solved ? 0 : 1);
} finally {
  server.kill();
}
