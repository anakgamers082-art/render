'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const config = require('../config');

/**
 * Muat library Canvas: utamakan @napi-rs/canvas, fallback ke node-canvas.
 */
function loadCanvasBackend() {
  try {
    const napi = require('@napi-rs/canvas');
    return {
      name: '@napi-rs/canvas',
      createCanvas: napi.createCanvas,
      loadImage: napi.loadImage,
      registerFont: (fontPath, family) => {
        if (napi.GlobalFonts && typeof napi.GlobalFonts.registerFromPath === 'function') {
          return napi.GlobalFonts.registerFromPath(fontPath, family);
        }
        return false;
      },
      toRgbaBuffer: (canvas) => {
        // @napi-rs/canvas mengembalikan Buffer RGBA langsung lewat canvas.data()
        return canvas.data();
      },
      toPngBuffer: (canvas) => canvas.toBuffer('image/png'),
    };
  } catch (napiErr) {
    try {
      const nodeCanvas = require('canvas');
      return {
        name: 'canvas',
        createCanvas: nodeCanvas.createCanvas,
        loadImage: nodeCanvas.loadImage,
        registerFont: (fontPath, family) => {
          if (typeof nodeCanvas.registerFont === 'function') {
            nodeCanvas.registerFont(fontPath, { family });
            return true;
          }
          return false;
        },
        toRgbaBuffer: (_canvas, ctx, width, height) => {
          const imgData = ctx.getImageData(0, 0, width, height);
          return Buffer.from(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
        },
        toPngBuffer: (canvas) => canvas.toBuffer('image/png'),
      };
    } catch (fallbackErr) {
      throw new Error(
        `Modul Canvas tidak tersedia (@napi-rs/canvas: ${napiErr.message}; canvas: ${fallbackErr.message}). ` +
        'Jalankan: npm install @napi-rs/canvas (lihat README bagian Troubleshooting Termux).'
      );
    }
  }
}

/**
 * Periksa apakah semua piksel pada buffer RGBA seragam (kosong total / satu warna).
 */
function isFrameUniform(rgbaBuf) {
  if (!rgbaBuf || rgbaBuf.length < 4) return true;
  const r0 = rgbaBuf[0];
  const g0 = rgbaBuf[1];
  const b0 = rgbaBuf[2];
  const a0 = rgbaBuf[3];
  // Sampling langkah 16 piksel agar sangat cepat pada resolusi 1080x1920, lalu cek penuh jika sama
  const totalPixels = rgbaBuf.length / 4;
  const stride = Math.max(1, Math.floor(totalPixels / 4096));
  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    if (rgbaBuf[i] !== r0 || rgbaBuf[i + 1] !== g0 || rgbaBuf[i + 2] !== b0 || rgbaBuf[i + 3] !== a0) {
      return false;
    }
  }
  for (let i = 0; i < rgbaBuf.length; i += 4) {
    if (rgbaBuf[i] !== r0 || rgbaBuf[i + 1] !== g0 || rgbaBuf[i + 2] !== b0 || rgbaBuf[i + 3] !== a0) {
      return false;
    }
  }
  return true;
}

/**
 * Ekstrak nomor baris dari stack trace error skrip pengguna.
 */
function extractErrorDetails(err, entryFilename) {
  const message = err && err.message ? err.message : String(err);
  const stack = err && err.stack ? String(err.stack) : '';
  let lineNumber = null;

  const lines = stack.split('\n');
  for (const line of lines) {
    if (entryFilename && line.includes(entryFilename)) {
      const m = line.match(/:(\d+)(?::\d+)?\)?$/);
      if (m) {
        lineNumber = parseInt(m[1], 10);
        break;
      }
    }
    if (!lineNumber && (line.includes('evalmachine') || line.includes('user-script'))) {
      const m = line.match(/:(\d+)(?::\d+)?/);
      if (m) lineNumber = parseInt(m[1], 10);
    }
  }

  return { message, lineNumber, stack };
}

/**
 * Jalankan tugas di proses anak terisolasi (dipanggil oleh analyzer, preview, dan renderer-js).
 */
function runSandboxTask(task, options = {}) {
  const timeoutMs = options.timeoutMs || config.analyzeTimeoutMs;
  const tmpTaskDir = options.workDir || config.dirs.tmp;
  fs.mkdirSync(tmpTaskDir, { recursive: true });

  const taskFile = path.join(
    tmpTaskDir,
    `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.json`
  );
  fs.writeFileSync(taskFile, JSON.stringify(task), 'utf8');

  const nodeArgs = [
    `--max-old-space-size=${config.workerMemoryLimitMb}`,
    __filename,
    '--worker',
    taskFile,
  ];

  const child = spawn(process.execPath, nodeArgs, {
    cwd: tmpTaskDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || tmpTaskDir,
      LANG: process.env.LANG || 'C.UTF-8',
      NODE_ENV: process.env.NODE_ENV || 'production',
    },
  });

  return { child, taskFile, timeoutMs };
}

/**
 * Jalankan dry-run atau single-frame secara sinkron berbasis Promise dengan timeout.
 */
function executeSandboxOnce(task, timeoutMs = config.analyzeTimeoutMs) {
  return new Promise((resolve, reject) => {
    const { child, taskFile } = runSandboxTask(task, { timeoutMs });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      try { fs.rmSync(taskFile, { force: true }); } catch (_) {}
      reject(new Error(`Eksekusi skrip melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik). Kemungkinan ada infinite loop.`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.rmSync(taskFile, { force: true }); } catch (_) {}
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.rmSync(taskFile, { force: true }); } catch (_) {}

      const outBuf = Buffer.concat(stdoutChunks);
      const errStr = Buffer.concat(stderrChunks).toString('utf8').trim();

      if (task.mode === 'single-frame') {
        if (code !== 0) {
          return reject(new Error(errStr || `Worker preview berhenti dengan kode ${code}`));
        }
        return resolve(outBuf);
      }

      const rawText = outBuf.toString('utf8').trim();
      try {
        const parsed = JSON.parse(rawText || '{}');
        return resolve(parsed);
      } catch (_) {
        if (code !== 0) {
          return reject(new Error(errStr || rawText || `Worker analisa berhenti dengan kode ${code}`));
        }
        return reject(new Error(`Output analisa tidak valid: ${errStr || rawText.slice(0, 200)}`));
      }
    });
  });
}

// ============================================================================
// WORKER MODE: berjalan di child process terpisah
// ============================================================================
if (require.main === module && process.argv.includes('--worker')) {
  (async () => {
    const idx = process.argv.indexOf('--worker');
    const taskFile = process.argv[idx + 1];
    let task;
    try {
      task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    } catch (err) {
      process.stderr.write(`Gagal membaca konfigurasi worker: ${err.message}\n`);
      process.exit(2);
    }

    // Nonaktifkan API jaringan global di proses anak
    for (const netGlobal of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) {
      try {
        Object.defineProperty(globalThis, netGlobal, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch (_) {
        try { globalThis[netGlobal] = undefined; } catch (_e) {}
      }
    }

    // Blokir modul berbahaya pada Module._load
    const BLOCKED_MODULES = new Set([
      'child_process', 'node:child_process',
      'net', 'node:net',
      'http', 'node:http',
      'https', 'node:https',
      'http2', 'node:http2',
      'dgram', 'node:dgram',
      'tls', 'node:tls',
      'dns', 'node:dns',
      'cluster', 'node:cluster',
      'worker_threads', 'node:worker_threads',
      'inspector', 'node:inspector',
      'vm', 'node:vm',
      'repl', 'node:repl',
    ]);

    const filesDir = path.resolve(task.filesDir);
    const entryAbs = path.resolve(task.entryAbs);
    const entryDir = path.dirname(entryAbs);
    const assetsDir = path.resolve(task.assetsDir);

    function confinePath(targetPath) {
      if (typeof targetPath !== 'string' || !targetPath.trim()) {
        throw new Error('Path tidak valid.');
      }
      if (targetPath.includes('\0')) {
        throw new Error('Path mengandung karakter null.');
      }
      const candidates = path.isAbsolute(targetPath)
        ? [path.resolve(targetPath)]
        : [
            path.resolve(assetsDir, targetPath),
            path.resolve(entryDir, targetPath),
            path.resolve(filesDir, targetPath),
          ];

      for (const resolved of candidates) {
        const insideFiles = resolved === filesDir || resolved.startsWith(filesDir + path.sep);
        const insideAssets = resolved === assetsDir || resolved.startsWith(assetsDir + path.sep);
        if (insideFiles || insideAssets) {
          if (fs.existsSync(resolved)) return resolved;
        }
      }

      // Cek agar tidak membaca di luar filesDir/assetsDir
      const fallback = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(assetsDir, targetPath);
      const insideFiles = fallback === filesDir || fallback.startsWith(filesDir + path.sep);
      const insideAssets = fallback === assetsDir || fallback.startsWith(assetsDir + path.sep);
      if (!insideFiles && !insideAssets) {
        throw new Error(`Akses file di luar folder proyek ditolak: ${targetPath}`);
      }
      return fallback;
    }

    // Buat fs read-only yang terkurung di folder skrip
    const safeFs = {
      readFileSync: (p, opts) => fs.readFileSync(confinePath(String(p)), opts),
      existsSync: (p) => {
        try { return fs.existsSync(confinePath(String(p))); } catch (_) { return false; }
      },
      readdirSync: (p, opts) => fs.readdirSync(confinePath(String(p)), opts),
      statSync: (p) => fs.statSync(confinePath(String(p))),
      promises: {
        readFile: (p, opts) => fs.promises.readFile(confinePath(String(p)), opts),
        readdir: (p, opts) => fs.promises.readdir(confinePath(String(p)), opts),
        stat: (p) => fs.promises.stat(confinePath(String(p))),
      },
    };

    const origLoad = Module._load;
    let allowInternalLoad = true;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (!allowInternalLoad) {
        if (BLOCKED_MODULES.has(request)) {
          throw new Error(`Modul "${request}" diblokir demi keamanan.`);
        }
        if (request === 'fs' || request === 'node:fs' || request === 'fs/promises' || request === 'node:fs/promises') {
          return request.includes('promises') ? safeFs.promises : safeFs;
        }
      }
      return origLoad.apply(this, arguments);
    };

    let canvasBackend;
    try {
      canvasBackend = loadCanvasBackend();
    } catch (err) {
      if (task.mode === 'dry-run') {
        process.stdout.write(JSON.stringify({ ok: false, error: err.message }));
        process.exit(0);
      }
      process.stderr.write(err.message + '\n');
      process.exit(1);
    }

    const rawCode = fs.readFileSync(entryAbs, 'utf8');
    const isHtml = entryAbs.endsWith('.html') || entryAbs.endsWith('.htm');
    const isEsm =
      !isHtml && (
        entryAbs.endsWith('.mjs') ||
        /\bexport\s+(default|const|let|var|function|async\s+function|class)\b/.test(rawCode) ||
        /^\s*import\s+[\s\S]+?\s+from\s+['"]/m.test(rawCode)
      );

    function loadHtmlCanvasModule(localRequire, safeProcess, sandboxConsole) {
      const htmlContent = rawCode;
      const htmlDir = path.dirname(entryAbs);

      // Parse metadata dasar dari HTML & optional project_manifest.json
      const htmlMeta = {};
      const titleMatch = htmlContent.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (titleMatch && titleMatch[1].trim()) {
        htmlMeta.title = titleMatch[1].replace(/\s+/g, ' ').trim();
      }
      const projManifestCandidates = [
        path.join(htmlDir, 'project_files', 'project_manifest.json'),
        path.join(filesDir, 'project_files', 'project_manifest.json'),
      ];
      for (const pmPath of projManifestCandidates) {
        try {
          if (fs.existsSync(pmPath)) {
            const pm = JSON.parse(fs.readFileSync(pmPath, 'utf8'));
            if (pm && typeof pm === 'object') {
              if (pm.name) htmlMeta.title = String(pm.name).trim();
              if (pm.title) htmlMeta.title = String(pm.title).trim();
              if (Number(pm.fps) > 0) htmlMeta.defaultFps = Number(pm.fps);
              if (Number(pm.duration) > 0) htmlMeta.defaultDuration = Number(pm.duration);
              if (pm.resolution && Number(pm.resolution.width) > 0) htmlMeta.width = Number(pm.resolution.width);
              if (pm.resolution && Number(pm.resolution.height) > 0) htmlMeta.height = Number(pm.resolution.height);
            }
            break;
          }
        } catch (_) {}
      }

      // Helper parsing atribut tag HTML sederhana
      function parseAttrs(attrStr) {
        const attrs = {};
        const re = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let m;
        while ((m = re.exec(attrStr || '')) !== null) {
          const key = m[1].toLowerCase();
          const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
          attrs[key] = val;
        }
        return attrs;
      }

      function makeClassList(initial = '') {
        const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
        return {
          add: (...cls) => cls.forEach((c) => c && set.add(String(c))),
          remove: (...cls) => cls.forEach((c) => set.delete(String(c))),
          toggle: (c, force) => {
            if (force === undefined) {
              if (set.has(c)) { set.delete(c); return false; }
              set.add(c); return true;
            }
            if (force) set.add(c); else set.delete(c);
            return Boolean(force);
          },
          contains: (c) => set.has(c),
          toString: () => Array.from(set).join(' '),
        };
      }

      const elementsById = new Map();
      const createdElements = [];
      const canvases = [];
      let masterCanvas = null;

      function createParentBox() {
        return {
          tagName: 'DIV',
          style: {},
          dataset: {},
          classList: makeClassList(),
          children: [],
          appendChild: (c) => c,
          removeChild: (c) => c,
          addEventListener: () => {},
          removeEventListener: () => {},
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 44, right: 600, bottom: 44 }),
        };
      }

      function decorateCanvas(nativeCanvas, id = '') {
        const styleTarget = {};
        const origGetContext = nativeCanvas.getContext.bind(nativeCanvas);
        Object.defineProperties(nativeCanvas, {
          id: { value: id || '', writable: true, configurable: true },
          tagName: { value: 'CANVAS', writable: true, configurable: true },
          style: { value: new Proxy(styleTarget, { set(t, k, v) { t[k] = v; return true; } }), configurable: true },
          dataset: { value: {}, writable: true, configurable: true },
          className: { value: '', writable: true, configurable: true },
          classList: { value: makeClassList(), writable: true, configurable: true },
          parentElement: { value: createParentBox(), writable: true, configurable: true },
          addEventListener: { value: () => {}, writable: true, configurable: true },
          removeEventListener: { value: () => {}, writable: true, configurable: true },
          dispatchEvent: { value: () => true, writable: true, configurable: true },
          getBoundingClientRect: {
            value: () => ({
              left: 0,
              top: 0,
              width: nativeCanvas.width || 600,
              height: nativeCanvas.height || 44,
              right: nativeCanvas.width || 600,
              bottom: nativeCanvas.height || 44,
            }),
            writable: true,
            configurable: true,
          },
          toDataURL: {
            value: () => {
              const png = canvasBackend.toPngBuffer(nativeCanvas);
              return `data:image/png;base64,${png.toString('base64')}`;
            },
            writable: true,
            configurable: true,
          },
          getContext: {
            value: (type, opts) => origGetContext(type || '2d', opts),
            writable: true,
            configurable: true,
          },
        });
        canvases.push(nativeCanvas);
        if (id) elementsById.set(id, nativeCanvas);
        return nativeCanvas;
      }

      function makeElementStub(tag = 'DIV', id = '', initialProps = {}) {
        let htmlVal = '';
        const el = {
          tagName: String(tag).toUpperCase(),
          id: id || '',
          value: initialProps.value !== undefined ? String(initialProps.value) : '',
          checked: Boolean(initialProps.checked),
          textContent: initialProps.textContent || '',
          className: initialProps.className || '',
          src: '',
          href: '',
          download: '',
          style: {},
          dataset: {},
          files: [],
          options: [],
          selectedIndex: 0,
          children: [],
          classList: makeClassList(initialProps.className || ''),
          parentElement: createParentBox(),
          get innerHTML() { return htmlVal; },
          set innerHTML(v) {
            htmlVal = String(v || '');
            if (!htmlVal) this.children = [];
          },
          get innerText() { return this.textContent; },
          set innerText(v) { this.textContent = String(v || ''); },
          appendChild(child) {
            if (child && typeof child === 'object') {
              this.children.push(child);
              child.parentElement = this;
            }
            return child;
          },
          removeChild(child) {
            this.children = this.children.filter((c) => c !== child);
            return child;
          },
          querySelector() { return null; },
          querySelectorAll() { return []; },
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() { return true; },
          click() {},
          focus() {},
          blur() {},
          play() { return Promise.resolve(); },
          pause() {},
          load() {},
          getBoundingClientRect() {
            return { left: 0, top: 0, width: 600, height: 44, right: 600, bottom: 44 };
          },
        };
        createdElements.push(el);
        if (id) elementsById.set(id, el);
        return el;
      }

      // Pre-buat elemen <canvas>, <input>, <select> dari HTML agar nilai default & dimensi tepat
      const canvasTagRe = /<canvas\b([^>]*)>/gi;
      let cm;
      while ((cm = canvasTagRe.exec(htmlContent)) !== null) {
        const attrs = parseAttrs(cm[1]);
        const cw = parseInt(attrs.width, 10) || htmlMeta.width || Number(task.width) || 576;
        const ch = parseInt(attrs.height, 10) || htmlMeta.height || Number(task.height) || 576;
        const c = decorateCanvas(canvasBackend.createCanvas(cw, ch), attrs.id || '');
        if (!masterCanvas || attrs.id === 'renderCanvas' || attrs.id === 'canvas' || attrs.id === 'mainCanvas') {
          masterCanvas = c;
        }
      }

      const inputTagRe = /<input\b([^>]*)>/gi;
      let im;
      while ((im = inputTagRe.exec(htmlContent)) !== null) {
        const attrs = parseAttrs(im[1]);
        if (attrs.id) {
          makeElementStub('INPUT', attrs.id, {
            value: attrs.value !== undefined ? attrs.value : '',
            checked: 'checked' in attrs,
          });
        }
      }

      const selectTagRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
      let sm;
      while ((sm = selectTagRe.exec(htmlContent)) !== null) {
        const attrs = parseAttrs(sm[1]);
        if (attrs.id) {
          const optRe = /<option\b([^>]*)>/gi;
          let selectedVal = '';
          let firstVal = '';
          let om;
          while ((om = optRe.exec(sm[2])) !== null) {
            const oAttrs = parseAttrs(om[1]);
            if (!firstVal && oAttrs.value !== undefined) firstVal = oAttrs.value;
            if ('selected' in oAttrs && oAttrs.value !== undefined) selectedVal = oAttrs.value;
          }
          makeElementStub('SELECT', attrs.id, { value: selectedVal || firstVal || '1' });
        }
      }

      // Kumpulkan daftar <script> lokal & inline sesuai urutan HTML
      const scriptEntries = [];
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let scm;
      let inlineIdx = 0;
      while ((scm = scriptRe.exec(htmlContent)) !== null) {
        const attrs = parseAttrs(scm[1]);
        if (attrs.src) {
          const rawSrc = attrs.src.split('?')[0].split('#')[0].trim();
          if (!rawSrc || /^https?:\/\//i.test(rawSrc) || /^\/\//.test(rawSrc) || /^data:/i.test(rawSrc)) {
            continue;
          }
          const resolvedSrc = confinePath(path.resolve(htmlDir, rawSrc));
          if (!fs.existsSync(resolvedSrc)) {
            throw new Error(`Script yang direferensikan di HTML tidak ditemukan: ${rawSrc}`);
          }
          scriptEntries.push({
            filename: rawSrc,
            code: fs.readFileSync(resolvedSrc, 'utf8'),
          });
        } else if (scm[2] && scm[2].trim()) {
          inlineIdx += 1;
          scriptEntries.push({
            filename: `${path.basename(entryAbs)}#inline-${inlineIdx}`,
            code: scm[2],
          });
        }
      }

      if (scriptEntries.length === 0) {
        throw new Error('File HTML tidak memuat tag <script> lokal untuk dirender.');
      }

      let simTimeSec = 0;
      let simTimeMs = 0;
      let rafSeq = 0;
      const rafQueue = [];
      let lastRafCallback = null;
      const domLoadedListeners = [];
      const windowLoadListeners = [];

      const safeDocument = {
        readyState: 'loading',
        body: makeElementStub('BODY', ''),
        head: makeElementStub('HEAD', ''),
        documentElement: makeElementStub('HTML', ''),
        createElement: (tagName) => {
          const tag = String(tagName || 'div').toLowerCase();
          if (tag === 'canvas') {
            const c = decorateCanvas(canvasBackend.createCanvas(576, 576), '');
            if (!masterCanvas) masterCanvas = c;
            return c;
          }
          return makeElementStub(tag, '');
        },
        createElementNS: (_ns, tagName) => safeDocument.createElement(tagName),
        getElementById: (id) => {
          if (elementsById.has(id)) return elementsById.get(id);
          if (/canvas/i.test(String(id || ''))) {
            const c = decorateCanvas(
              canvasBackend.createCanvas(htmlMeta.width || Number(task.width) || 576, htmlMeta.height || Number(task.height) || 576),
              id
            );
            if (!masterCanvas) masterCanvas = c;
            return c;
          }
          return makeElementStub('DIV', id);
        },
        querySelector: (selector) => {
          const sel = String(selector || '').trim();
          if (sel === 'canvas') return masterCanvas || canvases[0] || null;
          const mId = sel.match(/^#([a-zA-Z0-9_-]+)$/);
          if (mId) return safeDocument.getElementById(mId[1]);
          const mCls = sel.match(/^\.([a-zA-Z0-9_-]+)$/);
          if (mCls) return createdElements.find((el) => el.classList && el.classList.contains(mCls[1])) || null;
          return null;
        },
        querySelectorAll: (selector) => {
          const sel = String(selector || '').trim();
          if (sel === 'canvas') return canvases.slice();
          if (sel.includes('data-scene-id')) {
            return createdElements.filter((el) => el.dataset && el.dataset.sceneId);
          }
          if (sel.includes('data-lyric-id')) {
            return createdElements.filter((el) => el.dataset && el.dataset.lyricId);
          }
          const mCls = sel.match(/^\.([a-zA-Z0-9_-]+)$/);
          if (mCls) {
            return createdElements.filter((el) => el.classList && el.classList.contains(mCls[1]));
          }
          return [];
        },
        addEventListener: (evt, cb) => {
          if (evt === 'DOMContentLoaded' && typeof cb === 'function') {
            domLoadedListeners.push(cb);
          }
        },
        removeEventListener: () => {},
      };

      class SafeImage {
        constructor() {
          this.width = 0;
          this.height = 0;
          this.onload = null;
          this.onerror = null;
          this._src = '';
        }
        get src() { return this._src; }
        set src(val) {
          this._src = String(val || '');
          if (this._src && !/^blob:|^data:|^https?:/i.test(this._src)) {
            try {
              const imgPath = confinePath(this._src);
              canvasBackend.loadImage(imgPath).then((loaded) => {
                this._native = loaded;
                this.width = loaded.width || 0;
                this.height = loaded.height || 0;
                if (typeof this.onload === 'function') this.onload();
              }).catch((err) => {
                if (typeof this.onerror === 'function') this.onerror(err);
              });
            } catch (err) {
              if (typeof this.onerror === 'function') this.onerror(err);
            }
          }
        }
      }

      class SafeBlob {
        constructor(parts = [], opts = {}) {
          this.parts = parts;
          this.type = opts.type || '';
          this.size = parts.reduce((acc, p) => acc + (p ? String(p).length : 0), 0);
        }
      }

      class SafeAudioContext {
        constructor() {
          this.state = 'running';
          this.currentTime = 0;
          this.destination = {};
        }
        resume() { return Promise.resolve(); }
        close() { return Promise.resolve(); }
        createAnalyser() {
          return {
            fftSize: 256,
            smoothingTimeConstant: 0.82,
            connect: () => {},
            getByteFrequencyData: () => {},
          };
        }
        createGain() {
          return { gain: { value: 1, setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
        }
        createOscillator() {
          return { type: 'sine', frequency: { setValueAtTime: () => {} }, connect: () => {}, start: () => {}, stop: () => {} };
        }
        createMediaStreamDestination() { return { stream: { getAudioTracks: () => [] } }; }
        createMediaElementSource() { return { connect: () => {} }; }
      }

      const browserEnv = {
        Object,
        Array,
        String,
        Number,
        Boolean,
        Math,
        Date,
        RegExp,
        JSON,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Promise,
        Error,
        TypeError,
        RangeError,
        SyntaxError,
        Uint8Array,
        Uint8ClampedArray,
        Float32Array,
        Int32Array,
        ArrayBuffer,
        DataView,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
        encodeURIComponent,
        decodeURIComponent,
        console: sandboxConsole,
        innerWidth: htmlMeta.width || Number(task.width) || 576,
        innerHeight: htmlMeta.height || Number(task.height) || 576,
        devicePixelRatio: 1,
        navigator: { userAgent: 'RenderStudio/1.0' },
        performance: { now: () => simTimeMs },
        document: safeDocument,
        Image: SafeImage,
        Blob: SafeBlob,
        URL: {
          createObjectURL: () => 'blob:render-studio',
          revokeObjectURL: () => {},
        },
        AudioContext: SafeAudioContext,
        webkitAudioContext: SafeAudioContext,
        requestAnimationFrame: (cb) => {
          if (typeof cb !== 'function') return 0;
          lastRafCallback = cb;
          rafSeq += 1;
          rafQueue.push({ id: rafSeq, cb });
          return rafSeq;
        },
        cancelAnimationFrame: (id) => {
          const idx = rafQueue.findIndex((item) => item.id === id);
          if (idx >= 0) rafQueue.splice(idx, 1);
        },
        setTimeout: (_cb, _ms) => 1,
        clearTimeout: () => {},
        setInterval: (_cb, _ms) => 1,
        clearInterval: () => {},
        addEventListener: (evt, cb) => {
          if (evt === 'load' && typeof cb === 'function') {
            windowLoadListeners.push(cb);
          }
        },
        removeEventListener: () => {},
        require: localRequire,
        process: safeProcess,
      };
      browserEnv.window = browserEnv;
      browserEnv.self = browserEnv;
      browserEnv.globalThis = browserEnv;

      const vmCtx = vm.createContext(browserEnv);
      for (const sc of scriptEntries) {
        const compiled = new vm.Script(sc.code, { filename: sc.filename });
        compiled.runInContext(vmCtx);
      }

      // Hook LyricStudio AudioEngine/TimelineEngine bila terdeteksi agar waktu & audio metrics deterministik
      let capturedTimelineDuration = null;
      if (browserEnv.LyricStudio) {
        const ns = browserEnv.LyricStudio;
        if (ns.AudioEngine && ns.AudioEngine.prototype) {
          ns.AudioEngine.prototype.getCurrentTime = function () {
            return simTimeSec;
          };
          ns.AudioEngine.prototype.updateMetrics = function () {
            const dur = Number(this.duration) || 27.24;
            const peaks = this.waveformPeaks;
            let energy = 0.35;
            if (peaks && peaks.length > 0 && dur > 0) {
              const idx = Math.max(0, Math.min(peaks.length - 1, Math.floor((simTimeSec / dur) * peaks.length)));
              energy = peaks[idx] || 0.35;
            }
            const bass = Math.min(1, Math.max(0.08, energy * (0.65 + 0.35 * Math.abs(Math.sin(simTimeSec * Math.PI * 2.2)))));
            const mid = Math.min(1, Math.max(0.08, energy * (0.60 + 0.30 * Math.abs(Math.cos(simTimeSec * Math.PI * 3.1)))));
            const treble = Math.min(1, Math.max(0.05, energy * (0.45 + 0.35 * Math.abs(Math.sin(simTimeSec * Math.PI * 5.3)))));
            this.metrics.bass = bass;
            this.metrics.mid = mid;
            this.metrics.treble = treble;
            this.metrics.rms = bass * 0.5 + mid * 0.35 + treble * 0.15;
            this.metrics.beatPulse = Math.max(0, (bass - 0.38) * 1.6);
            return this.metrics;
          };
        }
        if (typeof ns.DEFAULT_DURATION === 'number' && ns.DEFAULT_DURATION > 0) {
          capturedTimelineDuration = ns.DEFAULT_DURATION;
        }
      }

      safeDocument.readyState = 'complete';
      for (const cb of domLoadedListeners) {
        cb({ type: 'DOMContentLoaded' });
      }
      for (const cb of windowLoadListeners) {
        cb({ type: 'load' });
      }

      if (!masterCanvas) {
        masterCanvas = canvases.reduce((best, cur) => {
          if (!best) return cur;
          return (cur.width * cur.height) > (best.width * best.height) ? cur : best;
        }, null);
      }
      if (!masterCanvas) {
        masterCanvas = decorateCanvas(
          canvasBackend.createCanvas(htmlMeta.width || Number(task.width) || 576, htmlMeta.height || Number(task.height) || 576),
          'renderCanvas'
        );
      }

      if (capturedTimelineDuration && !htmlMeta.defaultDuration) {
        htmlMeta.defaultDuration = capturedTimelineDuration;
      }
      if (!htmlMeta.width && masterCanvas.width) htmlMeta.width = masterCanvas.width;
      if (!htmlMeta.height && masterCanvas.height) htmlMeta.height = masterCanvas.height;

      return {
        meta: htmlMeta,
        draw(targetCtx, t, frame, cfg) {
          simTimeSec = t;
          simTimeMs = t * 1000;

          if (rafQueue.length > 0) {
            const batch = rafQueue.splice(0, rafQueue.length);
            for (const item of batch) {
              item.cb(simTimeMs);
            }
          } else if (typeof lastRafCallback === 'function') {
            lastRafCallback(simTimeMs);
          } else if (typeof browserEnv.draw === 'function') {
            browserEnv.draw(masterCanvas.getContext('2d'), t, frame, cfg);
          } else if (typeof browserEnv.renderFrame === 'function') {
            browserEnv.renderFrame(masterCanvas.getContext('2d'), t, frame, cfg);
          }

          const srcW = masterCanvas.width || cfg.width;
          const srcH = masterCanvas.height || cfg.height;
          const dstW = cfg.width;
          const dstH = cfg.height;

          if (srcW === dstW && srcH === dstH) {
            targetCtx.drawImage(masterCanvas, 0, 0, dstW, dstH);
          } else {
            const srcAspect = srcW / srcH;
            const dstAspect = dstW / dstH;
            targetCtx.fillStyle = '#050508';
            targetCtx.fillRect(0, 0, dstW, dstH);
            if (Math.abs(srcAspect - dstAspect) < 0.02) {
              targetCtx.drawImage(masterCanvas, 0, 0, dstW, dstH);
            } else {
              const scale = Math.min(dstW / srcW, dstH / srcH);
              const dw = srcW * scale;
              const dh = srcH * scale;
              const dx = (dstW - dw) * 0.5;
              const dy = (dstH - dh) * 0.5;
              targetCtx.drawImage(masterCanvas, dx, dy, dw, dh);
            }
          }
        },
      };
    }

    async function loadUserScriptModule() {
      allowInternalLoad = false;
      try {
        if (isEsm) {
          // Jika file berakhiran .js namun memakai sintaks ESM, salin sementara sebagai .mjs di job dir
          let importTarget = entryAbs;
          if (!entryAbs.endsWith('.mjs')) {
            const tempMjs = path.join(path.dirname(taskFile), 'entry_esm.mjs');
            // Tulis ulang path relatif tidak perlu jika entry ada di filesDir; cukup jika tidak ada relative import lokal
            const hasRelImport = /from\s+['"]\.\.?\//.test(rawCode);
            if (!hasRelImport) {
              fs.writeFileSync(tempMjs, rawCode, 'utf8');
              importTarget = tempMjs;
            }
          }
          const mod = await import(pathToFileURL(importTarget).href);
          if (mod && mod.default && (typeof mod.default === 'object' || typeof mod.default === 'function')) {
            return typeof mod.default === 'function' ? { draw: mod.default, meta: mod.meta } : mod.default;
          }
          return mod;
        }

        // CommonJS via sandboxed vm.Script
        const scriptDir = path.dirname(entryAbs);
        const modObj = { exports: {} };
        const localRequire = (reqPath) => {
          if (BLOCKED_MODULES.has(reqPath)) {
            throw new Error(`Modul "${reqPath}" diblokir demi keamanan.`);
          }
          if (reqPath === 'fs' || reqPath === 'node:fs') return safeFs;
          if (reqPath === 'fs/promises' || reqPath === 'node:fs/promises') return safeFs.promises;
          if (reqPath === 'path' || reqPath === 'node:path') return path;
          if (reqPath === 'crypto' || reqPath === 'node:crypto') return require('crypto');
          if (reqPath === 'buffer' || reqPath === 'node:buffer') return require('buffer');
          if (reqPath === 'url' || reqPath === 'node:url') return require('url');
          if (reqPath === 'util' || reqPath === 'node:util') return require('util');
          if (reqPath === 'events' || reqPath === 'node:events') return require('events');
          if (reqPath === 'stream' || reqPath === 'node:stream') return require('stream');
          if (reqPath.startsWith('./') || reqPath.startsWith('../')) {
            const resolvedLocal = confinePath(path.resolve(scriptDir, reqPath));
            return require(resolvedLocal);
          }
          if (reqPath === '@napi-rs/canvas' || reqPath === 'canvas') {
            return require(reqPath);
          }
          throw new Error(`Require modul eksternal "${reqPath}" tidak diizinkan di sandbox.`);
        };

        const safeProcess = {
          env: {
            WIDTH: String(task.width || 1080),
            HEIGHT: String(task.height || 1920),
            FPS: String(task.fps || 30),
            DURATION: String(task.duration || 10),
            ASSETS_DIR: assetsDir,
          },
          platform: process.platform,
          arch: process.arch,
          version: process.version,
          hrtime: process.hrtime.bind(process),
        };

        const sandboxConsole = {
          log: (...args) => {
            if (task.mode !== 'single-frame') {
              process.stderr.write(`[script] ${args.map(String).join(' ')}\n`);
            }
          },
          warn: (...args) => process.stderr.write(`[script warn] ${args.map(String).join(' ')}\n`),
          error: (...args) => process.stderr.write(`[script err] ${args.map(String).join(' ')}\n`),
        };

        if (isHtml) {
          return loadHtmlCanvasModule(localRequire, safeProcess, sandboxConsole);
        }

        // Deteksi format skrip kanvas inline (top-level memakai ctx, W, H, t, D, P)
        const hasExports = /\bmodule\.exports\b|\bexports\s*\./.test(rawCode);
        const hasLegacyMark = /\/\/\s*@legacy/i.test(rawCode) || /\bOUTPUT_PATH\b/.test(rawCode);
        const looksLikeInlineCanvas =
          !hasExports &&
          !hasLegacyMark &&
          /\bctx\b/.test(rawCode) &&
          /\b(W|H|D|t|P)\b/.test(rawCode);

        if (looksLikeInlineCanvas) {
          const propsObj = {};
          const propsMatch = rawCode.match(/\/\*\s*props\s*(\[[\s\S]*?\])\s*\*\//);
          if (propsMatch) {
            try {
              const arr = JSON.parse(propsMatch[1]);
              if (Array.isArray(arr)) {
                for (const item of arr) {
                  if (item && typeof item.key === 'string') {
                    propsObj[item.key] = item.value;
                  }
                }
              }
            } catch (_) {}
          }

          const inlineMeta = {};
          const durMatch = rawCode.match(/Durasi\s+D\s*=\s*([0-9]+(?:\.[0-9]+)?)/i);
          if (durMatch) inlineMeta.defaultDuration = parseFloat(durMatch[1]);

          const wrappedInline = `(function(ctx, W, H, t, D, P, frame, fps, cfg, require, process, console) { ${rawCode}\n})`;
          const vmInline = new vm.Script(wrappedInline, { filename: path.basename(entryAbs) });
          const frameFn = vmInline.runInThisContext();

          return {
            meta: inlineMeta,
            draw(ctx, t, frame, cfg) {
              return frameFn(
                ctx,
                cfg.width,
                cfg.height,
                t,
                cfg.duration,
                propsObj,
                frame,
                cfg.fps,
                cfg,
                localRequire,
                safeProcess,
                sandboxConsole
              );
            },
          };
        }

        const wrapped = `(function(exports, require, module, __filename, __dirname, process, console) { ${rawCode}\n})`;
        const vmScript = new vm.Script(wrapped, { filename: path.basename(entryAbs) });
        const fn = vmScript.runInThisContext();
        fn(modObj.exports, localRequire, modObj, entryAbs, scriptDir, safeProcess, sandboxConsole);

        if (typeof modObj.exports === 'function') {
          return { draw: modObj.exports };
        }
        return modObj.exports;
      } finally {
        allowInternalLoad = true;
      }
    }

    const registeredFonts = new Set();
    const helpers = {
      registerFont: (fontRelPath, family) => {
        const resolved = confinePath(String(fontRelPath));
        const key = `${resolved}::${family || ''}`;
        if (!registeredFonts.has(key)) {
          canvasBackend.registerFont(resolved, family);
          registeredFonts.add(key);
        }
        return family;
      },
      loadImage: async (imgRelPath) => {
        const resolved = confinePath(String(imgRelPath));
        return canvasBackend.loadImage(resolved);
      },
    };

    try {
      const userMod = await loadUserScriptModule();
      const meta = (userMod && typeof userMod.meta === 'object' && userMod.meta) ? userMod.meta : {};

      // Cek apakah skrip tidak punya fungsi draw()
      if (!userMod || typeof userMod.draw !== 'function') {
        const hasLegacyMarker =
          Boolean(meta.legacy) ||
          /\/\/\s*@legacy/i.test(rawCode) ||
          /\bOUTPUT_PATH\b/.test(rawCode);

        if (task.mode === 'dry-run') {
          process.stdout.write(JSON.stringify({
            ok: hasLegacyMarker,
            legacyMode: hasLegacyMarker,
            meta,
            error: hasLegacyMarker ? null : 'Skrip harus mengekspor fungsi draw(ctx, t, frame, cfg).',
          }));
          process.exit(0);
        }
        throw new Error('Skrip tidak memiliki fungsi draw(ctx, t, frame, cfg).');
      }

      const width = Number(task.width) || 1080;
      const height = Number(task.height) || 1920;
      const fps = Number(task.fps) || 30;
      const duration = Number(task.duration) || 10;
      const totalFrames = Math.max(1, Math.round(duration * fps));

      const cfg = {
        width,
        height,
        fps,
        duration,
        totalFrames,
        assetsDir,
        helpers,
      };

      const canvas = canvasBackend.createCanvas(width, height);
      const ctx = canvas.getContext('2d');

      if (typeof userMod.setup === 'function') {
        await userMod.setup(ctx, cfg);
      }

      const resetCtx = () => {
        if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.clearRect(0, 0, width, height);
      };

      if (task.mode === 'dry-run') {
        const testFrames = Array.from(new Set([
          0,
          Math.floor(totalFrames / 2),
          Math.max(0, totalFrames - 1),
        ]));

        let allBlank = true;
        for (const f of testFrames) {
          resetCtx();
          const t = f / fps;
          await userMod.draw(ctx, t, f, cfg);
          const rgba = canvasBackend.toRgbaBuffer(canvas, ctx, width, height);
          if (!isFrameUniform(rgba)) {
            allBlank = false;
          }
        }

        // Uji kecepatan ~10 frame pada resolusi target
        const benchCount = Math.min(10, Math.max(3, totalFrames));
        const benchStart = process.hrtime.bigint();
        for (let i = 0; i < benchCount; i++) {
          const f = Math.min(totalFrames - 1, i);
          resetCtx();
          await userMod.draw(ctx, f / fps, f, cfg);
          canvasBackend.toRgbaBuffer(canvas, ctx, width, height);
        }
        const benchEnd = process.hrtime.bigint();
        const msPerFrame = Number(benchEnd - benchStart) / 1e6 / benchCount;

        process.stdout.write(JSON.stringify({
          ok: true,
          legacyMode: false,
          canvasBackend: canvasBackend.name,
          meta,
          isBlank: allBlank,
          msPerFrame: Math.round(msPerFrame * 100) / 100,
        }));
        process.exit(0);
      }

      if (task.mode === 'single-frame') {
        const frame = Math.max(0, Math.min(totalFrames - 1, Number(task.targetFrame) || 0));
        const t = Number.isFinite(task.targetTime) ? Number(task.targetTime) : (frame / fps);
        resetCtx();
        await userMod.draw(ctx, t, frame, cfg);
        const png = canvasBackend.toPngBuffer(canvas);
        process.stdout.write(png, () => process.exit(0));
        return;
      }

      if (task.mode === 'stream-frames') {
        const startFrame = Math.max(0, Number(task.startFrame) || 0);
        const endFrame = Math.min(totalFrames - 1, Number(task.endFrame ?? (totalFrames - 1)));
        const countTotal = Math.max(1, endFrame - startFrame + 1);
        const startMs = Date.now();

        for (let f = startFrame; f <= endFrame; f++) {
          resetCtx();
          const t = f / fps;
          await userMod.draw(ctx, t, f, cfg);
          const rgba = canvasBackend.toRgbaBuffer(canvas, ctx, width, height);

          // Tangani backpressure agar buffer memori tidak menumpuk
          const canWrite = process.stdout.write(rgba);
          if (!canWrite) {
            await new Promise((resDrain) => process.stdout.once('drain', resDrain));
          }

          const doneCount = f - startFrame + 1;
          if (doneCount === 1 || doneCount % 5 === 0 || f === endFrame) {
            const elapsedSec = Math.max(0.01, (Date.now() - startMs) / 1000);
            const renderFps = Math.round((doneCount / elapsedSec) * 10) / 10;
            process.stderr.write(
              `__RS_PROGRESS__:${JSON.stringify({ frame: doneCount, total: countTotal, renderFps })}\n`
            );
          }
        }
        process.stdout.end(() => process.exit(0));
      }
    } catch (err) {
      const details = extractErrorDetails(err, path.basename(entryAbs));
      if (task.mode === 'dry-run') {
        process.stdout.write(JSON.stringify({
          ok: false,
          error: details.message,
          lineNumber: details.lineNumber,
        }));
        process.exit(0);
      }
      const lineInfo = details.lineNumber ? ` (baris ${details.lineNumber})` : '';
      process.stderr.write(`Error eksekusi skrip${lineInfo}: ${details.message}\n`);
      process.exit(1);
    }
  })();
}

module.exports = {
  loadCanvasBackend,
  isFrameUniform,
  runSandboxTask,
  executeSandboxOnce,
};
