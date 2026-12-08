import { device } from "@shared/device";
import type { TextElement, XpmBitmapElement } from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";

/** The name the app draws under; the device clears elements by this id. */
const APP = manifest.id;

/** Front display geometry — the full screen is the drawing area. */
const WIDTH = 72;
const HEIGHT = 16;

const DRAW_PRIORITY = 50;
const SHAKE_FRAME_MS = 70;
const SHAKE_FRAMES = 9;

/** How long the status bar stays visible after the last user action. */
const STATUS_TIMEOUT_MS = 2000;
/** Cursor blink half-period (only while user is active). */
const BLINK_MS = 400;
/**
 * First row of the dark background strip behind the status text.
 * Text at y = 15 bottom_left; strip covers rows 10–15.
 */
const STATUS_BG_Y = 10;

const LED_H = "#00E5FFFF";
const LED_V = "#FF40FFFF";

/**
 * Colour waiting to ride along with the next draw.
 *
 * `led_notification_color` fires a notification animation, so sending it on
 * every frame would blink the LED continuously. It is only queued when the
 * drawing axis changes. The firmware ignores it on a draw without elements,
 * which is why it travels with a real frame instead of being sent on its own.
 */
let pendingLed: string | null = LED_H;

interface Config {
  lineColor: string;
  showCursor: boolean;
  cursorColor: string;
  showInfo: boolean;
}

const DEFAULTS: Config = {
  lineColor: "#FFFFFF",
  showCursor: true,
  cursorColor: "#FF4040",
  showInfo: true,
};

let config: Config = DEFAULTS;

function xpmColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const m = /^#([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$/.exec(value);
  return m ? `#${m[1]}` : fallback;
}

async function loadConfig(): Promise<void> {
  try {
    const doc = await device.AppsSettingsGet({ app_id: APP });
    const v = (doc.values ?? {}) as Record<string, unknown>;
    config = {
      lineColor: xpmColor(v.line_color, DEFAULTS.lineColor),
      showCursor: v.show_cursor === undefined ? DEFAULTS.showCursor : v.show_cursor === true,
      cursorColor: xpmColor(v.cursor_color, DEFAULTS.cursorColor),
      showInfo: v.show_info === undefined ? DEFAULTS.showInfo : v.show_info === true,
    };
  } catch {
    config = DEFAULTS;
  }
}

type Axis = "h" | "v";

/** Persistent drawing: one byte per pixel, 1 = lit.  Full 72×16. */
const pixels = new Uint8Array(WIDTH * HEIGHT);

const cursor = { x: WIDTH >> 1, y: HEIGHT >> 1 };
let axis: Axis = "h";

/* ── XPM rendering cache ───────────────────────────────────────── */

/**
 * XPM2 format produced inline, without generateXpm2's per-pixel
 * validation.  The header+palette is rebuilt only when colours
 * change (config reload).  Row strings are cached and only rebuilt
 * for rows whose dirty flag is set.
 */

/** Reusable 72-char buffer — avoids per-character string concatenation. */
const rowBuf: string[] = new Array<string>(WIDTH);
/** Pre-built solid background row (72 × 'b'). */
const BG_ROW = "b".repeat(WIDTH);

/**
 * xpmParts[0]  = header + palette (4 fixed colours, never changes mid-session)
 * xpmParts[1…16] = row strings, updated incrementally
 */
const xpmParts: string[] = new Array<string>(1 + HEIGHT).fill("");
/** Per-row dirty flag: 1 = needs rebuild before next render. */
const dirtyRow = new Uint8Array(HEIGHT);
/** Cached result of xpmParts.join("\n"); rebuilt only when a row changed. */
let cachedXpm = "";

function invalidateRow(y: number): void {
  if (y >= 0 && y < HEIGHT) dirtyRow[y] = 1;
}

function invalidateAll(): void {
  dirtyRow.fill(1);
}

function invalidateStatusRows(): void {
  for (let y = STATUS_BG_Y; y < HEIGHT; y++) dirtyRow[y] = 1;
}

/**
 * Rebuild the fixed XPM2 header.  Always declares 4 palette entries
 * (unused symbols in the grid are harmless) so the header string
 * stays stable between frames.
 */
function rebuildXpmHeader(): void {
  xpmParts[0] =
    `! XPM2\n${WIDTH} ${HEIGHT} 4 1\n. c none\n# c ${config.lineColor}\no c ${config.cursorColor}\nb c #000000`;
}

/** Build one unshifted row string from pixel data + overlays. */
function buildRow(y: number, showCursor: boolean, showBg: boolean): string {
  if (showBg && y >= STATUS_BG_Y) return BG_ROW;
  const base = y * WIDTH;
  for (let x = 0; x < WIDTH; x++) {
    rowBuf[x] = pixels[base + x] === 1 ? "#" : ".";
  }
  if (showCursor && y === cursor.y) rowBuf[cursor.x] = "o";
  return rowBuf.join("");
}

/** Build one shifted row for the shake animation (infrequent). */
function buildShiftedRow(
  y: number, shiftX: number, shiftY: number,
  showCursor: boolean, showBg: boolean,
): string {
  if (showBg && y >= STATUS_BG_Y) return BG_ROW;
  for (let x = 0; x < WIDTH; x++) {
    const sx = x - shiftX;
    const sy = y - shiftY;
    let ch = ".";
    if (sx >= 0 && sx < WIDTH && sy >= 0 && sy < HEIGHT && pixels[sy * WIDTH + sx] === 1) {
      ch = "#";
    }
    if (showCursor && sx === cursor.x && sy === cursor.y) ch = "o";
    rowBuf[x] = ch;
  }
  return rowBuf.join("");
}

/** Produce the full XPM2 string, rebuilding only dirty rows. */
function screenXpm(shiftX = 0, shiftY = 0): string {
  const showCursor = config.showCursor && cursorOn;
  const showBg = statusVisible && config.showInfo;

  if (shiftX !== 0 || shiftY !== 0) {
    /* Shake animation: every row is shifted, rebuild all.
       Mark cache stale so the next normal frame rebuilds cleanly. */
    for (let y = 0; y < HEIGHT; y++) {
      xpmParts[y + 1] = buildShiftedRow(y, shiftX, shiftY, showCursor, showBg);
    }
    dirtyRow.fill(1);
    cachedXpm = xpmParts.join("\n");
    return cachedXpm;
  }

  /* Normal path: incremental. */
  let anyDirty = false;
  for (let y = 0; y < HEIGHT; y++) {
    if (dirtyRow[y]) {
      xpmParts[y + 1] = buildRow(y, showCursor, showBg);
      dirtyRow[y] = 0;
      anyDirty = true;
    }
  }
  if (anyDirty) {
    cachedXpm = xpmParts.join("\n");
  }
  return cachedXpm;
}

/* ── activity / status bar / cursor blink ──────────────────────── */

let statusVisible = false;
let activityTimer: ReturnType<typeof setTimeout> | null = null;

let cursorOn = true;
let blinkTimer: ReturnType<typeof setInterval> | null = null;

function startBlink(): void {
  if (!config.showCursor || blinkTimer !== null) return;
  cursorOn = true;
  blinkTimer = setInterval(() => {
    cursorOn = !cursorOn;
    invalidateRow(cursor.y);
    requestDraw();
  }, BLINK_MS);
}

function stopBlink(): void {
  if (blinkTimer !== null) {
    clearInterval(blinkTimer);
    blinkTimer = null;
  }
  if (!cursorOn) {
    cursorOn = true;
    invalidateRow(cursor.y);
  }
}

function onUserAction(): void {
  if (config.showInfo && !statusVisible) {
    statusVisible = true;
    invalidateStatusRows();
  }
  startBlink();

  if (activityTimer !== null) clearTimeout(activityTimer);
  activityTimer = setTimeout(() => {
    activityTimer = null;
    if (statusVisible) {
      statusVisible = false;
      invalidateStatusRows();
    }
    stopBlink();
    requestDraw();
  }, STATUS_TIMEOUT_MS);
}

/* ── frame throttle ────────────────────────────────────────────── */

let drawing = false;
let dirty = true;
let lastDrawAt = 0;
const FRAME_MS = 33;

/* ── draw + flush ──────────────────────────────────────────────── */

async function draw(shiftX = 0, shiftY = 0): Promise<void> {
  const canvas: XpmBitmapElement = {
    id: "canvas",
    type: "xpmbitmap",
    data: screenXpm(shiftX, shiftY),
    x: 0,
    y: 0,
    display: "front",
  };
  const showStatus = statusVisible && config.showInfo;
  const statusEl: TextElement = {
    id: "status",
    type: "text",
    text: showStatus ? `${axis === "h" ? "H" : "V"} ${cursor.x},${cursor.y} OK:axis` : "",
    font: "tiny",
    color: showStatus ? "#FFFFFFD0" : "#00000000",
    x: 1,
    y: 15,
    align: "bottom_left",
    display: "front",
  };
  const payload: Parameters<typeof device.DisplayDraw>[0] = {
    application_name: APP,
    priority: DRAW_PRIORITY,
    elements: [canvas, statusEl],
  };
  if (pendingLed !== null) {
    payload.led_notification_color = pendingLed;
    pendingLed = null;
  }
  await device.DisplayDraw(payload);
}

async function flush(): Promise<void> {
  if (drawing) return;
  const wait = FRAME_MS - (Date.now() - lastDrawAt);
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  if (!dirty) return;
  drawing = true;
  try {
    do {
      dirty = false;
      lastDrawAt = Date.now();
      await draw();
    } while (dirty);
  } catch (err) {
    report(err);
  } finally {
    drawing = false;
  }
}

function requestDraw(): void {
  dirty = true;
  void flush();
}

/* ── drawing primitives ────────────────────────────────────────── */

function litSegment(fromX: number, fromY: number, toX: number, toY: number): void {
  const dx = Math.sign(toX - fromX);
  const dy = Math.sign(toY - fromY);
  let x = fromX;
  let y = fromY;
  for (;;) {
    if (x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) {
      pixels[y * WIDTH + x] = 1;
      dirtyRow[y] = 1;
    }
    if (x === toX && y === toY) break;
    x += dx;
    y += dy;
  }
}

function moveCursor(delta: number): void {
  invalidateRow(cursor.y);
  const fromX = cursor.x;
  const fromY = cursor.y;
  if (axis === "h") {
    cursor.x = Math.min(WIDTH - 1, Math.max(0, cursor.x + delta));
  } else {
    cursor.y = Math.min(HEIGHT - 1, Math.max(0, cursor.y + delta));
  }
  litSegment(fromX, fromY, cursor.x, cursor.y);
  invalidateRow(cursor.y);
  onUserAction();
  requestDraw();
}

function switchAxis(): void {
  axis = axis === "h" ? "v" : "h";
  pendingLed = axis === "h" ? LED_H : LED_V;
  onUserAction();
  requestDraw();
}

/* ── shake & clear ─────────────────────────────────────────────── */

let shakeTimer: ReturnType<typeof setInterval> | null = null;

function shakeAndClear(): void {
  if (shakeTimer !== null) return;
  onUserAction();
  let frame = 0;
  shakeTimer = setInterval(() => {
    frame += 1;
    if (frame >= SHAKE_FRAMES) {
      clearInterval(shakeTimer!);
      shakeTimer = null;
      pixels.fill(0);
      cursor.x = WIDTH >> 1;
      cursor.y = HEIGHT >> 1;
      invalidateAll();
      litSegment(cursor.x, cursor.y, cursor.x, cursor.y);
      requestDraw();
      return;
    }
    const shiftX = Math.round((Math.random() * 2 - 1) * 2);
    const shiftY = Math.round((Math.random() * 2 - 1) * 2);
    void draw(shiftX, shiftY).catch(report);
  }, SHAKE_FRAME_MS);
}

/* ── lifecycle ─────────────────────────────────────────────────── */

function report(err: unknown): void {
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);
}

function cleanup(unbind: () => void): void {
  if (shakeTimer !== null) { clearInterval(shakeTimer); shakeTimer = null; }
  if (activityTimer !== null) { clearTimeout(activityTimer); activityTimer = null; }
  stopBlink();
  setTimeout(unbind, 0);
}

function main(): void {
  rebuildXpmHeader();
  invalidateAll();

  let stopped = false;

  void loadConfig().then(() => {
    rebuildXpmHeader();
    invalidateAll();
    litSegment(cursor.x, cursor.y, cursor.x, cursor.y);
    onUserAction();
    requestDraw();
  });

  const unbind = listen("input", (event) => {
    if (stopped) return;

    if (event.key === "encoder") {
      moveCursor(event.delta);
      return;
    }
    if (event.key === "ok" && event.action === "short") {
      switchAxis();
      return;
    }
    if (event.key === "start" && event.action === "long") {
      shakeAndClear();
      return;
    }
    if (event.key === "back" && event.action === "short") {
      stopped = true;
      cleanup(unbind);
    }
  });
}

main();
