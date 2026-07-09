// One-shot measurement of the new askModel (reasoning=low + structured JSON).
// Reports latency, the returned action grammar, and token usage so we can see
// whether the provider actually honors low effort + structured output.
import { ToyAdapter } from "../src/adapter/toyAdapter.ts";
import { buildUserContent } from "../src/adapter/markdown.ts";
import { getClient, MODEL_ID } from "../src/agent/llm.ts";
import { SYSTEM_PROMPT } from "../src/agent/prompt.ts";
import { spawn } from "node:child_process";

const PORT = 4327;
const URL = `http://localhost:${PORT}`;
const server = spawn("bun", ["run", "src/captcha-server/server.ts"], {
  env: { ...process.env, CAPTCHA_PORT: String(PORT), CAPTCHA_MODE: "photo" },
  stdio: "ignore",
});

try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL}/challenge`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const adapter = new ToyAdapter({ serverUrl: URL, headless: true });
  const obs = await adapter.start(0x5a910dab);
  const content = await buildUserContent({ ...obs, tiles: obs.tiles });
  console.log("goal:", obs.goal);

  const c = getClient();
  const t0 = Date.now();
  const res = await c.chat.completions.create(
    {
      model: MODEL_ID,
      temperature: 0.2,
      max_tokens: 6000,
      reasoning: { effort: "low", exclude: true },
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "captcha_actions",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              actions: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    type: { type: "string", enum: ["click", "verify", "reload"] },
                    r: { type: "integer", minimum: 0, maximum: 2 },
                    c: { type: "integer", minimum: 0, maximum: 2 },
                  },
                  required: ["type"],
                },
              },
            },
            required: ["actions"],
          },
        },
      },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: content as never },
      ],
    } as never,
    { timeout: 150_000 },
  );
  const ms = Date.now() - t0;
  const ch = res.choices[0]!;
  const u = res.usage as unknown as {
    completion_tokens: number;
    prompt_tokens: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  console.log(`latency: ${(ms / 1000).toFixed(1)}s`);
  console.log("finish_reason:", ch.finish_reason);
  console.log("content:", ch.message.content);
  console.log(
    "usage: prompt=", u.prompt_tokens,
    "completion=", u.completion_tokens,
    "reasoning=", u.completion_tokens_details?.reasoning_tokens,
  );
  await adapter.close();
} finally {
  server.kill();
}
