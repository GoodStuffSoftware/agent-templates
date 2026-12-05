## Node version pin

The repo now pins Node in `.node-version` (26); local development and CI both read it.

## delta note and leak check

- The "added since this session started" note no longer cuts a rule mid-sentence. Whole rules that fit the note cap are listed; a rule that does not fit is dropped whole and named by id ("+N more: <ids>, see /ac rules show <id>").
- Leak check is clean (0 warnings): seven long lessons under lessons/universal were trimmed to the brevity cap (and their stale baseline entries removed), and a machine-structure phrase in the plugin manifest was generalized.
