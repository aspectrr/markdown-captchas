import sharp from "sharp";
import { existsSync, readFileSync } from "node:fs";
import { makeRng, type Challenge, type Tile } from "./challenge.ts";

// Builds reCAPTCHA-style 3x3 grids from real COCO photos, with ground truth
// derived from the dataset's bounding boxes. Deterministic from a seed so the
// server stays stateless and reproducible (same seed + index => same challenge).

const IMG_DIR = "data/coco/val2017";
const INDEX_PATH = "data/coco/index.json";
const GRID = 3;

interface ImageMeta {
  width: number;
  height: number;
  file_name: string;
}
type Bbox = [number, number, number, number]; // [x, y, w, h] in pixels
interface Index {
  targets: string[];
  imagesByCategory: Record<string, number[]>;
  imageMeta: Record<string, ImageMeta>;
  bboxes: Record<string, Record<string, Bbox[]>>;
}

let indexCache: Index | null = null;
function loadIndex(): Index {
  if (indexCache) return indexCache;
  if (!existsSync(INDEX_PATH)) {
    throw new Error(
      "COCO index not found at data/coco/index.json — run: bun run scripts/setup-coco.ts",
    );
  }
  indexCache = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as Index;
  return indexCache;
}

export function hasCocoData(): boolean {
  return existsSync(INDEX_PATH);
}

export function availableCategories(): string[] {
  return Object.keys(loadIndex().imagesByCategory);
}

interface ResolvedChallenge {
  cat: string;
  imgId: number;
  meta: ImageMeta;
  tiles: Tile[];
  solution: string[];
  goal: string;
}

// The deterministic core: pick category + image, cut into 3x3, label each tile
// by whether a target bbox falls in it. Retries until solution size is 1..5.
// Both generatePhotoChallenge and the tile renderer call this so they agree.
function resolveChallenge(seed: number): ResolvedChallenge {
  const idx = loadIndex();
  const rng = makeRng(seed);
  const cats = Object.keys(idx.imagesByCategory);

  for (let attempt = 0; attempt < 80; attempt++) {
    const cat = cats[Math.floor(rng() * cats.length)];
    if (!cat) continue;
    const imgs = idx.imagesByCategory[cat];
    if (!imgs || imgs.length === 0) continue;
    const imgId = imgs[Math.floor(rng() * imgs.length)];
    if (imgId === undefined) continue;
    const meta = idx.imageMeta[String(imgId)];
    if (!meta) continue;
    const boxes = idx.bboxes[String(imgId)]?.[cat] ?? [];
    const { width, height } = meta;

    const tiles: Tile[] = [];
    const solution: string[] = [];
    for (let r = 0; r < GRID; r++) {
      for (let c = 0; c < GRID; c++) {
        tiles.push({ r, c });
        const tx0 = (c * width) / GRID;
        const ty0 = (r * height) / GRID;
        const tx1 = ((c + 1) * width) / GRID;
        const ty1 = ((r + 1) * height) / GRID;
        const tileArea = (tx1 - tx0) * (ty1 - ty0);
        let match = false;
        // A tile counts as containing the object if the bbox CENTER is inside
        // it, OR the bbox covers >50% of the tile (large spanning objects).
        for (const [bx, by, bw, bh] of boxes) {
          const cx = bx + bw / 2;
          const cy = by + bh / 2;
          const centerIn = cx >= tx0 && cx < tx1 && cy >= ty0 && cy < ty1;
          const ix0 = Math.max(bx, tx0);
          const iy0 = Math.max(by, ty0);
          const ix1 = Math.min(bx + bw, tx1);
          const iy1 = Math.min(by + bh, ty1);
          const inter = ix1 > ix0 && iy1 > iy0 ? (ix1 - ix0) * (iy1 - iy0) : 0;
          if (centerIn || inter / tileArea > 0.5) {
            match = true;
            break;
          }
        }
        if (match) solution.push(`${r},${c}`);
      }
    }

    if (solution.length >= 1 && solution.length <= 5) {
      return { cat, imgId, meta, tiles, solution, goal: `all tiles containing a ${cat}` };
    }
  }
  throw new Error("failed to resolve a photo challenge (try another seed)");
}

export function generatePhotoChallenge(seed?: number): Challenge {
  const s = seed ?? Math.floor(Math.random() * 0xffffffff);
  const r = resolveChallenge(s);
  return {
    id: s.toString(16).padStart(8, "0"),
    seed: s,
    gridSize: GRID,
    mode: "photo",
    goal: r.goal,
    tiles: r.tiles,
    solution: r.solution,
    attemptsRemaining: 3,
  };
}

// Crop the (r,c) tile of the resolved image. Geometry mirrors ground-truth math.
export async function renderPhotoTile(seed: number, r: number, c: number): Promise<Buffer> {
  const { meta } = resolveChallenge(seed);
  const { width, height, file_name } = meta;
  const left = Math.round((c * width) / GRID);
  const top = Math.round((r * height) / GRID);
  const w = Math.round(((c + 1) * width) / GRID) - left;
  const h = Math.round(((r + 1) * height) / GRID) - top;
  const file = `${IMG_DIR}/${file_name}`;
  if (!existsSync(file)) throw new Error(`missing image on disk: ${file}`);
  return sharp(file).extract({ left, top, width: w, height: h }).png().toBuffer();
}
