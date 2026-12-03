# WebTun — Performance Improvement Backlog

**Last updated:** 2026-12-02 (baseline v2.4.4; verified against codebase)  
**Scope:** Backend (`server.js`, `lib/`), frontend (`public/js/`, `public/css/`, `public/sw.js`), Electron host (`electron/main.js`).  
**Status:** Open backlog only — all items verified as already implemented in v2.4.2–v2.4.4 have been moved to Section 4.

---

## 1. Remaining Open Items

### A. Backend — I/O, Caching & Startup

| ID | Sev | Area | Finding & Recommendation |
|---|---|---|---|
| P-010 | Low | `server.js` rate limiter | Behind a tunnel all clients share `127.0.0.1`, making the per-IP bucket effectively global. Add per-token buckets for multi-user tunneled instances. |
| P-020 | Medium | `lib/server/git.js` | `GET /api/git/status` uses a 20 s timeout on the whole repo; very large repos can stall the panel. Lower timeout or surface a "large repo" state. |
| P-022 | Low | `public/js/git.js` / `lib/server/git.js` | Status and diff refreshes always re-fetch full payloads. Add `ETag` / `If-None-Match` or a lightweight Git state token. |
| P-043 | Medium | `server.js`, `lib/` | `server.js` eagerly requires every subsystem (cloudflared, SSH, tunnels, license) on boot. Lazy-`require()` optional subsystems on first use to cut cold start and memory. |
| P-045b | Low | `lib/server/files.js` | `/api/files/image` already supports `ETag` / `304`, but lacks HTTP `Range` support (unlike `/api/files/download`, which has `Accept-Ranges` + `downloadRange`) for large inline media previews. |
| P-046 | Low | `lib/server/files.js` | Tighten `stat`/`lstat` handling on directory listings where `dirent` already indicates non-symlink entries. |

### B. Frontend — Rendering, Memory & Polling

| ID | Sev | Area | Finding & Recommendation |
|---|---|---|---|
| P-026b | Low | `public/js/viewers.js` | PDF (`_pdfLazyObserver`), DOCX (lazy embedded image hydration), and XLSX/CSV (chunked 200-row rendering) are now progressive; EPUB chapter virtualization remains optional future work. |
| P-028 | Medium | `public/js/*` | Multiple independent `setInterval` timers remain across feature modules (file-watch and system-pulse already pause on `visibilitychange`). Consolidate remaining timers into a single visibility-aware scheduler that self-clears when panels close. |
| P-032 | Low | `public/js/terminal.js` | Audit `closeTab` to verify all per-tab decoders/buffers are nulled explicitly on close for prompt GC. |
| P-047 | Low | `public/js/core.js`, `editor-buffers.js` | Batch frequent small `localStorage` writes (settings, drafts) to avoid synchronous storage stalls on low-end devices. |

---

## 2. Measurement Plan (Before Implementing Open Items)

- **Backend:** Capture Node `--prof` / `perf_hooks.monitorEventLoopDelay` baselines on `/api/files`, `/api/git/status`, and `/api/sessions`.
- **Frontend:** Record Chrome Performance Long Tasks, layout/paint cost, and heap snapshots with large directories (10,000+ entries) and heavy EPUB/Office documents.
- **Network:** Verify SSE push vs 10 s polling request frequency and repeat-view cache hits.

---

## 3. Intentional / Out of Scope

Deliberate product decisions (per `AGENTS.md`) that should **not** be changed in the name of optimization:
- Full-filesystem access by default (`ALLOW_FULL_FS=true`).
- Token in URL for WebSocket / `img` / `iframe` subresources.
- Empty PIN meaning no auth.
- Zero-bundler frontend workflow (any minification must remain optional, never a dev-time requirement).

---

## 4. Completed (Verified in v2.4.4 Codebase)

All of the following findings from the v2.3.7 audit are confirmed implemented:
- **Compression (P-008):** Native Brotli (`br`) and Gzip middleware in `server.js` (~75% payload reduction, ≥1 KB threshold, skipping 204/304).
- **CPU & process sampling (P-001, P-002, P-003):** Consecutive delta CPU sampling in `/api/system`; 2 s TTL `cachedResolvePtyCwd` plus `/proc/<pid>/task/<pid>/children` fast path.
- **Search, Git & I/O (P-004, P-005, P-006, P-007, P-015, P-021, P-036, P-045a, FS-01, FS-02, GIT-01):** Pooled regex search worker (20 s idle timeout), streamed `cloudflared` SHA-256 hashing, debounced audit/history writes (300 ms), parallelized Windows drive probes, `_gitRootCache` (128-entry TTL cache in `lib/server/git.js`), Electron offset-based tail log rotation (`fs.readSync` in `electron/main.js`), `ETag`/`304` on `/api/files/image`, excluded `node_modules`/`.git`/build dirs from search, cached conflict-naming probes, and `Buffer`-level Git newline counting.
- **Terminal, Editor, UI & PWA (P-011, P-012, P-016, P-017, P-019, P-023, P-024, P-025, P-026a, P-027, P-031, P-034, P-039, P-040, P-042, P-044, TIME-01):** Gated PTY `drainCheck`, fast-sliced terminal output to next ESC, lazy `IntersectionObserver` thumbnails with `decoding="async"` and blob URL revocation (`img._blobUrl`), precomputed `sortFiles` keys, windowed file-list virtualization (`≥200` items) with cached `div._refs` sub-element references, server-side `fs.watch` SSE push (`lib/server/file-watcher.js` + `/api/files/events`) pausing 10 s polling with automatic fallback, lazy DOCX image hydration and progressive 200-row chunked XLSX/CSV rendering, lazy CodeMirror release (`releaseTabEditor` on tab switch and exiting Tiles Mode), PDF `_pdfLazyObserver`, removed `backdrop-filter` blur overhead across panels/overlays, `content-visibility: auto` on long lists, `tmux` `history-limit 10000` + configurable `settings.scrollback`, removed redundant SW cache-hit background fetches, and `visibilitychange` pausing on file-watch/system-pulse timers.