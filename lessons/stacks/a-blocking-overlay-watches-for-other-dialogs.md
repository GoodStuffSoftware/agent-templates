---
id: a-blocking-overlay-watches-for-other-dialogs
title: A blocking overlay that must yield to other prompts watches for any open dialog, instead of being told by each opener
scope: [stack:web]
requires: {}
status: active
since: 2026-12-28
provenance: [contrib-2]
corroborated: 1
---
A pause card stacked under a "leave this screen?" prompt. The fix wired that prompt to hide the card. The next pass found two confirm dialogs, a feedback sheet and another prompt doing the same, and wired each. Hints, tutorial swaps and app-level dialogs were still uncovered. The third fix replaced the wiring with one mechanism inside the overlay: while any dialog is in the DOM, the card and its focus grab stand down.

**How to apply:**

- Put the "never stack prompts" rule in the component that must yield, keyed on presence of any dialog.
- Keep what must persist (here, the mask that hides the content underneath) separate from what yields.
- Return the card, with focus inside it, when the other dialog closes.
- At the second call site you wire by hand, switch to detection.
