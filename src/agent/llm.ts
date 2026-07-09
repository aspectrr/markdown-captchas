import OpenAI from "openai";
import type { ContentPart } from "../adapter/markdown.ts";
import { parseActions, type Action } from "../adapter/types.ts";

export const MODEL_ID = process.env.MODEL_ID ?? "moonshotai/kimi-k2.5";
const BASE_URL = process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";

// Reasoning effort: OFF by default. Many cheap vision models (e.g. gemma-3)
// aren't reasoning models and will reject the param entirely; reasoning models
// (kimi, gemma-4) ignore it or use it to slow themselves down. Set
// REASONING_EFFORT=low|medium|high only when you actually want chain-of-thought.
type Effort = "low" | "medium" | "high";
const REASONING_EFFORT = process.env.REASONING_EFFORT as Effort | undefined;
// Structured JSON output: guarantees well-formed actions. Disable to fall back
// to free-text + regex parsing (USE_STRUCTURED=false).
const USE_STRUCTURED = process.env.USE_STRUCTURED !== "false";

export function getApiKey(): string | undefined {
  return process.env.OPENROUTER_API_KEY;
}

export function assertApiKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new Error(
      "OPENROUTER_API_KEY is not set. Create a .env file with:\n  OPENROUTER_API_KEY=sk-or-v1-...\nGet one at https://openrouter.ai/keys",
    );
  }
  return key;
}

let client: OpenAI | null = null;
export function getClient(): OpenAI {
  if (client) return client;
  client = new OpenAI({
    baseURL: BASE_URL,
    apiKey: assertApiKey(),
    defaultHeaders: { "X-Title": "markdown-captchas" },
  });
  return client;
}

export interface AskOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

// JSON schema the model must satisfy under structured output. We then
// re-serialize to the text grammar parseActions already understands, so the
// loop and the mock LLM need no changes.
const ACTION_SCHEMA = {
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
} as const;

function actionsToGrammar(actions: Action[]): string {
  return actions
    .map((a) => (a.type === "click" ? `click(${a.r},${a.c})` : `${a.type}()`))
    .join("\n");
}

// Defensive parse — never throws; bad items are dropped, not fatal.
function coerceActions(raw: unknown): Action[] {
  if (!raw || typeof raw !== "object") return [];
  const arr = (raw as { actions?: unknown }).actions;
  if (!Array.isArray(arr)) return [];
  const out: Action[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const t = (item as { type?: unknown }).type;
    if (t === "verify") {
      out.push({ type: "verify" });
    } else if (t === "reload") {
      out.push({ type: "reload" });
    } else if (t === "click") {
      const r = (item as { r?: unknown }).r;
      const c = (item as { c?: unknown }).c;
      if (typeof r === "number" && typeof c === "number") {
        out.push({ type: "click", r, c });
      }
    }
  }
  return out;
}

interface RawResult {
  actions: Action[];
  finishReason: string | null;
}

async function callOnce(
  c: OpenAI,
  system: string,
  content: ContentPart[],
  opts: AskOptions,
): Promise<RawResult> {
  const body: Record<string, unknown> = {
    model: MODEL_ID,
    temperature: opts.temperature ?? 0.2,
    messages: [
      { role: "system", content: system },
      { role: "user", content },
    ],
  };
  // No artificial token cap — let the provider/model use their default so a
  // reasoning model can't starve the answer and a fast model isn't truncated.
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  // Only send reasoning config for models that actually support it, and only
  // when the operator opts in (default: off).
  if (REASONING_EFFORT) {
    body.reasoning = { effort: REASONING_EFFORT, exclude: true };
  }
  if (USE_STRUCTURED) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "captcha_actions", strict: true, schema: ACTION_SCHEMA },
    };
  }

  const res = await c.chat.completions.create(
    body as never,
    { timeout: opts.timeoutMs ?? 120_000 },
  );
  const choice = res.choices[0];
  const msgContent = choice?.message?.content ?? "";
  const finishReason = (choice?.finish_reason as string | null) ?? null;

  // Try structured JSON first; if the routed provider ignored response_format
  // and returned plain text (or the JSON was malformed), fall back to the
  // regex grammar so a flaky provider route can't produce an empty turn.
  let actions: Action[] = [];
  if (USE_STRUCTURED && msgContent) {
    try {
      actions = coerceActions(JSON.parse(msgContent));
    } catch {
      actions = [];
    }
  }
  if (!actions.length) actions = parseActions(msgContent);
  return { actions, finishReason };
}

// Send the system prompt + multimodal user content to the vision model and
// return the model's actions re-serialized to the text grammar.
export async function askModel(
  system: string,
  userContent: ContentPart[],
  opts: AskOptions = {},
): Promise<string> {
  const c = getClient();
  const res = await callOnce(c, system, userContent, opts);

  // Safety net: if the model returned no parseable actions, retry once before
  // handing the loop an empty turn (cheaper than burning a whole challenge).
  if (res.actions.length === 0) {
    const retry = await callOnce(c, system, userContent, opts);
    if (retry.actions.length) return actionsToGrammar(retry.actions);
  }

  return actionsToGrammar(res.actions);
}
