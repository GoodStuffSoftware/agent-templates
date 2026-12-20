// Whether the index has symbols (definitions, outline, references), and if not, why. A silent zero hid a fault in 0.36.18: every file was stored
// as identifiers only because the parser was never installed, and `search --kind def` answered "no match" as if the name did not exist.
// Read-only: counts rows and reads the grammar folder; no network, no writes.
import { grammarStatus, noNet, readParseFailures } from './grammars.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { refillCounts, refillUnreadable, workLanguages } from './indexer.mjs';

/** Above this many waiting rows nobody checks which are unreadable (one lstat each, on every search): the fill is clearly still running. */
export const UNREADABLE_CHECK_MAX = 1000;
import { codeIndexDir } from './db.mjs';

const when = (ms, now = Date.now()) => {
  const s = Math.round((ms - now) / 1000);
  if (s <= 0) return 'at the next build';
  return s < 5400 ? `in ${Math.max(1, Math.round(s / 60))} min` : `in ${Math.round(s / 3600)} h`;
};

/**
 * opts: { dir, cfg, now, repoIds } (repoIds: count only the folders of these repositories, for the note of one search).
 * { state, files, withSymbols, symbols, pending, waiting, tried, missing, text, hint }
 * state: 'none' (no parsed-language files indexed), 'off' (no parser installed), 'partial' (some grammars missing),
 *        'filling' (parser installed, old files still being given symbols), 'on'.
 * text is the one status line; hint is the one-line note for an empty def, refs or outline answer ('' when symbols are fine).
 */
export function symbolsState(db, { dir, cfg, now = Date.now(), repoIds = null, unreadableMax = UNREADABLE_CHECK_MAX } = {}) {
  const g = grammarStatus({ cfg, dir });
  // Only rows a live folder holds count. repoIds (a search passes the repositories it searched) narrows that to their folders.
  const raw = refillCounts(db, workLanguages(g), { repoIds, reread: false });
  // Rows the last complete fill pass found no readable file for (their file changed, moved or is gone) cannot be filled now: they are not "to go"
  // (the note comes from index-worker.mjs fillState). That note is a total over all repositories, so for one repository's count the same rows are found
  // again with the refill's own selection (indexer.mjs refillUnreadable, one lstat per row); it does not read the note, so an old note is harmless.
  let orphaned = 0;
  // Above unreadableMax waiting rows that check is skipped (the count stays as it is): an 18,000-row first fill would cost seconds per search.
  if (repoIds && raw.pending > 0 && raw.pending <= unreadableMax) { try { orphaned = Math.max(0, Math.min(raw.pending, refillUnreadable(db, Object.keys(raw.byLanguage), { repoIds }))); } catch { /* count them all */ } }
  else if (!repoIds && raw.pending > 0) { try { orphaned = Math.max(0, Math.min(raw.pending, Number(JSON.parse(readFileSync(join(codeIndexDir(), 'fill-state.json'), 'utf8')).orphans) || 0)); } catch { /* no note */ } }
  const c = { ...raw, pending: raw.pending - orphaned };
  const withSymbols = Number(db.prepare("SELECT COUNT(*) AS n FROM content WHERE parse = 'ok'").get().n);
  const symbols = Number(db.prepare('SELECT COUNT(*) AS n FROM symbol').get().n);
  const base = { withSymbols, symbols, pending: c.pending, waiting: c.waiting, tried: c.tried, missing: g.missing, installed: g.languages, errors: g.state.errors, nextTry: g.state.nextAt || 0 };
  const err = Object.entries(g.state.errors).map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`).join('; ');
  const retry = noNet() && !g.state.nextAt ? 'downloads are switched off (AGENT_COMPANION_GRAMMAR_FETCH_NO_NET)' : g.state.nextAt ? `next download try ${when(g.state.nextAt, now)}` : 'the next build downloads them';
  if (!withSymbols && !c.pending && !c.waiting) return { ...base, state: 'none', text: 'symbols: none yet (no source files in a supported language are indexed)', hint: '' };
  if (!g.runtime || !g.languages.length) {
    const why = err || 'the parser has not been downloaded yet';
    return { ...base, state: 'off', text: `symbols: OFF, parser not installed (${why}); ${retry}. ${c.waiting} file(s) wait for it. Text and file search work; definitions, outline and references find nothing until then`,
      hint: `note: symbols are off (parser not installed${err ? `: ${err}` : ''}); an empty definition answer here means nothing. Use --kind text or grep` };
  }
  const miss = g.missing.filter((m) => m !== 'runtime');
  if (c.pending > 0) {
    const stuck = Object.entries(readParseFailures(dir)).filter(([l]) => c.byLanguage[l]).map(([l, f]) => `${l}: ${f.reason.slice(0, 80)}`);
    if (stuck.length) return { ...base, state: 'filling', stuck, text: `symbols: filling is stopped for ${stuck.join('; ')}: the parser does not load, so ${c.pending} file(s) wait and are tried again at the next start; ${withSymbols} file(s) done. Definition and outline answers cover only the finished files for now`,
      hint: `note: symbols are not filling for ${stuck.map((x) => x.split(':')[0]).join(', ')} (the parser does not load); a missing definition may just not be indexed yet. Try --kind text` };
    return { ...base, state: 'filling', text: `symbols: filling in the background, ${withSymbols} file(s) done, ${c.pending} to go${miss.length ? `; no grammar yet for ${miss.join(', ')} (${retry})` : ''}. Definition and outline answers cover only the finished files for now`,
      hint: `note: symbols are still filling (${c.pending} file(s) to go); a missing definition may just not be indexed yet. Try --kind text` };
  }
  if (miss.length) {
    return { ...base, state: 'partial', text: `symbols: on for ${g.languages.join(', ')}; no grammar yet for ${miss.join(', ')}${err ? ` (${err})` : ''}; ${retry}. ${c.waiting} file(s) wait`,
      hint: c.waiting ? `note: no grammar installed yet for ${miss.join(', ')}; definitions in those languages are not indexed. Try --kind text` : '' };
  }
  return { ...base, state: 'on', text: `symbols: on, ${withSymbols} file(s), ${symbols} symbol(s)${c.tried ? `; ${c.tried} file(s) could not be parsed (too large or a parse error) and stay text-only` : ''}${orphaned ? `; ${orphaned} old file version(s) wait for their file to be back` : ''}`, hint: '' };
}
