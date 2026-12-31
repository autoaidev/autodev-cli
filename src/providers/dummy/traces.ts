// ---------------------------------------------------------------------------
// Dummy traces — generate realistic hook sequences modeled on
// pixel-office HookPayloadFactory::todoAppLifecycle and the scrubbed
// fixtures under external/pixel-office/tests/Fixtures/traces.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';
import { HookEventFactory } from '../base/factories';
import type { HookEvent, TranscriptMsg } from '../base/types';
import type { DummyCommand } from './commands';
import { resolveTodoPath } from '../../core/attachedFolder';
import { loadSettingsForRoot } from '../../core/settingsLoader';
import { markDone, parseTodo } from '../../todo';

export interface DummyTurn {
  events: HookEvent[];
  stdout: string;
  transcript: TranscriptMsg[];
}

function listWorkspace(root: string): string {
  try {
    const names = fs.readdirSync(root).slice(0, 20);
    return names.map(n => `- ${n}`).join('\n') || '(empty)';
  } catch { return '(unreadable)'; }
}

function readFileSafe(root: string, rel: string): string {
  const base = path.resolve(root);
  const full = path.resolve(root, rel);
  // Guard against traversal AND sibling-prefix escapes (e.g. `<root>-secret`):
  // require an exact match or a real child under `<base><sep>`, not just a
  // string prefix of the resolved base.
  if (full !== base && !full.startsWith(base + path.sep)) { return '(refused path outside workspace)'; }
  try { return fs.readFileSync(full, 'utf8').slice(0, 800); }
  catch { return `(missing ${rel})`; }
}

/**
 * True when `prompt` is a loop turn that names the TODO line it is working on
 * (`## Current task` / `**Task text:**`). The protocol block always contains
 * the word "Done", so a command parse of that prompt is not a user asking to
 * check off the first open line.
 */
export function promptNamesCurrentTask(prompt: string): boolean {
  return /\*\*Task text:\*\* /.test(prompt) || /\*\*Task ID:\*\* `[^`]/.test(prompt);
}

/**
 * Mark the TODO line this turn is working on `[x]`. The loop sets that line
 * to `[~]` before dispatch and treats a still-open line as "the model forgot
 * to tick the box", which sends a second reminder turn. Returns true when a
 * line was marked. No-op when the prompt does not name a task.
 */
export function completeDummyTodo(root: string, prompt: string): boolean {
  if (!promptNamesCurrentTask(prompt)) { return false; }
  const wanted = /\*\*Task text:\*\* (.+)$/m.exec(prompt)?.[1]?.trim();
  const idRaw = /\*\*Task ID:\*\* `([^`]+)`/.exec(prompt)?.[1]?.trim();
  const id = idRaw && idRaw !== '(no id)' ? idRaw.replace(/^\[/, '').replace(/\]$/, '') : undefined;
  if (!wanted && !id) { return false; }
  const fromPrompt = /\*\*TODO\.md:\*\* `([^`]+)`/.exec(prompt)?.[1];
  let todoPath: string;
  try {
    todoPath = (fromPrompt && fs.existsSync(fromPrompt))
      ? fromPrompt
      : resolveTodoPath(root, loadSettingsForRoot(root).todoPath);
  } catch { return false; }
  let tasks;
  try { tasks = parseTodo(todoPath); } catch { return false; }
  // The id is the line the loop is running. Text is only a fallback: an older
  // open line can share the same words.
  let task = id ? tasks.find(t => t.status !== 'done' && t.id === id) : undefined;
  if (!task && wanted) { task = tasks.find(t => t.status !== 'done' && t.text === wanted); }
  if (!task) { return false; }
  try { markDone(todoPath, task); } catch { return false; }
  return true;
}

export function generateDummyTurn(root: string, cmd: DummyCommand, sessionId: string): DummyTurn {
  const factory = HookEventFactory.make({ cwd: root, sessionId, provider: 'dummy' });
  const events: HookEvent[] = [factory.sessionStart(), factory.userPromptSubmit(cmd.raw.slice(0, 400))];
  const transcript: TranscriptMsg[] = [{ role: 'user', text: cmd.raw.slice(0, 400), ts: Date.now() }];
  const lines: string[] = [];

  const tool = (name: string, input: Record<string, unknown>, output: string) => {
    const id = `call-dummy-${name}-${Date.now().toString(36)}`;
    events.push(factory.toolStart(name, input, id));
    events.push(factory.toolEnd(name, { ...input, output }, id));
    transcript.push({ role: 'tool', text: `🔧 ${name}(${JSON.stringify(input).slice(0, 200)})`, ts: Date.now() });
    transcript.push({ role: 'tool', text: `↳ ${output.slice(0, 200)}`, ts: Date.now() });
  };

  switch (cmd.kind) {
    case 'hello': {
      const msg = 'Hello from the dummy agent. I am online and ready for office tasks.';
      events.push(factory.notification(msg));
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'list': {
      const listing = listWorkspace(root);
      tool('list_dir', { target_directory: root }, listing);
      const msg = `Workspace listing:\n${listing}`;
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'read': {
      const rel = cmd.arg ?? 'README.md';
      const body = readFileSafe(root, rel);
      tool('read_file', { target_file: rel }, body);
      const msg = `Read ${rel} (${body.length} chars).`;
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      lines.push(body);
      break;
    }
    case 'write': {
      const rel = cmd.arg ?? 'notes.md';
      const content = `# Dummy note\n\nGenerated by dummy agent.\n`;
      const full = path.resolve(root, rel);
      if (full.startsWith(path.resolve(root))) {
        try { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content, 'utf8'); } catch { /* */ }
      }
      tool('Write', { file_path: rel, content }, `Wrote ${rel}`);
      const msg = `Wrote ${rel}.`;
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'bash': {
      const command = cmd.arg ?? 'ls -la';
      tool('Bash', { command }, `$ ${command}\n(dummy) ok`);
      const msg = `Ran \`${command}\` (simulated).`;
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'todo': {
      events.push(factory.todoUpdated());
      const msg = 'Updated the todo list: scaffold done, implement next.';
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'complete': {
      // A loop turn names its own line in the prompt. That line is marked when
      // the turn finishes (completeDummyTodo) — checking off the first `[ ]`
      // here would close a different task, because the loop has already moved
      // the current one to `[~]`.
      if (promptNamesCurrentTask(cmd.raw)) {
        const msg = 'Marked the current TODO item complete.';
        events.push(factory.agentMessage(msg));
        lines.push(msg);
        break;
      }
      // The loop's queue (an explicit todoPath, else `.autodev/TODO.md` in an
      // attached folder — never the user's own TODO.md — else ./TODO.md).
      const todoPath = resolveTodoPath(root, loadSettingsForRoot(root).todoPath);
      try {
        const text = fs.readFileSync(todoPath, 'utf8');
        const next = text.replace(/^(\s*[-*]\s*)\[\s\](\s*.+)$/m, '$1[x]$2');
        if (next !== text) { fs.writeFileSync(todoPath, next, 'utf8'); }
      } catch { /* no TODO.md */ }
      tool('Edit', { file_path: 'TODO.md' }, 'Checked off the first pending task');
      const msg = 'Marked the first pending TODO item complete.';
      events.push(factory.agentMessage(msg));
      lines.push(msg);
      break;
    }
    case 'lifecycle':
    default: {
      const lifecycle = factory.todoAppLifecycle();
      // Drop the factory's own SessionStart/UserPromptSubmit — we already emitted those.
      events.push(...lifecycle.slice(2));
      const msg = 'I will scaffold a sample todo app (list → read → write) and update the backlog.';
      lines.push(msg);
      transcript.push({ role: 'assistant', text: msg, ts: Date.now() });
      events.push(factory.stop());
      return { events, stdout: lines.join('\n') + '\n', transcript };
    }
  }

  events.push(factory.stop());
  events.push(factory.sessionEnd());
  const assistant = lines.join('\n');
  transcript.push({ role: 'assistant', text: assistant, ts: Date.now() });
  return { events, stdout: assistant + '\n', transcript };
}
