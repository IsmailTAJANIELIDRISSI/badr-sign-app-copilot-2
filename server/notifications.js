import path from "path";
import os from "os";
import fs from "fs-extra";
import { config } from "./config.js";

// NOTE: `nodemailer` is imported LAZILY (dynamic import inside getTransporter),
// NOT at the top of this file. If it were a static import and the package were
// missing on a machine (npm install not run), the whole automation import graph
// would fail to load and the API server would crash on startup — which also
// prevents Edge from ever launching. Lazy-loading means a missing/broken
// nodemailer only disables email; the rest of the app keeps working.

// A no-op logger so callers may omit onLog.
const noopLog = () => {};

// Name of this app, shown in every alert email subject + body so the team can
// tell the apps apart (several apps send notifications to the same mailboxes).
export const APP_NAME = "Signature app";

let _transporter = null;

/**
 * Lazily build (and cache) the nodemailer SMTP transporter from config.email.
 * Returns null when email is disabled, credentials are missing, or nodemailer
 * is not installed.
 */
const buildTransporter = async (onLog = noopLog) => {
  if (_transporter) return _transporter;

  let nodemailer;
  try {
    nodemailer = (await import("nodemailer")).default;
  } catch {
    onLog(
      "warn",
      "Email enabled but 'nodemailer' is not installed — run `npm install nodemailer`. Skipping email.",
    );
    return null;
  }

  _transporter = nodemailer.createTransport({
    host: config.email.host,
    port: config.email.port,
    secure: config.email.secure,
    auth: { user: config.email.user, pass: config.email.pass },
  });
  return _transporter;
};

const getTransporter = async (onLog = noopLog) => {
  if (!config.email.enabled) return null;
  if (!config.email.host || !config.email.user || !config.email.pass) {
    onLog("warn", "Email enabled but EMAIL_HOST/EMAIL_USER/EMAIL_PASS incomplete — skipping email");
    return null;
  }
  // Recipients come only from .env — refuse to send to nobody, and say so.
  if (!config.email.to.length) {
    onLog(
      "warn",
      "Email enabled but EMAIL_TO is empty — set EMAIL_TO in .env (see .env.example). Skipping email.",
    );
    return null;
  }
  return buildTransporter(onLog);
};

const MB = 1024 * 1024;
const toMb = (bytes) => (bytes / MB).toFixed(1);

/**
 * Pack attachments, in order, into groups whose total size stays under
 * `maxBytes`. A single file bigger than the budget gets a group of its own.
 */
export const splitAttachmentsBySize = (attachments, maxBytes) => {
  const parts = [];
  let current = [];
  let currentBytes = 0;
  for (const att of attachments) {
    if (current.length && currentBytes + att.size > maxBytes) {
      parts.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(att);
    currentBytes += att.size;
  }
  if (current.length) parts.push(current);
  return parts;
};

/**
 * Send the "LTA READY" notification email.
 *
 * Subject:  MAWB {ltaRef} ({dumCount} DUM)     e.g. "MAWB 157-53611950 (15 DUM)"
 * Body:     empty
 * Attach:   every signed PDF for the LTA.
 *
 * SMTP servers cap the message size (Gmail: ~25 MB of attachments) and answer
 * "552 5.3.4 message exceeded size limits" above it. So when the PDFs total more
 * than config.email.maxAttachMb the LTA goes out as several emails, subject
 * suffixed "[1/N]" ... "[N/N]". Each part that is sent leaves a marker file in
 * the LTA folder, so a re-run after a partial failure only sends what is missing.
 *
 * @returns {Promise<boolean>} true if the email (every part of it) was sent.
 */
export const sendLtaReadyEmail = async ({ ltaRef, dumCount, pdfPaths, onLog = noopLog }) => {
  const transporter = await getTransporter(onLog);
  if (!transporter) return false;

  // Keep only attachments that really exist on disk.
  const attachments = [];
  for (const p of pdfPaths || []) {
    if (p && (await fs.pathExists(p))) {
      const { size } = await fs.stat(p);
      attachments.push({ filename: path.basename(p), path: p, size });
    }
  }

  if (attachments.length === 0) {
    onLog("warn", `Email skipped for LTA ${ltaRef}: no PDF attachments found on disk`);
    return false;
  }

  const baseSubject = `MAWB ${ltaRef} (${dumCount} DUM)`;
  const maxBytes = config.email.maxAttachMb * MB;
  const totalBytes = attachments.reduce((sum, a) => sum + a.size, 0);
  const parts = splitAttachmentsBySize(attachments, maxBytes);
  const isSplit = parts.length > 1;
  const folder = path.dirname(attachments[0].path);

  if (isSplit) {
    onLog(
      "info",
      `📧 LTA ${ltaRef}: ${attachments.length} PDF = ${toMb(totalBytes)} MB, over the ${config.email.maxAttachMb} MB per-email limit — sending as ${parts.length} emails`,
    );
  }

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const partBytes = part.reduce((sum, a) => sum + a.size, 0);
    const label = `${i + 1}/${parts.length}`;
    const subject = isSplit ? `${baseSubject} [${label}]` : baseSubject;
    const partMarker = path.join(folder, `.email_sent_part_${i + 1}of${parts.length}`);

    if (isSplit && (await fs.pathExists(partMarker))) {
      onLog("info", `📧 Email part ${label} for LTA ${ltaRef} already sent previously — skipping`);
      continue;
    }
    if (partBytes > maxBytes) {
      onLog(
        "warn",
        `📧 "${part[0].filename}" alone is ${toMb(partBytes)} MB, over the ${config.email.maxAttachMb} MB per-email limit — the mail server may refuse it`,
      );
    }

    try {
      await transporter.sendMail({
        from: config.email.from,
        to: config.email.to,
        cc: config.email.cc,
        subject,
        text: isSplit
          ? `Partie ${label} — ${part.length} PDF sur ${attachments.length} (de « ${part[0].filename} » à « ${part[part.length - 1].filename} »).`
          : "",
        attachments: part.map(({ filename, path: filePath }) => ({ filename, path: filePath })),
      });
      onLog(
        "info",
        `📧 Email sent for LTA ${ltaRef} — "${subject}" (${part.length} PDF attached, ${toMb(partBytes)} MB) to ${config.email.to.length} recipient(s)`,
      );
      if (isSplit) {
        await fs.writeFile(partMarker, new Date().toISOString()).catch(() => {});
      }
    } catch (err) {
      const tooBig = err.responseCode === 552 || /5\.3\.4|size limit/i.test(err.message);
      onLog(
        "error",
        `📧 Email FAILED for LTA ${ltaRef}${isSplit ? ` (part ${label})` : ""}: ${err.message}` +
          (tooBig
            ? ` — message too big for the mail server (${toMb(partBytes)} MB of PDFs); lower EMAIL_MAX_ATTACH_MB in .env and re-run`
            : ""),
      );
      return false;
    }
  }
  return true;
};

// ── Failure notification state ───────────────────────────────────────────────
// The live BADR connection, so ANY failure path (chrono timeout, job crash,
// SIGINT) can grab a screenshot of whatever is currently on screen. We store the
// connection (not the page) because `conn.page` is swapped during reprint popups.
let _activeConn = null;
// The LTA currently being processed — lets job-level/process-level failures
// build the "Signature Failed LTA N°{ref} ({n} DUM)" subject.
let _currentLta = null;
// LTAs already notified this run, so a chrono timeout followed by a PROBLEM
// finish doesn't send two failure emails for the same LTA.
const _failureNotified = new Set();

export const setActiveConnection = (conn) => {
  _activeConn = conn;
};
// The DUM currently being processed (set per attempt by runSigningJob) — F5
// alert emails show the LTA + DUM + attempt they happened on.
let _currentDum = null;
export const setCurrentLta = (ltaRef, dumCount) => {
  _currentLta = ltaRef ? { ltaRef, dumCount } : null;
  _currentDum = null;
};
export const clearCurrentLta = () => {
  _currentLta = null;
  _currentDum = null;
};
export const getCurrentLta = () => _currentLta;
export const setCurrentDum = (dumNumber, attempt = 1) => {
  _currentDum = dumNumber ? { dumNumber, attempt } : null;
};
export const clearCurrentDum = () => {
  _currentDum = null;
};
export const getCurrentDum = () => _currentDum;
export const resetFailureNotifications = () => {
  _failureNotified.clear();
};

const shotPath = async (label, suffix) => {
  const shotDir = path.join(config.directories.logs, "screenshots");
  await fs.ensureDir(shotDir);
  const safe = String(label || "failure")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 60);
  return path.join(shotDir, `${safe}-${suffix}-${Date.now()}.png`);
};

/** Screenshot the BADR page. Null if the page/browser is gone. */
const captureBrowserScreenshot = async (label, onLog) => {
  const page = _activeConn?.page;
  if (!page) return null;
  try {
    if (typeof page.isClosed === "function" && page.isClosed()) return null;
    const file = await shotPath(label, "browser");
    await page.screenshot({ path: file, timeout: 15000 });
    return file;
  } catch {
    // Browser closed / crashed / detached — caller falls back to the desktop.
    return null;
  }
};

/**
 * Screenshot the whole Windows desktop — the fallback for when the browser is
 * gone and a page screenshot is impossible, so we can still see what was on
 * screen (an error dialog, a crash, the closed window, ...).
 *
 * Uses PowerShell + .NET System.Drawing, which ship with Windows — deliberately
 * no npm package, so nothing extra has to be installed on each machine.
 * Captures the full virtual screen (all monitors).
 *
 * Caveat: needs an interactive, unlocked desktop session. A locked workstation
 * or a service-mode run yields a black image.
 */
const captureDesktopScreenshot = async (label, onLog) => {
  if (process.platform !== "win32") return null;
  try {
    const file = await shotPath(label, "desktop");
    const ps = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b   = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g   = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
$bmp.Save(${JSON.stringify(file)}, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()`;

    const { execFile } = await import("child_process");
    await new Promise((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        { timeout: 20000, windowsHide: true },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    if (await fs.pathExists(file)) return file;
    return null;
  } catch (err) {
    onLog("warn", `Desktop screenshot failed: ${err.message}`);
    return null;
  }
};

/**
 * Best available screenshot: the BADR page if the browser is alive, otherwise
 * the desktop. Returns { path, source: "browser"|"desktop" } or null.
 */
export const captureScreenshot = async (label, onLog = noopLog) => {
  const browserShot = await captureBrowserScreenshot(label, onLog);
  if (browserShot) return { path: browserShot, source: "browser" };

  onLog(
    "warn",
    "Browser screenshot unavailable (page/browser closed) — capturing the desktop instead",
  );
  const desktopShot = await captureDesktopScreenshot(label, onLog);
  if (desktopShot) {
    onLog("info", "📸 Desktop screenshot captured");
    return { path: desktopShot, source: "desktop" };
  }
  return null;
};

/**
 * Send the "Signature Failed" email with a screenshot of the current interface.
 *
 * Subject: [Signature app] Signature Failed LTA N°{ref} ({n} DUM)
 * Body:    the screenshot, inline (plus the failure reason).
 *
 * @returns {Promise<boolean>} true if the email was actually sent.
 */
export const sendLtaFailedEmail = async ({
  ltaRef,
  dumCount,
  reason,
  screenshotPath,
  screenshotSource,
  onLog = noopLog,
}) => {
  const transporter = await getTransporter(onLog);
  if (!transporter) return false;

  const subject = `[${APP_NAME}] Signature Failed LTA N°${ltaRef} (${dumCount} DUM)`;
  const attachments = [];
  let html = `<p><b>Application : ${APP_NAME}</b></p><p>${reason || "Signing did not complete."}</p>`;

  if (screenshotPath && (await fs.pathExists(screenshotPath))) {
    const isDesktop = screenshotSource === "desktop";
    const caption = isDesktop
      ? "Desktop at the time of failure (the browser was closed, so the BADR page could not be captured):"
      : "BADR screen at the time of failure:";
    attachments.push({
      filename: path.basename(screenshotPath),
      path: screenshotPath,
      cid: "badrscreen",
    });
    html +=
      `<p>${caption}</p>` +
      `<p><img src="cid:badrscreen" alt="${isDesktop ? "Desktop" : "BADR screen"}" style="max-width:100%;border:1px solid #ccc"/></p>`;
  } else {
    html += `<p><i>(No screenshot available — the browser was closed and the desktop could not be captured either; the session may be locked.)</i></p>`;
  }

  try {
    await transporter.sendMail({
      from: config.email.from,
      to: config.email.to,
      cc: config.email.cc,
      subject,
      html,
      attachments,
    });
    onLog(
      "info",
      `📧 Failure email sent — "${subject}"${attachments.length ? " (screenshot attached)" : " (no screenshot)"}`,
    );
    return true;
  } catch (err) {
    onLog("error", `📧 Failure email FAILED for LTA ${ltaRef}: ${err.message}`);
    return false;
  }
};

/**
 * One-stop failure notifier: screenshot + "Signature Failed" email, deduped so
 * each LTA raises at most one failure email per run. Falls back to the current
 * LTA when the caller doesn't know it (job crash, process stop).
 * Never throws — notification problems must not break automation.
 */
export const notifyLtaFailure = async ({
  ltaRef,
  dumCount,
  reason,
  onLog = noopLog,
}) => {
  try {
    const ref = ltaRef || _currentLta?.ltaRef;
    const count = dumCount ?? _currentLta?.dumCount ?? 0;
    if (!ref) {
      onLog("warn", `📧 Failure email skipped: no LTA in progress (${reason})`);
      return false;
    }
    if (_failureNotified.has(ref)) {
      onLog("info", `📧 Failure email already sent for LTA ${ref} — skipping`);
      return false;
    }
    if (!config.email.enabled) {
      onLog(
        "warn",
        `📧 Failure email NOT sent for LTA ${ref}: email disabled (set EMAIL_ENABLED=true / re-enable in config.js)`,
      );
      return false;
    }
    _failureNotified.add(ref);
    const shot = await captureScreenshot(`failed-${ref}`, onLog);
    return await sendLtaFailedEmail({
      ltaRef: ref,
      dumCount: count,
      reason,
      screenshotPath: shot?.path,
      screenshotSource: shot?.source,
      onLog,
    });
  } catch (err) {
    onLog("error", `📧 Failure notification error: ${err.message}`);
    return false;
  }
};

/**
 * Send a WhatsApp notification to the configured personal number.
 * Currently uses CallMeBot (free, text-only, self-notifications).
 *
 * @returns {Promise<boolean>} true if the message was accepted by the provider.
 */
export const sendWhatsApp = async (message, onLog = noopLog) => {
  if (!config.whatsapp.enabled) return false;

  const provider = String(config.whatsapp.provider || "callmebot").toLowerCase();
  if (provider !== "callmebot") {
    onLog("warn", `WhatsApp provider "${provider}" not implemented — only "callmebot" is supported`);
    return false;
  }

  if (!config.whatsapp.phone || !config.whatsapp.callmebotApiKey) {
    onLog(
      "warn",
      "WhatsApp enabled but WHATSAPP_PHONE / WHATSAPP_CALLMEBOT_APIKEY missing — skipping WhatsApp",
    );
    return false;
  }

  const url =
    `https://api.callmebot.com/whatsapp.php` +
    `?phone=${encodeURIComponent(config.whatsapp.phone)}` +
    `&text=${encodeURIComponent(message)}` +
    `&apikey=${encodeURIComponent(config.whatsapp.callmebotApiKey)}`;

  try {
    const res = await fetch(url, { method: "GET" });
    const body = await res.text().catch(() => "");
    if (!res.ok) {
      onLog("error", `📱 WhatsApp FAILED (HTTP ${res.status}): ${body.slice(0, 200)}`);
      return false;
    }
    onLog("info", `📱 WhatsApp sent: ${message}`);
    return true;
  } catch (err) {
    onLog("error", `📱 WhatsApp FAILED: ${err.message}`);
    return false;
  }
};

// ── F5 BIG-IP ASM alerts ─────────────────────────────────────────────────────
// Most F5 « Request Rejected » / JS-challenge pages are recovered silently by
// the automation (cookies + reload, TSPD reload, back to Accueil). The team
// must know about EVERY refusal, EVERY automatic recovery outcome, the fuse
// and every F5 stop — so these alerts are INDEPENDENT of EMAIL_ENABLED /
// EMAIL_TO and always go to config.f5Alerts.to (the fixed on-call list =
// ismail.tajani@medafrica-log.com + medafrica.logistics.express@gmail.com).
let _f5AlertChain = Promise.resolve();
const _f5DetectionSeen = new Map();

const F5_KIND_LABELS = {
  rejected: "Request Rejected",
  challenge: "JS challenge (Please enable JavaScript)",
  sticky: "Request Rejected persistant (sticky)",
  login: "Login refusé par F5",
  fuse: "Fuse F5",
  ipblock: "Blocage IP / aucune réponse HTTP",
  session: "Session BADR / reconnexion",
  cooldown: "Cooldown actif (badr_block_state.json)",
};

const F5_ACTION_LABELS = {
  sticky: "effacement des cookies + 1 reload (page login)",
  "login-page-clear": "effacement des cookies + 1 reload (ouverture login)",
  "challenge-reload": "reload TSPD (challenge JS)",
  "accueil-after-f5": "retour Accueil après refus F5",
  dum: "DUM terminé après récupération F5",
  "login-after-f5": "login réussi après récupération F5",
  "dum-retry": "retry du DUM après F5",
};

/** Build the subject + plain-text body of an F5 alert. Pure (test-friendly). */
export const buildF5AlertEmail = (event = {}) => {
  const e = event || {};
  const when = e.at ? new Date(e.at) : new Date();
  const kindLabel = F5_KIND_LABELS[e.kind] || e.kind || "F5";
  const actionLabel = F5_ACTION_LABELS[e.action] || e.action || "";
  const where = [
    e.ltaRef ? `LTA ${e.ltaRef}` : "",
    e.dumNumber != null ? `DUM ${e.dumNumber}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
  const sidLabel = `support ID ${e.supportId || "?"}`;

  let tag;
  let phaseLabel;
  let consequence = "";
  if (e.phase === "detection") {
    phaseLabel = "DÉTECTION F5";
    tag = `⚠ DÉTECTION ${kindLabel}`;
    consequence =
      "Le script va tenter la récupération automatique (cookies + reload / reload TSPD) et poursuivre le run.";
  } else if (e.phase === "recovery") {
    const failed = e.outcome === "failed";
    phaseLabel = failed ? "RÉCUPÉRATION F5 ÉCHOUÉE" : "RÉCUPÉRATION F5 OK";
    tag = `${failed ? "⛔ ÉCHEC RÉCUPÉRATION" : "✓ RÉCUPÉRATION OK"}${
      actionLabel ? ` — ${actionLabel}` : ""
    }`;
    consequence = failed
      ? e.stop
        ? "La récupération automatique a échoué → le run est ARRÊTÉ."
        : "La récupération automatique a échoué — le script poursuit sa gestion d'erreur (voir logs)."
      : "Récupération automatique réussie — le script continue sans intervention.";
  } else if (e.phase === "fuse") {
    phaseLabel = "FUSE F5";
    tag = `⛔ FUSE ${e.sinceProgress ?? "?"}/${e.fuseLimit ?? "?"} refus sans progression`;
    consequence =
      "Trop de refus F5 sans DUM signé : la fuse arrête le run (pas de martèlement de l'IP).";
  } else if (e.phase === "stop") {
    phaseLabel = "ARRÊT DU RUN (F5)";
    tag = `⛔ ARRÊT DU RUN — ${kindLabel}`;
    consequence = e.cooldownWritten
      ? "RUN ARRÊTÉ — cooldown écrit dans badr_block_state.json ; ne pas relancer avant expiration."
      : "RUN ARRÊTÉ — les LTAs restants ne seront pas traités.";
  } else if (e.phase === "test") {
    phaseLabel = "TEST DES ALERTES F5";
    tag = "TEST — alertes F5 opérationnelles";
    consequence = "Email de test : les alertes F5 sont correctement configurées.";
  } else {
    phaseLabel = "ÉVÉNEMENT F5";
    tag = kindLabel;
  }

  let subject = `[${APP_NAME}] [BADR F5] ${tag} — ${sidLabel}`;
  if (where) subject += ` — ${where}`;
  if (subject.length > 200) subject = `${subject.slice(0, 197)}...`;

  const lines = [];
  lines.push(`Application : ${APP_NAME}`);
  lines.push(`Événement   : ${phaseLabel}`);
  lines.push(`Heure       : ${when.toLocaleString("fr-FR")} (${when.toISOString()})`);
  lines.push(`Poste       : ${e.host || os.hostname()}`);
  if (e.kind) lines.push(`Type        : ${kindLabel} (kind=${e.kind})`);
  if (e.supportId) lines.push(`Support ID  : ${e.supportId}`);
  if (e.url) lines.push(`URL         : ${e.url}`);
  if (e.source) lines.push(`Source JSF  : ${e.source}`);
  if (e.ltaRef)
    lines.push(
      `LTA         : ${e.ltaRef}${e.dumCount != null ? ` (${e.dumCount} DUM)` : ""}`,
    );
  if (e.dumNumber != null)
    lines.push(
      `DUM         : ${e.dumNumber}${e.attempt != null ? ` (tentative ${e.attempt})` : ""}`,
    );
  if (e.stage) lines.push(`Étape       : ${e.stage}`);
  if (e.action) lines.push(`Remède      : ${actionLabel || e.action}`);
  if (e.outcome)
    lines.push(
      `Résultat    : ${
        e.outcome === "success"
          ? "OK (success)"
          : e.outcome === "failed"
            ? "ÉCHEC (failed)"
            : e.outcome
      }`,
    );
  if (e.state) lines.push(`État page   : ${e.state}`);
  if (e.reason) lines.push(`Motif       : ${e.reason}`);
  if (e.error) lines.push(`Erreur      : ${String(e.error).split("\n")[0]}`);
  if (e.message) lines.push(`Détail      : ${e.message}`);
  const counts = [];
  if (e.sinceProgress != null)
    counts.push(
      `refus F5 depuis dernière progression = ${e.sinceProgress}${
        e.fuseLimit != null ? `/${e.fuseLimit}` : ""
      }`,
    );
  if (e.stickyAttempts != null)
    counts.push(
      `récupérations sticky = ${e.stickyAttempts}${
        e.stickyMax != null ? `/${e.stickyMax}` : ""
      }`,
    );
  if (e.relogins != null)
    counts.push(
      `reconnexions = ${e.relogins}${
        e.maxRelogins != null ? `/${e.maxRelogins}` : ""
      }`,
    );
  if (e.totalRefusals != null) counts.push(`refus F5 totaux du run = ${e.totalRefusals}`);
  if (counts.length) lines.push(`Compteurs   : ${counts.join(" | ")}`);
  lines.push(`Suite       : ${consequence}`);
  return { subject, text: `${lines.join("\n")}\n` };
};

const getF5AlertTransporter = async (onLog = noopLog) => {
  if (!config.f5Alerts?.enabled) return null;
  if (!config.email.host || !config.email.user || !config.email.pass) {
    onLog(
      "warn",
      "📧 F5 alert email NOT sent: EMAIL_HOST/EMAIL_USER/EMAIL_PASS incomplete in .env",
    );
    return null;
  }
  if (!config.f5Alerts.to?.length) {
    onLog("warn", "📧 F5 alert email NOT sent: F5_ALERT_TO is empty");
    return null;
  }
  return buildTransporter(onLog);
};

const sendF5AlertEmail = async (event, onLog = noopLog) => {
  const transporter = await getF5AlertTransporter(onLog);
  if (!transporter) return false;
  const { subject, text } = buildF5AlertEmail(event);
  try {
    await transporter.sendMail({
      from: config.email.from || config.email.user,
      to: config.f5Alerts.to,
      subject,
      text,
    });
    onLog(
      "info",
      `📧 F5 alert email sent — "${subject}" (${config.f5Alerts.to.length} destinataire(s))`,
    );
    return true;
  } catch (err) {
    onLog("error", `📧 F5 alert email FAILED — "${subject}": ${err.message}`);
    return false;
  }
};

/** Forget the detection-dedupe cache (tests / a new run). */
export const resetF5AlertState = () => {
  _f5DetectionSeen.clear();
};

/**
 * Email the team about an F5 event (detection / recovery / fuse / stop / test).
 * - fills LTA + DUM context from setCurrentLta()/setCurrentDum() when absent;
 * - dedupes detection alerts (same support ID, or same kind within 8 s) so a
 *   refusal seen by both the wire watcher and a DOM check sends ONE email;
 * - serialises SMTP sends in a queue and NEVER throws (alerting must not break
 *   the automation). Returns a Promise<boolean> (true = email sent).
 */
export const notifyF5Event = (event = {}, onLog = noopLog) => {
  try {
    const now = Date.now();
    const ev = {
      ...event,
      at: event.at || now,
      host: event.host || os.hostname(),
    };
    if (ev.ltaRef == null && _currentLta) ev.ltaRef = _currentLta.ltaRef;
    if (ev.dumCount == null && _currentLta) ev.dumCount = _currentLta.dumCount;
    if (ev.dumNumber == null && _currentDum) ev.dumNumber = _currentDum.dumNumber;
    if (ev.attempt == null && _currentDum) ev.attempt = _currentDum.attempt;

    if (ev.phase === "detection") {
      const keys = [`${ev.kind || "f5"}|${Math.floor(now / 8000)}`];
      if (ev.supportId) keys.push(`sid:${ev.supportId}`);
      // A DOM check runs in polling loops: once it alerted for this kind on a
      // stuck refusal page, never re-alert every 8 s (3-minute memory).
      if (ev.origin === "dom") keys.push(`${ev.kind || "f5"}|domstate`);
      const seen = keys.some((k) => {
        const t = _f5DetectionSeen.get(k);
        const ttl = k.endsWith("|domstate") ? 3 * 60 * 1000 : 15 * 60 * 1000;
        return t && now - t < ttl;
      });
      if (seen) {
        onLog("debug", "📧 F5 detection alert already sent for this event — duplicate skipped");
        return Promise.resolve(false);
      }
      for (const k of keys) _f5DetectionSeen.set(k, now);
      if (_f5DetectionSeen.size > 300) {
        for (const [k, t] of _f5DetectionSeen) {
          if (now - t > 15 * 60 * 1000) _f5DetectionSeen.delete(k);
        }
      }
    }

    _f5AlertChain = _f5AlertChain
      .then(() => sendF5AlertEmail(ev, onLog))
      .catch((err) => {
        onLog("error", `📧 F5 alert email error: ${err.message}`);
        return false;
      });
    return _f5AlertChain;
  } catch (err) {
    try {
      onLog("error", `📧 F5 alert error: ${err.message}`);
    } catch {}
    return Promise.resolve(false);
  }
};
