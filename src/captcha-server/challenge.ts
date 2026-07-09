import sharp from "sharp";

export type Shape = "circle" | "triangle" | "square" | "star" | "diamond";
export type Color = "red" | "blue" | "green" | "yellow" | "purple";
export type GoalKind = "shape" | "color" | "combo";

export interface Tile {
  r: number;
  c: number;
  // shape/color only used by synthetic mode; photo tiles are {r,c} crops.
  shape?: Shape;
  color?: Color;
}

export type ChallengeMode = "shapes" | "photo";

export interface Challenge {
  id: string;
  seed: number;
  gridSize: number;
  goal: string; // human-readable prompt shown to the solver
  mode: ChallengeMode;
  goalKind?: GoalKind; // shapes mode only
  goalShape?: Shape; // shapes mode only
  goalColor?: Color; // shapes mode only
  tiles: Tile[];
  solution: string[]; // "r,c" keys of tiles matching the goal
  attemptsRemaining: number;
}

const SHAPES: Shape[] = ["circle", "triangle", "square", "star", "diamond"];
const COLORS: Color[] = ["red", "blue", "green", "yellow", "purple"];

const HEX: Record<Color, string> = {
  red: "#e74c3c",
  blue: "#3498db",
  green: "#2ecc71",
  yellow: "#f1c40f",
  purple: "#9b59b6",
};

// mulberry32 — tiny deterministic PRNG so a seed reproduces a challenge exactly.
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)] as T;
}

function shapePath(shape: Shape, fill: string, rotate: number): string {
  const cx = 100;
  const cy = 100;
  const g = (inner: string) =>
    `<g transform="rotate(${rotate} ${cx} ${cy})">${inner}</g>`;
  switch (shape) {
    case "circle":
      return g(`<circle cx="${cx}" cy="${cy}" r="42" fill="${fill}"/>`);
    case "square":
      return g(
        `<rect x="${cx - 42}" y="${cy - 42}" width="84" height="84" fill="${fill}"/>`,
      );
    case "triangle":
      return g(
        `<polygon points="${cx},${cy - 48} ${cx + 44},${cy + 34} ${cx - 44},${cy + 34}" fill="${fill}"/>`,
      );
    case "diamond":
      return g(
        `<polygon points="${cx},${cy - 50} ${cx + 50},${cy} ${cx},${cy + 50} ${cx - 50},${cy}" fill="${fill}"/>`,
      );
    case "star": {
      // 5-point star
      const pts: string[] = [];
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 48 : 20;
        const ang = (Math.PI / 5) * i - Math.PI / 2;
        pts.push(`${cx + r * Math.cos(ang)},${cy + r * Math.sin(ang)}`);
      }
      return g(`<polygon points="${pts.join(" ")}" fill="${fill}"/>`);
    }
  }
}

// Noisy background + distractor specks so the shape isn't on a flat field.
export function renderTileSvg(tile: Tile, rng: () => number): string {
  const bgHue = Math.floor(rng() * 360);
  const distractors: string[] = [];
  for (let i = 0; i < 18; i++) {
    const x = Math.floor(rng() * 200);
    const y = Math.floor(rng() * 200);
    const r = Math.floor(rng() * 4) + 1;
    const o = (rng() * 0.15).toFixed(2);
    distractors.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="#000" opacity="${o}"/>`);
  }
  const rot = Math.floor(rng() * 360);
  return `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
  <rect width="200" height="200" fill="hsl(${bgHue},18%,90%)"/>
  ${distractors.join("\n  ")}
  ${shapePath(tile.shape!, HEX[tile.color!], rot)}
</svg>`;
}

export async function renderTilePng(tile: Tile, rng: () => number): Promise<Buffer> {
  const svg = renderTileSvg(tile, rng);
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function tileMatches(
  tile: Tile,
  ch: { goalKind: GoalKind; goalShape?: Shape; goalColor?: Color },
): boolean {
  switch (ch.goalKind) {
    case "shape":
      return tile.shape === ch.goalShape;
    case "color":
      return tile.color === ch.goalColor;
    case "combo":
      return tile.shape === ch.goalShape && tile.color === ch.goalColor;
  }
}

function describeGoal(kind: GoalKind, shape?: Shape, color?: Color): string {
  switch (kind) {
    case "shape":
      return `all tiles containing a ${shape}`;
    case "color":
      return `all ${color} tiles`;
    case "combo":
      return `all ${color} ${shape}s`;
  }
}

export function generateChallenge(seed?: number): Challenge {
  const s = seed ?? Math.floor(Math.random() * 0xffffffff);
  const rng = makeRng(s);

  for (let attempt = 0; attempt < 50; attempt++) {
    const tiles: Tile[] = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        tiles.push({ r, c, shape: pick(rng, SHAPES), color: pick(rng, COLORS) });
      }
    }

    // Pick a goal kind. Combo is rarer (harder, smaller solution sets).
    const roll = rng();
    const goalKind: GoalKind = roll < 0.45 ? "shape" : roll < 0.85 ? "color" : "combo";
    const goalShape = goalKind !== "color" ? pick(rng, SHAPES) : undefined;
    const goalColor = goalKind !== "shape" ? pick(rng, COLORS) : undefined;

    const partial: { goalKind: GoalKind; goalShape?: Shape; goalColor?: Color } = {
      goalKind,
      goalShape,
      goalColor,
    };
    const solution = tiles
      .filter((t) => tileMatches(t, partial))
      .map((t) => `${t.r},${t.c}`);

    // Need a non-trivial challenge: between 1 and 5 matching tiles.
    if (solution.length >= 1 && solution.length <= 5) {
      return {
        id: s.toString(16).padStart(8, "0"),
        seed: s,
        gridSize: 3,
        mode: "shapes",
        goal: describeGoal(goalKind, goalShape, goalColor),
        goalKind,
        goalShape,
        goalColor,
        tiles,
        solution,
        attemptsRemaining: 3,
      };
    }
  }
  // Extremely unlikely fallback.
  throw new Error("failed to generate a solvable challenge");
}

export function verifySelection(ch: Challenge, selection: string[]): {
  passed: boolean;
  reason: string;
} {
  const want = new Set(ch.solution);
  const got = new Set(selection);
  if (want.size === got.size && [...want].every((k) => got.has(k))) {
    return { passed: true, reason: "correct" };
  }
  const missed = [...want].filter((k) => !got.has(k));
  const extra = [...got].filter((k) => !want.has(k));
  const parts: string[] = [];
  if (missed.length) parts.push(`missed ${missed.join(",")}`);
  if (extra.length) parts.push(`selected wrong ${extra.join(",")}`);
  return { passed: false, reason: parts.join("; ") || "incomplete" };
}

// Re-expose for the server's per-tile rendering (deterministic from seed + position).
export function tileRng(seed: number, r: number, c: number): () => number {
  return makeRng((seed ^ 0x9e3779b9) * (r * 3 + c + 1) >>> 0);
}
