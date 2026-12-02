'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const config = require('../config');
const ffmpeg = require('./ffmpeg');

let cachedPyStatus = null;

function execCheck(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').toString().trim(),
        stderr: (stderr || '').toString().trim(),
      });
    });
  });
}

/**
 * Periksa ketersediaan Python 3 serta modul Pillow / pycairo.
 */
async function checkPythonSupport(force = false) {
  if (cachedPyStatus && !force) return cachedPyStatus;

  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  const ver = await execCheck(pyCmd, ['--version']);
  if (!ver.ok) {
    cachedPyStatus = {
      available: false,
      command: pyCmd,
      pythonVersion: null,
      pillow: false,
      pycairo: false,
      error: 'Python 3 tidak terpasang di perangkat ini. Fitur Python dinonaktifkan (di Termux jalankan: pkg install python && pip install pillow).',
    };
    return cachedPyStatus;
  }

  const [pil, cairo] = await Promise.all([
    execCheck(pyCmd, ['-c', 'import PIL; print("ok")']),
    execCheck(pyCmd, ['-c', 'import cairo; print("ok")']),
  ]);

  cachedPyStatus = {
    available: true,
    command: pyCmd,
    pythonVersion: ver.stdout || ver.stderr || 'Python 3',
    pillow: pil.ok,
    pycairo: cairo.ok,
    error: null,
  };
  return cachedPyStatus;
}

/**
 * Runner Python internal untuk kontrak Pillow:
 * def draw(img, draw, t, frame, cfg)
 */
const PY_PILLOW_HARNESS = `
import sys, os, json, time, importlib.util, traceback, inspect

task_path = sys.argv[1]
with open(task_path, 'r', encoding='utf-8') as f:
    task = json.load(f)

entry_abs = task['entryAbs']
assets_dir = task['assetsDir']
mode = task['mode']
width = int(task['width'])
height = int(task['height'])
fps = int(task['fps'])
duration = float(task['duration'])
total_frames = max(1, int(round(duration * fps)))

# Penjagaan akses sistem & modul berbahaya saat skrip berjalan
import builtins, types, tempfile
_orig_import = builtins.__import__
_real_subprocess = _orig_import('subprocess')
_real_shutil = _orig_import('shutil')

_ALLOWED_MEDIA_BINS = {
    'ffmpeg', 'ffprobe', 'ffmpeg.exe', 'ffprobe.exe',
    'sox', 'espeak', 'espeak-ng', 'fluidsynth',
}

def _validate_subproc_args(cmd_args, kwargs):
    if kwargs.get('shell'):
        raise PermissionError('Penggunaan subprocess dengan shell=True diblokir demi keamanan.')
    if not isinstance(cmd_args, (list, tuple)) or len(cmd_args) == 0:
        raise PermissionError('subprocess hanya mengizinkan argumen list/tuple tanpa shell.')
    exe = os.path.basename(str(cmd_args[0])).lower()
    if exe not in _ALLOWED_MEDIA_BINS:
        raise PermissionError(
            f'Eksekusi "{exe}" melalui subprocess diblokir demi keamanan (hanya ffmpeg/ffprobe/audio tools yang diizinkan).'
        )

def _extract_subproc_cmd(args, kwargs):
    if len(args) > 0:
        return args[0]
    return kwargs.get('args')

class _SafePopen(_real_subprocess.Popen):
    def __init__(self, args, *rest, **kwargs):
        _validate_subproc_args(args, kwargs)
        super().__init__(args, *rest, **kwargs)

def _safe_run(*args, **kwargs):
    _validate_subproc_args(_extract_subproc_cmd(args, kwargs), kwargs)
    return _real_subprocess.run(*args, **kwargs)

def _safe_call(*args, **kwargs):
    _validate_subproc_args(_extract_subproc_cmd(args, kwargs), kwargs)
    return _real_subprocess.call(*args, **kwargs)

def _safe_check_call(*args, **kwargs):
    _validate_subproc_args(_extract_subproc_cmd(args, kwargs), kwargs)
    return _real_subprocess.check_call(*args, **kwargs)

def _safe_check_output(*args, **kwargs):
    _validate_subproc_args(_extract_subproc_cmd(args, kwargs), kwargs)
    return _real_subprocess.check_output(*args, **kwargs)

def _blocked_shell_fn(*args, **kwargs):
    raise PermissionError('Fungsi shell subprocess diblokir demi keamanan.')

_safe_subprocess = types.ModuleType('subprocess')
for _k, _v in vars(_real_subprocess).items():
    setattr(_safe_subprocess, _k, _v)
_safe_subprocess.Popen = _SafePopen
_safe_subprocess.run = _safe_run
_safe_subprocess.call = _safe_call
_safe_subprocess.check_call = _safe_check_call
_safe_subprocess.check_output = _safe_check_output
_safe_subprocess.getoutput = _blocked_shell_fn
_safe_subprocess.getstatusoutput = _blocked_shell_fn

def _blocked_rmtree(*args, **kwargs):
    raise PermissionError('shutil.rmtree diblokir demi keamanan.')

_safe_shutil = types.ModuleType('shutil')
for _k, _v in vars(_real_shutil).items():
    setattr(_safe_shutil, _k, _v)
_safe_shutil.rmtree = _blocked_rmtree

_WORK_ROOT = os.path.realpath(os.getcwd())
_TMP_ROOT = os.path.realpath(tempfile.gettempdir())
_orig_os_remove = os.remove
_orig_os_unlink = os.unlink

def _is_confined_temp(p):
    try:
        rp = os.path.realpath(os.fspath(p))
    except Exception:
        return False
    return rp.startswith(_WORK_ROOT + os.sep) or rp.startswith(_TMP_ROOT + os.sep)

def _safe_remove(path_arg, *args, **kwargs):
    if not _is_confined_temp(path_arg):
        raise PermissionError('os.remove hanya diizinkan pada file sementara di folder kerja.')
    return _orig_os_remove(path_arg, *args, **kwargs)

def _safe_unlink(path_arg, *args, **kwargs):
    if not _is_confined_temp(path_arg):
        raise PermissionError('os.unlink hanya diizinkan pada file sementara di folder kerja.')
    return _orig_os_unlink(path_arg, *args, **kwargs)

def _blocked_os_exec(*args, **kwargs):
    raise PermissionError('os.system/os.popen diblokir demi keamanan.')

os.remove = _safe_remove
os.unlink = _safe_unlink
os.system = _blocked_os_exec
if hasattr(os, 'popen'):
    os.popen = _blocked_os_exec

sys.modules['subprocess'] = _safe_subprocess
sys.modules['shutil'] = _safe_shutil

BLOCKED = {'socket', 'http', 'urllib', 'ftplib', 'smtplib', 'telnetlib', 'pty'}
def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    root = name.split('.')[0]
    if root in BLOCKED:
        raise ImportError(f'Modul "{name}" diblokir demi keamanan.')
    if root == 'subprocess':
        return _safe_subprocess
    if root == 'shutil':
        return _safe_shutil
    return _orig_import(name, globals, locals, fromlist, level)
builtins.__import__ = _safe_import

sys.path.insert(0, os.path.dirname(entry_abs))
spec = importlib.util.spec_from_file_location('user_render_script', entry_abs)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

meta = getattr(mod, 'META', getattr(mod, 'meta', {}))
if not isinstance(meta, dict):
    meta = {}
else:
    meta = dict(meta)

if not meta.get('width') and isinstance(getattr(mod, 'W', getattr(mod, 'WIDTH', None)), (int, float)):
    meta['width'] = int(getattr(mod, 'W', getattr(mod, 'WIDTH', None)))
if not meta.get('height') and isinstance(getattr(mod, 'H', getattr(mod, 'HEIGHT', None)), (int, float)):
    meta['height'] = int(getattr(mod, 'H', getattr(mod, 'HEIGHT', None)))
if not meta.get('defaultFps') and isinstance(getattr(mod, 'FPS', None), (int, float)):
    meta['defaultFps'] = int(getattr(mod, 'FPS'))
if not meta.get('defaultDuration') and isinstance(getattr(mod, 'DURATION', None), (int, float)):
    meta['defaultDuration'] = float(getattr(mod, 'DURATION'))

draw_fn = getattr(mod, 'draw', None)
frame_fn = getattr(mod, 'frame', getattr(mod, 'render_frame', None))
if not callable(draw_fn) and not callable(frame_fn):
    with open(entry_abs, 'r', encoding='utf-8') as f:
        src = f.read()
    if 'OUTPUT_PATH' in src or '@legacy' in src or meta.get('legacy'):
        if mode == 'dry-run':
            print(json.dumps({'ok': True, 'legacyMode': True, 'pyMode': 'legacy', 'meta': meta}))
            sys.exit(0)
    if '--width' in src and '--height' in src:
        if mode == 'dry-run':
            print(json.dumps({'ok': True, 'legacyMode': False, 'pyMode': 'cli-raw', 'meta': meta}))
            sys.exit(0)
    if mode == 'dry-run':
        print(json.dumps({'ok': False, 'error': 'Skrip Python harus mendefinisikan fungsi draw(img, draw, t, frame, cfg), frame(t), atau mendukung CLI --width --height --fps --duration.'}))
        sys.exit(0)
    raise RuntimeError('Fungsi draw() atau frame() tidak ditemukan.')

try:
    from PIL import Image, ImageDraw, ImageFont
except Exception as e:
    msg = 'Library Pillow (PIL) belum terpasang. Di Termux jalankan: pkg install python libjpeg-turbo && pip install pillow'
    if mode == 'dry-run':
        print(json.dumps({'ok': False, 'error': msg}))
        sys.exit(0)
    sys.stderr.write(msg + '\\n')
    sys.exit(1)

try:
    import numpy as _np
except Exception:
    _np = None

cfg = {
    'width': width,
    'height': height,
    'fps': fps,
    'duration': duration,
    'totalFrames': total_frames,
    'assetsDir': assets_dir,
}

setup_fn = getattr(mod, 'setup', None)
if callable(setup_fn):
    setup_fn(cfg)

def _count_pos_args(fn):
    try:
        sig = inspect.signature(fn)
        return sum(
            1 for p in sig.parameters.values()
            if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        )
    except Exception:
        return 5

_draw_arity = _count_pos_args(draw_fn) if callable(draw_fn) else 0
_frame_arity = _count_pos_args(frame_fn) if callable(frame_fn) else 0
_py_mode_label = 'pillow' if callable(draw_fn) else 'frame-fn'

def _normalize_array(res):
    arr = _np.asarray(res)
    if arr.dtype.kind == 'f':
        arr = (_np.clip(arr, 0.0, 1.0) * 255.0).astype(_np.uint8)
    elif arr.dtype != _np.uint8:
        arr = _np.clip(arr, 0, 255).astype(_np.uint8)
    if arr.ndim == 2:
        arr = _np.stack([arr, arr, arr], axis=2)
    return arr

def _to_rgba_image(res):
    if isinstance(res, Image.Image):
        im = res.convert('RGBA')
    elif _np is not None and hasattr(res, 'shape') and hasattr(res, 'dtype'):
        arr = _normalize_array(res)
        if arr.ndim == 3 and arr.shape[2] == 4:
            im = Image.fromarray(arr, 'RGBA')
        elif arr.ndim == 3 and arr.shape[2] == 3:
            im = Image.fromarray(arr, 'RGB').convert('RGBA')
        else:
            im = Image.fromarray(arr).convert('RGBA')
    else:
        raise TypeError('Fungsi render harus mengembalikan PIL.Image atau numpy array RGB/RGBA.')
    if im.size != (width, height):
        im = im.resize((width, height), Image.BILINEAR)
    return im

def _to_rgba_bytes(res):
    if _np is not None and hasattr(res, 'shape') and hasattr(res, 'dtype') and not isinstance(res, Image.Image):
        arr = _normalize_array(res)
        if arr.ndim == 3 and arr.shape[0] == height and arr.shape[1] == width:
            if arr.shape[2] == 4:
                return _np.ascontiguousarray(arr).tobytes()
            if arr.shape[2] == 3:
                rgba = _np.empty((height, width, 4), dtype=_np.uint8)
                rgba[..., :3] = arr
                rgba[..., 3] = 255
                return rgba.tobytes()
    return _to_rgba_image(res).tobytes()

def _invoke_script(frame_idx, t_val):
    if callable(draw_fn):
        if _draw_arity <= 3:
            res = draw_fn(t_val, frame_idx, cfg)
            return res
        img = Image.new('RGBA', (width, height), (0, 0, 0, 255))
        d = ImageDraw.Draw(img)
        res = draw_fn(img, d, t_val, frame_idx, cfg)
        return res if res is not None else img
    if _frame_arity >= 2:
        return frame_fn(t_val, cfg)
    return frame_fn(t_val)

def render_one_image(frame_idx, t_val):
    return _to_rgba_image(_invoke_script(frame_idx, t_val))

def render_one_bytes(frame_idx, t_val):
    return _to_rgba_bytes(_invoke_script(frame_idx, t_val))

if mode == 'dry-run':
    test_frames = sorted(set([0, total_frames // 2, max(0, total_frames - 1)]))
    all_blank = True
    sample_times = []
    for f_idx in test_frames:
        tf0 = time.perf_counter()
        im = render_one_image(f_idx, f_idx / fps)
        sample_times.append((time.perf_counter() - tf0) * 1000.0)
        extrema = im.getextrema()
        if any(lo != hi for (lo, hi) in extrema):
            all_blank = False
    avg_sample = sum(sample_times) / max(1, len(sample_times))
    if avg_sample >= 80.0:
        ms_per_frame = avg_sample
    else:
        bench_n = min(8, max(3, total_frames))
        t0 = time.perf_counter()
        for i in range(bench_n):
            f_idx = min(total_frames - 1, i)
            _ = render_one_bytes(f_idx, f_idx / fps)
        ms_per_frame = (time.perf_counter() - t0) * 1000.0 / bench_n
    print(json.dumps({
        'ok': True,
        'legacyMode': False,
        'pyMode': _py_mode_label,
        'meta': meta,
        'isBlank': all_blank,
        'msPerFrame': round(ms_per_frame, 2),
    }))
    sys.exit(0)

if mode == 'single-frame':
    f_idx = max(0, min(total_frames - 1, int(task.get('targetFrame', 0))))
    t_val = float(task.get('targetTime', f_idx / fps))
    im = render_one_image(f_idx, t_val)
    im.save(sys.stdout.buffer, format='PNG')
    sys.stdout.buffer.flush()
    sys.exit(0)

if mode == 'stream-frames':
    start_f = max(0, int(task.get('startFrame', 0)))
    end_f = min(total_frames - 1, int(task.get('endFrame', total_frames - 1)))
    total_cnt = max(1, end_f - start_f + 1)
    t_start = time.time()
    for f_idx in range(start_f, end_f + 1):
        raw = render_one_bytes(f_idx, f_idx / fps)
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()
        done = f_idx - start_f + 1
        if done == 1 or done % 5 == 0 or f_idx == end_f:
            elapsed = max(0.01, time.time() - t_start)
            rfps = round(done / elapsed, 1)
            sys.stderr.write('__RS_PROGRESS__:' + json.dumps({'frame': done, 'total': total_cnt, 'renderFps': rfps}) + '\\n')
            sys.stderr.flush()
    sys.exit(0)
`;

function spawnPythonHarness(task, workDir, pyCmd) {
  fs.mkdirSync(workDir, { recursive: true });
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const taskFile = path.join(workDir, `py_task_${suffix}.json`);
  const runnerFile = path.join(workDir, `py_runner_${suffix}.py`);
  fs.writeFileSync(taskFile, JSON.stringify(task), 'utf8');
  fs.writeFileSync(runnerFile, PY_PILLOW_HARNESS, 'utf8');

  const child = spawn(pyCmd, [runnerFile, taskFile], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || workDir,
      PYTHONUNBUFFERED: '1',
    },
  });

  const cleanup = () => {
    try { fs.rmSync(taskFile, { force: true }); } catch (_) {}
    try { fs.rmSync(runnerFile, { force: true }); } catch (_) {}
  };

  return { child, cleanup };
}

async function dryRunPython(script, { width, height, fps, duration }) {
  const pyEnv = await checkPythonSupport();
  if (!pyEnv.available) {
    throw new Error(pyEnv.error);
  }

  return new Promise((resolve, reject) => {
    const { child, cleanup } = spawnPythonHarness({
      mode: 'dry-run',
      entryAbs: script.entryAbs,
      assetsDir: script.assetsDir,
      width,
      height,
      fps,
      duration,
    }, config.dirs.tmp, pyEnv.command);

    const out = [];
    const err = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      cleanup();
      reject(new Error('Dry-run skrip Python melebihi batas waktu.'));
    }, config.analyzeTimeoutMs);

    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      const outStr = Buffer.concat(out).toString('utf8').trim();
      const errStr = Buffer.concat(err).toString('utf8').trim();
      try {
        const parsed = JSON.parse(outStr);
        resolve(parsed);
      } catch (_) {
        const lastJsonLine = outStr.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
        if (lastJsonLine) {
          try {
            return resolve(JSON.parse(lastJsonLine));
          } catch (_) {}
        }
        reject(new Error(errStr || outStr || `Python dry-run berhenti dengan kode ${code}`));
      }
    });
  });
}

async function renderPythonSingleFrame(script, { width, height, fps, duration, targetFrame, targetTime }) {
  const pyEnv = await checkPythonSupport();
  if (!pyEnv.available) throw new Error(pyEnv.error);
  if (!pyEnv.pillow) {
    throw new Error('Preview frame Python membutuhkan Pillow. Jalankan: pip install pillow');
  }

  return new Promise((resolve, reject) => {
    const { child, cleanup } = spawnPythonHarness({
      mode: 'single-frame',
      entryAbs: script.entryAbs,
      assetsDir: script.assetsDir,
      width,
      height,
      fps,
      duration,
      targetFrame,
      targetTime,
    }, config.dirs.tmp, pyEnv.command);

    const out = [];
    const err = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      cleanup();
      reject(new Error('Preview frame Python melebihi batas waktu.'));
    }, config.previewTimeoutMs);

    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (code !== 0) {
        return reject(new Error(Buffer.concat(err).toString('utf8').trim() || `Python keluar dengan kode ${code}`));
      }
      resolve(Buffer.concat(out));
    });
  });
}

async function renderPythonVideo({
  script,
  width,
  height,
  fps,
  duration,
  startFrame = 0,
  endFrame = null,
  crf = 23,
  preset = 'veryfast',
  bitrateKbps = null,
  outputPath,
  audioPath = null,
  audioInfo = null,
  audioOptions = {},
  workDir,
  logPath,
  timeoutMs = config.renderTimeoutMs,
  onProgress,
  onLog,
  registerProcess,
}) {
  const pyEnv = await checkPythonSupport();
  if (!pyEnv.available) throw new Error(pyEnv.error);

  const src = fs.readFileSync(script.entryAbs, 'utf8');
  const usesCliRaw = !/\bdef\s+draw\s*\(/.test(src) && src.includes('--width') && src.includes('--height');

  const totalScriptFrames = Math.max(1, Math.round(duration * fps));
  const finalEndFrame = endFrame !== null ? endFrame : (totalScriptFrames - 1);
  const clipDuration = Math.max(0.1, (finalEndFrame - startFrame + 1) / fps);

  const runOnce = async (useAudioPath, useAudioInfo) => {
    const ffArgs = ffmpeg.buildFfmpegArgs({
      width,
      height,
      fps,
      duration: clipDuration,
      crf,
      preset,
      bitrateKbps,
      outputPath,
      audioPath: useAudioPath,
      audioInfo: useAudioInfo,
      audioOptions,
    });

    const { proc: ffProc, donePromise: ffDone } = ffmpeg.spawnFfmpegProcess({
      args: ffArgs,
      logPath,
      onLog,
    });

    let pyProc;
    let cleanup = () => {};
    if (usesCliRaw) {
      pyProc = spawn(
        pyEnv.command,
        [
          script.entryAbs,
          '--width', String(width),
          '--height', String(height),
          '--fps', String(fps),
          '--duration', String(clipDuration),
        ],
        {
          cwd: path.dirname(script.entryAbs),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH || '', HOME: process.env.HOME || workDir, PYTHONUNBUFFERED: '1' },
        }
      );
    } else {
      const spawned = spawnPythonHarness({
        mode: 'stream-frames',
        entryAbs: script.entryAbs,
        assetsDir: script.assetsDir,
        width,
        height,
        fps,
        duration,
        startFrame,
        endFrame: finalEndFrame,
      }, workDir, pyEnv.command);
      pyProc = spawned.child;
      cleanup = spawned.cleanup;
    }

    if (registerProcess) registerProcess({ workerProc: pyProc, ffProc });

    let cancelled = false;
    let timedOut = false;
    let pyStderr = '';

    const timer = setTimeout(() => {
      timedOut = true;
      try { pyProc.kill('SIGKILL'); } catch (_) {}
      try { ffProc.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);

    pyProc.stdout.pipe(ffProc.stdin);
    pyProc.stdout.on('error', () => {});
    ffProc.stdin.on('error', () => {});

    pyProc.stderr.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split(/[\r\n]+/);
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith('__RS_PROGRESS__:')) {
          try {
            const p = JSON.parse(line.slice('__RS_PROGRESS__:'.length));
            if (onProgress) onProgress(p);
          } catch (_) {}
        } else {
          pyStderr += line + '\n';
          if (onLog) onLog(line);
          if (logPath) {
            try { fs.appendFileSync(logPath, `[Python] ${line}\n`); } catch (_) {}
          }
        }
      }
    });

    const pyDone = new Promise((resolve, reject) => {
      pyProc.on('error', (err) => reject(new Error(`Gagal menjalankan Python: ${err.message}`)));
      pyProc.on('close', (code, signal) => {
        cleanup();
        if (timedOut) return reject(new Error('Render Python melebihi batas waktu.'));
        if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          cancelled = true;
          return reject(new Error('Proses render dibatalkan.'));
        }
        if (code !== 0) return reject(new Error(pyStderr.trim() || `Python berhenti dengan kode ${code}`));
        resolve();
      });
    });

    try {
      await Promise.all([pyDone, ffDone]);
    } catch (err) {
      try { pyProc.kill('SIGKILL'); } catch (_) {}
      try { ffProc.kill('SIGKILL'); } catch (_) {}
      err.cancelled = cancelled;
      throw err;
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  };

  try {
    await runOnce(audioPath, audioInfo);
    return { audioFallback: false };
  } catch (err) {
    if (audioPath && !err.cancelled && !/dibatalkan/i.test(err.message)) {
      const warnMsg = `Gagal menggabungkan audio (${err.message}). Mengulangi render tanpa audio...`;
      if (onLog) onLog(warnMsg);
      try { fs.rmSync(outputPath, { force: true }); } catch (_) {}
      await runOnce(null, null);
      return { audioFallback: true, warning: warnMsg };
    }
    throw err;
  }
}

async function renderPythonLegacy({
  script,
  width,
  height,
  fps,
  duration,
  outputPath,
  audioPath = null,
  audioInfo = null,
  audioOptions = {},
  workDir,
  logPath,
  timeoutMs = config.renderTimeoutMs,
  onLog,
  registerProcess,
}) {
  const pyEnv = await checkPythonSupport();
  if (!pyEnv.available) throw new Error(pyEnv.error);

  const rawLegacyOut = path.join(workDir, 'legacy_raw.mp4');
  const child = spawn(pyEnv.command, [script.entryAbs], {
    cwd: path.dirname(script.entryAbs),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || workDir,
      OUTPUT_PATH: rawLegacyOut,
      WIDTH: String(width),
      HEIGHT: String(height),
      FPS: String(fps),
      DURATION: String(duration),
      ASSETS_DIR: script.assetsDir,
    },
  });

  if (registerProcess) registerProcess({ workerProc: child });

  let stderrBuf = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch (_) {}
  }, timeoutMs);

  child.stdout.on('data', (c) => {
    if (onLog) onLog(c.toString('utf8').trim());
    if (logPath) try { fs.appendFileSync(logPath, c); } catch (_) {}
  });
  child.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
    if (onLog) onLog(c.toString('utf8').trim());
    if (logPath) try { fs.appendFileSync(logPath, c); } catch (_) {}
  });

  await new Promise((resolve, reject) => {
    child.on('error', (err) => reject(err));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Skrip Python Mode Legacy melebihi batas waktu.'));
      if (signal === 'SIGTERM' || signal === 'SIGKILL') return reject(new Error('Proses render dibatalkan.'));
      if (code !== 0) return reject(new Error(stderrBuf.trim() || `Python Legacy keluar kode ${code}`));
      resolve();
    });
  });

  if (!fs.existsSync(rawLegacyOut)) {
    throw new Error('Skrip Mode Legacy Python tidak menghasilkan file di OUTPUT_PATH.');
  }

  const muxRes = await ffmpeg.muxAudioIntoLegacyVideo({
    rawVideoPath: rawLegacyOut,
    outputPath,
    duration,
    audioPath,
    audioInfo,
    audioOptions,
    logPath,
  });

  return { audioFallback: muxRes.fallbackNoAudio, warning: muxRes.warning || null };
}

module.exports = {
  checkPythonSupport,
  dryRunPython,
  renderPythonSingleFrame,
  renderPythonVideo,
  renderPythonLegacy,
};
