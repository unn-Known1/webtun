'use strict';

const fs = require('fs');
const crypto = require('crypto');

/**
 * Atomically write text to a file using a unique temp filename in the same
 * directory, enforcing the requested permission mode (default 0o600) and
 * cleaning up the temp file on failure.
 */
function atomicWriteFileSync(filePath, content, mode = 0o600) {
  const unique = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  const tmp = `${filePath}.${unique}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch (err) {
      // Only ignore chmod errors on filesystems that don't support POSIX modes (e.g. Windows)
      if (process.platform !== 'win32' && err && err.code !== 'ENOTSUP' && err.code !== 'ENOSYS') {
        throw err;
      }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/**
 * Atomically write a JSON-serializable value to a file with mode 0o600.
 */
function atomicWriteJsonSync(filePath, value, space = 2, mode = 0o600) {
  const text = space ? JSON.stringify(value, null, space) : JSON.stringify(value);
  atomicWriteFileSync(filePath, text, mode);
}

module.exports = { atomicWriteFileSync, atomicWriteJsonSync };
