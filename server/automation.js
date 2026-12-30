import path from "path";
import os from "os";
import fs from "fs-extra";
import { config } from "./config.js";
import { humanPause, humanThink, humanType } from "./human.js";
import { betweenItems } from "./rateLimit.js";
import { clickHuman } from "./humanLayer.js";
import { BADRConnection } from "./badrConnection.js";
import {
  acceptBadrDialogs,
  framesBusy,
  switchDeclarationTab,
  tabPanelVisible,
  hasBlankDedFrame,
} from "./tabNav.js";
import {
  BadrF5Error,
  isF5Error,
  isBlockedError,
  recoverHome,
  screenInfo,
  assertNotBlocked,
  writeBlockState,
} from "./badrF5.js";
import {
  sendLtaReadyEmail,
  sendWhatsApp,
  notifyLtaFailure,
  notifyF5Event,
  setActiveConnection,
  setCurrentLta,
  setCurrentDum,
  clearCurrentLta,
  resetFailureNotifications,
  captureScreenshot,
} from "./notifications.js";

const REQUIRED_DOC_HINTS = ["TRANSPORT", "FACTURE"];
const BADR_INTERNAL_ERROR_HINTS = [
  "UNE ERREUR INTERNE AU SYSTEME BADR",
  "EXCEPTION_ERREUR.XHTML",
  "COMMUNIQUER LA REFERENCE SUIVANTE A VOTRE SUPPORT",
];
const BADR_INTERNAL_ERROR_PREFIX = "BADR_INTERNAL_ERROR";
// Raised by Playwright once Edge/the page is gone (user closed it, crash, CDP
// drop). Unrecoverable: every later DUM would fail instantly with the same
// error, so we abort rather than falsely marking untried DUMs as "failed".
const BROWSER_CLOSED_HINTS = [
  "TARGET PAGE, CONTEXT OR BROWSER HAS BEEN CLOSED",
  "TARGET CLOSED",
  "BROWSER HAS BEEN CLOSED",
  "BROWSER HAS DISCONNECTED",
  "WEBSOCKET ERROR",
];
const isBrowserClosedError = (error) => {
  const text = String(error?.message || "").toUpperCase();
  return BROWSER_CLOSED_HINTS.some((hint) => text.includes(hint));
};
// Thrown when BADR says the declaration is "enregistrée" (already definitively signed).
const ALREADY_SIGNED_PREFIX = "BADR_ALREADY_SIGNED";
const SHIPPER_LEGAL_NOISE = new Set([
  "CO",
  "COMPANY",
  "LTD",
  "LIMITED",
  "INC",
  "LLC",
  "SARL",
  "SA",
  "SAS",
  "BV",
  "PLC",
]);

const normalize = (value) => String(value ?? "").trim();

const toUpperCompact = (value) =>
  normalize(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .toUpperCase();

const normalizeLotSegment = (segment) => {
  const raw = String(segment ?? "").trim();
  if (!raw) return "";
  if (raw === "*") return "*";
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return "";
  return digits.replace(/^0+(?=\d)/, "") || "0";
};

const parseLotRef = (value) => {
  const source = String(value ?? "").trim();
  if (!source) return null;

  const parts = source
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length < 2) return null;

  const baseDigits = parts[0].replace(/[^\d]/g, "");
  if (!baseDigits) return null;
  const base = baseDigits.replace(/^0+(?=\d)/, "") || "0";

  const suffixes = parts.slice(1).map(normalizeLotSegment).filter(Boolean);

  if (!suffixes.length) return null;

  return {
    base,
    suffixes,
    normalized: `${base}/${suffixes.join("/")}`,
  };
};

const normalizeLotRef = (value) => parseLotRef(value)?.normalized || "";

const extractLotRefs = (text) => {
  const source = String(text ?? "");
  const hits = source.match(/[0-9.\-\s]{3,}(?:\s*\/\s*(?:\d+|\*))+/g) || [];
  const normalized = new Set();
  for (const hit of hits) {
    const parsed = parseLotRef(hit);
    if (parsed) normalized.add(parsed.normalized);
  }
  return [...normalized];
};

const lotMatchesExpectedDum = (lotValue, expectedBase, expectedDum) => {
  const parsed = parseLotRef(lotValue);
  if (!parsed) return false;
  if (parsed.base !== expectedBase) return false;

  if (parsed.suffixes.includes("*")) return true;

  const expected = normalizeLotSegment(expectedDum);
  if (!expected) return false;

  const last = parsed.suffixes[parsed.suffixes.length - 1];
  if (last === expected) return true;

  // Some BADR patterns include intermediate numbering (e.g. base/1/2).
  return parsed.suffixes.includes(expected);
};

const isBadrInternalErrorText = (text) => {
  const normalized = toUpperCompact(text);
  return BADR_INTERNAL_ERROR_HINTS.some((hint) => normalized.includes(hint));
};

const normalizeShipperLoose = (value) =>
  toUpperCompact(value)
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Truncate a shipper name to fit within BADR's maxlength.
 * Cuts at the last word boundary (space) before the limit so no word
 * is split mid-character (e.g. "MANAGEMEN" → "MANAGEMENT" is avoided).
 * Falls back to a hard slice only when no space exists within the limit.
 */
const truncateShipperToMaxLen = (value, maxLen) => {
  const s = normalize(value);
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd();
};

const shipperBaseTokens = (value) =>
  normalizeShipperLoose(value)
    .split(" ")
    .filter(Boolean)
    .filter((token) => !SHIPPER_LEGAL_NOISE.has(token));

const isShipperEquivalent = (expected, actual) => {
  const eStrict = toUpperCompact(expected);
  const aStrict = toUpperCompact(actual);
  if (eStrict === aStrict) return true;

  const eLoose = normalizeShipperLoose(expected);
  const aLoose = normalizeShipperLoose(actual);
  if (eLoose === aLoose) return true;

  const eBase = shipperBaseTokens(expected).join(" ");
  const aBase = shipperBaseTokens(actual).join(" ");
  if (!eBase || !aBase) return false;

  return eBase === aBase;
};

const contextsFor = (page) => [page, ...page.frames()];

// NOTE: locator.isVisible({ timeout }) does NOT wait (Playwright ignores the
// option and returns at once). Poll until `timeout` so an element that is
// still rendering right after a reload / Accueil click is not missed.
const firstVisible = async (page, selectors, timeout = 1500) => {
  const contexts = contextsFor(page);
  const deadline = Date.now() + Math.max(0, timeout);
  for (;;) {
    for (const selector of selectors) {
      for (const ctx of contexts) {
        const loc = ctx.locator(selector).first();
        if (await loc.isVisible().catch(() => false)) {
          return { ctx, loc, selector };
        }
      }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(150).catch(() => {});
  }
};

const firstPresent = async (page, selectors) => {
  const contexts = contextsFor(page);
  for (const selector of selectors) {
    for (const ctx of contexts) {
      const loc = ctx.locator(selector).first();
      const exists = (await loc.count().catch(() => 0)) > 0;
      if (exists) {
        return { ctx, loc, selector };
      }
    }
  }
  return null;
};

const detectBadrInternalError = async (conn) => {
  const page = conn.page;
  if (!page || page.isClosed()) {
    return { detected: false };
  }

  const currentUrl = page.url() || "";
  if (/\/views\/commun\/exception_erreur\.xhtml/i.test(currentUrl)) {
    return {
      detected: true,
      source: "url",
      details: `Exception page detected: ${currentUrl}`,
    };
  }

  const errorHit = await firstVisible(
    page,
    [
      "#rapportMsg .ui-messages-error",
      "#form1\\:messages .ui-messages-error",
      ".ui-messages-error-detail",
      "span.color-black",
    ],
    200,
  );

  if (errorHit) {
    const message = await errorHit.loc.innerText().catch(() => "");
    if (isBadrInternalErrorText(message)) {
      return {
        detected: true,
        source: "error-banner",
        details: normalize(message).slice(0, 280),
      };
    }
  }

  const bodyText = await page
    .locator("body")
    .innerText()
    .catch(() => "");
  if (isBadrInternalErrorText(bodyText)) {
    return {
      detected: true,
      source: "body-text",
      details: "Internal BADR error text found in page body",
    };
  }

  return { detected: false };
};

const ensureNoBadrInternalError = async (conn, onLog, stage = "") => {
  const detection = await detectBadrInternalError(conn);
  if (!detection.detected) return;

  const where = stage ? ` during ${stage}` : "";
  onLog(
    "warn",
    `Detected BADR internal error${where}. Triggering recovery...`,
    { source: detection.source, details: detection.details },
  );

  throw new Error(
    `${BADR_INTERNAL_ERROR_PREFIX}:${detection.source}:${detection.details}`,
  );
};

const isBadrInternalError = (error) =>
  String(error?.message || "").includes(BADR_INTERNAL_ERROR_PREFIX);

const isAlreadySignedError = (error) =>
  String(error?.message || "").includes(ALREADY_SIGNED_PREFIX);

/**
 * True when the declaration search form fields were not reachable — typically
 * because the iframe / PrimeFaces form was not yet rendered when we tried to
 * fill it.  These errors are transient and the whole DUM flow should be
 * retried after navigating back to Accueil.
 */
const isFormNotReadyError = (error) =>
  /Could not fill (Bureau|Regime|Year|Serie|Key) field|Could not click Valider button/.test(
    String(error?.message || ""),
  );

// Thrown when BADR stays "busy" (blockUI overlay / Traitement en cours) longer
// than config.busy.waitMs before a critical click.
const BADR_BUSY_PREFIX = "BADR_BUSY";

/**
 * True for failures that come from BADR being slow / overloaded (December /
 * January peaks) rather than from wrong data: a click or navigation timing
 * out, a menu/tab/table that hadn't rendered yet, the busy overlay never
 * clearing. Such a DUM is worth retrying from Accueil after a pause — only
 * when it was NOT yet signed (the caller checks that).
 *
 * Deliberately NOT included: a shipper mismatch with a real (non-empty) value,
 * already-signed, browser closed — those are not slowness.
 */
const isBadrSlowError = (error) => {
  const msg = String(error?.message || "");
  return (
    msg.includes(BADR_BUSY_PREFIX) ||
    error?.name === "TimeoutError" ||
    /Timeout \d+ms exceeded/i.test(msg) ||
    /intercepts pointer events/i.test(msg) ||
    /net::ERR_|Navigation failed|frame was detached/i.test(msg) ||
    /Could not open DEDOUANEMENT menu|Could not open 'Modifier une déclaration'/.test(msg) ||
    // tabNav.switchDeclarationTab: tab link never activated its panel (×3)
    /(Documents|Preapurement|Entête) tab not activated after \d+ attempts/.test(msg) ||
    /Could not click SIGNER|Could not confirm SIGNER dialog|Could not click declaration VALIDER action/.test(msg) ||
    /Required annexed documents not found|Preapurement lot '.*' not found/.test(msg) ||
    // Shipper field read back empty = page not rendered yet, not a mismatch.
    /Shipper mismatch\. expected='.*' actual=''$/.test(msg)
  );
};

/**
 * Extract the definitive reference from the declaration header table.
 * Returns { bureau, regime, year, serie, key } or null if not found.
 * The table has two rows: headers then values.
 */
const extractDefinitiveRef = async (page) => {
  const contexts = contextsFor(page);
  const tableSelectors = [
    "table.reference",
    "table[id*='j_id_3p_d']",
    "#mainTab\\:form0\\:j_id_3p_d",
  ];
  for (const ctx of contexts) {
    for (const sel of tableSelectors) {
      try {
        const table = ctx.locator(sel).first();
        if (!(await table.isVisible({ timeout: 800 }).catch(() => false)))
          continue;
        const cells = await table.locator("tbody tr:nth-child(2) td").all();
        if (cells.length < 5) continue;
        const vals = await Promise.all(
          cells.slice(0, 5).map((c) => c.innerText().catch(() => "")),
        );
        const [bureau, regime, year, serie, key] = vals.map((v) =>
          v.trim().replace(/^0+/, ""),
        );
        if (serie && key) return { bureau, regime, year, serie, key };
      } catch {
        // try next
      }
    }
  }
  return null;
};

/**
 * Append a signed-series record to the LTA CSV traceability file.
 * Format: dumNumber,serie,key,ltaRef,timestamp
 */
const appendSignedSerieCsv = async (
  csvPath,
  dumNumber,
  definitiveRef,
  ltaRef,
) => {
  const header = "dumNumber,serie,key,ltaRef,timestamp\n";
  const line = `${dumNumber},${definitiveRef.serie},${definitiveRef.key},${ltaRef},${new Date().toISOString()}\n`;
  const exists = await fs.pathExists(csvPath);
  if (!exists) await fs.outputFile(csvPath, header + line);
  else await fs.appendFile(csvPath, line);
};

/**
 * Read the signed_series.csv for an LTA folder and return a Map:
 *   dumNumber (Number) → { serie, key }
 */
const loadSignedSeriesCsv = async (csvPath) => {
  const map = new Map();
  if (!(await fs.pathExists(csvPath))) return map;
  const text = await fs.readFile(csvPath, "utf8");
  for (const line of text.split("\n").slice(1)) {
    const parts = line.trim().split(",");
    if (parts.length < 3) continue;
    const [dumNum, serie, key] = parts;
    const n = Number(dumNum);
    if (n && serie && key) map.set(n, { serie, key });
  }
  return map;
};

const recoverFromBadrInternalError = async (conn, onLog) => {
  const page = conn.page;
  if (!page || page.isClosed()) return;

  onLog("warn", "Recovering from BADR internal error: refreshing page...");

  // Natural reload (Python pre_navigation / post_load_pause): the human layer
  // moves the mouse + pauses a moment before reloading and reads the page a
  // moment after it lands. Best effort — never blocks the recovery.
  if (conn.human) await conn.human.preNavigation(page).catch(() => {});
  await page
    .reload({ waitUntil: "domcontentloaded", timeout: config.timeout })
    .catch(() => null);
  if (conn.human) await conn.human.postLoadPause().catch(() => {});
  await page.waitForTimeout(800);

  // A plain refresh of hab_index with a live session lands straight back on
  // Accueil ("it goes home automatically") — no extra navigation needed, which
  // would only add another F5-screened page load. The DUM retry that follows
  // does its own navigateToAccueil anyway.
  const stateAfterReload = await conn.loginPageState().catch(() => "unknown");
  if (stateAfterReload === "home") {
    onLog("info", "✓ Refresh landed back on BADR Accueil");
    return true;
  }

  onLog("warn", "Returning to BADR Accueil after internal error...");
  await conn.navigateToAccueil();
  await page.waitForTimeout(600);
  onLog("info", "✓ Recovery complete - back to BADR Accueil");
  return true;
};

/**
 * F5 recovery (Python _recover_home_after_f5_rejection): back to Accueil via
 * the app's Accueil button or ONE full reload (the TSPD script runs as a
 * document), then the caller resumes from the checkpoint — the DUM retry
 * re-opens « Modifier une déclaration » and re-enters the same série.
 */
const recoverHomeAfterF5 = async (conn, onLog, f5Kind = "") => {
  const page = conn.page;
  if (!page || page.isClosed()) return false;
  const supportId = conn.f5LastInfo?.supportId || conn.lastSupportId || "";
  // Only the non-sticky flavours (JS challenge) notify here: the sticky path
  // below goes through navigateToAccueil → recoverStickyAccueil, which already
  // emails its own recovery outcome (no duplicate emails).
  const notifyChallengeRecovery = (outcome, extra = {}) =>
    notifyF5Event(
      {
        phase: "recovery",
        action: "accueil-after-f5",
        outcome,
        kind: f5Kind || conn.f5LastInfo?.kind || "challenge",
        supportId,
        stage: "récupération après refus F5 sur un DUM",
        stop: outcome === "failed",
        ...extra,
      },
      onLog,
    );

  // « Request Rejected » on a BADR AJAX call is sticky on the ASM cookies:
  // an Accueil click and/or plain reload cannot clear it and only adds another
  // refused document request (observed 14:29 — the reload itself came back
  // rejected, then the login flow had to do the cookie clear anyway). Go
  // straight to the cookie-clear + one login reload path. The JS-challenge
  // flavour is different: it still needs a plain reload to run the TSPD script.
  if (f5Kind === "rejected") {
    const supportId =
      conn.f5LastInfo?.supportId || conn.lastSupportId || "";
    onLog(
      "warn",
      `F5 recovery: Request Rejected is cookie-sticky (support ID ${supportId || "?"}) — skipping Accueil/plain reload; clearing profile cookies + one login reload...`,
    );
    await conn.navigateToAccueil({
      f5Rejected: true,
      reason: "declaration load refused by F5",
    });
    const home = (await conn.loginPageState()) === "home";
    if (home) {
      onLog(
        "info",
        "✓ F5 recovery — back on BADR Accueil after cookie-clear + login",
      );
    }
    return home;
  }

  onLog("warn", "F5 recovery: returning to Accueil (Accueil button → one reload)...");
  let ok = false;
  try {
    ok = await recoverHome(page);
  } catch {
    ok = false;
  }
  if (ok) {
    const si = await screenInfo(page).catch(() => null);
    onLog(
      "info",
      `✓ F5 recovery — back on BADR Accueil (${si ? `shell=${si.shell}, content clear=${si.onAccueil}` : "menu visible"})`,
    );
    notifyChallengeRecovery("success");
    return true;
  }
  // Reload did not restore the menu (sticky rejection or session lost): go
  // through navigateToAccueil, which applies the 1-reconnect-per-run budget.
  onLog(
    "warn",
    "F5 recovery: reload did not restore Accueil — login flow (reconnect budget applies)",
  );
  try {
    await conn.navigateToAccueil();
    const home = (await conn.loginPageState()) === "home";
    notifyChallengeRecovery(home ? "success" : "failed", home ? {} : { state: "not home" });
    return home;
  } catch (err) {
    notifyChallengeRecovery("failed", { error: err?.message || String(err) });
    throw err;
  }
};

const clickFirst = async (page, selectors, timeout = 1500) => {
  const hit = await firstVisible(page, selectors, timeout);
  if (!hit) return false;
  await humanPause(page); // brief hesitation before clicking, like a person
  // Real mouse path + press/release via CDP (badrStealth.js); native click if
  // the layer cannot act (HUMAN_STEALTH=false, covered/disabled…).
  await clickHuman(hit.loc);
  return true;
};

const fillFirst = async (page, selectors, value) => {
  const hit = await firstVisible(page, selectors);
  if (!hit) return false;
  await humanPause(page, 150, 600);
  await humanType(hit.loc, value); // type key-by-key (instant fill when disabled)
  return true;
};

const textInTable = async (page, tableSelector) => {
  const hit = await firstPresent(page, [tableSelector]);
  if (!hit) return "";
  const text = await hit.loc
    .innerText()
    .catch(async () => (await hit.loc.textContent().catch(() => "")) || "");
  return toUpperCompact(text);
};

const openEnteteTab = async (page) => {
  // Python-style switch (accept confirm → wait idle → click → VERIFY the panel
  // is displayed → retry). Fall back to a plain click on the old selectors only
  // when the mainTab:tab0 panel is not part of the screen (e.g. search popup).
  const ok = await switchDeclarationTab(page, "tab0", "Entête", {
    maxAttempts: 2,
    activateTimeout: 5000,
  }).catch(() => false);
  if (!ok) {
    await clickFirst(page, [
      "a[href='#mainTab:tab0']",
      "li[role='tab'] a:has-text('Entête')",
      "li[role='tab'] a:has-text('Entete')",
    ]).catch(() => false);
  }
  await page.waitForTimeout(350);
};

const IMPRIMER_SELECTORS = [
  "#secure_imprimer",
  "a.ui-menuitem-link:has-text('IMPRIMER')",
  "span.ui-menuitem-text:has-text('IMPRIMER')",
];

/** Prefer real links for clicks (span is only a visibility hint). */
const IMPRIMER_CLICK_SELECTORS = [
  "#secure_imprimer",
  "a.ui-menuitem-link:has-text('IMPRIMER')",
];

/** PrimeFaces block UI / overlay can sit on top with pointer events even when classes look "hidden". */
const waitForNoBlockingOverlay = async (page, timeoutMs = 90000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const blocking = await page.evaluate(() => {
      const candidates = document.querySelectorAll(
        "#j_id_9_blocker, .ui-widget-overlay.ui-blockui, .ui-blockui.ui-widget-overlay",
      );
      for (const el of candidates) {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        if (st.pointerEvents === "none") continue;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        return true;
      }
      return false;
    });
    if (!blocking) return true;
    await page.waitForTimeout(200);
  }
  return false;
};

/**
 * Veil-wait before a normal click: no blocking overlay and no AJAX in flight
 * (any frame). Used instead of the old force:true clicks (report gap 6).
 */
const waitVeilClear = async (page, timeoutMs = 15000) => {
  await waitForNoBlockingOverlay(page, timeoutMs).catch(() => false);
  const deadline = Date.now() + timeoutMs;
  let clear = 0;
  while (Date.now() < deadline) {
    if (await framesBusy(page).catch(() => false)) clear = 0;
    else if (++clear >= 2) return true;
    await page.waitForTimeout(200);
  }
  return false;
};

// Spinner shown inside BADR's blockUI while an AJAX request is being processed.
const BADR_BUSY_SPINNER_SELECTORS = [
  "#j_id_9:has-text('Traitement en cours')",
  "div.ui-blockui-content:has-text('Traitement en cours')",
  "div.ui-blockui-content img[src*='ajax-loading']",
];

/**
 * One-shot probe: is BADR busy right now — in ANY frame?
 *
 * The declaration's veil/spinner lives INSIDE the ded_gestion.xhtml iframe, so
 * the old main-document-only check said "idle" while the iframe still showed
 * « Traitement en cours » (doc §2.4). Now: tabNav.framesBusy (overlay in all
 * frames + jQuery.active + PrimeFaces.ajax.Queue.xhrs + our __badrInFlight XHR
 * hook) so waitForBadrIdle also waits for the AJAX the click itself started
 * (doc §2.7 — reading the table before BADR answered gave empty tables).
 */
const isBadrBusyNow = async (page) => {
  if (await framesBusy(page)) return true;
  return !!(await firstVisible(page, BADR_BUSY_SPINNER_SELECTORS, 80));
};

/**
 * Wait (patiently) until BADR is idle: no blocking overlay and no
 * "Traitement en cours" spinner for 2 polls in a row. Under load BADR keeps
 * its overlay up for minutes; clicking during that time is intercepted by the
 * overlay and Playwright burns its whole timeout on one click (2026-12-16:
 * SIGNER failed after 120 s with "j_id_9_blocker intercepts pointer events").
 *
 * Logs once when the wait gets long, then every 30 s, so the LTA log shows
 * that BADR is slow rather than looking frozen.
 *
 * @returns {Promise<{idle: boolean, elapsedMs: number}>}
 */
const waitForBadrIdle = async (
  conn,
  onLog,
  stage,
  timeoutMs = config.busy.waitMs,
  opts = {},
) => {
  const page = conn.page;
  const start = Date.now();
  let clearPolls = 0;
  let lastNotice = 0;
  // `stuckMs`: give up early when the overlay never clears (default: wait up to
  // timeoutMs). `f5Since`: epoch ms from which an F5 « Request Rejected »
  // response counts as "the call we are waiting on was refused" (default: when
  // the wait began).
  const stuckMs = opts.stuckMs || 0;
  const f5Since = opts.f5Since || start;
  while (Date.now() - start < timeoutMs) {
    await ensureNoBadrInternalError(conn, onLog, `${stage} (busy wait)`);
    // Fuse tripped (too many F5 refusals without progress): stop waiting now.
    if (typeof conn.f5FuseTripped === "function" && conn.f5FuseTripped()) {
      return { idle: false, f5: true, fuse: true, elapsedMs: Date.now() - start };
    }
    // F5 refused the AJAX call we are waiting on — either the tiny « Request
    // Rejected » page OR the « Please enable JavaScript » challenge page served
    // as the HTTP 200 answer. The PrimeFaces callback will never fire, so the
    // blockUI overlay will never clear: stop waiting at once (the caller reloads
    // — back to Accueil — and retries).
    if (typeof conn.f5Since === "function" && conn.f5Since(f5Since)) {
      return {
        idle: false,
        f5: true,
        challenge:
          typeof conn.f5ChallengeSince === "function" &&
          conn.f5ChallengeSince(f5Since),
        elapsedMs: Date.now() - start,
      };
    }
    if (await isBadrBusyNow(page)) {
      clearPolls = 0;
      const elapsed = Date.now() - start;
      if (stuckMs && elapsed >= stuckMs) {
        return { idle: false, stuck: true, elapsedMs: elapsed };
      }
      if (elapsed >= 3000 && elapsed - lastNotice >= 30000) {
        lastNotice = elapsed;
        onLog(
          "debug",
          `⏳ BADR busy (${stage}) — waiting ${Math.round(elapsed / 1000)}s / max ${Math.round((stuckMs || timeoutMs) / 1000)}s...`,
        );
      }
    } else {
      clearPolls += 1;
      if (clearPolls >= 2) {
        const elapsedMs = Date.now() - start;
        if (elapsedMs >= 5000) {
          onLog(
            "debug",
            `✓ BADR idle again after ${Math.round(elapsedMs / 1000)}s (${stage})`,
          );
        }
        return { idle: true, elapsedMs };
      }
    }
    await page.waitForTimeout(250);
  }
  return { idle: false, elapsedMs: Date.now() - start };
};

/**
 * Click the first visible match of `selectors`, but only once BADR is idle,
 * and keep trying (short click timeouts) until `timeoutMs`. Never force-clicks
 * through the overlay: for VALIDER / SIGNER that would act on a declaration
 * whose previous request is still in flight.
 *
 * Throws a BADR_BUSY error if BADR never became clickable in time, so the DUM
 * is retried from Accueil instead of failing the LTA.
 */
const clickWhenBadrReady = async (
  conn,
  onLog,
  selectors,
  label,
  timeoutMs = config.busy.waitMs,
  onClickAttempt,
) => {
  const page = conn.page;
  const start = Date.now();
  let lastError = null;
  let attempts = 0;
  while (Date.now() - start < timeoutMs) {
    const remaining = timeoutMs - (Date.now() - start);
    const { idle } = await waitForBadrIdle(conn, onLog, label, remaining);
    if (!idle) break;

    const hit = await firstVisible(page, selectors, 1500);
    if (hit) {
      attempts += 1;
      // A short, variable hesitation before a critical click (VALIDER / SIGNER
      // / Oui) so these high-value actions don't land on a fixed heartbeat.
      await humanPause(page);
      onClickAttempt?.();
      try {
        await clickHuman(hit.loc, { timeout: 15000 });
        return true;
      } catch (e) {
        if (isBrowserClosedError(e)) throw e;
        lastError = e;
        onLog(
          "debug",
          `${label}: click blocked (attempt ${attempts}) — BADR still busy, waiting...`,
        );
      }
    }
    await page.waitForTimeout(1000);
  }
  const secs = Math.round((Date.now() - start) / 1000);
  throw new Error(
    `${BADR_BUSY_PREFIX}: ${label} not clickable after ${secs}s (BADR busy / element missing)` +
      (lastError ? ` — last error: ${String(lastError.message).split("\n")[0]}` : ""),
  );
};

/** BADR hides #secure_imprimer after first click; retries must undo that. */
const unhideImprimerButton = async (page) => {
  await page.evaluate(() => {
    const el = document.querySelector("#secure_imprimer");
    if (!el) return;
    el.removeAttribute("hidden");
    el.style.removeProperty("display");
    el.style.removeProperty("visibility");
    if (typeof window.$ === "function") {
      try {
        window.$("#secure_imprimer").show();
      } catch {
        /* ignore */
      }
    }
  });
};

const clickImprimer = async (page) => {
  await unhideImprimerButton(page);
  await waitForNoBlockingOverlay(page, Math.min(config.timeout, 90000));

  const hit = await firstVisible(page, IMPRIMER_CLICK_SELECTORS, 8000);
  if (!hit) {
    const viaJs = await page.evaluate(() => {
      const a =
        document.querySelector("#secure_imprimer") ||
        [...document.querySelectorAll("a.ui-menuitem-link")].find((el) =>
          (el.textContent || "").includes("IMPRIMER"),
        );
      if (!a) return false;
      a.click();
      return true;
    });
    return viaJs;
  }

  try {
    await clickHuman(hit.loc, {
      timeout: Math.min(config.timeout, 120000),
    });
    return true;
  } catch {
    await page.evaluate(() => {
      document
        .querySelectorAll(
          "#j_id_9_blocker, .ui-widget-overlay.ui-blockui, .ui-blockui.ui-widget-overlay",
        )
        .forEach((el) => {
          el.style.pointerEvents = "none";
        });
    });
    await unhideImprimerButton(page);
    const again = await firstVisible(page, IMPRIMER_CLICK_SELECTORS, 5000);
    if (again) {
      // No force click: wait for the veil to clear, then click normally.
      await waitVeilClear(page, 15000);
      try {
        await clickHuman(again.loc, { timeout: 20000 });
        return true;
      } catch {
        /* fall through to the JS click on the link's own handler */
      }
    }
    return await page.evaluate(() => {
      const a = document.querySelector("#secure_imprimer");
      if (a) {
        a.click();
        return true;
      }
      return false;
    });
  }
};

// Broad set — fine for DETECTING that signing started (any match will do).
const LOADING_SELECTORS = [
  "#j_id_9:has-text('Traitement en cours')",
  "div.ui-blockui-content:has-text('Traitement en cours')",
  "div:has-text('Traitement en cours')",
];

// Narrow set — used to decide when the signing overlay has GONE AWAY.
//
// It deliberately EXCLUDES the catch-all `div:has-text('Traitement en cours')`
// above. Playwright's :has-text() matches any element whose *subtree* contains
// the text, and PrimeFaces hides its blockUI with display:none while leaving the
// text in the DOM. So after signing finishes that catch-all still matches an
// always-visible outer page wrapper — and `.first()` latches onto it. Waiting for
// that wrapper to become "hidden" never succeeds, burning the full config.timeout
// (120 s) on every DUM. Mirrors DECL_SPINNER_SELECTORS, which clears in 2-3 s.
const SIGNING_LOADER_SELECTORS = [
  "#j_id_9:has-text('Traitement en cours')",
  "div.ui-blockui-content:has-text('Traitement en cours')",
  "div.ui-blockui-content img[src*='ajax-loading']",
];

const PRINT_DOWNLOAD_TIMEOUT_MS = 90000;
const PRINT_ATTEMPTS = 3;

const appendLtaLog = (logPath, level, message, meta = {}) => {
  try {
    const ts = new Date().toISOString();
    const metaText = Object.keys(meta).length
      ? ` | ${JSON.stringify(meta)}`
      : "";
    fs.appendFileSync(
      logPath,
      `[${ts}] ${String(level).toUpperCase()} - ${message}${metaText}\n`,
    );
  } catch {
    // Non-blocking: file logging should never stop automation flow.
  }
};

/**
 * Poll until the signing overlay is no longer VISIBLE.
 *
 * Polls (re-evaluating the selectors each time) instead of latching a locator
 * with waitFor({state:'hidden'}): a latched locator can resolve to an ancestor
 * that never hides, which silently costs the full timeout. Requires 2 clear
 * polls in a row so a momentary PrimeFaces re-render blip isn't read as "done".
 *
 * @returns {Promise<{cleared: boolean, elapsedMs: number}>}
 */
const waitForSigningLoaderGone = async (conn, onLog, timeoutMs) => {
  const page = conn.page;
  const start = Date.now();
  let clearPolls = 0;

  while (Date.now() - start < timeoutMs) {
    await ensureNoBadrInternalError(conn, onLog, "signing loader wait");
    const loading = await firstVisible(page, SIGNING_LOADER_SELECTORS, 120);
    if (loading) {
      clearPolls = 0;
    } else {
      clearPolls += 1;
      if (clearPolls >= 2) return { cleared: true, elapsedMs: Date.now() - start };
    }
    await page.waitForTimeout(250);
  }

  return { cleared: false, elapsedMs: Date.now() - start };
};

const waitForSigningReady = async (conn, onLog) => {
  const page = conn.page;
  // Phase 1: loader detection + wait — uses the full config timeout so
  // long-running signings (45 s+) are not cut short.
  const loaderDetectWindowMs = 4000;
  const loaderWaitMs = config.timeout; // e.g. 120 000 ms
  // Phase 2: after loader clears, short window to confirm IMPRIMER is visible.
  // printAndSave has its own DOM-attachment guard, so this is just a quick
  // sanity check — the loader disappearing IS the signing-complete signal.
  const imprimerReadyMs = 6000;

  const start = Date.now();

  // ── Phase 1a: detect signing loader ──────────────────────────────────────
  let sawLoading = false;
  while (Date.now() - start < loaderDetectWindowMs) {
    await ensureNoBadrInternalError(conn, onLog, "signing wait bootstrap");
    const loading = await firstVisible(page, LOADING_SELECTORS, 120);
    if (loading) {
      sawLoading = true;
      onLog("debug", "Signing loader detected (Traitement en cours)...");
      break;
    }
    await page.waitForTimeout(200);
  }

  // ── Phase 1b: wait for loader to disappear (no shared budget) ────────────
  if (sawLoading) {
    const { cleared, elapsedMs } = await waitForSigningLoaderGone(
      conn,
      onLog,
      loaderWaitMs,
    );
    const secs = (elapsedMs / 1000).toFixed(1);
    if (cleared) {
      onLog("debug", `✓ Signing loader hidden after ${secs}s`);
    } else {
      // Report the timeout honestly instead of claiming the loader cleared.
      onLog(
        "warn",
        `⚠ Signing loader still visible after ${secs}s (timeout) — continuing anyway`,
      );
    }
  }

  // ── Phase 2: wait for overlay then confirm IMPRIMER is in the menu ───────
  await waitForNoBlockingOverlay(page, 30000);

  let stableVisibleCount = 0;
  const imprimerStart = Date.now();
  while (Date.now() - imprimerStart < imprimerReadyMs) {
    await ensureNoBadrInternalError(conn, onLog, "signing wait loop");

    // Narrow set: the broad one always matches a visible ancestor div (the text
    // stays in the DOM after the overlay hides), which would make this loop
    // believe the loader is still up and never confirm IMPRIMER.
    const loading = await firstVisible(page, SIGNING_LOADER_SELECTORS, 120);
    if (loading) {
      stableVisibleCount = 0;
      await page.waitForTimeout(250);
      continue;
    }

    const imprimer = await firstVisible(page, IMPRIMER_SELECTORS, 120);
    if (imprimer) {
      stableVisibleCount += 1;
      if (stableVisibleCount >= 2) {
        const elapsed = Math.round((Date.now() - start) / 1000);
        onLog("debug", `✓ IMPRIMER ready after ${elapsed}s`);
        return true;
      }
    } else {
      stableVisibleCount = 0;
    }

    await page.waitForTimeout(250);
  }

  onLog(
    "warn",
    `⚠ Signing readiness wait exceeded ${Math.round(imprimerReadyMs / 1000)}s post-loader; continuing to IMPRIMER retries`,
  );
  return false;
};

const MODIFY_DECL_SELECTORS = [
  "a#_2008",
  "a[title*='cf2008']",
  "a.ui-menuitem-link:has-text('Modifier une déclaration')",
  "span.ui-menuitem-text:has-text('Modifier une déclaration')",
];

const openModifyDeclaration = async (conn, onLog) => {
  const page = conn.page;

  await ensureNoBadrInternalError(conn, onLog, "open modify declaration");

  // Per the F5 rules the page is NOT reloaded between DUMs anymore (no
  // goto(hab_index) while logged in), so the DEDOUANEMENT submenu may still be
  // EXPANDED from the previous DUM: clicking its header would COLLAPSE it and
  // 'Modifier une déclaration' would vanish. Only click the header when the
  // item is not visible yet.
  const alreadyOpen = await firstVisible(page, MODIFY_DECL_SELECTORS, 800);
  if (alreadyOpen) {
    onLog("debug", "DEDOUANEMENT menu already expanded — skipping the header click");
  } else {
    onLog("debug", "Opening DEDOUANEMENT menu...");
    const openedMenu =
      (await clickFirst(
        page,
        [
          "h3.ui-panelmenu-header:has-text('DEDOUANEMENT')",
          "h3:has-text('DEDOUANEMENT')",
          ".ui-panelmenu-header a:has-text('DEDOUANEMENT')",
        ],
        4000,
      )) ||
      (await clickFirst(
        page,
        ["h3.ui-panelmenu-header:has-text('MISE EN DOUANE')"],
        2000,
      ));

    if (!openedMenu) {
      throw new Error("Could not open DEDOUANEMENT menu");
    }
    onLog("debug", "✓ DEDOUANEMENT menu expanded");
  }

  onLog("debug", "Clicking 'Modifier une déclaration'...");
  const clicked = await clickFirst(page, MODIFY_DECL_SELECTORS);

  if (!clicked) {
    throw new Error("Could not open 'Modifier une déclaration'");
  }
  onLog("debug", "✓ 'Modifier une déclaration' clicked");

  await page.waitForTimeout(1200);
  await ensureNoBadrInternalError(conn, onLog, "open modify declaration done");
};

const fillDeclarationSearch = async (conn, dum, onLog) => {
  const page = conn.page;

  await ensureNoBadrInternalError(conn, onLog, "fill declaration search start");

  onLog("debug", "Filling declaration search form...", {
    bureau: config.badr.bureauCode,
    regime: config.badr.regimeCode,
    year: config.badr.year,
    serie: dum.serie,
    key: dum.key,
  });

  const okBureau = await fillFirst(
    page,
    ["#rootForm\\:_bureauId", "input[id$=':_bureauId']"],
    config.badr.bureauCode,
  );
  if (!okBureau) throw new Error("Could not fill Bureau field");
  onLog("debug", "✓ Bureau filled: " + config.badr.bureauCode);

  const okRegime = await fillFirst(
    page,
    ["#rootForm\\:_regimeId", "input[id$=':_regimeId']"],
    config.badr.regimeCode,
  );
  if (!okRegime) throw new Error("Could not fill Regime field");
  onLog("debug", "✓ Regime filled: " + config.badr.regimeCode);

  const okYear = await fillFirst(
    page,
    ["#rootForm\\:_anneeId", "input[id$=':_anneeId']"],
    config.badr.year,
  );
  if (!okYear) throw new Error("Could not fill Year field");
  onLog("debug", "✓ Year filled: " + config.badr.year);

  const okSerie = await fillFirst(
    page,
    ["#rootForm\\:_serieId", "input[id$=':_serieId']"],
    dum.serie,
  );
  if (!okSerie) throw new Error("Could not fill Serie field");
  onLog("debug", "✓ Serie filled: " + dum.serie);

  const okKey = await fillFirst(
    page,
    ["#rootForm\\:_cleId", "input[id$=':_cleId']"],
    dum.key,
  );
  if (!okKey) throw new Error("Could not fill Key field");
  onLog("debug", "✓ Key filled: " + dum.key);

  onLog("debug", "Clicking Valider button...");
  const clicked = await clickFirst(page, [
    "#rootForm\\:btnConfirmer",
    "button[id$=':btnConfirmer']",
    "button:has-text('Valider')",
  ]);
  if (!clicked) {
    throw new Error("Could not click Valider button");
  }
  onLog("debug", "✓ Valider clicked - waiting for declaration to load...");

  // BADR loads the declaration via PrimeFaces AJAX (no full navigation).
  // Some responses arrive in <1s; others take 60-90s depending on BADR load.
  //
  // Three-phase wait:
  //   Phase 1 – 5s detection window: look for the "Traitement en cours..."
  //             overlay OR for declaration tabs already rendered.
  //   Phase 2 – if overlay detected, wait for it to disappear (full timeout).
  //   Phase 3 – poll for declaration tab indicators (remaining timeout).

  const DECL_SPINNER_SELECTORS = [
    "div.ui-blockui-content:has-text('Traitement en cours')",
    "div.ui-blockui-content img[src*='ajax-loading']",
  ];

  const DECLARATION_LOADED_SELECTORS = [
    "a[href='#mainTab:tab0']", // Entête tab link
    "input[id$=':nomOperateurExpediteur']", // shipper field
    "#mainTab", // main tab container
    "a[href='#mainTab:tab7']", // Documents tab link
    "div.ui-tabs", // any PrimeFaces tab panel
  ];

  const maxWaitMs = config.timeout; // default 120 000 ms
  const loadStart = Date.now();
  let declarationLoaded = false;

  // Phase 1 — 5s detection window.
  const detectDeadline = loadStart + 5000;
  let sawSpinner = false;
  while (Date.now() < detectDeadline) {
    await ensureNoBadrInternalError(conn, onLog, "declaration load phase 1");
    // Check if declaration already appeared before spinner.
    const ready = await firstPresent(page, DECLARATION_LOADED_SELECTORS);
    if (ready) {
      declarationLoaded = true;
      break;
    }
    // Check for loading overlay.
    const spinner = await firstVisible(page, DECL_SPINNER_SELECTORS, 200);
    if (spinner) {
      sawSpinner = true;
      break;
    }
    await page.waitForTimeout(300);
  }

  // Phase 2 — wait for overlay to disappear.
  if (sawSpinner && !declarationLoaded) {
    onLog(
      "debug",
      "Detected BADR loading spinner — waiting for it to finish...",
    );
    const spinnerStill = await firstVisible(page, DECL_SPINNER_SELECTORS, 300);
    if (spinnerStill) {
      await spinnerStill.loc
        .waitFor({ state: "hidden", timeout: maxWaitMs })
        .catch(() => {});
    }
    onLog("debug", "✓ BADR loading spinner gone");
  }

  // Phase 3 — poll for declaration indicators with remaining timeout.
  if (!declarationLoaded) {
    while (Date.now() - loadStart < maxWaitMs) {
      await ensureNoBadrInternalError(conn, onLog, "declaration load phase 3");
      // F5 refused the declaration load request (tiny Request Rejected page OR a
      // « Please enable JavaScript » challenge served to the AJAX POST): the
      // form will never render. Spec §11.2: a challenge / rejected answer to an
      // AJAX call ABORTS the DUM immediately (no retry on the same DOM) — throw
      // a BadrF5Error so the attempt loop backs off, returns to Accueil (cookie
      // clear + one reload on sticky) and retries cleanly. Previously this only
      // logged + broke, letting checkShipper burn ~2 min 20 s on the refusal
      // page and fail with a misleading « Shipper mismatch ».
      if (typeof conn.f5Since === "function" && conn.f5Since(loadStart)) {
        const supportId =
          conn.f5LastInfo?.supportId || conn.lastSupportId || "";
        const kind = conn.f5ChallengeSince?.(loadStart)
          ? "challenge"
          : "rejected";
        onLog(
          "warn",
          `⚠ F5 refused the declaration load request (${kind}, support ID ${supportId || "?"}) — aborting this DUM attempt to reload and retry`,
        );
        throw new BadrF5Error(
          `F5 refused the declaration load request (support ID ${supportId || "?"})`,
          { kind, supportId },
        );
      }
      const hit = await firstPresent(page, DECLARATION_LOADED_SELECTORS);
      if (hit) {
        declarationLoaded = true;
        break;
      }
      await page.waitForTimeout(400);
    }
  }

  const elapsed = Math.round((Date.now() - loadStart) / 1000);
  if (!declarationLoaded) {
    onLog(
      "warn",
      `Declaration form not detected after ${elapsed}s — continuing anyway`,
    );
  } else {
    onLog("debug", `✓ Declaration page loaded (${elapsed}s)`);
  }

  // Brief stabilisation pause for dynamic fields to finish rendering.
  await page.waitForTimeout(600);

  // ── "Already Signed" detection ─────────────────────────────────────────────
  // When a declaration was already definitively registered (enregistrée),
  // BADR shows an error banner containing "enregistrée" and asks for the
  // definitive reference.  This is NOT a BADR internal error — we handle it
  // separately so the caller can switch to the recovery print flow.
  const alreadySignedSelectors = [
    "#rapportMsg .ui-messages-error",
    "#form1\\:messages .ui-messages-error",
    ".ui-messages-error",
  ];
  for (const sel of alreadySignedSelectors) {
    const contexts = contextsFor(page);
    for (const ctx of contexts) {
      try {
        const el = ctx.locator(sel).first();
        if (!(await el.isVisible({ timeout: 600 }).catch(() => false)))
          continue;
        const text = normalize(
          await el.innerText().catch(() => ""),
        ).toUpperCase();
        if (
          text.includes("ENREGISTR") ||
          text.includes("R\u00C9F\u00C9RENCE D\u00C9FINITIVE") ||
          text.includes("REFERENCE DEFINITIVE")
        ) {
          onLog(
            "warn",
            "BADR reports declaration is already definitively registered — skipping to reprint flow",
            { errorText: text.slice(0, 200) },
          );
          throw new Error(`${ALREADY_SIGNED_PREFIX}:${text.slice(0, 200)}`);
        }
      } catch (e) {
        if (isAlreadySignedError(e)) throw e;
        // other inspection errors — ignore and continue
      }
    }
  }

  await ensureNoBadrInternalError(conn, onLog, "fill declaration search done");
};

const checkShipper = async (conn, expectedShipper, onLog) => {
  await ensureNoBadrInternalError(conn, onLog, "check shipper start");

  onLog("debug", "Checking shipper name...", { expected: expectedShipper });

  // F5 refusal watcher: if a « Request Rejected » / JS challenge lands while we
  // poll for the shipper field (e.g. the tab-switch AJAX is refused), abort
  // immediately instead of looping 6 × ~23 s on a page that will never render.
  const f5Since = Date.now();
  const throwIfF5 = () => {
    if (typeof conn.f5Since !== "function" || !conn.f5Since(f5Since)) return;
    const supportId = conn.f5LastInfo?.supportId || conn.lastSupportId || "";
    const kind = conn.f5ChallengeSince?.(f5Since) ? "challenge" : "rejected";
    throw new BadrF5Error(
      `F5 refused the shipper check request (support ID ${supportId || "?"})`,
      { kind, supportId },
    );
  };

  if (!normalize(expectedShipper)) {
    onLog("debug", "✓ No shipper to validate (empty expected value)");
    return { ok: true, actual: "", expected: "" };
  }

  const page = conn.page;
  let hit = null;
  const shipperSelectors = [
    "#mainTab\\:form0\\:nomOperateurExpediteur",
    "input[id$=':nomOperateurExpediteur']",
    "div[id$=':panelExpeexpoced_content'] input[id*='nomOperateurExpediteur']",
  ];

  for (let attempt = 1; attempt <= 6; attempt++) {
    throwIfF5();
    await openEnteteTab(page);
    hit = await firstVisible(page, shipperSelectors, 1000);
    if (!hit) {
      hit = await firstPresent(page, shipperSelectors);
    }
    if (hit) break;

    // Tab switch refused by F5 → stop now (BadrF5Error → backoff + Accueil).
    throwIfF5();

    onLog(
      "debug",
      `Shipper field not found yet (attempt ${attempt}/6), retrying...`,
    );
    await page.waitForTimeout(700);
  }

  if (!hit) {
    onLog("warn", "✗ Could not find shipper field on page");
    return { ok: false, actual: "", expected: expectedShipper };
  }

  const actual = await hit.loc.inputValue().catch(async () => {
    return hit.loc.evaluate((el) => el.value || el.getAttribute("value") || "");
  });
  throwIfF5();

  // Respect the BADR field's maxlength: truncate expectedShipper to the limit
  // the browser enforces so comparisons and fills stay consistent.
  // Truncation is done at the last word boundary so no word is cut mid-character.
  const maxLen = await hit.loc
    .evaluate((el) => (el.maxLength > 0 ? el.maxLength : 50))
    .catch(() => 50);
  const effectiveExpected = truncateShipperToMaxLen(expectedShipper, maxLen);

  const ok =
    isShipperEquivalent(effectiveExpected, actual) ||
    isShipperEquivalent(expectedShipper, actual);

  if (ok) {
    const strictEqual =
      toUpperCompact(actual) === toUpperCompact(effectiveExpected);
    onLog(
      "debug",
      strictEqual
        ? "✓ Shipper matches: " + actual
        : "✓ Shipper matches (tolerant compare): " + actual,
    );
    await ensureNoBadrInternalError(conn, onLog, "check shipper done");
    return { ok: true, actual, expected: expectedShipper, updated: false };
  }

  onLog(
    "warn",
    `✗ Shipper mismatch - expected: '${effectiveExpected}' actual: '${actual}'. Updating BADR field...`,
  );

  const isDisabled = await hit.loc.isDisabled().catch(() => false);
  if (isDisabled) {
    onLog(
      "error",
      "✗ Shipper field is disabled and value mismatched; cannot auto-correct",
    );
    return { ok: false, actual, expected: expectedShipper, disabled: true };
  }

  await humanType(hit.loc, effectiveExpected);
  await conn.page.waitForTimeout(300);

  const after = await hit.loc.inputValue().catch(() => "");
  const updatedOk = isShipperEquivalent(effectiveExpected, after);

  if (updatedOk) {
    onLog(
      "info",
      `✓ BADR shipper field updated: '${after}'${effectiveExpected !== normalize(expectedShipper) ? ` (truncated to ${maxLen} chars)` : ""}`,
    );
    await ensureNoBadrInternalError(conn, onLog, "check shipper updated");
    return {
      ok: true,
      actual,
      expected: expectedShipper,
      updated: true,
      after,
    };
  }

  onLog(
    "error",
    `✗ Could not update BADR shipper field. expected='${effectiveExpected}' after='${after}'`,
  );
  return { ok: false, actual, expected: expectedShipper, updated: true, after };
};

const checkRequiredDocuments = async (conn, onLog) => {
  const page = conn.page;

  await ensureNoBadrInternalError(
    conn,
    onLog,
    "check required documents start",
  );

  // Baseline for the F5 response watcher: a refusal after this point means the
  // tab-switch AJAX was rejected (the table will stay empty) → stop polling
  // and let the DUM loop refresh (back to Accueil) and retry.
  const f5Since = Date.now();

  onLog("debug", "Navigating to Documents tab...");
  await waitForBadrIdle(conn, onLog, "before Documents tab", 120000);
  // Python switch_to_declaration_tab(): accepts BADR's confirm() dialogs, waits
  // for the AJAX/veil to be idle, clicks the tab link, then VERIFIES the panel
  // #mainTab:tab7 is really displayed (retry ×3). The old one-shot
  // clickFirst()+waitForBadrIdle trusted the click and could read the previous
  // tab's table (doc §2.2/§2.3).
  const docsTabOk = await switchDeclarationTab(page, "tab7", "Documents");
  if (!docsTabOk) {
    if (typeof conn.f5Since === "function" && conn.f5Since(f5Since)) {
      throw new BadrF5Error(
        `F5 refused the Documents tab request (support ID ${conn.f5LastInfo?.supportId || conn.lastSupportId || "?"})`,
        {
          kind: conn.f5ChallengeSince?.(f5Since) ? "challenge" : "rejected",
          supportId: conn.f5LastInfo?.supportId || conn.lastSupportId || "",
        },
      );
    }
    throw new Error("Documents tab not activated after 3 attempts");
  }
  await waitForBadrIdle(conn, onLog, "Documents tab load", 120000);
  onLog("debug", "✓ Documents tab opened (panel verified)");

  onLog("debug", "Checking for required documents (TRANSPORT + FACTURE)...");
  let body = "";
  let hasTransport = false;
  let hasFacture = false;
  const TRANSPORT_PATTERNS = [/TRANSPORT/, /\bA0004\b/];
  const FACTURE_PATTERNS = [/FACTURE/, /\bA0006\b/];
  let docLinkBody = "";
  let rowCount = 0;

  const DOC_READ_ATTEMPTS = 10;
  for (let attempt = 1; attempt <= DOC_READ_ATTEMPTS; attempt++) {
    await ensureNoBadrInternalError(
      conn,
      onLog,
      `documents table read attempt ${attempt}`,
    );

    // F5 refused the tab-switch AJAX (changerSectionTagId / mainTab) — tiny
    // « Request Rejected » page or « Please enable JavaScript » challenge page:
    // the PrimeFaces callback never ran, so the table will stay empty — stop
    // polling and let the DUM loop reload (back to Accueil) and retry.
    if (typeof conn.f5Since === "function" && conn.f5Since(f5Since)) {
      onLog(
        "warn",
        "⚠ F5 refused the Documents tab request (Request Rejected or JS challenge) — stopping the read (will reload and retry)",
      );
      // Stop here: reading the table now would wait the 120 s default timeout
      // on a page whose PrimeFaces callback never ran.
      throw new BadrF5Error(
        `F5 refused the Documents tab request (support ID ${conn.f5LastInfo?.supportId || conn.lastSupportId || "?"})`,
        {
          kind: conn.f5ChallengeSince?.(f5Since) ? "challenge" : "rejected",
          supportId: conn.f5LastInfo?.supportId || conn.lastSupportId || "",
        },
      );
    }

    const strictBody = await textInTable(
      page,
      "#mainTab\\:form7\\:listeDocumentsAnnexes_data",
    );
    const fallbackBody =
      strictBody ||
      (await textInTable(
        page,
        "tbody[id*='listeDocumentsAnnexes_data'], div[id*='listeDocumentsAnnexes'] tbody.ui-datatable-data, div[id*='listeDocumentsAnnexes']",
      ));

    const docsContainer = await firstPresent(page, [
      "div[id*='listeDocumentsAnnexes']",
    ]);
    if (docsContainer) {
      rowCount = await docsContainer.ctx
        .locator("tbody[id*='listeDocumentsAnnexes_data'] tr[role='row']")
        .count()
        .catch(() => 0);

      docLinkBody = toUpperCompact(
        await docsContainer.ctx
          .locator("div[id*='listeDocumentsAnnexes'] td[role='gridcell'] a")
          .allInnerTexts()
          .then((texts) => texts.join(" | "))
          .catch(() => ""),
      );
    } else {
      rowCount = 0;
      docLinkBody = "";
    }

    body = fallbackBody;
    const combinedBody = `${body} ${docLinkBody}`;
    hasTransport = TRANSPORT_PATTERNS.some((re) => re.test(combinedBody));
    hasFacture = FACTURE_PATTERNS.some((re) => re.test(combinedBody));
    if (hasTransport && hasFacture) break;

    if (attempt < DOC_READ_ATTEMPTS) {
      onLog(
        "debug",
        `Documents not fully detected on attempt ${attempt}/${DOC_READ_ATTEMPTS} (rows=${rowCount}), retrying...`,
      );
      await page.waitForTimeout(700 + attempt * 120);
      await waitForBadrIdle(conn, onLog, "documents table", 60000);
    }
  }

  const hasAll = hasTransport && hasFacture;

  onLog(
    hasAll ? "debug" : "error",
    `✓ Documents found: ${hasTransport ? "✓TRANSPORT " : "✗TRANSPORT "}${hasFacture ? "✓FACTURE" : "✗FACTURE"}`,
    hasAll ? undefined : { rowCount },
  );

  await ensureNoBadrInternalError(conn, onLog, "check required documents done");

  return { ok: hasAll, body };
};

const checkPreapLot = async (conn, expectedLot, onLog) => {
  const page = conn.page;

  await ensureNoBadrInternalError(conn, onLog, "preapurement start");

  // Baseline for the F5 response watcher (same logic as checkRequiredDocuments).
  const f5Since = Date.now();

  onLog("debug", "Navigating to Preapurement DS tab...");
  await waitForBadrIdle(conn, onLog, "before Preapurement tab", 120000);
  // Python switch_to_declaration_tab() — click + panel-visible verification (×3).
  const preapTabOk = await switchDeclarationTab(page, "tab3", "Preapurement DS");
  if (!preapTabOk) {
    if (typeof conn.f5Since === "function" && conn.f5Since(f5Since)) {
      throw new BadrF5Error(
        `F5 refused the Preapurement tab request (support ID ${conn.f5LastInfo?.supportId || conn.lastSupportId || "?"})`,
        {
          kind: conn.f5ChallengeSince?.(f5Since) ? "challenge" : "rejected",
          supportId: conn.f5LastInfo?.supportId || conn.lastSupportId || "",
        },
      );
    }
    throw new Error("Preapurement tab not activated after 3 attempts");
  }
  await waitForBadrIdle(conn, onLog, "Preapurement tab load", 120000);
  onLog("debug", "✓ Preapurement tab opened (panel verified)");

  onLog("debug", "Checking for preapurement lot...", { expected: expectedLot });

  const expectedParsed = parseLotRef(expectedLot);
  const expectedNormalized =
    expectedParsed?.normalized || normalizeLotRef(expectedLot);
  const expectedBase = expectedParsed?.base || "";
  const expectedDum =
    expectedParsed?.suffixes?.[expectedParsed.suffixes.length - 1] || "";

  if (!expectedBase || !expectedDum) {
    onLog("error", "Invalid expected preapurement lot format", {
      expectedLot,
    });
    return {
      ok: false,
      body: "",
      normalizedExpected: expectedNormalized,
      lotRefs: [],
      totalPreap: 0,
    };
  }

  const [leftPart = "", rightPart = ""] = String(expectedLot).split("/");
  const leftNoZeros = String(leftPart).replace(/^0+(?=\d)/, "") || "0";
  const rightNoZeros = String(rightPart).replace(/^0+(?=\d)/, "") || "0";
  const expectedVariants = new Set([
    toUpperCompact(expectedLot),
    toUpperCompact(`${leftNoZeros}/${rightPart}`),
    toUpperCompact(`${leftPart}/${rightNoZeros}`),
    toUpperCompact(`${leftNoZeros}/${rightNoZeros}`),
    toUpperCompact(expectedNormalized),
    toUpperCompact(`${expectedBase}/1/${expectedDum}`),
    toUpperCompact(`${expectedBase}/1/*`),
  ]);

  let lastBody = "";
  let lotRefs = [];

  const LOT_READ_ATTEMPTS = 10;
  for (let attempt = 1; attempt <= LOT_READ_ATTEMPTS; attempt++) {
    await ensureNoBadrInternalError(
      conn,
      onLog,
      `preapurement table read attempt ${attempt}`,
    );

    // F5 refused the tab-switch AJAX → the table will stay empty: stop polling.
    if (typeof conn.f5Since === "function" && conn.f5Since(f5Since)) {
      onLog(
        "warn",
        "⚠ F5 refused the Preapurement tab request (Request Rejected or JS challenge) — stopping the read (will reload and retry)",
      );
      // Throw at once: the read below would stall 120 s (default timeout) on a
      // table whose AJAX callback was refused and never re-rendered.
      throw new BadrF5Error(
        `F5 refused the Preapurement tab request (support ID ${conn.f5LastInfo?.supportId || conn.lastSupportId || "?"})`,
        {
          kind: conn.f5ChallengeSince?.(f5Since) ? "challenge" : "rejected",
          supportId: conn.f5LastInfo?.supportId || conn.lastSupportId || "",
        },
      );
    }

    const body = await textInTable(page, "#mainTab\\:form3\\:table_preap_data");
    const fallbackBody =
      body ||
      (await textInTable(
        page,
        "tbody[id*='table_preap_data'], div[id*='table_preap'] tbody.ui-datatable-data",
      ));

    lastBody = fallbackBody;
    lotRefs = extractLotRefs(fallbackBody);
    const bodyCompact = toUpperCompact(fallbackBody);

    const variantMatched = [...expectedVariants].some((v) =>
      bodyCompact.includes(v),
    );
    const normalizedMatched = lotRefs.includes(expectedNormalized);
    const semanticMatched = lotRefs.some((lot) =>
      lotMatchesExpectedDum(lot, expectedBase, expectedDum),
    );

    if (variantMatched || normalizedMatched || semanticMatched) {
      onLog(
        "debug",
        `✓ Found preapurement lot: ${expectedLot} (normalized=${expectedNormalized})`,
        {
          matchedBy: semanticMatched
            ? "semantic"
            : normalizedMatched
              ? "normalized"
              : "variant",
          lotRefs,
        },
      );
      return {
        ok: true,
        body: fallbackBody,
        normalizedExpected: expectedNormalized,
        lotRefs,
      };
    }

    if (attempt < LOT_READ_ATTEMPTS) {
      onLog(
        "debug",
        `Preapurement lot not matched on attempt ${attempt}/${LOT_READ_ATTEMPTS} — expected='${expectedNormalized}' found=[${lotRefs.join(", ") || "none"}], retrying...`,
      );
      await page.waitForTimeout(900 + attempt * 150);
      await waitForBadrIdle(conn, onLog, "preapurement table", 60000);
    }
  }

  const preapCountText =
    (await page
      .locator("td:has-text('Nombre total des préapurements')")
      .first()
      .innerText({ timeout: 3000 })
      .catch(() => "")) ||
    (await page
      .locator("body")
      .innerText({ timeout: 5000 })
      .then((text) => {
        const normalizedBody = toUpperCompact(text);
        const m = normalizedBody.match(
          /NOMBRE TOTAL DES PREAPUREMENTS[^0-9]*(\d+)/,
        );
        return m ? m[1] : "";
      })
      .catch(() => ""));
  const preapCountMatch = String(preapCountText).match(/(\d+)/);
  const totalPreap = preapCountMatch ? Number(preapCountMatch[1]) : 0;

  const sameDumSuffix = String(expectedNormalized).split("/")[1] || "";
  const suffixMatched = lotRefs.some((lot) =>
    lotMatchesExpectedDum(lot, expectedBase, sameDumSuffix),
  );

  if (totalPreap > 0 && suffixMatched) {
    onLog(
      "warn",
      `⚠ Preapurement exact lot not found, but fallback accepted (total=${totalPreap}, suffix=/${sameDumSuffix})`,
      { expectedLot, normalizedExpected: expectedNormalized, lotRefs },
    );
    return {
      ok: true,
      body: lastBody,
      normalizedExpected: expectedNormalized,
      lotRefs,
      fallbackAccepted: true,
    };
  }

  onLog("error", `✗ Preapurement lot not found: ${expectedLot}`, {
    normalizedExpected: expectedNormalized,
    lotRefs,
    totalPreap,
  });

  return {
    ok: false,
    body: lastBody,
    normalizedExpected: expectedNormalized,
    lotRefs,
    totalPreap,
  };
};

const clickSecondValidate = async (conn, onLog) => {
  const page = conn.page;

  await ensureNoBadrInternalError(conn, onLog, "second validate start");

  // Baseline for the F5 response watcher: a « Request Rejected » answer to
  // THIS VALIDER call (at any time after this point) means the PrimeFaces
  // callback will never fire and the "Traitement en cours" overlay will stay.
  const f5Since = Date.now();

  onLog("debug", "Clicking VALIDER button...");
  await clickWhenBadrReady(
    conn,
    onLog,
    [
      "#secure__2003",
      "a[id*='2003']:has-text('VALIDER')",
      "a.ui-menuitem-link:has-text('VALIDER')",
    ],
    "VALIDER",
  );
  onLog("debug", "✓ VALIDER clicked");

  await page.waitForTimeout(1500);

  // Under load the validation request keeps BADR's overlay up for a long time.
  // Wait for it to really finish before reading the result — otherwise we
  // report "Validation successful" while BADR is still working and the next
  // click (SIGNER) hits the overlay.
  // F5 refusal / stuck overlay: don't wait the whole 5-minute busy timeout —
  // give up as soon as F5 refused the call, or after validationStuckMs, so the
  // DUM loop refreshes the page (it lands back on Accueil) and retries.
  const { idle, elapsedMs, f5, stuck } = await waitForBadrIdle(
    conn,
    onLog,
    "validation",
    config.busy.waitMs,
    { stuckMs: config.busy.validationStuckMs, f5Since },
  );
  if (!idle) {
    const secs = Math.round(elapsedMs / 1000);
    onLog(
      "warn",
      f5
        ? `⚠ F5 rejected the VALIDER request (support ID ${conn.lastF5XhrInfo?.supportId || conn.lastSupportId || "?"}) — refreshing the page (back to Accueil) and retrying...`
        : `⚠ 'Traitement en cours' stuck for ${secs}s${stuck ? "" : " (timeout)"} — refreshing the page (back to Accueil) and retrying...`,
    );
    throw new Error(
      `${BADR_BUSY_PREFIX}: validation ${f5 ? "refused by F5" : "stuck"} after ${secs}s — refresh + retry`,
    );
  }

  const errorMessage = await firstVisible(page, [
    ".ui-messages-error",
    ".ui-message-error",
    "#msg-error .ui-messages-error",
  ]);

  if (errorMessage) {
    const errorText = await errorMessage.loc
      .innerText()
      .catch(() => "Unknown error");
    onLog("error", `✗ Validation error: ${errorText}`);
    throw new Error("Validation returned an error message: " + errorText);
  }

  await ensureNoBadrInternalError(conn, onLog, "second validate done");
  onLog("debug", "✓ Validation successful");
};

/**
 * @param {() => void} [onConfirmed] called when a click on "Oui" is attempted — from
 *   that moment the declaration may be signed on BADR, so the caller must not
 *   treat a later failure as "safe to redo from scratch".
 */
const signDeclaration = async (conn, onLog, onConfirmed) => {
  const page = conn.page;

  await ensureNoBadrInternalError(conn, onLog, "sign declaration start");

  onLog("debug", "Clicking SIGNER menu item...");
  await clickWhenBadrReady(
    conn,
    onLog,
    [
      "#secure_2018",
      "a[id*='2018']:has-text('SIGNER')",
      "a.ui-menuitem-link:has-text('SIGNER')",
    ],
    "SIGNER",
  );
  onLog("debug", "✓ SIGNER menu clicked");

  await page.waitForTimeout(600);

  onLog("debug", "Confirming signature dialog (clicking Oui)...");
  // The consent dialog can take a while to appear when BADR is loaded.
  await clickWhenBadrReady(
    conn,
    onLog,
    [
      "#j_id_47_1\\:j_id_47_5",
      "button.ui-confirmdialog-yes",
      "button:has-text('Oui')",
    ],
    "SIGNER confirmation (Oui)",
    Math.min(config.busy.waitMs, 120000),
    // Flag as soon as a click on Oui is ATTEMPTED: even if Playwright reports
    // an error, BADR may have received it and signed.
    () => onConfirmed?.(),
  );
  onLog("debug", "✓ Signature confirmed");

  onLog("debug", "Waiting for signing process to complete...");
  await waitForSigningReady(conn, onLog);

  // Extra wait to ensure page is fully stable
  await page.waitForTimeout(600);
  await ensureNoBadrInternalError(conn, onLog, "sign declaration done");
  onLog("debug", "✓ Page stabilized");
};

const verifyPdfSaved = async (targetPath) => {
  const exists = await fs.pathExists(targetPath);
  if (!exists) {
    return { ok: false, reason: "PDF file not found on disk after print" };
  }

  const stats = await fs.stat(targetPath).catch(() => null);
  const size = stats?.size || 0;
  if (size < 1024) {
    return {
      ok: false,
      reason: `PDF file is too small (${size} bytes), likely invalid`,
      size,
    };
  }

  return { ok: true, size };
};

/**
 * Click IMPRIMER assuming the blocking overlay has already been cleared
 * externally.  Does NOT call waitForNoBlockingOverlay – the caller must do
 * that before setting up the download listener to avoid a timeout race.
 */
const clickImprimerDirect = async (page) => {
  await unhideImprimerButton(page);
  const hit = await firstVisible(page, IMPRIMER_CLICK_SELECTORS, 4000);
  if (hit) {
    try {
      await clickHuman(hit.loc, { timeout: 8000 });
      return true;
    } catch {
      // fall through to JS click
    }
  }
  // Direct JS invocation (most reliable; avoids pointer-event checks)
  return page.evaluate(() => {
    const a =
      document.querySelector("#secure_imprimer") ||
      [...document.querySelectorAll("a.ui-menuitem-link")].find((el) =>
        (el.textContent || "").trim().startsWith("IMPRIMER"),
      );
    if (!a) return false;
    a.removeAttribute("hidden");
    a.style.removeProperty("display");
    a.click();
    return true;
  });
};

/**
 * Poll ~/Downloads for a new PDF that was not in `knownFiles` at the time
 * the snapshot was taken.  Copies it to `targetPath` and removes the
 * original.  Returns true when a valid file is saved, false after timeout.
 *
 * Rationale: when Playwright is connected via CDP to a user-opened Edge
 * instance, the browser's download pipe is not managed by Playwright, so
 * the 'download' event is never emitted.  The file still lands in the OS
 * Downloads directory however.
 */
const waitForNewPdfInDownloads = async (knownFiles, targetPath, onLog) => {
  const downloadsDir = path.join(os.homedir(), "Downloads");
  const deadline = Date.now() + 35000; // 35 s window

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 900));

    let files;
    try {
      files = await fs.readdir(downloadsDir);
    } catch {
      continue;
    }

    const newPdfs = files.filter(
      (f) =>
        !knownFiles.has(f) &&
        f.toLowerCase().endsWith(".pdf") &&
        !f.toLowerCase().endsWith(".crdownload"),
    );

    for (const filename of newPdfs) {
      const srcPath = path.join(downloadsDir, filename);
      // Confirm download is complete (file size stable over ~1 s)
      const stat1 = await fs.stat(srcPath).catch(() => null);
      if (!stat1 || stat1.size < 1024) continue;
      await new Promise((r) => setTimeout(r, 1000));
      const stat2 = await fs.stat(srcPath).catch(() => null);
      if (!stat2 || stat2.size !== stat1.size) continue;

      onLog("debug", `✓ New PDF detected in Downloads folder: ${filename}`);
      await fs.ensureDir(path.dirname(targetPath));
      await fs.copy(srcPath, targetPath, { overwrite: true });
      await fs.remove(srcPath).catch(() => {});
      return true;
    }
  }
  return false;
};

const printAndSave = async (conn, targetPath, onLog) => {
  const page = conn.page;
  await fs.ensureDir(path.dirname(targetPath));

  await ensureNoBadrInternalError(conn, onLog, "print start");

  onLog("debug", "Waiting for IMPRIMER button to be ready...");

  // ── Phase 0: clear the blocking overlay BEFORE registering any download
  // listener.  The overlay can take 60-90 s to disappear after signing; if
  // the download promise were started now it would expire while we wait.
  await page.waitForTimeout(1200);
  await waitForNoBlockingOverlay(page, Math.min(config.timeout, 90000));
  onLog(
    "debug",
    "✓ Overlay cleared – waiting for IMPRIMER to appear in DOM...",
  );

  // After a long signing, BADR rebuilds the left-panel menu asynchronously.
  // Wait for #secure_imprimer to be attached to the DOM before starting
  // click attempts — otherwise all JS evaluate() calls return false.
  const imprimerAttached = await page
    .locator('#secure_imprimer, a.ui-menuitem-link:has-text("IMPRIMER")')
    .first()
    .waitFor({ state: "attached", timeout: 30000 })
    .then(() => true)
    .catch(() => false);
  if (!imprimerAttached) {
    onLog(
      "warn",
      "IMPRIMER element not found in DOM after 30s — will try JS click anyway",
    );
  } else {
    onLog("debug", "✓ IMPRIMER present in DOM – starting print attempts");
  }

  const downloadsDir = path.join(os.homedir(), "Downloads");
  let lastError = "";

  for (let attempt = 1; attempt <= PRINT_ATTEMPTS; attempt++) {
    await ensureNoBadrInternalError(conn, onLog, `print attempt ${attempt}`);

    // Re-show the button – BADR hides it in its own onclick handler after
    // every click, so each retry needs to un-hide it first.
    await unhideImprimerButton(page);

    // Fresh Downloads snapshot per attempt so we only detect files that
    // appear AFTER this particular click.
    const downloadsSnapshot = new Set(
      await fs.readdir(downloadsDir).catch(() => []),
    );

    // Start Downloads-folder monitor concurrently.  In CDP-connected mode
    // Playwright may not emit 'download' events; the file still lands in the
    // user's OS Downloads directory, so we poll for it in parallel.
    const downloadsCheckPromise = waitForNewPdfInDownloads(
      downloadsSnapshot,
      targetPath,
      onLog,
    );

    // Register Playwright event listeners NOW – overlay is clear, click is
    // imminent, so the 90-s window will not expire before the file arrives.
    const downloadPromise = Promise.race([
      page
        .waitForEvent("download", { timeout: PRINT_DOWNLOAD_TIMEOUT_MS })
        .catch(() => null),
      conn.context
        .waitForEvent("download", { timeout: PRINT_DOWNLOAD_TIMEOUT_MS })
        .catch(() => null),
    ]);

    onLog(
      "debug",
      `Attempting to click IMPRIMER (attempt ${attempt}/${PRINT_ATTEMPTS})...`,
    );

    // clickImprimerDirect does NOT call waitForNoBlockingOverlay again;
    // the overlay is already clear at this point.
    const imprimerClicked = await clickImprimerDirect(page);
    if (!imprimerClicked) {
      lastError = "Could not click IMPRIMER";
      onLog("warn", `${lastError} on attempt ${attempt}`);
      await page.waitForTimeout(1000);
      continue;
    }

    onLog("debug", "✓ IMPRIMER clicked");
    onLog("debug", "Waiting for PDF download...");

    // Wait for the Playwright event (up to 90 s).
    const download = await downloadPromise;

    if (download) {
      // ── Playwright captured the download event ──────────────────────────
      const tempPath = `${targetPath}.part`;
      await fs.remove(tempPath).catch(() => null);
      await download.saveAs(tempPath);
      await ensureNoBadrInternalError(conn, onLog, "print saveAs done");
      await fs.move(tempPath, targetPath, { overwrite: true });

      const pdfCheck = await verifyPdfSaved(targetPath);
      if (!pdfCheck.ok) {
        lastError = pdfCheck.reason;
        onLog("warn", `Printed file invalid (attempt ${attempt})`, {
          reason: pdfCheck.reason,
        });
        await fs.remove(targetPath).catch(() => null);
        await page.waitForTimeout(800);
        continue;
      }

      await ensureNoBadrInternalError(conn, onLog, "print done");
      onLog("info", "✓ PDF SAVED", {
        filename: path.basename(targetPath),
        fullPath: targetPath,
        size: pdfCheck.size,
      });
      return;
    }

    // ── Playwright event not received – check the Downloads folder
    // (already polling in background since before the click).
    onLog(
      "debug",
      "Playwright download event not captured – awaiting Downloads folder check...",
    );
    const foundInDownloads = await downloadsCheckPromise;
    if (foundInDownloads) {
      const pdfCheck = await verifyPdfSaved(targetPath);
      if (pdfCheck.ok) {
        await ensureNoBadrInternalError(conn, onLog, "print done (downloads)");
        onLog("info", "✓ PDF SAVED (via Downloads folder fallback)", {
          filename: path.basename(targetPath),
          fullPath: targetPath,
          size: pdfCheck.size,
        });
        return;
      }
      lastError = "Downloaded file failed validation";
    } else {
      lastError =
        "No PDF captured after IMPRIMER (Playwright event + Downloads folder both empty)";
    }

    onLog("warn", `${lastError} (attempt ${attempt})`);
    await page.waitForTimeout(1200);
  }

  throw new Error(
    `Print failed after ${PRINT_ATTEMPTS} attempts: ${lastError || "unknown print error"}`,
  );
};

/**
 * Recovery flow: navigate to DEDOUANEMENT → Services → Rechercher par référence,
 * fill the definitive serie/key, load the declaration, then IMPRIMER → save PDF.
 * Used when a DUM was already signed (ALREADY_SIGNED) but PDF was never saved.
 */
const reprintBySerieRef = async (
  conn,
  { bureau, regime, year, serie, key },
  pdfPath,
  onLog,
) => {
  const page = conn.page;

  // The definitive reference is only searchable via
  // DEDOUANEMENT → Services → Rechercher par référence.
  // ("Modifier une déclaration" only accepts provisional references.)
  onLog("debug", "Reprint: expanding DEDOUANEMENT menu...");
  const openedMenu = await clickFirst(page, [
    "h3.ui-panelmenu-header:has-text('DEDOUANEMENT')",
    "h3:has-text('DEDOUANEMENT')",
    ".ui-panelmenu-header a:has-text('DEDOUANEMENT')",
  ]);
  if (!openedMenu) throw new Error("Reprint: could not open DEDOUANEMENT menu");
  // Give the panel time to fully expand before looking for child items.
  await page.waitForTimeout(1000);

  onLog("debug", "Reprint: clicking Services...");
  // The Services item is a collapsible sub-panel whose <a> has nested spans.
  // No force click: human click first; if it fails, wait for the veil to clear
  // (waitVeilClear) and click normally again with a longer timeout.
  const servicesHit = await firstVisible(
    page,
    [
      "a#_2051",
      "a.ui-menuitem-link:has-text('Services')",
      "a:has-text('Services')",
    ],
    3000,
  );
  if (!servicesHit)
    throw new Error("Reprint: could not find Services menu item");
  // Human click when the layer can reach the link; force click as before when
  // it cannot (covered / not hit-testable).
  try {
    await clickHuman(servicesHit.loc, { timeout: 8000 });
  } catch {
    // No force click: wait for the veil to clear, then click normally.
    await waitVeilClear(page, 15000);
    await clickHuman(servicesHit.loc, { timeout: 15000 });
  }
  await page.waitForTimeout(1000);

  onLog("debug", "Reprint: clicking Rechercher par référence...");
  // BADR opens the search form via window.open() (URL has is_popup=true).
  // Register the popup listener BEFORE the click so the event is not missed.
  const popupPagePromise = conn.context
    .waitForEvent("page", { timeout: 8000 })
    .catch(() => null);

  const clickedSearch = await clickFirst(page, [
    "a:has-text('Rechercher par r\u00e9f\u00e9rence')",
    "span.ui-menuitem-text:has-text('Rechercher par r\u00e9f\u00e9rence')",
    "a[title*='Rechercher par r']",
    "a:has-text('Rechercher par reference')",
  ]);
  if (!clickedSearch)
    throw new Error("Reprint: could not click 'Rechercher par référence'");

  onLog(
    "debug",
    "Reprint: waiting for reference search popup/frame to load...",
  );

  let searchCtx = null;
  let popupPage = null; // set when the form lives in a popup Page, not a frame

  // Phase 1 – popup window (most common: BADR uses window.open)
  const maybePopup = await popupPagePromise;
  if (maybePopup) {
    onLog("debug", "Reprint: popup window detected, waiting for form...");
    try {
      await maybePopup.waitForLoadState("domcontentloaded", { timeout: 8000 });
      const bureauVis = await maybePopup
        .locator('input[name="rootForm:_bureauId"]')
        .isVisible({ timeout: 5000 })
        .catch(() => false);
      if (bureauVis) {
        searchCtx = maybePopup;
        popupPage = maybePopup;
        onLog("debug", "Reprint: ✓ search form ready in popup window");
      }
    } catch (popupErr) {
      onLog("warn", `Reprint: popup form check failed: ${popupErr.message}`);
    }
  }

  // Phase 2 fallback – scan all context pages and their frames
  if (!searchCtx) {
    onLog(
      "debug",
      "Reprint: scanning all context pages/frames for search form...",
    );
    const frameWaitStart = Date.now();
    while (Date.now() - frameWaitStart < 10000) {
      await ensureNoBadrInternalError(conn, onLog, "reprint: wait for form");
      const allCtxPages = conn.context.pages();
      const candidates = [
        ...allCtxPages,
        ...allCtxPages.flatMap((pg) => pg.frames()),
      ];
      for (const ctx of candidates) {
        try {
          const url = typeof ctx.url === "function" ? ctx.url() : "";
          const inSearchPage = url.includes("ded_recherche_reference");
          const bureauVis = await ctx
            .locator('input[name="rootForm:_bureauId"]')
            .isVisible({ timeout: 600 })
            .catch(() => false);
          if (bureauVis || inSearchPage) {
            const confirmed = await ctx
              .locator('input[name="rootForm:_bureauId"]')
              .isVisible({ timeout: 1500 })
              .catch(() => false);
            if (confirmed) {
              searchCtx = ctx;
              if (allCtxPages.includes(ctx) && ctx !== page) popupPage = ctx;
              break;
            }
          }
        } catch (_) {
          // detached frame/page — ignore
        }
      }
      if (searchCtx) break;
      await page.waitForTimeout(400);
    }
  }

  if (!searchCtx) throw new Error("Reprint: search form did not appear");
  onLog("debug", "Reprint: ✓ search form ready");

  // Helper: fill a named input inside searchCtx
  const fillNamed = async (name, value) => {
    const loc = searchCtx.locator(`input[name="${name}"]`).first();
    const visible = await loc.isVisible({ timeout: 2000 }).catch(() => false);
    if (!visible) return false;
    await humanType(loc, value);
    return true;
  };

  onLog("debug", "Reprint: filling search form...", {
    bureau,
    regime,
    year,
    serie,
    key,
  });

  if (
    !(await fillNamed("rootForm:_bureauId", bureau || config.badr.bureauCode))
  )
    throw new Error("Reprint: could not fill Bureau");
  if (
    !(await fillNamed("rootForm:_regimeId", regime || config.badr.regimeCode))
  )
    throw new Error("Reprint: could not fill Regime");
  if (!(await fillNamed("rootForm:_anneeId", year || config.badr.year)))
    throw new Error("Reprint: could not fill Year");
  if (!(await fillNamed("rootForm:_serieId", serie)))
    throw new Error("Reprint: could not fill Serie");
  if (!(await fillNamed("rootForm:_cleId", key)))
    throw new Error("Reprint: could not fill Key");

  // Check "Déclaration enregistrée" checkbox — required for definitive references.
  onLog("debug", "Reprint: checking 'Déclaration enregistrée' checkbox...");
  try {
    const chkInput = searchCtx
      .locator('input[name="rootForm:selectcheckbxDecEnreg_input"]')
      .first();
    const chkExists = (await chkInput.count().catch(() => 0)) > 0;
    if (chkExists) {
      const isChecked = await chkInput.isChecked().catch(() => false);
      if (!isChecked) {
        // Click the visible .ui-chkbox-box wrapper (PrimeFaces hides the real input)
        const chkBox = searchCtx.locator(".ui-chkbox-box").first();
        try {
          await clickHuman(chkBox, { timeout: 5000 });
        } catch {
          // No force click: wait for the veil to clear, then click normally.
          await waitVeilClear(page, 10000);
          await clickHuman(chkBox, { timeout: 8000 });
        }
        await page.waitForTimeout(300);
      }
      onLog("debug", "Reprint: ✓ Déclaration enregistrée checked");
    } else {
      onLog(
        "warn",
        "Reprint: checkbox 'Déclaration enregistrée' not found — continuing anyway",
      );
    }
  } catch (chkErr) {
    onLog(
      "warn",
      `Reprint: checkbox check failed (non-critical): ${chkErr.message}`,
    );
  }

  onLog("debug", "Reprint: clicking Valider...");
  const clicked =
    (await clickHuman(
      searchCtx
        .locator('button[id$=":btnConfirmer"], button:has-text("Valider")')
        .first(),
      { timeout: 15000 },
    )
      .then(() => true)
      .catch(() => false)) ||
    (await clickFirst(page, [
      "#rootForm\\:btnConfirmer",
      "button[id$=':btnConfirmer']",
      "button:has-text('Valider')",
    ]));
  if (!clicked) throw new Error("Reprint: could not click Valider");

  // The declaration may load in the popup page or the main page.
  const activePage = popupPage || page;

  // Wait for the declaration to load (same pattern as fillDeclarationSearch).
  const DECLARATION_LOADED_SELECTORS = [
    "a[href='#mainTab:tab0']",
    "input[id$=':nomOperateurExpediteur']",
    "#mainTab",
    "a[href='#mainTab:tab7']",
  ];
  const maxWaitMs = config.timeout;
  const loadStart = Date.now();
  let loaded = false;
  while (Date.now() - loadStart < maxWaitMs) {
    await ensureNoBadrInternalError(
      conn,
      onLog,
      "reprint: wait for declaration",
    );
    const hit = await firstPresent(activePage, DECLARATION_LOADED_SELECTORS);
    if (hit) {
      loaded = true;
      break;
    }
    await activePage.waitForTimeout(400);
  }
  if (!loaded)
    throw new Error("Reprint: declaration did not load after Valider");
  await activePage.waitForTimeout(600);

  onLog("debug", "Reprint: printing declaration...");
  // Temporarily point conn.page at the popup so printAndSave (which uses
  // conn.page internally) targets the right window.
  const _origPage = conn.page;
  if (popupPage) conn.page = popupPage;
  try {
    await printAndSave(conn, pdfPath, onLog);
  } finally {
    conn.page = _origPage;
    if (popupPage && !popupPage.isClosed()) {
      await popupPage.close().catch(() => {});
      onLog("debug", "Reprint: popup closed");
    }
  }

  const check = await verifyPdfSaved(pdfPath);
  if (!check.ok)
    throw new Error(`Reprint: PDF verification failed — ${check.reason}`);

  onLog("info", `✓ Reprint saved: ${path.basename(pdfPath)}`);
};

// Log lines that mean "a DUM just got done" (main pass and recovery passes).
// Failures deliberately don't count: an LTA whose DUMs keep failing is not
// advancing, and must still be reported as stuck.
const DUM_DONE_LOG = /(SUCCESS|SKIPPED) - DUM \d+/;

/**
 * Per-LTA "chrono" watchdog. The LTA gets a time budget; once it is over budget
 * it is reported as stuck ONLY if no DUM has been completed for `stallMs`.
 *
 * A fixed deadline alone raised false "Signature Failed" emails: when BADR is
 * slow (signing loader ~1 min per DUM) an LTA runs past its budget while still
 * completing a DUM every ~1.5 min. Over budget + still advancing = `onSlow`
 * (once, log only); over budget + no DUM done for `stallMs` = `onStuck`.
 */
export const createLtaWatchdog = ({ budgetMs, stallMs, onSlow, onStuck }) => {
  let lastProgressAt = Date.now();
  let slowReported = false;
  let timer = null;

  const check = () => {
    const idleMs = Date.now() - lastProgressAt;
    if (idleMs >= stallMs) {
      timer = null;
      onStuck(idleMs);
      return;
    }
    if (!slowReported) {
      slowReported = true;
      onSlow();
    }
    // Re-check at the moment the current idle period would reach stallMs.
    timer = setTimeout(check, stallMs - idleMs);
  };
  timer = setTimeout(check, budgetMs);

  return {
    markProgress: () => {
      lastProgressAt = Date.now();
    },
    // A planned wait (hourly DUM cap) is not a stall: idle time starts counting
    // only when it ends.
    hold: (ms) => {
      lastProgressAt = Date.now() + ms;
    },
    clear: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
};

export const runSigningJob = async ({
  parsedLtas,
  shipperByFileName,
  onLog,
}) => {
  const conn = new BADRConnection();
  // Surface cookie-clear recovery steps in the UI/job log (pino alone was
  // invisible in the signing-PC log, which made a compliant stop look opaque).
  if (typeof onLog === "function") conn.f5UiLog = onLog;
  // Startup guard (badr_block_state.json, written when the F5 fuse tripped):
  // while the IP cooldown has not expired, refuse to start — hammering a
  // penalised IP only extends the block (Python startup_guard).
  try {
    await assertNotBlocked(onLog);
  } catch (blockedErr) {
    // F5 alert: a start refused by the active cooldown is an F5 consequence the
    // team must see too.
    if (isBlockedError(blockedErr)) {
      notifyF5Event(
        {
          phase: "stop",
          kind: "cooldown",
          stage: "démarrage (badr_block_state.json)",
          error: blockedErr.message,
          stop: true,
        },
        onLog,
      );
    }
    throw blockedErr;
  }
  try {
    await conn.connect();
  } catch (connectErr) {
    // The 30-min cooldown (badr_block_state.json) is for the IP-LEVEL stops
    // only (R16): F5 doc failure mode 4 (no HTTP answer at all — new TCP
    // killed at TLS / fresh browser hangs) and the fuse (8 refusals with no
    // DUM done). Nothing in code helps then → record the cooldown so the next
    // launch is refused until it expires (never hammer a penalised IP).
    //
    // A sticky « Request Rejected » on the login POST (kind login/sticky — the
    // form stayed up because F5 refused the XHR) is NOT an IP penalty (R15):
    // navigateAndLogin already cleared the cookies + reloaded once, and
    // waiting never helps it → never write a cooldown for it (writing one is
    // what blocked the next start for 30 min on 26/12 21:15).
    if (isF5Error(connectErr) && ["ipblock", "fuse"].includes(connectErr.kind)) {
      const cooldownMin = config.f5?.blockCooldownMin ?? 30;
      await writeBlockState({
        reason: connectErr.message,
        cooldownMin,
      }).catch(() => {});
      onLog(
        "error",
        `⛔ F5 ${connectErr.kind === "ipblock" ? "ne répond pas (blocage IP/TLS niveau réseau)" : "fuse déclenchée (trop de refus sans DUM signé)"} — refroidissement ${cooldownMin} min écrit dans badr_block_state.json. Ne pas relancer avant expiration.`,
      );
    } else if (
      isF5Error(connectErr) &&
      ["login", "sticky"].includes(connectErr.kind)
    ) {
      onLog(
        "error",
        `⛔ F5 « Request Rejected » au login (${connectErr.kind}) — rejet collant des cookies, pas un blocage IP : aucun refroidissement écrit.`,
      );
    }
    // Every F5 failure at connect/login is emailed (ipblock has no wire
    // detection event, so this stop email is the only alert for it).
    if (isF5Error(connectErr)) {
      notifyF5Event(
        {
          phase: "stop",
          kind: connectErr.kind,
          supportId: connectErr.supportId || "",
          stage: "connexion / login initial",
          error: connectErr.message,
          cooldownWritten: ["ipblock", "fuse"].includes(connectErr.kind),
          stop: true,
        },
        onLog,
      );
    }
    throw connectErr;
  }

  // Expose the live connection so any failure path (chrono timeout, job crash,
  // process stop) can screenshot the current BADR screen for the failure email.
  setActiveConnection(conn);
  resetFailureNotifications();

  const results = [];

  // Per-LTA "chrono" watchdogs (see createLtaWatchdog). Each alerts if its LTA
  // is over its expected time (dumCount * min/DUM) AND has stopped advancing.
  // Kept in a job-scoped map so we can clear them on completion / job abort.
  const chronoTimers = new Map();
  const clearChrono = (ltaRef) => {
    const t = chronoTimers.get(ltaRef);
    if (t) {
      t.clear();
      chronoTimers.delete(ltaRef);
    }
  };

  try {
    for (const lta of parsedLtas) {
    const normalLtaFolder = path.join(
      config.directories.signedLtas,
      `LTA N° ${lta.ltaRef}`,
    );
    const readyLtaFolder = path.join(
      config.directories.signedLtas,
      `LTA N° ${lta.ltaRef} READY`,
    );
    const problemLtaFolder = path.join(
      config.directories.signedLtas,
      `LTA N° ${lta.ltaRef} PROBLEM`,
    );
    const readyExists = await fs.pathExists(readyLtaFolder);
    const problemExists = await fs.pathExists(problemLtaFolder);
    const testLtaFolder = path.join(
      config.directories.signedLtas,
      `LTA N° ${lta.ltaRef} TEST SANS SIGNATURE`,
    );
    const ltaFolder = config.skipSign
      ? testLtaFolder
      : problemExists
      ? problemLtaFolder
      : readyExists
        ? readyLtaFolder
        : normalLtaFolder;

    await fs.ensureDir(ltaFolder);
    // `let` (not const): after the folder is renamed to READY/PROBLEM below we
    // repoint this at the new folder so post-rename lines (READY mark, email /
    // WhatsApp result) keep landing in the LTA log instead of being silently
    // dropped by appendLtaLog (which swallows the ENOENT on the old path).
    let ltaLogPath = path.join(ltaFolder, `${lta.ltaRef}.log`);
    const csvPath = path.join(ltaFolder, "signed_series.csv");

    // Load any existing signed-series CSV so we can fast-path already-signed DUMs
    // without hitting BADR at all (avoids the "enregistrée" error entirely).
    let signedSeriesMap = await loadSignedSeriesCsv(csvPath);

    const emit = (level, message, meta = {}) => {
      onLog(level, message, meta);
      appendLtaLog(ltaLogPath, level, message, meta);
      // A DUM got done → tell the chrono watchdog this LTA is still advancing.
      if (DUM_DONE_LOG.test(message)) {
        chronoTimers.get(lta.ltaRef)?.markProgress();
      }
    };
    // Route the connection's F5 log lines (recovery steps, alert email
    // results) into this LTA's log + the UI job log too.
    conn.f5UiLog = emit;

    emit("info", `Processing LTA ${lta.ltaRef}`, {
      ltaFile: lta.fileName,
      dumsCount: lta.dums.length,
      validDums: lta.validDums,
      invalidDums: lta.invalidDums,
    });

    // Start the chrono watchdog for this LTA. Rule: 16 DUMs ≈ 20 min, i.e.
    // ~1.25 min/DUM. Past that window the LTA is only reported (WhatsApp +
    // failure email) once no DUM has been completed for stallMinutes — a slow
    // LTA that keeps advancing is logged, not alerted.
    {
      const dumCount = lta.dums.length;
      // Track the in-progress LTA so job-level / process-level failures can
      // build the "Signature Failed LTA N°{ref} ({n} DUM)" subject. This stays
      // the LTA's TOTAL DUM count — it identifies the LTA, not the workload.
      setCurrentLta(lta.ltaRef, dumCount);

      // Budget only the DUMs that still need signing. On a resumed run the
      // already-signed ones are skipped in milliseconds, so charging the full
      // count would give a uselessly loose deadline (e.g. 23 min for 18 DUM
      // when only 6 remain — a stall would go unreported for ~20 min).
      const pendingFlags = await Promise.all(
        lta.dums.map(async (d) =>
          d.isValid === false
            ? false
            : !(await fs.pathExists(
                path.join(
                  ltaFolder,
                  `DUM ${d.dumNumber} LTA N°${lta.ltaRef}.pdf`,
                ),
              )),
        ),
      );
      const pendingCount = pendingFlags.filter(Boolean).length;

      clearChrono(lta.ltaRef);
      if (config.skipSign) {
        emit(
          "warn",
          "🧪 SKIP_SIGN mode: DUMs are validated on BADR and printed, but NOT signed",
        );
      } else if (pendingCount === 0) {
        emit(
          "info",
          `⏱️ Chrono skipped for LTA ${lta.ltaRef}: nothing left to sign (${dumCount} DUM already done)`,
        );
      } else {
        const expectedMin = pendingCount * config.ltaChrono.minutesPerDum;
        const chronoMs = Math.max(60_000, Math.round(expectedMin * 60_000));
        const scope =
          pendingCount === dumCount
            ? `${dumCount} DUM`
            : `${pendingCount} of ${dumCount} DUM remaining`;
        const stallMin = config.ltaChrono.stallMinutes;
        chronoTimers.set(
          lta.ltaRef,
          createLtaWatchdog({
            budgetMs: chronoMs,
            stallMs: Math.max(60_000, Math.round(stallMin * 60_000)),
            onSlow: () =>
              emit(
                "warn",
                `⏱️ LTA ${lta.ltaRef} is slower than expected (over ~${Math.round(expectedMin)} min) but a DUM completed recently — no alert. ` +
                  `It will be reported only if no DUM completes for ${stallMin} min.`,
              ),
            onStuck: (idleMs) => {
              chronoTimers.delete(lta.ltaRef);
              const idleMin = Math.round(idleMs / 60_000);
              emit(
                "warn",
                `⏱️ Chrono alert for LTA ${lta.ltaRef}: over ~${Math.round(expectedMin)} min and no DUM completed for ${idleMin} min — sending "stuck" notifications`,
              );
              sendWhatsApp(
                `⏱️ PROBLEM - LTA ${lta.ltaRef} (${scope}) looks stuck: ` +
                  `not finished after ~${Math.round(expectedMin)} min and no DUM completed for ${idleMin} min. ` +
                  `The process may be stuck, stopped, or missing DUMs — please check.`,
                emit,
              ).catch(() => {});
              // Also email the failure with a screenshot of the current screen.
              notifyLtaFailure({
                ltaRef: lta.ltaRef,
                dumCount,
                reason:
                  `LTA ${lta.ltaRef} (${scope}) looks stuck — not finished after ` +
                  `~${Math.round(expectedMin)} min and no DUM completed for ${idleMin} min. ` +
                  `The process may be stuck or stopped.`,
                onLog: emit,
              }).catch(() => {});
            },
          }),
        );
        emit(
          "info",
          `⏱️ Chrono started for LTA ${lta.ltaRef}: expected finish in ~${Math.round(expectedMin)} min (${scope})`,
        );
      }
    }

    // Set when Edge/the page dies mid-LTA: stops the DUM loop, skips the
    // reprint recovery passes (they need a live browser) and halts the job.
    let browserClosed = false;
    // Set when the F5 fuse trips / the single reconnect of the run is spent:
    // stops the DUM loop, the reprint passes and the rest of the job (an IP
    // penalty only gets deeper by hammering — the Python app stops and reports).
    let f5Aborted = false;

    // Pass 1 = every DUM. Pass 2 = DUMs that failed in pass 1 only because
    // BADR was slow/overloaded (nothing signed), retried after a cooldown so a
    // busy BADR (December / January peaks) doesn't leave the LTA in PROBLEM.
    const deferredDums = [];
    for (let pass = 1; pass <= 2; pass++) {
      const passDums = pass === 1 ? lta.dums : [...deferredDums];
      if (pass === 2) {
        if (browserClosed || f5Aborted || passDums.length === 0) break;
        const pauseS = Math.round(config.busy.secondPassPauseMs / 1000);
        emit(
          "info",
          `⟳ Second pass for LTA ${lta.ltaRef}: retrying ${passDums.length} DUM(s) that failed because BADR was slow (${passDums.map((d) => d.dumNumber).join(", ")}) after a ${pauseS}s pause...`,
        );
        await new Promise((r) => setTimeout(r, config.busy.secondPassPauseMs));
        // Drop their pass-1 "failed" results — pass 2 records the final one.
        for (const d of passDums) {
          const idx = results.findIndex(
            (r) => r.ltaRef === lta.ltaRef && r.dumNumber === d.dumNumber,
          );
          if (idx >= 0) results.splice(idx, 1);
        }
      }
      for (const dum of passDums) {
        const pdfName = `DUM ${dum.dumNumber} LTA N°${lta.ltaRef}.pdf`;
        const pdfPath = path.join(ltaFolder, pdfName);

        const result = {
          ltaRef: lta.ltaRef,
          fileName: lta.fileName,
          dumNumber: dum.dumNumber,
          rawSerie: dum.rawSerie,
          status: "failed",
          reason: "",
          outputPdf: pdfPath,
        };

        if (dum.isValid === false || !dum.serie || !dum.key) {
          result.status = "failed";
          result.reason = dum.invalidReason || "Invalid/missing DUM series";
          emit(
            "error",
            `✗ FAILED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: ${result.reason}`,
            { sourceCell: dum.sourceCell, rawSerie: dum.rawSerie },
          );
          results.push(result);
          continue;
        }

        // Resume mode: skip DUMs that are already signed on disk.
        if (await fs.pathExists(pdfPath)) {
          result.status = "skipped";
          const doneAs = config.skipSign
            ? "validated and printed (not signed)"
            : "signed";
          result.reason = `Already ${doneAs} (existing PDF found)`;
          emit(
            "info",
            `↷ SKIPPED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef} already ${doneAs}`,
            { outputPdf: pdfPath },
          );
          results.push(result);
          continue;
        }

        // CSV pre-check: DUM was signed in a previous session (CSV entry exists)
        // but PDF is missing → reprint directly, skip the sign flow entirely.
        const csvEntry = signedSeriesMap.get(dum.dumNumber);
        if (csvEntry) {
          emit(
            "info",
            `↷ CSV MATCH - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: already signed (${csvEntry.serie}${csvEntry.key}), reprinting directly...`,
            { serie: csvEntry.serie, key: csvEntry.key },
          );
          try {
            await conn.navigateToAccueil();
            await reprintBySerieRef(
              conn,
              {
                bureau: config.badr.bureauCode,
                regime: config.badr.regimeCode,
                year: config.badr.year,
                ...csvEntry,
              },
              pdfPath,
              emit,
            );
            result.status = "success";
            result.reason = "Reprinted from CSV (signed in previous session)";
            emit(
              "info",
              `✓ SUCCESS (reprint) - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}`,
              { outputPdf: pdfPath },
            );
          } catch (reprintErr) {
            result.status = "failed";
            result.reason = `Reprint from CSV failed: ${reprintErr.message}`;
            emit(
              "error",
              `✗ FAILED (reprint) - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: ${reprintErr.message}`,
            );
          }
          results.push(result);
          continue;
        }

        // Set as soon as a click on the signature "Oui" was attempted: from then
        // on the declaration may be signed on BADR, so a failure must NOT be
        // redone from scratch (it goes to the already-signed / reprint paths).
        let signAttempted = false;
        // Set when the recovery refresh already landed back on Accueil: the
        // retry goes straight to the DUM flow instead of re-navigating.
        let skipAccueilNav = false;

        // Variable "think time" before starting this DUM — the main thing that
        // keeps the per-DUM cadence from being a giveaway-regular heartbeat.
        const thoughtMs = await humanThink(conn.page);
        if (thoughtMs > 1500) {
          emit("debug", `(paused ${(thoughtMs / 1000).toFixed(1)}s before DUM ${dum.dumNumber})`);
        }
        // 2–4 s between DUMs + at most 30 DUMs per rolling hour (Python
        // between_items_pause — config/pacing.json max_items_per_hour = 30).
        {
          const betweenMs = await betweenItems(`DUM ${dum.dumNumber}`, (ms, max) => {
            chronoTimers.forEach((timer) => timer.hold(ms));
            const resumeAt = new Date(Date.now() + ms).toLocaleTimeString("fr-FR", {
              hour: "2-digit",
              minute: "2-digit",
            });
            emit(
              "warn",
              `⏸️ Hourly limit reached (${max} DUMs per hour) — waiting ${Math.ceil(ms / 60000)} min, DUM ${dum.dumNumber} starts around ${resumeAt}. Do not close the app.`,
            );
          });
          if (betweenMs >= 1500) {
            emit(
              "debug",
              `(paused ${(betweenMs / 1000).toFixed(1)}s between DUMs — hourly cap / spacing)`,
            );
          }
        }

        try {
          // Pass 2 (end-of-LTA retry of DUMs that failed on BADR slowness) gets
          // fewer in-place attempts so a BADR that is really down can't hold
          // the LTA for too long.
          const maxInternalErrorRetries = pass === 1 ? 3 : 2;
          let done = false;
          // Start of the whole DUM (all attempts): lets the success block tell
          // whether this DUM needed an F5 recovery (then a "recovered OK" email).
          const dumStart = Date.now();

          for (let attempt = 1; attempt <= maxInternalErrorRetries; attempt++) {
            // Start of the F5 observation window for this attempt: any F5 refusal
            // (Request Rejected page or JS challenge) at/after this moment is
            // caused by THIS attempt (see server/badrF5.js). Declared BEFORE the
            // try so the catch block can read it.
            const attemptStart = Date.now();
            // Context for the F5 alert emails (LTA + DUM + attempt).
            setCurrentDum(dum.dumNumber, attempt);
            try {
              emit(
                "info",
                `Processing DUM ${dum.dumNumber} for LTA ${lta.ltaRef}${attempt > 1 ? ` (retry ${attempt}/${maxInternalErrorRetries})` : ""}`,
              );

              if (skipAccueilNav) {
                // The refresh at the end of the previous attempt already landed
                // back on Accueil — retry directly, without another full page
                // load (one more F5-screened request).
                skipAccueilNav = false;
                emit("debug", "✓ On BADR Accueil after refresh — continuing retry");
              } else {
                emit("debug", "Navigating to BADR Accueil...");
                await conn.navigateToAccueil();
                emit("debug", "✓ At BADR Accueil");
              }

              await ensureNoBadrInternalError(conn, emit, "dum flow start");
              await openModifyDeclaration(conn, emit);
              await fillDeclarationSearch(conn, dum, emit);

              const shipperCheck = await checkShipper(
                conn,
                shipperByFileName[lta.fileName] || "",
                emit,
              );
              if (!shipperCheck.ok) {
                throw new Error(
                  `Shipper mismatch. expected='${shipperCheck.expected}' actual='${shipperCheck.actual}'`,
                );
              }

              const docsCheck = await checkRequiredDocuments(conn, emit);
              if (!docsCheck.ok) {
                throw new Error(
                  "Required annexed documents not found (transport + facture)",
                );
              }

              const expectedLot = `${lta.ltaNumericRef}/${dum.dumNumber}`;
              const lotCheck = await checkPreapLot(conn, expectedLot, emit);
              if (!lotCheck.ok) {
                throw new Error(`Preapurement lot '${expectedLot}' not found`);
              }

              await clickSecondValidate(conn, emit);

              if (config.skipSign) {
                const shot = await captureScreenshot(
                  `validated-${lta.ltaRef}-dum-${dum.dumNumber}`,
                  emit,
                );
                await printAndSave(conn, pdfPath, emit);
                const unsignedPdfCheck = await verifyPdfSaved(pdfPath);
                if (!unsignedPdfCheck.ok) {
                  throw new Error(
                    `PDF verification failed after print: ${unsignedPdfCheck.reason}`,
                  );
                }
                result.status = "success";
                result.outputPdf = pdfPath;
                result.reason = "Validated and printed — not signed (test mode)";
                emit(
                  "info",
                  `✓ VALIDATED + PRINTED (not signed) - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}`,
                  { outputPdf: pdfPath, screenshot: shot?.path },
                );
                done = true;
                break;
              }
              // ── Sign + serie-change inner retry loop ───────────────────────────
              // BADR has a known UI bug: after signing the serie in the header
              // does not update and the SIGNER button remains visible.  The fix
              // is to re-click SIGNER on the same page until the serie changes
              // (up to MAX_SIGN_ATTEMPTS total clicks).
              const MAX_SIGN_ATTEMPTS = 3;
              const originalRef = `${dum.serie}${dum.key}`;
              let defRef = null;

              for (let sa = 1; sa <= MAX_SIGN_ATTEMPTS; sa++) {
                if (sa > 1) {
                  emit(
                    "warn",
                    `Serie unchanged — re-clicking SIGNER on same page (sign attempt ${sa}/${MAX_SIGN_ATTEMPTS})…`,
                  );
                }

                await signDeclaration(conn, emit, () => {
                  signAttempted = true;
                });

                // Give BADR up to 4s to refresh the header reference.
                defRef = await extractDefinitiveRef(conn.page);
                if (defRef && `${defRef.serie}${defRef.key}` === originalRef) {
                  await conn.page.waitForTimeout(2000);
                  const recheck = await extractDefinitiveRef(conn.page);
                  if (recheck) defRef = recheck;
                }

                const defRefStr = defRef ? `${defRef.serie}${defRef.key}` : null;
                if (defRefStr && defRefStr !== originalRef) {
                  emit(
                    "info",
                    `Serie changed after signing: ${originalRef} → ${defRefStr}`,
                  );
                  break; // ✅ confirmed
                }

                if (sa < MAX_SIGN_ATTEMPTS) {
                  emit(
                    "warn",
                    `Serie still unchanged (${defRefStr ?? "unreadable"}) after sign attempt ${sa}/${MAX_SIGN_ATTEMPTS}`,
                  );
                } else {
                  emit(
                    "warn",
                    `Serie unchanged after all ${MAX_SIGN_ATTEMPTS} sign attempts — proceeding to print`,
                  );
                }
              }

              // ── Persist definitive reference to CSV ───────────────────────────
              try {
                if (defRef) {
                  const defRefStr = `${defRef.serie}${defRef.key}`;
                  await appendSignedSerieCsv(
                    csvPath,
                    dum.dumNumber,
                    defRef,
                    lta.ltaRef,
                  );
                  signedSeriesMap = await loadSignedSeriesCsv(csvPath);
                  result.definitiveRef = defRefStr;
                  emit("debug", `✓ Definitive ref recorded: ${defRefStr}`, {
                    csvPath,
                  });
                } else {
                  emit(
                    "warn",
                    "Could not extract definitive reference from header table",
                  );
                }
              } catch (csvErr) {
                emit("warn", "Failed to record definitive ref in CSV", {
                  error: csvErr.message,
                });
              }

              await printAndSave(conn, pdfPath, emit);

              const finalPdfCheck = await verifyPdfSaved(pdfPath);
              if (!finalPdfCheck.ok) {
                throw new Error(
                  `PDF verification failed after print: ${finalPdfCheck.reason}`,
                );
              }

              result.status = "success";
              result.outputPdf = pdfPath;
              emit(
                "info",
                `✓ SUCCESS - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}`,
                {
                  outputPdf: pdfPath,
                },
              );
              // Progress: reset the F5 fuse counter and clear any cooldown file.
              await conn.noteProgress().catch(() => {});
              // If this DUM hit an F5 refusal and was recovered + signed, tell
              // the team the remedy worked (closes the detection → recovery loop).
              if (typeof conn.f5Since === "function" && conn.f5Since(dumStart)) {
                notifyF5Event(
                  {
                    phase: "recovery",
                    action: "dum",
                    outcome: "success",
                    kind: conn.f5LastInfo?.kind || "rejected",
                    supportId:
                      conn.f5LastInfo?.supportId || conn.lastSupportId || "",
                    ltaRef: lta.ltaRef,
                    dumNumber: dum.dumNumber,
                    attempt,
                    message: `DUM ${dum.dumNumber} signé avec succès après récupération F5 (tentative ${attempt})`,
                  },
                  emit,
                );
              }
              done = true;
              break;
            } catch (attemptError) {
              // If the declaration is already signed, don't retry — propagate immediately.
              if (isAlreadySignedError(attemptError)) throw attemptError;

              if (isBrowserClosedError(attemptError)) throw attemptError;

              // ── F5 BIG-IP ASM (server/badrF5.js) ─────────────────────────
              // Fuse: too many F5 refusals without ANY progress since the last
              // signed DUM → stop the whole run instead of hammering the IP.
              if (typeof conn.f5FuseTripped === "function" && conn.f5FuseTripped()) {
                throw new BadrF5Error(
                  `F5 a refusé ${conn.f5RefusalsSinceProgress} requêtes depuis le dernier DUM signé — arrêt (fuse, support ID ${conn.f5LastInfo?.supportId || "?"})`,
                  { kind: "fuse", supportId: conn.f5LastInfo?.supportId || "" },
                );
              }

              // F5 refusal during THIS attempt: the tiny Request Rejected page
              // OR the « Please enable JavaScript » challenge page served as
              // the HTTP 200 answer to an AJAX POST — both tracked by the
              // response watcher on the connection.
              const f5Hit =
                isF5Error(attemptError) ||
                (typeof conn.f5Since === "function" && conn.f5Since(attemptStart));
              const f5Kind = f5Hit
                ? isF5Error(attemptError)
                  ? attemptError.kind
                  : conn.f5LastInfo?.kind || ""
                : "";

              // BADR slow / overloaded — only safe to redo while nothing was
              // sent to the signature yet. Same restriction for an F5 refusal.
              const slowRetry =
                !signAttempted && isBadrSlowError(attemptError);
              // Sticky rejection exhausted / reconnect budget spent / IP-level
              // block / refused login: never retried nor backed off — the run
              // must stop (handled by the F5 STOP branch below).
              const f5HardStop =
                isF5Error(attemptError) &&
                ["sticky", "session", "ipblock", "login", "fuse"].includes(
                  attemptError.kind,
                );
              const f5Retry = !signAttempted && f5Hit && !f5HardStop;

              const shouldRetry =
                (isBadrInternalError(attemptError) ||
                  isFormNotReadyError(attemptError) ||
                  slowRetry ||
                  f5Retry) &&
                attempt < maxInternalErrorRetries;

              if (shouldRetry) {
                const reason = f5Retry
                  ? "F5 refusal (Request Rejected / JS challenge)"
                  : isFormNotReadyError(attemptError)
                    ? "Form not ready (iframe not yet rendered)"
                    : isBadrInternalError(attemptError)
                      ? "BADR internal error"
                      : "BADR slow / page not ready";
                // F5 → exponential backoff 10 s / 30 s / 60 s ±20% (Python
                // backoff_pause); otherwise let an overloaded BADR breathe.
                const f5Backoff = config.f5?.backoffMs || [10000, 30000, 60000];
                const pauseMs = f5Retry
                  ? Math.round(
                      f5Backoff[Math.min(attempt - 1, f5Backoff.length - 1)] *
                        (0.8 + Math.random() * 0.4),
                    )
                  : slowRetry
                    ? config.busy.retryPauseMs * attempt
                    : 0;
                emit(
                  "warn",
                  `${reason} on DUM ${dum.dumNumber} — ${pauseMs ? `pausing ${Math.round(pauseMs / 1000)}s, then ` : ""}${f5Retry ? "returning to Accueil and retrying" : "navigating to Accueil and retrying"} (attempt ${attempt}/${maxInternalErrorRetries})...`,
                  {
                    error: String(attemptError.message).split("\n")[0],
                    ...(f5Retry
                      ? {
                          supportId:
                            conn.f5LastInfo?.supportId || conn.lastSupportId || "",
                        }
                      : {}),
                  },
                );
                if (pauseMs) await conn.page.waitForTimeout(pauseMs);
                let recoveredAtAccueil = false;
                try {
                  // F5: Accueil button → ONE reload (the TSPD script runs) →
                  // menu back. Other errors: plain reload (previous behaviour).
                  recoveredAtAccueil = f5Retry
                    ? await recoverHomeAfterF5(conn, emit, f5Kind)
                    : await recoverFromBadrInternalError(conn, emit);
                } catch (recoverErr) {
                  if (isBrowserClosedError(recoverErr)) throw recoverErr;
                  // F5 errors here are terminal for the run: reconnect budget
                  // spent (BadrF5Error kind=session) — propagate to the abort.
                  if (isF5Error(recoverErr)) throw recoverErr;
                  // Reload/Accueil itself was slow — the next attempt starts
                  // with navigateToAccueil anyway.
                  emit("warn", "Recovery navigation was slow — retrying anyway", {
                    error: String(recoverErr.message).split("\n")[0],
                  });
                }
                if (recoveredAtAccueil) skipAccueilNav = true;
                continue;
              }

              throw attemptError;
            }
          }

          if (!done && result.status !== "success") {
            throw new Error(
              `DUM ${dum.dumNumber} did not complete after retries`,
            );
          }
        } catch (error) {
          result.reason = error.message;

          // Browser/page gone → nothing further can succeed. Record THIS DUM as
          // failed, leave the remaining DUMs untried (rather than instantly
          // "failing" them all), and abort the whole job.
          if (isBrowserClosedError(error)) {
            result.status = "failed";
            result.reason = `Browser was closed: ${error.message}`;
            emit(
              "error",
              `✗ ABORTED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: browser/page was closed — stopping the job`,
              { error: error.message },
            );
            results.push(result);
            browserClosed = true;
            break;
          }

          // F5 fuse tripped / the single reconnect of the run is spent → stop
          // the whole run: hammering a penalised IP only deepens the block.
          if (
            isF5Error(error) &&
            ["fuse", "session", "sticky", "ipblock", "login"].includes(
              error.kind,
            )
          ) {
            result.status = "failed";
            result.reason = error.message;
            emit(
              "error",
              `⛔ F5 STOP - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: ${error.message}`,
            );
            results.push(result);
            f5Aborted = true;
            // Cooldown ONLY for the IP-level stop (R16): fuse (8 refusals
            // with no DUM done) or ipblock (no HTTP answer). Sticky / login /
            // spent reconnect are not IP penalties — waiting never fixes them.
            const cooldownWritten =
              error.kind === "fuse" || error.kind === "ipblock";
            if (cooldownWritten) {
              await writeBlockState({
                reason: error.message,
                cooldownMin: config.f5?.blockCooldownMin ?? 30,
              }).catch(() => {});
            }
            // Email the team: the run is stopping because of F5 (the detection
            // and recovery-failure emails may already have been sent; this one
            // states the final consequence + cooldown).
            notifyF5Event(
              {
                phase: "stop",
                kind: error.kind,
                supportId:
                  error.supportId ||
                  conn.f5LastInfo?.supportId ||
                  conn.lastSupportId ||
                  "",
                error: error.message,
                ltaRef: lta.ltaRef,
                dumNumber: dum.dumNumber,
                stage: "traitement DUM",
                cooldownWritten,
                stop: true,
              },
              emit,
            );
            break;
          }

          if (isAlreadySignedError(error)) {
            result.status = "already_signed";
            result.reason = "Declaration already definitively registered on BADR";
            emit(
              "warn",
              `⚑ ALREADY SIGNED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef} — will attempt recovery reprint`,
              { outputPdf: pdfPath },
            );
            results.push(result);
            continue;
          }

          if (isBadrInternalError(error)) {
            result.reason =
              "BADR internal error persisted after automatic refresh/retries";
            await recoverFromBadrInternalError(conn, emit).catch(() => null);
          }

          // BADR too slow (and nothing signed yet): don't give up on the DUM —
          // retry it once more after the other DUMs of this LTA, when BADR has
          // had time to recover. Recorded as failed until then, so it still
          // counts if pass 2 can't run.
          if (
            pass === 1 &&
            !signAttempted &&
            (isBadrSlowError(error) || isBadrInternalError(error))
          ) {
            deferredDums.push(dum);
            emit(
              "warn",
              `⟳ DEFERRED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: BADR slow — will retry after the other DUMs of this LTA`,
              { error: String(error.message).split("\n")[0] },
            );
            results.push(result);
            continue;
          }

          emit(
            "error",
            `✗ FAILED - DUM ${dum.dumNumber} LTA N°${lta.ltaRef}: ${String(error.message).split("\n")[0]}`,
            {
              error: error.message,
            },
          );
        }

        results.push(result);
      }
    }

    if (config.skipSign) {
      const mine = results.filter((r) => r.ltaRef === lta.ltaRef);
      const list = (status) =>
        mine.filter((r) => r.status === status).map((r) => r.dumNumber);
      emit(
        "info",
        `🧪 Completed LTA ${lta.ltaRef} without signature: validated=${list("success").length}/${lta.dums.length}, ` +
          `failed=[${list("failed").join(", ")}], already_signed=[${list("already_signed").join(", ")}]`,
      );
      clearCurrentLta();
      // Same stop rules as the signing path below: never start the next LTA
      // after a closed browser or an F5 block.
      if (f5Aborted) {
        emit(
          "error",
          `⛔ Job stopped: F5 stopped the run during LTA ${lta.ltaRef} (fuse / IP block → cooldown written ; sticky rejection → no cooldown). ` +
            `Remaining LTAs were not started.`,
        );
      }
      if (browserClosed || f5Aborted) break;
      continue;
    }

    // ── Recovery reprint pass ──────────────────────────────────────────────
    // For DUMs marked "already_signed" (declaration was signed but PDF never
    // saved), try to reprint them using the signed_series.csv.
    const alreadySignedResults = browserClosed || f5Aborted
      ? []
      : results.filter(
          (r) => r.ltaRef === lta.ltaRef && r.status === "already_signed",
        );
    if (alreadySignedResults.length > 0) {
      // Reload CSV — may have new entries written during this run.
      const seriesMap = await loadSignedSeriesCsv(csvPath);

      emit(
        "info",
        `Recovery: attempting reprint for ${alreadySignedResults.length} already-signed DUM(s)...`,
        { csvPath },
      );

      for (const res of alreadySignedResults) {
        const pdfPath = res.outputPdf;
        if (await fs.pathExists(pdfPath)) {
          res.status = "skipped";
          res.reason = "Already signed — PDF found on disk";
          emit(
            "info",
            `↷ RECOVERY SKIPPED - DUM ${res.dumNumber}: PDF already exists`,
          );
          continue;
        }

        const refEntry = seriesMap.get(res.dumNumber);
        if (!refEntry) {
          emit(
            "warn",
            `Recovery: no signed serie found in CSV for DUM ${res.dumNumber} — cannot reprint`,
            { csvPath },
          );
          res.status = "failed";
          res.reason =
            "Already signed but no definitive serie in CSV — manual reprint needed";
          continue;
        }

        try {
          emit(
            "info",
            `Recovery: reprinting DUM ${res.dumNumber} via serie ${refEntry.serie}${refEntry.key}...`,
          );
          await conn.navigateToAccueil();
          await reprintBySerieRef(
            conn,
            {
              bureau: config.badr.bureauCode,
              regime: config.badr.regimeCode,
              year: config.badr.year,
              ...refEntry,
            },
            pdfPath,
            emit,
          );
          res.status = "success";
          res.reason = "Reprinted via recovery flow";
          emit(
            "info",
            `✓ RECOVERY SUCCESS - DUM ${res.dumNumber} LTA N°${lta.ltaRef}`,
            { outputPdf: pdfPath },
          );
        } catch (reprintErr) {
          res.status = "failed";
          res.reason = `Recovery reprint failed: ${reprintErr.message}`;
          emit(
            "error",
            `✗ RECOVERY FAILED - DUM ${res.dumNumber}: ${reprintErr.message}`,
          );
        }
      }
    }

    // ── Missing-PDF recovery ─────────────────────────────────────────────────
    // Any DUM still missing its PDF (regardless of prior status) that has a
    // CSV entry gets one more reprint attempt before we compute final status.
    {
      const ltaResultsSoFar = results.filter((r) => r.ltaRef === lta.ltaRef);
      const missingChecks = await Promise.all(
        ltaResultsSoFar.map(async (r) => ({
          r,
          missing:
            r.status !== "skipped" &&
            r.outputPdf &&
            !(await fs.pathExists(r.outputPdf)),
        })),
      );
      // Reprinting needs a live browser — skip the whole pass (and its
      // "no CSV entry" warning spam) when Edge is gone.
      const stillMissing =
        browserClosed || f5Aborted
          ? []
          : missingChecks.filter((x) => x.missing).map((x) => x.r);

      if (stillMissing.length > 0) {
        const seriesMap = await loadSignedSeriesCsv(csvPath);
        emit(
          "info",
          `Missing-PDF recovery: ${stillMissing.length} DUM(s) still need PDFs...`,
        );
        for (const res of stillMissing) {
          const refEntry = seriesMap.get(res.dumNumber);
          if (!refEntry) {
            emit(
              "warn",
              `Missing-PDF recovery: no CSV entry for DUM ${res.dumNumber} — cannot reprint`,
              { csvPath },
            );
            continue;
          }
          try {
            emit(
              "info",
              `Missing-PDF recovery: reprinting DUM ${res.dumNumber} (${refEntry.serie}${refEntry.key})...`,
            );
            await conn.navigateToAccueil();
            await reprintBySerieRef(
              conn,
              {
                bureau: config.badr.bureauCode,
                regime: config.badr.regimeCode,
                year: config.badr.year,
                ...refEntry,
              },
              res.outputPdf,
              emit,
            );
            res.status = "success";
            res.reason = "Reprinted via missing-PDF recovery";
            emit(
              "info",
              `✓ MISSING-PDF RECOVERY SUCCESS - DUM ${res.dumNumber} LTA N°${lta.ltaRef}`,
              { outputPdf: res.outputPdf },
            );
          } catch (err) {
            emit(
              "error",
              `✗ MISSING-PDF RECOVERY FAILED - DUM ${res.dumNumber}: ${err.message}`,
            );
          }
        }
      }
    }

    const ltaResults = results.filter((r) => r.ltaRef === lta.ltaRef);
    const ltaSuccess = ltaResults.filter((r) => r.status === "success").length;
    const ltaSkipped = ltaResults.filter((r) => r.status === "skipped").length;
    const ltaFailed = ltaResults.filter((r) => r.status === "failed").length;
    const expectedPdfCount = lta.dums.length;
    const existingChecks = await Promise.all(
      lta.dums.map((d) =>
        fs.pathExists(
          path.join(ltaFolder, `DUM ${d.dumNumber} LTA N°${lta.ltaRef}.pdf`),
        ),
      ),
    );
    const existingPdfCount = existingChecks.filter(Boolean).length;
    const allPdfsExist = existingPdfCount === expectedPdfCount;

    emit(
      "info",
      `Completed LTA ${lta.ltaRef} (success=${ltaSuccess}, skipped=${ltaSkipped}, failed=${ltaFailed}, pdfs=${existingPdfCount}/${expectedPdfCount})`,
    );

    const isReady = allPdfsExist && ltaFailed === 0;
    const targetFolder = isReady ? readyLtaFolder : problemLtaFolder;

    if (ltaFolder !== targetFolder) {
      if (!(await fs.pathExists(targetFolder))) {
        await fs.move(ltaFolder, targetFolder);
        // Repoint the per-LTA log at the renamed folder so subsequent lines
        // (this READY/PROBLEM mark + the email/WhatsApp result) are recorded
        // instead of being silently dropped on the now-missing old path.
        ltaLogPath = path.join(targetFolder, `${lta.ltaRef}.log`);
        for (const r of ltaResults) {
          if (r.outputPdf) {
            r.outputPdf = r.outputPdf.replace(ltaFolder, targetFolder);
          }
        }
        emit(
          isReady ? "info" : "warn",
          isReady
            ? `✓ LTA folder marked READY: ${path.basename(targetFolder)}`
            : `⚠ LTA folder marked PROBLEM: ${path.basename(targetFolder)}`,
        );
      } else {
        emit(
          "warn",
          `Target state folder already exists, keeping current folder: ${path.basename(targetFolder)}`,
        );
      }
    } else {
      emit(
        isReady ? "info" : "warn",
        isReady
          ? `✓ LTA remains READY: ${path.basename(targetFolder)}`
          : `⚠ LTA remains PROBLEM: ${path.basename(targetFolder)}`,
      );
    }

    // ── Notifications ────────────────────────────────────────────────────────
    // The LTA is done: stop its chrono watchdog and notify.
    clearChrono(lta.ltaRef);
    const dumCount = lta.dums.length;

    // Ready-to-paste mail subject, dropped into the LTA folder next to the PDFs
    // so it can be copied straight into Outlook instead of retyped. Also logged,
    // so it's copyable from the app's log panel too.
    const mawbSubject = `MAWB ${lta.ltaRef} - (${dumCount} DUM)`;
    await fs
      .writeFile(
        path.join(targetFolder, "email_subject.txt"),
        `${mawbSubject}\n`,
      )
      .catch(() => {});
    emit("info", `📋 Mail subject ready to copy: ${mawbSubject}`);

    if (isReady) {
      // Send the LTA-READY email once. A marker file guards against re-spamming
      // the recipients when an already-READY LTA is re-run (resume mode).
      // Every branch logs a reason so "no email" is never silent.
      const emailMarker = path.join(targetFolder, ".email_sent");
      if (!config.email.enabled) {
        emit(
          "warn",
          `📧 Email NOT sent for LTA ${lta.ltaRef}: email disabled (set EMAIL_ENABLED=true and EMAIL_* in .env)`,
        );
      } else if (await fs.pathExists(emailMarker)) {
        emit(
          "info",
          `📧 Email already sent for LTA ${lta.ltaRef} previously (.email_sent marker present) — skipping`,
        );
      } else {
        const pdfPaths = lta.dums.map((d) =>
          path.join(
            targetFolder,
            `DUM ${d.dumNumber} LTA N°${lta.ltaRef}.pdf`,
          ),
        );
        emit(
          "info",
          `📧 Sending LTA-READY email for ${lta.ltaRef} (${dumCount} DUM, ${pdfPaths.length} PDF)...`,
        );
        const sent = await sendLtaReadyEmail({
          ltaRef: lta.ltaRef,
          dumCount,
          pdfPaths,
          onLog: emit,
        }).catch((e) => {
          emit("error", `📧 Email error for LTA ${lta.ltaRef}: ${e.message}`);
          return false;
        });
        if (sent) {
          await fs
            .writeFile(emailMarker, new Date().toISOString())
            .catch(() => {});
        }
      }
    } else {
      // PROBLEM: missing DUMs / not completed / failures → WhatsApp + email.
      const problemDetail =
        `success=${ltaSuccess}, failed=${ltaFailed}, ` +
        `pdfs=${existingPdfCount}/${expectedPdfCount}`;
      await sendWhatsApp(
        `⚠️ PROBLEM - LTA ${lta.ltaRef} (${dumCount} DUM): finished with problems ` +
          `(${problemDetail}). Folder marked PROBLEM.`,
        emit,
      ).catch((e) =>
        emit("error", `WhatsApp error for LTA ${lta.ltaRef}: ${e.message}`),
      );
      await notifyLtaFailure({
        ltaRef: lta.ltaRef,
        dumCount,
        reason:
          `LTA ${lta.ltaRef} finished with problems (${problemDetail}). ` +
          `Folder marked PROBLEM.`,
        onLog: emit,
      }).catch(() => {});
    }

    // LTA finished (either way): no longer "in progress" for failure emails.
    clearCurrentLta();

    // Browser is gone — every remaining LTA would fail instantly too. Stop here
    // and leave them untouched so a later run can resume them cleanly.
    if (browserClosed) {
      emit(
        "error",
        `⛔ Job stopped: the browser was closed during LTA ${lta.ltaRef}. ` +
          `Remaining LTAs were not started — relaunch to resume.`,
      );
      break;
    }

    if (f5Aborted) {
      emit(
        "error",
        `⛔ Job stopped: F5 stopped the run during LTA ${lta.ltaRef} (fuse / reconnect budget / sticky rejection). ` +
          `Remaining LTAs were not started — a cooldown (badr_block_state.json) is written only after a fuse or an IP-level block.`,
      );
      break;
    }
    }
  } finally {
    // Clear any still-pending chrono watchdogs (e.g. on job abort / error).
    for (const t of chronoTimers.values()) t.clear();
    chronoTimers.clear();
  }

  return results;
};

// Step functions exported for the live validate-only test harness
// (C:/temp/hackerai_sign_task/sign_live_validate_test.mjs) — lets a run stop
// after VALIDER without touching SIGNER/IMPRIMER.
export {
  openModifyDeclaration,
  fillDeclarationSearch,
  checkShipper,
  checkRequiredDocuments,
  checkPreapLot,
  clickSecondValidate,
  recoverHomeAfterF5,
};
