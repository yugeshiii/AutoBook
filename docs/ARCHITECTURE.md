# AutoBook — System Architecture

> **Status:** Planning (Design Locked — Pre-Implementation)
> **Companion Document:** [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)

---

## 1. Purpose & Scale Targets

AutoBook is a high-concurrency browser UI automation orchestrator designed for synchronized countdown ticket bookings.

| Metric | Phase 1 Target (Single PC) | Scale-Out Target (Multi-PC) |
| :--- | :--- | :--- |
| **Concurrent Browser Sessions** | **50 sessions** | **100+ sessions** |
| **Customers per Run** | Up to **200 customers** (max 4/login) | Up to **400+ customers** |
| **Payment Setup** | 1 unique UPI ID per login (shared by its ≤4 customers) | Same |
| **Primary Hardware** | Windows — Ryzen 7 5700X (8C/16T), 32 GB RAM | Primary PC + 1–2 additional PCs/laptops/VMs |
| **CAPTCHA Handling** | **100% human-in-the-loop** in visible browser windows | Distributed across 1 human operator per PC |

---

## 2. Core Architectural Insight: Two-Phase Split

The booking workflow separates naturally into two phases with opposite resource profiles:

1. **Staging Phase (`T - 20m` → `T - 1m`) — Calm & Pipelined**
   - Sessions stay alive ≥ 30 minutes on idle and CAPTCHAs do not expire while waiting on the form.
   - 3–5 sessions advance asynchronously in the background (login form fill → fixed intermediate clicks → 4-customer form fill).
   - Whenever a session needs human input (CAPTCHA #1 at login or CAPTCHA #2 on the user-details page), it enters a **Single-Window Auto-Focus Queue** so the operator solves CAPTCHAs nonstop with zero dead wait time (~6–10 minutes for 50 sessions / 100 CAPTCHAs).
2. **Burst Phase (`T = 0` → `T + 10s`) — Full Concurrency & Max Performance**
   - Zero CAPTCHAs or OTPs remain after `Continue` unlocks.
   - All 50 `READY` sessions are already parked on the form with `Continue` pre-measured and armed.
   - The millisecond `Continue` unlocks, sessions fire concurrently through `Continue → Payment Page → Payment Provider → UPI ID Submit`, record lightweight millisecond telemetry, and exit cleanly.

---

## 3. High-Level Topology (Coordinator + Sharded Workers)

We decouple orchestration from browser execution so everything runs on **1 PC today (`npm start`)**, and scales to **100+ sessions** later by connecting a second PC over LAN/Tailscale with zero code rewrite.

```mermaid
flowchart TD
    UI["React + Vite Web Dashboard (Day-Before Prep + Live Ops)"]
    COORD["Coordinator Server (Node.js + Fastify + WebSocket)"]
    DB[("Local SQLite DB — WAL Mode + AES-256-GCM")]

    UI <-->|"REST + Batched WS (300-500ms during burst)"| COORD
    COORD <--> DB

    subgraph PC1["Primary PC (Ryzen 7 5700X / 32GB — Up to 50 Sessions)"]
        HOST1["WorkerHost Process (WS Client + Per-PC Focus Queue)"]
        S1["Shard 1 (1 Chromium, 10 Contexts)"]
        S2["Shard 2 (1 Chromium, 10 Contexts)"]
        S3["Shard 3 (1 Chromium, 10 Contexts)"]
        S4["Shard 4 (1 Chromium, 10 Contexts)"]
        S5["Shard 5 (1 Chromium, 10 Contexts)"]
        HOST1 <-->|"Node IPC"| S1 & S2 & S3 & S4 & S5
    end

    subgraph PC2["Optional 2nd PC / Laptop (Future 100-Session Scale)"]
        HOST2["WorkerHost #2 (5 Shards = 50 More Sessions + 2nd Operator + 2nd IP)"]
    end

    COORD <-->|"Local WS"| HOST1
    COORD <-.->|"LAN / Tailscale WS"| HOST2

    S1 & S2 & S3 & S4 & S5 -->|"Isolated SiteAdapter"| TARGET["Target Portal + Payment Provider"]
```

### Critical Timing Rule
**Never route the `T = 0` trigger over the network.** The Coordinator transitions sessions to `ARMED` *before* `T = 0` (e.g., `T - 30s`). Each Shard arms a local DOM trigger inside every page so `Continue` fires locally in **< 5 ms** with zero Coordinator round-trip.

---

## 4. Performance Engineering Rationale

### Why Sharded TypeScript (Node.js) + Playwright + Raw CDP

When driving 50 live browser tabs simultaneously, **~95%+ of CPU usage and ~97%+ of RAM live inside Chromium's C++/V8 renderers**, not in the controller language:

| Alternative | Assessment |
| :--- | :--- |
| **Python + Playwright** | Eliminated — Playwright Python spawns a Node.js driver subprocess and serializes every command over stdio pipes, adding IPC overhead during bursts. |
| **Go (`chromedp`/`rod`) / Rust (`chromiumoxide`)** | Controller latency advantage over sharded localhost Node CDP is < 1 ms (negligible vs. 1,500–4,000 ms in Chromium/network), at a steep cost in selector/iframe/popup ergonomics when adapting to live site DOM changes. |
| **Chrome Extension across 50 profiles** | Eliminated — 50 full browser processes consume 3–4× the RAM of pooled `BrowserContext`s (overflows 32 GB RAM). |
| **Sharded Node.js (TS) + Playwright + Raw CDP** | **Selected** — Native Playwright speed, isolated V8 event loops per shard, raw CDP escape hatches for the exact hot paths, shared TypeScript types across backend + UI, and fast DOM inspection/updates. |

### The 7 Low-Level Performance Optimizations

1. **Multi-Process Worker Sharding (`5 × 10` Default)**
   - Running 50 contexts in one Node process or one Chromium process creates event-loop and Chromium IO-thread contention.
   - Spawning **5 Shard processes × 1 Chromium instance × 10 isolated `BrowserContext`s** isolates V8 event loops, balances across the 5700X's 16 threads, keeps burst RAM within ~18–24 GB, and limits any single Chromium crash to 10 sessions.
2. **Native C++ Asset Blocking (`CDP Network.setBlockedURLs`) — Post-CAPTCHA Only**
   - Avoid `page.route('**/*', ...)` at `T = 0`: intercepting ~2,000 HTTP requests/sec across 50 tabs through JS in Node stalls the event loop.
   - Instead, leave assets unblocked during staging so CAPTCHA images render cleanly; the moment a session enters `READY`, call `cdp.send('Network.setBlockedURLs', { urls: [...] })` to drop images, fonts, video, and analytics **natively in Chromium C++** with zero Node round-trips during the Payment Page → Payment Provider burst.
3. **Sub-5ms `isTrusted` Click Trigger**
   - Avoid default `locator.click()` at `T = 0` (runs multiple CDP actionability checks: visibility, stability, scroll, hit-test).
   - Once `ARMED`, pre-compute `Continue` viewport coordinates `(x, y)`, inject a `MutationObserver` on `continueBtn.disabled`, expose a CDP binding (`window.__onTimerUnlock()`), and dispatch a direct CDP `Input.dispatchMouseEvent` (`mousePressed` + `mouseReleased`) at `(x, y)`. Produces **`event.isTrusted === true`** in **~1 CDP round-trip (< 5 ms)**.
4. **Windows Anti-Throttling & Memory Flags**
   - `--disable-background-timer-throttling`
   - `--disable-backgrounding-occluded-windows`
   - `--disable-renderer-backgrounding`
   - `--disable-features=CalculateNativeWinOcclusion,BackForwardCache,Translate,MediaRouter,OptimizationHints`
   - `--disable-extensions --disable-sync --disable-default-apps --no-first-run --mute-audio`
   - Disabling `CalculateNativeWinOcclusion` stops Windows from freezing countdown timers in parked windows. Disabling `BackForwardCache` prevents Chromium from retaining full previous-page DOM/JS heaps across `Login → Steps → Form → Payment → Provider`, saving **~2–5 GB RAM** at burst peak.
5. **Payment Provider DNS/TLS Pre-Connect (`T - 10s`)**
   - Inject `<link rel="preconnect" href="https://payment-provider-origin" crossorigin>` into every `READY` page once armed to complete DNS + TCP + TLS handshakes ahead of `T = 0`, saving **100–300 ms** per session.
6. **Burst-Safe Telemetry Batching**
   - During `T = 0` to `T + 15s`, shards buffer millisecond timestamps in memory and flush batched updates to Coordinator/React UI every **300–500 ms** so UI re-renders never compete with Chromium renderers for CPU.
7. **Fast-Exit Post-UPI Lifecycle + Hard No-Double-Payment Guard**
   - Zero screenshots, PDF downloads, or extra DOM scraping during the burst.
   - `upi_submitted_flag = 1` is latched immediately before clicking final Pay — zero automatic payment retries ever.
   - `closeTabOnUpiSent` is a configurable boolean: set `true` only once verified that the gateway finalizes via server-to-server webhook; keep `false` (tab stays idle at ~0% CPU) if the booking site requires the browser callback redirect after UPI PIN approval.

---

## 5. Session State Machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> LOGGING_IN : "Shard starts batch (3-5 concurrent loaders)"
    LOGGING_IN --> NEEDS_CAPTCHA_1 : "Creds filled, requests PC Focus Lock"
    NEEDS_CAPTCHA_1 --> NAVIGATING : "Human submits CAPTCHA 1, releases lock"
    NAVIGATING --> FILLING_FORM : "Fixed intermediate clicks complete"
    FILLING_FORM --> NEEDS_CAPTCHA_2 : "1-4 customers filled & verified"
    NEEDS_CAPTCHA_2 --> READY : "Human types CAPTCHA 2 + Enter, window parks"
    READY --> ARMED : "Operator clicks ARM (blocks assets + preconnect + observer)"
    ARMED --> BURST_CONTINUE : "MutationObserver fires at T = 0 (<5ms)"
    BURST_CONTINUE --> PAYMENT_PAGE : "Payment selection page loaded"
    PAYMENT_PAGE --> PAYMENT_PROVIDER : "Provider loaded (redirect / iframe / popup)"
    PAYMENT_PROVIDER --> UPI_SENT : "UPI ID filled & submitted (idempotency lock)"
    UPI_SENT --> DONE : "Fast exit (close or idle per config)"

    LOGGING_IN --> FAILED : "Auth error (1-click backup login swap)"
    BURST_CONTINUE --> FAILED : "Sold out / HTTP 429 / CAPTCHA typo"
    PAYMENT_PROVIDER --> FAILED : "Gateway timeout / invalid VPA"
```

---

## 6. Pluggable Site Adapter Boundary

All target-site selectors and DOM logic are isolated in `packages/worker/src/adapters/` behind a strict `SiteAdapter` interface so UI changes on the target site never require editing the orchestrator, database, focus queue, or burst engine:
- `MockSiteAdapter` — targets our local `mock-site` clone for repeatable 50-session hardware benchmarks.
- `LiveSiteAdapter` — wired in Phase 6 after verifying the 4 open live-site details.

---

## 7. Edge Cases & Risk Mitigations

| Risk / Edge Case | Impact | Mitigation |
| :--- | :--- | :--- |
| **Single-IP HTTP 429 / WAF rate-limit** | Simultaneous POSTs rejected | Configurable micro-waves (`waveSize`, `waveDelayMs`), optional per-context proxy support, and horizontal split across a 2nd PC/ISP via Coordinator+Worker |
| **32 GB RAM ceiling at burst peak** | Swap thrashing / tab OOM | `5 × 10` pooled contexts, `BackForwardCache` disabled, C++ `Network.setBlockedURLs`, configurable `closeTabOnUpiSent`, verified on Local Mock before going live |
| **CPU contention across 50 renders** | All 50 slow down together | Configurable Burst Controller supports all-at-once, priority micro-waves, or `maxConcurrentPaymentRenders` cap — chosen via Local Mock benchmark data |
| **Windows occlusion freezes timers** | `Continue` lags past `00:00` | Anti-throttling launch flags + switchable `windowParkMode` (`minimized` vs `parked-normal`) verified during Phase 5 benchmark |
| **Closing tab breaks non-S2S payment callback** | Money debited, ticket fails | Default `closeTabOnUpiSent = false` (idle tab uses ~0% CPU) until S2S webhook behavior is confirmed on live site |
| **Double UPI submission** | Duplicate charge request | Hard `upi_submitted_flag` latch set prior to final submit click; never auto-retried |
| **Focus conflict between 5 shards** | Chrome windows fight for foreground | `WorkerHost` owns a single strict mutex Focus Queue per PC; only 1 window is ever brought forward at a time |
| **CAPTCHA #2 window has no submit trigger** | Operator stuck on disabled form | Temporary floating overlay + `Enter` key listener on CAPTCHA #2 input validates non-empty entry, removes overlay, parks window, and advances queue |
| **1 Chromium process crashes mid-staging** | Sessions lost | Sharded isolation limits blast radius to 10 sessions; Dashboard flags them for immediate re-stage |
| **Locked/invalid login credentials** | 4 customers stranded | Dedicated Backup Logins pool + 1-click "Swap Backup Login" in UI |
| **Sensitive PII & passwords on disk** | Security/privacy exposure | AES-256-GCM encryption at rest with local `.env` key + 1-click Post-Run PII Purge (keeps anonymized latency metrics) |
| **Windows sleep / power throttling / Wi-Fi jitter** | Burst delay or TLS drops | Pre-flight hardware/environment check banner in Dashboard (free RAM, High Performance plan, wired Ethernet reminder) |
