// Human-like timing helpers.
//
// These do NOT disguise the browser (the app drives a real Microsoft Edge with
// a real user profile). Their only job is to make the WORK RHYTHM look natural
// to BADR: random pauses instead of a fixed cadence, char-by-char typing
// instead of instant field fills, and a variable "think time" before each DUM.
//
// All of it is a no-op when config.human.enabled is false (HUMAN_TIMING=false),
// so the old deterministic timing can be restored instantly if ever needed.
import { config } from "./config.js";
import { humanPerform } from "./humanLayer.js";
import { logAction } from "./actionLog.js";

/** Random integer in [min, max] (inclusive). */
export const rand = (min, max) => {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
};

/**
 * Pause a random time in [min, max] ms. With no range given, uses the small
 * per-action range from config. Does nothing when human timing is disabled.
 */
export const humanPause = async (page, min, max) => {
  if (!config.human.enabled) return;
  const lo = min ?? config.human.minActionMs;
  const hi = max ?? config.human.maxActionMs;
  const ms = rand(lo, hi);
  if (ms <= 0) return;
  await page.waitForTimeout(ms);
};

/**
 * "Think time" before a DUM — the main thing that breaks an even cadence.
 * Occasionally (1 in 6) a longer pause, like a person glancing away.
 */
export const humanThink = async (page) => {
  if (!config.human.enabled) return 0;
  let ms = rand(config.human.minThinkMs, config.human.maxThinkMs);
  if (Math.random() < 1 / 6) ms += rand(2000, 5000);
  if (ms > 0) await page.waitForTimeout(ms);
  return ms;
};

/**
 * Type a value into a field like a person: clear it, then press the keys one
 * by one with a small random delay. Falls back to instant fill when human
 * timing is off or the element can't be typed into. Returns true on success.
 */
export const humanType = async (locator, value) => {
  const text = String(value);
  // Journal only (kind "type" is not counted as an action, like the Python app).
  logAction("type", String(locator).slice(0, 80));
  if (!config.human.enabled) {
    await locator.fill("");
    await locator.fill(text);
    return true;
  }
  // CDP human layer first: real click to focus, Ctrl+A + Backspace, then real
  // key events (Windows keyboard layout, human rhythm). Returns null when the
  // layer is off or the element is not safely editable → legacy path below.
  const human = await humanPerform(locator, "Locator", "fill", [text]);
  if (human && human.handled) return true;
  await locator.click({ timeout: 8000 }).catch(() => {});
  await locator.fill("").catch(() => {});
  try {
    await locator.pressSequentially(text, {
      delay: rand(config.human.typeMinMs, config.human.typeMaxMs),
      timeout: 15000,
    });
  } catch {
    // Some PrimeFaces inputs reject key events — fall back to a plain fill.
    await locator.fill(text);
  }
  return true;
};
