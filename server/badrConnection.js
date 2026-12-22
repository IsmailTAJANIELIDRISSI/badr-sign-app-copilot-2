import fs from "fs-extra";
import { spawn, spawnSync } from "child_process";
import { chromium } from "playwright";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { humanPause, humanType } from "./human.js";
import {
  installHumanLayer,
  detachHumanLayer,
  clickHuman,
} from "./humanLayer.js";

// F5 BIG-IP ASM « Request Rejected » page: a tiny page (a few hundred bytes) with
// title/body « The requested URL was rejected … Your support ID is: NNN ». Real app
// pages are far bigger, so the size guard avoids any false positive.
const F5_REJECT_MAX_HTML = 60000;

export class BADRConnection {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.edgeProcess = null;
    this.human = null; // HumanLayer (server/badrStealth.js) when active
    this.lastSupportId = "";
    // Last time F5 answered an XHR/document with its « Request Rejected » page
    // (epoch ms) + details. A refused PrimeFaces AJAX call (VALIDER, tab
    // switch…) leaves the "Traitement en cours" blockUI overlay up forever —
    // waitForBadrIdle() watches this timestamp to refresh + retry instead of
    // waiting the whole 5-minute busy timeout.
    this.lastF5XhrAt = 0;
    this.lastF5XhrInfo = null;
  }

  /**
   * True when the current page is F5 ASM's « Request Rejected » page.
   * On this BADR portal that page is bound to the profile's ASM cookies
   * (TSPD_101 / TS* / JSESSIONID): clearing the cookies + ONE reload brings the
   * login page back. Waiting or reloading without clearing never helps.
   */
  async isF5Rejected() {
    try {
      const info = await this.page.evaluate(() => ({
        title: document.title || "",
        text: document.body ? String(document.body.innerText || "").slice(0, 3000) : "",
        len: (document.documentElement.outerHTML || "").length,
      }));
      const low = `${info.title} ${info.text}`.toLowerCase();
      const hit =
        low.includes("request rejected") ||
        low.includes("requested url was rejected");
      if (!hit || info.len > F5_REJECT_MAX_HTML) return false;
      const m = info.text.match(/support\s*id\s*is\s*:?\s*<?(\d{5,})/i);
      this.lastSupportId = m ? m[1] : "";
      return true;
    } catch {
      return false;
    }
  }

  /** Clear the automation profile's cookies (CDP Network.clearBrowserCookies). */
  async clearProfileCookies() {
    try {
      const cdp = await this.context.newCDPSession(this.page);
      await cdp.send("Network.clearBrowserCookies");
      await cdp.detach().catch(() => {});
      return true;
    } catch (e) {
      logger.warn(
        { err: e.message },
        "Network.clearBrowserCookies failed — fallback context.clearCookies()",
      );
      try {
        await this.context.clearCookies();
        return true;
      } catch (e2) {
        logger.warn({ err: e2.message }, "context.clearCookies() failed too");
        return false;
      }
    }
  }

  /** 'home' (iframeMenu / hab_index), 'session' (session-active prompt), 'login', 'unknown'. */
  async loginPageState() {
    try {
      return await this.page.evaluate(() => {
        const q = (id) => document.getElementById(id);
        const href = location.href.toLowerCase();
        const len = (document.documentElement.outerHTML || "").length;
        if (q("iframeMenu") || (href.includes("hab_index") && len > 20000))
          return "home";
        if (q("connexionForm:sessionConnexionId")) return "session";
        if (q("connexionForm:pwdConnexionId")) return "login";
        return "unknown";
      });
    } catch {
      return "unknown";
    }
  }

  /** Visible login messages (e.g. « Utilisateur ou mot de passe erroné »). */
  async loginMessages() {
    try {
      return await this.page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            ".ui-growl-message, .ui-messages-error, .ui-message-error, .ui-growl-item-container",
          ),
        )
          .filter((e) => e.offsetParent !== null)
          .map((e) => (e.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200))
          .filter(Boolean),
      );
    } catch {
      return [];
    }
  }

  async startFreshEdge() {
    await fs.ensureDir(config.badr.userDataDir);
    this.edgeProcess = spawn(
      config.badr.edgePath,
      [
        `--remote-debugging-port=${config.badr.debuggingPort}`,
        `--user-data-dir=${config.badr.userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-popup-blocking",
        // Same human-profile flags as the BADR portnet automation: a normal
        // maximized window, no "restore pages?" / session-crashed bubbles, no
        // infobars, background throttling off.
        "--start-maximized",
        "--hide-crash-restore-bubble",
        "--disable-session-crashed-bubble",
        "--disable-infobars",
        "--disable-notifications",
        "--disable-sync",
        "--disable-component-update",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-features=msEdgeEnableNurturingFramework,msEdgeWelcomeExperience,msImplicitSignin,Translate,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
      ],
      { detached: false, stdio: "ignore" },
    );

    this.edgeProcess.on("error", (err) => {
      logger.error({ err }, "Edge process error");
    });

    await new Promise((r) => setTimeout(r, 4000));
  }

  async connectToEdge() {
    // 127.0.0.1 (not localhost): on Windows localhost resolves to ::1 first and Edge's
    // DevTools port only listens on IPv4 → ECONNREFUSED ::1:9222.
    const cdpUrl = `http://127.0.0.1:${config.badr.debuggingPort}`;
    let lastErr = null;
    for (let i = 0; i < 10; i++) {
      try {
        this.browser = await chromium.connectOverCDP(cdpUrl);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (lastErr) throw lastErr;
    const contexts = this.browser.contexts();
    this.context = contexts.length
      ? contexts[0]
      : await this.browser.newContext();
    // Human-emulation layer (server/badrStealth.js): anti-remnant script on
    // every new document + real CDP mouse/keyboard/wheel for the clicks and
    // typing below. Best effort: a failure leaves plain Playwright behavior.
    this.human = await installHumanLayer(this.context);
    const pages = this.context.pages();
    this.page = pages.length ? pages[0] : await this.context.newPage();
    this.page.setDefaultTimeout(config.timeout);
    this.watchF5Responses(this.page);
  }

  /**
   * Watch the wire for F5 « Request Rejected » answers to XHR/fetch/document
   * requests. When F5 refuses a PrimeFaces AJAX call, the response is a 200 with
   * the ~250-byte rejection page: the PrimeFaces callback never runs, so BADR's
   * "Traitement en cours" overlay stays up forever. Recording when it happened
   * lets waitForBadrIdle() stop waiting, refresh (back to Accueil) and retry.
   */
  watchF5Responses(page) {
    page.on("response", async (res) => {
      try {
        const req = res.request();
        const type = req.resourceType();
        if (type !== "xhr" && type !== "fetch" && type !== "document") return;
        const url = res.url();
        if (!/badr\.douane\.gov\.ma/i.test(url)) return;
        const headers = res.headers();
        const len = Number(headers["content-length"] || 0);
        if (len > 30000) return; // real pages ~250 KB, rejections ~250 B
        const ct = String(headers["content-type"] || "").toLowerCase();
        if (ct && !ct.includes("html") && !ct.includes("text")) return;
        const text = await res.text().catch(() => "");
        if (!text || text.length > 3000) return;
        if (!/request rejected|requested url was rejected/i.test(text)) return;
        const m = text.match(/support\s*id\s*(?:is)?\s*:?\s*<?(\d{5,})/i);
        let source = "";
        try {
          const pd = String(req.postData() || "");
          const mm = pd.match(/javax\.faces\.source=([^&]+)/);
          if (mm) source = decodeURIComponent(mm[1]).slice(0, 80);
        } catch {
          /* postData unavailable for this request type */
        }
        this.lastF5XhrAt = Date.now();
        this.lastF5XhrInfo = {
          at: this.lastF5XhrAt,
          url: url.replace(/^https?:\/\/[^/]+/, ""),
          source,
          supportId: m ? m[1] : "",
        };
        logger.warn(
          { ...this.lastF5XhrInfo },
          "F5 'Request Rejected' on an XHR/document response",
        );
      } catch {
        /* a watcher error must never affect the page */
      }
    });
  }

  /** True when F5 refused an XHR/document response at/after `sinceMs`. */
  f5RejectedSince(sinceMs) {
    return this.lastF5XhrAt >= sinceMs;
  }

  async fillAndVerify(selector, value) {
    const field = this.page.locator(selector);
    await field.waitFor({ state: "visible", timeout: config.timeout });
    await humanType(field, value); // type key-by-key (instant fill when disabled)
    const current = await field.inputValue();
    if (current !== String(value)) {
      await field.fill("");
      await field.fill(String(value));
    }
  }

  async navigateAndLogin() {
    await this.page.goto(config.badr.url, { waitUntil: "domcontentloaded" });

    // F5 ASM « Request Rejected » at opening: bound to the profile's ASM cookies
    // (TSPD_101 / TS* / JSESSIONID) → clear cookies + ONE reload. Reloading
    // without clearing, or waiting, never helps (the refusal is cookie-sticky).
    if (await this.isF5Rejected()) {
      logger.warn(
        { supportId: this.lastSupportId || "?" },
        "F5 'Request Rejected' at login page — clearing automation profile cookies and reloading once",
      );
      await this.clearProfileCookies();
      await this.page.waitForTimeout(800);
      await this.page.goto(config.badr.url, { waitUntil: "domcontentloaded" });
      if (await this.isF5Rejected()) {
        throw new Error(
          `F5 'Request Rejected' persists after clearing cookies (support ID ${this.lastSupportId || "?"})`,
        );
      }
      logger.info("Login page reloaded without F5 rejection");
    }

    // Persistent profile: a leftover BADR session may land directly on Accueil.
    let state = await this.loginPageState();
    if (state === "home") {
      logger.info("BADR session already active (persistent profile) — skipping login");
      return;
    }

    await this.page.waitForSelector("#connexionForm\\:pwdConnexionId", {
      timeout: config.timeout,
    });

    if (!config.badr.password) {
      logger.warn("BADR_PASSWORD is empty in .env — login form left as-is");
      return;
    }

    // Click Connexion and wait for the REAL outcome (home / session prompt /
    // error message) instead of a blind sleep.
    let outcome = await this.submitLogin();
    for (let i = 0; i < 3 && outcome === "session"; i++) {
      logger.info(
        "BADR 'session active' prompt — clicking to disconnect the old session...",
      );
      // Bounded click: if the link is already detached (a previous click's AJAX
      // landed), a plain Playwright click would wait the full 120 s default
      // timeout here and crash the whole login.
      await clickHuman(
        this.page.locator("#connexionForm\\:sessionConnexionId"),
        { timeout: 15000 },
      ).catch(() => {});
      // The prompt stays in the DOM until the PrimeFaces AJAX answer arrives.
      // waitLoginOutcome() would read "session" on its very first poll and we'd
      // click a detached link — wait for the prompt to actually go away instead.
      outcome = await this.waitSessionPromptCleared(8000);
      if (outcome === "session") {
        // The prompt link is a multi-line <a href="#" onclick="PrimeFaces.ab(...)">:
        // the mouse click can land between the text lines and do nothing (observed
        // 21/12 01:06: 2 human clicks, prompt unchanged). The link's own onclick is
        // the PrimeFaces AJAX call → a plain JS click logs straight into Accueil.
        logger.info(
          "Prompt still shown after the mouse click — JS click on the session link",
        );
        await this.page
          .evaluate(() => {
            const a = document.getElementById("connexionForm:sessionConnexionId");
            if (a) a.click();
          })
          .catch(() => {});
        outcome = await this.waitSessionPromptCleared(20000);
      }
    }

    if (outcome === "login") {
      // Old session dismissed → form shown again: try the login once more.
      logger.info(
        "Back on login form after dismissing the old session — retrying login once...",
      );
      outcome = await this.submitLogin();
    }

    if (outcome !== "home") {
      const msgs = await this.loginMessages();
      throw new Error(
        `BADR login failed (state=${outcome}${msgs.length ? `, message: ${msgs.join(" | ")}` : ""})`,
      );
    }
    logger.info("BADR login successful — Accueil loaded");
  }

  /** Fill the password, click Connexion, wait for the outcome. */
  async submitLogin() {
    await this.fillAndVerify(
      "#connexionForm\\:pwdConnexionId",
      config.badr.password,
    );
    await humanPause(this.page, 400, 1500); // pause before submitting, as a person would
    // clickHuman: real mouse path to the button, native click if the layer
    // cannot act (HUMAN_STEALTH=false, covered/disabled…).
    await clickHuman(this.page.locator("#connexionForm\\:login"));
    logger.info("Connexion clicked — waiting for BADR login outcome...");
    return this.waitLoginOutcome(45000);
  }

  /**
   * After dismissing the 'session active' prompt: wait until the prompt is gone
   * and report the new state (home / login), or "session" if it never clears.
   * Transient "unknown" states during the AJAX navigation are ignored.
   */
  async waitSessionPromptCleared(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(500).catch(() => {});
      if (await this.isF5Rejected()) return "rejected";
      const state = await this.loginPageState();
      if (state === "home" || state === "login") return state;
    }
    return "session";
  }

  /** Poll the page until home / session prompt / login error / F5 rejection. */
  async waitLoginOutcome(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let state = "unknown";
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(750).catch(() => {});
      if (await this.isF5Rejected()) return "rejected";
      state = await this.loginPageState();
      if (state === "home" || state === "session") return state;
      if (state === "login") {
        const msgs = await this.loginMessages();
        if (msgs.length) return "login";
      }
    }
    return state;
  }

  async connect() {
    if (this.page && !this.page.isClosed()) {
      return;
    }

    try {
      await this.connectToEdge();
      await this.navigateAndLogin();
      this.freshLogin = true;
      return;
    } catch (firstErr) {
      logger.warn(
        { err: String(firstErr && firstErr.message).split("\n")[0] },
        "First BADR connect/login attempt failed — restarting Edge once",
      );
      // Clean restart: drop the old CDP connection and kill the Edge we spawned
      // (otherwise the second Edge re-uses the profile/port and connectOverCDP fails).
      const pid = this.edgeProcess && this.edgeProcess.pid;
      try {
        await this.disconnect();
      } catch {}
      if (pid) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } catch {}
      }
      await this.startFreshEdge();
      await this.connectToEdge();
      await this.navigateAndLogin();
      this.freshLogin = true;
    }
  }

  async navigateToAccueil() {
    const parsed = new URL(config.badr.url);
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    const contextRoot = pathParts.length ? `/${pathParts[0]}` : "";
    const accueilUrl = `${parsed.origin}${contextRoot}/views/hab/hab_index.xhtml`;
    // Right after login BADR already shows Accueil: loading it again is a visible
    // refresh and one more request for nothing. Only the first call after
    // connect() can skip; later calls reload to start from a clean page.
    const freshLogin = this.freshLogin;
    this.freshLogin = false;
    if (freshLogin && this.page.url().startsWith(accueilUrl)) {
      await this.page.waitForLoadState("networkidle").catch(() => {});
      await this.page.waitForTimeout(1200);
      return;
    }
    await this.page.goto(accueilUrl, { waitUntil: "networkidle" });
    await this.page.waitForTimeout(1200);
    // Direct jump to hab_index without a valid session = F5 « Request Rejected ».
    // One recovery: clear the ASM cookies, log in again, then retry Accueil.
    if (await this.isF5Rejected()) {
      logger.warn(
        { supportId: this.lastSupportId || "?" },
        "F5 'Request Rejected' on Accueil — session lost; clearing cookies and logging in again",
      );
      await this.clearProfileCookies();
      await this.page.waitForTimeout(800);
      await this.navigateAndLogin();
      await this.page.goto(accueilUrl, { waitUntil: "networkidle" });
      await this.page.waitForTimeout(1200);
      if (await this.isF5Rejected()) {
        throw new Error(
          `F5 'Request Rejected' on Accueil after re-login (support ID ${this.lastSupportId || "?"})`,
        );
      }
    }
  }

  async disconnect() {
    detachHumanLayer();
    this.human = null;
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}
