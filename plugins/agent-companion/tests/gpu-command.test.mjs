// GPU command recognition: gpuCommand / textUsesCard (scripts/lib/gpu-command.mjs) and the gate that queues a match as class `gpu`.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gpuCommand, textUsesCard, scriptUsesCard, gpuOffInText, LIMITS } from '../scripts/lib/gpu-command.mjs';
import { classifyCommand, gateDecision, wordsOf, gpuNote } from '../hooks/lib/resource-gate.mjs';
import { queueFreeEnv } from './helpers.mjs';

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
function fakeFs(files = {}) {
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return { exists: (p) => map.has(norm(p)), read: (p) => { const v = map.get(norm(p)); if (v === undefined) throw new Error('ENOENT'); return v; } };
}
const CWD = '/work/app';
const MOVES = 'import torch\nmodel = build()\nmodel.to("cuda")\n';
const CHECKS = 'import torch\nprint(torch.cuda.is_available(), torch.cuda.device_count())\n';
const FILES = {
  '/work/app/train.py': MOVES,
  '/work/app/check.py': CHECKS,
  '/work/app/cpu.py': 'import torch\nx = torch.zeros(3)\n',
  '/work/app/main.py': 'import torch\nfrom helpers import load\nimport utils.gpu_tools\nload()\n',
  '/work/app/helpers.py': 'def load():\n    return Net().cuda()\n',
  '/work/app/utils/gpu_tools.py': 'x = 1\n',
  '/work/app/pkg/__main__.py': 'import torch\nm.to(device="cuda:0")\n',
  '/work/app/pkg/run.py': 'import torch\nmodel.to(torch.device("cuda"))\n',
  '/work/app/idiom.py': 'import torch\ndevice = torch.device("cuda" if torch.cuda.is_available() else "cpu")\nmodel.to(device)\n',
  '/work/app/off.py': 'import os\nos.environ["CUDA_VISIBLE_DEVICES"] = "-1"\nmodel.to("cuda")\n',
  '/work/app/big.py': `${'# filler\n'.repeat(60000)}model.to("cuda")\n`,
};
const fs = fakeFs(FILES);
const g = (command, files = fs) => {
  const heavy = classifyCommand(command, { cwd: CWD, ...files }).heavy;
  return heavy.some((h) => h.gpu);
};
const direct = (words, extra = {}) => gpuCommand(words, { cwd: CWD, ...fs, ...extra });

test('gpu: explicit device flags match', () => {
  for (const c of [
    'python x.py --device cuda', 'python x.py --device=cuda:1', 'train --accelerator gpu', 'docker run --gpus all img', 'tool --gpu', 'llama-cli -ngl 99 -m m.gguf', 'x --n-gpu-layers 40',
    'run.sh --use_cuda', 'blender -b f.blend --cycles-device OPTIX', 'ffmpeg -i a.mp4 -c:v h264_nvenc out.mp4', 'ffmpeg -hwaccel cuda -i a.mp4 out.mp4', 'HandBrakeCLI --enable-nvenc -i a -o b',
    'CUDA_VISIBLE_DEVICES=0 ./run-job',
  ]) assert.equal(g(c), true, c);
});

test('gpu: well-known tools match, only the sub-command that runs', () => {
  for (const c of ['ollama run m', 'llama-cli -m m.gguf', 'vllm bench latency', 'torchrun --nproc 2 t.py', 'python -m torch.distributed.run t.py', 'accelerate launch t.py', 'yolo train data=d', 'uv run vllm bench latency']) assert.equal(g(c), true, c);
  for (const c of ['ollama list', 'ollama pull m', 'vllm --version', 'yolo settings']) assert.equal(g(c), false, c);
});

test('gpu: a python script that moves a model to the card matches; one that only checks for a card does not', () => {
  assert.equal(g('python train.py'), true);
  assert.equal(g('python3 train.py --epochs 3'), true);
  assert.equal(g('py train.py'), true);
  assert.equal(g('.venv/Scripts/python.exe train.py'), true);
  assert.equal(g('uv run train.py'), true);
  assert.equal(g('uv run --with torch python train.py'), true);
  assert.equal(g('conda run -n env python train.py'), true);
  assert.equal(g('python idiom.py'), true, 'a cuda-if-available device that the model is moved to');
  assert.equal(g('python check.py'), false, 'only asks whether a card exists');
  assert.equal(g('python cpu.py'), false);
  assert.equal(textUsesCard(CHECKS), '');
  assert.notEqual(textUsesCard(MOVES), '');
  assert.equal(textUsesCard('# model.to("cuda")\nprint(1)\n'), '', 'a comment is not a use');
  assert.equal(textUsesCard('if args.device == "cuda":\n    pass\n'), '');
});

test('gpu: python -m and -c', () => {
  assert.equal(g('python -m pkg'), true, 'package __main__');
  assert.equal(g('python -m pkg.run'), true);
  assert.equal(g('python -m pytest tests'), false);
  assert.equal(g('python -m pip install torch'), false);
  assert.equal(g('python -c "import torch; torch.zeros(2).cuda()"'), true);
  assert.equal(g('python -c "import torch; print(torch.cuda.is_available())"'), false);
});

test('gpu: a script with local imports is read one level deep', () => {
  assert.equal(g('python main.py'), true, 'helpers.py moves a model');
  const r = direct(['python', 'main.py']);
  assert.equal(r.gpu, true);
  assert.match(r.why, /imports helpers\.py/);
  assert.equal(g('python main.py', fakeFs({ ...FILES, '/work/app/helpers.py': 'def load():\n    return 1\n' })), false);
});

test('gpu: the off switches', () => {
  assert.equal(g('python train.py --device cpu'), false);
  assert.equal(g('python train.py --device=cpu'), false);
  assert.equal(g('python x.py --device cuda --cpu'), false);
  assert.equal(g('llama-cli -ngl 0'), false);
  assert.equal(g('CUDA_VISIBLE_DEVICES=-1 python train.py'), false);
  assert.equal(g('CUDA_VISIBLE_DEVICES= python train.py'), false);
  assert.equal(g('CUDA_VISIBLE_DEVICES="" python train.py'), false);
  assert.equal(g('env CUDA_VISIBLE_DEVICES=-1 python train.py'), false);
  assert.equal(g('export CUDA_VISIBLE_DEVICES=-1 && python train.py'), false);
  assert.equal(g('CUDA_VISIBLE_DEVICES=0 python train.py'), true, 'a card number is not an off switch');
  assert.equal(g('python off.py'), false, 'the script switches the card off itself');
  assert.equal(gpuOffInText('$env:CUDA_VISIBLE_DEVICES = "-1"; python train.py'), true);
  assert.equal(gpuOffInText("$env:CUDA_VISIBLE_DEVICES = ''"), true);
  assert.equal(gpuOffInText('$env:CUDA_VISIBLE_DEVICES = "0"'), false);
  assert.equal(direct(['python', 'train.py', '--device', 'cpu']).gpu, false);
});

test('gpu: never a match: install, editors, nvidia-smi, help, version, reading or searching a script', () => {
  for (const c of [
    'pip install torch', 'pip3 install --upgrade torch', 'python -m pip install torch', 'uv pip install torch', 'nvidia-smi', 'nvidia-smi --query-gpu=name --format=csv', 'code train.py', 'vim train.py', 'notepad train.py',
    'python train.py --help', 'python train.py -h', 'python --version', 'ollama run --help', 'llama-server --version', 'cat train.py', 'grep -n cuda train.py', 'rg "model.to" .', 'head -20 train.py', 'sed -n 1,20p train.py',
    'echo --device cuda', 'git commit -m "add --device cuda option"', 'npm install torch', 'ls', 'git status',
  ]) assert.equal(g(c), false, c);
});

test('gpu: quoting in bash and PowerShell', () => {
  assert.equal(g('python "train.py"'), true);
  assert.equal(g("python 'train.py' --device 'cuda'"), true);
  assert.equal(g('echo "python train.py --device cuda"'), false);
  assert.equal(g('git commit -m "python train.py --device cuda"'), false);
  assert.equal(g('bash -c "python train.py"'), true);
  assert.equal(classifyCommand('python train.py', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.some((h) => h.gpu), true);
  assert.equal(classifyCommand('$env:CUDA_VISIBLE_DEVICES = "-1"; python train.py', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.some((h) => h.gpu), false);
  assert.equal(classifyCommand('Get-Content train.py', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.length, 0);
  assert.equal(classifyCommand('python "/work/app/train.py"', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.some((h) => h.gpu), true);
  // A drive-letter path with backslashes is an absolute path only on Windows; on Linux it is a relative name that does not exist.
  assert.equal(classifyCommand('python "C:\\work\\app\\train.py"', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.some((h) => h.gpu), process.platform === 'win32');
});

test('gpu: a missing, huge or unreadable script is not known, never an error', () => {
  assert.equal(g('python nope.py'), false);
  assert.equal(g('python big.py'), false, 'over the byte limit');
  assert.ok(FILES['/work/app/big.py'].length > LIMITS.fileBytes);
  assert.equal(g('python train.py', { exists: () => true, read: () => { throw new Error('EACCES'); } }), false);
  assert.equal(g('python train.py', { exists: () => true, read: () => 42 }), false);
  assert.equal(scriptUsesCard('/work/app/dir.py', CWD, { read: () => MOVES, stat: () => ({ isFile: false, size: 10 }) }), '', 'not a regular file');
  assert.equal(scriptUsesCard('/work/app/s.py', CWD, { read: () => MOVES, stat: () => ({ isFile: true, size: LIMITS.fileBytes + 1 }) }), '');
  assert.equal(gpuCommand(null).gpu, false);
  assert.equal(gpuCommand([]).gpu, false);
});

test('gpu: at most LIMITS.files files are read', () => {
  const imports = Array.from({ length: 12 }, (_, i) => `import m${i}`).join('\n');
  const reads = [];
  const files = { '/work/app/many.py': `${imports}\n` };
  for (let i = 0; i < 12; i += 1) files[`/work/app/m${i}.py`] = i === 11 ? MOVES : 'x = 1\n';
  const base = fakeFs(files);
  const r = scriptUsesCard('/work/app/many.py', CWD, { read: (p) => { reads.push(p); return base.read(p); } });
  assert.equal(r, '', 'the card use is in the twelfth module, past the file limit');
  assert.ok(reads.length <= LIMITS.files + 4, `read ${reads.length} files`);
});

test('gate: a matching command is wrapped as class gpu with the gpu slot; the text says why, the wait and the off switches', async () => {
  const d = await gateDecision('python train.py', { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', ...fs });
  assert.equal(d.action, 'rewrite');
  assert.deepEqual(d.classes, ['gpu']);
  assert.match(d.command, /run --class gpu --label gpu --shell bash -- 'python train\.py'/);
  assert.doesNotMatch(d.command, /--resource gpu/, 'class gpu already holds the slot');
  assert.match(d.text, /graphics card/);
  assert.match(d.text, /waits while someone else is using the card/);
  assert.match(d.text, /--device cpu/);
  assert.match(d.text, /CUDA_VISIBLE_DEVICES to empty or -1/);
  const hint = await gateDecision('python train.py', { cwd: CWD, env: queueFreeEnv(), mode: 'hint', ...fs });
  assert.match(hint.text, /graphics card/);
  const ps = await gateDecision('python train.py', { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', shell: 'powershell', ...fs });
  assert.match(ps.command, /--class gpu --label gpu --shell powershell/);
  assert.match(gpuNote('x'), /GPU job/);
});

test('gate: a command heavy for another reason keeps its class and also gets the gpu slot', async () => {
  const d = await gateDecision('npm run test:e2e && python train.py', { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', ...fs });
  assert.equal(d.action, 'rewrite');
  assert.match(d.command, /run --class e2e --resource gpu --label e2e --shell bash/);
  const b = await gateDecision('bash -c "python train.py --device cuda"', { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', ...fs });
  assert.deepEqual(b.classes, ['gpu']);
});

test('gate: a command already under the queue is not wrapped again; off switches and non-matches pass untouched', async () => {
  const q = "node 'C:/Users/me/.claude/agent-companion/bin/resource-queue.mjs' run --class gpu --label gpu --shell bash -- 'python train.py'";
  const d = await gateDecision(q, { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', ...fs });
  assert.equal(d.action, 'none');
  assert.equal(d.queued, true);
  for (const c of ['CUDA_VISIBLE_DEVICES=-1 python train.py', 'python train.py --device cpu', 'python check.py', 'pip install torch', 'RESOURCE_QUEUE=0 python train.py']) {
    assert.equal((await gateDecision(c, { cwd: CWD, env: queueFreeEnv(), mode: 'rewrite', ...fs })).action, 'none', c);
  }
});

test('gate: the shipped rules carry class gpu: one gpu slot, 2 box units, no hold limit', async () => {
  const { readFileSync } = await import('node:fs');
  const rules = JSON.parse(readFileSync(new URL('../config/resource-rules.json', import.meta.url), 'utf8'));
  const c = rules.classes.find((x) => x.id === 'gpu');
  assert.equal(c.box, 2);
  assert.deepEqual(c.resources, { gpu: 1 });
  assert.equal(c.maxHoldMs, undefined);
  assert.equal(rules.resources.gpu.capacity, 1);
  assert.equal(rules.resources.gpu.maxHoldMs, undefined);
  assert.ok(wordsOf('python x.py').length === 2);
});

// ---------------------------------------------------------------- servers are not jobs
const SERVERS = {
  '/work/app/api.py': 'import torch\nimport uvicorn\nmodel = M().to("cuda")\nuvicorn.run(app, port=8000)\n',
  '/work/app/ui.py': 'import torch\nimport gradio as gr\nmodel.to("cuda")\ndemo = gr.Interface(fn, "text", "text")\ndemo.launch()\n',
  '/work/app/ui2.py': 'import gradio as gr\nmodel.cuda()\nwith gr.Blocks() as demo:\n    pass\ndemo.queue().launch(share=False)\n',
  '/work/app/flask_app.py': 'from flask import Flask\nmodel.to("cuda")\napp = Flask(__name__)\napp.run(host="0.0.0.0")\n',
  '/work/app/http_srv.py': 'from http.server import ThreadingHTTPServer\nmodel.to("cuda")\nThreadingHTTPServer(("", 80), H).serve_forever()\n',
  '/work/app/aio.py': 'from aiohttp import web\nmodel.to("cuda")\nweb.run_app(app)\n',
  '/work/app/ws.py': 'import websockets, asyncio\nmodel.to("cuda")\nasync def main():\n    async with websockets.serve(h, "localhost", 1):\n        await asyncio.Future()\n',
  '/work/app/both.py': 'import uvicorn\nfor b in data:\n    loss = model.to("cuda")(b)\nuvicorn.run(app)\n',
  '/work/app/commented.py': 'import torch\n# uvicorn.run(app)\nmodel.to("cuda")\n',
};
const sfs = fakeFs({ ...FILES, ...SERVERS });
const sg = (c) => classifyCommand(c, { cwd: CWD, ...sfs }).heavy.some((h) => h.gpu);

test('gpu: a Python script that starts a web server is a server, not a job', () => {
  for (const f of ['api', 'ui', 'ui2', 'flask_app', 'http_srv', 'aio', 'ws', 'both']) {
    assert.equal(sg(`python ${f}.py`), false, f);
    const r = gpuCommand(['python', `${f}.py`], { cwd: CWD, ...sfs });
    assert.equal(r.gpu, false, f);
    assert.equal(r.off, 'a server, not a job', f);
  }
  assert.equal(sg('python commented.py'), true, 'a server call in a comment does not count');
  assert.equal(sg('python train.py'), true, 'a plain training script is still a job');
});

// A thin starter that calls into a module whose function starts the server; the model is further down the imports.
const SERVER_MOD = 'import http.server\nimport engine\n\ndef main():\n    srv = http.server.ThreadingHTTPServer(("", 80), H)\n    srv.serve_forever()\n';
const THIN = {
  '/work/app/thin.py': 'import os, sys\nimport launch\nif __name__ == "__main__":\n    launch.use_python(sys.argv)\n    import page_server\n    page_server.main()\n',
  '/work/app/launch.py': 'def use_python(argv):\n    return argv\n',
  '/work/app/page_server.py': SERVER_MOD,
  '/work/app/engine.py': 'import torch\nmodel.to("cuda")\n',
  '/work/app/thin_from.py': 'from page_server import main\nmain()\n',
  '/work/app/thin_as.py': 'from page_server import main as go\nif __name__ == "__main__":\n    go()\n',
  '/work/app/thin_fn.py': 'def run():\n    import page_server as ps\n    ps.main()\nrun()\n',
  '/work/app/thin_pkg.py': 'from pkgsrv import page\npage.start()\n',
  '/work/app/pkgsrv/__init__.py': '',
  '/work/app/pkgsrv/page.py': 'def start():\n    helper()\ndef helper():\n    srv.serve_forever()\n',
  '/work/app/two.py': 'import launcher\nlauncher.go()\n',
  '/work/app/launcher.py': 'import page_server\ndef go():\n    page_server.main()\n',
  '/work/app/lib_job.py': 'import hubclient\nimport engine\nc = hubclient.Client()\nc.fetch()\n',
  '/work/app/hubclient.py': 'class Hub:\n    def listen(self):\n        self.srv.serve_forever()\nclass Client:\n    def fetch(self):\n        return 1\n',
  '/work/app/no_call.py': 'import page_server\nimport engine\nprint(1)\n',
  '/work/app/deep_nocall.py': 'import mid\nmid.work()\n',
  '/work/app/mid.py': 'import page_server\nimport engine\ndef work():\n    return 1\n',
  '/work/app/three.py': 'import l1\nl1.go()\n',
  '/work/app/l1.py': 'import l2\ndef go():\n    l2.go()\n',
  '/work/app/l2.py': 'import page_server\ndef go():\n    page_server.main()\n',
};
const tfs = fakeFs({ ...FILES, ...SERVERS, ...THIN });
const tg = (script, limits) => gpuCommand(['python', script], { cwd: CWD, ...tfs, ...(limits ? { limits } : {}) });

test('gpu: a starter that calls into a module that starts a server is a server', () => {
  for (const f of ['thin', 'thin_from', 'thin_as', 'thin_fn', 'thin_pkg', 'two']) {
    const r = tg(`${f}.py`);
    assert.equal(r.gpu, false, f);
    assert.equal(r.off, 'a server, not a job', f);
  }
});

test('gpu: importing a module with a server, or a library with a server class, without calling it is still a job', () => {
  assert.equal(tg('no_call.py').gpu, true, 'imported, never called');
  assert.equal(tg('deep_nocall.py').gpu, true, 'a server deeper in the imports that nothing calls');
  assert.equal(tg('lib_job.py').gpu, true, 'a client class from a package that also holds a server class');
  assert.equal(tg('three.py').gpu, true, 'more than two modules deep is not followed');
});

test('gpu: the call chain stays inside the hook limits', () => {
  const t0 = Date.now();
  for (let i = 0; i < 200; i += 1) tg('thin.py');
  assert.ok((Date.now() - t0) / 200 < 25);
});

test('gpu: server tools are not jobs; ollama run stays a match', () => {
  for (const c of [['ollama', 'serve'], ['llama-server', '-m', 'm.gguf', '-ngl', '99'], ['vllm', 'serve', 'm'], ['text-generation-launcher'], ['comfyui'], ['invokeai-web'], ['webui'], ['python', '-m', 'vllm.entrypoints.openai.api_server'], ['python', '-m', 'llama_cpp.server']]) {
    const r = gpuCommand(c, { cwd: CWD, ...sfs });
    assert.equal(r.gpu, false, c.join(' '));
    assert.equal(r.off, 'a server, not a job', c.join(' '));
  }
  assert.equal(gpuCommand(['ollama', 'run', 'llama'], { cwd: CWD, ...sfs }).gpu, true);
  assert.equal(gpuCommand(['vllm', 'bench', 'latency'], { cwd: CWD, ...sfs }).gpu, true);
  assert.equal(sg('ollama serve'), false);
  assert.equal(sg('ollama run llama'), true);
});

// ---------------------------------------------------------------- following a script's own modules (fixtures with generic names)

const MODS = {
  '/work/app/exp/run_job.py': [
    'import os, sys, json, math',
    'HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))',
    'sys.path.insert(0, os.path.join(ROOT, "lib", "mods")); sys.path.insert(0, os.path.join(ROOT, "src"))',
    'import part_a as A, part_b as B',
    'def check():',
    '    import re, gpu_asr, difflib',
    '    return gpu_asr',
    '',
  ].join('\n'),
  '/work/app/lib/mods/part_a.py': 'import numpy as np\nval = 1\n',
  '/work/app/lib/mods/part_b.py': 'def f():\n    return 2\n',
  '/work/app/src/gpu_asr.py': 'import torch\npipe = build(device="cuda")\n',
  '/work/app/exp/other.py': 'from pathlib import Path\nimport sys\nsys.path.append(str(Path(__file__).parent.parent / "src" / "deep"))\nimport top_mod\n',
  '/work/app/src/deep/top_mod.py': 'import lower_mod\n',
  '/work/app/src/deep/lower_mod.py': 'model.to("cuda")\n',
  '/work/app/pkgrun.py': 'from pkgx import runner\n',
  '/work/app/pkgx/__init__.py': '',
  '/work/app/pkgx/runner.py': 'from . import engine\n',
  '/work/app/pkgx/engine.py': 'net.cuda()\n',
  '/work/app/pkgy/__init__.py': 'from .core import go\n',
  '/work/app/pkgy/core.py': 'x = Net().to("cuda")\n',
  '/work/app/usepkgy.py': 'import pkgy\n',
  '/work/app/viavar.py': 'import sys\nLIBDIR = "vendor"\nsys.path.insert(0, LIBDIR)\nimport vend\n',
  '/work/app/vendor/vend.py': 'model.to("cuda")\n',
  '/work/app/found.py': 'import os, sys\nsys.path.insert(0, os.path.join(next(d for d in (os.path.abspath(os.path.join(HERE, *[".."] * n)) for n in range(5)) if os.path.isfile(os.path.join(d, "src", "tag.py"))), "src"))\nimport tag_mod\n',
  '/work/app/src/tag_mod.py': 'model.to("cuda")\n',
  '/work/app/chain.py': 'import c1\nimport c2\nimport c3\nimport c4\n',
  '/work/app/c1.py': 'import c1deep\n',
  '/work/app/c1deep.py': 'model.to("cuda")\n',
  '/work/app/c2.py': 'x = 2\n',
  '/work/app/c3.py': 'x = 3\n',
  '/work/app/c4.py': 'model.to("cuda")\n',
};
const mfs = fakeFs(MODS);
const mg = (c, extra = {}) => gpuCommand(c, { cwd: CWD, ...mfs, ...extra });

test('modules: folders added by sys.path.insert, several names per import, imports inside functions (the shape of a real miss)', () => {
  const r = mg(['python', '-I', 'exp/run_job.py', 'try', '28', 'cached', '24', '--land'], { rawWords: ['python', '-I', 'exp/run_job.py'] });
  assert.equal(r.gpu, true);
  assert.match(r.why, /gpu_asr\.py/);
});

test('modules: Path(...) / "x" folders added with append, tried against the script folder and its parents', () => {
  assert.equal(mg(['python', 'exp/other.py']).gpu, true);
});

test('modules: a folder named by a variable, packages and `from . import x`', () => {
  assert.equal(mg(['python', 'viavar.py']).gpu, true);
  assert.equal(mg(['python', 'pkgrun.py']).gpu, true, 'package, then a relative import');
  assert.equal(mg(['python', 'usepkgy.py']).gpu, true, '__init__.py importing a sibling');
});

test('modules: a folder found by a search expression names itself among other strings', () => {
  assert.equal(mg(['python', 'found.py']).gpu, true);
});

test('modules: the limits are a parameter and a cut is reported', () => {
  const small = mg(['python', 'chain.py'], { limits: { files: 2 } });
  assert.equal(small.gpu, false);
  assert.equal(small.cut, true, 'files left unread');
  assert.equal(mg(['python', 'chain.py']).gpu, true);
  assert.equal(mg(['python', 'chain.py']).cut, undefined);
  const bytes = mg(['python', 'chain.py'], { limits: { totalBytes: 40 } });
  assert.equal(bytes.gpu, false);
  assert.equal(bytes.cut, true);
  assert.equal(mg(['python', 'train.py']).cut, undefined, 'a plain match is not cut');
});

test('modules: direct imports are read before deeper ones', () => {
  // chain.py imports c1, c2, c3, c4 directly; c1 imports c1deep. With five files the four direct ones are read and the deep one is not.
  const r = mg(['python', 'chain.py'], { limits: { files: 5 } });
  assert.equal(r.gpu, true);
  assert.match(r.why, /c4\.py/, 'the direct import beats the deeper one');
  const r2 = mg(['python', 'chain.py'], { limits: { files: 4 } });
  assert.equal(r2.gpu, false);
  assert.equal(r2.cut, true);
});

// ---------------------------------------------------------------- libraries that take the card by default

const LIBS = {
  '/work/app/tr_1.py': 'import whisper\nmdl = whisper.load_model("base")\nprint(mdl.transcribe(a))\n',
  '/work/app/tr_2.py': 'import whisper\nmdl = whisper.load_model("base", device="cpu")\n',
  '/work/app/tr_3.py': 'm = whisper.load_model("base")\n',
  '/work/app/fw1.py': 'from faster_whisper import WhisperModel\nmdl = WhisperModel("small")\n',
  '/work/app/fw2.py': 'from faster_whisper import WhisperModel\nmdl = WhisperModel("small", device="cpu", compute_type="int8")\n',
  '/work/app/fw3.py': 'from faster_whisper import WhisperModel\nmdl = WhisperModel("small", device="auto")\n',
  '/work/app/y1.py': 'from ultralytics import YOLO; mdl = YOLO("a.pt")\nmdl.train(data="d.yaml")\n',
  '/work/app/y2.py': 'from ultralytics import YOLO; mdl = YOLO("a.pt")\nmdl.predict("x.jpg", device="cpu")\n',
  '/work/app/y3.py': 'from ultralytics import YOLO; mdl = YOLO("a.pt")\nprint(mdl.info())\n',
  '/work/app/p1.py': 'from transformers import pipeline\npipe = pipeline("automatic-speech-recognition", model=M, device=0)\n',
  '/work/app/p2.py': 'from transformers import pipeline\npipe = pipeline("automatic-speech-recognition", model=M)\n',
  '/work/app/tr_4.py': 'import os\nos.environ["CUDA_VISIBLE_DEVICES"] = ""\nimport whisper\nmdl = whisper.load_model("base")\n',
  '/work/app/tr_5.py': 'import whisper\n# m = whisper.load_model("base")\nprint(1)\n',
  '/work/app/tr_6.py': 'import whisper\nmdl = whisper.load_model("base", device=dev)\n',
};
const lfs = fakeFs(LIBS);
const lg = (c, extra = {}) => gpuCommand(c, { cwd: CWD, ...lfs, ...extra }).gpu;

test('libraries that take the card by default: only with their import, and the CPU switches stay no', () => {
  assert.equal(lg(['python', 'tr_1.py']), true, 'whisper.load_model');
  assert.equal(lg(['python', 'tr_2.py']), false, 'device cpu');
  assert.equal(lg(['python', 'tr_3.py']), false, 'no import of the library in the file');
  assert.equal(lg(['python', 'fw1.py']), true, 'WhisperModel');
  assert.equal(lg(['python', 'fw2.py']), false);
  assert.equal(lg(['python', 'fw3.py']), true, 'auto picks the card');
  assert.equal(lg(['python', 'y1.py']), true, 'YOLO train');
  assert.equal(lg(['python', 'y2.py']), false);
  assert.equal(lg(['python', 'y3.py']), false, 'loading a model only');
  assert.equal(lg(['python', 'p1.py']), true, 'pipeline device=0');
  assert.equal(lg(['python', 'p2.py']), false);
  assert.equal(lg(['python', 'tr_4.py']), false, 'the script turns the card off');
  assert.equal(lg(['python', 'tr_5.py']), false, 'a commented call');
  assert.equal(lg(['python', 'tr_6.py']), false, 'a device chosen by a variable is not known');
  assert.equal(lg(['python', 'tr_1.py'], { rawWords: ['CUDA_VISIBLE_DEVICES=', 'python', 'tr_1.py'] }), false, 'the command turns the card off');
  assert.equal(lg(['python', 'tr_1.py', '--device', 'cpu']), false);
  assert.equal(textUsesCard('import whisper\nmdl = whisper.load_model("tiny")\n') !== '', true);
});
