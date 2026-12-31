// Workflow step intake. The office releases a step as an ordinary user_message.
// The loop frame is metadata {event, task:{text}, taskId, parts}: the short
// description (kept ≤ 1800 chars) is task.text, and the full instructions are a
// Markdown file part. The task row stores tasks.sender as
// {kind, name, runId, stepKey, step, of}; the current delivery frame does not
// copy that object. One case is that frame. A second case puts sender on
// metadata.task as well, so intake given the step metadata still keeps the TODO
// line to the short description plus [attachment: <path>]. The file body must
// not be inlined. Offline.
// Run: node test/workflowStepIntake.smoke.mjs   (after npm run build)
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './_tmp.mjs';

const { WebSocketPoller } = await import('../out/webSocketPoller.js');
const { parseTodo } = await import('../out/todo.js');

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };
console.log('workflowStepIntake smoke');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fname = 'workflow-aaaaaaaa-guide.md';
const marker = 'FULL-STEP-BODY-MARKER';
const core = `Write the user guide. Full instructions: see the attached ${fname}. When finished, call complete_task / finish with a short result.`;
assert.ok(core.length < 1800, `core fits the office description cap: ${core.length}`);
const description = core + 'x'.repeat(1800 - core.length);
assert.equal(description.length, 1800);
const markdown = [
  '# User guide pages',
  '',
  'These are the full step instructions. They must not be copied onto the TODO line.',
  marker,
  'y'.repeat(8000),
  '',
].join('\n');
assert.ok(markdown.length > 8000);

// tasks.sender, as the office stores it on the task row for this step.
const sender = {
  kind: 'workflow',
  name: 'Docs for a release',
  runId: 'a'.repeat(32),
  stepKey: 'guide',
  step: 2,
  of: 4,
};

async function intake(dbTaskId, task) {
  const root = makeTmp('wf-step-intake-');
  const todo = path.join(root, 'TODO.md');
  fs.writeFileSync(todo, '# TODO\n\n## Todo\n');
  const poller = new WebSocketPoller('wss://x/ws?token=t&endpoint=e', 'key', 'slug');
  poller._todoPath = todo;
  poller._workspaceRoot = root;
  poller._sendTaskAck = () => {};
  poller._onFrame(true, 0x1, Buffer.from(JSON.stringify({
    task: {
      id: `delivery-${dbTaskId}`,
      contextId: 'slug',
      status: { state: 'TASK_STATE_SUBMITTED' },
      metadata: {
        event: 'user_message',
        taskId: dbTaskId,
        task,
        parts: [{
          kind: 'file',
          file: {
            name: fname,
            mimeType: 'text/markdown',
            bytes: Buffer.from(markdown, 'utf8').toString('base64'),
          },
        }],
      },
    },
  })));
  const rel = `.autodev/messages/attachments/${dbTaskId}/${fname}`;
  let line;
  for (let i = 0; i < 20; i++) {
    line = parseTodo(todo).find((t) => t.id === dbTaskId);
    if (line) { break; }
    await sleep(25);
  }
  assert.ok(line, 'the office task id was adopted onto one TODO line');
  assert.equal(parseTodo(todo).filter((t) => t.id === dbTaskId).length, 1);
  const expected = `${description} [attachment: ${rel}]`;
  assert.equal(line.text, expected);
  assert.ok(line.text.length < 2200, `TODO line stays short: ${line.text.length}`);
  assert.ok(!line.text.includes('… (full text in the office)'), 'an 1800-char description is not truncated');
  assert.ok(!line.text.includes(marker), 'the file body is not inlined onto the TODO line');
  assert.ok(!line.text.includes('"runId"'), 'tasks.sender is not copied onto the TODO line');
  assert.match(line.text, new RegExp(`\\[attachment: \\.autodev/messages/attachments/${dbTaskId}/workflow-aaaaaaaa-guide\\.md\\]$`));
  const saved = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.equal(saved, markdown);
  assert.ok(saved.includes(marker));
  assert.ok(saved.length > line.text.length);
  poller.destroy();
}

await ok('office loop frame: short description plus file part, TODO line stays short and names the attachment', async () => {
  await intake('0123456789abcdef', { text: description });
});

await ok('same frame with tasks.sender (runId, stepKey, step, of) still keeps the short line and the attachment', async () => {
  await intake('fedcba9876543210', { text: description, sender });
});

console.log(`workflowStepIntake: ${pass} passed`);
process.exit(0);
