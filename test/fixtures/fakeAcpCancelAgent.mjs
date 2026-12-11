// A FAKE ACP agent for the cancel + caps tests (providerCancel / acpCaps).
// Line-delimited JSON-RPC 2.0, like grok/opencode. Env:
//   FAKE_ACP_CANCEL_MODE = 'honour' (default) | 'ignore'
//       honour: session/cancel resolves the running prompt {stopReason:'cancelled'}
//               and drops every queued prompt (also resolved 'cancelled').
//       ignore: session/cancel is swallowed — the turn keeps running.
//   FAKE_ACP_PIDFILE = path: append this process's pid (one per spawn) so a test
//       can tell a restarted agent from the original one.
//   FAKE_ACP_LOG = path: append every received method name.
// Prompts (text contains):
//   WORK     — stream an agent_message_chunk "tick" every 30 ms; never ends on its own.
//   HANG     — total silence: no update, no reply, ever (unless cancelled in 'honour' mode).
//   THINK    — agent_thought_chunk "pondering\n" + agent_message_chunk "answer\n", end_turn.
//   NARR4K   — ONE agent_message_chunk of 10 000 'x' with NO newline, end_turn.
//   BIGLINE  — first a stdout line of FAKE_ACP_BIGLINE_CHARS (default 9 MiB) chars,
//              then a normal agent_message_chunk "after-big\n", end_turn.
//   anything else — echo chunk + end_turn after 30 ms.
import process from 'node:process';
import { appendFileSync } from 'node:fs';

const MODE = process.env.FAKE_ACP_CANCEL_MODE || 'honour';
if (process.env.FAKE_ACP_PIDFILE) { try { appendFileSync(process.env.FAKE_ACP_PIDFILE, `${process.pid}\n`); } catch { /* ignore */ } }

let buf = '';
const queue = [];
let current = null; // { id, timer }

process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function update(u) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-c', update: u } }); }
function chunk(text) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }

function handle(msg) {
  if (msg.method && process.env.FAKE_ACP_LOG) { try { appendFileSync(process.env.FAKE_ACP_LOG, msg.method + '\n'); } catch { /* ignore */ } }
  if (msg.method === 'initialize') { reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } }); return; }
  if (msg.method === 'session/new') { reply(msg.id, { sessionId: 'fake-c' }); return; }
  if (msg.method === 'session/load') { reply(msg.id, {}); return; }
  if (msg.method === 'session/prompt') {
    queue.push({ id: msg.id, text: msg.params?.prompt?.[0]?.text ?? '' });
    pump();
    return;
  }
  if (msg.method === 'session/cancel') {
    if (MODE !== 'honour') return;
    if (current) { clearInterval(current.timer); clearTimeout(current.timer); reply(current.id, { stopReason: 'cancelled' }); current = null; }
    while (queue.length) reply(queue.shift().id, { stopReason: 'cancelled' });
    return;
  }
}

function end(id) {
  if (current && current.id === id) { current = null; }
  reply(id, { stopReason: 'end_turn' });
  pump();
}

function pump() {
  if (current) return;
  const job = queue.shift();
  if (!job) return;
  current = { id: job.id, timer: null };
  const t = job.text;
  if (t.includes('HANG')) { return; } // stays `current`, never replies
  if (t.includes('WORK')) {
    let n = 0;
    current.timer = setInterval(() => chunk(`tick ${++n}\n`), 30);
    return;
  }
  if (t.includes('THINK')) {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering\n' } });
    chunk('answer\n');
    current.timer = setTimeout(() => end(job.id), 20);
    return;
  }
  if (t.includes('NARR4K')) {
    chunk('x'.repeat(10000));
    current.timer = setTimeout(() => end(job.id), 20);
    return;
  }
  if (t.includes('BIGLINE')) {
    const n = Number(process.env.FAKE_ACP_BIGLINE_CHARS || 9 * 1024 * 1024);
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"pad":"' + 'y'.repeat(n) + '"}}\n');
    chunk('after-big\n');
    current.timer = setTimeout(() => end(job.id), 20);
    return;
  }
  chunk(t + '\n');
  current.timer = setTimeout(() => end(job.id), 30);
}
