// markdownlint custom rule for the docs standard, rule 14 (SKILL.md).
// Flags a SKILL.md over 500 lines and a CLAUDE.md over 200 lines, matched on
// the file's base name. A repo sets its own caps in its markdownlint config:
//   "size-caps": { "caps": { "SKILL.md": 400, "CLAUDE.md": 150 } }
"use strict";

const DEFAULT_CAPS = { "SKILL.md": 500, "CLAUDE.md": 200 };

module.exports = {
  names: ["size-caps"],
  description: "Agent files stay lean: SKILL.md and CLAUDE.md line caps (docs standard, rule 14)",
  tags: ["line_length"],
  parser: "none",
  function: function sizeCaps(params, onError) {
    const options = params.config && typeof params.config === "object" ? params.config : {};
    const caps = Object.assign({}, DEFAULT_CAPS, options.caps);
    const base = String(params.name).split(/[\\/]/).pop();
    const cap = caps[base];
    if (typeof cap !== "number") {
      return;
    }
    // params.lines excludes frontmatter, and onError lines are relative to it.
    const lines = params.lines;
    const offset = (params.frontMatterLines || []).length;
    let count = offset + lines.length;
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      count -= 1;
    }
    if (count > cap) {
      onError({
        lineNumber: Math.max(1, Math.min(cap + 1 - offset, lines.length)),
        detail: `${base} has ${count} lines; the cap is ${cap} (docs standard, rule 14). Move history and reasons to an ADR or the changelog.`
      });
    }
  }
};
