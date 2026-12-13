// Veto scan for a `pushGate.repos` entry: does a repository's pre-push hook, or what it calls,
// show end-to-end tooling? A hit means the owner's entry is ignored and the push stays `push-gate`.
// Pure: the file system comes in as `exists(path)` and `read(path)`. Finding nothing proves nothing;
// that is why the owner's entry decides, and this scan only vetoes.
import { join, isAbsolute, resolve, relative, basename } from 'node:path';

export const MAX_FILES = 30;
export const MAX_FILE_BYTES = 256 * 1024;
const MAX_SCRIPT_NAMES = 200;

const WORDS = /playwright|cypress|puppeteer|webdriver|selenium|testcafe|detox|maestro|chromium|emulator|simctl|xcodebuild|e2e/i;
const ADB = /\badb\b/i;
const PM_CALL = /\b(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?(?:-\S+\s+)*([A-Za-z0-9][A-Za-z0-9:_.-]*)/g;
const FILE_CALL = /\b(?:node|sh|bash|zsh|dash|tsx|bun|python3?)\s+(?:-\S+\s+)*["']?((?:\.{1,2}\/)?[A-Za-z0-9_@.][A-Za-z0-9_@./-]*\.(?:[cm]?[jt]s|sh|py|ps1))["']?/g;

// The text without comment lines (`#`, `//`) and, for script sources, block comments.
function stripComments(text, blocks) {
  const t = blocks ? text.replace(/\/\*[\s\S]*?\*\//g, ' ') : text;
  return t.split(/\r?\n/).filter((l) => !/^\s*(?:#|\/\/)/.test(l)).join('\n');
}

function evidenceIn(text) {
  const m = WORDS.exec(text) ?? ADB.exec(text);
  return m ? m[0].toLowerCase() : null;
}

/**
 * @param {{ hookFile: string, base: string, exists: (p: string) => boolean, read: (p: string) => string }} a
 *   base: the work tree being pushed (relative paths resolve against it).
 * @returns {{ veto: string | null }} veto is `<word> in <file>`, or a reason for a limit or an unreadable file.
 */
export function scanPushEvidence({ hookFile, base, exists, read }) {
  const show = (f) => { const r = relative(base, f).replace(/\\/g, '/'); return r && !r.startsWith('..') && !isAbsolute(r) ? r : basename(f); };
  let reads = 0;
  const cache = new Map();
  // Read once; a limit or an unreadable file is a veto (null return, reason in `stop`).
  let stop = null;
  const load = (f) => {
    if (cache.has(f)) return cache.get(f);
    if (reads >= MAX_FILES) { stop = `more than ${MAX_FILES} files to scan at ${show(f)}`; return null; }
    reads += 1;
    let text;
    try { text = String(read(f) ?? ''); } catch { stop = `unreadable file ${show(f)}`; return null; }
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) { stop = `file over ${MAX_FILE_BYTES / 1024} KB: ${show(f)}`; return null; }
    cache.set(f, text);
    return text;
  };
  const hit = (word, f) => ({ veto: `${word} in ${show(f)}` });

  try {
    const hook = load(hookFile);
    if (hook === null) return { veto: stop };

    let pkg; // undefined: not read yet; null: absent
    const scriptsOf = () => {
      if (pkg !== undefined) return pkg;
      const f = join(base, 'package.json');
      pkg = null;
      if (exists(f)) {
        const text = load(f);
        if (text === null) return undefined;
        try { const j = JSON.parse(text); pkg = j && typeof j.scripts === 'object' && j.scripts ? j.scripts : {}; } catch { pkg = {}; }
      }
      return pkg;
    };

    const scanned = new Set();
    const files = []; // script files named by a literal relative path: scanned as text only
    const visited = new Set();
    const queue = []; // { text, file, follow }

    queue.push({ text: stripComments(hook, false), file: hookFile, follow: true });
    while (queue.length) {
      const { text, file, follow } = queue.shift();
      const word = evidenceIn(text);
      if (word) return hit(word, file);
      if (!follow) continue;
      for (const m of text.matchAll(FILE_CALL)) {
        const p = m[1];
        if (isAbsolute(p) || /\$|`/.test(p)) continue;
        const f = resolve(base, p);
        if (scanned.has(f)) continue;
        scanned.add(f);
        files.push(f);
      }
      for (const m of text.matchAll(PM_CALL)) {
        const scripts = scriptsOf();
        if (scripts === undefined) return { veto: stop };
        if (!scripts) continue;
        for (const name of [`pre${m[1]}`, m[1], `post${m[1]}`]) {
          if (visited.has(name) || typeof scripts[name] !== 'string') continue;
          visited.add(name);
          if (visited.size > MAX_SCRIPT_NAMES) return { veto: `more than ${MAX_SCRIPT_NAMES} package scripts to scan` };
          queue.push({ text: scripts[name], file: join(base, 'package.json'), follow: true });
        }
      }
    }
    // One level into script files: their own text, no imports and no further calls.
    for (const f of files) {
      if (!exists(f)) continue; // a missing file is no veto
      const text = load(f);
      if (text === null) return { veto: stop };
      const word = evidenceIn(stripComments(text, /\.[cm]?[jt]s$/.test(f)));
      if (word) return hit(word, f);
    }
    return { veto: null };
  } catch {
    return { veto: 'scan failed' };
  }
}
