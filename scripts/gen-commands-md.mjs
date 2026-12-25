#!/usr/bin/env node
// Render docs/commands.md from `autodev --help` and each subcommand.
// Requires `npm run build` first (bin/autodev.js loads out/cli.js).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectCommandTree, renderCommandsMarkdown } from './command-help.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodes = collectCommandTree(repo);
const md = renderCommandsMarkdown(nodes);
const out = path.join(repo, 'docs', 'commands.md');
fs.writeFileSync(out, md);
const flags = nodes.reduce((n, node) => n + node.longFlags.length, 0);
console.log(`docs/commands.md: ${nodes.length} commands, ${flags} options`);
