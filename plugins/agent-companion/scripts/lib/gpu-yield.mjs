// When a running graphics-card job gives way to a program outside the queue.
// A pure step function: no clock, no files, no processes. The caller feeds in
// the readings and acts on the answer. The state is a plain JSON object.
//
//   yieldStep(state, input, cfg) -> { state, action, text }
//   action: 'none' | 'pause' | 'resume'
// Pausing is the only way of giving way. A job whose own card memory (input jobMemMb) is under minJobMemMb is never paused:
// pausing it would free nothing. A job that is already paused is not affected by that.

export const YIELD_DEFAULTS = Object.freeze({
  minGapMs: 5000, // two readings count only when this far apart
  minJobMemMb: 1024, // a job holding less card memory than this is not paused (it frees nothing)
  quietMs: 120000, // quiet time before a paused job goes on
  unknownResetMs: 120000, // only unreadable this long: the count starts over
  unknownResumeMs: 30 * 60000, // only unreadable this long while paused: go on
  memHeadroomMb: 2048,
});

const PAUSE_AFTER = 2; // outside readings in a row before a pause (one reading is a blip)

/** True while a running job has outside readings counted but not enough yet: the next reading decides, so it should come soon. */
export function awaitingConfirm(state) {
  return !!state && state.phase === 'running' && state.count >= 1 && state.count < PAUSE_AFTER;
}

export function initialYieldState() {
  return {
    phase: 'running', // running | paused | ended
    count: 0, // outside readings in a row
    lastCountAt: null,
    unknownSince: null,
    program: null,
    pausedAt: null,
    pausedBeforeMs: 0,
    pausedMs: 0,
    quietSince: null,
    unreadableSince: null,
  };
}

const programOf = (outside) => {
  const raw = outside && typeof outside === 'object' ? outside.name : outside;
  return String(raw || 'a program').replace(/\.exe$/i, '');
};

function span(ms) {
  const s = Math.round(ms / 1000);
  if (s % 60 === 0) {
    const m = s / 60;
    return m === 1 ? '1 minute' : `${m} minutes`;
  }
  return s === 1 ? '1 second' : `${s} seconds`;
}

const isProgram = (o) => o !== null && o !== undefined && o !== 'unknown';

function memoryNote(input, c) {
  const { ramFreeMb, jobMemMb } = input;
  if (typeof ramFreeMb !== 'number' || typeof jobMemMb !== 'number') return '';
  if (ramFreeMb >= jobMemMb + c.memHeadroomMb) return '';
  return ' The PC is short of memory while the job is paused, and the job can be cancelled on the page.';
}

export function yieldStep(state, input, cfg = {}) {
  const c = { ...YIELD_DEFAULTS, ...cfg };
  const s = { ...initialYieldState(), ...(state || {}) };
  const { now, outside, fits, jobEnded } = input;
  const out = (action, text = '') => ({ state: s, action, text });

  if (s.phase === 'ended') return out('none');
  if (jobEnded) {
    if (s.phase === 'paused') s.pausedMs = s.pausedBeforeMs + (now - s.pausedAt);
    s.phase = 'ended';
    return out('none');
  }
  if (isProgram(outside)) s.program = programOf(outside);
  const who = s.program || 'a program';

  if (s.phase === 'running') {
    if (outside === 'unknown') {
      if (s.unknownSince === null) s.unknownSince = now;
      else if (now - s.unknownSince >= c.unknownResetMs) {
        s.count = 0;
        s.lastCountAt = null;
        s.unknownSince = now;
      }
      return out('none');
    }
    s.unknownSince = null;
    if (!isProgram(outside)) {
      s.count = 0;
      s.lastCountAt = null;
      return out('none');
    }
    if (s.lastCountAt === null || now - s.lastCountAt >= c.minGapMs) {
      s.count += 1;
      s.lastCountAt = now;
    }
    if (s.count < PAUSE_AFTER) return out('none');
    if (typeof input.jobMemMb === 'number' && input.jobMemMb < c.minJobMemMb) return out('none'); // nothing to free: the count stays
    return pause(s, now, out, `${who} is using the graphics card, so the job is paused and goes on ${span(c.quietMs)} after it stops.`, input, c);
  }

  // paused
  s.pausedMs = s.pausedBeforeMs + (now - s.pausedAt);
  const unreadable = outside === 'unknown' || fits === null || fits === undefined;
  if (unreadable) {
    if (s.unreadableSince === null) s.unreadableSince = now;
  } else s.unreadableSince = null;

  if (isProgram(outside)) s.quietSince = null;
  else if (outside === null && s.quietSince === null) s.quietSince = now;

  if (s.unreadableSince !== null && now - s.unreadableSince >= c.unknownResumeMs) {
    return resume(s, now, out, `The graphics card can no longer be read, so the job goes on after waiting ${span(c.unknownResumeMs)}.`);
  }
  if (outside === null && fits === true && s.quietSince !== null && now - s.quietSince >= c.quietMs) {
    return resume(s, now, out, `${who} has stopped using the graphics card, so the job goes on.`);
  }

  let text;
  if (isProgram(outside)) text = `${who} is using the graphics card, so the job is paused and goes on ${span(c.quietMs)} after it stops.`;
  else if (outside === 'unknown') text = 'The job is paused; the graphics card cannot be read right now, so it waits.';
  else if (fits === false) text = `${who} has stopped using the graphics card, but there is not enough free graphics memory yet, so the job stays paused.`;
  else if (fits === null || fits === undefined) text = 'The job is paused; the free graphics memory cannot be read right now, so it waits.';
  else text = `${who} has stopped using the graphics card, so the job is paused and goes on ${span(c.quietMs)} after that.`;
  return out('none', text + memoryNote(input, c));
}

function pause(s, now, out, text, input, c) {
  s.phase = 'paused';
  s.pausedAt = now;
  s.pausedMs = s.pausedBeforeMs;
  s.quietSince = null;
  s.unreadableSince = null;
  s.count = 0;
  s.lastCountAt = null;
  s.unknownSince = null;
  return out('pause', text + memoryNote(input, c));
}

function resume(s, now, out, text) {
  s.pausedBeforeMs += now - s.pausedAt;
  s.pausedMs = s.pausedBeforeMs;
  s.phase = 'running';
  s.pausedAt = null;
  s.quietSince = null;
  s.unreadableSince = null;
  s.count = 0;
  s.lastCountAt = null;
  s.unknownSince = null;
  return out('resume', text);
}
