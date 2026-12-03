// PostToolUseFailure on mcp__*: when a call fails because its server looks down or disconnected,
// add reconnect guidance next to the error. Advisory only: never blocks, fails open.
// Rules: hooks/lib/mcp-failure.mjs. Option mcp_failure_hint (default true) turns it off.
import { writeFileSync, readFileSync, unlinkSync, statSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readStdin, opt, passthrough, appendLog, callerIsSubagent, stateDir, writeTextAtomic, writeAndExit } from './lib/context.mjs';
import {
  serverOf, classify, decide, noticeText, extraHintFor, pruneOld, DEFAULT_IGNORE, DEFAULT_EXTRA_HINTS,
} from './lib/mcp-failure.mjs';

function takeLock(file, nowMs, cooldownMs) {
  for (let i = 0; i < 2; i += 1) {
    try { writeFileSync(file, String(nowMs), { flag: 'wx' }); return true; } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      let at = 0;
      try { at = Number(readFileSync(file, 'utf8')) || statSync(file).mtimeMs; } catch { /* gone: retry */ }
      if (at && nowMs - at < cooldownMs) return false;
      try { unlinkSync(file); } catch { /* another process took it */ }
    }
  }
  return false;
}

try {
  if (!opt('mcp_failure_hint', true)) passthrough();
  const p = readStdin();
  const tool = String(p.tool_name ?? '');
  if (!tool.startsWith('mcp__')) passthrough();
  const server = serverOf(p);
  if (!server) passthrough();
  const ignoreRaw = String(opt('mcp_failure_ignore_servers', '') ?? '').trim();
  const ignore = ignoreRaw ? ignoreRaw.split(/[,\s]+/).filter(Boolean) : DEFAULT_IGNORE;
  const cls = classify(p, { ignore });
  const sid = String(p.session_id ?? '').replace(/[^\w-]/g, '_').slice(0, 80) || 'nosession';
  const agentId = p.agent_id ? String(p.agent_id) : null;
  const now = Date.now();
  const cdRaw = opt('mcp_failure_cooldown_min', 30);
  const cdMin = cdRaw === '' || cdRaw == null ? NaN : Number(cdRaw);
  const cooldownMs = (Number.isFinite(cdMin) && cdMin >= 0 ? cdMin : 30) * 60000; // 0 = no cooldown (the hour cap still holds)
  let told = false;
  let text = '';
  if (cls === 'connection') {
    const dir = join(stateDir(), 'mcp-failure-told');
    try { mkdirSync(dir, { recursive: true }); } catch { /* fail open */ }
    pruneOld(dir, now);
    const key = `${agentId || 'main'}|${server}`;
    const lock = join(dir, `${sid}.${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
    if (takeLock(lock, now, cooldownMs)) {
      const file = join(dir, `${sid}.json`);
      // The per-agent hour list is shared across servers: read-modify-write it under one short lock.
      const slock = `${file}.lock`;
      let held = false;
      for (let i = 0; i < 20 && !held; i += 1) {
        try { writeFileSync(slock, String(now), { flag: 'wx' }); held = true; } catch (e) {
          if (e?.code !== 'EEXIST') break;
          try { if (Date.now() - statSync(slock).mtimeMs > 2000) unlinkSync(slock); } catch { /* gone */ }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
      }
      let state = {};
      let d;
      try {
        try { state = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first failure */ }
        d = decide({ state, key, agentKey: agentId || 'main', nowMs: now, cooldownMs, hourCap: 3 });
        writeTextAtomic(file, JSON.stringify(d.state));
      } finally { if (held) { try { unlinkSync(slock); } catch { /* ignore */ } } }
      if (d.tell) {
        let hints = DEFAULT_EXTRA_HINTS;
        const raw = String(opt('mcp_failure_extra_hints', '') ?? '').trim();
        if (raw) { try { hints = JSON.parse(raw); } catch { /* keep default */ } }
        text = noticeText({ server, error: p.error, subagent: callerIsSubagent(p), extraHint: extraHintFor(server, hints) });
        told = true;
      }
    }
  }
  appendLog('mcp-failure.jsonl', {
    at: new Date(now).toISOString(),
    session_id: String(p.session_id ?? ''),
    agent_id: agentId,
    server,
    class: cls,
    told,
  });
  if (told) {
    writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: text } }));
  }
} catch {
  // fail open
}
passthrough();
