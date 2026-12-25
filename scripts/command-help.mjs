// Walk `autodev --help` and every subcommand (plus hidden commands) and turn
// that text into the command reference. The docs test imports this too, so a
// new flag fails the test until `npm run docs:commands` is run again.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEADERS = /^(Arguments|Options|Commands|Global Options):$/;

function stripAnsi(s) {
  return String(s).replace(/\x1B\[[0-9;]*m/g, '');
}

/** Drop this machine's name and the login-token default that embeds it. */
export function redactHelpText(s) {
  let out = String(s).replace(
    /\(default:\s*"autodev-cli\s+[^"]*"\)/g,
    '(default: "autodev-cli <hostname>")',
  );
  const host = os.hostname();
  if (host && (host.includes('.') || host.length >= 8)) out = out.split(host).join('<hostname>');
  return out;
}

function helpEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  for (const key of Object.keys(env)) {
    if (key.startsWith('AUTODEV_') || key === 'AUTODEV_PAT') delete env[key];
  }
  return env;
}

function runHelp(repo, argv) {
  const bin = path.join(repo, 'bin', 'autodev.js');
  const r = spawnSync(process.execPath, [bin, ...argv, '--help'], {
    cwd: repo,
    env: helpEnv(),
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(
      `autodev ${argv.join(' ')} --help exited ${r.status}\n${r.stderr || r.stdout || ''}`.slice(0, 2000),
    );
  }
  const text = stripAnsi(r.stdout || '');
  if (!text.includes('Usage:')) throw new Error(`no Usage in help for: autodev ${argv.join(' ')}`);
  return text;
}

function isHeader(line) {
  return HEADERS.test(String(line).trim());
}

function parseItemLines(lines) {
  const items = [];
  for (const line of lines) {
    if (/^  \S/.test(line)) {
      const m = /^ {2}(\S.*?)\s{2,}(\S.*)$/.exec(line);
      if (m) items.push({ term: m[1].trim(), desc: [m[2].trim()] });
      else items.push({ term: line.trim(), desc: [] });
    } else if (/^\s+\S/.test(line) && items.length) {
      items[items.length - 1].desc.push(line.trim());
    }
  }
  return items.map((it) => ({
    term: it.term,
    description: redactHelpText(it.desc.join(' ')),
  }));
}

/** @returns {{ usage: string, description: string, arguments: {term: string, description: string}[], options: {term: string, description: string}[], commands: {term: string, description: string, names: string[]}[] }} */
export function parseHelp(text) {
  const lines = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let i = lines.findIndex((l) => l.startsWith('Usage:'));
  if (i < 0) throw new Error('help has no Usage line');
  const usage = [lines[i].replace(/^Usage:\s*/, '').trim()];
  i += 1;
  while (i < lines.length && /^\s+\S/.test(lines[i])) {
    usage.push(lines[i].trim());
    i += 1;
  }
  while (i < lines.length && lines[i].trim() === '') i += 1;
  const desc = [];
  while (i < lines.length && lines[i].trim() && !isHeader(lines[i])) {
    desc.push(lines[i].trim());
    i += 1;
  }
  const buckets = { arguments: [], options: [], commands: [] };
  while (i < lines.length) {
    if (lines[i].trim() === '') { i += 1; continue; }
    if (!isHeader(lines[i])) { i += 1; continue; }
    const key = lines[i].trim().replace(/:$/, '').toLowerCase();
    i += 1;
    const raw = [];
    while (i < lines.length && lines[i].trim() !== '' && !isHeader(lines[i])) {
      raw.push(lines[i]);
      i += 1;
    }
    const items = parseItemLines(raw);
    if (key === 'arguments') buckets.arguments = items;
    else if (key === 'options' || key === 'global options') buckets.options.push(...items);
    else if (key === 'commands') {
      buckets.commands = items.map((item) => ({
        ...item,
        names: commandNames(item.term),
      }));
    }
  }
  return {
    usage: redactHelpText(usage.join(' ')),
    description: redactHelpText(desc.join(' ')),
    arguments: buckets.arguments,
    options: buckets.options,
    commands: buckets.commands,
  };
}

function commandNames(term) {
  const token = String(term).trim().split(/\s+/)[0] || '';
  return token.split('|').map((s) => s.trim()).filter(Boolean);
}

export function longFlagsOf(term) {
  return [...String(term).matchAll(/--[A-Za-z0-9][A-Za-z0-9-]*/g)].map((m) => m[0]);
}

function hiddenCommandNames(repo) {
  const files = [
    path.join(repo, 'src', 'cli.ts'),
    ...fs.readdirSync(path.join(repo, 'src', 'commands')).filter((n) => n.endsWith('.ts')).map((n) => path.join(repo, 'src', 'commands', n)),
  ];
  const names = [];
  const re = /\.command\(\s*(['"])([^'"]+)\1\s*,\s*\{[^}]*\bhidden:\s*true/g;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(re)) {
      const name = m[2].trim().split(/\s+/)[0];
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/**
 * @param {string} repo
 * @returns {Array<{ title: string, argv: string[], hidden: boolean, usage: string, description: string, arguments: {term: string, description: string}[], options: {term: string, description: string}[], commands: {term: string, description: string, names: string[]}[], aliases: string[], longFlags: string[] }>}
 */
export function collectCommandTree(repo) {
  if (!fs.existsSync(path.join(repo, 'out', 'cli.js'))) {
    throw new Error('missing out/cli.js — run npm run build before npm run docs:commands');
  }
  const nodes = [];
  const seen = new Set();

  function walk(argv, hidden) {
    const key = argv.join('\0');
    if (seen.has(key)) return;
    seen.add(key);
    const parsed = parseHelp(runHelp(repo, argv));
    const primary = argv.length ? argv[argv.length - 1] : 'autodev';
    const title = argv.length ? `autodev ${argv.join(' ')}` : 'autodev';
    const aliases = [];
    nodes.push({
      title,
      argv,
      hidden,
      usage: parsed.usage,
      description: parsed.description,
      arguments: parsed.arguments,
      options: parsed.options,
      commands: parsed.commands,
      aliases,
      longFlags: [...new Set(parsed.options.flatMap((o) => longFlagsOf(o.term)))],
      primary,
    });
    for (const sub of parsed.commands) {
      const name = sub.names[0];
      if (!name || name === 'help') continue;
      const childKey = [...argv, name].join('\0');
      // Stash aliases on the child after it is created. Record them now on a side map.
      aliasByKey.set(childKey, sub.names.slice(1));
      walk([...argv, name], false);
    }
  }

  const aliasByKey = new Map();
  walk([], false);
  for (const name of hiddenCommandNames(repo)) {
    if (!seen.has(name)) walk([name], true);
  }
  for (const node of nodes) {
    const extra = aliasByKey.get(node.argv.join('\0')) || [];
    node.aliases = extra;
  }
  return nodes;
}

function cell(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function anchor(title) {
  return title.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
}

export function renderCommandsMarkdown(nodes) {
  const lines = [];
  lines.push('# Command reference');
  lines.push('');
  lines.push('Every `autodev` command and option, generated from `autodev --help` and each subcommand\'s help.');
  lines.push('Do not edit this file by hand. After changing a command, build and regenerate:');
  lines.push('');
  lines.push('```bash');
  lines.push('npm run build && npm run docs:commands');
  lines.push('```');
  lines.push('');
  lines.push('Node.js 22.12 or newer is required. What each runner does, every settings key, MCP and the office are documented in [providers.md](providers.md), [configuration.md](configuration.md), [mcp.md](mcp.md), [office.md](office.md), [architecture.md](architecture.md), [HARNESS-API.md](HARNESS-API.md), [remote.md](remote.md) and [pr-mode.md](pr-mode.md).');
  lines.push('');
  lines.push('## Contents');
  lines.push('');
  for (const n of nodes) {
    const note = n.hidden ? ' (hidden)' : '';
    lines.push(`- [\`${n.title}\`](#${anchor(n.title)})${note}`);
  }
  lines.push('');
  for (const n of nodes) {
    lines.push(`## ${n.title}`);
    lines.push('');
    if (n.hidden) {
      lines.push('Hidden command. It is not listed in the parent `--help`.');
      lines.push('');
    }
    if (n.aliases.length) {
      lines.push(`Also: ${n.aliases.map((a) => `\`${a}\``).join(', ')}`);
      lines.push('');
    }
    lines.push('```');
    lines.push(n.usage);
    lines.push('```');
    lines.push('');
    if (n.description) {
      lines.push(n.description);
      lines.push('');
    }
    if (n.arguments.length) {
      lines.push('### Arguments');
      lines.push('');
      lines.push('| Argument | Description |');
      lines.push('|---|---|');
      for (const a of n.arguments) lines.push(`| \`${cell(a.term)}\` | ${cell(a.description)} |`);
      lines.push('');
    }
    if (n.options.length) {
      lines.push('### Options');
      lines.push('');
      lines.push('| Flag | Description |');
      lines.push('|---|---|');
      for (const o of n.options) lines.push(`| \`${cell(o.term)}\` | ${cell(o.description)} |`);
      lines.push('');
    }
    if (n.commands.length) {
      lines.push('### Commands');
      lines.push('');
      lines.push('| Command | Description |');
      lines.push('|---|---|');
      for (const c of n.commands) lines.push(`| \`${cell(c.term)}\` | ${cell(c.description)} |`);
      lines.push('');
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}
