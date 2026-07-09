/// <reference lib="dom" />
import { chromium, type Browser, type Page } from "playwright";
import type { Adapter, Observation, TileImage, Action } from "./types.ts";

export interface ToyAdapterOptions {
  serverUrl: string;
  headless?: boolean;
  maxVerifyAttempts?: number;
  /** A shared browser to reuse across adapters. When provided, the adapter does
   *  NOT own it (won't close it) — the caller manages its lifetime. Omit to
   *  have the adapter launch and own a fresh browser each run. */
  browser?: Browser;
}

interface PageChallenge {
  id: string;
  goal: string;
  gridSize: number;
  tiles: { r: number; c: number }[];
}

interface VerifyResult {
  passed: boolean;
  reason: string;
}

// The captcha page injects these at runtime; declare them on Window so the
// browser-context callbacks below type-check.
declare global {
  interface Window {
    cur: PageChallenge | null;
    lastResult: VerifyResult | null;
  }
}

export class ToyAdapter implements Adapter {
  private browser: Browser | null = null;
  private ownsBrowser = false;
  private page: Page | null = null;
  private verifyCount = 0;
  private readonly maxVerify: number;
  private readonly headless: boolean;
  private readonly serverUrl: string;

  constructor(opts: ToyAdapterOptions) {
    this.serverUrl = opts.serverUrl;
    this.headless = opts.headless ?? true;
    this.maxVerify = opts.maxVerifyAttempts ?? 3;
    this.browser = opts.browser ?? null;
    // We own the browser only if we launched it (no shared one was passed in).
    this.ownsBrowser = !opts.browser;
  }

  async start(seed?: number): Promise<Observation> {
    if (!this.browser) {
      this.browser = await chromium.launch({ headless: this.headless });
      this.ownsBrowser = true;
    } else {
      this.ownsBrowser = false;
    }
    this.page = await this.browser.newPage({ viewport: { width: 560, height: 720 } });
    const url = seed
      ? `${this.serverUrl}/?seed=${seed.toString(16)}`
      : `${this.serverUrl}/`;
    await this.page.goto(url, { waitUntil: "networkidle" });
    await this.page.waitForSelector(".tile", { state: "attached" });
    await this.page.waitForFunction(() => !!window.cur && !!window.cur.tiles);
    return this.snapshot();
  }

  private async readChallenge(): Promise<PageChallenge> {
    const cur = await this.page!.evaluate(() => window.cur);
    if (!cur) throw new Error("page challenge not loaded");
    return cur;
  }

  private async readSelection(): Promise<string[]> {
    return this.page!.evaluate(() =>
      Array.from(document.querySelectorAll(".tile.sel")).map((b) => {
        const el = b as HTMLElement;
        return `${el.dataset.r},${el.dataset.c}`;
      }),
    );
  }

  private async snapshotTiles(): Promise<TileImage[]> {
    const cur = await this.readChallenge();
    const tiles: TileImage[] = [];
    for (const t of cur.tiles) {
      const loc = this.page!.locator(`.tile[data-r="${t.r}"][data-c="${t.c}"]`);
      const buf = await loc.screenshot();
      tiles.push({ r: t.r, c: t.c, base64: buf.toString("base64"), mime: "image/png" });
    }
    return tiles;
  }

  private async snapshot(solved: boolean | null = null): Promise<Observation> {
    const cur = await this.readChallenge();
    const selection = await this.readSelection();
    const tiles = await this.snapshotTiles();
    const lastResult = await this.page!.evaluate(() => window.lastResult);
    const attemptsRemaining = Math.max(0, this.maxVerify - this.verifyCount);
    const done = solved === true || attemptsRemaining <= 0;
    return {
      challengeId: cur.id,
      goal: cur.goal,
      gridSize: cur.gridSize,
      selection,
      tiles,
      solved,
      resultText: lastResult ? lastResult.reason : null,
      attemptsRemaining,
      done,
    };
  }

  async act(action: Action): Promise<Observation> {
    if (action.type === "reload") {
      const oldId = (await this.readChallenge()).id;
      await this.page!.click("#new");
      await this.page!.waitForFunction(
        (oid) => !!window.cur && window.cur.id !== oid,
        oldId,
        { timeout: 8000 },
      );
      this.verifyCount = 0;
      return this.snapshot();
    }

    if (action.type === "click") {
      await this.page!
        .locator(`.tile[data-r="${action.r}"][data-c="${action.c}"]`)
        .click();
      const cur = await this.readChallenge();
      const selection = await this.readSelection();
      const attemptsRemaining = Math.max(0, this.maxVerify - this.verifyCount);
      // Images don't change on click — caller reuses the prior full snapshot.
      return {
        challengeId: cur.id,
        goal: cur.goal,
        gridSize: cur.gridSize,
        selection,
        tiles: [],
        solved: null,
        resultText: null,
        attemptsRemaining,
        done: false,
      };
    }

    // verify
    await this.page!.click("#verify");
    await this.page!.waitForFunction(
      () => window.lastResult !== null,
      undefined,
      { timeout: 5000 },
    );
    this.verifyCount++;
    const res = (await this.page!.evaluate(() => window.lastResult))!;
    const solved = res.passed;
    const cur = await this.readChallenge();
    const selection = await this.readSelection();
    const attemptsRemaining = Math.max(0, this.maxVerify - this.verifyCount);
    return {
      challengeId: cur.id,
      goal: cur.goal,
      gridSize: cur.gridSize,
      selection,
      tiles: [],
      solved,
      resultText: res.reason,
      attemptsRemaining,
      done: solved || attemptsRemaining <= 0,
    };
  }

  async close(): Promise<void> {
    await this.page?.close();
    if (this.ownsBrowser) await this.browser?.close();
    this.page = null;
    if (this.ownsBrowser) this.browser = null;
  }
}
