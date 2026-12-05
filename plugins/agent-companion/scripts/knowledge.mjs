#!/usr/bin/env node
// knowledge.mjs: CLI for knowledge records (rules and lessons that fire on the action they govern).
// Spec: docs/KNOWLEDGE.md. Each subcommand is one file in scripts/lib/knowledge-cmds/; this entry only dispatches.
//   node knowledge.mjs list|show|test|match|upsert|supersede|retire|restore ...   (node knowledge.mjs --help)
import { main } from './lib/knowledge-cli.mjs';

process.exitCode = await main(process.argv.slice(2));
