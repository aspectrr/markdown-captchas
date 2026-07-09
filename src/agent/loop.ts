import type { Adapter, Observation, Action } from "../adapter/types.ts";
import { parseActions } from "../adapter/types.ts";
import { buildUserContent, observationText, type ContentPart } from "../adapter/markdown.ts";
import { askModel } from "./llm.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";

export type AskFn = (system: string, content: ContentPart[]) => Promise<string>;

export interface TraceTurn {
  raw: string;
  actions: Action[];
  observation: string;
}

export interface LoopResult {
  solved: boolean;
  challengeId: string;
  goal: string;
  turns: TraceTurn[];
  reason: string;
}

export interface LoopOptions {
  seed?: number;
  maxTurns?: number;
  ask?: AskFn;
  // Fires once after the initial snapshot (carries goal, challengeId, tiles).
  onStart?: (obs: Observation) => void;
  // Fires after the model responds, before its actions are executed.
  onTurn?: (turnIndex: number, t: TraceTurn) => void;
  // Fires after each action executes, with the resulting observation.
  onAction?: (a: Action, obs: Observation) => void;
  // Pause (ms) between actions — makes headful runs watchable.
  actionDelay?: number;
}

// The core agent loop: observe → ask model → parse → act → repeat until solved
// or terminal. `ask` is injectable so the plumbing can be tested without an API
// key; production defaults to the real kimi-k2.5 client.
export async function runChallenge(
  adapter: Adapter,
  opts: LoopOptions = {},
): Promise<LoopResult> {
  const ask: AskFn = opts.ask ?? ((sys, content) => askModel(sys, content));
  const maxTurns = opts.maxTurns ?? 6;

  let obs = await adapter.start(opts.seed);
  // Last full snapshot (with tile images) — reused for vision input across
  // click turns, since clicking doesn't change the images.
  let lastTiles = obs.tiles;
  const turns: TraceTurn[] = [];
  opts.onStart?.(obs);

  for (let turn = 0; turn < maxTurns; turn++) {
    if (obs.done) break;

    const visionObs: Observation = { ...obs, tiles: lastTiles };
    const content = await buildUserContent(visionObs);
    const turnTrace: TraceTurn = { raw: "", actions: [], observation: "" };
    let raw = "";
    try {
      raw = await ask(SYSTEM_PROMPT, content);
    } catch (e) {
      // A hung/timed-out reasoning call shouldn't kill the run — record and stop.
      turnTrace.raw = `[error] ${e instanceof Error ? e.message : String(e)}`;
      turnTrace.observation = observationText(obs);
      turns.push(turnTrace);
      return {
        solved: false,
        challengeId: obs.challengeId,
        goal: obs.goal,
        turns,
        reason: "llm_error",
      };
    }
    const actions = parseActions(raw);
    turnTrace.raw = raw;
    turnTrace.actions = actions;
    opts.onTurn?.(turn, turnTrace);

    if (actions.length === 0) {
      turnTrace.observation = observationText(obs);
      turns.push(turnTrace);
      continue;
    }

    for (const a of actions) {
      obs = await adapter.act(a);
      if (a.type === "reload") lastTiles = obs.tiles;
      opts.onAction?.(a, obs);
      if (opts.actionDelay) await new Promise((r) => setTimeout(r, opts.actionDelay));
      if (obs.done) break;
    }
    turnTrace.observation = observationText(obs);
    turns.push(turnTrace);
    if (obs.done) break;
  }

  return {
    solved: obs.solved === true,
    challengeId: obs.challengeId,
    goal: obs.goal,
    turns,
    reason: obs.solved === true ? "solved" : obs.done ? "exhausted_attempts" : "max_turns",
  };
}
