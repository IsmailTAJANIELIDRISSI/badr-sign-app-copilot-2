import path from "path";
import dotenv from "dotenv";
import os from "os";

dotenv.config();

const workspaceRoot = process.cwd();
const isDev = process.env.NODE_ENV !== "production";
const isElectron = process.env.ELECTRON_APP === "true";

// In dev mode, use workspace root; in production (packaged), use AppData
const userDataDir =
  isDev && isElectron
    ? workspaceRoot
    : isElectron
      ? path.join(os.homedir(), "AppData", "Local", "badr-sign-app")
      : workspaceRoot;

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toFloat = (value, fallback) => {
  const parsed = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toBool = (value, fallback = false) => {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value).toLowerCase() === "true";
};

// Parse a recipient list from an env var.
// Accepts plain addresses and Outlook-style paste, separated by ; , or newline:
//   "a@x.com; b@y.com"
//   "Nouhaila ELALLALI <nouhaila.elallali@medafrica-log.com>; Imad <imad@x.com>"
// Entries without "@" are dropped (e.g. the "Surname" half of a name split on a
// comma), which keeps a pasted Outlook list usable.
const toList = (value, fallback = []) => {
  if (value === undefined || value === null || String(value).trim() === "")
    return fallback;
  return String(value)
    .split(/[;,\n]/)
    .map((s) => s.trim())
    .filter((s) => s.includes("@"));
};

// ─────────────────────────────────────────────────────────────────────────────
// Email recipients live ONLY in .env (EMAIL_TO / EMAIL_CC) — never in this file.
//
// This file is tracked by git and the app auto-pulls on startup, so hardcoding
// per-machine recipients here caused merge conflicts that broke the app. `.env`
// is gitignored: each machine sets its own list, nothing to conflict over.
//
// Consequence: a machine with no EMAIL_TO sends NO email (logged loudly). That
// is deliberate — better a visible no-send than silently mailing wrong people.
// The production list to paste into .env is in .env.example.
//
// EXCEPTION: `f5Alerts.to` below is the fixed on-call list (same on every
// machine) for F5 « Request Rejected » / JS-challenge detection + automatic
// recovery + stop alerts. It is still overridable with F5_ALERT_TO in .env.
// ─────────────────────────────────────────────────────────────────────────────

// Test mode (machine without the BADR SIGNER button): every DUM is modified,
// checked, VALIDATED for real and printed, but left unsigned. PDFs go to the
// "... TEST SANS SIGNATURE" folder. No signed CSV, no READY/PROBLEM folder,
// no email / WhatsApp.
// ON by default on the test-sans-signe branch, so a normal launch never signs.
// SKIP_SIGN=false turns signing back on. Do NOT merge this default into main.
const skipSign = toBool(process.env.SKIP_SIGN, true);

export const config = {
  workspaceRoot,
  skipSign,
  port: toInt(process.env.PORT, 3001),
  timeout: toInt(process.env.TIMEOUT, 120000),
  headless: String(process.env.HEADLESS ?? "false").toLowerCase() === "true",
  slowMo: toInt(process.env.SLOW_MO, 50),
  isElectron,
  directories: {
    dums: process.env.DUMS_DIR || path.join(userDataDir, "dums"),
    outputs: process.env.OUTPUTS_DIR || path.join(userDataDir, "outputs"),
    logs: process.env.LOGS_DIR || path.join(userDataDir, "logs"),
    signedLtas:
      process.env.SIGNED_LTAS_DIR ||
      process.env.OUTPUTS_DIR ||
      path.join(userDataDir, "outputs"),
  },
  badr: {
    url: process.env.BADR_URL || "https://badr.douane.gov.ma:40444/badr/Login",
    password: process.env.BADR_PASSWORD || "",
    edgePath:
      process.env.EDGE_PATH ||
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    debuggingPort: toInt(process.env.BADR_CDP_PORT, 9222),
    userDataDir: process.env.BADR_PROFILE_DIR || "C:/Temp/badr-edge-profile",
    bureauCode: process.env.BADR_BUREAU_CODE || "301",
    regimeCode: process.env.BADR_REGIME_CODE || "010",
    year: process.env.BADR_YEAR || String(new Date().getFullYear()),
  },
  email: {
    // Off unless the machine's .env opts in with EMAIL_ENABLED=true.
    // Toggle email per machine from .env — never by editing this file.
    enabled: !skipSign && toBool(process.env.EMAIL_ENABLED, false),
    host: process.env.EMAIL_HOST || "smtp.gmail.com",
    port: toInt(process.env.EMAIL_PORT, 587),
    // 465 = implicit TLS (secure), 587 = STARTTLS (secure=false).
    secure: toBool(
      process.env.EMAIL_SECURE,
      toInt(process.env.EMAIL_PORT, 587) === 465,
    ),
    user: process.env.EMAIL_USER || "",
    pass: process.env.EMAIL_PASS || "",
    from: process.env.EMAIL_FROM || process.env.EMAIL_USER || "",
    // Env-only. No hardcoded fallback: unset EMAIL_TO => no email is sent.
    to: toList(process.env.EMAIL_TO, []),
    cc: toList(process.env.EMAIL_CC, []),
    // Max total size of the PDFs attached to ONE email, in MB. Attachments grow
    // ~37% when base64-encoded for SMTP, so 18 MB of PDFs ≈ 25 MB on the wire —
    // under Gmail's send limit and the usual recipient-side limits. An LTA whose
    // PDFs exceed this is split into several emails ("[1/2]", "[2/2]", ...).
    maxAttachMb: toFloat(process.env.EMAIL_MAX_ATTACH_MB, 18),
  },
  // F5 BIG-IP ASM alert emails (notifications.notifyF5Event): one email for
  // EVERY refusal/challenge detected, EVERY automatic recovery outcome (even
  // when the script recovers silently), the fuse and any F5 stop. Uses the
  // SMTP account above (EMAIL_HOST/USER/PASS) but is INDEPENDENT of
  // EMAIL_ENABLED and EMAIL_TO so the team is warned on every machine.
  // Fixed on-call list; override with F5_ALERT_TO, disable with
  // F5_ALERT_ENABLED=false.
  f5Alerts: {
    enabled: toBool(process.env.F5_ALERT_ENABLED, true),
    to: toList(process.env.F5_ALERT_TO, [
      "ismail.tajani@medafrica-log.com",
      "medafrica.logistics.express@gmail.com",
    ]),
  },
  // Import tab, Gmail source: the Gmail account that SENDS the "LTA Complet"
  // emails is read over IMAP. It is the same account as the SMTP one above, so
  // EMAIL_USER / EMAIL_PASS (a Gmail app password) are reused unless
  // IMAP_USER / IMAP_PASS say otherwise. Independent of EMAIL_ENABLED.
  imap: {
    host: process.env.IMAP_HOST || "imap.gmail.com",
    port: toInt(process.env.IMAP_PORT, 993),
    user: process.env.IMAP_USER || process.env.EMAIL_USER || "",
    pass: process.env.IMAP_PASS || process.env.EMAIL_PASS || "",
  },
  // Recipients for the manual "Envoyer par email" button (opens an Outlook
  // draft with the PDFs attached). Distinct from the automated `email.to` list
  // above. Override per machine with OUTLOOK_TO in .env; the default below is
  // the agreed To list. "Name <addr>" form is fine — Outlook parses it.
  outlookTo: toList(process.env.OUTLOOK_TO, [
    "Abderazzak Tamraoui <Abderazzak.tamraoui@medafrica-log.com>",
    "Abdelhak TACHRIFY <abdelhak.tachrify@medafrica-log.com>",
    "Amoudi Imad <imad.amoudi@medafrica-log.com>",
    "Ahmed Baazzouz <ahmed.baazzouz@medafrica-log.com>",
    "Nouhaila ORFANE <nouhaila.orfane@medafrica-log.com>",
    "OUSSAMA FARIS <OUSSAMA.FARIS@medafrica-log.com>",
    "Hamza KNINIS <hamza.kninis@medafrica-log.com>",
    "Nouhaila ELALLALI <nouhaila.elallali@medafrica-log.com>",
    "TAJANI EL IDRISSI ISMAIL <ismail.tajani@medafrica-log.com>",
  ]),
  whatsapp: {
    enabled: !skipSign && toBool(process.env.WHATSAPP_ENABLED, false),
    provider: process.env.WHATSAPP_PROVIDER || "callmebot",
    // International format, no "+" and no leading 0 (0688711066 -> 212688711066).
    phone: process.env.WHATSAPP_PHONE || "212688711066",
    callmebotApiKey: process.env.WHATSAPP_CALLMEBOT_APIKEY || "",
  },
  // Chrono rule: an LTA of 16 DUMs is expected to finish in 20 min => 1.25 min/DUM.
  // An LTA that is past (dumCount * minutesPerDum) AND has not completed a DUM
  // for stallMinutes triggers the "stuck" WhatsApp + failure email. Past the
  // budget but still signing DUMs = slow BADR, logged only.
  // Overridable via LTA_MINUTES_PER_DUM / LTA_STALL_MINUTES.
  ltaChrono: {
    minutesPerDum: toFloat(process.env.LTA_MINUTES_PER_DUM, 20 / 16),
    stallMinutes: toFloat(process.env.LTA_STALL_MINUTES, 5),
  },
  // BADR under heavy load (December / January peaks): how long we patiently
  // wait for its "busy" overlay to go away before a click, and the cooldowns
  // before retrying a DUM that failed because BADR was too slow.
  busy: {
    // Max wait for BADR's blockUI overlay / "Traitement en cours" before a
    // critical click (VALIDER, SIGNER, Oui) is given up for this attempt.
    waitMs: toInt(process.env.BADR_BUSY_WAIT_MS, 300000),
    // After a VALIDER click, if the "Traitement en cours" overlay is still up
    // after this long, treat it as stuck (typically F5 refused the AJAX call,
    // so the PrimeFaces callback never fires and the overlay never clears):
    // refresh the page (it lands back on Accueil) and retry the DUM instead of
    // waiting the whole waitMs. An F5 rejection on the wire is caught at once
    // by the response watcher in badrConnection.js, without waiting this long.
    validationStuckMs: toInt(process.env.BADR_VALIDATION_STUCK_MS, 90000),
    // Pause before an in-place retry of a DUM (× attempt number).
    retryPauseMs: toInt(process.env.BADR_BUSY_RETRY_PAUSE_MS, 15000),
    // Pause before the end-of-LTA second pass over DUMs that failed on slowness.
    secondPassPauseMs: toInt(process.env.BADR_SECOND_PASS_PAUSE_MS, 60000),
  },
  // F5 BIG-IP ASM handling (server/badrF5.js) — port of the Python app rules:
  // recognise the exact F5 response, do the ONE recovery F5 expects, resume from
  // the checkpoint. Never loop, never re-login repeatedly, never hammer an IP.
  f5: {
    // Exponential backoff on an F5 recovery, per attempt (ms, ±20% jitter).
    backoffMs: [10000, 30000, 60000],
    // Max F5 recoveries per DUM (pass 1: 3 attempts) — same as the Python
    // f5_retry_max = 3.
    maxRetriesPerDum: 3,
    // Reconnects (logins) allowed per run AFTER the initial login. The Python
    // app allows ONE (ensure_badr_session: a 2nd expiry stops the run).
    maxReconnectsPerRun: toInt(process.env.BADR_F5_MAX_RECONNECTS, 1),
    // Sticky « Request Rejected » recoveries per run (clear cookies + ONE reload
    // each — F5 doc §10.3). Not a reconnect: a refusal page is not a lost
    // session. A refusal that persists after the cookie clear stops the run.
    maxStickyRejections: toInt(process.env.BADR_F5_MAX_STICKY, 2),
    // Fuse: after this many non-beacon F5 refusals with NO DUM completed since
    // the last one, the run stops instead of hammering (each refusal can deepen
    // the IP penalty). Reset on every completed DUM / successful login.
    fuseRefusals: toInt(process.env.BADR_F5_FUSE_REFUSALS, 8),
    // Cooldown written to badr_block_state.json when the fuse trips (minutes).
    // While it has not expired, a new run refuses to start (startup guard).
    blockCooldownMin: toInt(process.env.BADR_BLOCK_COOLDOWN_MIN, 30),
  },
  // Human-like timing. The point is NOT to hide the browser (it is a real Edge
  // with a real profile) but to stop the WORK RHYTHM from looking mechanical:
  // no perfectly even cadence, no instant typing, variable think-time between
  // DUMs. Set HUMAN_TIMING=false to restore the old fixed timing.
  human: {
    enabled: String(process.env.HUMAN_TIMING ?? "true").toLowerCase() !== "false",
    // CDP human layer (server/badrStealth.js): real mouse path / CDP keyboard /
    // wheel / native file chooser + anti-remnant script on every document.
    // false = keep the timing helpers above but use plain Playwright input.
    stealth: String(process.env.HUMAN_STEALTH ?? "true").toLowerCase() !== "false",
    // Occasional typo + Backspace while typing text (never in password fields).
    // Off by default, same as the Python app (human_stealth HS_TYPOS default off).
    typos: String(process.env.HUMAN_TYPOS ?? "false").toLowerCase() === "true",
    // Small random pause before a click / after a step (ms).
    minActionMs: toInt(process.env.HUMAN_ACTION_MIN_MS, 350),
    maxActionMs: toInt(process.env.HUMAN_ACTION_MAX_MS, 1400),
    // Per-keystroke delay when typing into a field (ms).
    typeMinMs: toInt(process.env.HUMAN_TYPE_MIN_MS, 60),
    typeMaxMs: toInt(process.env.HUMAN_TYPE_MAX_MS, 180),
    // "Think time" before starting each DUM (ms). The main cadence-breaker.
    minThinkMs: toInt(process.env.HUMAN_THINK_MIN_MS, 1500),
    maxThinkMs: toInt(process.env.HUMAN_THINK_MAX_MS, 6000),
  },
  // Rate caps — same values as the Python app's config/pacing.json
  // (human_pacing.py before_action / between_items_pause): at most 40
  // actions/min (average gap >= 1.5 s, jittered), at most 30 DUMs per rolling
  // hour, a short thinking pause before each click + an occasional long pause,
  // and 2–4 s between DUMs. PACING_* names mirror the Python overrides.
  pacing: {
    enabled: String(process.env.PACING_ENABLED ?? "true").toLowerCase() !== "false",
    maxActionsPerMinute: toInt(process.env.PACING_MAX_ACTIONS_PER_MINUTE, 40),
    maxItemsPerHour: toInt(process.env.PACING_MAX_ITEMS_PER_HOUR, 30),
    thinkMinMs: toInt(process.env.PACING_THINK_MIN_MS, 100),
    thinkMaxMs: toInt(process.env.PACING_THINK_MAX_MS, 250),
    longEveryMin: toInt(process.env.PACING_LONG_EVERY_MIN, 40),
    longEveryMax: toInt(process.env.PACING_LONG_EVERY_MAX, 60),
    longMinMs: toInt(process.env.PACING_LONG_MIN_MS, 3000),
    longMaxMs: toInt(process.env.PACING_LONG_MAX_MS, 6000),
    betweenMinMs: toInt(process.env.PACING_BETWEEN_MIN_MS, 2000),
    betweenMaxMs: toInt(process.env.PACING_BETWEEN_MAX_MS, 4000),
  },
};
