// gpu-command.mjs: does a command load the graphics card? Answered from the command's words and, for a Python script, from the
// script's own text and the local modules it imports directly. Used by the resource gate (hooks/lib/resource-gate.mjs) so a
// matching command is queued as a GPU job, and meant for `resource-queue.mjs run` later.
//
// Rules:
//   - evidence on the command: an explicit device flag (`--device cuda`, `--gpus`, `-ngl 99`), a well-known GPU tool (ollama run,
//     llama-server, vllm serve, torchrun, ...), an encoder flag (nvenc, a cuda hardware decoder), `python -c` code that uses the card;
//   - a Python script (`python x.py`, `py`, `python -m pkg.mod`, `uv run`, `conda run`, a venv's python): the script's text and the
//     local modules it imports directly are read, with hard limits (file count, bytes, a few ms, regular files only). A script that
//     only asks whether a card exists is not enough; moving a model or tensors to it is;
//   - off switches (never a GPU job): an explicit CPU device flag, CUDA_VISIBLE_DEVICES set to empty or -1 on the command;
//   - never a match: `pip install`, editors, nvidia-smi, `--help`, `--version`, and reading or searching a script (cat, grep, ...);
//   - any error means "not known", never a throw.
// Pure apart from the file reads, which go through `deps` (read, stat) so tests can use a pretend file system.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

// The bound on reading a script and its modules: files (the script counts), bytes per file and together, milliseconds. LIMITS is for the
// hook (about 25 ms to spare); RUN_LIMITS is for the queue's own `run` command, which has more room. Pass `opts.limits` to change any of them.
export const LIMITS = Object.freeze({ files: 12, fileBytes: 256 * 1024, totalBytes: 1024 * 1024, ms: 25 });
export const RUN_LIMITS = Object.freeze({ files: 60, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024, ms: 400 });

/** Git Bash writes C:/x as /c/x; on Windows that is the drive path (elsewhere the word is left as it is). */
export function winPath(p, platform = process.platform) {
  const s = String(p);
  return platform === 'win32' && /^\/[a-zA-Z](?:\/|$)/.test(s) ? `${s[1].toUpperCase()}:${s.slice(2) || '/'}` : s;
}

/**
 * Windows only: a network share (`//host/share`, `\\host\share`) or a drive that is not a local fixed disk is never touched by a file call:
 * a dead share stalls a synchronous call for about 20 s and a hook cannot cut it short. The same rule as the queue page's project finder
 * (queue-app/outside.mjs). A drive whose type is not known is left alone too, except the system drive; `driveKind(letter)` ('fixed' | 'other' |
 * undefined) lets a caller that knows the types allow more drives. Nothing here can wait for the answer: a hook starts fresh every time.
 */
export function offDisk(p, { platform = process.platform, driveKind = null, systemDrive = process.env.SystemDrive || 'C:' } = {}) {
  if (platform !== 'win32') return false;
  const s = String(p ?? '').replace(/\\/g, '/');
  if (s.startsWith('//')) return true;
  // A rooted path with no drive letter (`/data/x.py`) is on the drive the process runs from, which may be a share.
  const d = (/^([A-Za-z]):/.exec(s)?.[1] ?? (s.startsWith('/') ? /^([A-Za-z]):/.exec(process.cwd())?.[1] ?? systemDrive : ''))[0]?.toLowerCase();
  if (!d) return false;
  const k = typeof driveKind === 'function' ? driveKind(d) : undefined;
  return k === 'fixed' ? false : !(k === undefined && d === String(systemDrive).slice(0, 1).toLowerCase());
}

/**
 * Windows only: true when the place is KNOWN not to be a local disk: a share in any spelling, or a drive letter that `driveKind` answers 'other' for
 * (a fresh saved list that does not name it). A drive nothing is known about (no list, an old or broken one) is false: the caller may look at it.
 * offDisk is the stricter question (unknown non-system drives count as off); this is the one for a place that was read before the saved list existed.
 */
export function knownOffDisk(p, { platform = process.platform, driveKind = null } = {}) {
  if (platform !== 'win32') return false;
  const s = String(p ?? '').replace(/\\/g, '/');
  if (s.startsWith('//')) return true;
  const d = (/^([A-Za-z]):/.exec(s)?.[1] ?? (s.startsWith('/') ? /^([A-Za-z]):/.exec(process.cwd())?.[1] ?? '' : ''))[0]?.toLowerCase();
  return !!d && typeof driveKind === 'function' && driveKind(d) === 'other';
}

// The fixed drives of this machine, saved by the queue (`run`, lib/gpu-ask.mjs) in its state folder so the hook, which cannot ask Windows
// itself without a slow call, may read a script on D:. A drive that is not listed (or a file that is old or unreadable) stays skipped.
export const DRIVE_KINDS_FILE = 'drive-kinds.json';
export const DRIVE_KINDS_TRUST_MS = 12 * 60 * 60 * 1000;
/** The queue's state folder, the same as ci-budget.mjs budgetDir (that file is too big to load in a hook). */
export const queueStateDir = (env = process.env) => env.CI_BUDGET_DIR || join(env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude'), 'agent-companion', 'ci-budget');
/** `driveKind` from the saved file: 'fixed' for a listed drive; 'other' for any other drive (not the system drive) while the list is fresh; undefined when nothing is known (no list, old or unreadable) and for the system drive. Reads the file once, on the first question. offDisk treats 'other' and undefined alike for a non-system drive, so its answers do not change. */
export function savedDriveKinds(dir, { read = (f) => readFileSync(f, 'utf8'), now = Date.now, systemDrive = process.env.SystemDrive || 'C:' } = {}) {
  let fixed = null;
  let fresh = false;
  return (letter) => {
    if (fixed === null) {
      fixed = new Set();
      try {
        const j = JSON.parse(read(join(dir, DRIVE_KINDS_FILE)));
        if (Array.isArray(j?.fixed) && Math.abs(now() - Number(j.at)) < DRIVE_KINDS_TRUST_MS) { fresh = true; for (const l of j.fixed) fixed.add(String(l).toLowerCase()); }
      } catch { /* none saved: nothing is known */ }
    }
    const l = String(letter).toLowerCase();
    return fixed.has(l) ? 'fixed' : fresh && l !== String(systemDrive).slice(0, 1).toLowerCase() ? 'other' : undefined;
  };
}

const baseName = (w) => String(w ?? '').replace(/\\/g, '/').split('/').pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
const isFlag = (w) => /^-/.test(String(w));
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

// Commands that never run a GPU job: they read, search, edit, install, or only look at the card.
const NOT_A_RUN = new Set([
  'echo', 'printf', 'cat', 'bat', 'type', 'less', 'more', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk', 'diff', 'cmp',
  'ls', 'dir', 'find', 'fd', 'tree', 'stat', 'file', 'cp', 'mv', 'rm', 'mkdir', 'touch', 'tee', 'sort', 'uniq', 'cut', 'xargs-echo', 'which', 'where', 'man',
  'git', 'gh', 'code', 'cursor', 'vim', 'vi', 'nvim', 'nano', 'emacs', 'notepad', 'notepad++', 'subl', 'edit', 'idea', 'pycharm', 'open', 'explorer', 'start-process',
  'nvidia-smi', 'nvcc', 'gpustat', 'nvtop', 'pip', 'pip3', 'pipx', 'pip-compile', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'winget', 'choco', 'scoop', 'apt', 'apt-get', 'brew',
  'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'write-host', 'write-output', 'set-content', 'out-file', 'test-path', 'get-item', 'cd', 'pwd',
]);
const NOT_A_MODULE = new Set(['pip', 'ensurepip', 'venv', 'virtualenv', 'py_compile', 'compileall', 'pydoc', 'black', 'ruff', 'flake8', 'mypy', 'pylint', 'isort', 'json.tool', 'http.server', 'site', 'sysconfig', 'idlelib']);
const RUNNERS = new Set(['uv', 'poetry', 'pipenv', 'pdm', 'hatch', 'rye', 'conda', 'mamba', 'micromamba']);
const RUNNER_VALUE_FLAGS = new Set(['-n', '--name', '-p', '--prefix', '--python', '--with', '--with-requirements', '--with-editable', '--project', '--directory', '--env-file', '--extra', '--group', '--index', '--index-url', '-w', '-C', '--cwd']);
const PY_VALUE_FLAGS = new Set(['-X', '-W', '--check-hash-based-pycs']);
const isPython = (b) => /^(?:python(?:\d+(?:\.\d+)*)?w?|py|pypy3?)$/.test(b);

// Tools that load the card by default, with the sub-word that makes them run (null = any use).
const TOOLS = new Map([
  ['ollama', new Set(['run'])], ['llama-cli', null], ['llama-bench', null], ['llama-embedding', null],
  ['vllm', new Set(['bench'])], ['invokeai', null],
  ['torchrun', null], ['deepspeed', null], ['accelerate', new Set(['launch'])], ['hashcat', null], ['colmap', new Set(['feature_extractor', 'exhaustive_matcher', 'patch_match_stereo', 'automatic_reconstructor', 'mapper'])],
  ['ns-train', null], ['whisper', null], ['faster-whisper', null], ['whisperx', null], ['yolo', new Set(['train', 'predict', 'val', 'track', 'export', 'benchmark'])],
]);
// Servers are not jobs: one that can use the card would hold the one gpu slot for as long as it runs and block every GPU job, and it would
// not start while another program uses the card. The gate leaves them as they were; the queue sees their card use as an outside program.
export const SERVER_OFF = 'a server, not a job';
const SERVER_TOOLS = new Map([
  ['ollama', new Set(['serve'])], ['llama-server', null], ['llama-cpp-server', null], ['vllm', new Set(['serve'])], ['text-generation-launcher', null],
  ['comfyui', null], ['invokeai-web', null], ['webui', null], ['webui-user', null], ['sd-webui', null], ['stable-diffusion-webui', null],
]);
const SERVER_MODULES = [/(?:^|\.)api_server$/, /^llama_cpp\.server$/, /^vllm\.entrypoints\./];
// A Python script whose own text starts a web server.
const SERVER_TEXT = [
  /\buvicorn\.(?:run|Server)\(/, /(?:demo|interface|iface|blocks|app|ui)\w{0,60}\s*(?:\.queue\([^)]{0,400}\))?\.launch\(/i, /\bapp\.run\(/, /\bserve_forever\(/, /\bweb\.run_app\(/, /\bwebsockets\.(?:\w+\.)*serve\(/, /\bhypercorn\b[^\n]*\bserve\(/, /\bwaitress\.serve\(/,
];
const SERVER = '\u0000server';
// `python -m <module>`: modules that load the card by default (a prefix match on the dotted name).
const GPU_MODULES = ['torch.distributed.run', 'torch.distributed.launch', 'accelerate.commands.launch', 'deepspeed', 'whisper', 'faster_whisper', 'sglang', 'unsloth', 'axolotl', 'trl', 'comfy'];

const CUDA_WORD = /^(?:cuda|gpu)(?::\d+)?$/i;
const FALSE_WORD = /^(?:0|no|none|false|off|-1|cpu)?$/i;
const NVENC_WORD = /^(?:[a-z0-9]+_nvenc|nvenc(?:_[a-z0-9]+)?|--enable-nvenc|--nvenc)$/i;
const HELP_WORD = /^(?:--help|-h|-\?|--version|-V|-version|--usage)$/;

/** True when the command's own words set CUDA_VISIBLE_DEVICES to empty or -1 (the assignment may sit in front of the command, also after `env`). */
function cudaEnvOff(raw) {
  for (const w of raw) {
    const m = ASSIGN.exec(w);
    if (m && m[1] === 'CUDA_VISIBLE_DEVICES') return /^\s*(?:-1)?\s*$/.test(m[2]);
  }
  return false;
}
function cudaEnvOn(raw) {
  for (const w of raw) {
    const m = ASSIGN.exec(w);
    if (m && m[1] === 'CUDA_VISIBLE_DEVICES') return !/^\s*(?:-1)?\s*$/.test(m[2]);
  }
  return false;
}

/**
 * A shell line that sets CUDA_VISIBLE_DEVICES to empty or -1 for the rest of the session (export, set, setx, `$env:`). A prefix
 * assignment on the command itself is read from that command's own words; this reads the standing forms in an earlier step.
 */
export function gpuOffInText(command) {
  const s = String(command ?? '');
  if (!s.includes('CUDA_VISIBLE_DEVICES')) return false;
  for (const m of s.matchAll(/(?:\$env:|\bexport\s+|\bset\s+)CUDA_VISIBLE_DEVICES\s*=\s*([^\s;&|)]*)|\bsetx\s+CUDA_VISIBLE_DEVICES\s+([^\s;&|)]*)/gi)) {
    const v = String(m[1] ?? m[2] ?? '').replace(/^['"]|['"]$/g, '');
    if (v === '' || v === '-1' || v.toLowerCase() === '$null') return true;
  }
  return false;
}

/** An explicit CPU choice anywhere in the arguments. */
function cpuFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const eq = /^(--?[A-Za-z][\w-]*)=(.*)$/.exec(a);
    const name = (eq ? eq[1] : a).replace(/^-+/, '').replace(/_/g, '-').toLowerCase();
    const val = eq ? eq[2] : args[i + 1];
    if (['cpu', 'no-cuda', 'use-cpu', 'no-gpu', 'cpu-only', 'cpu-mode'].includes(name) && !(eq && /^(?:false|0|no)$/i.test(eq[2]))) return true;
    if (['device', 'accelerator', 'devices', 'compute-type', 'cycles-device'].includes(name) && /^cpu$/i.test(String(val ?? ''))) return true;
    if (['gpus', 'gpu', 'n-gpu-layers', 'ngl', 'num-gpus'].includes(name) && val !== undefined && /^(?:0|none|false|off|no)$/i.test(val)) return true;
  }
  return false;
}

/** An explicit request for the card in the arguments. Returns a plain reason or ''. */
function deviceFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const eq = /^(--?[A-Za-z][\w:-]*)=(.*)$/.exec(a);
    const flag = eq ? eq[1] : a;
    const name = flag.replace(/^-+/, '').replace(/_/g, '-').toLowerCase();
    const val = eq ? eq[2] : args[i + 1];
    const v = val === undefined || (!eq && isFlag(val) && !/^-?\d+$/.test(val)) ? undefined : val;
    if (NVENC_WORD.test(a) || (eq && NVENC_WORD.test(eq[2]))) return 'an NVENC encoder (hardware video encoding on the card)';
    if (name === 'device' || name === 'accelerator' || name === 'cycles-device') { if (v !== undefined && /^(?:cuda|gpu|optix|hip|oneapi)(?::\d+)?$/i.test(v)) return eq ? a : `${flag} ${v}`; continue; }
    if (name === 'gpus' || name === 'gpu' || name === 'num-gpus') { if (v === undefined) { if (name === 'gpu') return '--gpu'; continue; } if (!FALSE_WORD.test(v)) return `${flag} ${v}`; continue; }
    if (name === 'use-gpu' || name === 'use-cuda' || name === 'cuda') { if (v === undefined || /^(?:true|1|yes)$/i.test(v)) return flag; continue; }
    if (name === 'n-gpu-layers' || name === 'ngl' || name === 'gpu-layers') { if (v !== undefined && /^(?:-1|[1-9]\d*|all)$/i.test(v)) return `${flag} ${v}`; continue; }
    if (name === 'hwaccel' || name === 'hwaccel-output-format') { if (v !== undefined && /^(?:cuda|cuvid|nvdec)$/i.test(v)) return `${flag} ${v}`; continue; }
    if (/^(?:c|vcodec|codec)(?::v)?$/.test(name) && v !== undefined && NVENC_WORD.test(v)) return `${flag} ${v}`;
    if (name === 'enable-nvenc' || name === 'nvenc') return flag;
    if (/^(?:c:v|vcodec|codec:v)$/.test(name) && v !== undefined && /_cuvid$/i.test(v)) return `${flag} ${v}`;
    if (name === 'vf' || name === 'filter-complex') { if (v !== undefined && /(?:scale|hwupload|yadif|overlay)_cuda/.test(v)) return `${flag} with a cuda filter`; }
  }
  return '';
}

// ---------------------------------------------------------------- script text

const MOVE_DIRECT = [
  /\.cuda\(/, /\.to\(\s*(?:device\s*=\s*)?(?:torch\.device\(\s*)?['"]cuda/, /torch\.set_default_device\(\s*['"]cuda/, /device_map\s*=\s*['"](?:auto|cuda|balanced)/,
  /\bdevice\w*\s*=\s*['"](?:cuda|gpu)(?::\d+)?['"]\s*[,)]/, /torch\.cuda\.(?:Float|Half|Long|Int|Bool|Byte)Tensor/, /set_default_tensor_type\(\s*['"]torch\.cuda/,
  /tf\.device\(\s*['"]\/(?:GPU|gpu)/, /^\s*(?:import|from)\s+(?:cupy|pycuda|cudf|cuml|tensorrt)\b/m, /\bnumba\.cuda\b|@cuda\.jit|from\s+numba\s+import\s+[^\n]*\bcuda\b/,
  /\bload_in_(?:4|8)bit\s*=\s*True/, /CUDAExecutionProvider|TensorrtExecutionProvider/, /\bn_gpu_layers\s*=\s*(?:-1|[1-9]\d*)/, /\baccelerator\s*=\s*['"](?:gpu|cuda)/,
  /StandardGpuResources/, /\btorch_dtype\s*=\s*torch\.(?:float16|bfloat16)[^\n]*\bdevice/, /\.to\(\s*['"]cuda/, /\bautocast\(\s*(?:device_type\s*=\s*)?['"]cuda/,
];
// A device variable that is cuda when available; counts only together with a move to a device variable.
const DEVICE_IDIOM = /(?:\bdevice\w*\s*=\s*|torch\.device\()\s*\(?\s*['"]cuda(?::\d+)?['"]|['"]cuda(?::\d+)?['"]\s+if\s+[^\n]{0,80}cuda\.is_available/;
const MOVE_TO_VAR = /\.to\(\s*(?:device\s*=\s*)?[A-Za-z_][\w.]*\s*[,)]|\.cuda\(|device\s*=\s*[A-Za-z_]*device\b/;
const SCRIPT_OFF = /CUDA_VISIBLE_DEVICES['"\]\s]*(?:=|,)\s*['"](?:-1)?['"]/;

// Libraries that take the card by default without naming it. Each counts only with its own import in the same file, and not when the call
// itself picks the CPU (device="cpu") or a device the script chooses by variable (not known, so not a match).
const CPU_ARG = /\bdevice\s*=\s*['"]?(?:cpu|-1)['"]?\b/i;
const DEVICE_ARG = /\bdevice\s*=/;
function callsOf(src, name) {
  const out = [];
  // The argument text of each `name(...)` call, read by hand with a bound (a 100 KB run of "(" with no ")" stays cheap); nested brackets are counted.
  for (const m of src.matchAll(new RegExp(`(?:${name})\\(`, 'g'))) {
    if (out.length >= 50) break;
    const from = m.index + m[0].length;
    const end = Math.min(src.length, from + 4000);
    let depth = 0;
    for (let i = from; i < end; i += 1) {
      const c = src.charCodeAt(i);
      if (c === 40) depth += 1;
      else if (c === 41) { if (depth === 0) { out.push(src.slice(from, i)); break; } depth -= 1; }
    }
  }
  return out;
}
function defaultCardLibrary(src) {
  if (/\bimport\s+(?:[\w, \t]*,\s*)?whisper\b|\bfrom\s+whisper\s+import\b/.test(src)) {
    if (callsOf(src, '\\bload_model').some((a) => !DEVICE_ARG.test(a) || /device\s*=\s*['"](?:auto|cuda[^'"]*)['"]/.test(a))) return true;
  }
  if (/\bfrom\s+faster_whisper\s+import\b|\bimport\s+faster_whisper\b/.test(src)) {
    if (callsOf(src, '\\bWhisperModel').some((a) => !DEVICE_ARG.test(a) || /device\s*=\s*['"](?:auto|cuda[^'"]*)['"]/.test(a))) return true;
  }
  if (/\bfrom\s+ultralytics\s+import\b|\bimport\s+ultralytics\b/.test(src) && /\bYOLO\(|\bRTDETR\(|\bSAM\(/.test(src) && !CPU_ARG.test(src)) {
    if (/\.(?:train|predict|track|val)\(/.test(src)) return true;
  }
  if (/\bfrom\s+transformers\s+import\b[^\n]*\bpipeline\b|\btransformers\.pipeline\(/.test(src)) {
    if (callsOf(src, '\\bpipeline').some((a) => /\bdevice\s*=\s*(?:[1-9]\d*|0)\b/.test(a))) return true;
  }
  return false;
}

/** Does Python source text move a model or tensors to the card? Asking only whether a card exists does not count. */
export function textUsesCard(text) {
  const src = stripComments(text ?? '');
  if (SCRIPT_OFF.test(src)) return '';
  if (defaultCardLibrary(src)) return 'loads a library that takes the card by default';
  if (!/cuda|gpu|CUDA/i.test(src)) return '';
  for (const re of MOVE_DIRECT) if (re.test(src)) return 'moves a model or tensors to the card';
  if (DEVICE_IDIOM.test(src) && MOVE_TO_VAR.test(src)) return 'moves a model or tensors to the card';
  return '';
}

// ---------------------------------------------------------------- following a script's own modules

// Names that are never a local file worth reading (the standard library and the usual third-party packages): skipped without a probe.
const SKIP_MODULES = new Set(('os sys re json math time random hashlib argparse subprocess shutil tempfile pathlib typing collections itertools functools ' +
  'dataclasses logging warnings traceback glob io csv sqlite3 threading multiprocessing concurrent asyncio socket http urllib uuid datetime copy pickle struct ' +
  'statistics difflib string textwrap signal platform ctypes contextlib abc enum unittest numpy scipy pandas matplotlib torch torchaudio torchvision ' +
  'transformers soundfile librosa PIL cv2 requests yaml tqdm onnxruntime sklearn numba').split(' '));

/** Imports of a Python text: [{ level, mod, names }] for `import a.b as c, d` and `from .x import (y as z, w)`, also indented ones. */
function importStatements(text) {
  const out = [];
  const src = stripComments(text);
  for (const m of src.matchAll(/^[ \t]*(?:try:[ \t]*|else:[ \t]*)?import[ \t]+([^\n;#]+)/gm)) {
    for (const p of m[1].split(',')) { const n = p.trim().split(/\s+/)[0]; if (/^[\w.]+$/.test(n)) out.push({ level: 0, mod: n, names: [] }); }
  }
  for (const m of src.matchAll(/^[ \t]*(?:try:[ \t]*|else:[ \t]*)?from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n;#]+)/gm)) {
    const names = m[3].replace(/[()]/g, ' ').split(',').map((p) => p.trim().split(/\s+/)[0]).filter((n) => /^\w+$/.test(n));
    if (m[1].length || m[2]) out.push({ level: m[1].length, mod: m[2], names });
  }
  return out;
}

/** The string parts of the folder a `sys.path.insert(0, ...)` or `.append(...)` adds: ["rebuild", "voices"] for os.path.join(ROOT, "rebuild", "voices"). */
function sysPathParts(text) {
  const src = stripComments(text);
  const out = [];
  for (const m of src.matchAll(/\bsys\.path\.(?:insert|append)\(\s*(?:-?\d+\s*,\s*)?([^\n;]*)/g)) {
    let expr = m[1].replace(/;.*$/, '');
    const id = /^\s*([A-Za-z_]\w*)\s*\)?\s*(?:;.*)?$/.exec(expr);
    if (id) { const a = new RegExp(`^\\s*${id[1]}\\s*=\\s*([^\\n]*)`, 'm').exec(src); if (a) expr = a[1]; }
    const lits = [...expr.matchAll(/(['"])((?:(?!\1)[^\\\n])*)\1/g)].map((x) => x[2]).filter((s) => s !== '' && !/[*{}]/.test(s));
    if (lits.length) out.push(lits);
  }
  return out.slice(0, 8);
}

const DEF_RE = /^([ \t]*)(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/;
/** The body text of each `def` of a Python text, by name (bodies of the same name are joined): the lines indented deeper than the def line. */
function defBodies(text) {
  const lines = stripComments(text).split('\n');
  const out = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const m = DEF_RE.exec(lines[i]);
    if (!m) continue;
    const ind = m[1].length;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const l = lines[j];
      if (l.trim() !== '' && /^[ \t]*/.exec(l)[0].length <= ind) break;
      body.push(l);
    }
    out.set(m[2], `${out.get(m[2]) ?? ''}\n${body.join('\n')}`);
  }
  return out;
}

/** The names an import statement binds: { level, mod, bind } for `import a.b as c`, { level, mod, name, bind } for `from m import n as y`. */
function importBindings(text) {
  const out = [];
  const src = stripComments(text);
  for (const m of src.matchAll(/^[ \t]*(?:try:[ \t]*|else:[ \t]*)?import[ \t]+([^\n;#]+)/gm)) {
    for (const p of m[1].split(',')) {
      const w = p.trim().split(/\s+/);
      if (/^[\w.]+$/.test(w[0])) out.push({ level: 0, mod: w[0], bind: w[1] === 'as' && /^\w+$/.test(w[2] || '') ? w[2] : w[0] });
    }
  }
  for (const m of src.matchAll(/^[ \t]*(?:try:[ \t]*|else:[ \t]*)?from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n;#]+)/gm)) {
    for (const p of m[3].replace(/[()]/g, ' ').split(',')) {
      const w = p.trim().split(/\s+/);
      if (/^\w+$/.test(w[0]) && (m[1].length || m[2])) out.push({ level: m[1].length, mod: m[2], name: w[0], bind: w[1] === 'as' && /^\w+$/.test(w[2] || '') ? w[2] : w[0] });
    }
  }
  return out;
}

function realDeps() {
  return {
    read: (p) => readFileSync(p, 'utf8'),
    stat: (p) => { const s = statSync(p); return { isFile: s.isFile(), isDir: s.isDirectory(), size: s.size }; },
  };
}

const slash = (p) => String(p).replace(/\\/g, '/');

/**
 * A walk over a script and the local modules it imports, breadth first (direct imports before deeper ones), the way Python finds them:
 * the script's folder, folders added with sys.path.insert/append (tried against the script's folder, its parents up to the repository root
 * and the working directory), and the working directory. Packages (a folder with __init__.py) and `from . import x` are followed.
 * `limits` bounds files, bytes and time; `st.cut` is set when the bound stopped the walk with something left unread.
 */
function inspectScript(scriptPath, cwd, deps, limits = LIMITS, st = {}) {
  const started = Date.now();
  const over = () => Date.now() - started > limits.ms;
  const probes = new Map();
  const probe = (p) => {
    const key = slash(p);
    if (probes.has(key)) return probes.get(key);
    let r = null;
    try {
      if (typeof deps.stat === 'function') {
        const s = deps.stat(p);
        if (s && s.isFile) r = { path: p, size: s.size, text: null };
      } else {
        const t = deps.read(p);
        if (typeof t === 'string') r = { path: p, size: t.length, text: t };
      }
    } catch { r = null; }
    probes.set(key, r);
    return r;
  };
  const dirOk = (d) => {
    if (typeof deps.stat !== 'function') return true;
    try { const s = deps.stat(d); return !!s && s.isDir !== false && !s.isFile; } catch { return false; }
  };
  const bytes = { n: 0 };
  const load = (f) => {
    if (f.counted) return f.text;
    if (f.size > limits.fileBytes || bytes.n + f.size > limits.totalBytes) { st.cut = true; return null; }
    if (f.text === null) {
      try { const t = deps.read(f.path); if (typeof t !== 'string') return null; f.text = t; } catch { return null; }
    }
    if (f.text.length > limits.fileBytes || bytes.n + f.text.length > limits.totalBytes) { st.cut = true; return null; }
    bytes.n += f.text.length;
    f.counted = true;
    return f.text;
  };

  const main = probe(scriptPath);
  if (!main) return '';
  const text = load(main);
  if (text === null) return '';
  if (SERVER_TEXT.some((re) => re.test(stripComments(text)))) return SERVER;
  if (over()) { st.cut = true; return ''; } // the bound is checked between the steps, not only in the loops
  const mainDir = dirname(scriptPath);
  const work = cwd ? resolve(cwd) : null;
  const ancestors = (d) => {
    const out = [];
    let cur = resolve(d);
    for (let i = 0; i < 6; i += 1) {
      out.push(cur);
      let isRoot = false;
      try { const s = typeof deps.stat === 'function' ? deps.stat(join(cur, '.git')) : null; isRoot = !!s; } catch { isRoot = false; }
      const up = dirname(cur);
      if (isRoot || up === cur) break;
      cur = up;
    }
    return out;
  };
  const roots = [];
  const rootSeen = new Set();
  const addRoot = (d) => { const k = slash(d); if (rootSeen.has(k) || roots.length >= 24 || !dirOk(d)) return; rootSeen.add(k); roots.push(d); };
  addRoot(mainDir);
  const addPathParts = (fileText, fileDir) => {
    const bases = [...new Set([fileDir, mainDir, ...(work ? [work] : []), ...ancestors(fileDir)].map((d) => resolve(d)))];
    for (const lits of sysPathParts(fileText)) {
      // the whole join, then each literal alone (a folder found by a search expression names it among other strings)
      const sets = [lits, ...(lits.length > 1 ? [...new Set(lits)].filter((x) => !/\.\w+$/.test(x)).map((x) => [x]) : [])];
      for (const parts of sets) {
        for (const b of bases) { const abs = isAbsolute(parts[0]) ? join(...parts) : join(b, ...parts); addRoot(resolve(abs)); }
      }
    }
  };
  addPathParts(text, mainDir);
  if (work) addRoot(work);

  const seen = new Set([slash(scriptPath)]);
  const queue = [{ file: main, dir: mainDir, name: shortName(scriptPath), text }];
  let files = 1;
  const find = (level, mod, fromDir) => {
    const rel = mod ? mod.split('.') : [];
    const where = level ? [resolve(fromDir, ...Array(level - 1).fill('..'))] : roots;
    for (const d of where) {
      const base = join(d, ...rel);
      for (const cand of rel.length ? [`${base}.py`, join(base, '__init__.py')] : [join(base, '__init__.py')]) {
        const f = probe(cand);
        if (f) return { f, path: cand };
      }
    }
    return null;
  };
  // A server is found first: a script that calls into a local module whose function starts a web server is a server, whatever the card use
  // is. Only calls are followed (the call chain, two modules deep), so a module that merely contains a server class does not count.
  let serverFiles = 0;
  const prep = (f, path, t) => {
    if (!f.bodies) { f.bodies = defBodies(t); f.binds = importBindings(t); addPathParts(t, dirname(path)); }
    return { f, dir: dirname(path), text: t };
  };
  const entryOf = (hit) => {
    let t = hit.f.text;
    if (t === null || t === undefined) {
      if (over() || serverFiles >= limits.files) { st.cut = true; return null; }
      serverFiles += 1;
      t = load(hit.f);
      if (t === null) return null;
    }
    return prep(hit.f, hit.path, t);
  };
  const esc = (s) => s.replace(/\./g, '\\.');
  const serves = (ent, fn, depth, vis) => {
    const body = fn === null ? stripComments(ent.text) :ent.f.bodies.get(fn);
    if (!body) return false;
    const vk = `${slash(ent.f.path)}#${fn}`;
    if (vis.has(vk)) return false;
    vis.add(vk);
    if (SERVER_TEXT.some((re) => re.test(body))) return true;
    // The names this body calls, found in one pass (not one pattern per def: that is defs times text size); the time bound is checked per name.
    const called = new Set();
    for (const m of body.matchAll(/(?<![\w.])(?:self\.|cls\.)?(\w+)\s*\(/g)) if (m[1] !== fn && ent.f.bodies.has(m[1])) called.add(m[1]);
    for (const d of called) {
      if (over()) { st.cut = true; return false; }
      if (serves(ent, d, depth, vis)) return true;
    }
    if (depth >= 2) return false;
    const via = (level, mod, name) => {
      const hit = find(level, mod, ent.dir);
      const t = hit ? entryOf(hit) : null;
      return t && serves(t, name, depth + 1, vis);
    };
    for (const b of ent.f.binds) {
      if (over()) { st.cut = true; return false; }
      if (b.level === 0 && SKIP_MODULES.has(b.mod.split('.')[0])) continue;
      const attrs = [...new Set([...body.matchAll(new RegExp(`(?<![\\w.])${esc(b.bind)}\\.(\\w+)\\s*\\(`, 'g'))].map((m) => m[1]))];
      if (b.name === undefined) {
        for (const a of attrs) if (via(0, b.mod, a)) return true;
        continue;
      }
      if (new RegExp(`(?<!\\bdef\\s+)(?<![\\w.])${b.bind}\\s*\\(`).test(body) && via(b.level, b.mod, b.name)) return true;
      if (attrs.length) for (const a of attrs) if (via(b.level, b.mod ? `${b.mod}.${b.name}` : b.name, a)) return true;
    }
    return false;
  };
  if (serves(prep(main, scriptPath, text), null, 0, new Set())) return SERVER;
  if (over()) { st.cut = true; return ''; }
  const mainWhy = textUsesCard(text);
  if (mainWhy) return `${shortName(scriptPath)} ${mainWhy}`;

  for (let qi = 0; qi < queue.length; qi += 1) {
    const cur = queue[qi];
    if (qi > 0) {
      const t = cur.text ?? load(cur.file);
      if (t === null) continue;
      cur.text = t;
      addPathParts(t, cur.dir);
      if (textUsesCard(t)) return `${shortName(scriptPath)} imports ${cur.name}, which moves a model or tensors to the card`;
    }
    for (const im of importStatements(cur.text)) {
      const wants = [];
      if (im.mod && !(im.level === 0 && SKIP_MODULES.has(im.mod.split('.')[0]))) wants.push([im.mod]);
      for (const n of im.names) wants.push([im.mod ? `${im.mod}.${n}` : n]);
      for (const [mod] of wants) {
        if (over()) { st.cut = true; return ''; }
        const key = `${im.level}:${mod}:${slash(cur.dir)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const hit = find(im.level, mod, cur.dir);
        if (!hit || seen.has(slash(hit.path))) continue;
        seen.add(slash(hit.path));
        if (files >= limits.files) { st.cut = true; continue; }
        const nm = shortName(hit.path);
        queue.push({ file: hit.f, dir: dirname(hit.path), name: nm === '__init__.py' ? slash(hit.path).split('/').slice(-2).join('/') : nm, text: null });
        files += 1;
      }
    }
  }
  return '';
}


/**
 * Read a Python script and the local modules it imports, the way Python finds them. Returns a reason or ''. `limits` (default LIMITS) bounds the
 * files, bytes and time; anything over, missing or unreadable is skipped (not known). `info.cut` is set when the bound stopped the walk early.
 */
export function scriptUsesCard(scriptPath, cwd, deps, limits, info = {}) {
  const r = inspectScript(scriptPath, cwd, deps, { ...LIMITS, ...(limits || {}) }, info);
  return r === SERVER ? '' : r;
}

// The text without its comment lines. The same text is stripped several times in one walk, so the last answer is kept.
let lastStripIn = null; let lastStripOut = '';
function stripComments(t) {
  const src = String(t);
  if (src !== lastStripIn) { lastStripOut = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'); lastStripIn = src; }
  return lastStripOut;
}
const shortName = (p) => String(p).replace(/\\/g, '/').split('/').pop();

// ---------------------------------------------------------------- the command

/** Peel `uv run`, `conda run -n env`, `poetry run`: the words of the command they run, or the same words. */
function peelRunner(words) {
  let w = words;
  for (let guard = 0; guard < 2 && w.length > 2; guard += 1) {
    if (!RUNNERS.has(baseName(w[0])) || w[1] !== 'run') break;
    let i = 2;
    while (i < w.length && isFlag(w[i])) i += RUNNER_VALUE_FLAGS.has(w[i]) ? 2 : 1;
    if (i >= w.length) return w;
    w = w.slice(i);
  }
  return w;
}

/**
 * Does this command load the graphics card?
 * `words`: the command's words with prefixes (VAR=x, env, time, ...) already removed; `opts.rawWords`: the words as written (to read a
 * CUDA_VISIBLE_DEVICES prefix); `opts.cwd`; `opts.read(path) -> string` and `opts.stat(path) -> { isFile, size }` (default: the real file system;
 * pass only `read` to use a pretend one); `opts.textOff`: true when an earlier step of the line set CUDA_VISIBLE_DEVICES empty or -1.
 * `opts.limits`: { files, fileBytes, totalBytes, ms } over LIMITS (the hook's) or RUN_LIMITS (the queue's `run`).
 * Returns { gpu: boolean, why: string, off?: string, cut?: true }; `cut` means the bound stopped the reading with files left unread (a "no" is then "not fully read"); `why` is a plain-words reason, `off` names the switch that made a match not count.
 */
export function gpuCommand(words, opts = {}) {
  const none = { gpu: false, why: '' };
  try {
    if (!Array.isArray(words) || !words.length) return none;
    const raw = Array.isArray(opts.rawWords) ? opts.rawWords : words;
    const w = peelRunner(words);
    const cmd = baseName(w[0]);
    if (NOT_A_RUN.has(cmd)) return none;
    const args = w.slice(1);
    if (args.some((a) => HELP_WORD.test(a))) return none;
    const st = {};
    const why = findWhy(cmd, w, args, raw, opts, w !== words, st);
    const cut = st.cut ? { cut: true } : {};
    if (!why) return { ...none, ...cut };
    if (why === SERVER) return { gpu: false, why: '', off: SERVER_OFF, ...cut };
    if (cpuFlag(args)) return { gpu: false, why: '', off: 'a CPU device flag', ...cut };
    if (cudaEnvOff(raw)) return { gpu: false, why: '', off: 'CUDA_VISIBLE_DEVICES set to empty or -1', ...cut };
    if (opts.textOff) return { gpu: false, why: '', off: 'CUDA_VISIBLE_DEVICES set to empty or -1', ...cut };
    return { gpu: true, why, ...cut };
  } catch { return none; }
}

function findWhy(cmd, w, args, raw, opts, viaRunner, st = {}) {
  const lim = { ...LIMITS, ...(opts.limits || {}) };
  const dopts = { platform: opts.platform, driveKind: opts.driveKind };
  const off = (p) => offDisk(p, dopts);
  // Every file call goes through here, so a path on a share or a drive that is not a fixed disk is never read, whichever step built it.
  const raw0 = opts.read ? { read: opts.read, stat: opts.stat } : realDeps();
  const deps = {
    read: (p) => { if (off(p)) throw new Error('not read: off disk'); return raw0.read(p); },
    ...(typeof raw0.stat === 'function' ? { stat: (p) => { if (off(p)) throw new Error('not read: off disk'); return raw0.stat(p); } } : {}),
  };
  const cwd = opts.cwd || process.cwd();
  const cwdOff = off(cwd); // a working folder on a share: relative paths and the folder's own searches are left alone
  // Python in any form.
  if (isPython(cmd) || (viaRunner && /\.pyw?$/i.test(w[0]))) {
    const py = isPython(cmd) ? args : w;
    const fromFlag = deviceFlag(py);
    for (let i = 0; i < py.length; i += 1) {
      const a = py[i];
      if (a === '-c') { const code = py[i + 1]; const t = code === undefined ? '' : textUsesCard(code); return t ? `its -c code ${t}` : fromFlag; }
      if (a === '-m') {
        const mod = py[i + 1];
        if (!mod || NOT_A_MODULE.has(mod) || /^pip\b/.test(mod)) return '';
        if (SERVER_MODULES.some((re) => re.test(mod))) return SERVER;
        if (GPU_MODULES.some((g) => mod === g || mod.startsWith(`${g}.`))) return `python -m ${mod} (a tool that uses the card)`;
        if (fromFlag) return fromFlag;
        const rel = mod.split('.').join('/');
        for (const cand of [`${rel}.py`, `${rel}/__main__.py`]) {
          if (cwdOff && !isAbsolute(cand)) continue;
          const p = isAbsolute(cand) ? cand : join(cwd, cand);
          const r = inspectScript(p, cwdOff ? null : cwd, deps, lim, st);
          if (r) return r;
        }
        return '';
      }
      if (isFlag(a)) { if (PY_VALUE_FLAGS.has(a)) i += 1; continue; }
      if (fromFlag) return fromFlag;
      if (!/\.pyw?$/i.test(a)) return '';
      const sp = winPath(a);
      if (off(sp) || (cwdOff && !isAbsolute(sp))) return ''; // a share, or a path that would start from one: not read, not known
      return inspectScript(isAbsolute(sp) ? sp : resolve(cwd, sp), cwdOff ? null : cwd, deps, lim, st);
    }
    return fromFlag;
  }
  // Servers are not jobs.
  if (SERVER_TOOLS.has(cmd)) {
    const subs = SERVER_TOOLS.get(cmd);
    const sub = args.find((a) => !isFlag(a));
    if (subs === null || (sub !== undefined && subs.has(sub))) return SERVER;
  }
  // Known tools.
  if (TOOLS.has(cmd)) {
    const subs = TOOLS.get(cmd);
    const sub = args.find((a) => !isFlag(a));
    if (subs === null || (sub !== undefined && subs.has(sub))) return `${cmd} is a tool that uses the card`;
    return '';
  }
  if (cmd === 'blender' || cmd === 'ffmpeg' || cmd === 'handbrakecli' || cmd === 'hashcat') return deviceFlag(args);
  // Anything else: an explicit device flag, or CUDA_VISIBLE_DEVICES pointing at a card.
  const f = deviceFlag(args);
  if (f) return f;
  if (cudaEnvOn(raw) && !isShellish(cmd)) return 'CUDA_VISIBLE_DEVICES selects a card';
  return '';
}

const isShellish = (c) => ['bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh', 'node', 'env'].includes(c);
