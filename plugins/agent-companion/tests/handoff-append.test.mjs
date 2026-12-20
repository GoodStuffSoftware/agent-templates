// hooks/lib/handoff-append.mjs: the strict parser for the Bash commands a worker stopped at its hard limit may still run for its handoff, and the
// brief reader that names its one deliverable. Invented names and paths only. The last block runs every accepted command in a real bash on a temp
// folder and checks that exactly the expected file changed (skipped when no bash is found).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { briefDeliverable, pathKey, samePath, shellHandoffCheck } from '../hooks/lib/handoff-append.mjs';

const R = 'C:/work/rec/ab12-auto-handoff.md';
const D = 'C:/work/out/task-review.md';
const own = { record: R, deliverable: D };
const sub = (s, r = R, d = D) => s.replaceAll('{R}', r).replaceAll('{D}', d);
const check = (cmd, platform = 'win32', o = own) => shellHandoffCheck(cmd, o, platform);
const accepts = (cmd, platform, o) => assert.equal(check(cmd, platform, o), null, `should be accepted: ${JSON.stringify(cmd)}`);
const refuses = (cmd, why, platform, o) => {
  const r = check(cmd, platform, o);
  assert.equal(typeof r, 'string', `should be refused: ${JSON.stringify(cmd)}`);
  assert.ok(r.length > 8, 'a reason a worker can act on');
  if (why) assert.match(r, why, `reason for ${JSON.stringify(cmd)}: ${r}`);
};
const LT = String.fromCharCode(0x3c);
const E_ACUTE = String.fromCharCode(233);
const KELVIN = String.fromCharCode(0x212a);

// Each accepted command, with the file it changes in a real shell: 'rec', 'del', 'both' or 'none'.
const ACCEPTED = [
  ["echo 'a note' >> {R}", 'rec'],
  ['echo -n "x y" >> "{R}"', 'rec'],
  ["echo -e 'a\\tb' >> {R}", 'rec'],
  ["printf '%s\\n' one two >> {R}", 'rec'],
  ["cat >> {R} <<'EOF'\nline $HOME `date` \"q\" 'z' \\n \\\nEOF", 'rec'],
  ["cat <<'EOF' >> {R}\nbody\nEOF", 'rec'],
  ['cat <<"EOF" >> {R}\nbody\nEOF', 'rec'],
  ["cat >> {R} <<'EOF'\nEOFX\n EOF\neof\nEOF\n", 'rec'],
  ['echo hi > {D}', 'del'],
  ['echo hi >> {D}', 'del'],
  ["cat > {D} <<'E'\n# title\nE\ntail -n 2 {D}", 'del'],
  ["cat >> {D} <<'E'\nmore\nE", 'del'],
  ['echo a >> {R}; echo done && tail -n 2 {R}\ncat {R}\nwc -l {R}', 'rec'],
  ["cat >> {R} <<'EOF' && tail -3 {R}\nbody\nEOF\necho ok", 'rec'],
  ["cat >> {R} <<'EOF'; echo ok\nbody\nEOF\ntail -n 1 {R}\n\n", 'rec'],
  ['echo a >> {R}; echo b > {D}', 'both'],
  ["cat >> {R} <<'A'\nfirst\nA\ncat > {D} <<'B'\nsecond\nB\nwc -c {D}", 'both'],
  ['echo a >> {R} &&\necho b >> {R}', 'rec'],
  ['tail -n 3 {R}', 'none'], ['tail -2 {R}', 'none'], ['tail -n +2 {R}', 'none'], ['tail -c 10 {R}', 'none'],
  ['wc -l {R}', 'none'], ['wc -c {R}', 'none'], ['wc -w {R}', 'none'], ['cat {R}', 'none'], ['cat {D}', 'none'],
  ['sed -n 2p {R}', 'none'], ["sed -n '1,2p' {R}", 'none'], ["sed -n '2,$p' {R}", 'none'],
  ['grep -n -i NOTE {R}', 'none'], ['grep -c a {R}', 'none'], ["grep -E -A 1 'a|b' {R}", 'none'], ['grep -o x {R}', 'none'], ['grep -nB1 beta {R}', 'none'],
  ['ls {R}', 'none'], ['ls -l {R}', 'none'], ['ls -la {R}', 'none'],
  ['echo before; tail -n 1 {R}; echo after', 'none'],
  ['tail -n 5 {R} | cut -c1-20', 'none'], ['grep -n a {R} | head -3', 'none'], ['cat {R} | head -n 2 | tail -1', 'none'], ['cat {R} | cut -c 1,3-5', 'none'],
  ['F="{R}"; echo hi >> "$F"', 'rec'], ['F={R}; tail -n 2 ${F}', 'none'],
  ['A="{R}"; B="{D}"; echo x >> $A; echo y > $B; tail -1 "${B}"', 'both'],
  ['P="{R}"\ncat {D} && echo ok >> "$P"', 'rec'],
  ['Q=ab\necho "$Q" and \'$Q\' >> {R}', 'rec'],
  ['f="{R}"; wc -l $f; grep -nE "^#" $f; tail -n 6 $f | cut -c1-300', 'none'],
  ['echo a >> {R}\n\n\necho b >> {R}\n', 'rec'],
  ['echo "' + E_ACUTE + ' caf' + E_ACUTE + '" >> {R}', 'rec'],
];

for (const [cmd, ] of ACCEPTED) test(`accepted: ${JSON.stringify(sub(cmd)).slice(0, 80)}`, () => accepts(sub(cmd)));

test('accepted: a path through a directory variable, as a prefix', () => {
  accepts('P="C:/work/rec"; echo hi >> "$P/ab12-auto-handoff.md"');
  accepts('P="C:/work"; echo hi >> $P/out/task-review.md');
});

test('record: only an append; the deliverable may be overwritten', () => {
  refuses(sub('echo a > {R}'), /only appended/);
  refuses(sub("cat > {R} <<'E'\nx\nE"), /only appended/);
  accepts(sub('echo a > {D}'));
  refuses(sub('echo a >| {D}'), /redirect form/);
});

test('refused: a pipe, background job, ||, expansion, glob, home, subshell, braces, comment', () => {
  refuses(sub('echo a >> {R} | cat'), /after a write/);
  refuses(sub('cat {R} | sed s/a/b/'), /after a pipe only/);
  refuses(sub('cat {R} | tee {D}'), /after a pipe only/);
  refuses(sub('cat {R} | head {D}'), /option|shape/);
  refuses(sub('cat {R} | cut -f1'), /option/);
  refuses(sub('echo a | cat'), /pipe/);
  refuses(sub('echo a >> {R} &'), /lone &/);
  refuses(sub('echo a >> {R} &> /dev/null'), /lone &/);
  refuses(sub('echo a >> {R} || echo b'), /\|\|/);
  refuses(sub('echo $HOME >> {R}'), /\$ here/);
  refuses(sub('echo "$(date)" >> {R}'), /\$ here/);
  refuses(sub('echo `date` >> {R}'), /backtick/);
  refuses(sub('echo "`date`" >> {R}'), /backtick/);
  refuses(sub("echo $'a' >> {R}"), /\$ here/);
  refuses(sub('echo a >> {R}*'), /wildcard/);
  refuses(sub('cat {R}?'), /wildcard/);
  refuses(sub('cat C:/work/rec/[a]b.md'), /wildcard/);
  refuses(sub('echo ~ >> {R}'), /home/);
  refuses(sub('(echo a >> {R})'), /subshell/);
  refuses(sub('{ echo a; } >> {R}'), /brace/);
  refuses(sub('echo {a,b} >> {R}'), /brace/);
  refuses(sub('echo a >> {R} # note'), /comment/);
  refuses(sub('echo a >> {R}\\\n'), /backslash/);
  refuses(sub('! echo a >> {R}'), /!/);
  refuses(sub('echo "a >> {R}'), /unterminated/);
});

test('refused: redirects other than the allowed ones', () => {
  refuses(sub('echo a >> {R} 2>/dev/null'), /glued|redirect/);
  refuses(sub('echo a >> {R} 2>&1'), /glued|redirect/);
  refuses(sub('echo a 2>> {R}'), /glued/);
  refuses(sub('echo a>> {R}'), /glued/);
  refuses(sub('echo a >> {R} >> {D}'), /second redirect/);
  refuses(sub('echo a >> {R} > /dev/null'), /second redirect/);
  refuses(sub('echo a >>> {R}'), /redirect form/);
  refuses(sub('echo a >&2'), /redirect form/);
  refuses(sub('cat < {R}'), /heredoc|</);
  refuses(sub("cat <<< hello >> {R}"), /heredoc|</);
  refuses(sub("cat >> {R} <<-'E'\nx\nE"), /heredoc|</);
  refuses(sub('cat >> {R} <<EOF\nx\nEOF'), /quoted delimiter/);
  refuses(sub("cat >> {R} <<'EOF'x\nbody\nEOF"), /quoted delimiter/);
  refuses(sub("cat >> {R} <<'two words'\nbody\ntwo words"), /quoted delimiter/);
  refuses(sub("cat >> {R} <<'A' <<'B'\nx\nA\ny\nB"), /one heredoc per line/);
  refuses(sub('echo a >> {R} >'), /no file|redirect/);
  refuses(sub('>> {R}'), /not a command/);
  refuses(sub('echo a >> <(date)'), /redirect form|\(|</);
});

test('refused: a heredoc that is not closed, or whose rest holds other commands', () => {
  refuses(sub("cat >> {R} <<'EOF'\nbody"), /closing line/);
  refuses(sub("cat >> {R} <<'EOF'"), /never opened|body/);
  refuses(sub("cat >> {R} <<'EOF'\nbody\nEOF\nrm {R}"), /rm/);
  refuses(sub("cat >> {R} <<'EOF'\nbody\nEOF\nmore text\nEOF"), /not a command/);
  refuses(sub("cat <<'EOF'\nbody\nEOF"), /not a write form/);
  refuses(sub('cat >> {R}'), /not a write form/);
  refuses(sub("tail {R} <<'E'\nx\nE"), /not a write form/);
  refuses(sub("echo a >> {R} <<'E'\nx\nE"), /not a write form/);
  refuses(sub("cat -n >> {R} <<'E'\nx\nE"), /not a write form/);
});

test('heredoc body: a delimiter inside a line, dollar, backticks, quotes and non-ASCII are plain text', () => {
  accepts(sub("cat >> {R} <<'EOF'\nEOFX and xEOF\n  EOF\n$(rm -rf x) `rm` \"a\" 'b' ${F} \\$ \\\n" + E_ACUTE + '\nEOF'));
  accepts(sub("cat >> {R} <<'EOF'\nline\r\nsecond\r\nEOF"));
});

test('CRLF: a carriage return in the command line is refused', () => {
  refuses(sub('echo a >> {R}\r\necho b >> {R}\r\n'), /carriage return/);
  refuses(sub("cat >> {R} <<'EOF'\r\nbody\r\nEOF\r\n"), /carriage return/);
  refuses(sub("cat >> {R} <<'EOF'\nbody\r\nEOF\r\n"), /closing line/);
});

test('refused: any other command, git, cd, an assignment in front, a built-up command name', () => {
  refuses(sub('rm {R}'), /not a command/);
  refuses(sub('git status'), /not a command/);
  refuses(sub('echo a >> {R}; git commit -m x'), /not a command/);
  refuses(sub('cd C:/work/rec; echo a >> {R}'), /not a command/);
  refuses(sub('FOO=1 echo a >> {R}'), /assignment/);
  refuses(sub("'echo' a >> {R}"), /not a command/);
  refuses(sub('"ec""ho" a >> {R}'), /not a command/);
  refuses(sub('e\\cho a >> {R}'), /backslash/);
  refuses(sub('node -e 1'), /not a command/);
  refuses(sub('tee {R}'), /not a command/);
  refuses(sub('sort {R}'), /not a command/);
  refuses(sub('cp {R} {D}'), /not a command/);
  refuses(sub('echo a >> {R}; ls'), /ls: the words/);
});

test('refused: two different files read, a file that is not an own file, a third path', () => {
  refuses(sub('tail -n 2 C:/work/other/notes.md'), /neither/);
  refuses(sub('echo a >> C:/work/other/notes.md'), /neither/);
  refuses(sub('echo a >> {R}; cat C:/work/other/notes.md'), /neither/);
  refuses(sub('cat {R} {D}'), /shape/);
  refuses(sub('cat'), /shape/);
  refuses(sub('cat -'), /option/);
  refuses(sub('echo a >> a.md'), /neither/);
  refuses(sub('echo a >> {R}.bak'), /neither/);
});

test('refused: text alone touches no own file; assignments alone too', () => {
  refuses('echo only text', /none of your own files/);
  refuses("printf 'x\\n'; echo y", /none of your own files/);
  refuses(sub('F="{R}"'), /none of your own files/);
  refuses(sub('F="{R}"; echo hi'), /none of your own files/);
});

test('option allow-lists: tail, cat, wc, sed, grep, echo, printf, ls', () => {
  for (const c of ['tail -f {R}', 'tail -n 5 -f {R}', 'tail -F {R}', 'tail --follow {R}', 'tail -n -5 {R}', 'tail -n5 {R}', 'tail -q {R}', 'tail -s 1 {R}',
    'cat -n {R}', 'cat -A {R}', 'cat -- {R}', 'wc -L {R}', 'wc --files0-from={R}', 'wc -lL {R}',
    'sed -i s/a/b/ {R}', "sed -n -i '1p' {R}", "sed -n 'w C:/work/out/x' {R}", "sed -n '1w x' {R}", "sed -n '1e' {R}", "sed -n 'e echo' {R}", "sed -n '1,2p;3p' {R}",
    "sed -n -e 1p {R}", 'sed 1p {R}', "sed -n '$p' {R}", "sed -n '1,$' {R}", "sed -n '/a/p' {R}", "sed -n '1,2P' {R}", 'sed -n -f x {R}', 'sed -s -n 1p {R}',
    'grep -f x {R}', 'grep -r a {R}', 'grep -e a {R}', 'grep -- -x {R}', 'grep -x a {R}', 'grep -P a {R}', 'grep -l a {R}', 'grep --include=x a {R}', 'grep -n -A x a {R}',
    'grep a', 'grep a {R} {D}', 'grep -n {R}', 'grep -i -- a {R}', 'grep a {R} -f x',
    'echo -x hi >> {R}', 'echo --help >> {R}', 'echo -- a >> {R}', 'echo -nx a >> {R}', 'printf -v x a >> {R}', 'printf >> {R}', 'printf -- a >> {R}', 'printf "-n" >> {R}',
    'ls -R {R}', 'ls -a {R}', 'ls', 'ls {R} {D}', 'ls -lh {R}']) refuses(sub(c), undefined, 'win32');
  accepts(sub("grep -n 'a|b' {R}"));
  accepts(sub("echo - >> {R}"));
  accepts(sub("echo '- item' >> {R}"));
  accepts(sub("echo 'two -n words' -e >> {R}"));
});

test('filters after a reader: only cut -c, head and tail with a count, and no file', () => {
  for (const c of ['cat {R} | head', 'cat {R} | head -n x', 'cat {R} | head -c 5', 'cat {R} | tail -f', 'cat {R} | cut -d a -f 1', 'cat {R} | cut -c',
    'cat {R} | head -3 {D}', 'cat {R} | head -3 > {D}', "cat {R} | head -3 <<'E'\nx\nE", 'echo a | head -1', 'cat {R} |', 'cat {R} |& head -1', 'cat {R} | | head -1'])
    refuses(sub(c));
  accepts(sub('cat {R} | head -n 3 | cut -c1-20'));
});

test('variables: only a one-letter name assigned earlier in the command, to a plain literal', () => {
  refuses(sub('echo ${F:-x} >> {R}'), /\$ here/);
  refuses(sub('F=a; echo $Fx >> {R}'), /\$ here/);
  refuses(sub('F=a; echo $F_x >> {R}'), /\$ here/);
  refuses(sub('echo $G >> {R}'), /\$ here/);
  refuses(sub('echo "$F" >> {R}; F={R}'), /not assigned earlier/);
  refuses(sub('F={R}; echo "$G" >> $F'), /not assigned earlier/);
  refuses(sub('F={R}; echo $1 >> $F'), /\$ here/);
  refuses(sub('F={R}; echo $$ >> $F'), /\$ here/);
  refuses(sub('F={R}; echo ${F}${} >> $F'), /\$ here/);
  refuses(sub('FF={R}; echo a >> $FF'), /assignment|\$ here/);
  refuses(sub('PATH=/x; echo a >> {R}'), /assignment/);
  refuses(sub('_=x; echo a >> {R}'), /assignment/);
  refuses(sub('F="a b"; echo a >> {R}'), /variable value/);
  refuses(sub("F='a*'; echo a >> {R}"), /variable value/);
  refuses(sub('F=\'a"b\'; echo a >> {R}'), /variable value/);
  refuses(sub("F='a;b'; echo a >> {R}"), /variable value/);
  refuses(sub("F='~'; echo a >> {R}"), /variable value/);
  refuses(sub('F=; echo a >> {R}'), /variable value/);
  refuses(sub('F=$(date); echo a >> {R}'), /\$ here/);
  refuses(sub('F={R} echo a'), /assignment/);
  refuses(sub('F={R} G={D}'), /assignment/);
  refuses(sub('echo a >> {R} && F=x; echo b >> {R}'), /after &&/);
  refuses(sub('F={R}; G=x | cat'), /assignment/);
  refuses(sub('F={R}; $F a'), /not a command|\$/);
  refuses(sub('F=echo; $F a >> {R}'), /not a command|\$/);
  refuses(sub('F=echo; "$F" a >> {R}'), /not a command/);
  accepts(sub("F={R}; echo '$F' >> $F"));
  accepts(sub('F={R}; echo "${F}" >> ${F}'));
  accepts(sub('F={R}; G=$F; echo a >> $G'));
  accepts(sub('F={R}; F={D}; echo a >> $F'));
  accepts(sub('F={R}\necho a >> $F'));
  assert.equal(check(sub('F="{R}"; F=/other/x; echo a >> $F')) !== null, true, 'a later value is the one compared');
  assert.equal(check(sub('F="{D}"; F="{R}"; echo a >> "$F"')), null);
});

test('size: too long and empty commands', () => {
  refuses('', /empty/);
  refuses('  \n ', /empty/);
  refuses(sub('echo ' + 'a'.repeat(70000) + ' >> {R}'), /too long/);
  assert.equal(shellHandoffCheck(null, own, 'win32') !== null, true);
  refuses(sub('echo a >> {R}'), /no handoff record/, 'win32', { record: null, deliverable: null });
});

test('either own file may be unknown: then nothing on it passes', () => {
  accepts(sub('echo a >> {R}'), 'win32', { record: R });
  refuses(sub('echo a >> {D}'), /neither/, 'win32', { record: R });
  accepts(sub('echo a > {D}'), 'win32', { deliverable: D });
  refuses(sub('echo a >> {R}'), /neither/, 'win32', { deliverable: D });
  refuses(sub('echo a >> {R}'), /no handoff record/, 'win32', {});
});

test('record and deliverable naming the same file: the stricter rule (append only) holds', () => {
  refuses('echo a > C:/x/same.md', /only appended/, 'win32', { record: 'C:/x/same.md', deliverable: 'C:/x/same.md' });
  accepts('echo a >> C:/x/same.md', 'win32', { record: 'C:/x/same.md', deliverable: 'C:/x/same.md' });
});

test('path spellings on win32', () => {
  const rec = { record: 'C:/x/Rec-auto-handoff.md' };
  const spell = [
    'C:/x/Rec-auto-handoff.md', '"C:/x/Rec-auto-handoff.md"', "'C:\\x\\Rec-auto-handoff.md'", '"C:\\x\\Rec-auto-handoff.md"',
    '/c/x/Rec-auto-handoff.md', '"/c/x/Rec-auto-handoff.md"', 'c:/x/rec-auto-handoff.md', 'C:/X/REC-AUTO-HANDOFF.MD', 'C:/x//Rec-auto-handoff.md', 'C:/x/./Rec-auto-handoff.md',
    "'C:/x'/Rec-auto-handoff.md", '"C:\\\\x\\Rec-auto-handoff.md"',
  ];
  for (const p of spell) accepts(`echo a >> ${p}`, 'win32', rec);
  for (const p of spell) accepts(`tail -n 2 ${p}`, 'win32', rec);
  for (const p of ['C:\\x\\Rec-auto-handoff.md', 'C:\\\\x\\Rec-auto-handoff.md', '/d/x/Rec-auto-handoff.md', 'C:/x/../x/Rec-auto-handoff.md', 'x/Rec-auto-handoff.md',
    'Rec-auto-handoff.md', '//c/x/Rec-auto-handoff.md', 'C:x/Rec-auto-handoff.md', '"C:/x/Rec-auto-handoff.md/"', '"C:/x/Rec-auto-handoff.md."', '"C:/x/Rec-auto-handoff.md:s"',
    '"/cygdrive/c/x/Rec-auto-handoff.md"', '"C:/x/Rec-auto-handoff.md "', '"C:/x/Rec-auto-handoff.md~1"', '"//server/share/x/Rec-auto-handoff.md"', '"C:/x/*.md"'])
    refuses(`echo a >> ${p}`, undefined, 'win32', rec);
  refuses('echo a >> C:\\x\\Rec-auto-handoff.md', /backslash outside quotes/, 'win32', rec);
  refuses(`echo a >> "C:/x/${KELVIN.toLowerCase() === 'k' ? 'rec' : 'rec'}-auto-handoff.md"`, undefined, 'win32', { record: `C:/x/${KELVIN}ec-auto-handoff.md`.replace(KELVIN, 'k') });
});

test('path case: ASCII only (a look-alike letter that folds to ASCII in JavaScript is another file)', () => {
  assert.equal(samePath('C:/x/' + KELVIN + '.md', 'C:/x/k.md', 'win32'), false);
  assert.equal(samePath('C:/x/K.md', 'C:/x/k.md', 'win32'), true);
  assert.equal(samePath('C:/x/' + E_ACUTE + '.md', 'C:/x/' + E_ACUTE + '.md', 'win32'), true);
  assert.equal(samePath('C:/x/' + E_ACUTE + '.md', 'C:/x/' + E_ACUTE.toUpperCase() + '.md', 'win32'), false);
  refuses(`echo a >> C:/x/${KELVIN}.md`, undefined, 'win32', { record: 'C:/x/k.md' });
});

test('samePath and pathKey', () => {
  assert.equal(samePath('/c/x/y.md', 'C:\\x\\y.md', 'win32', { msysA: true }), true);
  assert.equal(samePath('/c/x/y.md', 'C:\\x\\y.md', 'win32'), false, 'a /c/x path counts only when a shell parsed it');
  assert.equal(samePath('C:/x/y.md', 'C:/x/z.md', 'win32'), false);
  assert.equal(samePath(null, null, 'win32'), false);
  assert.equal(pathKey('C:/x/', 'win32'), null);
  assert.equal(pathKey('C:/x/..', 'win32'), null);
  assert.equal(pathKey('C:/', 'win32'), null);
  assert.equal(pathKey('/c', 'win32', true), null);
  assert.equal(pathKey('C:/a:b', 'win32'), null);
  assert.equal(pathKey('/x/y/', 'linux'), null);
  assert.equal(pathKey('/x/../y', 'linux'), null);
  assert.equal(pathKey('x/y', 'linux'), null);
  assert.equal(pathKey('/x//y/./z.md', 'linux'), '/x/y/z.md');
});

test('posix rules on posix: exact case, no drive letters, no /c/x folding', () => {
  const rec = { record: '/srv/w/Rec-auto-handoff.md', deliverable: '/srv/w/out/t-review.md' };
  accepts('echo a >> /srv/w/Rec-auto-handoff.md', 'linux', rec);
  accepts('echo a >> "/srv/w//./Rec-auto-handoff.md"', 'linux', rec);
  accepts('echo a > /srv/w/out/t-review.md', 'linux', rec);
  accepts("cat >> '/srv/w/Rec-auto-handoff.md' <<'E'\nx\nE", 'linux', rec);
  accepts('F=/srv/w/Rec-auto-handoff.md; tail -n 1 $F', 'linux', rec);
  accepts('echo a >> /srv/w/Rec-auto-handoff.md', 'darwin', rec);
  refuses('echo a >> /srv/w/rec-auto-handoff.md', /neither/, 'linux', rec);
  refuses('echo a >> /SRV/w/Rec-auto-handoff.md', /neither/, 'linux', rec);
  refuses('echo a >> /srv/w/out/../Rec-auto-handoff.md', /neither/, 'linux', rec);
  refuses('echo a >> Rec-auto-handoff.md', /neither/, 'linux', rec);
  refuses('echo a >> C:/srv/w/Rec-auto-handoff.md', /neither/, 'linux', rec);
  refuses('echo a >> /c/x/rec.md', /neither/, 'linux', { record: 'C:/x/rec.md' });
  refuses('echo a >> C:/x/rec.md', /neither/, 'linux', { record: 'C:/x/rec.md' });
  refuses("echo a >> '/srv/w/Rec-auto-handoff.md '", /neither/, 'linux', rec);
  refuses('echo a >> /c/x/rec.md', /neither/, 'linux', { record: '/C/x/rec.md' });
  accepts('echo a >> /c/x/rec.md', 'linux', { record: '/c/x/rec.md' });
  refuses('echo a >> /c/x/rec.md', /neither/, 'win32', { record: 'D:/x/rec.md' });
});

test('every refusal gives a reason; accepted commands give null; nothing throws', () => {
  for (const c of ['\u0000', '\u0007', "echo '", 'echo "', '<<', '>', '&&', '|', ';', 'echo a >> ', '$', '${', 'F=', "cat >> a <<'", 'echo \\', 'echo a\n\\', 'x'.repeat(100)]) {
    const r = shellHandoffCheck(c, own, 'win32');
    assert.equal(typeof r, 'string', JSON.stringify(c));
  }
  assert.equal(typeof shellHandoffCheck(undefined, undefined), 'string');
  assert.equal(typeof shellHandoffCheck({}, { record: 5 }, 'win32'), 'string');
});

// --- The deliverable a brief names -------------------------------------------------------------------------------------------
const BD = (brief, platform = 'win32') => briefDeliverable(brief, platform);

test('brief: one deliverable', () => {
  assert.equal(BD('Review the change. Write the findings to C:/work/out/task-review.md, most serious first.'), 'C:/work/out/task-review.md');
  assert.equal(BD('Write the detail to C:\\work\\out\\t-detail.md.'), 'C:\\work\\out\\t-detail.md');
  assert.equal(BD('Write the findings to /c/work/out/t-review.md.'), '/c/work/out/t-review.md');
  assert.equal(BD('Put the plan in "C:/work/out/x-plan.md" when done.'), 'C:/work/out/x-plan.md');
  assert.equal(BD('Detail file: C:/work/out/q-detail.md'), 'C:/work/out/q-detail.md');
  assert.equal(BD('Output: C:/work/out/q-plan.md'), 'C:/work/out/q-plan.md');
  assert.equal(BD('Write `C:/work/out/q-plan.md` for the next step.'), 'C:/work/out/q-plan.md');
  assert.equal(BD('Write it to C:/work/out/q-plan.md.'), 'C:/work/out/q-plan.md');
  assert.equal(BD('Your only output is the plan file C:/work/out/q-plan.md.'), 'C:/work/out/q-plan.md');
  assert.equal(BD('PLAN FILE: C:/work/out/q-plan.md'), 'C:/work/out/q-plan.md');
});

test('brief: the name holds detail, plan or review as a whole word, not only at the end', () => {
  assert.equal(BD('Report: C:/work/out/REVIEW-s45.md; keep the rest.'), 'C:/work/out/REVIEW-s45.md');
  assert.equal(BD('Write the findings to C:/work/out/REVIEW-charts.md'), 'C:/work/out/REVIEW-charts.md');
  assert.equal(BD('Write the plan to /srv/w/x-plan-2026-12-16.md', 'linux'), '/srv/w/x-plan-2026-12-16.md');
  assert.equal(BD('Write the notes to C:/work/out/preview.md'), null);
  assert.equal(BD('Write the notes to C:/work/out/plans.md'), null);
  assert.equal(BD('Write the notes to C:/work/out/replan-x.md'), null);
  assert.equal(BD('Write the notes to C:/work/out/notes.md'), null);
});

test('brief: an input plan plus a deliverable gives only the deliverable', () => {
  assert.equal(BD('Read the plan at C:/work/in/build-plan.md first. Write your findings to C:/work/out/task-review.md.'), 'C:/work/out/task-review.md');
  assert.equal(BD('Build from the plan C:/work/in/x-plan.md.\nWrite the review to C:/work/out/y-review.md'), 'C:/work/out/y-review.md');
  assert.equal(BD('An earlier review: C:/work/in/old-review.md\nWrite the findings to C:/work/out/new-review.md'), 'C:/work/out/new-review.md');
  assert.equal(BD('The findings behind it: C:/work/in/REVIEW-money.md\nReport: C:/work/in/REVIEW-money3.md'), 'C:/work/in/REVIEW-money3.md');
  assert.equal(BD('Evidence: C:/work/in/a-detail.md. Write the detail to C:/work/out/a2-detail.md'), 'C:/work/out/a2-detail.md');
});

test('brief: only inputs, a placeholder, or the same file as input and output: null', () => {
  assert.equal(BD('Read C:/work/in/old-plan.md and summarise.'), null);
  assert.equal(BD('Write the findings to <task>-detail.md next to the brief.'), null);
  assert.equal(BD('Write your notes to ' + LT + 'task>-detail.md'), null);
  assert.equal(BD('Read C:/work/o/x-review.md, then write the findings to C:/work/o/x-review.md'), null);
  assert.equal(BD('Write the findings to C:/work/o/x-review.md. Later, read C:/work/o/x-review.md and extend it.'), null);
  assert.equal(BD('Do not write the plan to C:/work/o/x-plan.md.'), null);
  assert.equal(BD(''), null);
  assert.equal(BD(null), null);
});

test('brief: two candidates give null', () => {
  assert.equal(BD('Write the findings to C:/work/o/a-review.md and the plan to C:/work/o/b-plan.md.'), null);
  assert.equal(BD('Write the plan to C:/work/o/b-plan.md.\nWrite the detail to C:/work/o/b-detail.md.'), null);
});

test('brief: the path must be absolute on the platform', () => {
  assert.equal(BD('Write the findings to out/task-review.md'), null);
  assert.equal(BD('Write the findings to C:/work/out/task-review.md', 'linux'), null);
  assert.equal(BD('Write the findings to /srv/w/task-review.md', 'win32'), null);
  assert.equal(BD('Write the findings to C:/work/../task-review.md'), null);
});

test('brief and command together: the deliverable is the one file a write passes for', () => {
  const brief = 'Read C:/work/in/build-plan.md. Write the findings to C:/work/out/task-review.md.';
  const del = BD(brief);
  accepts('cat >> C:/work/out/task-review.md <<\'E\'\nmore\nE', 'win32', { record: R, deliverable: del });
  refuses('echo x >> C:/work/in/build-plan.md', /neither/, 'win32', { record: R, deliverable: del });
});

// --- Against a real shell ---------------------------------------------------------------------------------------------------
function findBash() {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : null;
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  for (const r of roots) { const p = join(r, 'Git', 'bin', 'bash.exe'); if (existsSync(p)) return p; }
  return null;
}
const BASH = findBash();
const fwd = (p) => p.replace(/\\/g, '/');
const snap = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).map((n) => [n, (() => { try { return readFileSync(join(dir, n), 'utf8'); } catch { return null; } })()]));

test('real shell: every accepted command changes exactly the expected file', { skip: !BASH && 'no bash found' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'ha-'));
  try {
    const work = join(root, 'work');
    const cwd = join(root, 'cwd');
    mkdirSync(work, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const rec = fwd(join(work, 'ab12-auto-handoff.md'));
    const del = fwd(join(work, 'task-review.md'));
    let n = 0;
    for (const [tpl, expected] of ACCEPTED) {
      const cmd = tpl.replaceAll('{R}', rec).replaceAll('{D}', del).replaceAll('C:/work/rec', fwd(work));
      writeFileSync(rec, 'alpha\nnote beta\n x\n');
      writeFileSync(del, 'first\n');
      const before = { w: snap(work), c: snap(cwd) };
      const script = join(root, 'script.sh');
      writeFileSync(script, cmd);
      const run = spawnSync(BASH, [fwd(script)], { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000 });
      assert.equal(run.error, undefined, `${JSON.stringify(cmd)}: ${run.error}`);
      const after = { w: snap(work), c: snap(cwd) };
      assert.deepEqual(after.c, before.c, `nothing may appear in the working folder: ${JSON.stringify(cmd)}`);
      const changed = Object.keys({ ...before.w, ...after.w }).filter((k) => before.w[k] !== after.w[k]).sort();
      const want = { rec: ['ab12-auto-handoff.md'], del: ['task-review.md'], both: ['ab12-auto-handoff.md', 'task-review.md'], none: [] }[expected];
      assert.deepEqual(changed, want, `${JSON.stringify(cmd)} changed ${changed} (stderr: ${run.stderr})`);
      assert.equal(run.status, 0, `${JSON.stringify(cmd)} exited ${run.status}: ${run.stderr}`);
      assert.equal(check(cmd, process.platform, { record: rec, deliverable: del }), null, `parser accepts the real-shell command ${JSON.stringify(cmd)}`);
      n += 1;
    }
    assert.ok(n >= 40);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real shell: the appended text is exactly the literal text, also with $ backticks and quotes in a heredoc body', { skip: !BASH && 'no bash found' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'ha-'));
  try {
    const rec = fwd(join(root, 'rec.md'));
    writeFileSync(rec, 'start\n');
    const body = 'cost $5 `x` $(y) "q" \'s\' \\n ${HOME} EOFX';
    const cmd = `cat >> ${rec} <<'EOF'\n${body}\nEOF\nprintf '%s\\n' 'done $HOME' >> "${rec}"`;
    assert.equal(check(cmd, process.platform, { record: rec }), null);
    const script = join(root, 's.sh');
    writeFileSync(script, cmd);
    const run = spawnSync(BASH, [fwd(script)], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(rec, 'utf8'), `start\n${body}\ndone $HOME\n`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
