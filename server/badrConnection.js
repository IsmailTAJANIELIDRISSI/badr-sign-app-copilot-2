import fs from "fs-extra";
import http from "http";
import { spawn, spawnSync } from "child_process";
import { chromium } from "playwright";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { notifyF5Event } from "./notifications.js";
import { humanPause, humanType } from "./human.js";
import {
  installHumanLayer,
  detachHumanLayer,
  clickHuman,
} from "./humanLayer.js";
import {
  BadrF5Error,
  badrNetHookInit,
  isRejectedPage,
  isF5Error,
  recoverHome,
  pageState,
  screenInfo,
  clearBlockState,
  solveChallengeByReload,
} from "./badrF5.js";
import { acceptBadrDialogs } from "./tabNav.js";
import { dumpF5Evidence } from "./actionLog.js";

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
    // F5 JS challenge page (« Please enable JavaScript… », 7–8 KB, /TSPD/…?type=10)
    // served as the HTTP 200 answer to an AJAX POST: JSF ignores it → the
    // "Traitement en cours" veil never clears → same early-exit as a rejection.
    this.lastF5ChallengeAt = 0;
    this.lastF5ChallengeInfo = null;
    // Non-beacon F5 refusals: total for the run + since the last progress (a DUM
    // signed / a login OK). The fuse stops a run that keeps being refused
    // without progress instead of hammering the IP.
    this.f5Refusals = 0;
    this.f5RefusalsSinceProgress = 0;
    this.f5LastInfo = null;
    this.f5FuseAt = 0;
    // Reconnects (logins) done AFTER the initial login — the Python app allows
    // ONE per run (ensure_badr_session: a 2nd session expiry stops the run).
    this.reloginCount = 0;
    // Sticky « Request Rejected » recoveries done since the last progress
    // (DUM signed / login OK) — reset by noteProgress() just like the fuse.
    // Capped: a rejection that persists after the cookie clear = stop.
    this.stickyRejections = 0;
    // Optional UI sink (level, message) wired by runSigningJob: pino keeps the
    // server log, while the job log shows the cookie-clear recovery steps.
    this.f5UiLog = null;
  }

  /**
   * Email the team about an F5 detection / recovery / fuse / stop event
   * (server/notifications.js notifyF5Event). Fire-and-forget: never throws,
   * never slows the automation. LTA + DUM context is filled by notifications.
   */
  notifyF5(event) {
    try {
      notifyF5Event(
        {
          ...event,
          sinceProgress: event.sinceProgress ?? this.f5RefusalsSinceProgress,
          totalRefusals: this.f5Refusals,
          fuseLimit: config.f5?.fuseRefusals ?? 8,
          stickyAttempts: this.stickyRejections,
          stickyMax: config.f5?.maxStickyRejections ?? 2,
          relogins: this.reloginCount,
          maxRelogins: config.f5?.maxReconnectsPerRun ?? 1,
        },
        this.f5UiLog || (() => {}),
      ).catch(() => {});
    } catch {}
  }

  /**
   * If an F5 event (refusal or JS challenge) was seen at/after `since`, the
   * recovery that just succeeded WAS an F5 recovery → email the team the
   * « RÉCUPÉRATION OK » outcome for the detection they already received.
   * (17:33 case: « Accueil button → one reload » in navigateToAccueil got a
   * challenge page, the TSPD reload landed on Accueil inside recoverHome() and
   * no recovery mail was sent — only the detection mail.)
   */
  notifyF5RecoveredSince(since, action, extra = {}) {
    try {
      if (typeof this.f5Since !== "function" || !this.f5Since(since)) {
        return false;
      }
      const info = this.f5LastInfo || {};
      this.notifyF5?.({
        phase: "recovery",
        action,
        outcome: "success",
        kind: info.kind || "challenge",
        supportId: info.supportId || this.lastSupportId || "",
        ...extra,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * True when the current page is F5 ASM's « Request Rejected » page.
   * On this BADR portal that page is bound to the profile's ASM cookies
   * (TSPD_101 / TS* / JSESSIONID): clearing the cookies + ONE reload brings the
   * login page back. Waiting or reloading without clearing never helps.
   */
  async isF5Rejected() {
    try {
      const r = await isRejectedPage(this.page);
      if (!r.rej) return false;
      if (r.sid) this.lastSupportId = r.sid;
      // DOM-detected rejection (the wire watcher may have missed it, e.g. a
      // cached page): alert the team too — deduped by support ID.
      this.notifyF5?.({
        phase: "detection",
        kind: "rejected",
        supportId: r.sid || "",
        url: "DOM (Request Rejected page)",
        source: "isF5Rejected",
        origin: "dom",
      });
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

  /**
   * Page state read from the DOM (never the URL alone):
   * 'home' | 'session' (session-active prompt) | 'login' | 'rejected' (F5
   * Request Rejected page) | 'challenge' (F5 "Please enable JavaScript" page)
   * | 'unknown'.
   */
  async loginPageState() {
    try {
      const st = await pageState(this.page);
      if (st.state === "rejected" || st.state === "challenge") {
        this.notifyF5?.({
          phase: "detection",
          kind: st.state,
          supportId:
            st.state === "challenge"
              ? this.lastF5ChallengeInfo?.supportId || ""
              : "",
          url: "DOM (loginPageState)",
          source: "loginPageState",
          origin: "dom",
        });
      }
      return st.state;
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
    // F5 network hook (badrF5.js): XMLHttpRequest wrap installed in EVERY
    // frame/document before page scripts — keeps the last response heads/tails
    // (challenge page in an AJAX answer, support IDs) that the page-level
    // response watcher cannot read reliably inside iframes.
    await this.context
      .addInitScript(badrNetHookInit)
      .catch((e) =>
        logger.warn({ err: e.message }, "addInitScript(badrNetHookInit) failed"),
      );
    for (const p of this.context.pages()) {
      await p.evaluate(badrNetHookInit).catch(() => {});
    }
    this.watchF5Responses(this.page);
    // Playwright auto-DISMISSES window.confirm() when no dialog listener is
    // attached → BADR's « Les modifications apportées … Voulez-vous continuer ? »
    // returned false and the tab switch was cancelled (doc §1.1). Accept them.
    acceptBadrDialogs(this.page);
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
        if (!text || text.length > 12000) return;
        const low = text.toLowerCase();
        const isRejected =
          low.includes("request rejected") ||
          low.includes("requested url was rejected");
        // F5 JS challenge served as the HTTP 200 answer to an AJAX POST
        // ("Please enable JavaScript to view the page content… Support ID").
        const isChallenge =
          !isRejected &&
          (low.includes("please enable javascript") ||
            (low.includes("support id is:") && text.length <= 30000));
        if (!isRejected && !isChallenge) return;
        const m = text.match(/support\s*id\s*(?:is)?\s*:?\s*<?(\d{5,})/i);
        let source = "";
        try {
          const pd = String(req.postData() || "");
          const mm = pd.match(/javax\.faces\.source=([^&]+)/);
          if (mm) source = decodeURIComponent(mm[1]).slice(0, 80);
        } catch {
          /* postData unavailable for this request type */
        }
        const path = url.replace(/^https?:\/\/[^/]+/, "");
        // AppDynamics telemetry beacons are NOT BADR traffic: a refusal there is
        // noise and must never count as a session signal or toward the fuse.
        if (/appdEum|adrum/i.test(path)) {
          logger.debug({ url: path }, "F5 refusal on an AppDynamics beacon (ignored)");
          return;
        }
        // F5's own TSPD bootstrap/scripts (/TSPD/?type=10|11|20…) are served to
        // every browser and their JS/HTML mentions « Please enable JavaScript »:
        // never a refusal of OUR request (observed: type=20 counted as challenge).
        if (/^\/?TSPD\//i.test(path) || /\/TSPD\//i.test(path)) {
          logger.debug({ url: path }, "F5 TSPD asset (ignored for refusal counting)");
          return;
        }
        const info = {
          at: Date.now(),
          url: path,
          source,
          supportId: m ? m[1] : "",
          kind: isChallenge ? "challenge" : "rejected",
        };
        if (isChallenge) {
          this.lastF5ChallengeAt = info.at;
          this.lastF5ChallengeInfo = info;
        } else {
          this.lastF5XhrAt = info.at;
          this.lastF5XhrInfo = info;
        }
        this.f5Refusals += 1;
        this.f5RefusalsSinceProgress += 1;
        this.f5LastInfo = info;
        logger.warn(
          info,
          isChallenge
            ? "F5 'Please enable JavaScript' challenge page served to an XHR (BlockUI will stay up)"
            : "F5 'Request Rejected' on an XHR/document response",
        );
        // Archive the last XHRs to logs/badr_f5_evidence_*.json (Python _f5_evidence).
        dumpF5Evidence(page, info).catch(() => {});
        // Every F5 refusal / challenge is emailed to the team (even when the
        // automation recovers by itself). Deduped by support ID in notifications.
        this.notifyF5?.({
          phase: "detection",
          kind: info.kind,
          supportId: info.supportId,
          url: info.url,
          source: info.source,
          at: info.at,
        });
        const fuse = config.f5?.fuseRefusals ?? 8;
        if (this.f5RefusalsSinceProgress >= fuse && !this.f5FuseAt) {
          this.f5FuseAt = info.at;
          logger.error(
            { count: this.f5RefusalsSinceProgress, ...info },
            "F5 fuse tripped — too many refusals without progress; the run will stop",
          );
          this.notifyF5?.({
            phase: "fuse",
            kind: "fuse",
            supportId: info.supportId,
            url: info.url,
            at: info.at,
          });
        }
      } catch {
        /* a watcher error must never affect the page */
      }
    });
  }

  /** True when F5 refused an XHR/document response at/after `sinceMs`. */
  f5RejectedSince(sinceMs) {
    return this.lastF5XhrAt >= sinceMs;
  }

  /** True when an F5 JS challenge page answered an XHR at/after `sinceMs`. */
  f5ChallengeSince(sinceMs) {
    return this.lastF5ChallengeAt >= sinceMs;
  }

  /** Any non-beacon F5 refusal (Request Rejected OR JS challenge) since `sinceMs`. */
  f5Since(sinceMs) {
    return this.f5RejectedSince(sinceMs) || this.f5ChallengeSince(sinceMs);
  }

  /** True once the refusal fuse tripped (too many F5 refusals without progress). */
  f5FuseTripped() {
    return this.f5FuseAt > 0;
  }

  /**
   * Throws kind "fuse" when the refusal fuse tripped. Called before every
   * network step of the recovery/login flows: once tripped, NOT ONE more
   * request is sent (observed 16:39: the fuse tripped on the 8th refusal but the
   * flow still went on to a 2nd sticky recovery + login POST = 9th refusal).
   */
  throwIfFuse() {
    if (this.f5FuseTripped()) {
      throw new BadrF5Error(
        `F5 a refusé ${this.f5RefusalsSinceProgress} requêtes depuis le dernier DUM signé — arrêt (fuse, support ID ${this.f5LastInfo?.supportId || this.lastSupportId || "?"})`,
        {
          kind: "fuse",
          supportId: this.f5LastInfo?.supportId || this.lastSupportId || "",
        },
      );
    }
  }

  /**
   * Progress (DUM signed / login OK): resets the fuse counter, the sticky
   * recovery budget and the cooldown file. A run that just signed a DUM or
   * logged in has proven the profile is healthy — the 2 sticky recoveries
   * (clear cookies + ONE reload) must be available again for the next window.
   */
  async noteProgress() {
    this.f5RefusalsSinceProgress = 0;
    this.f5FuseAt = 0;
    this.stickyRejections = 0;
    await clearBlockState().catch(() => {});
  }

  /**
   * Fill a field and VERIFY the value; on mismatch retype and re-check up to 3
   * times (Python parity: Edge autofill once doubled the password → 16 chars
   * for 8 expected). Still wrong → throw: the caller never clicks with a wrong
   * value (report gap 4).
   */
  async fillAndVerify(selector, value) {
    const field = this.page.locator(selector);
    await field.waitFor({ state: "visible", timeout: config.timeout });
    const want = String(value);
    await humanType(field, want); // type key-by-key (instant fill when disabled)
    for (let check = 1; check <= 3; check++) {
      const current = await field.inputValue();
      if (current === want) return;
      logger.warn(
        { check, got: current.length, expected: want.length },
        "Field value wrong after typing — clearing and retyping",
      );
      // Retype through the human layer (real keys) instead of an instant
      // fill — an instant value swap on a password field looks like a paste.
      await humanType(field, want);
    }
    const finalValue = await field.inputValue();
    if (finalValue !== want) {
      throw new Error(
        `Champ ${selector} toujours incorrect après 3 corrections (longueur ${finalValue.length} vs attendu ${want.length}) — action annulée`,
      );
    }
  }

  /**
   * Open the BADR login URL. A navigation that gets NO http answer at all within
   * the timeout is F5 doc failure mode 4 (network/IP-level block: new TCP killed
   * at TLS / fresh browser hangs). Nothing in code helps then — no reload, no
   * Edge restart, no retry: stop and let the cooldown expire (do NOT hammer).
   */
  async gotoLoginPage() {
    // Natural page transition (Python pre_navigation / post_load_pause): small
    // mouse move + short pause before the goto, short reading pause after the
    // load. Best effort — the human layer never throws here.
    if (this.human) await this.human.preNavigation(this.page).catch(() => {});
    try {
      await this.page.goto(config.badr.url, { waitUntil: "domcontentloaded" });
    } catch (navErr) {
      const msg = String(navErr?.message || "");
      if (navErr?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(msg)) {
        throw new BadrF5Error(
          `BADR ne répond pas (navigation sans réponse HTTP — blocage réseau/IP probable, mode 4 F5): ${msg.split("\n")[0]}`,
          { kind: "ipblock" },
        );
      }
      throw navErr;
    }
    if (this.human) await this.human.postLoadPause().catch(() => {});
  }

  async navigateAndLogin(opts = {}) {
    this.throwIfFuse();
    // atLoginPage: the caller already loaded the login URL after clearing the
    // cookies (sticky-rejection recovery) — no second goto (one reload only).
    if (!opts.atLoginPage) await this.gotoLoginPage();

    // F5 ASM « Request Rejected » at opening: bound to the profile's ASM cookies
    // (TSPD_101 / TS* / JSESSIONID) → clear cookies + ONE reload. Reloading
    // without clearing, or waiting, never helps (the refusal is cookie-sticky).
    if (await this.isF5Rejected()) {
      if (opts.atLoginPage) {
        // The recovery reload (cookies already cleared) was refused again → stop.
        const err = new BadrF5Error(
          `F5 'Request Rejected' persists after clearing cookies (support ID ${this.lastSupportId || "?"})`,
          { kind: "sticky", supportId: this.lastSupportId || "" },
        );
        this.notifyF5?.({
          phase: "recovery",
          action: "login-page-clear",
          outcome: "failed",
          kind: "sticky",
          supportId: this.lastSupportId || "",
          stage: "login (reload après effacement des cookies)",
          error: err.message,
          stop: true,
        });
        throw err;
      }
      logger.warn(
        { supportId: this.lastSupportId || "?" },
        "F5 'Request Rejected' at login page — clearing automation profile cookies and reloading once",
      );
      await this.clearProfileCookies();
      await this.page.waitForTimeout(800);
      await this.gotoLoginPage();
      if (await this.isF5Rejected()) {
        // Second rejection after the ONE allowed cookie-clear + reload → stop
        // (the Python app reports a block here, it does not loop).
        const err = new BadrF5Error(
          `F5 'Request Rejected' persists after clearing cookies (support ID ${this.lastSupportId || "?"})`,
          { kind: "sticky", supportId: this.lastSupportId || "" },
        );
        this.notifyF5?.({
          phase: "recovery",
          action: "login-page-clear",
          outcome: "failed",
          kind: "sticky",
          supportId: this.lastSupportId || "",
          stage: "login (reload après effacement des cookies)",
          error: err.message,
          stop: true,
        });
        throw err;
      }
      logger.info("Login page reloaded without F5 rejection");
      this.notifyF5?.({
        phase: "recovery",
        action: "login-page-clear",
        outcome: "success",
        kind: "sticky",
        supportId: this.lastSupportId || "",
        stage: "login (ouverture)",
      });
    }

    // Persistent profile: a leftover BADR session may land directly on Accueil.
    let state = await this.loginPageState();
    if (state === "challenge") {
      // F5 JS challenge (« Please enable JavaScript ») served as the document:
      // ONE reload runs the TSPD script → login form / Accueil / rejected.
      const challengeSid =
        this.lastF5ChallengeInfo?.supportId || this.lastSupportId || "";
      logger.warn("F5 JS challenge on the login URL — one reload (TSPD script)");
      const challengeOk = await solveChallengeByReload(this.page, 30000);
      state = await this.loginPageState();
      this.notifyF5?.({
        phase: "recovery",
        action: "challenge-reload",
        outcome:
          !challengeOk || state === "rejected" || state === "challenge"
            ? "failed"
            : "success",
        kind: "challenge",
        supportId: challengeSid,
        stage: "login (challenge JS)",
        state,
        stop: state === "rejected",
      });
    }
    if (state === "rejected") {
      throw new BadrF5Error(
        `F5 'Request Rejected' on the login URL after reload (support ID ${this.lastSupportId || "?"})`,
        { kind: "sticky", supportId: this.lastSupportId || "" },
      );
    }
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
    let dismissedOldSession = false;
    let loginAfterF5Recovery = false;
    // Outcome loop. It only re-enters for two bounded cases:
    //   • "login" right after dismissing the old-session prompt → one retry;
    //   • "rejected": F5 « Request Rejected » answered the login POST (the form
    //     simply stays up) → sticky recovery (clear cookies + ONE reload) then
    //     log in again — R15 / §13.1. recoverStickyRejection throws kind
    //     "sticky" once config.f5.maxStickyRejections is spent, so this never
    //     loops (no « re-login until it works »).
    for (;;) {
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
        if (outcome === "login") dismissedOldSession = true;
      }

      if (outcome === "login" && dismissedOldSession) {
        // Old session dismissed → form shown again: try the login once more.
        dismissedOldSession = false; // one retry only
        logger.info(
          "Back on login form after dismissing the old session — retrying login once...",
        );
        outcome = await this.submitLogin();
        continue;
      }

      if (outcome === "rejected") {
        // F5 « Request Rejected » as the answer to the login POST (or the login
        // page itself): the sticky ASM-cookie refusal — NOT an IP-level penalty
        // (R15). Same recovery as everywhere else: clear the profile cookies +
        // ONE reload of the login URL, then type the password again (§11.4 /
        // §13.1). Budget: f5.maxStickyRejections (2) per progress window
        // (reset by noteProgress) — recoverStickyRejection throws kind
        // "sticky" once it is spent.
        const supportId =
          this.lastF5XhrInfo?.supportId || this.lastSupportId || "";
        logger.warn(
          { supportId: supportId || "?", n: this.stickyRejections + 1 },
          "F5 « Request Rejected » as the answer to the login POST — sticky recovery (clear cookies + one reload), then login again",
        );
        const st = await this.recoverStickyRejection("login POST refusé par F5");
        loginAfterF5Recovery = true;
        if (st === "home") {
          outcome = "home";
          break;
        }
        if (st === "session") {
          // Old-session prompt still up after the reload → dismiss it below.
          outcome = "session";
          continue;
        }
        // st === "login": cookies cleared, the form is back → password again.
        outcome = await this.submitLogin();
        continue;
      }

      break;
    }

    if (outcome !== "home") {
      const msgs = await this.loginMessages();
      const err = new Error(
        `BADR login failed (state=${outcome}${msgs.length ? `, message: ${msgs.join(" | ")}` : ""})`,
      );
      if (loginAfterF5Recovery) {
        this.notifyF5?.({
          phase: "recovery",
          action: "login-after-f5",
          outcome: "failed",
          kind: "login",
          supportId: this.lastSupportId || "",
          stage: "login (après récupération F5)",
          error: err.message,
          stop: true,
        });
      }
      throw err;
    }
    logger.info("BADR login successful — Accueil loaded");
    if (loginAfterF5Recovery) {
      this.notifyF5?.({
        phase: "recovery",
        action: "login-after-f5",
        outcome: "success",
        kind: "login",
        supportId: this.lastSupportId || "",
        stage: "login (après récupération F5)",
      });
    }
    await this.noteProgress();
  }

  /** Fill the password, click Connexion, wait for the outcome. */
  async submitLogin() {
    this.throwIfFuse();
    await this.fillAndVerify(
      "#connexionForm\\:pwdConnexionId",
      config.badr.password,
    );
    await humanPause(this.page, 400, 1500); // pause before submitting, as a person would
    const submittedAt = Date.now();
    // clickHuman: real mouse path to the button, native click if the layer
    // cannot act (HUMAN_STEALTH=false, covered/disabled…).
    await clickHuman(this.page.locator("#connexionForm\\:login"));
    logger.info("Connexion clicked — waiting for BADR login outcome...");
    // submittedAt: an F5 « Request Rejected » as the answer to THIS POST is a
    // refusal of the login itself (the page stays the form — no rejection page).
    return this.waitLoginOutcome(45000, submittedAt);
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
  async waitLoginOutcome(timeoutMs, sinceMs = 0) {
    const deadline = Date.now() + timeoutMs;
    let state = "unknown";
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(750).catch(() => {});
      this.throwIfFuse();
      if (await this.isF5Rejected()) return "rejected";
      // F5 refused the login XHR itself (watcher): the form simply stays up,
      // so without this the outcome would read "session"/"login" and the code
      // would click again (observed 16:35–16:40: 7 refused POSTs in a row).
      if (sinceMs && this.f5RejectedSince(sinceMs)) return "rejected";
      state = await this.loginPageState();
      if (state === "home" || state === "session") return state;
      if (state === "login") {
        const msgs = await this.loginMessages();
        if (msgs.length) return "login";
      }
    }
    return state;
  }

  /** True when an Edge DevTools endpoint answers on the debugging port. */
  async edgePortAnswers(timeoutMs = 1500) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (!done) {
          done = true;
          resolve(ok);
        }
      };
      try {
        const req = http.get(
          {
            host: "127.0.0.1",
            port: config.badr.debuggingPort,
            path: "/json/version",
            timeout: timeoutMs,
          },
          (res) => {
            res.resume();
            finish(res.statusCode === 200);
          },
        );
        req.on("timeout", () => {
          req.destroy();
          finish(false);
        });
        req.on("error", () => finish(false));
      } catch {
        finish(false);
      }
    });
  }

  async connect() {
    if (this.page && !this.page.isClosed()) {
      return;
    }

    // Clean start, like the Python app (close old Edge → start a new one →
    // connect): when nothing answers on the debugging port, start Edge FIRST.
    // The old flow tried to connect first, failed with ECONNREFUSED and burned
    // the single "restart once" retry on every normal start (report gap 1).
    if (!(await this.edgePortAnswers())) {
      logger.info("No Edge on the debugging port — starting Edge first");
      await this.startFreshEdge();
    }

    try {
      await this.connectToEdge();
      await this.navigateAndLogin();
      this.freshLogin = true;
      return;
    } catch (firstErr) {
      // A login that REACHED BADR and was refused (F5 or wrong credentials) is
      // not retried: no login loops — each retry is one more refused POST from
      // the same IP (the Python app stops and reports instead).
      if (
        firstErr?.name === "BadrF5Error" ||
        /BADR login failed|Request Rejected|request rejected|refused by F5/i.test(
          String(firstErr?.message || ""),
        )
      ) {
        throw firstErr;
      }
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

  /**
   * One reconnect per run (Python ensure_badr_session): the initial login in
   * connect() is free; a later session loss may reconnect ONCE. A second loss
   * stops the run — never a login loop.
   */
  async ensureSession(reason) {
    this.reloginCount += 1;
    const max = config.f5?.maxReconnectsPerRun ?? 1;
    if (this.reloginCount > max) {
      throw new BadrF5Error(
        `Session BADR expirée de nouveau (${reason}) — reconnexion déjà utilisée (max ${max} par run) → arrêt`,
        { kind: "session", supportId: this.lastSupportId || "" },
      );
    }
    logger.warn(
      { reason, relogin: this.reloginCount, max },
      "BADR session lost — reconnecting (the single reconnect allowed per run)",
    );
    await this.navigateAndLogin();
  }

  /**
   * F5 « Request Rejected » is sticky on the profile's ASM cookies (TSPD_101 /
   * TS* / JSESSIONID): the ONLY way out is to clear the cookies + ONE reload of
   * the login URL (F5 doc §10.3). A refusal page is NOT a lost session: this
   * never touches the reconnect budget and never loops — a refusal that persists
   * after the cookie clear throws kind "sticky" and stops the run.
   * Budget: f5.maxStickyRejections (2) per PROGRESS WINDOW — noteProgress()
   * resets the counter after every signed DUM / successful login, so 15 DUMs
   * signed earlier in the run cannot exhaust the budget of DUM 16.
   * Returns the state reached after the reload: "login" | "home" | "session".
   */
  async recoverStickyRejection(reason) {
    this.throwIfFuse();
    this.stickyRejections += 1;
    const max = config.f5?.maxStickyRejections ?? 2;
    const supportId = this.lastSupportId || this.lastF5XhrInfo?.supportId || "";
    if (this.stickyRejections > max) {
      const err = new BadrF5Error(
        `F5 « Request Rejected » répété (${this.stickyRejections}e fois depuis la dernière progression, support ID ${supportId || "?"}) → arrêt`,
        { kind: "sticky", supportId },
      );
      this.notifyF5?.({
        phase: "recovery",
        action: "sticky",
        outcome: "failed",
        kind: "sticky",
        supportId,
        reason,
        attempt: this.stickyRejections,
        max,
        error: err.message,
        stop: true,
      });
      throw err;
    }
    logger.warn(
      { reason, n: this.stickyRejections, max, supportId: supportId || "?" },
      "F5 « Request Rejected » — clearing the profile cookies + ONE reload of the login URL (sticky recovery)",
    );
    try {
      this.f5UiLog?.(
        "warn",
        `F5 sticky recovery ${this.stickyRejections}/${max} (${reason}) — clearing profile cookies + one login reload (support ID ${supportId || "?"})`,
      );
    } catch {}
    try {
      await this.clearProfileCookies();
      await this.page.waitForTimeout(800);
      await this.gotoLoginPage(); // BadrF5Error kind ipblock propagates as-is
      await this.page.waitForTimeout(1200);
      if (await this.isF5Rejected()) {
        throw new BadrF5Error(
          `F5 « Request Rejected » persiste après effacement des cookies (support ID ${this.lastSupportId || "?"}) → arrêt`,
          { kind: "sticky", supportId: this.lastSupportId || supportId },
        );
      }
      let st = await this.loginPageState();
      if (st === "challenge") {
        // Fresh TSPD cookie: one more reload runs the script → login / home.
        await solveChallengeByReload(this.page, 45000);
        st = await this.loginPageState();
        if (st === "rejected") {
          throw new BadrF5Error(
            `F5 « Request Rejected » après rechargement suivant le challenge (support ID ${this.lastSupportId || "?"}) → arrêt`,
            { kind: "sticky", supportId: this.lastSupportId || supportId },
          );
        }
      }
      logger.info(
        { state: st, n: this.stickyRejections },
        "✓ Sticky F5 rejection cleared (cookies cleared + one reload)",
      );
      try {
        this.f5UiLog?.(
          "info",
          `✓ F5 sticky recovery ${this.stickyRejections}/${max}: cookie clear + reload reached ${st}`,
        );
      } catch {}
      this.notifyF5?.({
        phase: "recovery",
        action: "sticky",
        outcome: "success",
        kind: "sticky",
        supportId: this.lastSupportId || supportId,
        reason,
        state: st,
        attempt: this.stickyRejections,
        max,
      });
      return st;
    } catch (err) {
      this.notifyF5?.({
        phase: "recovery",
        action: "sticky",
        outcome: "failed",
        kind: "sticky",
        supportId: this.lastSupportId || supportId,
        reason,
        attempt: this.stickyRejections,
        max,
        error: err?.message || String(err),
        stop: true,
      });
      throw err;
    }
  }

  /**
   * Recover Accueil after a cookie-sticky F5 « Request Rejected »: clear the
   * ASM cookies, reload the login URL once, then log in again. Unlike a lost
   * session this never consumes the reconnect budget (R15 / §11.4 / §13.1).
   */
  async recoverStickyAccueil(reason) {
    const supportId = this.lastSupportId || this.f5LastInfo?.supportId || "";
    // Step 1: cookie-clear + one reload (notifies its own outcome, or throws).
    const st = await this.recoverStickyRejection(reason);
    try {
      if (st === "login" || st === "session") {
        await this.navigateAndLogin({ atLoginPage: true });
      }
      const after = await screenInfo(this.page);
      if (after.shell === "home") {
        if (!after.onAccueil) await recoverHome(this.page).catch(() => false);
        logger.info("✓ Back on BADR Accueil (sticky rejection cleared)");
        this.notifyF5?.({
          phase: "recovery",
          action: "accueil-after-f5",
          outcome: "success",
          kind: "sticky",
          supportId: this.lastSupportId || supportId,
          reason,
        });
        return;
      }
      throw new BadrF5Error(
        `Impossible de revenir sur l'Accueil BADR après effacement des cookies (état=${await this.loginPageState()}, support ID ${this.lastSupportId || "?"})`,
        { kind: "sticky", supportId: this.lastSupportId || "" },
      );
    } catch (err) {
      this.notifyF5?.({
        phase: "recovery",
        action: "accueil-after-f5",
        outcome: "failed",
        kind: isF5Error(err) ? err.kind : "sticky",
        supportId: this.lastSupportId || supportId,
        reason,
        error: err?.message || String(err),
        stop: true,
      });
      throw err;
    }
  }

  /**
   * Return to Accueil WITHOUT goto(hab_index) — the direct jump is what returns
   * F5 « Request Rejected » (the Python app's rule #1).
   *   • already on Accueil (shell home + content iframe clear) → nothing to do;
   *   • transient "unknown" (document swapping) → settle-poll, never a reconnect;
   *   • logged in but content not Accueil (search screen / stuck veil) →
   *     Accueil button, then ONE reload;
   *   • F5 JS challenge → one full reload (the TSPD script runs);
   *   • F5 Request Rejected → clear cookies + ONE reload, then login normally
   *     (sticky recovery — NOT a reconnect);
   *   • session really lost (login / session prompt) → the single reconnect.
   */
  async navigateToAccueil(opts = {}) {
    this.throwIfFuse();
    // The caller already saw F5 refuse a BADR AJAX request with « Request
    // Rejected ». That refusal is sticky on the ASM cookies: an Accueil click
    // or plain reload cannot clear it and only adds a refused request. Go
    // straight to cookie-clear + one login reload (spec §11.2/§11.4).
    if (opts.f5Rejected) {
      await this.recoverStickyAccueil(
        opts.reason || "Accueil demandé (F5 Request Rejected)",
      );
      return;
    }
    // The shell (#iframeMenu + h3 menu) is ALWAYS hab_index while logged in —
    // the working screen lives in the iframeMenu iframe. "On Accueil" therefore
    // means shell home AND content iframe clear (screenInfo().onAccueil), never
    // just pageState() === "home" (which was true even on ded_gestion.xhtml).
    let info = await screenInfo(this.page);

    // Right after an AJAX answer / reload the document can be transiently
    // "unknown" for a few seconds. Treating that as a lost session is what
    // burned the single reconnect at 16:16:53 — wait for the state to settle.
    if (info.shell === "unknown") {
      const t0 = Date.now();
      while (info.shell === "unknown" && Date.now() - t0 < 8000) {
        await this.page.waitForTimeout(400).catch(() => {});
        info = await screenInfo(this.page);
      }
      logger.info(
        { shell: info.shell, waitedMs: Date.now() - t0 },
        "Accueil demandé — état stabilisé",
      );
    }

    if (info.shell === "home" && info.onAccueil) {
      // Already there — no navigation, no extra request. BADR never reaches
      // networkidle: never wait on it (it hung ~120 s).
      await this.page.waitForTimeout(500);
      return;
    }

    if (info.shell === "home") {
      // Logged in, but the content iframe still shows the declaration/search
      // screen or a stuck « en cours de traitement » veil: Accueil button first,
      // then ONE reload (the app lands back on Accueil on its own).
      logger.info(
        { decl: info.decl, busy: info.busy, iframes: info.iframes.map((i) => i.href) },
        "Not on Accueil content — Accueil button / one reload (F5 rules)",
      );
      const f5Start = Date.now();
      if (await recoverHome(this.page)) {
        logger.info("✓ Back on BADR Accueil (content iframe cleared)");
        this.notifyF5RecoveredSince(f5Start, "accueil-after-f5", {
          stage: "retour Accueil (bouton Accueil / 1 reload)",
        });
        return;
      }
      // The reload itself can be answered by F5 (rejected/challenge) or land on
      // the login / session-prompt page — re-classify what we actually have.
      info = await screenInfo(this.page);
      if (info.shell === "home") {
        if (info.onAccueil) return;
        // Logged in, shell + menu usable, content iframe still on a declaration/
        // search screen (never settled after the reload): the DUM flow re-opens
        // « Modifier une déclaration » from the menu, so proceed instead of
        // throwing the run away.
        logger.warn(
          { decl: info.decl, busy: info.busy, iframes: info.iframes.map((i) => i.href) },
          "Accueil content not clear after button/reload — continuing on the home shell (menu usable)",
        );
        return;
      }
    }

    if (info.shell === "challenge") {
      // F5 JS challenge page on top: ONE full reload runs the TSPD script and
      // lands on Accueil / login / a Request Rejected page.
      const challengeSid =
        this.lastF5ChallengeInfo?.supportId || this.lastSupportId || "";
      logger.warn("F5 JS challenge page — one reload (TSPD script)");
      if (await recoverHome(this.page)) {
        logger.info("✓ Back on BADR Accueil after challenge reload");
        this.notifyF5?.({
          phase: "recovery",
          action: "challenge-reload",
          outcome: "success",
          kind: "challenge",
          supportId: challengeSid,
        });
        return;
      }
      info = await screenInfo(this.page);
      if (info.shell === "home") {
        if (!info.onAccueil) await recoverHome(this.page).catch(() => false);
        logger.info("✓ Back on BADR Accueil after challenge reload (home shell)");
        this.notifyF5?.({
          phase: "recovery",
          action: "challenge-reload",
          outcome: "success",
          kind: "challenge",
          supportId: challengeSid,
          state: info.shell,
        });
        return;
      }
      this.notifyF5?.({
        phase: "recovery",
        action: "challenge-reload",
        outcome: "failed",
        kind: "challenge",
        supportId: challengeSid,
        state: info.shell,
        stop: info.shell === "rejected",
      });
    }

    if (info.shell === "rejected") {
      // Sticky F5 refusal: clear cookies + ONE reload of the login URL, then a
      // normal login (atLoginPage → no second goto). Never the reconnect budget.
      await this.recoverStickyAccueil("Accueil demandé");
      return;
    }

    if (info.shell === "login" || info.shell === "session") {
      // Real session loss → the single reconnect allowed per run (it does its
      // own goto(login URL) + login).
      await this.ensureSession(`Accueil demandé (état=${info.shell})`);
      const after2 = await screenInfo(this.page);
      if (after2.shell === "home") {
        const f5Start2 = Date.now();
        if (!after2.onAccueil) await recoverHome(this.page).catch(() => false);
        logger.info("✓ Back on BADR Accueil after reconnect (home shell)");
        this.notifyF5RecoveredSince(f5Start2, "accueil-after-f5", {
          stage: "retour Accueil après reconnexion",
        });
        return;
      }
    }

    const state1 = await this.loginPageState();
    if (state1 === "rejected") {
      // Rejection appeared between reads — same sticky recovery.
      await this.recoverStickyAccueil("Accueil demandé (rejet tardif)");
      return;
    }
    throw new BadrF5Error(
      `Impossible de revenir sur l'Accueil BADR (état=${await this.loginPageState()}, support ID ${this.lastSupportId || "?"})`,
      { kind: "rejected", supportId: this.lastSupportId || "" },
    );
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
