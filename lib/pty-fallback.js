const cp = require('child_process');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { StringDecoder } = require('string_decoder');
const BRIDGE_SCRIPT = path.join(__dirname, 'pty-bridge.py');
const HAS_PYTHON_BRIDGE = (() => {
  if (os.platform() === 'win32' || !fs.existsSync(BRIDGE_SCRIPT)) return false;
  try {
    cp.execFileSync('which', ['python3'], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch { return false; }
})();

class FallbackPty extends EventEmitter {
  constructor(file, args, options = {}) {
    super();
    this._dataListeners = [];
    this._exitListeners = [];
    this.cols = options.cols || 80;
    this.rows = options.rows || 24;
    this.process = file;

    const baseEnv = options.env && typeof options.env === 'object' ? options.env : process.env;
    const env = Object.assign({}, baseEnv, {
      TERM: options.name || 'xterm-256color',
      COLUMNS: String(this.cols),
      LINES: String(this.rows),
    });

    const shellArgs = Array.isArray(args) ? args : [];

    let proc;
    if (HAS_PYTHON_BRIDGE) {
      proc = cp.spawn('python3', [
        BRIDGE_SCRIPT,
        String(this.cols),
        String(this.rows),
        options.cwd || process.cwd(),
        file,
        ...shellArgs
      ], {
        cwd: options.cwd || process.cwd(),
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe']
      });
    } else {
      proc = cp.spawn(file, shellArgs, {
        cwd: options.cwd || process.cwd(),
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    }

    this._proc = proc;
    this._control = proc.stdio && proc.stdio[3];
    if (this._control) this._control.on('error', () => {});
    if (proc.stdin) proc.stdin.on('error', () => {});
    this.pid = proc.pid;

    const emitData = str => {
      if (!str) return;
      this.emit('data', str);
      for (const fn of this._dataListeners) {
        try { fn(str); } catch {}
      }
    };
    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');

    if (proc.stdout) {
      proc.stdout.on('data', data => {
        emitData(stdoutDec.write(data));
      });
    }

    if (proc.stderr) {
      proc.stderr.on('data', data => {
        emitData(stderrDec.write(data));
      });
    }

    proc.on('close', (code, signal) => {
      emitData(stdoutDec.end());
      emitData(stderrDec.end());
      const exitObj = { exitCode: code ?? 0, signal };
      this.emit('exit', exitObj);
      for (const fn of this._exitListeners) {
        try { fn(exitObj); } catch {}
      }
    });

    proc.on('error', err => {
      emitData(`\r\n[pty error: ${err.message}]\r\n`);
    });
  }

  write(data) {
    if (this._proc && this._proc.stdin && !this._proc.stdin.destroyed) {
      try {
        this._proc.stdin.write(data);
      } catch {}
    }
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    if (this._control && !this._control.destroyed) {
      const c = Math.max(2, Math.min(500, Math.trunc(cols) || 80));
      const r = Math.max(2, Math.min(500, Math.trunc(rows) || 24));
      try {
        this._control.write(`${c} ${r}\n`);
      } catch {}
    }
  }

  pause() {
    if (this._proc && this._proc.stdout) this._proc.stdout.pause();
    if (this._proc && this._proc.stderr) this._proc.stderr.pause();
  }

  resume() {
    if (this._proc && this._proc.stdout) this._proc.stdout.resume();
    if (this._proc && this._proc.stderr) this._proc.stderr.resume();
  }

  kill(signal) {
    if (this._proc) {
      try {
        this._proc.kill(signal || 'SIGTERM');
      } catch {}
    }
  }

  onData(fn) {
    this._dataListeners.push(fn);
    return {
      dispose: () => {
        this._dataListeners = this._dataListeners.filter(f => f !== fn);
      }
    };
  }

  onExit(fn) {
    this._exitListeners.push(fn);
    return {
      dispose: () => {
        this._exitListeners = this._exitListeners.filter(f => f !== fn);
      }
    };
  }

  removeAllListeners(event) {
    super.removeAllListeners(event);
    if (!event || event === 'data') this._dataListeners = [];
    if (!event || event === 'exit') this._exitListeners = [];
    return this;
  }
}

function spawn(file, args, options) {
  return new FallbackPty(file, args, options);
}

module.exports = { spawn };
