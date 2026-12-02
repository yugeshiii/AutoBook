# AutoBook — Detailed Implementation Plan

> **Status:** Core Architecture Implemented (Phases 1–4 Built; Ready for Phase 5 Benchmark & Phase 6 Live Adapter)
> **Architecture Reference:** [ARCHITECTURE.md](./ARCHITECTURE.md)
> **Target Environment:** Windows (Ryzen 7 5700X, 32 GB RAM), Node.js 24 (`node:sqlite` built-in WAL SQLite), TypeScript 5.x, npm workspaces

---

## 1. Repository & Package Layout

```text
AutoBook/
├── docs/
│   ├── ARCHITECTURE.md
│   └── IMPLEMENTATION_PLAN.md
├── packages/
│   ├── shared/                      # Pure TS types, Zod schemas, WS contracts, validators
│   │   └── src/
│   │       ├── types/               # Run, Login, Customer, SessionRun, Worker, BurstConfig
│   │       ├── protocol/            # Coordinator <-> WorkerHost & Coordinator <-> UI WS messages
│   │       ├── validation/          # Day-before Pre-Flight Validator (UPI VPA, fields, <=4 rule)
│   │       └── index.ts
│   ├── coordinator/                 # Fastify API + WebSocket Hub + SQLite + AES-256-GCM
│   │   └── src/
│   │       ├── db/                  # SQLite connection (WAL), migrations, triggers, repositories
│   │       ├── crypto/              # AES-256-GCM encrypt/decrypt + deterministic SHA-256 dup hash
│   │       ├── import/              # Excel (.xlsx) & CSV parser + column mapper + validator
│   │       ├── orchestrator/        # Run lifecycle, batch scheduler, ARM/ABORT, backup swap
│   │       ├── routes/              # REST API endpoints + report export (CSV/JSON)
│   │       ├── ws/                  # Worker WS hub + throttled UI telemetry broadcaster
│   │       └── server.ts
│   ├── worker/                      # WorkerHost (per-PC) + Sharded Playwright Child Processes
│   │   └── src/
│   │       ├── host/                # WorkerHost: Coordinator WS client, shard spawner, Focus Queue mutex
│   │       ├── shard/               # ShardProcess: 1 Chromium + N contexts, CDP helpers, Burst Controller
│   │       ├── cdp/                 # Network.setBlockedURLs, pre-measured click, MutationObserver, WindowBounds
│   │       ├── adapters/            # SiteAdapter interface, MockSiteAdapter, LiveSiteAdapter (stub)
│   │       └── cli.ts
│   ├── ui/                          # React 19 + Vite + Tailwind + TanStack Table
│   │   └── src/
│   │       ├── api/                 # REST client + live WebSocket store (Zustand)
│   │       ├── pages/
│   │       │   ├── RunsPage.tsx             # Create/select booking runs & global burst config
│   │       │   ├── IntakePage.tsx           # Excel/CSV upload + searchable customer/login editor
│   │       │   ├── AssignmentBoardPage.tsx  # Visual 0/4..4/4 Login cards + customer assignment
│   │       │   ├── LiveOpsPage.tsx          # 50-tile staging grid, Focus Queue, ARM/ABORT, telemetry
│   │       │   └── ReportsPage.tsx          # Post-run p50/p95/max waterfall + CSV export + PII purge
│   │       └── components/
│   └── mock-site/                   # Realistic local target clone for 50-session benchmarking
│       └── src/
│           ├── server.ts            # Express/Fastify mock portal + payment provider + clock API
│           └── public/              # Login, intermediate steps, 4-user form + timer, payment pages
├── scripts/
│   └── dev-start.ts                 # Single-command launcher for Coordinator + Local WorkerHost + UI
├── package.json                     # npm workspaces root
├── tsconfig.base.json
├── .env.example
└── .gitignore
```

---

## 2. Database Schema Specification (SQLite — WAL Mode)

All DB operations run with `PRAGMA journal_mode = WAL;`, `PRAGMA foreign_keys = ON;`, and `PRAGMA synchronous = NORMAL;`.

### Tables

```sql
CREATE TABLE runs (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  adapter_name      TEXT NOT NULL DEFAULT 'mock',   -- 'mock' | 'live'
  target_url        TEXT NOT NULL,
  scheduled_at      TEXT,                           -- ISO timestamp for countdown planning
  status            TEXT NOT NULL DEFAULT 'DRAFT',  -- DRAFT | STAGING | ARMED | RUNNING | COMPLETED | ABORTED
  burst_config_json TEXT NOT NULL,                  -- BurstConfig JSON
  site_config_json  TEXT NOT NULL,                  -- Adapter-specific settings (click steps, preconnect origin)
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE logins (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  label               TEXT NOT NULL,                -- e.g. 'Batch-01'
  username            TEXT NOT NULL,
  password_enc        TEXT,                         -- AES-256-GCM ciphertext (NULL after PII purge)
  password_iv         TEXT,
  password_tag        TEXT,
  upi_id              TEXT NOT NULL,                -- Validated VPA: /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/
  priority            INTEGER NOT NULL DEFAULT 100, -- Lower number = fires earlier in micro-waves
  is_backup           INTEGER NOT NULL DEFAULT 0,   -- 1 = spare backup login pool
  assigned_worker_id  TEXT,
  proxy_url           TEXT,                         -- Optional per-context proxy for future scaling
  notes               TEXT,
  created_at          TEXT NOT NULL,
  UNIQUE(run_id, username)
);

CREATE TABLE customers (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  login_id            TEXT REFERENCES logins(id) ON DELETE SET NULL,
  slot_order          INTEGER CHECK(slot_order BETWEEN 1 AND 4),
  full_name           TEXT NOT NULL,
  age                 INTEGER NOT NULL CHECK(age BETWEEN 1 AND 120),
  gender              TEXT NOT NULL,
  id_type             TEXT NOT NULL,
  id_number_enc       TEXT,                         -- AES-256-GCM ciphertext (NULL after PII purge)
  id_number_iv        TEXT,
  id_number_tag       TEXT,
  id_number_hash      TEXT NOT NULL,                -- SHA-256(run_id + normalized id_number) for dup check
  phone               TEXT,
  extra_fields_json   TEXT NOT NULL DEFAULT '{}',   -- Site-specific extra fields (e.g. DOB, email, city)
  created_at          TEXT NOT NULL,
  UNIQUE(run_id, id_number_hash)
);

CREATE TABLE session_runs (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  login_id            TEXT NOT NULL REFERENCES logins(id) ON DELETE CASCADE,
  worker_id           TEXT,
  shard_id            INTEGER,
  state               TEXT NOT NULL DEFAULT 'QUEUED',
  attempt_count       INTEGER NOT NULL DEFAULT 0,
  staged_at           TEXT,
  armed_at            TEXT,
  t_unlock_ms         INTEGER,                      -- Epoch ms when MutationObserver fired
  t_continue_ms       INTEGER,                      -- Epoch ms when Continue CDP click dispatched
  t_payment_page_ms   INTEGER,                      -- Epoch ms when Payment Page became interactive
  t_provider_ms       INTEGER,                      -- Epoch ms when Payment Provider became interactive
  t_upi_sent_ms       INTEGER,                      -- Epoch ms when UPI Submit succeeded
  upi_submitted_flag  INTEGER NOT NULL DEFAULT 0,   -- Hard idempotency latch (never auto-retry if 1)
  error_code          TEXT,
  error_message       TEXT,
  updated_at          TEXT NOT NULL,
  UNIQUE(run_id, login_id)
);

CREATE TABLE workers (
  id                  TEXT PRIMARY KEY,
  hostname            TEXT NOT NULL,
  ip_address          TEXT,
  shards_count        INTEGER NOT NULL,
  contexts_per_shard  INTEGER NOT NULL,
  status              TEXT NOT NULL,                -- ONLINE | OFFLINE
  ram_free_mb         INTEGER,
  cpu_load_pct        REAL,
  last_heartbeat_at   TEXT NOT NULL
);
```

### Database-Level Capacity Enforcement (`Max 4 Customers per Login`)

```sql
CREATE TRIGGER trg_customers_max_4_insert
BEFORE INSERT ON customers
WHEN NEW.login_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM customers WHERE login_id = NEW.login_id) >= 4
    THEN RAISE(ABORT, 'MAX_4_CUSTOMERS_PER_LOGIN')
  END;
END;

CREATE TRIGGER trg_customers_max_4_update
BEFORE UPDATE OF login_id ON customers
WHEN NEW.login_id IS NOT NULL AND (OLD.login_id IS NULL OR NEW.login_id != OLD.login_id)
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM customers WHERE login_id = NEW.login_id) >= 4
    THEN RAISE(ABORT, 'MAX_4_CUSTOMERS_PER_LOGIN')
  END;
END;
```

---

## 3. Core Configuration & Protocol Contracts

### `BurstConfig` (Stored per Run, Editable in UI Before `ARM`)

```ts
export interface BurstConfig {
  mode: 'all_at_once' | 'priority_waves';
  waveSize: number;                     // Default: 50 (all at once); e.g. 20 for waves
  waveDelayMs: number;                  // Default: 0; e.g. 300-600 for waves
  maxConcurrentPaymentRenders: number;  // Default: 50 (unlimited); tunable e.g. 20 if CPU thrashes
  closeTabOnUpiSent: boolean;           // Default: false (safe for browser-callback gateways)
  windowParkMode: 'minimized' | 'parked-normal';
  stagingConcurrency: number;           // Default: 4 background loaders per PC
  shardsPerWorker: number;              // Default: 5
  contextsPerShard: number;             // Default: 10
  blockAssetsPostCaptcha: boolean;      // Default: true (CDP Network.setBlockedURLs)
  preconnectOrigins: string[];          // Payment provider hostnames to preconnect at ARM
}
```

### REST API Endpoints (`packages/coordinator`)
- **Runs:** `GET/POST /api/runs`, `GET/PATCH/DELETE /api/runs/:id`, `POST /api/runs/:id/validate` (Pre-Flight Validator report), `POST /api/runs/:id/purge-pii`
- **Import:** `POST /api/runs/:id/import/logins` (`.xlsx`/`.csv`), `POST /api/runs/:id/import/customers` (`.xlsx`/`.csv`), `GET /api/templates/:type` (downloadable sample spreadsheets)
- **Logins & Customers:** CRUD under `/api/runs/:id/logins` and `/api/runs/:id/customers`, `POST /api/runs/:id/assignments` (assign/unassign/reorder slots with `<= 4` enforcement), `POST /api/runs/:id/assignments/auto-fill` (fills open slots for ungrouped customers)
- **Operations:** `POST /api/runs/:id/start-staging`, `POST /api/runs/:id/arm`, `POST /api/runs/:id/abort`, `POST /api/runs/:id/sessions/:sessionId/focus`, `POST /api/runs/:id/sessions/:sessionId/retry`, `POST /api/runs/:id/sessions/:sessionId/swap-backup`
- **Reports:** `GET /api/runs/:id/report?format=json|csv`

### WebSocket Message Contracts
- **Coordinator → WorkerHost:**
  - `ASSIGN_BATCHES` (decrypted in-memory batch payloads sent over local/VPN TLS WS — never persisted to disk on workers)
  - `START_STAGING` (with `stagingConcurrency` and `siteConfig`)
  - `ARM_RUN` (with `BurstConfig` — triggers C++ asset blocking, preconnect injection, pre-measured coordinates, and `MutationObserver`)
  - `ABORT_RUN`
  - `FOCUS_SESSION` / `RETRY_SESSION` / `SWAP_BATCH_LOGIN`
- **WorkerHost → Coordinator:**
  - `WORKER_HELLO` + `WORKER_HEARTBEAT` (RAM free MB, CPU load, shard health)
  - `SESSION_STATE_BATCH` (batched state + millisecond timestamps every 300–500 ms during burst; immediate during staging)
  - `FOCUS_QUEUE_UPDATE` (currently focused session + queue length)
- **WorkerHost ↔ ShardProcess (Node IPC):**
  - `SHARD_INIT` → `SHARD_READY`
  - `FOCUS_REQUEST` → `FOCUS_GRANTED` → `FOCUS_RELEASED` (strict mutex — guarantees only 1 window per PC pops to front at a time)
  - `ARM_SHARD` → triggers local burst controller with zero Coordinator involvement at `T = 0`

---

## 4. `SiteAdapter` & CDP Fast-Path Design (`packages/worker`)

```ts
export interface SiteAdapter {
  readonly name: string;
  login(page: Page, creds: { username: string; password: string }, focus: FocusHelper): Promise<void>;
  navigateIntermediateSteps(page: Page, config: Record<string, unknown>): Promise<void>;
  fillCustomerForm(page: Page, customers: CustomerPayload[], focus: FocusHelper): Promise<void>;
  armContinueTrigger(
    page: Page,
    cdp: CDPSession,
    onUnlock: () => void
  ): Promise<{ dispatchContinueClick: () => Promise<void> }>;
  executePaymentFlow(
    context: BrowserContext,
    page: Page,
    upiId: string,
    onMilestone: (stage: 'PAYMENT_PAGE' | 'PAYMENT_PROVIDER' | 'UPI_SENT') => void,
    markUpiSubmitted: () => void
  ): Promise<void>;
}
```

### CAPTCHA #2 Focus & Release Flow (Zero Accidental Early Submit)
1. Shard fills all 1–4 customers, validates DOM input values match expected strings, focuses the CAPTCHA #2 `<input>`, and requests the PC Focus Lock from `WorkerHost`.
2. When `FOCUS_GRANTED` arrives, Shard restores window bounds to center-screen, brings the page to front, and injects a tiny temporary top banner (`Session #14 — Enter CAPTCHA #2 and press Enter to mark READY & advance`).
3. A temporary `keydown` listener intercepts `Enter` on CAPTCHA #2 (`e.preventDefault()` so it cannot prematurely submit the form), verifies the field is non-empty, removes the banner & listener, parks the window (`minimized` or `parked-normal`), transitions to `READY`, and sends `FOCUS_RELEASED` so `WorkerHost` pops the next queued window within < 50 ms.

### `T = 0` Execution Pipeline Inside Each Shard
1. On `ARM_SHARD`:
   - Calls `cdp.send('Network.setBlockedURLs', { urls: DEFAULT_BLOCK_PATTERNS })` (images, fonts, media, analytics — never touching JS/XHR/CSS needed for checkout).
   - Injects `<link rel="preconnect">` tags for `preconnectOrigins`.
   - Measures `Continue` button viewport center `(x, y)` and injects `MutationObserver` calling `window.__onTimerUnlock()`.
2. At `T = 0`:
   - `window.__onTimerUnlock()` fires immediately when `disabled` flips off.
   - If `mode === 'priority_waves'`, applies batch wave delay (`Math.floor(rank / waveSize) * waveDelayMs`); if `'all_at_once'`, delay is `0 ms`.
   - Fires `cdp.send('Input.dispatchMouseEvent', ...)` at `(x, y)` (`isTrusted: true`).
   - Acquires optional `paymentRenderSemaphore` (if `maxConcurrentPaymentRenders < totalSessions`), completes Payment Page → detects Payment Provider (same-page redirect, `<iframe>`, OR new popup via `context.waitForEvent('page')`) → fills `upiId` → latches `markUpiSubmitted()` → clicks Pay → logs `t_upi_sent_ms` → exits (`close()` if `closeTabOnUpiSent === true`, else leaves idle).

---

## 5. Phased Implementation Plan & Definition of Done

### Phase 1 — Monorepo Skeleton, Shared Contracts & Coordinator Core
**Goal:** Working Coordinator server, SQLite schema with `<= 4` DB triggers, AES-256-GCM encryption, Excel/CSV importer, and Pre-Flight Validator.

- [ ] Initialize root `package.json` npm workspaces, `tsconfig.base.json`, `.gitignore`, and `.env.example` (with auto-generated local 32-byte encryption key helper).
- [ ] Build `packages/shared`: domain types, `BurstConfig`, WS message Zod schemas, UPI VPA & customer field validators.
- [ ] Build `packages/coordinator/src/db`: SQLite setup (WAL), migration runner, all 5 tables + `trg_customers_max_4_*` triggers, typed repositories.
- [ ] Build `packages/coordinator/src/crypto`: AES-256-GCM encrypt/decrypt for passwords & ID numbers + SHA-256 duplicate-detection hash + PII purge service.
- [ ] Build `packages/coordinator/src/import`: `.xlsx` / `.csv` parser with clear row-level validation error reporting + sample template generator.
- [ ] Build Fastify REST routes + WebSocket hub (`workers` + `ui` channels).

**Verification / DoD:**
- Automated unit/integration tests pass for: attempting to assign a 5th customer to a login (rejected at both API & SQLite trigger), duplicate ID detection, invalid UPI VPA flagging, Excel/CSV import of 50 logins + 200 customers, and PII purge clearing ciphertext while keeping metrics.

---

### Phase 2 — Rich Day-Before Local Web UI (`packages/ui`)
**Goal:** Complete, fast, polished local web application for preparing runs, importing/editing up to 400 customers, visually assigning `0/4`–`4/4` login slots, and monitoring live runs.

- [ ] Set up Vite + React 19 + Tailwind CSS + Zustand + TanStack Table.
- [ ] **Runs & Config Page:** Create/duplicate runs, edit `BurstConfig` sliders/toggles, hardware pre-flight reminder banner.
- [ ] **Intake & Pre-Flight Validation Page:** Drag-and-drop Excel/CSV upload for logins & customers, inline editable tables, one-click "Run Pre-Flight Check" showing red/amber row badges (missing fields, bad UPI VPA, duplicate IDs, unassigned customers, insufficient logins).
- [ ] **Visual Login & Batch Assignment Board:**
  - Split layout: searchable Unassigned Customers panel (multi-select for families) + Grid of Login Cards (`Batch-01..50` + collapsible Backup Logins tray).
  - Each card shows `0/4`–`4/4` slot indicator, masked password reveal, UPI ID badge, priority order controls, and drop/quick-assign actions that hard-block > 4 customers.
  - One-click "Auto-Assign Remaining" for ungrouped customers.
- [ ] **Live Ops & Reports Pages (Scaffolded & wired to WS):** 50-tile session state grid, Focus Queue status bar, `Start Staging` / `ARM` / `ABORT` controls, "Bring to Front" & "Swap Backup Login" tile actions, millisecond waterfall table, CSV export, and Post-Run PII Purge button.

**Verification / DoD:**
- Load 50 logins + 200 customers + 5 backup logins in the UI; verify smooth rendering, pre-flight error catching, `4/4` cap enforcement, backup login management, and persistence across page reloads.

---

### Phase 3 — Local Mock Target Server (`packages/mock-site`)
**Goal:** Realistic local target portal + payment provider clone so we can stress-test 50 live Playwright sessions on your 5700X / 32 GB PC safely before touching any real site.

- [ ] Build login page with dynamically generated SVG text CAPTCHA #1 + session cookie (configurable idle timeout).
- [ ] Build 2–3 intermediate click-through pages matching the real flow's fixed page-item clicks.
- [ ] Build 4-customer form page with validation + CAPTCHA #2 + server-synced countdown timer (`GET /api/clock`, `Continue` disabled until `T = 0`, server rejects premature POSTs).
- [ ] Build Payment Page (select UPI + heavy dummy assets/JS bundle to simulate real burst CPU/RAM load) + Payment Provider page supporting 3 toggleable modes:
  - `redirect` (same-tab navigation)
  - `iframe` (embedded gateway frame)
  - `popup` (new browser tab)
  - Plus optional **Verify VPA** button toggle, configurable quota cap (e.g., 40 tickets), and optional HTTP `429` burst rate-limiter simulation.
- [ ] Add a `MOCK_FAST_BENCHMARK=1` mode **strictly on `mock-site`** (returns a deterministic test code on `localhost` only) so automated 50-session hardware stress runs can be repeated quickly when tuning shards/RAM/waves.

**Verification / DoD:**
- Manual walkthrough in Chrome completes the full flow in all 3 payment modes (`redirect`, `iframe`, `popup`); premature `Continue` clicks before `T = 0` are rejected by server.

---

### Phase 4 — Sharded Playwright Worker Engine, Focus Queue & Burst Controller (`packages/worker`)
**Goal:** Full multi-process worker runtime wired to Coordinator, `MockSiteAdapter`, and the Live Ops UI.

- [ ] Build `WorkerHost`: connects to Coordinator over WS, spawns `N` `ShardProcess` children via Node IPC, sends RAM/CPU heartbeats, and enforces the strict per-PC **Focus Queue Mutex**.
- [ ] Build `ShardProcess`: launches 1 Chromium instance with Windows anti-throttling & memory flags, manages up to `M` isolated `BrowserContext`s, recovers cleanly if a single context errors, and reports batched telemetry.
- [ ] Build CDP fast-path module (`packages/worker/src/cdp/`):
  - `Network.setBlockedURLs` post-CAPTCHA activation
  - `Browser.setWindowBounds` window focus & parking (`minimized` vs `parked-normal`)
  - `<link rel="preconnect">` injection
  - `MutationObserver` + pre-measured `Input.dispatchMouseEvent` (`isTrusted: true`) click trigger
- [ ] Build CAPTCHA #2 floating overlay + `Enter` capture to mark `READY` and advance queue seamlessly.
- [ ] Build Configurable Burst Controller (`all_at_once` vs `priority_waves` + `maxConcurrentPaymentRenders` semaphore + hard `upi_submitted_flag` idempotency guard).
- [ ] Implement `MockSiteAdapter` covering all 3 payment provider modes (`redirect`, `iframe`, `popup`).
- [ ] Build `scripts/dev-start.ts` so `npm start` launches Coordinator + Local WorkerHost + UI cleanly on 1 PC.

**Verification / DoD:**
- End-to-end human-in-the-loop run with 10 sessions against `mock-site`: Pipelined Auto-Focus Queue pops 1 window at a time smoothly, all 10 reach `READY`, `ARM` locks in, and at `T = 0` all 10 fire automatically and reach `UPI_SENT` with latency logs visible in the Dashboard.

---

### Phase 5 — 50-Session Stress Benchmark & Tuning (On Your Ryzen 7 5700X / 32 GB PC)
**Goal:** Collect real measurements on your hardware and lock in optimal defaults before writing the live adapter.

Run a structured benchmark matrix against `mock-site` with **50 simultaneous sessions**:
1. **Parked-Window Timer Drift Test:** Verify `windowParkMode: 'minimized'` vs `'parked-normal'` — confirm all 50 parked sessions trigger within **< 25 ms** of `T = 0` (zero Windows occlusion freeze).
2. **Shard Ratio Test:** Compare `5 shards × 10 contexts` vs `4 × 13` vs `8 × 7` — measure peak Windows RAM, CPU saturation, and any `Target crashed` errors.
3. **Burst Strategy Comparison:** Compare:
   - `all_at_once` (`waveSize = 50, delay = 0`)
   - `priority_waves` (`waveSize = 20, delay = 300ms`)
   - `all_at_once` Continue + `maxConcurrentPaymentRenders = 20`
   - Record `p50`, `p95`, `max` for `T=0 → Continue` and `T=0 → UPI Sent`.
4. **Provider Mode Verification:** Confirm `redirect`, `iframe`, and `popup` adapters all complete cleanly at 50-session concurrency.
5. **Multi-PC Scale Dry Run (Optional):** Verify connecting a 2nd WorkerHost instance (even simulated on localhost with a 2nd port/ID) splits 50+50 batches cleanly.

**Acceptance Criteria:**
- Peak total system RAM stays safely below **28 GB** on 32 GB machine (zero OOM / zero renderer crashes).
- 50/50 sessions click `Continue` within **< 50 ms** of DOM unlock.
- Clear documented winning `BurstConfig` defaults for your machine.

---

### Phase 6 — Live Site Adapter Integration & Gradual Live Rollout
**Goal:** Wire the real target website cleanly into `LiveSiteAdapter` and validate safely before a full 50-session run.

- [ ] Verify the **4 Open Site Items** (Section 6 below) by inspecting a single manual booking session with DevTools.
- [ ] Update `packages/shared` customer field schema & Pre-Flight Validator with the exact live customer form fields and length/format rules.
- [ ] Implement `packages/worker/src/adapters/live-site.adapter.ts` using resilient selectors (`role`, `label`, `name`, fallback CSS) and the verified payment provider handler (`redirect` / `iframe` / `popup` + optional Verify VPA).
- [ ] **Pilot Run (5–10 live sessions):** Verify real-world staging speed, IP rate-limit behavior (check for HTTP 429), and confirm S2S vs. browser-callback UPI finalization (`closeTabOnUpiSent`).
- [ ] **Scale-Up (25 → 50 live sessions):** Adjust `BurstConfig` if needed based on pilot latency/rate-limit observations.

---

## 6. Open Items to Verify Before Phase 6

Phases 1–5 have **zero blockers** and can be built and benchmarked immediately once you give the green light. Before Phase 6 (`LiveSiteAdapter`), we will confirm these 4 site-specific facts:

1. **Payment Provider delivery mode:** Same-page redirect, `<iframe>`, or new popup tab?
2. **UPI finalization behavior:** Server-to-server webhook (`closeTabOnUpiSent: true`) or browser redirect callback (`closeTabOnUpiSent: false`)?
3. **Exact customer form fields & rules:** Exact inputs per customer (name, age, gender, ID type/format, phone, etc.) to encode into the Day-Before Pre-Flight Validator and Excel/CSV templates.
4. **Payment Provider UPI steps:** Whether an explicit **"Verify VPA"** click is required before **"Pay Now"** becomes enabled.
