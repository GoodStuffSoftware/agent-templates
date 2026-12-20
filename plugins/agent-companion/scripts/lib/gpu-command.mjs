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
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const LIMITS = Object.freeze({ files: 6, fileBytes: 256 * 1024, totalBytes: 768 * 1024, ms: 25 });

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
  /\buvicorn\.(?:run|Server)\(/, /\b\w*(?:demo|interface|iface|blocks|app|ui)\w*\s*(?:\.queue\([^)]*\))?\.launch\(/i, /\bapp\.run\(/, /\bserve_forever\(/, /\bweb\.run_app\(/, /\bwebsockets\.(?:\w+\.)*serve\(/, /\bhypercorn\b[^\n]*\bserve\(/, /\bwaitress\.serve\(/,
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

/** Does Python source text move a model or tensors to the card? Asking only whether a card exists does not count. */
export function textUsesCard(text) {
  const src = String(text ?? '').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  if (!/cuda|gpu|CUDA/i.test(src)) return '';
  if (SCRIPT_OFF.test(src)) return '';
  for (const re of MOVE_DIRECT) if (re.test(src)) return 'moves a model or tensors to the card';
  if (DEVICE_IDIOM.test(src) && MOVE_TO_VAR.test(src)) return 'moves a model or tensors to the card';
  return '';
}

function localImports(text) {
  const mods = [];
  const seen = new Set();
  const add = (m) => { if (m && !seen.has(m) && mods.length < 24) { seen.add(m); mods.push(m); } };
  for (const m of String(text).matchAll(/^[ \t]*import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)/gm)) for (const p of m[1].split(',')) add(p.trim());
  for (const m of String(text).matchAll(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+([\w, \t]+)/gm)) {
    const base = m[1];
    if (base && !/^\.*$/.test(base)) add(base);
    for (const n of m[2].split(',')) { const name = n.trim().split(/\s+/)[0]; if (/^\w+$/.test(name)) add(`${base.endsWith('.') || base === '' ? base : `${base}.`}${name}`); }
  }
  return mods;
}

function realDeps() {
  return {
    read: (p) => readFileSync(p, 'utf8'),
    stat: (p) => { const s = statSync(p); return { isFile: s.isFile(), size: s.size }; },
  };
}

/** The text of a file when it is a regular file under the byte limit, else null. Never throws. */
function readLimited(path, deps, budget) {
  try {
    let size = null;
    if (typeof deps.stat === 'function') {
      const st = deps.stat(path);
      if (!st || !st.isFile) return null;
      size = st.size;
      if (size > LIMITS.fileBytes || budget.bytes + size > LIMITS.totalBytes) return null;
    }
    const text = deps.read(path);
    if (typeof text !== 'string' || text.length > LIMITS.fileBytes || budget.bytes + text.length > LIMITS.totalBytes) return null;
    budget.bytes += text.length;
    return text;
  } catch { return null; }
}

/**
 * Read a Python script and the local modules it imports directly. Returns a reason or ''. Limits: LIMITS.files files, LIMITS.fileBytes
 * each, LIMITS.totalBytes together, LIMITS.ms of time; anything over, missing or unreadable is skipped (not known).
 */
export function scriptUsesCard(scriptPath, cwd, deps) {
  const r = inspectScript(scriptPath, cwd, deps);
  return r === SERVER ? '' : r;
}

function inspectScript(scriptPath, cwd, deps) {
  const started = Date.now();
  const budget = { bytes: 0 };
  const text = readLimited(scriptPath, deps, budget);
  if (text === null) return '';
  if (SERVER_TEXT.some((re) => re.test(stripComments(text)))) return SERVER;
  if (textUsesCard(text)) return `${shortName(scriptPath)} ${textUsesCard(text)}`;
  const dirs = [dirname(scriptPath)];
  if (cwd && resolve(cwd) !== resolve(dirs[0])) dirs.push(resolve(cwd));
  let files = 1;
  for (const mod of localImports(text)) {
    if (files >= LIMITS.files || Date.now() - started > LIMITS.ms) break;
    const rel = mod.replace(/^\.+/, '').split('.').join('/');
    if (!rel) continue;
    for (const d of dirs) {
      let hit = null;
      for (const cand of [`${rel}.py`, `${rel}/__init__.py`]) {
        const t = readLimited(join(d, cand), deps, budget);
        if (t !== null) { hit = { cand, t }; break; }
      }
      if (!hit) continue;
      files += 1;
      if (textUsesCard(hit.t)) return `${shortName(scriptPath)} imports ${hit.cand}, which moves a model or tensors to the card`;
      break;
    }
  }
  return '';
}

const stripComments = (t) => String(t).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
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
 * Returns { gpu: boolean, why: string, off?: string }; `why` is a plain-words reason, `off` names the switch that made a match not count.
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
    const why = findWhy(cmd, w, args, raw, opts, w !== words);
    if (!why) return none;
    if (why === SERVER) return { gpu: false, why: '', off: SERVER_OFF };
    if (cpuFlag(args)) return { gpu: false, why: '', off: 'a CPU device flag' };
    if (cudaEnvOff(raw)) return { gpu: false, why: '', off: 'CUDA_VISIBLE_DEVICES set to empty or -1' };
    if (opts.textOff) return { gpu: false, why: '', off: 'CUDA_VISIBLE_DEVICES set to empty or -1' };
    return { gpu: true, why };
  } catch { return none; }
}

function findWhy(cmd, w, args, raw, opts, viaRunner) {
  const deps = { ...(opts.read ? { read: opts.read, stat: opts.stat } : realDeps()) };
  const cwd = opts.cwd || process.cwd();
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
          const p = isAbsolute(cand) ? cand : join(cwd, cand);
          const r = inspectScript(p, cwd, deps);
          if (r) return r;
        }
        return '';
      }
      if (isFlag(a)) { if (PY_VALUE_FLAGS.has(a)) i += 1; continue; }
      if (fromFlag) return fromFlag;
      if (!/\.pyw?$/i.test(a)) return '';
      return inspectScript(isAbsolute(a) ? a : resolve(cwd, a), cwd, deps);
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
