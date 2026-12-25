// markdownlint custom rule for the docs standard, rule 12 (SKILL.md).
// In changelog and release-notes files it flags:
//   - a top-level entry bullet that does not open with a bold lead;
//   - a file name, commit SHA or PR, issue or card number in any bullet.
// A code span holding a command (it has a space, or starts with "/") is skipped.
// Commit lists and other internal IDs are left to the reviewer.
// A repo overrides the defaults in its markdownlint config:
//   "changelog-entries": {
//     "since": "1.4.0",                 // only versions from this one on
//     "files": ["CHANGELOG.md"],        // base names, any case
//     "allow": ["settings.json"]        // more file names that are fine
//   }
"use strict";

const DEFAULT_FILES = ["CHANGELOG.md", "RELEASE_NOTES.md", "RELEASE-NOTES.md"];
// Files a reader writes themselves, and product names that look like files.
const ALLOWED = ["claude.md", "skill.md", "agents.md", "node.js", "vue.js", "next.js", "nuxt.js", "d3.js", "three.js", "express.js", "chart.js"];

const EXTENSIONS = "md|mdx|mjs|cjs|js|jsx|ts|tsx|vue|json|jsonc|jsonl|yml|yaml|toml|py|ps1|sh|bat|cmd|html|css|sql|txt|lock";
const FILE_NAME = new RegExp(`(?<![\\w.-])(?:[\\w.-]+[\\\\/])*[\\w-][\\w.-]*\\.(?:${EXTENSIONS})(?![\\w-]|\\.\\w)`, "gi");
// 7 to 40 hex digits with both a digit and a letter, not part of a longer word,
// a colour or a UUID.
const SHA = /(?<![\w#-])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}(?![\w-])/g;
const NUMBER_ID = /\b(?:PR|pull request|issue|card|task)s? ?#\d+|\(#\d+\)/gi;

const HEADING = /^(#{1,6})\s+(.*)$/;
const VERSION = /^\[?v?(\d+(?:\.\d+)+)(?![\d-])/i;
const BULLET = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const difference = (x[i] || 0) - (y[i] || 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

// The text a reader sees as prose: no command spans, link targets or URLs. A one-word code span stays, because it can name a file.
function prose(text) {
  return text
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (span, ticks, inner) => {
      const code = inner.trim();
      return /\s/.test(code) || code.startsWith("/") ? " " : ` ${code} `;
    })
    .replace(/\]\([^)]*\)/g, "] ")
    .replace(/<?\bhttps?:\/\/[^\s>)]+>?/g, " ");
}

// Every list item in a checked version, with its continuation lines.
function entries(lines, since) {
  const found = [];
  let checked = !since;
  let fence = null;
  let comment = false;
  let item = null;
  let listIndent = null;
  lines.forEach((raw, index) => {
    // Drop HTML comments, including one that runs over several lines.
    let line = raw;
    if (comment) {
      if (!line.includes("-->")) {
        return;
      }
      line = line.slice(line.indexOf("-->") + 3);
      comment = false;
    }
    line = line.replace(/<!--.*?-->/g, " ");
    if (!fence && /^\s*<!--/.test(line)) {
      comment = true;
      return;
    }
    const marker = FENCE.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
        fence = null;
      }
      return;
    }
    if (marker) {
      fence = marker[1];
      return;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      item = null;
      listIndent = null;
      const version = VERSION.exec(heading[2]);
      if (version) {
        checked = !since || compareVersions(version[1], since) >= 0;
      } else if (heading[1].length === 2) {
        // "## Unreleased" and the like hold new entries.
        checked = true;
      }
      return;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const indent = bullet[1].length;
      if (listIndent === null || indent < listIndent) {
        listIndent = indent;
      }
      item = { line: index + 1, top: indent <= listIndent + 1, text: bullet[2] || "" };
      if (checked) {
        found.push(item);
      }
    } else if (line.trim() === "") {
      return;
    } else if (item && /^[ \t]/.test(line)) {
      item.text += `\n${line.trim()}`;
    } else if (item && lines[index - 1].trim() !== "") {
      // A lazy continuation line.
      item.text += `\n${line.trim()}`;
    } else {
      item = null;
      listIndent = null;
    }
  });
  return found;
}

module.exports = {
  names: ["changelog-entries"],
  description: "Changelog bullets have a bold lead and no file names, commit SHAs or PR numbers (docs standard, rule 12)",
  tags: ["changelog"],
  parser: "none",
  function: function changelogEntries(params, onError) {
    const options = params.config && typeof params.config === "object" ? params.config : {};
    const files = (options.files || DEFAULT_FILES).map((name) => name.toLowerCase());
    const base = String(params.name).split(/[\\/]/).pop().toLowerCase();
    if (!files.includes(base)) {
      return;
    }
    const allow = ALLOWED.concat(options.allow || []).map((name) => name.toLowerCase());
    const since = options.since ? String(options.since).replace(/^v/i, "") : "";
    for (const entry of entries(params.lines, since)) {
      const report = (what) => onError({ lineNumber: entry.line, detail: `${what} (docs standard, rule 12).` });
      if (entry.top && !/^(?:\[[ xX]\]\s+)?(\*\*|__)(?=\S)[\s\S]*?\S\1/.test(entry.text)) {
        report("Open the entry with a bold lead");
      }
      const text = prose(entry.text);
      for (const name of new Set(text.match(FILE_NAME) || [])) {
        if (!allow.includes(name.toLowerCase())) {
          report(`File name "${name}": say what it does for the reader`);
        }
      }
      for (const sha of text.match(SHA) || []) {
        report(`Commit SHA "${sha}": leave it to the git history`);
      }
      for (const id of text.match(NUMBER_ID) || []) {
        report(`Internal number "${id}": name the change instead`);
      }
    }
  }
};
