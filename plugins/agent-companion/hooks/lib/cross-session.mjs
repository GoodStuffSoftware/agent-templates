// A message from another Claude session reaches a session as a user turn. The
// harness writes it as
//   Another Claude session sent a message:\n<cross-session-message from="..." name="...">\n...
// (a teammate relay uses <teammate-message teammate_id="...">). It is not typed by
// the operator, so no hook may score it as an operator prompt or harvest
// directives from it. Pure string work, no I/O.

const LEAD_IN = 'Another Claude session sent a message';
const OPEN = /<(cross-session-message|teammate-message)\b/;

// True when `text` is, or starts with, a cross-session message. Also true when
// the wrapper tag opens within the first 200 characters (a relay may prepend a line).
export function isCrossSessionMessage(text) {
  const t = String(text ?? '').trimStart();
  if (!t) return false;
  if (t.startsWith(LEAD_IN)) return true;
  const m = OPEN.exec(t.slice(0, 200));
  return !!m;
}

// Names a reply may be addressed to: every `from` and `name` attribute of a
// <cross-session-message> opening tag, and every teammate_id of a <teammate-message>.
export function crossSessionSenders(text) {
  const out = [];
  const s = String(text ?? '');
  for (const tag of s.matchAll(/<cross-session-message\b([^>]*)>/g)) {
    for (const a of tag[1].matchAll(/\b(from|name)="([^"]*)"/g)) if (a[2]) out.push(a[2]);
  }
  for (const tag of s.matchAll(/<teammate-message\b([^>]*)>/g)) {
    for (const a of tag[1].matchAll(/\bteammate_id="([^"]*)"/g)) if (a[1]) out.push(a[1]);
  }
  return [...new Set(out)];
}
