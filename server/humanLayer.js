// Glue between badr-sign-app-2 and the BADR human-emulation layer
// (server/badrStealth.js, ESM port of the validated portnet/Python layer).
//
// The layer drives a REAL Microsoft Edge over CDP and sends real input events
// (Input.dispatchMouseEvent / Input.dispatchKeyEvent / mouseWheel, native file
// chooser) instead of Playwright's synthetic ones, plus the anti-remnant script
// (navigator.webdriver=false, cdc_* scrubbed) on every new document.
//
// Everything is best-effort: when the human path cannot act safely (hidden,
// disabled, covered by BADR's blockUI overlay, unknown element…), the caller's
// native Playwright call is used instead — flows keep working exactly as before.
//
// Toggle: HUMAN_TIMING=false disables everything (old deterministic timing),
//         HUMAN_STEALTH=false keeps the timing helpers but skips the CDP layer.
import { config } from "./config.js";
import { logger } from "./logger.js";
import * as stealth from "./badrStealth.js";
import { beforeAction } from "./rateLimit.js";

const describeLocator = (loc) => {
  try {
    const s = String(loc);
    return s.length > 120 ? s.slice(0, 120) : s;
  } catch {
    return "?";
  }
};

const log = {
  debug: (msg, meta) => logger.debug(meta && typeof meta === "object" ? meta : {}, String(msg)),
  info: (msg) => logger.info(String(msg)),
  warn: (msg, meta) => logger.warn(meta && typeof meta === "object" ? meta : {}, String(msg)),
  error: (msg, meta) => logger.error(meta && typeof meta === "object" ? meta : {}, String(msg)),
};

let layer = null;

export const getHumanLayer = () => layer;

/**
 * Install the stealth script on the (raw) Edge context and build its
 * HumanLayer. Called from BADRConnection.connectToEdge() right after
 * connectOverCDP. Returns the layer, or null when disabled / failed.
 */
export async function installHumanLayer(rawContext) {
  if (!config.human.enabled || config.human.stealth === false) {
    detachHumanLayer(); // never leave a previous layer active
    logger.info(
      config.human.enabled
        ? "BADR human layer disabled (HUMAN_STEALTH=false) — plain Playwright input"
        : "BADR human layer disabled (HUMAN_TIMING=false) — plain Playwright input",
    );
    return null;
  }
  try {
    layer = await stealth.install(rawContext, {
      log,
      enabled: true,
      typos: config.human.typos === true,
    });
    if (!layer || !layer.enabled) {
      layer = null;
      return null;
    }
    logger.info(
      `BADR human layer active (keyboard layout on first use, speed ${layer.speed})`,
    );
    return layer;
  } catch (e) {
    layer = null;
    logger.warn(
      { message: e.message },
      "BADR human layer not installed — plain Playwright fallback",
    );
    return null;
  }
}

export function detachHumanLayer() {
  if (layer) {
    try {
      layer.stop();
    } catch {
      /* ignore */
    }
  }
  layer = null;
}

/** Low-level: let the human layer handle a Locator/Page method, or null. */
export async function humanPerform(target, cls, method, args = []) {
  if (!layer || !config.human.enabled) return null;
  try {
    return await layer.perform({ target, cls, method, args });
  } catch (e) {
    log.debug(`human ${method} error — native fallback`, { message: e.message });
    return null;
  }
}

/**
 * Click a locator like a human (Bézier mouse path, hover dwell, press dwell)
 * when the layer can do it safely; plain Playwright click otherwise.
 * Options are passed to both paths (force:true → native, as before).
 * @returns {Promise<"human"|"native">}
 */
export async function clickHuman(locator, opts = {}) {
  // Rate cap + action log (Python before_action): thinking pause + average gap
  // >= 60 / maxActionsPerMinute (1.5 s at 40/min), one CSV row per click.
  await beforeAction("click", describeLocator(locator));
  const r = await humanPerform(locator, "Locator", "click", [opts]);
  if (r && r.handled) return "human";
  await locator.click(opts);
  return "native";
}

/** Fill a field like a human (click, Ctrl+A, key-by-key typing); native fallback. */
export async function fillHuman(locator, value, opts = {}) {
  const text = String(value ?? "");
  const r = await humanPerform(locator, "Locator", "fill", [text, opts]);
  if (r && r.handled) return "human";
  await locator.fill(text, opts);
  return "native";
}

/** Useful for logs: current tally of the human layer (clicks, keys, fallbacks…). */
export function humanStats() {
  return layer ? { ...layer.stats } : null;
}
