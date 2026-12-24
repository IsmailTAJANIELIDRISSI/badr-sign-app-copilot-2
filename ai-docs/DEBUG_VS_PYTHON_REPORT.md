# What the sign app (`debug`) misses compared with the Python app

> **Update, 24/12/2026:** the six gaps below were addressed afterwards (commit `08070fa` and the
> follow-up that adds this file). The text describes `18bc68d`. Not yet run on real BADR.

Compared on 24/12/2026. Sign app: `origin/debug` at `18bc68d`. Python app: `Application_auto_ds`.
This comes from reading the code and the logs. The latest `debug` code has not been run.
Line numbers are from `debug`.

## Summary

`debug` already copies most of the Python login, navigation, tab and error rules.
Six things are missing. The first two matter most.

| # | Gap | Priority | Size of fix |
|---|-----|----------|-------------|
| 1 | Normal startup uses up the only retry | High | Small |
| 2 | Nothing stops two runs at the same time | High | Small |
| 3 | No rate cap | Medium | Small |
| 4 | Password not checked again before "Connexion" | Medium | Very small |
| 5 | No action log or rejection record | Medium | Small |
| 6 | Three forced clicks | Low | Small |

## 1. Normal startup uses up the only retry

- **Python:** closes its own old Edge, starts a new one, then connects.
- **`debug`:** `connect()` in `server/badrConnection.js` (line 567) tries to connect **before** starting Edge.
  When no Edge is open, this fails, and Edge is started by the "restart once" error path.
- **Effect:** each clean start loses about 10 seconds and logs "First BADR connect/login attempt failed".
  A real first failure then has no retry left.
- **Evidence:** seen on 22/12 (connection refused on port 9222, then success). The local `app.log` has this warning 6 times.
- **Fix:** if no Edge answers on the port, start it first. Keep the retry for real failures.

## 2. Nothing stops two runs at the same time

- **Python:** a lock file (`badr_bot.lock`). A second bot stops immediately.
- **`debug`:** no lock. `POST /api/jobs/run` in `server/index.js` accepts a new job while one is running,
  and `electron/main.js` does not ask for a single instance. I did not check whether the screen disables the Run button.
- **Effect:** two runs, or the Python app and the sign app together, can end each other's BADR session.
- **Fix:** refuse a second job, and use the same lock file as the Python app.

## 3. No rate cap

- **Python:** at most 40 actions per minute and 30 declarations per hour (`config/pacing.json`).
- **`debug`:** random pauses before actions and before each DUM, but no upper limit.
- **Fix:** add both caps in one place, with the same values.

## 4. Password not checked again before "Connexion"

- **Python:** reads the field back up to 3 times. If it is still wrong, it does not click.
- **`debug`:** `fillAndVerify()` (line 351) retypes once, then clicks without checking again.
- **Effect:** if Edge autofill doubles the text, a wrong password is sent.
- **Fix:** check again, and stop if the value is still wrong.

## 5. No action log or rejection record

- **Python:** every action with its time in `logs/badr_actions_*.csv`, and the last requests in
  `logs/badr_f5_evidence_*.json` when BADR refuses one.
- **`debug`:** general log only (`app.log`).
- **Effect:** you cannot compare the two apps fairly, or see what happened just before a refusal.
- **Fix:** write the same two files.

## 6. Three forced clicks

- `server/automation.js` lines 769, 2058 and 2198 click with `force: true`, which skips the check
  that the button is visible and not covered.
- **Python:** waits up to 1 second for a button to be visible and enabled before clicking.
- **Fix:** wait for the loading veil to clear, then click normally.

## Already equal

- Checks the real result after "Connexion" and handles "session active".
- One reconnect per run.
- Returns to Accueil with BADR's button, not by URL.
- Tabs: waits, clicks, checks the panel opened, retries.
- Detects "Request Rejected", backs off, stops, and keeps a cooldown (30 minutes by default;
  the Python setting is currently 0).
- Types key by key, and pauses before each DUM.

## One difference left on purpose

The Python app signs in **before** its automation driver attaches, so that F5 does not see the driver.
`debug` signs in with Playwright attached. I will not build or port that part: its purpose is to hide the
automation from the customs protection. If F5 keeps blocking, ask the Douane for an authorised access channel.

## Not compared

Signing and printing, file uploads, and the Python "état de dépotage" phase.

## Suggested order

1. Fix gaps 1, 2 and 4.
2. Add the action log (gap 5), then run a few DUMs.
3. Add the rate cap and remove the forced clicks.

**Important:** your other machine updates from `main`, as far as I have it noted. `main` has none of the
`debug` rules, so these fixes reach that machine only after they are merged into `main`.
