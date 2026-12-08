// Minimal gzip-tar reader on node:zlib (code index, ADR 0011). It reads npm package tarballs and nothing more: no
// execution, no install scripts. Refuses absolute paths, `..` segments, symlinks, hardlinks and device entries, and
// caps both the inflated size and the entry count. Extraction writes only what an allow-list predicate accepts.
import { gunzipSync } from 'node:zlib';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export const DEFAULT_MAX_INFLATED = 64 * 1024 * 1024; // web-tree-sitter and the grammars inflate to well under this
export const DEFAULT_MAX_ENTRIES = 5000;

export class TarError extends Error {
  constructor(code, message) { super(message); this.name = 'TarError'; this.code = code; }
}

// npm integrity string "sha512-<base64>" (a space-separated list is accepted; one match is enough).
export function verifyIntegrity(buf, integrity) {
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity.trim().split(/\s+/)[0] || '')) {
    throw new TarError('bad-integrity', 'integrity must be a sha512 base64 string');
  }
  const got = createHash('sha512').update(buf).digest();
  for (const tok of integrity.trim().split(/\s+/)) {
    const m = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(tok);
    if (!m) continue;
    const want = Buffer.from(m[1], 'base64');
    if (want.length === got.length && timingSafeEqual(want, got)) return true;
  }
  throw new TarError('integrity-mismatch', 'tarball integrity does not match the pin');
}

function cstr(b) {
  const i = b.indexOf(0);
  return b.subarray(0, i < 0 ? b.length : i).toString('utf8');
}
function octal(b) {
  const s = cstr(b).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new TarError('bad-header', 'bad numeric field in tar header');
  return parseInt(s, 8);
}

// A tar path is safe when it is relative, uses no backslash or drive letter, and has no `..` or empty-after-trim form.
export function safeEntryPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p)) return false;
  const segs = p.split('/').filter((s) => s !== '' && s !== '.');
  if (!segs.length) return false;
  return !segs.includes('..');
}

function parsePax(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString(), 10);
    if (!(len > 0)) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

// Parse a gzip-tar buffer into [{ path, data }] for regular files (directories are skipped). Throws TarError on any
// absolute path, `..`, symlink, hardlink, device/fifo entry, truncated archive, or when a cap is exceeded.
export function readTarGz(gz, { maxInflated = DEFAULT_MAX_INFLATED, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  let tar;
  try { tar = gunzipSync(gz, { maxOutputLength: maxInflated }); }
  catch (e) {
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') throw new TarError('too-large', `inflated size exceeds ${maxInflated} bytes`);
    throw new TarError('bad-gzip', 'not a valid gzip stream');
  }
  const entries = [];
  let off = 0;
  let longName = null;
  let pax = null;
  let count = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h.subarray(124, 136));
    const type = String.fromCharCode(h[156] || 0x30);
    const prefix = cstr(h.subarray(345, 500));
    let name = cstr(h.subarray(0, 100));
    if (prefix && /^ustar/.test(h.subarray(257, 263).toString())) name = `${prefix}/${name}`;
    const start = off + 512;
    if (start + size > tar.length) throw new TarError('truncated', 'tar entry runs past the end of the archive');
    const data = tar.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = cstr(data); continue; }
    if (type === 'x') { pax = parsePax(data); continue; }
    if (type === 'g') continue;
    if (++count > maxEntries) throw new TarError('too-many', `more than ${maxEntries} entries`);
    if (pax && pax.path) name = pax.path;
    if (longName) name = longName;
    longName = null; pax = null;
    if (!safeEntryPath(name)) throw new TarError('unsafe-path', `refused unsafe entry path: ${JSON.stringify(name).slice(0, 80)}`);
    if (type === '1' || type === '2') throw new TarError('link', `refused link entry: ${JSON.stringify(name).slice(0, 80)}`);
    if (type === '5') continue;
    if (type !== '0' && type !== '7') throw new TarError('bad-type', `refused entry type ${JSON.stringify(type)}: ${JSON.stringify(name).slice(0, 80)}`);
    entries.push({ path: name.split('/').filter((s) => s !== '' && s !== '.').join('/'), data });
  }
  return entries;
}

// npm tarballs put everything under one top folder (usually `package/`): strip it.
export function stripTop(path) {
  const i = path.indexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

// Extract the entries `allow(relPath)` accepts into destDir (relPath has the top folder stripped). Every file is written
// to a temp name then renamed; the destination is checked to stay inside destDir. Returns the written relative paths.
export function extractTarGz(gz, destDir, allow, opts = {}) {
  const entries = readTarGz(gz, opts);
  const root = resolve(destDir);
  const written = [];
  for (const e of entries) {
    const rel = stripTop(e.path);
    if (!rel || !allow(rel)) continue;
    const target = resolve(root, ...rel.split('/'));
    if (target !== root && !target.startsWith(root + sep)) throw new TarError('unsafe-path', `entry escapes destination: ${rel}`);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    try { writeFileSync(tmp, e.data); renameSync(tmp, target); }
    catch (err) { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } throw err; }
    written.push(rel);
  }
  return written;
}
