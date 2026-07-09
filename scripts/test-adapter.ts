// Proves the adapter path without the LLM: feed the ground-truth solution.
import { ToyAdapter } from "../src/adapter/toyAdapter.ts";
import { spawn } from "node:child_process";

const PORT = 4321;
const URL = `http://localhost:${PORT}`;

const server = spawn("bun", ["run", "src/captcha-server/server.ts"], {
  env: { ...process.env, CAPTCHA_PORT: String(PORT) },
  stdio: "ignore",
});

try {
  // wait for server
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${URL}/challenge`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const seed = 0xcafef00d;
  const adapter = new ToyAdapter({ serverUrl: URL, headless: true, maxVerifyAttempts: 3 });
  const obs = await adapter.start(seed);
  console.log("goal:", obs.goal);
  console.log("challengeId:", obs.challengeId);
  console.log("tiles captured:", obs.tiles.length, "(first b64 len:", obs.tiles[0]?.base64.length, ")");

  // ground truth
  const ch = await (await fetch(`${URL}/challenge?seed=${seed.toString(16)}`)).json() as { solution: string[] };
  console.log("ground-truth solution:", ch.solution);

  for (const k of ch.solution) {
    const [r, c] = k.split(",").map(Number) as [number, number];
    const o = await adapter.act({ type: "click", r, c });
    console.log(`  clicked (${r},${c}) → selection`, o.selection);
  }

  const after = await adapter.act({ type: "verify" });
  console.log("solved:", after.solved, "| result:", after.resultText, "| attempts left:", after.attemptsRemaining);
  await adapter.close();
  console.log(after.solved ? "PASS: adapter solved via ground truth" : "FAIL: adapter did not solve");
  process.exit(after.solved ? 0 : 1);
} finally {
  server.kill();
}
