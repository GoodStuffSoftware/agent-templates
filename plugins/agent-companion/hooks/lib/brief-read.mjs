// Reading a helper's brief: the first user message of its own transcript, and what its TYPE and BUDGET lines declare.
// Used by the long-run note, keep-warm, the plan allowance and the other hooks that need the brief.
import { openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { briefDeclarations, declarationValue, splitBudget, briefAllowancePct, BUDGET_STEPS_SRC } from './brief-directives.mjs';

export const BUDGET_MIN = 10; // a BUDGET: <n> under this is ignored, unless a percent stands beside it
const BRIEF_HEAD_BYTES = [64 * 1024, 1024 * 1024];

// The first user message of the helper's transcript, as text ('' when unreadable).
// Reads only the head of the file: the brief is the first record.
export function readBrief(path) {
  if (!path) return '';
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    for (const want of BRIEF_HEAD_BYTES) { // a small read first: the brief is usually well under 64 KB
      const len = Math.min(size, want);
      if (!len) return '';
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, 0);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"type":"user"')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || rec.type !== 'user') continue;
        const c = rec.message?.content;
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
        return '';
      }
      if (len >= size) return '';
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

// { type: string | null, budget: number | null } from the brief's directive lines.
export function briefStepInfo(brief) {
  const decls = briefDeclarations(String(brief || ''));
  const tm = declarationValue(decls, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
  // Digits, optionally followed by a call unit, and nothing else on the line: "BUDGET: 1,000 tool calls",
  // "2.5 hours" or "30 minutes" are not step counts and declare nothing. Under BUDGET_MIN is ignored too, except beside a
  // percent (`BUDGET: 3%, 5 calls`): a number the brief wrote next to an allowance is a step count of that size.
  // A `BUDGET: <n>%` allowance (lib/plan-allowance.mjs) is not a step count: its percent part is taken off the line first.
  const split = decls.BUDGET ? splitBudget(decls.BUDGET.rest) : null;
  const bm = split
    ? declarationValue({ BUDGET: { ...decls.BUDGET, rest: split.stepRest } }, 'BUDGET', BUDGET_STEPS_SRC)
    : null;
  const budget = bm ? Number(bm[1]) : null;
  const min = split && split.pct !== null ? 1 : BUDGET_MIN;
  return { type: tm ? tm[1].toLowerCase() : null, budget: budget >= min ? budget : null };
}

// A brief that gives a percent allowance (`BUDGET: 3%`) and no step value. Such a helper gets no long-run note. The allowance note it was shown says so (hooks/lib/plan-allowance.mjs).
export function briefAllowanceOnly(brief) {
  return briefStepInfo(brief).budget === null && briefAllowancePct(brief) !== null;
}
