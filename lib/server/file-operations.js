'use strict';

const fsSync = require('fs');
const fs = fsSync.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const COPY_FICLONE = (fsSync.constants && fsSync.constants.COPYFILE_FICLONE) || 0;

// Bounded-concurrency parallel file/tree copier using kernel CoW reflinks
// (COPYFILE_FICLONE) with automatic fallback when the filesystem doesn't support CoW.
async function copyPathFast(src, dst, opts = {}) {
  const concurrency = Math.max(2, Math.min(32, opts.concurrency || 16));
  const verbatimSymlinks = !!opts.verbatimSymlinks;
  const lst = await fs.lstat(src);
  if (lst.isSymbolicLink()) {
    const linkTarget = await fs.readlink(src);
    try { await fs.unlink(dst); } catch {}
    await fs.symlink(linkTarget, dst);
    return;
  }
  if (!lst.isDirectory()) {
    if (!lst.isFile()) return;
    await fs.copyFile(src, dst, COPY_FICLONE);
    return;
  }
  await fs.mkdir(dst, { recursive: true });
  const dirQueue = [[src, dst]];
  const fileQueue = [];
  const symlinks = [];

  // Phase 1: Walk directory structure with bounded parallelism and create subdirs upfront.
  let dirWorkers = 0;
  await new Promise((resolve, reject) => {
    let failed = null;
    const pump = () => {
      if (failed) return;
      while (dirWorkers < concurrency && dirQueue.length > 0) {
        const [curSrc, curDst] = dirQueue.pop();
        dirWorkers++;
        (async () => {
          const entries = await fs.readdir(curSrc, { withFileTypes: true });
          const subDirs = [];
          for (const e of entries) {
            const s = path.join(curSrc, e.name);
            const d = path.join(curDst, e.name);
            if (e.isSymbolicLink()) {
              symlinks.push([s, d]);
            } else if (e.isDirectory()) {
              subDirs.push([s, d]);
            } else if (e.isFile()) {
              fileQueue.push([s, d]);
            }
            // Skip FIFOs, sockets, and device nodes (copyFile would hang or fail).
          }
          if (subDirs.length) {
            await Promise.all(subDirs.map(([, d]) => fs.mkdir(d, { recursive: true })));
            for (const pair of subDirs) dirQueue.push(pair);
          }
        })().then(() => {
          dirWorkers--;
          if (failed) return;
          if (dirWorkers === 0 && dirQueue.length === 0) resolve();
          else pump();
        }, err => {
          if (!failed) { failed = err; reject(err); }
        });
      }
      if (dirWorkers === 0 && dirQueue.length === 0) resolve();
    };
    pump();
  });

  // Phase 2: Copy files & symlinks in parallel with bounded concurrency.
  let fileIdx = 0;
  const runCopyWorker = async () => {
    while (fileIdx < fileQueue.length) {
      const idx = fileIdx++;
      const [s, d] = fileQueue[idx];
      await fs.copyFile(s, d, COPY_FICLONE);
    }
  };
  const workers = [];
  const count = Math.min(concurrency, fileQueue.length);
  for (let i = 0; i < count; i++) workers.push(runCopyWorker());
  await Promise.all(workers);

  if (symlinks.length) {
    for (const [s, d] of symlinks) {
      if (verbatimSymlinks) {
        const target = await fs.readlink(s);
        try { await fs.unlink(d); } catch {}
        await fs.symlink(target, d);
      } else {
        await fs.cp(s, d, { recursive: true, force: true });
      }
    }
  }
}

// Back up BEFORE mutation. Restoring an entry replaces its entire subtree, not
// an overlay copy which would leave newly introduced descendants behind.
// When using real fs.promises (io === fs), colliding entries are staged via O(1)
// same-mount rename() into a hidden sibling temp directory instead of deep-copying
// into os.tmpdir() (eliminating 3x cross-mount I/O), falling back to os.tmpdir()+copy
// only on EXDEV/permission errors. Custom test `io` objects keep using `io.cp`.
async function mergeDirs(src, dst, io = fs) {
  const useFastFs = io === fs;
  const before = new Set(await io.readdir(dst));
  const created = [];
  const backups = new Map(); // entry -> { backupPath, viaRename }
  let backupDir;
  let backupOnSameMount = false;
  let keepBackup = false;

  async function ensureBackupDir() {
    if (backupDir) return;
    if (useFastFs) {
      const sibling = path.join(path.dirname(dst), '.webtun-merge-' + crypto.randomBytes(6).toString('hex'));
      try {
        await fs.mkdir(sibling, { recursive: false, mode: 0o700 });
        backupDir = sibling;
        backupOnSameMount = true;
        return;
      } catch {
        // Fall back to os.tmpdir() if parent directory is not writable.
      }
    }
    backupDir = await io.mkdtemp(path.join(os.tmpdir(), 'webtun-merge-'));
    backupOnSameMount = false;
  }

  try {
    const entries = await io.readdir(src);
    for (const entry of entries) {
      const target = path.join(dst, entry);
      const source = path.join(src, entry);
      if (before.has(entry)) {
        await ensureBackupDir();
        const backup = path.join(backupDir, entry);
        if (useFastFs && backupOnSameMount) {
          try {
            await fs.rename(target, backup);
            backups.set(entry, { backupPath: backup, viaRename: true });
          } catch (renErr) {
            if (renErr.code === 'EXDEV' || renErr.code === 'EPERM' || renErr.code === 'EACCES') {
              await copyPathFast(target, backup, { verbatimSymlinks: true });
              backups.set(entry, { backupPath: backup, viaRename: false });
            } else {
              throw renErr;
            }
          }
        } else {
          await io.cp(target, backup, { recursive: true, force: true, verbatimSymlinks: true });
          backups.set(entry, { backupPath: backup, viaRename: false });
        }
      } else {
        created.push(entry);
      }
      if (useFastFs) {
        await copyPathFast(source, target);
      } else {
        await io.cp(source, target, { recursive: true, force: true });
      }
    }
  } catch (error) {
    const failures = [];
    for (const entry of created) {
      try { await io.rm(path.join(dst, entry), { recursive: true, force: true }); } catch (e) { failures.push(e); }
    }
    for (const [entry, info] of backups) {
      const target = path.join(dst, entry);
      try {
        await io.rm(target, { recursive: true, force: true });
        if (useFastFs && info.viaRename) {
          await fs.rename(info.backupPath, target);
        } else {
          await io.cp(info.backupPath, target, { recursive: true, force: true, verbatimSymlinks: true });
        }
      } catch (e) { failures.push(e); }
    }
    if (failures.length) {
      keepBackup = true;
      // Log recovery location server-side only; centralized errors redact paths.
      console.error('[webtun] merge rollback incomplete; backup retained:', backupDir, failures);
      const e = new Error('Merge failed and rollback was incomplete; check the server log for recovery instructions');
      e.status = 500;
      e.cause = error;
      throw e;
    }
    throw error;
  } finally {
    if (backupDir && !keepBackup) await io.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

function downloadRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2]) || size <= 0) return false;
  let start, end;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return false;
    start = Math.max(0, size - suffix); end = size - 1;
  } else {
    start = Number(m[1]); end = m[2] ? Number(m[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return false;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

module.exports = { mergeDirs, copyPathFast, downloadRange, COPY_FICLONE };
