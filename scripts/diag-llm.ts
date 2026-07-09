// One-shot diagnostic: fire one real challenge, dump the full model message
// object (content + any reasoning field) so we can see what kimi actually
// returns. Run: bun run scripts/diag-llm.ts
import { ToyAdapter } from "../src/adapter/toyAdapter.ts";
import { buildUserContent } from "../src/adapter/markdown.ts";
import { getClient, MODEL_ID } from "../src/agent/llm.ts";
import { SYSTEM_PROMPT } from "../src/agent/prompt.ts";
import { spawn } from "node:child_process";

const PORT = 4330;
const URL = `http://localhost:${PORT}`;
const server = spawn("bun", ["run", "src/captcha-server/server.ts"], {
  env: { ...process.env, CAPTCHA_PORT: String(PORT) },
  stdio: "ignore",
});

try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL}/challenge`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const adapter = new ToyAdapter({ serverUrl: URL, headless: true, maxVerifyAttempts: 3 });
  const obs = await adapter.start(0x1d30d8f1); // the seed that failed
  const content = await buildUserContent({ ...obs, tiles: obs.tiles });

  const c = getClient();
  for (const max of [300, 2000]) {
    console.log(`\n=== max_tokens=${max} ===`);
    const res = await c.chat.completions.create({
      model: MODEL_ID,
      temperature: 0.2,
      max_tokens: max,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: content as never },
      ],
    } as never);
    const msg = res.choices[0]?.message as unknown as Record<string, unknown>;
    console.log("message keys:", Object.keys(msg));
    console.log("content:", JSON.stringify(msg.content));
    console.log("reasoning:", JSON.stringify(String(msg.reasoning ?? msg.reasoning_content ?? "").slice(0, 300)));
    console.log("finish_reason:", res.choices[0]?.finish_reason);
    console.log("usage:", JSON.stringify(res.usage));
  }
  await adapter.close();
} finally {
  server.kill();
}
