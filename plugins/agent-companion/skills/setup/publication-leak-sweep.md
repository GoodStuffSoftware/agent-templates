# Publication-leak sweep (optional)

Off by default via the `publication_leak_sweep` master switch: this feature
clones/fetches repos and, locally, calls the GitHub API, so it needs an
explicit opt-in. Once on, the daily scout checks what is actually
PUBLISHED, not the local working tree, for a real-name leak that slipped
past a local pre-push gate, across repos it finds FOR YOU:

- every public repo you can push to (owned + org-member), via `gh` if
  installed and authenticated (archived repos and forks are skipped);
- every path in `~/.claude.json`'s `projects` map that resolves to a git
  repo with a public GitHub origin AND whose owner is you or one of your
  orgs (see `publication_leak_owners` below: a repo merely cloned locally
  is never swept just because it sits on disk), worktrees deduping to their
  main checkout, falling back to a dev-root walk only if `~/.claude.json`
  is missing or unparseable.

You never have to list repos by hand. `publication_leak_repos` is now an
extra/exclude list ON TOP of that discovery: a plain entry (`owner/repo`, a
URL, or a local path) adds one discovery missed; a `!`-prefixed entry
(`!owner/repo`) excludes one discovery found. Leave it empty to sweep
exactly what discovery finds.

Names that are already public are not reported as derived project names: each
discovered repo's name and owner, plus the marketplace and owner names in the
manifest a discovered repo publishes (read from a local checkout or an
installed marketplace). Only the whole name is exempt, never a part of it.

**A swept repo's own code is NEVER executed by default.** Locally, the scout
clones each covered repo's default branch AS PUBLISHED into a throwaway dir
and scans it with the PLUGIN's own generic checker only: that is the only
checker that runs unless you opt a repo in twice: it must be listed in
`publication_leak_strict_repos` AND the URL it is actually cloned from (a
local checkout's real `origin`, never the configured text or a directory
name) must be an `https://` or ssh (`ssh://git@github.com/…` or
`git@github.com:…`) github.com URL owned by you or one of your orgs
(`publication_leak_owners`): `http://`, `git://`, `file://` and a bare
`github.com/owner/repo` (which git treats as a local path) never qualify.
Only then does that repo's own `scripts/leak-check.mjs` also run. **That
listing plus the verified https/ssh github.com owner is the only control:
there is no isolation.** The script gets a trimmed environment (PATH/TEMP/
SYSTEMROOT-style vars and the sweep's own LEAK_CHECK_* only) and a HOME that
points at an empty temp dir, but it runs as you and can read anything you
can, credential files under your real home included. Only list repos whose
code you would run anyway. In the cloud, target-script execution is
unaffected by that gate (the cloud only ever scans the session's own
checkout in place, never a clone of anything, as described below), but nothing there
executes a SECOND repo's code either.

**Local and cloud sweep differently, and it matters.** In the cloud, cloning
a second copy of a repo and executing a script from it is exactly the "code
from external" shape the cloud sandbox's classifier denies (confirmed live:
the clone-based approach was blocked outright there). So the cloud sweep
never clones: with no `publication_leak_repos` entry given, it defaults to
sweeping the session's OWN checkout IN PLACE, but only if that checkout is
actually public; with an entry given, it scans, in place, whichever ONE
entry IS this session's own checkout (after confirming `HEAD` matches
origin's default branch), always with `--no-derived` (no dev root in the
cloud to derive real project names from anyway). Any other entry is reported
once as `skipped`, not fetched or cloned. Cloud auto-discovery never runs at
all: there is no dev root and gh is not assumed available there.

Either way, `publication_leak` fires only for hits not already accepted in a
prior run, and a still-present accepted hit re-fires at least once a week
(so a missed notification is never permanently silent). See the routine's
dispatch table.

**Not every class applies to every repo.** Derived project-name/prefix
matching and git-sha-like only make sense for a repo whose whole PURPOSE is
to be anonymous/generic: this repo, agent-templates, is the example. An
ordinary product repo legitimately names the operator's own product
everywhere (its own README, CHANGELOG, `wrangler.toml`, ...), and applying
those two classes there is mostly noise (measured on 8 real swept repos:
about 90% of hits were exactly this false-positive shape). So a repo only
gets those two classes if it OPTS IN: automatically when it ships its own
`scripts/leak-check.mjs` or carries a `.leak-check-strict` marker file at
its root, or explicitly via `publication_leak_strict_repos` (this is CLASS
SCOPE only: it does not by itself authorize executing that script; see
above). Every repo, opted in or not, still gets the UNIVERSAL classes: private paths (every
shape), the OS user handle, and the private token file. A strict repo also
exempts a pinned GitHub Actions SHA (`uses: owner/action@<sha>`) from
git-sha-like: that's ownership metadata a workflow is supposed to carry.

This is a backstop, not a gate: it never blocks a push, it only notices one
already live. Verify it actually works with the sweep canary before relying
on it:

```bash
node "$AC/scripts/leak-sweep-canary.mjs"            # full mode
node "$AC/scripts/leak-sweep-canary.mjs" --reduced   # cloud-shaped mode
```

Both must print `OK` and exit 0: that proves the whole pipeline (clone,
run the target's own script, parse hits, dedupe against a baseline) actually
catches a synthetic leak, not just that the option exists. Both routine
templates run this canary automatically whenever `publication_leak_sweep` is
on, including when `publication_leak_repos` is empty; a
canary failure is reported as "leak sweep broken", never silently dropped.
