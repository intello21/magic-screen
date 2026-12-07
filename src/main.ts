import { device } from "@shared/device";
import { generateXpm2, type TextElement, type XpmBitmapElement } from "@busy-app/busy-lib";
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
 * The "tiny" font is 5 px tall and centred on its y coordinate.
 * Text at y = 13 occupies rows 11–15; one margin row above → y ≥ 10.
 */
const STATUS_BG_Y = 10;

const LED_H = "#00E5FFFF";
const LED_V = "#FF40FFFF";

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

/* ── activity / status bar / cursor blink ──────────────────────── */

/** True while the status overlay is visible (auto-hides after STATUS_TIMEOUT_MS). */
let statusVisible = false;
/** Shared timer: when it fires both the status bar hides and the cursor stops blinking. */
let activityTimer: ReturnType<typeof setTimeout> | null = null;

/** Cursor blink state — only toggles while user is active. */
let cursorOn = true;
let blinkTimer: ReturnType<typeof setInterval> | null = null;

function startBlink(): void {
  if (!config.showCursor || blinkTimer !== null) return;
  cursorOn = true;
  blinkTimer = setInterval(() => {
    cursorOn = !cursorOn;
    requestDraw();
  }, BLINK_MS);
}

function stopBlink(): void {
  if (blinkTimer !== null) {
    clearInterval(blinkTimer);
    blinkTimer = null;
  }
  cursorOn = true;
}

/** Called on every user action: shows the status bar briefly and starts the cursor blink. */
function onUserAction(): void {
  if (config.showInfo) statusVisible = true;
  startBlink();

  if (activityTimer !== null) clearTimeout(activityTimer);
  activityTimer = setTimeout(() => {
    activityTimer = null;
    statusVisible = false;
    stopBlink();
    requestDraw();
  }, STATUS_TIMEOUT_MS);
}

/* ── frame throttle ────────────────────────────────────────────── */

let drawing = false;
let dirty = true;
let lastDrawAt = 0;
const FRAME_MS = 33;

/* ── rendering ─────────────────────────────────────────────────── */

/**
 * Builds the full 72×16 XPM.  When the status bar is visible a dark
 * strip covers the bottom 6 rows (y 10–15) so the text stays readable.
 */
function screenXpm(shiftX = 0, shiftY = 0): string {
  const showCursor = config.showCursor && cursorOn;
  const showBg = statusVisible && config.showInfo;
  const rows: string[] = [];
  for (let y = 0; y < HEIGHT; y++) {
    let row = "";
    for (let x = 0; x < WIDTH; x++) {
      const sx = x - shiftX;
      const sy = y - shiftY;
      let ch = ".";
      if (sx >= 0 && sx < WIDTH && sy >= 0 && sy < HEIGHT && pixels[sy * WIDTH + sx] === 1) {
        ch = "#";
      }
      if (showCursor && sx === cursor.x && sy === cursor.y) ch = "o";
      if (showBg && y >= STATUS_BG_Y) ch = "b";
      row += ch;
    }
    rows.push(row);
  }
  const palette: Record<string, string> = { ".": "none", "#": config.lineColor };
  if (showCursor) palette.o = config.cursorColor;
  if (showBg) palette.b = "#000000";
  return generateXpm2({ palette, grid: rows });
}

/**
 * Sends the full-screen canvas and the status text to the device.
 *
 * The "status" text element is ALWAYS included in every draw call.
 * DisplayDraw keeps elements alive by id; omitting an element does
 * NOT remove it.  When the status bar should be hidden the element
 * is sent with an empty string and a transparent color so the
 * firmware replaces the old visible text with nothing.
 */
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
  await device.DisplayDraw({
    application_name: APP,
    priority: DRAW_PRIORITY,
    led_notification_color: axis === "h" ? LED_H : LED_V,
    elements: [canvas, statusEl],
  });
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
    if (x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) pixels[y * WIDTH + x] = 1;
    if (x === toX && y === toY) break;
    x += dx;
    y += dy;
  }
}

function moveCursor(delta: number): void {
  const fromX = cursor.x;
  const fromY = cursor.y;
  if (axis === "h") {
    cursor.x = Math.min(WIDTH - 1, Math.max(0, cursor.x + delta));
  } else {
    cursor.y = Math.min(HEIGHT - 1, Math.max(0, cursor.y + delta));
  }
  litSegment(fromX, fromY, cursor.x, cursor.y);
  onUserAction();
  requestDraw();
}

function switchAxis(): void {
  axis = axis === "h" ? "v" : "h";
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
  let stopped = false;

  void loadConfig().then(() => {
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
