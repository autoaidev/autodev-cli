// Outbound secret redaction: loop RESULT/FAILURE frames, Discord notifications,
// and office JSON-RPC (complete_task / send_message) must pass through
// redactSecrets before they leave the machine. Fully offline — a local HTTP
// server captures the bytes; nothing is sent to a real office.
// Run: node test/outboundRedact.smoke.mjs  (after npm run build)
import assert from 'node:assert';
import http from 'node:http';

const { WebhookClient, discordPayload, sendDiscordWebhook } = await import('../out/webhook.js');
const { proxy } = await import('../out/commands/mcpOperate.js');

// Built from fragments so this file never holds a contiguous live-looking credential.
const gh = 'ghp_' + 'AbcdEfGhijkLmnopQrst';
const agt = 'agt_' + '0123456789abcdefABCD';
const PROSE = 'shipped the button';

let pass = 0;
const ok = async (name, fn) => { await fn(); console.log('  ✓', name); pass++; };

function listen() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = raw;
      try { body = JSON.parse(raw); } catch { /* keep text */ }
      hits.push({ headers: req.headers, body, raw });
      res.writeHead(204); res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, hits, port: addr.port });
    });
  });
}

console.log('outbound redaction: task result/failure, discord, office RPC');

await ok('task_done RESULT and task_fail FAILURE are redacted on the WS frame; ids and prose stay; caller payload is not mutated', async () => {
  const frames = [];
  const wc = new WebhookClient('wss://office.example/ws', agt, 'ctx-1');
  wc.setWsSender((f) => { frames.push(f); return true; });
  const done = { task: { text: 'T ' + PROSE, id: 'task-keep-1' }, output: `result ${PROSE} token ${gh}` };
  wc.send('task_done', done);
  const fail = { task: { text: 'U', id: 'task-keep-2' }, error: `failure ${gh} then ${PROSE}`, reason: 'no_progress' };
  wc.send('task_fail', fail);
  wc.send('task_output', { chunk: `stream ${gh}` });
  wc.send('claude_output', { output: `claude ${agt}` });

  assert.ok(done.output.includes(gh), 'caller task_done payload stays raw for local listeners');
  assert.ok(fail.error.includes(gh), 'caller task_fail payload stays raw');

  const doneFrame = frames[0];
  const doneMeta = doneFrame.task.metadata;
  assert.equal(doneFrame.task.id, 'task-keep-1');
  assert.equal(doneFrame.task.status.state, 'TASK_STATE_COMPLETED');
  assert.ok(doneMeta.output.includes(PROSE), 'non-secret result prose survives');
  assert.ok(doneMeta.output.includes('gh_REDACTED'), 'result token redacted');
  assert.ok(!JSON.stringify(doneFrame).includes(gh), 'raw token absent from the done frame');

  const failFrame = frames[1];
  const failText = failFrame.task.status.message.parts[0].text;
  assert.equal(failFrame.task.id, 'task-keep-2');
  assert.equal(failFrame.task.status.state, 'TASK_STATE_FAILED');
  assert.ok(failText.includes('gh_REDACTED') && failText.includes(PROSE), 'failure text redacted, prose kept');
  assert.ok(failFrame.task.metadata.error.includes('gh_REDACTED'));
  assert.equal(failFrame.task.metadata.reason, 'no_progress');
  assert.ok(!JSON.stringify(failFrame).includes(gh));

  assert.ok(frames[2].artifactUpdate.artifact.parts[0].text.includes('gh_REDACTED'));
  assert.ok(!frames[2].artifactUpdate.artifact.parts[0].text.includes(gh));
  assert.ok(frames[3].artifactUpdate.artifact.parts[0].text.includes('agt_REDACTED'));
  assert.ok(!JSON.stringify(frames[3]).includes(agt));
});

await ok('HTTP fallback redacts the body and leaves the Authorization header alone', async () => {
  const { server, hits, port } = await listen();
  try {
    const wc = new WebhookClient(`http://127.0.0.1:${port}/webhook/slug`, agt, 'ctx-http');
    wc.setMeta({ note: `meta ${agt}` });
    wc.send('task_fail', { task: { text: PROSE, id: 'task-http' }, error: `err ${gh}` });
    const until = Date.now() + 2000;
    while (hits.length === 0 && Date.now() < until) { await new Promise((r) => setTimeout(r, 15)); }
    assert.equal(hits.length, 1, 'one POST');
    assert.equal(hits[0].headers.authorization, `Bearer ${agt}`, 'api key header is not redacted');
    const raw = hits[0].raw;
    assert.ok(raw.includes('gh_REDACTED') && raw.includes('agt_REDACTED'));
    assert.ok(raw.includes(PROSE) && raw.includes('task-http'));
    assert.ok(!raw.includes(gh) && !raw.includes(agt), 'neither secret is in the body');
    assert.equal(hits[0].body.task.status.state, 'TASK_STATE_FAILED');
  } finally { server.close(); }
});

await ok('discord notification body redacts result text; webhook URL is only the transport', async () => {
  const shaped = discordPayload(`done ${PROSE} ${gh}`, { description: `embed ${agt}`, title: PROSE });
  assert.ok(shaped.content.includes('gh_REDACTED') && shaped.content.includes(PROSE));
  assert.ok(!shaped.content.includes(gh));
  assert.ok(shaped.embeds[0].description.includes('agt_REDACTED'));
  assert.equal(shaped.embeds[0].title, PROSE);

  const { server, hits, port } = await listen();
  try {
    sendDiscordWebhook(`http://127.0.0.1:${port}/api/webhooks/1/token`, `fail ${gh} ${PROSE}`);
    const until = Date.now() + 2000;
    while (hits.length === 0 && Date.now() < until) { await new Promise((r) => setTimeout(r, 15)); }
    assert.equal(hits.length, 1);
    assert.ok(hits[0].raw.includes('gh_REDACTED') && hits[0].raw.includes(PROSE));
    assert.ok(!hits[0].raw.includes(gh));
  } finally { server.close(); }
});

await ok('office complete_task / send_message JSON-RPC redacts output and message; task id and bearer stay', async () => {
  const { server, hits, port } = await listen();
  try {
    const endpoint = `http://127.0.0.1:${port}/api/office-mcp`;
    await proxy(endpoint, agt, {
      jsonrpc: '2.0', id: 'c1', method: 'tools/call',
      params: { name: 'complete_task', arguments: { task_id: 'task-keep-9', output: `RESULT ${PROSE} ${gh}` } },
    });
    await proxy(endpoint, agt, {
      jsonrpc: '2.0', id: 'c2', method: 'tools/call',
      params: { name: 'send_message', arguments: { to: 'ada', message: `reply ${agt} ${PROSE}` } },
    });
    const until = Date.now() + 2000;
    while (hits.length < 2 && Date.now() < until) { await new Promise((r) => setTimeout(r, 15)); }
    assert.equal(hits.length, 2);
    for (const h of hits) {
      assert.equal(h.headers.authorization, `Bearer ${agt}`);
      assert.ok(!h.raw.includes(gh) && !h.raw.includes(agt));
    }
    const done = hits[0].body;
    assert.equal(done.params.arguments.task_id, 'task-keep-9');
    assert.ok(done.params.arguments.output.includes('gh_REDACTED'));
    assert.ok(done.params.arguments.output.includes(PROSE));
    const msg = hits[1].body.params.arguments;
    assert.equal(msg.to, 'ada');
    assert.ok(msg.message.includes('agt_REDACTED') && msg.message.includes(PROSE));
  } finally { server.close(); }
});

console.log(`\noutbound redaction: ${pass} checks passed`);
