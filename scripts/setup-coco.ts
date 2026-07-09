// One-time COCO setup. Downloads val2017 instance annotations (253MB zip),
// extracts only instances_val2017.json, then fetches the subset of val2017
// images that contain a target object category (so we can build real
// "select all traffic lights"-style grids with bbox ground truth).
//
//   bun run scripts/setup-coco.ts
//
// Idempotent: skips anything already on disk. Writes data/coco/index.json.
import { existsSync, mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { execSync, spawnSync } from "node:child_process";

const ROOT = "data/coco";
const ANNOT_DIR = `${ROOT}/annotations`;
const IMG_DIR = `${ROOT}/val2017`;
const INSTANCES = `${ANNOT_DIR}/instances_val2017.json`;
const INDEX = `${ROOT}/index.json`;
const ZIP = `${ROOT}/annotations_trainval2017.zip`;

// reCAPTCHA-style targets that COCO actually annotates (name must match COCO).
const TARGETS = [
  "traffic light",
  "fire hydrant",
  "stop sign",
  "car",
  "bus",
  "truck",
  "bicycle",
  "boat",
] as const;
const PER_CATEGORY_CAP = 40; // enough variety for an eval; bounds download size.

function step(msg: string) {
  console.log(`• ${msg}`);
}

// --- 1. annotations -------------------------------------------------------
if (existsSync(INSTANCES)) {
  step(`annotations already present: ${INSTANCES}`);
} else {
  step("downloading annotations_trainval2017.zip (253MB)…");
  execSync(
    `curl -L --fail --progress-bar -o "${ZIP}" ` +
      `"http://images.cocodataset.org/annotations/annotations_trainval2017.zip"`,
    { stdio: "inherit" },
  );
  step("extracting instances_val2017.json…");
  mkdirSync(ANNOT_DIR, { recursive: true });
  spawnSync("unzip", ["-o", "-j", ZIP, "annotations/instances_val2017.json", "-d", ANNOT_DIR], {
    stdio: "inherit",
  });
  if (!existsSync(INSTANCES)) throw new Error("extraction failed");
  // drop the rest of the zip to reclaim space
  spawnSync("rm", ["-f", ZIP]);
  step("removed zip");
}

// --- 2. parse -------------------------------------------------------------
step("parsing annotations…");
const coco = JSON.parse(readFileSync(INSTANCES, "utf8")) as {
  images: { id: number; width: number; height: number; file_name: string }[];
  annotations: { image_id: number; category_id: number; bbox: [number, number, number, number] }[];
  categories: { id: number; name: string }[];
};

const catIdToName = new Map<number, string>();
for (const c of coco.categories) catIdToName.set(c.id, c.name);
const nameToCatId = new Map<string, number>();
for (const c of coco.categories) nameToCatId.set(c.name, c.id);

const imageById = new Map<number, { width: number; height: number; file_name: string }>();
for (const im of coco.images) imageById.set(im.id, { width: im.width, height: im.height, file_name: im.file_name });

// category name -> image ids that contain it (dedup, sorted for determinism)
const imagesByCategory = new Map<string, number[]>();
for (const ann of coco.annotations) {
  const name = catIdToName.get(ann.category_id);
  if (!name || !(TARGETS as readonly string[]).includes(name)) continue;
  const list = imagesByCategory.get(name) ?? [];
  list.push(ann.image_id);
  imagesByCategory.set(name, list);
}

// bboxes per (imageId, categoryName) — used for ground truth at challenge time.
const bboxes: Record<string, Record<string, [number, number, number, number][]>> = {};
for (const ann of coco.annotations) {
  const name = catIdToName.get(ann.category_id);
  if (!name || !(TARGETS as readonly string[]).includes(name)) continue;
  const byImg = (bboxes[ann.image_id] ??= {});
  byImg[name] = (byImg[name] ?? []).concat([ann.bbox]);
}

// --- 3. pick + download images -------------------------------------------
const chosen = new Set<number>(); // dedup across categories
const index: {
  targets: string[];
  imagesByCategory: Record<string, number[]>;
  imageMeta: Record<string, { width: number; height: number; file_name: string }>;
  bboxes: typeof bboxes;
} = { targets: [...TARGETS], imagesByCategory: {}, imageMeta: {}, bboxes };

let downloaded = 0;
let skipped = 0;
for (const name of TARGETS) {
  const all = [...new Set(imagesByCategory.get(name) ?? [])].sort((a, b) => a - b).slice(0, PER_CATEGORY_CAP);
  index.imagesByCategory[name] = all;
  for (const id of all) {
    if (!index.imageMeta[id]) {
      const meta = imageById.get(id);
      if (meta) index.imageMeta[id] = meta;
    }
    if (chosen.has(id)) continue;
    chosen.add(id);
    const meta = imageById.get(id);
    if (!meta) continue;
    const dest = `${IMG_DIR}/${meta.file_name}`;
    if (existsSync(dest)) {
      skipped++;
      continue;
    }
    const url = `http://images.cocodataset.org/val2017/${meta.file_name}`;
    try {
      execSync(`curl -L --fail -s -o "${dest}" "${url}"`, { stdio: "ignore" });
      downloaded++;
      if (downloaded % 10 === 0) process.stdout.write(`  ${downloaded} images…\r`);
    } catch {
      // network blip — leave out; index only references downloaded ones later
    }
  }
}
console.log("");

// prune index to images we actually have on disk, so challenges never 404
for (const name of Object.keys(index.imagesByCategory)) {
  index.imagesByCategory[name] = (index.imagesByCategory[name] ?? []).filter((id) => {
    const meta = index.imageMeta[id];
    return meta && existsSync(`${IMG_DIR}/${meta.file_name}`);
  });
  if (index.imagesByCategory[name].length === 0) delete index.imagesByCategory[name];
}
index.bboxes = bboxes;

writeFileSync(INDEX, JSON.stringify(index));
const have = Object.values(index.imagesByCategory).flat();
const uniqueImages = new Set(have).size;
step(`index written: ${INDEX}`);
console.log(
  `  downloaded ${downloaded} new images (${skipped} cached), ` +
    `${uniqueImages} unique usable across ${Object.keys(index.imagesByCategory).length} categories`,
);
console.log("  per-category counts:");
for (const [name, ids] of Object.entries(index.imagesByCategory)) {
  console.log(`    ${name.padEnd(16)} ${ids.length}`);
}
