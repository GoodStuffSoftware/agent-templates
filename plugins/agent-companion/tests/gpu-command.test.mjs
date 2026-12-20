// GPU command recognition: gpuCommand / textUsesCard (scripts/lib/gpu-command.mjs) and the gate that queues a match as class `gpu`.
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
  assert.equal(classifyCommand('python "C:\\work\\app\\train.py"', { cwd: CWD, ...fs, shell: 'powershell' }).heavy.some((h) => h.gpu), true);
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
