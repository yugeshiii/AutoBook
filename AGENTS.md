# AutoBook — Project Context, Rules & Design System

## 1. Product Context & Architecture

AutoBook is a high-concurrency, human-in-the-loop browser UI automation orchestrator for synchronized countdown ticket bookings.

- **Target Scale:** **50 concurrent sessions** (up to 200 customers) on the primary Windows PC (**Ryzen 7 5700X 8C/16T, 32 GB RAM**), scaling horizontally to **100+ sessions** (400+ customers) by adding a 2nd PC running `@autobook/worker` over LAN/Tailscale.
- **Batch & Payment Model:**
  - Max **4 customers per login** (hard-enforced in UI, Zod validator, `localStore`, and SQLite `BEFORE INSERT/UPDATE` triggers).
  - Each login uses **1 unique UPI ID (VPA)** shared by its 1–4 customers.
  - Spare **Backup Logins** pool supports 1-click failover if an account fails during staging.
- **Customer Data Schema (Current Scope — Local-First):**
  - `fullName`: trimmed string (2–100 chars).
  - `age`: strict integer (`1–120`).
  - `gender`: strictly `'M' | 'F' | 'T'` (Male / Female / Transgender).
  - `idNumber` (`idType: 'AADHAAR'`): 12-digit Indian Aadhaar (`^[2-9]\d{11}$`) validated with the **UIDAI Verhoeff checksum algorithm**, formatted `XXXX XXXX XXXX`, masked `XXXX XXXX 1234`, and deduplicated per run.
  - `phone`: optional 10-digit Indian mobile (`^[6-9]\d{9}$`).
  - **Storage:** All data is **100% local**. The UI defaults to browser `localStorage` (`autobook:local-data:v1`, works offline with `npm.cmd run dev:ui` + CSV/JSON export & PII purge) and syncs with 1 click to the local Coordinator SQLite DB (`./data/autobook.db`, WAL mode, AES-256-GCM encryption for passwords/Aadhaar) when running `npm.cmd start`.

### Two-Phase Booking Flow & Performance Architecture

1. **Staging Phase (`T - 20m` → `T - 1m`) — Calm & Pipelined:**
   - Target portal flow: Login (+ CAPTCHA #1) → identical fixed page-item clicks → 4-customer form (+ CAPTCHA #2) → wait on countdown timer (`Continue` stays disabled until `00:00`). Sessions stay alive ≥ 30 min idle and CAPTCHAs do not expire while waiting.
   - `WorkerHost` (1 per PC) spawns `5` `ShardProcess` child processes (`5 × 10` isolated Chromium `BrowserContext`s) and owns a strict **per-PC Focus Queue Mutex** so only **1 visible browser window** pops to the front at a time while 3–5 others load in the background.
   - On CAPTCHA #2 (disabled timer form), a temporary floating banner captures `Enter` (`preventDefault`) to verify non-empty entry, park the window, mark `READY`, and immediately advance the queue.
2. **Synchronized Burst Phase (`T = 0` → `T + 10s`) — Hands-Free & Max Performance:**
   - Zero CAPTCHAs/OTPs remain after `Continue`. Quota keeps draining until UPI completes.
   - Clicking **ARM** activates native C++ asset blocking (`CDP Network.setBlockedURLs`), injects `<link rel="preconnect">` for payment origins, pre-measures `Continue` viewport coordinates, and arms a page-side `MutationObserver`.
   - At `T = 0`, each shard triggers locally in `< 5 ms` via a direct CDP `Input.dispatchMouseEvent` (`isTrusted: true`), runs through `Payment Page → Payment Provider (redirect | iframe | popup) → optional Verify VPA → UPI Submit`, records lightweight millisecond telemetry, and exits fast.
   - **Configurable Burst Controller:** Defaults to `all_at_once`, with UI/config toggles for `priority_waves` (`waveSize`, `waveDelayMs`), `maxConcurrentPaymentRenders`, `windowParkMode` (`minimized` vs `parked-normal`), and `closeTabOnUpiSent` (`false` by default until S2S webhook vs browser-callback is verified).

### Monorepo Map & Commands (Windows / Node 24)

- `packages/shared` — Domain types, Zod schemas, WS/IPC protocols, UPI VPA & Verhoeff Aadhaar validators, Pre-Flight Validator.
- `packages/coordinator` — Fastify REST + WS hub, Node 24 built-in `node:sqlite` (WAL + `SAVEPOINT` transactions + `<= 4` triggers), AES-256-GCM vault, Excel/CSV importer, Run Orchestrator.
- `packages/worker` — `WorkerHost`, `ShardProcess`, CDP fast-paths (`packages/worker/src/cdp/fast-paths.ts`), Burst Controller, `SiteAdapter` (`MockSiteAdapter` + Phase 6 `LiveSiteAdapter` stub).
- `packages/ui` — React 19 + Vite + Tailwind v4 + `shadcn/ui` (`base-nova`) local-first dashboard.
- `packages/mock-site` — Local target clone (SVG CAPTCHAs, server-synced timer, `redirect`/`iframe`/`popup` UPI gateway, Verify VPA, quota & HTTP 429 simulation).
- `scripts/` — `dev-start.ts` (`npm.cmd start`), `benchmark-mock.ts` (`npm.cmd run benchmark -- --sessions=50 --shards=5`).
- **Commands (PowerShell — use `.cmd` shims):** `npm.cmd run dev:ui`, `npm.cmd start`, `npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build`.

### Open Phase 6 Items (Verify Before Wiring `LiveSiteAdapter`)
1. Payment provider delivery mode (`redirect` vs `iframe` vs `popup`).
2. UPI finalization type: S2S webhook (`closeTabOnUpiSent: true`) vs browser redirect callback (`false`).
3. Any extra live customer form fields beyond `fullName`, `age`, `gender (M/F/T)`, `AADHAAR`, `phone`.
4. Whether Payment Provider requires clicking **Verify VPA** before **Pay Now**.

---

## 2. Engineering Rules

1. **Human-in-the-loop CAPTCHAs only:** Never automate, OCR, relay, or bypass CAPTCHAs/anti-bot checks. Always use `focus.withFocus('CAPTCHA_1' | 'CAPTCHA_2', ...)` in visible browser windows. (`mockFastBenchmark` is strictly gated to `127.0.0.1` mock stress runs.)
2. **Hard no-double-payment guard:** Latch `upiSubmittedFlag = true` immediately before clicking final Pay; never auto-retry or swap logins once latched.
3. **Zero Coordinator hop at `T = 0`:** Coordinator sends `ARM` *before* `T = 0`; shards fire locally via `MutationObserver` + CDP click.
4. **Zero JS request interception during burst:** Use native C++ `CDP Network.setBlockedURLs` post-CAPTCHA — never `page.route` across 50 active tabs.
5. **Windows & `tsx` runtime hygiene:**
   - Keep Chromium anti-throttling & memory flags (`--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`, `--disable-features=CalculateNativeWinOcclusion,BackForwardCache,...`).
   - Pass plain JS string scripts to `page.evaluate(...)` (never nested `const fn = () => ...` closures) because `tsx`/esbuild `keepNames` injects `__name(...)` which throws `ReferenceError` in the browser.
   - Use `node:sqlite` with `withTransaction` (`SAVEPOINT` nesting) and `shell: process.platform === 'win32'` when spawning `.cmd` on Windows Node 24.
6. **Keep site selectors isolated:** Target-site DOM selectors belong strictly inside `packages/worker/src/adapters/`.
7. **Pinpoint every error (mandatory across all packages):** Never swallow errors or emit vague messages. Throw/wrap failures with `AutoBookError` (`@autobook/shared`) capturing exact `code`, `stage`, `source` (`ClassName.method`), `url` (current browser URL when in Playwright), `selector` (exact failing selector for DOM errors), and `stack`. Every runtime error must persist to `run_logs` and surface in both the UI Toaster and the Live Ops / Reports log views with expandable diagnostics.
8. **Verify every change:** Run `npm.cmd run typecheck` and `npm.cmd test` after edits.

---

## 3. Design System & UI Rules (Distilled `shadcn/ui` + `Operate` Craft Floor)

- **Theme (`packages/ui/src/index.css`):** OKLCH **Monochrome Ink & Graphite** — pure paper canvas + subtle `--sidebar` tint and near-black ink `--primary` in Light; refined obsidian canvas + chalk-white `--primary` in Dark; muted semantic status tokens (`--success`, `--warning`, `--info`, `--destructive` and `*-subtle`) reserved strictly for validation & state (no decorative blue buttons or card-soup).
- **Layout:** Full-bleed desktop workspace (`h-screen overflow-hidden`) with a slim 224px sidebar, single 48px command header per view, edge-to-edge hairline tables, and full-height right-hand Inspector panes (no nested floating cards or AI filler subtitles).
- **Dark Mode:** Managed by `ThemeProvider` (`packages/ui/src/components/theme-provider.tsx`) + anti-FOUC script in `packages/ui/index.html`. Defaults to `'system'` (`prefers-color-scheme`) with `System / Light / Dark` `ToggleGroup`.
- **`shadcn/ui` (`base-nova`, Base UI primitives, Lucide icons, Geist Variable font):**
  - Add new primitives via `npx.cmd shadcn@latest add <name>` inside `packages/ui`.
  - **Base UI API differences:** Use `render={<El />}` (+ `nativeButton={false}` for non-button elements like `<a>`/`<span>`) instead of `asChild`. `<Select items={items}>` requires an `items` prop and `<SelectGroup>` around `<SelectItem>`. `<ToggleGroup>` uses array `value={[val]}` + `onValueChange` (no `type="single"`).
  - **Composition:** Forms use `FieldGroup` + `Field` + `FieldLabel`/`FieldError` with `data-invalid` on `Field` and `aria-invalid` on controls. Use `ToggleGroup` for 2–5 options (e.g., `M / F / T` gender), `InputGroup` + `InputGroupInput`/`InputGroupAddon` for decorated inputs, full `CardHeader`/`CardTitle`/`CardContent` composition, `Alert` for callouts, `Empty` for empty states, `AlertDialog` instead of `window.confirm`, `Badge` instead of styled spans, `Separator` instead of `<hr>`.
  - **Styling discipline:** Semantic tokens only (`bg-background`, `text-muted-foreground`, `bg-success-subtle text-success`) — zero raw Tailwind palette colors (`bg-blue-500`, `text-emerald-400`) and zero manual `dark:` overrides. Use `flex flex-col gap-*` (no `space-y-*`/`space-x-*`), `size-*` for equal dimensions, `cn()` for conditionals, `data-icon="inline-start"` on button icons (no sizing classes on icons inside shadcn buttons), and `tabular-nums` for ages, Aadhaar numbers, slot counts, and latencies.
- **Operate-Mode Craft Floor:** Precision, scanability, and consistency over decoration. No eyebrows/kickers above headings, no nested cards, no gradient text, no decorative animations (150–250 ms state transitions only). Error messages must name both the problem and the recovery. Verify both Light and Dark renders when modifying UI.
