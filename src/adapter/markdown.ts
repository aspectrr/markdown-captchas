import sharp from "sharp";
import type { Observation, TileImage } from "./types.ts";

// Human-readable markdown of the observation — used for traces/eval logs,
// NOT fed to the model directly (the model gets buildUserContent below).
export function observationText(obs: Observation): string {
  const sel = obs.selection.length ? obs.selection.join(" ") : "(none)";
  const lines = [
    `# CAPTCHA — image_grid (${obs.gridSize}x${obs.gridSize})`,
    `challenge_id: ${obs.challengeId}`,
    `goal: Select ${obs.goal}.`,
    `selection: [${sel}]`,
    `attempts_remaining: ${obs.attemptsRemaining}`,
    obs.solved === null ? "" : obs.solved ? "result: PASSED" : `result: ${obs.resultText ?? "failed"}`,
    "",
    "tiles (row,col):",
  ];
  for (let r = 0; r < obs.gridSize; r++) {
    const row: string[] = [];
    for (let c = 0; c < obs.gridSize; c++) {
      row.push(`(${r},${c})[img]`);
    }
    lines.push(row.join("  "));
  }
  lines.push("", "actions: click(r,c) | verify() | reload()");
  return lines.join("\n");
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

// Stitch the per-tile screenshots into a single grid image (how reCAPTCHA
// actually presents it). One image instead of nine → less per-image overhead
// and lets the model reason spatially in one pass (big speed/reliability win
// for a reasoning model on photos).
async function stitchComposite(tiles: TileImage[], gridSize: number): Promise<string> {
  const cell = 168;
  const gap = 3;
  const dim = cell * gridSize + gap * (gridSize + 1);
  const layers: { input: Buffer; top: number; left: number }[] = [];
  for (const t of tiles) {
    const buf = Buffer.from(t.base64, "base64");
    const resized = await sharp(buf)
      .resize(cell, cell, { fit: "cover" })
      .jpeg({ quality: 82 })
      .toBuffer();
    layers.push({
      input: resized,
      top: gap + t.r * (cell + gap),
      left: gap + t.c * (cell + gap),
    });
  }
  const composite = await sharp({
    create: { width: dim, height: dim, channels: 3, background: "#444" },
  })
    .composite(layers)
    .jpeg({ quality: 82 })
    .toBuffer();
  return composite.toString("base64");
}

// The multimodal message body: a text scaffold, then ONE composite grid image,
// then the action prompt.
export async function buildUserContent(obs: Observation): Promise<ContentPart[]> {
  const parts: ContentPart[] = [];

  const sel = obs.selection.length ? obs.selection.join(" ") : "(none)";
  const head = [
    `# CAPTCHA — image_grid (${obs.gridSize}x${obs.gridSize})`,
    `challenge_id: ${obs.challengeId}`,
    `goal: Select ${obs.goal}.`,
    `selection: [${sel}]`,
    `attempts_remaining: ${obs.attemptsRemaining}`,
    obs.solved === false ? `last_result: ${obs.resultText ?? "incorrect"} — try again.` : "",
    "",
    "The image below is a 3x3 grid of tiles. Row 0 is the TOP, row 2 is the",
    "BOTTOM. Column 0 is the LEFT, column 2 is the RIGHT. Tile (r,c) is the",
    "tile at row r and column c, e.g. (0,0)=top-left, (2,2)=bottom-right.",
  ]
    .filter(Boolean)
    .join("\n");
  parts.push({ type: "text", text: head });

  if (obs.tiles.length > 0) {
    const compositeB64 = await stitchComposite(obs.tiles, obs.gridSize);
    parts.push({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${compositeB64}` },
    });
  }

  parts.push({
    type: "text",
    text: [
      "Identify every tile that matches the goal, toggle them on, then submit.",
      "Reply with one action per line:",
      "  click(r,c)   toggle the tile at row r, col c",
      "  verify()     submit the current selection",
      "  reload()     request a new challenge (only if the image is unreadable)",
      "Emit a click(r,c) for each matching tile, then verify().",
    ].join("\n"),
  });

  return parts;
}
