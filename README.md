# AutoBook

High-concurrency, human-in-the-loop browser UI automation orchestrator for synchronized countdown ticket bookings — engineered for **50 simultaneous sessions on a single PC** (Ryzen 7 5700X / 32 GB RAM) with clean horizontal scaling to **100+ sessions** across Coordinator + Worker nodes.

## Documentation & Context

- **[AGENTS.md](AGENTS.md)** — Core project context, engineering rules, customer/batch schema, and distilled UI design system (`shadcn/ui` `base-nova` Monochrome Ink & Graphite + system dark mode).
- **[System Architecture](docs/ARCHITECTURE.md)** — Topology, performance engineering rationale, 7 low-level Chromium/CDP optimizations, state machine, and edge-case mitigations.
- **[Detailed Implementation Plan](docs/IMPLEMENTATION_PLAN.md)** — Monorepo layout, SQLite schema & `<= 4 customers/login` triggers, REST/WS contracts, Focus-Queue & Burst Controller specs, Web UI screens, Local Mock Server benchmark protocol, and 6-phase roadmap.

## Current Capabilities

- **Local-First Data Collection UI (`packages/ui`):** Full-bleed monochrome workspace with system-default dark mode (`System / Light / Dark`). Defaults to browser `localStorage` (works offline via `npm.cmd run dev:ui`), with CSV import/export, JSON backup, PII purge, and 1-click sync to the local Coordinator SQLite DB.
- **Strict Customer & Batch Validation (`packages/shared` + `packages/coordinator`):** Enforces `Name`, integer `Age (1–120)`, `Gender (M / F / T)`, 12-digit UIDAI **Aadhaar Verhoeff checksum** (`XXXX XXXX XXXX`), valid UPI VPA, and **max 4 customers per login** (UI, Zod, `localStore`, and SQLite triggers).
- **4-Slot Batch Assignment Board:** Drag-and-drop or multi-select up to 4 customers onto each login + shared UPI ID, plus a dedicated Backup Logins failover pool.
- **Sharded Playwright Worker Engine (`packages/worker`) & Mock Portal (`packages/mock-site`):** `5 × 10` pooled Chromium shards, Windows anti-throttling flags, per-PC Focus Queue mutex, native C++ `CDP Network.setBlockedURLs`, sub-5ms `MutationObserver` + CDP clicks, Configurable Burst Controller, and `redirect` / `iframe` / `popup` payment provider support.

## Quick Start (Windows / PowerShell)

> Note: If PowerShell restricts `npm.ps1`, use `npm.cmd` and `npx.cmd`.

```powershell
# 1. Install dependencies & Chromium (if not already installed)
npm.cmd install
npx.cmd playwright install chromium

# 2A. Run ONLY the local-first Data Collection UI (browser localStorage, no backend required)
npm.cmd run dev:ui
# -> http://127.0.0.1:5173

# 2B. Or launch the full stack (Coordinator SQLite + WorkerHost + UI + Mock Portal)
npm.cmd start
# - Dashboard UI: http://127.0.0.1:5173
# - Coordinator:  http://127.0.0.1:4000
# - Mock Portal:  http://127.0.0.1:4100 (Admin: http://127.0.0.1:4100/admin)

# 3. Run typecheck, unit/integration tests, and production build
npm.cmd run typecheck
npm.cmd test
npm.cmd run build

# 4. Run Phase 5 Hardware Stress Benchmark against Local Mock Site (50 sessions across 5 shards)
npm.cmd run benchmark -- --sessions=50 --shards=5 --provider-mode=redirect
```

## Scaling to a 2nd PC (100 Sessions)

Point a 2nd PC running `@autobook/worker` at the primary Coordinator WebSocket URL:

```powershell
$env:WORKER_ID="pc-secondary"
$env:COORDINATOR_WS_URL="ws://<PRIMARY_PC_IP>:4000/ws/worker"
$env:WORKER_SHARDS="5"
$env:WORKER_CONTEXTS_PER_SHARD="10"
npm.cmd run dev:worker
```
