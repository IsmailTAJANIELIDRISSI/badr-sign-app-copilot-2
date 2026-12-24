// Rate caps — same values as the Python app's config/pacing.json
// (human_pacing.py before_action / between_items_pause):
//   • at most `maxActionsPerMinute` actions/min (average gap >= 60/N, jittered)
//   • a short thinking pause before each action + an occasional long pause
//   • 2–4 s between DUMs, and at most `maxItemsPerHour` DUMs per rolling hour
import { config } from "./config.js";
import { logAction } from "./actionLog.js";

const rnd = (min, max) => {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

const state = {
  lastActionAt: 0,
  sinceLong: 0,
  nextLong: rnd(40, 60),
  items: [], // epoch ms of DUM starts (rolling 1 h window)
  itemStarted: false,
};

/**
 * Before an action that talks to BADR (a click). Mirrors Python before_action:
 * thinking pause (0.1–0.25 s, occasionally 3–6 s) and the average-gap cap
 * (60 / maxActionsPerMinute = 1.5 s at 40/min). Always writes the action log.
 * Returns the pause applied (ms).
 */
export async function beforeAction(kind = "click", detail = "") {
  logAction(kind, detail);
  const c = config.pacing || {};
  if (!c.enabled) return 0;
  let wait = rnd(c.thinkMinMs ?? 100, c.thinkMaxMs ?? 250);
  state.sinceLong += 1;
  if (state.sinceLong >= state.nextLong) {
    wait += rnd(c.longMinMs ?? 3000, c.longMaxMs ?? 6000);
    state.sinceLong = 0;
    state.nextLong = rnd(c.longEveryMin ?? 40, c.longEveryMax ?? 60);
  }
  if (state.lastActionAt && c.maxActionsPerMinute > 0) {
    const minGap = 60000 / c.maxActionsPerMinute;
    const gap = rnd(Math.floor(minGap * 0.85), Math.ceil(minGap * 1.25));
    wait = Math.max(wait, gap - (Date.now() - state.lastActionAt));
  }
  if (wait > 0) await sleep(wait);
  state.lastActionAt = Date.now();
  return wait;
}

/**
 * Between two DUMs (Python between_items_pause): 2–4 s after the first DUM,
 * and at most `maxItemsPerHour` DUMs per rolling hour (waits until the oldest
 * start leaves the 1 h window). Returns the pause applied (ms).
 * `onHourlyWait(ms, max)` is called BEFORE an hourly-cap wait starts, so the
 * caller can say why nothing is moving.
 */
export async function betweenItems(label = "", onHourlyWait) {
  const c = config.pacing || {};
  if (!c.enabled) return 0;
  const now = Date.now();
  state.items = state.items.filter((t) => now - t <= 3600000);
  let wait = 0;
  if (state.itemStarted) {
    wait = rnd(c.betweenMinMs ?? 2000, c.betweenMaxMs ?? 4000);
    if (c.maxItemsPerHour > 0 && state.items.length >= c.maxItemsPerHour) {
      const capWait = state.items[0] + 3600000 - now;
      if (capWait > wait) {
        wait = capWait;
        onHourlyWait?.(wait, c.maxItemsPerHour);
      }
    }
    if (wait > 0) await sleep(wait);
  }
  state.itemStarted = true;
  state.items.push(Date.now());
  logAction("item", label);
  return wait;
}

/** Test helper: drop the in-memory pacing state. */
export function resetRateLimitForTests() {
  state.lastActionAt = 0;
  state.sinceLong = 0;
  state.nextLong = rnd(40, 60);
  state.items = [];
  state.itemStarted = false;
}
