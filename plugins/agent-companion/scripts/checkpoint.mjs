#!/usr/bin/env node
// Session checkpoint CLI. See scripts/lib/checkpoint.mjs for the contract.
//   record --session <sid> [--cwd <dir>] [--transcript <path>]     write the lead data record (auto-handoff format); exit 0, 1 usage or write failure, 3 record written but no transcript found
//   write  --reason account-switch|phase-boundary --state <SESSION-STATE.md> [--session <sid>] [--file <path>]...
//          [--since <ISO>] [--transcript <path>] [--json]          verify, then write the marker; exit 0 ok, 2 verification failed, 1 usage
//   status --session <sid> [--json]                                print the marker; exit 0, or 4 when none
//   advise --session <sid> [--transcript <path>]                   print the COMPACT line only

import { appendFileSync, mkdirSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { opt, telemetryDir } from '../hooks/lib/context.mjs';
import { readContextSignal } from '../hooks/lib/subagent-context.mjs';
import {
  REASONS, sessionIdFromPath, findTranscript, markerPath, readMarker, verifyFiles, buildMarker, writeMarkerAtomic,
  compactAdvice, leadRecordPath, writeLeadRecord,
} from './lib/checkpoint.mjs';

function parseArgs(argv) {
  const a = { _: [], files: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--file') a.files.push(argv[++i]);
    else if (k.startsWith('--')) a[k.slice(2)] = argv[++i];
    else a._.push(k);
  }
  return a;
}

const usage = (msg) => { process.stderr.write(`checkpoint: ${msg}\nusage: checkpoint.mjs record|write|status|advise (see the header of this file)\n`); return 1; };

function contextOf(transcript) {
  try { const s = transcript ? readContextSignal(transcript) : null; return s && Number.isFinite(s.ctx) ? s.ctx : null; } catch { return null; }
}

function main(argv) {
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  const minTokens = Number(opt('checkpoint_compact_min_tokens', 140000)) || 140000;

  if (cmd === 'record') {
    if (!a.session) return usage('record needs --session');
    const transcript = a.transcript || findTranscript(a.session);
    const file = writeLeadRecord({ sid: a.session, cwd: a.cwd || process.cwd(), transcript });
    if (!file) { process.stderr.write('checkpoint: could not write the lead record\n'); return 1; }
    process.stdout.write(`${file}\n`);
    return transcript && existsSync(transcript) ? 0 : 3;
  }

  if (cmd === 'write') {
    if (!REASONS.includes(a.reason)) return usage(`--reason must be one of ${REASONS.join('|')}`);
    if (!a.state) return usage('write needs --state');
    const sid = a.session || sessionIdFromPath(a.state);
    if (!sid) return usage('no --session and none derivable from --state');
    let sinceMs = Date.now() - 30 * 60 * 1000;
    if (a.since) { const t = Date.parse(a.since); if (!Number.isFinite(t)) return usage('bad --since'); sinceMs = t; }
    const state = resolve(a.state);
    const files = [state, ...a.files.filter(Boolean).map((f) => resolve(f))];
    const lead = leadRecordPath(sid);
    if (existsSync(lead)) files.push(resolve(lead));
    const uniq = [...new Set(files)];
    const v = verifyFiles(uniq, { sinceMs });
    if (!v.ok) {
      for (const r of v.results) if (!r.ok) process.stdout.write(`FAIL ${r.path}: ${r.reason}\n`);
      process.stdout.write('CHECKPOINT failed: marker not written (any older marker is untouched).\n');
      return 2;
    }
    let summaryChars = 0;
    try { summaryChars = readFileSync(state, 'utf8').length; } catch { /* verified above */ }
    let marker;
    let file;
    try {
      marker = buildMarker({ reason: a.reason, files: uniq, summaryChars });
      file = writeMarkerAtomic(sid, marker);
    } catch (e) {
      process.stdout.write(`CHECKPOINT failed: ${e && e.message}\n`);
      return 2;
    }
    const transcript = a.transcript || findTranscript(sid);
    const ctx = contextOf(transcript);
    const advice = compactAdvice({ ctx, minTokens, verified: true, reason: a.reason });
    try {
      const dir = telemetryDir();
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'checkpoint.jsonl'), `${JSON.stringify({ ts: marker.at, session: sid, reason: a.reason, files: uniq.length, summaryChars, ctx, worthwhile: /worthwhile=(\w+)/.exec(advice)[1] })}\n`);
    } catch { /* telemetry is best effort */ }
    if (a.json) { process.stdout.write(`${JSON.stringify({ marker, path: file, advice })}\n`); return 0; }
    process.stdout.write(`CHECKPOINT ok: ${uniq.length} files verified, marker ${file.replace(/\\/g, '/')} (summary ${summaryChars} chars)\n${advice}\n`);
    return 0;
  }

  if (cmd === 'status') {
    if (!a.session) return usage('status needs --session');
    const m = readMarker(a.session);
    if (!m) { process.stdout.write('no checkpoint\n'); return 4; }
    process.stdout.write(a.json ? `${JSON.stringify(m)}\n` : `checkpoint ${m.at} (${m.reason}): ${m.files.length} files, summary ${m.summaryChars} chars, marker ${markerPath(a.session).replace(/\\/g, '/')}\n`);
    return 0;
  }

  if (cmd === 'advise') {
    if (!a.session) return usage('advise needs --session');
    const m = readMarker(a.session);
    process.stdout.write(`${compactAdvice({ ctx: contextOf(a.transcript || findTranscript(a.session)), minTokens, verified: !!m && m.reason !== 'pre-compact', reason: m && m.reason })}\n`);
    return 0;
  }

  return usage(`unknown command ${cmd || '(none)'}`);
}

if (isMain(import.meta.url)) {
  let code = 1;
  try { code = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`checkpoint: ${e && e.message}\n`); }
  process.exitCode = code;
}
