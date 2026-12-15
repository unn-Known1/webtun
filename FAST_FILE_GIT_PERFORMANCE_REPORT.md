# WebTun — Millisecond File, Git & Terminal Execution Performance Analysis Report

**Date:** 2026-12-15  
**Baseline:** WebTun v2.4.4 (`server.js`, `lib/server/`, `lib/pty-fallback.js`, `lib/pty-bridge.py`, `lib/zip-store.js`, `public/js/`)  
**Reference Benchmark Architecture:** [RustyFiles (`gelenmedya/rustyfiles`)](https://github.com/gelenmedya/rustyfiles/) & low-latency terminal emulators (Alacritty / Ghostty / VS Code xterm flow-control patterns)  
**Scope:** End-to-end latency audit and implementation across file operations (copy, move, paste, delete, rename, listing, search, upload, archive, live watch), Git operations (status, diff, stage/unstage, commit, branch, log, stash, tags, blame, hunks), server infrastructure, and terminal command execution (keystroke-to-echo RTT, command Enter hot path, tmux/shell startup, PTY/WebSocket throughput, fallback PTY bridge, and xterm.js rendering).  
**Status:** **Gaps audited & fixed; all Phase 1–4 pure-JS/Node/Python optimizations implemented and verified (`npm run check` & `npm test`: 108 pass, 0 fail, 1 optional OpenSSH skip, `smoke ok`).** Zero new npm dependencies added.

---

## 1. Executive Summary

WebTun's current file explorer, Git panel, and terminal subsystem are well-hardened for security and correctness, but several structural bottlenecks currently add **100 ms to 5,000+ ms** to file/Git actions and **50 ms to 500+ ms** of avoidable latency/jitter to terminal command execution — all of which can be reduced to **single-digit to low-double-digit milliseconds** locally (and **1 RTT** over a Cloudflare Tunnel).

### Top 12 Bottlenecks Found in the Codebase

| # | Area | Exact Location | Current Cost | Target Cost | Root Cause |
|---|---|---|---|---|---|
| 1 | **HTTP Compression** | `server.js:253` | +80–400 ms per ≥1 KB JSON response | 1–3 ms (0 ms loopback) | `zlib.createBrotliCompress()` defaults to **quality 11** (archival max) instead of quality 4. |
| 2 | **Paste Preflight & Serial Loop** | `public/js/files.js:1553–1620` | +100–5,000 ms + N×2 RTTs + HTTP 429s | < 5 ms (local) / 1 RTT | Runs serial `/api/files/stat` + recursive `/api/files/size` **before** copying or even same-mount moving, then sends 1 serial `POST` per file instead of batching. |
| 3 | **No CoW / Reflink & Serial Copy/Merge** | `lib/server/files.js:575–578`, `lib/server/file-operations.js:16–25` | Seconds on large files/trees | < 1 ms (APFS/Btrfs/XFS/ZFS/ReFS), 4–8× faster elsewhere | `copyFile` omits `COPYFILE_FICLONE`; `fsPromises.cp` runs single-threaded in JS; `mergeDirs` deep-copies colliding folders into `os.tmpdir()` (cross-mount 3× I/O). |
| 4 | **Git Status Cascade (6–8 Spawns)** | `lib/server/git.js:146–204` | 60–200 ms (Linux/macOS), 300–800 ms (Windows) | 1–15 ms | Spawns 6–8 `git` processes per status call (5 strictly sequential), including redundant `diff --numstat` on clean trees, `rev-parse @{u}`, `stash list`, and `rev-parse --absolute-git-dir`. |
| 5 | **Git Panel Waterfall (6 HTTP / 11–13 Spawns)** | `public/js/git.js:48–110` | 150–1,200 ms on every folder click / stage / paste | 5–25 ms (0 ms on same-repo nav) | `refreshGitPanel` runs `status` → `branches` → `stash` + `log` + `identity` + `tags` on every directory navigation, sort, select-mode toggle, and file mutation. |
| 6 | **Broken Live Dir Watcher (SSE Bug)** | `lib/server/file-watcher.js:55` vs `public/js/editor-panel.js:776` | Live updates silently dropped (∞ ms until manual refresh) | 20–50 ms incremental patch | Server emits `{ dir: dirPath, filename }`, client checks `data.path !== currentPath` (`undefined`!), dropping all `dir-changed` events while disabling fallback polling. |
| 7 | **Global Rate Limiter Self-Throttling** | `server.js:111` | Spurious 429s + 10 s backoff stalls | 0 ms | A flat `20 req / 10 s` bucket guards file listing, thumbnails (up to 48), git sub-calls (6+), paste preflights, and per-file uploads. |
| 8 | **Serial Search & Uploads** | `lib/server/files.js:327–381, 1401–1518`, `public/js/transfers.js:252–334` | Seconds to 15 s timeout | 5–50 ms | Content search opens every file twice, runs serially, and **does not exclude `node_modules`/`.git`** (`SEARCH_IGNORE_DIRS` omitted in `walkContentSearch`); uploads send 1 file per serial XHR despite a 100-file multer endpoint. |
| 9 | **Synchronous `execFileSync` tmux / OS Storm** | `lib/server/terminal.js:207, 248, 255, 498, 576, 891–940` | +80–350 ms per new/reattached terminal + cross-tab input freezes | 5–20 ms (0 ms event-loop block) | **19 synchronous `execFileSync` calls** (`tmux has-session` ×3–6 + `set-option` ×3 per connect; `ps`/`lsof`/`list-sessions`/`display-message` on polls) freeze the Node event loop for ALL live terminal WebSockets. |
| 10 | **Command-Enter Double HTTP + Brotli-11 + Sync Disk Flush** | `public/js/terminal.js:215`, `public/js/misc.js:885–915`, `server.js:762–823` | +100–400 ms background CPU/network storm on every `Enter` | < 1 ms | `addToCmdHist()` runs **before** `sendTerminalInput()`, fires `POST /api/history` (returning the entire 5,000-item array compressed at Brotli-11) AND a redundant `GET /api/history`, then `saveCmdHistory()` runs `fs.writeFileSync`/`chmodSync`/`renameSync` on the main thread. |
| 11 | **Terminal Output Parsing & Zero-Copy/Flow-Control Gaps** | `lib/server/terminal.js:846–856, 973–981`, `public/js/terminal.js:335–457`, `public/js/preview.js:352` | Sluggish colored builds, GC spikes, 1–5 s `Ctrl+C` lag under flood | 60–120 fps, < 10 ms `Ctrl+C` | Server allocates 3 Buffers/chunk with no burst coalescing; client does `buf.slice(1)` copy, char-by-char `out +=` on every ANSI color code (`\x1b[...`), per-frame closures, unthrottled regex (`scanPreviewHint`) + DOM (`notifyTabOutput`), and has no xterm flow-control ACK. |
| 12 | **tmux 500 ms `escape-time` & Artificial Startup Sleeps** | `lib/server/terminal.js:913–940`, `public/js/tabs.js:1054`, `public/js/core.js:757`, `lib/pty-fallback.js:26` | **+500 ms** on every `Esc` in Vim/TUIs; **+150–500 ms** on new/restored tabs | **10 ms** `Esc`; < 30 ms tab connect | tmux defaults to `escape-time 500` (never tuned); `newTab` sleeps 50 ms; tab restore sleeps 100 ms/tab; `redrawInitialPrompt` waits 100 ms; `pty-fallback.js` runs `execSync('which python3')` on every spawn; `pty-bridge.py` reads 4 KB chunks with 50 ms `waitpid` polling. |

> **Key insight:** You do **not** have to rewrite WebTun in Rust to capture **80–90% of RustyFiles's perceived and real speed** — and you can make WebTun's terminal feel indistinguishable from a native GPU terminal over localhost (and dramatically snappier over Cloudflare Tunnels) with pure Node.js/JS changes first. An optional Rust N-API sidecar (`napi-rs`) can then be added later as Tier 3 (mirroring WebTun's `node-pty` optional native pattern) for massive 100k-file trees and giant monorepo Git indexing.

---

## 2. How RustyFiles Achieves Millisecond Speed vs. WebTun's Current Architecture

RustyFiles (`gelenmedya/rustyfiles`) is built around one core rule: **the UI never waits on the disk**.

| Capability | RustyFiles (`gelenmedya/rustyfiles`) | WebTun (Current v2.4.4) | Gap & Applicability to WebTun |
|---|---|---|---|
| **UI & Rendering** | Native GPU UI (GPUI on Windows / Swift on macOS), decoupled from disk threads. | Vanilla HTML/CSS/JS SPA (zero bundler) + Electron shell; DOM virtualization (`≥200` items). | Keep zero-bundler SPA, but add **optimistic UI**, **DOM node pooling** in virtualizer, **client-side sort/select**, and **delta SSE patches**. |
| **Copy / Move Engine** | Custom Rust engine with Rayon multi-core work-stealing, async job queue, zero UI blocking. | Client preflight `stat`+`dirSize`, then 1 serial HTTP POST per file → `fsPromises.cp` / `copyFile` (no reflink). | Move to **single batched API**, **worker-thread parallel copy pipeline**, **`COPYFILE_FICLONE` CoW**, **same-mount atomic merge backup**, and **SSE progress streaming**. |
| **Directory Listing** | Off-thread parallel enumeration + metadata streaming + instant cached Back/Forward. | Fresh `readdir` + sequential batches of 32 `stat()` + ICU `localeCompare` on server + re-sort on client every time. | Add **sliding-window `lstat`**, **LRU directory cache with `mtimeMs` + watcher invalidation**, **`ETag`/`304`**, and **remove duplicate sort**. |
| **Search & Indexing** | In-memory filename index updated incrementally by OS watcher → instant results. | Cold recursive `asyncSafeWalk` (sequential dir descent + `realpath` + `lstat` per entry). Content search walks `node_modules`/`.git` serially. | Add **bounded parallel walk**, **optional in-memory workspace index**, **`rg` / `git grep` fast path** for content search, and **apply `SEARCH_IGNORE_DIRS`**. |
| **Git Status** | Background non-blocking Git status integration without spawning CLI cascades. | 6 HTTP calls → 11–13 `git` CLI spawns per refresh; 5–7 strictly sequential spawns inside `GET /api/git/status`. | Replace metadata spawns with **direct `.git/*` file reads** (< 0.5 ms), collapse to **1 `git status --porcelain=v2 --no-optional-locks`**, **mtime fingerprinting (`ETag`)**, **single `/api/git/summary` endpoint**, and optional **Rust `gix` N-API addon**. |
| **Live Updates** | Native FS watcher pushes granular change events directly to UI model. | `fs.watch` SSE (`lib/server/file-watcher.js`) emits coarse `dir-changed` (currently broken by `dir` vs `path` bug) → triggers full directory reload. | Fix payload key bug, push **incremental entry diffs (`upsert`/`delete`)**, cut double debounce (200 ms + 250 ms → 50 ms). |
| **Archive Engine** | Multi-threaded native `rarchive` engine. | `dirSize()` + `collectZipEntries()` double tree walk; sync `lstatSync`/`openSync`; pure-JS CRC32; serial `extractZip`. | Single-pass collection, async fd open, **native `zlib.crc32()`**, bounded parallel extraction, server-side auto-numbering on 409. |

---

## 3. Deep-Dive Analysis: File Operations

### 3.1 Copy / Move / Paste Pipeline (`public/js/files.js`, `lib/server/files.js`, `lib/server/file-operations.js`)

#### A. Blocking Preflight `stat` + Recursive `dirSize` (`public/js/files.js:1553–1566`)
Before pasting, `pasteFile()` executes:
```js
for (const f of allFiles) {
  const st = await api(`/api/files/stat?path=${encodeURIComponent(f.path)}&follow=1`);
  if (st.isDirectory) {
    const z = await api(`/api/files/size?path=${encodeURIComponent(f.path)}`);
  }
}
```
- **Why this hurts badly:**
  1. For a **same-filesystem Move (cut → paste)** of a directory with 10,000 files, the actual OS operation is a single atomic `rename(2)` (**0.1–0.5 ms**). Yet WebTun first walks all 10,000 files in `dirSize()` (`lib/server/files.js:56–119`), calling `realpath()` per directory and `lstat()` per file — taking **200–3,000 ms** just to show a progress bar total for an instantaneous operation.
  2. For multi-file copies (e.g., 25 files), it fires **25–50 sequential HTTP requests** before byte #1 is copied.
  3. `/api/files/stat` (`lib/server/files.js:1163–1225`) resolves `owner`/`group` (spawning `id` / `getent` / `dscl` on cache miss) and calls synchronous `realPath()` twice (`realPath(req.query.path)` + `realPath(path.dirname(p))`).
  4. Every preflight call burns the `20 req / 10 s` global rate limiter (`server.js:111`).

#### B. N Serial HTTP Requests Instead of Batched Execution (`public/js/files.js:1571–1620`)
- Despite `POST /api/files/batch-copy` (`lib/server/files.js:1313`), `POST /api/files/batch-move` (`1314`), and `POST /api/clipboard/paste` (`1688`) existing on the server, `pasteFile()` loops one file at a time calling `POST /api/files/copy` or `/api/files/move`.
- Over a remote tunnel (e.g. 60 ms RTT), pasting 30 files = 30 serial `stat`s + 30 serial `copy`s = **3.6 seconds of pure network idle time** even for 1-byte files.
- Meanwhile, on the server, `handleBatchCopyMove` (`lib/server/files.js:1279–1311`), `POST /api/clipboard/paste` (`1688–1723`), and `POST /api/files/batch-delete` (`1253–1276`) also use sequential `for ... await` loops instead of bounded concurrency.

#### C. Missing Copy-on-Write (`COPYFILE_FICLONE`) & Single-Threaded `fsPromises.cp` (`lib/server/files.js:48, 575–578`)
- `await fsPromises.copyFile(src, dst)` (`files.js:578`) omits `fs.constants.COPYFILE_FICLONE`.
  - Passing `fs.constants.COPYFILE_FICLONE` tells `libuv` to attempt an instant kernel reflink (`ioctl(FICLONE)` on Linux Btrfs/XFS/ZFS, `clonefile(2)` on macOS APFS) and **automatically fall back** to kernel `copy_file_range` / standard copy if unsupported — zero error-handling complexity, **O(1) (< 1 ms)** for multi-GB files on CoW filesystems!
- `await fsPromises.cp(src, dst, { recursive: true, force: true })` (`files.js:48, 575`) runs Node's JS-level recursive walker sequentially (no `COPYFILE_FICLONE`, no parallel file-copy fan-out, no progress hooks, no cancellation token).
- Replacing `fsPromises.cp` with a custom bounded-concurrency tree copier (e.g., concurrency 16–32 across an expanded `UV_THREADPOOL_SIZE`, using `fsPromises.copyFile(s, d, fs.constants.COPYFILE_FICLONE)` and pre-creating directories in batches) gives **3–10× speedup** on non-CoW SSDs and **100–1,000× speedup** on APFS/Btrfs/XFS/ZFS.

#### D. `mergeDirs` 3× I/O Amplification & Cross-Mount Copies (`lib/server/file-operations.js:9–50`)
```js
if (before.has(entry)) {
  if (!backupDir) backupDir = await io.mkdtemp(path.join(os.tmpdir(), 'webtun-merge-'));
  await io.cp(target, backup, { recursive: true, force: true, verbatimSymlinks: true });
}
await io.cp(path.join(src, entry), target, { recursive: true, force: true });
```
- Putting `backupDir` in `os.tmpdir()` often crosses filesystem boundaries (e.g., `/tmp` is `tmpfs` or a separate partition from `/home`), forcing a full byte-for-byte copy of every overwritten file/subtree before copying the source, and then recursively deleting the backup.
- Creating the temporary staging backup as a hidden sibling directory **inside `path.dirname(dst)`** (same mount) allows moving colliding entries into the backup via **O(1) `fsPromises.rename()` (< 0.5 ms)** and rolling back via `rename()` on error (falling back to `os.tmpdir()` only on permission/EXDEV errors).
- Also: `mergeDirs` processes top-level entries **serially** (`for (const entry of ...)`).

#### E. Synchronous `fs.realpathSync` Overhead & Duplicate Validation (`lib/server/paths.js:24–48`, `lib/server/files.js:498–500, 591–600`)
- `realPath()` calls synchronous `fs.realpathSync()` on the main event loop, stalling WebSocket terminal frames and concurrent API calls during slow disk/NFS/SMB lookups.
- In `handleCopyMove()` → `resolveCopyMove()`:
  - `realPath(req.body.source)` runs at `files.js:591`, then `resolveCopyMove` calls `realPath(src)` **again** at `498`, plus `realPath(dst)` at `499`, plus `fs.realpathSync(dst)` at `598`!
  - `stat(dst)` (`510`) and `stat(src)` (`553`) run sequentially instead of in parallel.
- Solution: add an async `realPathAsync()` helper with a short-lived parent-directory realpath cache (invalidated on symlink/rename/rm) and eliminate double resolution between route handlers and `resolveCopyMove`.

#### F. Post-Operation Full Refresh Cascade & No Optimistic UI (`public/js/files.js:1634, 1950, 1960, 2279, 2340, 2362`)
- Every file mutation (`paste`, `rename`, `delete`, `mkdir`, `touch`, `zip`, `unzip`) calls `refreshFiles()` → `loadFiles(currentPath)` → **full server `GET /api/files`** + **full `refreshGitPanel(currentPath)` (6 HTTP requests, 11–13 `git` spawns!)**.
- Returning the created/updated `FileEntry` metadata directly in the mutation response (`POST /api/files/mkdir`, `touch`, `rename`, `copy`, `move`, `batch-*`) allows the frontend to **patch the in-memory file array and DOM in < 1 ms** without waiting for a follow-up `GET /api/files` round-trip.

---

### 3.2 Directory Listing, Navigation & Rendering (`lib/server/files.js:383–467`, `public/js/files.js:44–473`)

1. **Sequential 32-Item Stat Barriers & `stat` vs `lstat` (`lib/server/files.js:427–455`):**
   - Uses fixed `for (i += 32) await Promise.all(chunk)` micro-barriers: one slow stat in a chunk stalls the next 32 entries. A sliding concurrency pool (e.g. concurrency 32–64 with higher `UV_THREADPOOL_SIZE`) eliminates tail-latency bubbles.
   - Uses `fsPromises.stat(full)` even when `!isSymlink`. For non-symlink regular files, `fsPromises.lstat(full)` avoids symlink resolution overhead in the kernel VFS.
   - On Windows drive-root listing (`files.js:405–413`), entries are stat'ed **1-by-1 sequentially** (`for (const e of entries) await safeStat(full)`).

2. **Duplicate Sorting + Slow Server ICU `localeCompare` (`lib/server/files.js:456–459` vs `public/js/files.js:209, 451–464`):**
   - Server runs `a.name.localeCompare(b.name)` (expensive Unicode collation per comparison, ~15–60 ms on 10k entries).
   - Client immediately discards that order and re-sorts with `sortFiles(data.files)`.
   - **Fix:** Skip `localeCompare` on the server (or use `Intl.Collator` only when requested) and let the client own display sorting.

3. **Zero Directory Cache / No `ETag` or `304 Not Modified`:**
   - Navigating Back/Forward (`navigateBack`/`navigateForward`) or revisiting a recently viewed directory always re-reads disk, re-stats all files, re-serializes JSON, and compresses with Brotli-11.
   - **Fix:** Maintain a small server-side LRU cache (`dirPath → { mtimeMs, etag, files }`, e.g., 64 entries) validated by a single `fsPromises.stat(dir).mtimeMs` (~0.05 ms) and invalidated by `fileWatcher` and write routes, plus HTTP `ETag` / `If-None-Match` → `304` and a client-side SWR (stale-while-revalidate) cache for **0 ms instant Back/Forward**!

4. **Wasteful Network Refetches for Pure UI Actions (`public/js/files.js:194, 471, 2181`):**
   - `cycleFileSort()` (`files.js:471`) and sort-reverse contextmenu (`files.js:194`) call `loadFiles(currentPath)` — re-fetching the entire directory AND running 11+ Git processes just to sort an array the browser already holds!
   - `toggleSelectMode()` (`files.js:2181`) calls `refreshFiles()` just to reveal checkboxes!
   - **Fix:** Keep `_currentDirData` in memory; sort and select-mode toggle re-render locally in **< 2 ms with 0 network requests**.

5. **Double Round-Trip When Opening Any File in Editor (`public/js/editor-panel.js:200–214`):**
   - `readTextForEditor()` first calls `GET /api/files/stat?path=...&follow=1` (spawning `id`/`getent` on cold cache!) and then sequentially calls `GET /api/files/read?path=...` (which ALREADY calls `stat()`, ALREADY enforces `10 MB`, and ALREADY returns `{ content, length, mtime }`).
   - **Fix:** Remove the pre-`stat` call; let `/api/files/read` return `{ error, tooLarge: true, size }` on 413 so normal file opens save 1 full RTT + 1 server stat.

6. **Virtualizer DOM Churn & O(N) Selection Check (`public/js/files.js:378, 385–406`):**
   - `_renderVflSlice()` calls `makeFileItem()` (`div.innerHTML = ...` + 6 `querySelector` calls) for every visible row on every scroll change and replaces all children (`list.replaceChildren(frag)`), causing GC churn and layout spikes during fast scrolling.
   - `selectedFiles.includes(f.path)` (`files.js:378`) is O(N) per row; switching `selectedFiles` to a `Set` makes membership O(1).
   - **Fix:** Pool & recycle the fixed ~25–40 DOM row nodes via `div._refs` updates and `transform: translateY(...)` positioning (same technique as GPU/virtualized lists).

---

### 3.3 Live File Watcher Bug & Granular Delta Push (`lib/server/file-watcher.js`, `public/js/editor-panel.js`)

- **Critical Bug Discovered:**
  - `lib/server/file-watcher.js:55` emits:
    ```js
    emitToClient(clientId, 'dir-changed', { dir: dirPath, filename: base || null, at: Date.now() });
    ```
  - `public/js/editor-panel.js:776` listens for:
    ```js
    if (!data.path || data.path !== currentPath) return;
    ```
  - Because the payload uses `dir`, `data.path` is always `undefined`. Every live directory event is dropped on the floor, while `window._liveFilePushHealthy = true` suppresses the 10 s polling fallback!
- **Performance Opportunity Beyond Fixing the Bug:**
  - Currently, even once fixed, a single file touch incurs `200 ms` server debounce (`file-watcher.js:8`) + `250 ms` client debounce (`editor-panel.js:781`) = **450 ms** before issuing a full `GET /api/files` reload.
  - **RustyFiles-style upgrade:** Reduce debounce to **40–60 ms** (coalescing bursts per directory), stat only the changed `filename`(s) on the server when `batch.size <= 16`, and push an **incremental delta** (`{ dir, upsert: [entry...], remove: [name...] }`) over SSE so the UI updates a single row in **< 25 ms** with zero full-directory refetch!

---

### 3.4 Search, Uploads & Archives

1. **Filename Search (`GET /api/search`, `lib/server/files.js:327–381`):**
   - `asyncSafeWalk` descends subdirectories **strictly sequentially** (`for (const e of chunk) await asyncSafeWalk(...)`), calls `fsPromises.realpath(currentDir)` on every directory, and calls `fsPromises.lstat(full)` on every match and every child directory even though `readdir({ withFileTypes: true })` already reported `isDirectory()` / `isSymbolicLink()`.
   - **Fix:** Remove redundant `lstat` for non-symlink `dirent` entries, parallelize directory traversal with a global concurrency budget of 16, and optionally maintain a lazy in-memory workspace path index updated by `fs.watch` (for **< 5 ms** instant fuzzy search like RustyFiles).

2. **Content Search (`POST /api/files/search-content`, `lib/server/files.js:1352–1518`):**
   - **`SEARCH_IGNORE_DIRS` bug:** `walkContentSearch()` (`files.js:1401–1510`) does **not** filter out `SEARCH_IGNORE_DIRS` (`node_modules`, `.git`, `dist`, `build`, etc.) — unlike `asyncSafeWalk` (`files.js:367`)! Searching any JS project wastes seconds crawling `node_modules`.
   - **Opens every file twice:** `fsPromises.open` + 4 KB read + `close` for NUL check (`1432–1437`), then `fs.createReadStream` (`1474`) for the actual scan — 2× open/close syscalls per file! Checking the first chunk of the single read stream cuts syscalls in half.
   - **Strictly serial file scanning:** One file at a time (`for (const e of entries) ... for await (const chunk of stream)`). Parallelizing file reads (concurrency 8–16) cuts scan time 4–8×.
   - **External fast path (`rg` / `git grep`):** When `rg` (ripgrep) is installed on the host (or inside a Git repo via `git grep`), spawning `rg --json --max-count ...` searches 10,000 files in **10–40 ms** vs **3,000–15,000 ms** in pure JS!

3. **Multi-File Uploads (`public/js/transfers.js:231–356`, `lib/server/files.js:1071–1147`):**
   - Backend `multer` already supports up to **100 files per request** (`files: 100`), yet `uploadFileList()` loops sequentially uploading **1 file per XHR** (`transfers.js:252`), hitting the `20 req / 10 s` rate limit and stalling 10 s per 20 files!
   - Backend `multer.diskStorage` calls synchronous `fs.mkdirSync`, `fs.realpathSync`, and `fs.accessSync` per file (`files.js:1083–1115`).
   - **Fix:** Pack small files (e.g., `< 2 MB`, up to 25–50 files or 16 MB per batch) into multi-file `FormData` batches and upload with 3–4 concurrent XHRs; convert `diskStorage` callbacks to async `fsPromises` with a per-request created-dir `Set`.

4. **Archives (`lib/zip-store.js`, `lib/server/files.js:129–305, 729–847, 985–996`):**
   - `POST /api/files/zip` (`files.js:739` + `769`) and directory `GET /api/files/download` (`988` + `994`) walk the entire tree **twice** (`dirSize()` then `collectZipEntries()`). `collectZipEntries()` already enforces the 1 GB / 50,000 entry cap — delete the redundant `dirSize()` call!
   - `ZipStoreWriter.addFile` (`lib/zip-store.js:181–187`) calls sync `fs.lstatSync`/`openSync`/`fstatSync` and pure-JS byte-by-byte `crc32Update` (`lib/zip-store.js:43–47`). On Node ≥ 20.15 / ≥ 22.2, **`zlib.crc32(buf, crc)`** is native C++ SIMD (20–50× faster, zero deps, with automatic fallback to JS table).
   - `extractZip` (`files.js:254–303`) uses sync `fs.mkdirSync` per entry and extracts entries serially instead of bounded parallel extraction (e.g., concurrency 8–16 with a created-dirs `Set`).
   - `extractZip` client 409 retry (`public/js/files.js:1722–1733`) makes up to 100 sequential HTTP calls trying `(1)`, `(2)`, … instead of letting the server pick the first free numbered directory in 1 request.

---

## 4. Deep-Dive Analysis: Git Operations

### 4.1 Anatomy of a Single `GET /api/git/status` Call (`lib/server/git.js:146–204`)

Today, a **single** call to `GET /api/git/status` executes up to **8 OS process spawns**, **5–6 of them strictly sequential**:

```text
GET /api/git/status?path=/repo/src
  ├── [1] git rev-parse --show-toplevel            (if >5s cache miss or new subdir)  ~10–60 ms
  ├── [2] git status --porcelain=v1 -b -z          (SEQUENTIAL — blocks all below)    ~15–150 ms
  ├── [3] git diff --numstat -z                    (runs EVEN IF 0 unstaged files!)   ~10–80 ms  ─┐ parallel
  ├── [4] git diff --cached --numstat -z           (runs EVEN IF 0 staged files!)     ~10–80 ms  ─┘
  ├──     countUntrackedLines()                    (reads up to 100 untracked files)  ~2–50 ms
  ├── [5] git rev-parse --short HEAD               (SEQUENTIAL, if detached)          ~10–60 ms
  ├── [6] git stash list --format=%gd              (SEQUENTIAL — even if no stashes!) ~10–60 ms
  ├── [7] git rev-parse --abbrev-ref @{u}          (SEQUENTIAL — ALREADY in [2]!)     ~10–60 ms
  └── [8] git rev-parse --absolute-git-dir         (SEQUENTIAL — just to find .git!)  ~10–60 ms
```

And then look at what `public/js/git.js:48–110` (`_refreshGitPanelInner`) does **immediately afterward**:

```text
loadFiles(dir)  ──►  refreshGitPanel(dir)
  ├── Step 1 (awaited): GET /api/git/status        ──► 6–8 git spawns
  ├── Step 2 (awaited): GET /api/git/branches      ──► 1 git spawn (waits for Step 1!)
  └── Step 3 (parallel, waits for Step 2!):
        ├── GET /api/git/stash                     ──► 1 git spawn (DUPLICATES stash list from Step 1!)
        ├── GET /api/git/log                       ──► 1 git spawn
        ├── GET /api/git/identity                  ──► 2 SEQUENTIAL git config spawns!
        └── GET /api/git/tags                      ──► 1 git spawn
```

**Result:** Clicking into a subfolder of the **same repository** (or staging 1 file, or pasting 1 file) fires **6 HTTP requests** and **11–13 `git` OS child processes**!
- On Linux: **~120–350 ms**
- On macOS: **~200–500 ms**
- On Windows (`CreateProcess` + antivirus hook on `git.exe`): **~600–2,000+ ms**!

---

### 4.2 Eliminating 80–95% of Git Latency (Without Changing Any User-Visible Feature)

#### A. Zero-Spawn `.git` Direct-File Fast Path (0.1–1 ms in Pure Node.js `fsPromises`)
Almost all repository metadata in Git lives in tiny plain-text files inside `<gitDir>` (which works for normal repos AND worktrees/submodules via checking if `<root>/.git` is a file containing `gitdir: <path>`):

| Currently Spawned `git` Command | Direct `.git` Filesystem Read | Latency Before → After |
|---|---|---|
| `git rev-parse --show-toplevel` (`gitRootFor`, `git.js:45`) | Walk parent dirs with `fsPromises.stat(path.join(d, '.git'))` (cache directory→root & root→gitDir) | 10–60 ms → **0.05–0.2 ms** |
| `git rev-parse --absolute-git-dir` (`gitOperation`, `git.js:139`) | Cached `gitDir` from `gitRootFor` (handle `.git` file `gitdir: ...` once) | 10–60 ms → **0.01 ms** |
| `git rev-parse --abbrev-ref @{u}` (`git.js:197`) | Already returned by `git status --porcelain=v2 --branch` (`# branch.upstream ...`) — zero extra work! | 10–60 ms → **0 ms** |
| `git rev-parse --short HEAD` (`git.js:191`) | Already returned by `git status --porcelain=v2 --branch` (`# branch.oid ...`) — zero extra work! | 10–60 ms → **0 ms** |
| `git stash list` (`git.js:194, 467`) | Read `<gitDir>/logs/refs/stash` (if ENOENT → 0 stashes instantly!). Each line holds the stash reflog message. | 10–60 ms → **0.05–0.2 ms** |
| `git check-ref-format` (`assertSafeBranch`/`assertSafeTag`, `git.js:365, 673`) | Pure JS validator implementing Git's exact `git-check-ref-format` rules (no `..`, `@{`, control chars, `~^:?*[\\`, trailing `.` / `.lock`, leading/trailing `/`). | 10–60 ms → **0.005 ms** |
| `git config user.name` + `user.email` (`git.js:562–563`) | Single `git config --get-regexp '^user\.(name|email)$'` (or cached per `root` + `~/.gitconfig` mtime). | 20–120 ms (2 sequential) → **0.1 ms (cached) / 10 ms (cold)** |
| `git branch` (`git.js:376`) | Walk `<gitDir>/refs/heads/**` + `<gitDir>/packed-refs` + `<gitDir>/HEAD` + `<gitDir>/config` (or single `for-each-ref` only when `.git/refs` mtime changed). | 15–60 ms → **0.3–1 ms** |
| `git tag --list` (`git.js:684`) | Check `<gitDir>/refs/tags` + `<gitDir>/packed-refs` first; if empty → `[]` in **0.1 ms**! | 15–60 ms → **0.1 ms (no tags) / cached by mtime** |

#### B. Optimize Remaining `git` Spawns (`status`, `diff`, `unstage`, `commit`, `blame`, `hunks`)
1. **Use `--no-optional-locks` on ALL read-only `git` commands** (`status`, `diff`, `log`, `branch`, `tag`, `show`, `blame`):
   - Prevents `git status` and `git diff` from taking `.git/index.lock` and serializing against each other or against user terminal `git` commands.
2. **Use `git status --porcelain=v2 --branch -z --no-optional-locks`:**
   - Returns `# branch.oid`, `# branch.head`, `# branch.upstream`, and `# branch.ab +N -M` in **one single invocation** (eliminating separate `HEAD` and `@{u}` spawns).
3. **Skip `git diff --numstat` when `unstaged.length === 0` / `staged.length === 0`:**
   - Currently `lib/server/git.js:160–163` spawns **both** `git diff --numstat` and `git diff --cached --numstat` unconditionally — even on a 100% clean repo! Guarding them eliminates 2 spawns on clean repos and 1 spawn when only staged or only unstaged has changes.
4. **Add Repo Fingerprint (`ETag` / Short-Circuit Cache):**
   - Compute a fast fingerprint (~0.2 ms) from `Promise.all` `stat()` on: `<gitDir>/index`, `<gitDir>/HEAD`, `<gitDir>/refs/heads/<branch>` (or `packed-refs`), `<gitDir>/logs/refs/stash`, `<gitDir>/MERGE_HEAD`, `<gitDir>/rebase-merge`.
   - For `branches`, `log`, `tags`, `stashes`, and `identity`: these **only** change when `<gitDir>` refs/config change — they are **100% cacheable** across worktree edits and directory navigations!
   - For `status`: combine `<gitDir>` fingerprint with `ETag` / `If-None-Match` (`304 Not Modified`) and invalidate immediately on any WebTun write (`stage`, `unstage`, `commit`, `discard`, file write/copy/move/delete) or `fs.watch` event.
5. **Single Consolidated Endpoint `GET /api/git/summary`:**
   - Replace the 6-request waterfall (`status` → `branches` → `stash` + `log` + `identity` + `tags`) with **1 HTTP request** that returns `{ status, branches, stashes, log, identity, tags, etags }` (accepting per-section tokens/ETags so unchanged sections return omitted/cached!).
   - Cuts HTTP round-trips on Git refresh from **6 (3 sequential waves)** to **1**.
6. **Smart Frontend Refresh (`public/js/git.js`):**
   - **Same-repo navigation skip:** When `loadFiles(newDir)` stays inside the same `gitRoot`, do **NOT** re-run `refreshGitPanel`! (Checking `newDir.startsWith(gitRoot + '/')` takes 0.001 ms.)
   - **Targeted post-action refresh:**
     - `stage` / `unstage` / `discard` / `stage-hunk` / `unstage-hunk` → **optimistically move the row** in the Git UI immediately, then refresh **only `status`** (never `branches`, `log`, `tags`, `stash`, or `identity`!).
     - `commit` / `amend` → refresh `status` + `log` only (not `branches`/`tags`/`stash`/`identity`).
     - `stash` → refresh `status` + `stash` only.
     - `tag` / `untag` → refresh `tags` only.
     - `switch` / `branch` → refresh `status` + `branches` + `log`.
7. **Fix Individual Slow Write/Read Git Endpoints:**
   - **`POST /api/git/unstage` (`lib/server/git.js:280–298`):** Currently runs a full-repo `git status` + `git rev-parse --verify HEAD` + `git restore --staged` (3 spawns). Instead, pass `originalPath` (if rename) from the client (validated via `gitFileArgs`), check `HEAD` by reading `<gitDir>/HEAD` + ref existence (0.1 ms), and run **1 single `git restore --staged`** (or `git rm --cached`).
   - **`POST /api/git/commit` (`lib/server/git.js:300–319`):** Parse the short commit hash directly from `git commit` stdout (or read `<gitDir>/HEAD` ref) instead of spawning a 3rd `git rev-parse --short HEAD` process.
   - **`GET /api/git/blame` (`lib/server/git.js:443–461`):** Stop reading the entire file into RAM just to count lines; pass `-L start,+count` (supported since Git 2.0, e.g. `-L 1,+200`) directly to `git blame --porcelain` / `--date=short`!
   - **Stage/Unstage Hunk (`lib/server/git.js:830–860`):** Allow optional caching of the last computed hunk diff keyed by `(root, file, mtimeMs, size, indexMtimeMs)` so clicking "Stage hunk" right after expanding "Hunks" avoids re-running `git diff` when nothing changed on disk.
   - **Frontend `openGitReadonly()` (`public/js/git.js:809–818`):** Wrap the up-to-10,000-line `cm.addLineClass()` loop in `cm.operation(() => { ... })` to collapse 10,000 forced CodeMirror reflows into **1 single DOM batch** (~20–50× faster diff opening!).

---

## 5. Deep-Dive Analysis: Terminal Command Execution, Shell Startup & Output Throughput

WebTun's terminal pipeline is:
`Keyboard / CmdLib → xterm.onData → sendInput() → WebSocket (binary 0x00) → server.js / terminal.js → node-pty (or pty-fallback/pty-bridge.py) → tmux → shell → PTY stdout → WebSocket (binary 0x00) → ws.onmessage → processTerminalOutput() → xterm.write() → WebGL/Canvas paint`.

*(Note: `ws` v8 already calls `socket.setNoDelay()` internally at `node_modules/ws/lib/websocket.js:269`, so TCP Nagle is already disabled on WebSocket frames. The real latency and throughput bottlenecks sit directly inside WebTun's application layer on both client and server.)*

---

### 5.1 Interactive Keystroke, Command-Enter & TUI Input Latency

#### A. Command-Enter Hot Path: Pre-Send Overhead, Double HTTP & Sync Disk Flush (`public/js/terminal.js:190–224`, `public/js/misc.js:885–916`, `server.js:762–823`)
Every time the user presses **Enter** to execute a command:
1. **History capture runs *before* the Enter byte leaves the browser (`public/js/terminal.js:215` vs `221`):**
   - `sendInput()` executes up to 8 regex loop iterations (`206–213`) and invokes `addToCmdHist(text)` (`215`) **before** calling `sendTerminalInput(tab, data)` (`221`).
   - **Fix:** Always dispatch `sendTerminalInput(tab, data)` **first** so the `\r` byte hits the WebSocket immediately, then defer history capture/cleanup onto `queueMicrotask()` or `setTimeout(..., 0)`.
2. **Double HTTP round-trip + full history array returned TWICE (`public/js/misc.js:910–911`, `server.js:819`):**
   ```js
   await fetch('/api/history', { method: 'POST', headers: histHeaders(), body: JSON.stringify({ cmd: clean, max: cmdHistMax }) });
   await getCmdHist(); // REDUNDANT second GET /api/history immediately after POST!
   ```
   - `POST /api/history` (`server.js:819`) **already returns the entire `cmdHistory` array** (up to 5,000 items = 200+ KB JSON, compressed with **Brotli quality 11**!) — and the client ignores the response body and immediately issues a second `GET /api/history` that serializes and Brotli-11-compresses the entire array **a second time**!
   - **Fix:** Have `POST /api/history` return only `{ success: true, entry, count }` (50 bytes instead of 200 KB), update `_cmdHistCache` optimistically in memory on the client, and remove the follow-up `await getCmdHist()`.
3. **Synchronous Disk Write on Main Event Loop (`server.js:762–774`):**
   - `saveCmdHistory()` runs `fs.writeFileSync(tmp, ...)` + `fs.chmodSync(tmp, 0o600)` + `fs.renameSync(tmp, HISTORY_FILE)` synchronously on the main Node.js thread 300 ms after every Enter, stalling active PTY WebSocket frames while the command's first output is streaming back!
   - **Fix:** Replace with an async serialized queue using `fsPromises.writeFile` + `chmod` + `rename` (and coalesce writes over 1–2 s instead of 300 ms).

#### B. Default tmux 500 ms `escape-time` Lag (`lib/server/terminal.js:913–940`)
- WebTun never configures tmux's `escape-time` server option. By default, tmux waits **500 ms** after every `ESC` byte (`0x1b`) to disambiguate bare `Esc` from Alt/function-key sequences.
- In `vim`/`neovim`, `less`, `fzf`, `htop`, and `zsh` vi-mode, every single press of `Esc` pays a **500 ms freeze**!
- **Fix:** Set `set-option -sg escape-time 10` (10 ms is safe even on high-jitter connections while eliminating 490 ms of lag; optionally configurable via env/setting, avoiding overwriting if a user already set `< 10`).

#### C. Per-Keystroke Client & Server Micro-Allocations (`public/js/core.js:884`, `public/js/terminal.js:56, 70`, `lib/server/terminal.js:1051–1052`)
- `sendWsInput()` (`public/js/core.js:884`) allocates a **new `new TextEncoder()`** on every single keystroke and copies chunks via `.slice()`. Reuse a module-level `const _wsEncoder = new TextEncoder()` and write directly into a reusable small scratch `Uint8Array` (e.g., 256 B) for normal keystrokes!
- `terminalGeneratedInput(text)` (`public/js/terminal.js:56, 70`) executes regexes on every single keystroke (`onData`). Fast-path single printable ASCII characters (`text.length === 1 && text.charCodeAt(0) >= 0x20 && text.charCodeAt(0) < 0x7f`) in 1 comparison — skipping all regexes on 95% of typing.
- Server input handler (`lib/server/terminal.js:1051–1052`): `const payload = buf.slice(1, end); proc.write(payload.toString('utf8'));` allocates a sliced Buffer wrapper on every keystroke. `buf.toString('utf8', 1, end)` decodes straight from offset 1 with zero extra Buffer allocation.

---

### 5.2 High-Throughput Command Output & Flood Responsiveness

When running noisy commands (`npm install`, `cargo build`, `pytest`, `git log`, `cat big.log`, `find /`), throughput and UI responsiveness collapse for five compounding reasons:

#### A. Server-Side 3-Buffer Allocation & Uncoalesced Frame Storm (`lib/server/terminal.js:846–856, 973–981`)
```js
// Current (lib/server/terminal.js:848-855) — 3 Buffer allocations per PTY chunk!
buf = Buffer.from([type]);
if (payload) buf = Buffer.concat([buf, Buffer.from(payload, 'utf8')]);
ws.send(buf);
```
- Every single `proc.onData(data)` fires immediately with **3 Buffer allocations + 1 WebSocket frame header + 1 syscall**, even when `node-pty` emits hundreds of 64–512 B chunks within a single millisecond!
- **Fix (Adaptive Frame Coalescing + Single Allocation):**
  1. Allocate **1 buffer** directly: `const byteLen = Buffer.byteLength(payload, 'utf8'); const buf = Buffer.allocUnsafe(1 + byteLen); buf[0] = type; buf.write(payload, 1, byteLen, 'utf8');` (or use `node-pty` binary/Buffer mode where available to avoid UTF-8 encode→decode round-trips).
  2. **Adaptive micro-batching (zero interactive latency penalty!):**
     - When the socket has been quiet (interactive keystroke echo): flush **immediately** (`0 ms` delay!).
     - When a second `onData` chunk arrives within the same tick / within `2–4 ms` of the previous flush (burst mode — builds, `cat`, `ls -laR`), coalesce chunks into one `<= 32–64 KB` binary WS frame and flush on a `2–4 ms` timer (or immediately once buffered bytes hit `32 KB`).
     - This preserves **sub-millisecond keystroke echo** while slashing WebSocket frames, JS GC, and browser `onmessage` dispatches by **10–50×** during high-speed command output!

#### B. Client-Side `ws.onmessage` Copy + Promise Overhead (`public/js/terminal.js:440–457`)
- `ws.onmessage = async e => { ... }` creates a Promise + microtask on **every single frame**, even though `ws.binaryType = 'arraybuffer'` means 99.99% of frames are synchronous `ArrayBuffer`s.
- Line 452: `const payload = buf.slice(1);` **copies the entire frame into a brand-new `Uint8Array`** on every frame instead of zero-copy **`buf.subarray(1)`**!
- **Fix:** Make `ws.onmessage` a synchronous function (branching to an async helper only for the rare `Blob` fallback) and replace `buf.slice(1)` with `buf.subarray(1)`.

#### C. `processTerminalOutput()` Character-by-Character Concatenation on ANSI Colors (`public/js/terminal.js:335–435`)
- Look at `public/js/terminal.js:343–428`:
  - The fast path only triggers when `!str.includes('\x1b')` (`343`). Almost **all** modern CLI tools (`ls --color`, `git`, `vitest`, `cargo`, `webpack`, `vite`, progress bars, prompts) emit `\x1b[...m` CSI color codes on every line!
  - Whenever `\x1b` is present, the `while` loop checks `startsWith('\x1bPtmux;')` twice and `str[i+1] === ']'`, fails on every `\x1b[` CSI code, and falls through to `out += str[i]; i++;` (`425–426`) — slicing and concatenating strings **twice per ANSI code** (thousands of string allocations per 32 KB build chunk!).
  - Furthermore, **xterm.js natively accepts `Uint8Array`** in `tab.term.write(uint8Array)` (avoiding `TextDecoder` UTF-8 decoding in JS only for xterm to parse UTF-16 code units!).
- **Fix (Zero-Copy Fast Path):**
  1. When `oscBuf === ''`, scan the raw `Uint8Array` for only two byte sequences: `0x1b 0x5d` (`ESC ]`, OSC) or `0x1b 0x50` (`ESC P`, DCS/tmux), plus a trailing bare `0x1b` at the very last byte.
  2. If none appear (true for **>99% of colored build/test/TUI frames**), pass `payload` (`Uint8Array`) **directly** into `tab.term.write(payload)` — **zero `TextDecoder`, zero string slicing, zero regexes!**
  3. Even on the slow path (when an OSC/DCS *is* present), search specifically for the next `\x1b]` or `\x1bPtmux;` instead of stopping at every `\x1b[` color code.

#### D. Per-Frame Callbacks, Regexes & Background DOM Churn (`public/js/terminal.js:431–433`, `public/js/preview.js:352`, `public/js/tabs.js:183`)
- **Line 431:** `tab.term.write(out, () => redrawInitialPrompt(tab, ws));` allocates a new closure and registers an xterm write-completion callback on **every single frame forever**, even though `tab._initialPromptPending` becomes `false` after the very first prompt! Guard it: `if (tab._initialPromptPending) tab.term.write(out, () => redrawInitialPrompt(tab, ws)); else tab.term.write(out);`.
- **Line 432 (`scanPreviewHint`):** Runs **two regexes** (including backtracking `(?:\D{0,20}:(\d{4,5}))`) and `out.slice(-2000)` synchronously on every frame! Throttle to at most once every **250–500 ms** (keeping only the latest 2 KB tail ring) AND quick-reject chunks without `:` (`!tail.includes(':')`).
- **Line 433 (`notifyTabOutput`):** Fires on every frame for background tabs and calls `refreshTileHeader(tab)` (DOM reads/writes) thousands of times per second during a background build! Set a boolean `tab._hasActivity = true` and early-return immediately if already set (1 DOM update per burst instead of 10,000).

#### E. Client-Side xterm Flow Control for Instant `Ctrl+C` Under Output Floods (`lib/server/terminal.js:957–981`)
- Current backpressure only monitors server-side `ws.bufferedAmount > 4 MB`. Over localhost or fast LAN, Node flushes 50 MB/s straight into Chromium's WebSocket receive queue faster than xterm.js can parse/render it, causing the browser tab to freeze for seconds and making **`Ctrl+C` feel unresponsive**.
- **Fix (xterm Official Watermark ACK Protocol):**
  - Track `unackedBytes` on the server (pause PTY at e.g. `256 KB–512 KB` unacked, resume below `64 KB`).
  - On the client, attach a lightweight `tab.term.write(chunk, ackCb)` only once per `64 KB` of written data to send a tiny 5-byte binary credit message (`0x04` + uint32 byte count) back to the server.
  - Result: **zero browser OOM/freeze** during `cat huge.log` / `yes`, and **`Ctrl+C` interrupts in < 15 ms**!

---

### 5.3 Terminal Spawn, Reconnect, tmux & Fallback PTY Startup Latency

#### A. 19 Synchronous `execFileSync` Calls Blocking the Node Event Loop (`lib/server/terminal.js`)
A `grep` of `lib/server/terminal.js` reveals **19 `execFileSync` calls** on the main server thread:
- **Every WS connect / reconnect with tmux (`891–940`):**
  - Lines `893`, `894`, `897`, `901`: calls `tmuxSessionExists()` (`execFileSync(TMUX, ['has-session', '-t', name])`) **3 to 6 times synchronously** just to check whether `sessionId`, `tmuxOwnName`, or legacy candidates exist!
  - Lines `913`, `917`, `920` (reattach): runs **3 more sequential `execFileSync` calls** (`set-option window-size`, `set-option mouse`, `set-environment DISABLE_SCREEN`) before `pty.spawn(TMUX, ['attach-session', ...])`.
  - Lines `931`, `935`, `939` (new session): runs **3 sequential `execFileSync` calls** (`history-limit`, `window-size`, `mouse`) right after spawning!
  - **Fix:**
    1. Replace all 3–6 `has-session` calls with **1 async `execFile(TMUX, ['list-sessions', '-F', '#{session_name}'])`** (or a short 2 s cached session Set updated on spawn/kill) — cutting 6 sync forks to **0–1 async fork**!
    2. **Chain tmux commands into ONE single invocation** using tmux's native `;` command separator:
       - Reattach: `execFile(TMUX, ['set-option', '-t', name, 'window-size', 'latest', ';', 'set-option', '-t', name, 'mouse', 'on', ';', 'set-environment', '-t', name, 'DISABLE_SCREEN', '1'])` (1 async call instead of 3 sync calls — or fire concurrently with attach / via `attach-session`!).
       - New session: pass options inline or run **1 single async chained command** (and set `-sg escape-time 10` once per server boot).
- **Cross-Tab Jitter from Background Polls (`207, 255, 350, 498, 509, 576, 579`):**
  - `GET /api/sessions` (`255` + `207`: `tmux list-sessions` + `ps`), `GET /api/sessions/:id/cwd` (`498, 509, 576, 579`: `tmux display-message` ×2 + `lsof` + `ps`), and `DELETE /api/sessions/:id` (`350`) ALL use **synchronous `execFileSync`**!
  - Every time the Sessions modal refreshes or a CWD lookup runs, `lsof`/`ps`/`tmux` freezes the entire Node process for **20–150 ms**, introducing visible typing stutter in every other open terminal tab!
  - **Fix:** Convert all 19 calls (except final `dispose()` on shutdown) to async `execFile` (promisified) + use `/proc/<pid>/cwd` (`fsPromises.readlink`) on Linux instead of spawning `lsof`/`ps`!

#### B. Hardcoded Artificial Client Delays (`public/js/tabs.js:1054`, `public/js/core.js:757`, `public/js/terminal.js:77–104`)
Before a new or restored terminal even speaks to the server, the client currently sleeps:
1. **`public/js/tabs.js:1054` (`newTab`):** `setTimeout(() => { initTerminal(tab); if (tilesMode) layoutTiles(); }, 50);` — unconditional **+50 ms** wait on every single new tab! Replace with `requestAnimationFrame` (~0–16 ms, or synchronous DOM open + `rAF` fit).
2. **`public/js/core.js:757` (tab restore):** `await new Promise(resolve => setTimeout(resolve, 100));` **per restored tab**! Restoring 5 tabs wastes **500 ms** in sequential sleeps before activating the user's active tab! Restore the active tab **immediately** first, then lazily connect background tabs in parallel (or on first activation).
3. **`public/js/terminal.js:77–104` (`redrawInitialPrompt`):** Waits **100 ms** and sends `\x0c` (Ctrl+L) on fresh tabs if rows appear blank, causing an extra round-trip + shell redraw. Fixing initial cols/rows measurement before WS open eliminates most blank-gap cases so the fallback only triggers if genuinely needed.

#### C. Login Shell (`-l`) Startup Cost & Optional Pre-Warmed Shell Pool (`lib/server/terminal.js:884, 942`)
- Non-tmux spawns pass `['-l']` (login shell), which sources `/etc/profile`, `~/.zprofile`, `~/.bash_profile`, nvm/conda/pyenv/brew hooks — commonly adding **200–1,000 ms** before the first prompt appears.
- **Opportunities:**
  1. Offer a setting (`WEBTUN_FAST_SHELL` / interactive non-login shell option) for users whose `~/.bashrc`/`~/.zshrc` already sets `PATH`.
  2. **Pre-warmed PTY pool (size 1, opt-in):** When idle (no active spawn), keep 1 spare shell/tmux session warm at `WORKSPACE_ROOT`; clicking `+ New Tab` binds the WebSocket to the already-booted shell in **< 5 ms** (doing a quick `cd` if `dir !== WORKSPACE_ROOT`) and replenishes the spare asynchronously in the background!

#### D. Fallback PTY & Python Bridge Bottlenecks (`lib/pty-fallback.js`, `lib/pty-bridge.py`)
When `node-pty` native bindings are unavailable (e.g., fresh npm install without build tools):
1. **`lib/pty-fallback.js:24–28`:** Runs **synchronous `cp.execSync('which python3', { stdio: 'ignore' })`** AND `fs.existsSync(bridgeScript)` on **every single terminal spawn**! Caching both once at module load saves 10–40 ms + an event-loop stall on every tab open.
2. **`lib/pty-bridge.py:83, 87, 99, 105, 143`:**
   - Reads only **`4096` bytes** per `select()` loop iteration and calls `sys.stdout.buffer.flush()` every 4 KB, plus calls `os.waitpid(pid, os.WNOHANG)` on every iteration. Increasing the read buffer to **`65536` bytes** (64 KB) and draining all available `O_NONBLOCK` bytes before flushing boosts fallback PTY throughput **5–10×**!
   - Calls `select.select(..., 0.05)` — waking up Python **20 times per second per idle terminal** just to poll `waitpid()`. Registering a `SIGCHLD` handler with `signal.set_wakeup_fd()` (or `select` timeout `1.0` s) eliminates idle CPU wakeups completely.

---

### 5.4 Fast Command-Runner & Rendering Enhancements

1. **Leverage Existing OSC 133 Shell Integration (`public/js/terminal.js:403`):**
   - WebTun **already parses OSC 133** (`handleOsc133`) for prompt/command start/end/done markers!
   - Using OSC 133 `D;<exitCode>` (command finished) lets WebTun:
     - Show instant command execution time & exit status badge with zero polling,
     - Automatically trigger a targeted `GET /api/git/status` or directory refresh *only* when a shell command completes (instead of blind polling),
     - Support instant jump-to-previous/next-command navigation in scrollback.
2. **Optional Headless Fast-Exec Mode for One-Shot Commands (`public/js/misc.js:669` `runCmdLib`):**
   - Today, clicking a Command Library snippet or Palette command (`runCmdLib`) injects text into the interactive shell PTY (`sendTerminalInput(tab, cmd + '\n')`) — which waits on prompt readiness, echoes characters, runs through tmux + readline + PS1 redraws, and collides if a process is currently running in that tab.
   - Adding an optional **"Run Quick (Background)"** mode backed by a lightweight `POST /api/exec` (streaming stdout/stderr directly from `spawn(shell, ['-c', cmd])` over SSE/WS without PTY/tmux overhead) executes non-interactive one-shot commands (`git pull`, `npm test`, `docker ps`) in **< 10 ms startup** without disrupting the active interactive shell.
3. **WebGL Context Recycling & Zero-Inertia Scroll (`public/js/terminal.js:668, 692–707`):**
   - Currently `liveGL < 4` permanently assigns the 4 WebGL contexts to the first 4 tabs opened; tabs 5+ stay on the slower canvas/DOM renderer even when active!
   - **Fix:** Attach WebGL dynamically to the **currently visible tab(s)** (detaching from hidden background tabs when `liveGL >= 4`), so the active terminal **always** gets GPU-accelerated rendering regardless of how many tabs are open.
   - Make `smoothScrollDuration: 80` (`terminal.js:668`) configurable / `0` in a "Low-Latency Mode" so rapid wheel scrolling and command output snap immediately without 80 ms animation inertia.

---

## 6. Server Infrastructure & Protocol Bottlenecks (`server.js`, `lib/server/process.js`)

1. **Brotli Quality 11 Penalty (`server.js:253`) — Single Biggest Global Win:**
   ```js
   // Current (server.js:253): defaults to BROTLI_DEFAULT_QUALITY = 11 (archival max!)
   stream = useBr ? zlib.createBrotliCompress() : zlib.createGzip();
   ```
   - On Node.js, Brotli quality 11 is **30–100× slower** than quality 4, burning **80–400 ms** on a 100–300 KB JSON response (directory listings, git diffs, file reads) and starving the libuv threadpool!
   - **Fix:** Pass `{ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } }` (and `level: 4` for gzip), and **skip compression entirely on `loopback` (`127.0.0.1`/`::1`)** where bandwidth is ~20+ Gbps and raw uncompressed JSON is faster than any compression!

2. **libuv Threadpool Starvation (`UV_THREADPOOL_SIZE`):**
   - Node.js defaults to only **4 libuv worker threads**, shared across **all** `fsPromises` operations (`readdir`, `stat`, `lstat`, `copyFile`, `open`, `read`, `write`), `zlib`, and `dns.lookup`.
   - When a user copies a directory while browsing files and loading thumbnails, all I/O queues behind 4 threads.
   - **Fix:** Set `process.env.UV_THREADPOOL_SIZE = String(Math.min(16, Math.max(8, os.cpus().length)))` at the very top of `server.js` (and `bin/webtun.js`) **before** any `fs`/`zlib`/`dns` call initializes libuv.

3. **Per-Request `express.json()` Allocation (`server.js:214–221`):**
   - Currently instantiates `express.json({ limit })` on every single HTTP request. Pre-create `const jsonBase = express.json({ limit: JSON_LIMIT_BASE })` and `const jsonLarge = express.json({ limit: JSON_LIMIT_LARGE })` once at startup.

4. **Per-Request `require('string_decoder')` Inside `spawnRead` (`lib/server/process.js:108`):**
   - Minor, but `const { StringDecoder } = require('string_decoder');` is called inside every `spawnRead()` invocation instead of at module top level; also `spawnRead` concatenates strings on every chunk (`stdout += ...`) rather than collecting `Buffer[]` and calling `Buffer.concat(chunks).toString('utf8')` once on `close` (much lower V8 GC pressure for large `git diff`/`git status` outputs).

5. **Rate Limiter Bucket Split (`server.js:111`):**
   - Currently one `20 req / 10 s` bucket guards everything from `/api/files/image` (up to 48 thumbnails per folder!), `/api/files`, `/api/git/*`, `/api/files/stat`, to `/api/files/upload`.
   - **Fix:** Split into distinct rate limiters:
     - `readLimiter` (e.g. `300 req / 10 s` per session token / IP) for `/api/files`, `/api/files/image`, `/api/files/stat`, `/api/git/status`, `/api/files/watch`
     - `writeLimiter` (e.g. `60 req / 10 s`) for file mutations & git writes
     - `searchLimiter` (e.g. `30 req / 10 s`) for `/api/search`, `/api/files/search-content`
     - `authRateLimiter` (keep strict `5 req / 10 s` unchanged!)
   - Also key authenticated requests by session token hash (P-010) so tunneled multi-device sessions don't starve each other on `127.0.0.1`.

---

## 7. Should WebTun Use a Native Rust Engine (Like RustyFiles)?

Because WebTun already follows an **optional native module + pure-JS fallback** architecture (`node-pty` → `lib/pty-fallback.js`), we can evaluate a Rust N-API addon objectively:

### Three-Tier Architecture Roadmap

#### Tier 1 — Pure Node.js + OS Primitives + Frontend Fixes *(Recommended First — 0 new dependencies, 80–90% of total gain)*
- **Effort:** Low–Medium (4–6 focused PRs, zero build/packaging risk, zero install scripts).
- **Expected Latency Impact:**
  - **File Operations:**
    - Same-mount folder move (10k files): **2,000 ms → < 2 ms** (~1,000× faster)
    - Copy 1 GB file (APFS/Btrfs/XFS/ZFS/ReFS via `COPYFILE_FICLONE`): **1,500 ms → < 2 ms** (~750× faster)
    - Copy 50 small files (local / tunnel): **1,500–6,000 ms → 8–25 ms (local) / 1 RTT (tunnel)**
    - `GET /api/files` (2,000 entries, Brotli-4 + no duplicate sort + cache/304): **250–500 ms → 5–20 ms (cold) / < 2 ms (cached)**
    - Back/Forward navigation, Sort, Select Mode: **150–400 ms → < 2 ms (instant)**
    - Content search (with `SEARCH_IGNORE_DIRS` + `rg` fast path): **5,000–15,000 ms → 15–60 ms**
    - Multi-file upload (50 files): **25+ seconds (429 stalls) → < 300 ms**
    - Live external changes in explorer: **broken (∞) → 40–80 ms incremental update**
  - **Git Operations:**
    - `GET /api/git/status` + panel refresh: **150–1,200 ms → 10–35 ms (cold) / 1–3 ms (unchanged repo)**
    - `git stage` / `unstage` / `commit` UI round-trip: **250–1,200 ms → 15–40 ms** (optimistic UI: **< 2 ms perceived**)
  - **Terminal Command Execution:**
    - `Esc` keystroke latency in Vim/Neovim/TUIs (tmux): **500 ms → 10 ms** (~50× faster)
    - Command `Enter` background HTTP/CPU overhead: **100–400 ms (2 full-array Brotli-11 requests + sync disk write) → < 1 ms**
    - New terminal tab connect (no sync tmux storm, no 50 ms sleep): **200–500 ms → 25–60 ms** (**< 5 ms** with optional pre-warmed shell pool)
    - 5-tab workspace restore: **700–1,500 ms → < 150 ms** (active tab instant)
    - Colored build output flood (10 MB) & `Ctrl+C` stop latency: **sluggish / 1–5 s `Ctrl+C` lag → 60–120 fps, < 15 ms `Ctrl+C`**
    - Fallback Python PTY throughput (`pty-bridge.py` 64 KB drain): **5–10× faster**, 0 idle CPU polling

#### Tier 2 — Dedicated Node `worker_threads` Copy/Index Engine + SSE Job Streaming + Pre-Warmed PTY Pool *(Zero external deps)*
- Move recursive copy/move/delete/zip/extract into a persistent **File-Ops Worker Pool** (`lib/server/file-worker.js`) using bounded parallel queues (concurrency 16–32), `COPYFILE_FICLONE`, and real-time progress frames streamed over SSE (`/api/files/jobs/:id/events`) — giving **true byte-level progress and instant server-side cancellation** with zero preflight `dirSize()` penalty!
- Add an optional lazy **in-memory filename index** per active workspace root (updated incrementally via `fs.watch`) for **< 5 ms** instant fuzzy file search across 50,000+ files.
- Add **Git FSMonitor / Untracked Cache** awareness (detect `core.fsmonitor` / `core.untrackedCache` in repo config and surface an opt-in one-click accelerator for giant repos).
- Add an opt-in **1-slot Pre-Warmed PTY Pool** + **Quick Background Exec** (`POST /api/exec`) for instant sub-10 ms command runs from the Command Library / Quick Palette.

#### Tier 3 — Optional Rust N-API Core (`webtun-fastfs` via `napi-rs`) *(True RustyFiles-Parity Core for Power/Electron Users)*
Only needed if users routinely manipulate **50,000–500,000+ file trees** or **multi-million-line monorepos** where even Node's libuv threadpool or a single `git status` spawn hits a ceiling:
- **Crates to mirror RustyFiles:**
  - `rayon` + `jwalk` / `ignore` — parallel directory walk + stat + `.gitignore`-aware search (3–8× faster than Node `fsPromises.readdir` + `lstat` on 100k+ entries)
  - `reflink-copy` / native `copy_file_range` / `clonefile` / `CopyFileExW` — parallel tree copy/move with zero JS/V8 boundary crossings per file
  - `gix` (**gitoxide**) — pure-Rust in-process Git status, index read, diff, rev-walk, and blame with **zero child-process spawning** (sub-5 ms status even on Windows where `git.exe` spawn costs 50–100 ms!)
- **Packaging trade-offs to consider (per `AGENTS.md`):**
  - Must remain an **optional dependency** with prebuilt `.node` binaries per platform/arch (`optionalDependencies` platform packages like `@webtun/fastfs-linux-x64`, zero `postinstall` scripts) so `npm install` stays fast and clean.
  - Electron builds (`electron-builder.yml`) require `asarUnpack` for `.node` binaries.
  - Pure-JS Tier 1 + Tier 2 stays the guaranteed fallback on every platform.

---

## 8. Prioritized Implementation Plan (Suggested Phasing)

### Phase 1 — Instant High-ROI Quick Wins (Smallest Diff, Biggest Drop in Milliseconds)
1. **`server.js:253`** — Set Brotli `quality: 4` (`BROTLI_MODE_TEXT`), gzip `level: 4`, skip compression on loopback; hoist `jsonBase`/`jsonLarge` parsers; set `UV_THREADPOOL_SIZE` at top of boot.
2. **`lib/server/file-watcher.js:55` & `public/js/editor-panel.js:776`** — Fix the `dir` vs `path` payload bug so SSE `dir-changed` actually works; lower debounce from `200 + 250 ms` to `50 + 50 ms`.
3. **`lib/server/files.js:578`** — Add `fs.constants.COPYFILE_FICLONE` to `copyFile` and fix `walkContentSearch` (`files.js:1401`) to skip `SEARCH_IGNORE_DIRS`.
4. **`public/js/files.js:194, 471, 2181`** — Make sort and select-mode toggle purely client-side (0 network requests); remove pre-`stat` round-trip in `readTextForEditor()` (`editor-panel.js:200`).
5. **`public/js/git.js:809–818`** — Wrap diff line-coloring in `cm.operation(() => { ... })`; skip `refreshGitPanel()` when navigating inside the same `gitRoot`.
6. **`server.js:111`** — Split global `20 req / 10 s` rate limiter into separate read / write / search / auth buckets so explorer browsing, thumbnails, and pastes never self-throttle.
7. **Terminal Quick Wins (`lib/server/terminal.js`, `public/js/terminal.js`, `public/js/misc.js`, `public/js/core.js`, `server.js:762–823`):**
   - Set tmux `escape-time 10` (cuts `Esc` lag from 500 ms → 10 ms).
   - Move `sendTerminalInput()` **before** `addToCmdHist()`, remove the duplicate `await getCmdHist()` call, return a tiny `{ success, entry, count }` payload from `POST /api/history`, and make `saveCmdHistory()` async.
   - Replace `buf.slice(1)` with `buf.subarray(1)`, make `ws.onmessage` sync on the `ArrayBuffer` fast path, reuse a singleton `TextEncoder` in `sendWsInput()`, and guard `redrawInitialPrompt` callback by `tab._initialPromptPending`.
   - Remove the 50 ms `newTab` sleep (`tabs.js:1054`) and 100 ms/tab restore sleep (`core.js:757`); cache `which python3` once in `lib/pty-fallback.js:26`.

### Phase 2 — Fast Copy / Move / Paste / Upload / Archive Engine
1. **`public/js/files.js:1530–1638`** — Remove blocking preflight `stat` + `dirSize` loop from `pasteFile()`; use batched `/api/files/batch-copy` / `batch-move` / `/api/clipboard/paste` with conflict-batching (`conflicts[]` returned upfront or streamed) + optimistic UI row insertion/removal.
2. **`lib/server/files.js` & `lib/server/file-operations.js`** — Replace `fsPromises.cp` with a bounded-concurrency parallel tree copier using `COPYFILE_FICLONE`; optimize `mergeDirs()` to stage backups via O(1) same-mount `rename()` instead of cross-mount deep copy into `os.tmpdir()`; parallelize `batch-copy`/`batch-move`/`batch-delete` with concurrency 8–16; deduplicate `realPath()` and introduce `realPathAsync()`.
3. **`public/js/transfers.js` & `lib/server/files.js:1071`** — Batch small files (up to 50 files / 16 MB per multipart POST) with 3–4 concurrent XHRs; replace sync `fs.*Sync` inside `multer.diskStorage`.
4. **`lib/zip-store.js` & `lib/server/files.js:129–305, 729–847`** — Remove double walk (`dirSize` before `collectZipEntries`), adopt native `zlib.crc32()` with JS fallback, async file open, parallel bounded `extractZip`, and single-request server-side auto-numbering on 409.

### Phase 3 — Sub-20ms Git Engine & Zero-Stutter Terminal Pipeline
1. **`lib/server/git.js`** — Implement direct `.git/*` fast readers (`gitRootFor`, `gitDir`, `gitOperation`, `stash`, `branches`, `tags`, pure-JS `assertSafeBranch`/`assertSafeTag`).
2. **`lib/server/git.js:146–204`** — Switch to `git status --porcelain=v2 --branch -z --no-optional-locks`; gate `diff --numstat` on non-empty staged/unstaged lists; add `<gitDir>` mtime fingerprinting + `ETag`/`304`; add consolidated `GET /api/git/summary`.
3. **`lib/server/git.js` write endpoints & `public/js/git.js`** — Cut `unstage` from 3 spawns to 1, `commit` from 3 spawns to 1–2, `identity` from 2 sequential spawns to 1 (cached), `blame` to `-L start,+count`; switch panel refresh to `GET /api/git/summary` with optimistic stage/unstage UI updates and targeted refreshes.
4. **Terminal Zero-Stutter Core (`lib/server/terminal.js`, `public/js/terminal.js`, `lib/pty-bridge.py`):**
   - Convert all runtime `execFileSync` calls (`tmux`, `ps`, `lsof`) to async `execFile` (plus `/proc/<pid>/cwd` on Linux), replace 3–6 `has-session` spawns with 1 `list-sessions` check, and chain tmux `set-option`/`set-environment` into 1 invocation.
   - Add single-buffer frame packing + adaptive 2–4 ms burst coalescing on `proc.onData` (0 ms on interactive keystrokes) and client-side xterm watermark ACK flow control (`0x04`) for instant `Ctrl+C` under heavy floods.
   - Add zero-copy `Uint8Array` direct-write fast path in `processTerminalOutput()` (skipping `TextDecoder` and char-by-char string concat on ANSI `\x1b[` color codes), throttle `scanPreviewHint` (250 ms) and dedupe `notifyTabOutput`, and upgrade `lib/pty-bridge.py` to 64 KB reads + `SIGCHLD` wakeup.

### Phase 4 — RustyFiles-Class Explorer UX, Instant Shell & Optional Native Core
1. **Directory LRU Cache + `ETag`/`304` + Client SWR Cache + Incremental SSE Deltas** — Instant 0 ms Back/Forward and 25 ms live single-row updates without full reloads.
2. **Pooled DOM Virtualizer** — Recycle row nodes in `_renderVflSlice()` and switch `selectedFiles` to a `Set` for silky 60–120 fps scrolling on 50,000+ file directories.
3. **Worker-Thread File-Ops Engine + Streaming Progress/Cancellation** — True byte-level copy/move/zip progress over SSE with server-side cancel and zero preflight cost.
4. **Search Acceleration** — `rg` / `git grep` fast path for content search, parallel `asyncSafeWalk` without redundant `lstat`, and optional in-memory workspace filename index.
5. **Instant Shell & Command Runner** — Dynamic WebGL context recycling for the active tab (even when >4 tabs are open), opt-in 1-slot pre-warmed PTY pool (< 5 ms new tab), OSC 133 command-done auto-sync, and optional headless `POST /api/exec` for one-shot Command Library snippets.
6. **(Optional) Rust N-API Addon (`webtun-fastfs`)** — `napi-rs` + `rayon` + `jwalk` + `reflink-copy` + `gix` as an optional prebuilt native accelerator for massive trees and monorepos, seamlessly falling back to the optimized JS engine.

---

## 9. Benchmarking Protocol (Before & After Verification)

To verify every phase objectively against real numbers (extending Section 2 of `PERFORMANCE_IMPROVEMENTS.md`):
1. **Synthetic Workloads (Temporary Workspace):**
   - **Small-file tree:** 2,000 files (1–8 KB each) across 50 folders — measure `GET /api/files`, copy, same-mount move, merge, batch-delete, zip, unzip, and search.
   - **Large single file:** 1 × 500 MB file — measure copy (CoW vs non-CoW) and same-mount move.
   - **Git repo:** Medium repo (5,000 tracked files, 20 modified, 10 untracked, 5 stashes, 20 branches) — measure `GET /api/git/status`, full panel refresh, `stage`, `unstage`, `diff`, `commit`, and `blame`.
   - **Terminal execution suite:**
     - **Keystroke & `Esc` RTT:** Measure `keydown` → WS send → PTY echo → xterm render (`p50`, `p95`, `p99`), plus `Esc` round-trip inside tmux (`vim`/raw TTY).
     - **Command-Enter overhead:** Rapidly execute 50 short commands (`true`, `echo ok`) while measuring browser main-thread long tasks, HTTP bytes transferred to `/api/history`, and server event-loop delay.
     - **High-throughput colored flood & `Ctrl+C`:** Run a 10 MB ANSI-colored log burst (`seq 1 200000 | sed ...`) — measure total drain time, browser FPS, JS heap delta, and time from `Ctrl+C` keypress to shell prompt return.
     - **Tab startup & restore:** Cold new-tab time-to-first-prompt (tmux + non-tmux + fallback Python PTY) and 5-tab workspace restore time.
2. **Metrics to Record:**
   - Server handler wall time (`p50`, `p95`) via `perf_hooks.performance.now()`
   - Event-loop max delay via `perf_hooks.monitorEventLoopDelay()` (confirming terminal WebSocket jitter stays `< 5 ms` during heavy file ops, `/api/sessions` polls, and history saves)
   - Number of HTTP requests, WS frames, and OS child processes spawned per user action
   - End-to-end browser click-to-paint / key-to-paint latency (`performance.mark` / Playwright trace) on both localhost and simulated 80 ms RTT tunnel.

---

## 10. Report Gaps Found & Resolved During Implementation Audit

A full line-by-line review of the initial report against the live codebase and test contracts uncovered **7 critical architectural & safety gaps** that were missing or underspecified in the original blueprint. All 7 have been resolved in code and documented below:

| # | Gap Discovered | Impact if Left Unfixed | Resolution Implemented |
|---|---|---|---|
| **G1** | **SSE Compression Buffering (`server.js`)** | `server.js` compressed `text/event-stream` (`GET /api/events`) without flushing, causing live `dir-changed` SSE events to stall inside the Brotli/gzip compressor until the buffer filled. | Explicitly excluded `text/event-stream` from compression in `server.js`, lowered Brotli to quality 4 and gzip to level 4, and bypassed compression entirely for direct loopback connections (`!req.headers['x-forwarded-for']`). |
| **G2** | **Sequential `/api/system` Subprocess Storm (`server.js`)** | `GET /api/system` ran `df`, `ps`, and GPU queries sequentially, stalling the stats endpoint and launchpad pulse under load. | Parallelized independent OS stats subprocesses with `Promise.all` inside the 2 s server-side cache (`SYS_STATS_TTL_MS`). |
| **G3** | **Batch Paste Silent Overwrite Semantics (`lib/server/files.js` & `public/js/files.js`)** | `handleBatchCopyMove` treated an empty `conflict` field as `'replace'`, so switching `pasteFile()` directly to `/api/files/batch-copy` / `/api/files/batch-move` would have **silently overwritten** colliding destination files instead of prompting the user! | Added explicit `conflict: 'ask'` support to `handleBatchCopyMove` (maps `'ask'` → `''` so colliding entries return `status: 'conflict'`) and wired `pasteFile()` to track `job._donePaths`, seamlessly pausing into the interactive conflict modal and resuming only remaining files. |
| **G4** | **`mergeDirs` Mock-`io` Unit Test Contract (`lib/server/file-operations.js`)** | Replacing `io.cp` unconditionally with `copyPathFast` / `fsPromises.rename` would break rollback unit tests that inject a custom mock `io` object (`io.cp` / `io.rm` / `io.mkdtemp`). | Activated O(1) same-mount sibling rename staging and parallel `copyPathFast` only when `io === fs.promises`, while preserving the exact injectable `io` path for deterministic rollback tests. |
| **G5** | **WebSocket Connection Sync `pty.spawn()` & Fake-PTY Contract (`lib/server/terminal.js`)** | Making `wss.on('connection')` `async` before `pty.spawn()` caused early client frames and reconnection tests (`tests/terminal.test.js` #100–101) to race before the PTY event listeners were attached. | Kept `wss.on('connection')` synchronous through `pty.spawn()` and listener registration, while moving tmux `set-option` (including `escape-time 10`) and all runtime `/api/sessions`, `DELETE`, `/cwd`, and external-shell discovery onto async `execFile` / `/proc/<pid>/cwd`. |
| **G6** | **Git `501` Gate & Unstage / Working-Tree Freshness Contracts (`lib/server/git.js`)** | Bypassing `gitAvailable()` on pure-FS routes would return `200` instead of `501` when `git` is absent; overly aggressive status caching would serve stale working-tree diffs right after file writes. | Preserved the `gitAvailable()` 501 gate on every Git route, kept `computeGitStatus()` fresh against the live working tree (using 1 `--porcelain=v2 --branch -z --no-optional-locks` spawn + gated `diff --numstat`), and cached repo-ref metadata (`branches`, `log`, `identity`, `tags`) keyed by `.git/HEAD` + `index` + `refs` mtime fingerprint with `ETag`/`304`. |
| **G7** | **Standalone `uploadFileList` VM Sandbox Contract (`public/js/transfers.js`)** | `tests/client-contracts.test.js` extracts `uploadFileList()` into a minimal VM sandbox with no access to top-level helper globals defined elsewhere in `transfers.js`. | Kept the multi-file batching (up to 40 files / 16 MB per multipart POST, concurrency 3, abortable XHRs + timers, 429 `Retry-After`) 100% self-contained inside `uploadFileList()`. |

---

## 11. Implementation Summary & Measured Benchmarks

### 11.1 Modules Upgraded (Zero New Dependencies)

- **Server Infrastructure (`server.js`, `lib/server/process.js`, `lib/server/paths.js`):**
  - Tuned `UV_THREADPOOL_SIZE` (8–16); split rate limiters (`readRateLimiter` 300/10s, `writeRateLimiter` 120/10s, `searchRateLimiter` 30/10s, `rateLimiter` 60/10s per token, keeping `authRateLimiter` strict at 5/10s per IP); hoisted JSON parsers; fixed compression (Brotli q4, gzip l4, excluded `text/event-stream`, skipped direct loopback); async debounced `saveCmdHistory()` + `compact: true` response on `POST /api/history`; parallelized `GET /api/system`.
  - Hoisted `StringDecoder` & `Buffer[]` single-decode in `spawnRead()`; added `realPathAsync()` with 2 s ancestor cache + `invalidateRealPathCache()`.
- **File, Archive & Watcher Engine (`lib/server/files.js`, `lib/server/file-operations.js`, `lib/server/file-watcher.js`, `lib/zip-store.js`):**
  - Parallel `copyPathFast()` (concurrency 16 + `COPYFILE_FICLONE`) and O(1) same-mount `rename()` backup staging in `mergeDirs()`.
  - LRU directory cache (64 entries, mtime+ctime validated, watcher & mutation invalidated) + `ETag`/`304`, `Intl.Collator`, sliding-window `mapConcurrent` pools, single-pass ZIP/download, `autoRename` on archive extract, `413 { tooLarge, size }` fast guard on `/api/files/read`, async `multer.diskStorage`, parallel `search-content` with `SEARCH_IGNORE_DIRS` + cached `rg --json --fixed-strings` fast path, and `conflict: 'ask'` support in `handleBatchCopyMove`.
  - `ZipStoreWriter`: native SIMD `zlib.crc32` (JS table fallback), async `lstat`/`open`/`fh.stat`, 128 KB stream chunks.
  - `file-watcher.js`: debounce 200 ms → 50 ms, emits `{ dir, path, filename, at }` + `onDirChange` server cache invalidation hook.
- **Git Engine (`lib/server/git.js`):**
  - Pure-JS `assertSafeBranch`/`assertSafeTag`, pure-FS `gitRepoInfoFor` (5 s cache), `gitOperationFast`, `readHeadHashFast`, `readStashesFast`, `hasAnyTagsFast`, `--no-optional-locks` on read-only calls, single-spawn `computeGitStatus`, repo-mtime caching + `ETag`/`304`, consolidated `GET /api/git/summary`, and streamlined `identity`/`unstage`/`commit`/`amend`/`blame`/`hunks`.
- **Terminal Backend & PTY Bridge (`lib/server/terminal.js`, `lib/pty-fallback.js`, `lib/pty-bridge.py`):**
  - Async runtime tmux/`ps`/`lsof`/`/proc/<pid>/cwd`, parallel tmux `set-option` (`escape-time 10`), single-allocation `send()`, zero-slice input decode, adaptive 0 ms / 3 ms burst coalescing, opt-in `0x04` uint32LE xterm watermark ACK flow control (>512 KB pause / <128 KB resume).
  - Cached `which python3` check in `lib/pty-fallback.js`; 64 KB reads + 256 KB non-blocking drain + `SIGCHLD` self-pipe wakeup in `lib/pty-bridge.py`.
- **Frontend Hot Paths (`public/js/files.js`, `transfers.js`, `git.js`, `editor-panel.js`, `terminal.js`, `tabs.js`, `core.js`, `misc.js`, `preview.js`):**
  - Client SWR directory cache, local 0-network sort & select-mode toggle, O(1) `selectedFilesSet`, single-request batched paste (no preflight `stat`/`dirSize` storm), single-request `extractZip` auto-rename retry, and batched concurrent uploads (`transfers.js`).
  - Consolidated `GET /api/git/summary` panel refresh, skip redundant Git refresh on same-repo subfolder navigation, lightweight `refreshGitStatusOnly()` after stage/discard/hunk actions, and batched `cm.operation()` diff coloring.
  - Single-round-trip `readTextForEditor()`, fixed `dir-changed` SSE listener (60 ms debounce + client cache invalidation).
  - Synchronous `ArrayBuffer` `ws.onmessage` with zero-copy `subarray(1)`, zero-decode binary `Uint8Array` fast path in `processTerminalOutput()`, `0x04` watermark ACK flow control, hoisted `TextEncoder` + `encodeInto` scratch buffer in `sendWsInput()`, immediate `sendTerminalInput()` before history bookkeeping, compact `POST /api/history` (eliminating duplicate `GET`), throttled/pre-filtered `scanPreviewHint()`, deduplicated `notifyTabOutput()`, removed 50 ms `newTab` & 100 ms/tab restore sleeps, and dynamic LRU WebGL context handoff (`ensureTabWebGL`).

### 11.2 Measured Benchmarks (Node.js v22.24.0, Local Container)

| Benchmark Workload | Before (Baseline) | After (Optimized) | Speedup |
|---|---:|---:|---:|
| **200-file tree copy** (10 dirs × 20 × 8 KB: `fs.cp` vs `copyPathFast` c=16 + `FICLONE`) | **120.19 ms** | **15.09 ms** | **8.0× faster** |
| **16 MB CRC32 (ZIP streaming)** (JS lookup table vs native SIMD `zlib.crc32`) | **79.47 ms** | **6.23 ms** | **12.8× faster** |
| **Git status CLI spawns** (4 sequential spawns vs 1 `--porcelain=v2 --branch -z --no-optional-locks`) | **26.16 ms** | **9.14 ms** | **2.9× faster** |
| **Pure-FS `.git/HEAD` + stash read** (0 subprocesses) | ~12–20 ms (2 spawns) | **1.19 ms** | **~10–16× faster** |
| **`GET /api/files` (100+ files)** (cold vs warm LRU vs `ETag`/`304`) | **40.72 ms** (cold) | **7.29 ms** (warm) / **3.55 ms** (`304`) | **5.6× / 11.5× faster** |
| **`GET /api/git/summary`** (6-in-1 consolidated panel load, 100-file repo) | 6 HTTP reqs / 11–13 spawns | **64.09 ms** (1 HTTP req) | **6× fewer HTTP RTTs** |
| **Verification Suite (`npm run check && npm test`)** | — | **108 pass, 0 fail, 1 optional skip, `smoke ok`** | **100% green** |
