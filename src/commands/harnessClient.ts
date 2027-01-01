import * as path from 'path';
import { Command } from 'commander';
import { listLiveHarnesses } from '../core/rootLock';
import {
  HarnessClient, HarnessClientError, type HarnessEvent, type Task, type TaskResult, type TaskState,
} from '../harness/client';

// ---------------------------------------------------------------------------
// `autodev harness submit|get|ls|cancel|steer|answer|prompts|result|watch|agent|
// pause|resume|stop` — thin clients over the harness HTTP API, built on the
// public SDK (src/harness/client.ts), so the CLI dogfoods it
// (docs/HARNESS-API-PLAN.md §7.2, docs/HARNESS-API.md "CLI").
//
//   --format=json  → one JSON object on stdout:
//                    {"schema":"autodev.harness.v1","ok":true,…}
//                    {"schema":"autodev.harness.v1","ok":false,"error":{code,message}}
//                    (`watch` prints one event envelope per line: NDJSON)
//   --root <path>  → the workspace whose .autodev/harness.json to use (default cwd)
//
// Exit codes: 0 ok · 1 error · 2 no harness serving the workspace ·
// 3 `submit --wait` ended in failed/cancelled · 130 interrupted (Ctrl-C).
// The bearer token is never printed.
// ---------------------------------------------------------------------------

export const HARNESS_CLI_SCHEMA = 'autodev.harness.v1';
const EXIT_ERROR = 1;
const EXIT_NOT_RUNNING = 2;
const EXIT_TASK_NOT_SUCCEEDED = 3;
const EXIT_INTERRUPTED = 130;

interface CommonOpts { format?: string; root?: string }
type Format = 'json' | 'text';

class UsageError extends HarnessClientError {
  constructor(message: string) { super(0, 'bad_request', message); }
}

function formatOf(o: CommonOpts): Format {
  const f = String(o.format ?? 'text').toLowerCase();
  if (f !== 'json' && f !== 'text') { throw new UsageError(`--format must be json or text (got "${f.slice(0, 32)}")`); }
  return f;
}

function rootOf(o: CommonOpts): string { return path.resolve(o.root ?? process.cwd()); }

function emitJson(body: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ schema: HARNESS_CLI_SCHEMA, ok: true, ...body }) + '\n');
}

function fail(fmt: Format, e: unknown): void {
  const he = e instanceof HarnessClientError ? e : new HarnessClientError(0, 'internal', e instanceof Error ? e.message : String(e));
  if (fmt === 'json') {
    process.stdout.write(JSON.stringify({ schema: HARNESS_CLI_SCHEMA, ok: false, error: { code: he.code, message: he.message } }) + '\n');
  } else {
    process.stderr.write(`✖ ${he.message} (${he.code}${he.status ? `, HTTP ${he.status}` : ''})\n`);
  }
  process.exitCode = he.code === 'not_running' ? EXIT_NOT_RUNNING : EXIT_ERROR;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s).replace(/\s+/g, ' ');

function taskLine(t: Task): string {
  const st = t.reason ? `${t.state}(${t.reason})` : t.state;
  return `${t.id}  ${st.padEnd(14)} ${t.priority === 'high' ? '[high] ' : ''}${clip(t.text, 80)}`;
}

function taskDetail(t: Task): string {
  const rows: [string, unknown][] = [
    ['id', t.id], ['state', t.state], ['reason', t.reason], ['verified', t.verified], ['text', clip(t.text, 200)],
    ['source', t.source], ['priority', t.priority], ['attempt', `${t.attempt}/${t.max_attempts}`],
    ['provider', t.provider], ['model', t.model], ['delivered_at', t.delivered_at], ['created_at', t.created_at],
    ['started_at', t.started_at], ['finished_at', t.finished_at], ['pending_prompt', t.pending_prompt_id],
    ['usage', t.usage ? `${t.usage.tokens} tokens (in ${t.usage.input_tokens}, out ${t.usage.output_tokens})` : null],
  ];
  return rows.filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k.padEnd(14)} ${String(v)}`).join('\n');
}

/** One human line per event. */
export function eventLine(e: HarnessEvent): string {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const s = (k: string): string => (d[k] === undefined || d[k] === null ? '' : String(d[k]));
  let what = '';
  switch (e.type) {
    case 'task.state': what = `${s('from') || '∅'} → ${s('to')}${d.reason ? ` (${s('reason')})` : ''}`; break;
    case 'agent.state': what = `${s('loop_state')} ${s('liveness')}`; break;
    case 'turn.ended': what = `${s('outcome')} ${s('duration_ms')}ms`; break;
    case 'message': case 'thinking': what = clip(s('text'), 120); break;
    case 'tool.started': what = s('name'); break;
    case 'tool.ended': what = `${s('name')} ${d.ok === false ? 'failed' : 'ok'}`; break;
    case 'prompt.requested': what = `${s('prompt_id')}: ${clip(s('question'), 100)}`; break;
    case 'prompt.answered': what = `${s('prompt_id')} by ${s('by')}`; break;
    case 'steer.accepted': case 'steer.delivered': what = `${s('steer_id')} ${s('mode')} ${s('delivery')}`; break;
    case 'error': what = `${s('code')}: ${clip(s('message'), 100)}`; break;
    case 'stream.reset': what = `${s('reason')} (oldest ${s('oldest_seq')})`; break;
    case 'usage': what = `${s('tokens')} tokens`; break;
    default: break;
  }
  return `${String(e.ts).slice(11, 23)} ${String(e.seq).padStart(6)} ${e.type.padEnd(16)} ${e.task_id ?? '-'}${what ? `  ${what}` : ''}`;
}

/** Abort on Ctrl-C (no process.exit: the action returns and the process ends on its own). */
function interruptible(): { signal: AbortSignal; interrupted: () => boolean; dispose: () => void } {
  const ac = new AbortController();
  const on = (): void => { ac.abort(); };
  process.once('SIGINT', on);
  return { signal: ac.signal, interrupted: () => ac.signal.aborted, dispose: () => process.removeListener('SIGINT', on) };
}

type Handler = (c: HarnessClient, fmt: Format, args: string[], opts: Record<string, unknown>) => Promise<void>;

/** Shared options + error handling for every client subcommand. */
function clientCommand(parent: Command, spec: string, desc: string, run: Handler, needsClient = true): Command {
  const cmd = parent.command(spec).description(desc)
    .option('--format <format>', 'Output format: text | json', 'text')
    .option('--root <path>', 'Workspace served by the harness (default: current directory)');
  cmd.action(async (...raw: unknown[]) => {
    const self = raw[raw.length - 1] as Command;
    const opts = self.opts() as Record<string, unknown> & CommonOpts;
    const args = raw.slice(0, -2).map((a) => (a === undefined ? '' : String(a)));
    let fmt: Format = 'text';
    try {
      fmt = formatOf(opts);
      const client = needsClient ? await HarnessClient.fromWorkspace(rootOf(opts)) : (null as unknown as HarnessClient);
      await run(client, fmt, args, opts);
    } catch (e) { fail(fmt, e); }
  });
  return cmd;
}

function intOpt(v: unknown, name: string): number | undefined {
  if (v === undefined) { return undefined; }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) { throw new UsageError(`${name} must be a positive integer`); }
  return n;
}

const listOpt = (v: unknown): string[] | undefined =>
  v === undefined ? undefined : String(v).split(',').map((x) => x.trim()).filter(Boolean);

const TERMINAL = ['succeeded', 'failed', 'cancelled'];

/** `watch --task <terminal task> --since c`: stop once the replay has been quiet this long. */
const WATCH_REPLAY_QUIET_MS = 2_000;

export function registerHarnessClientCommands(harness: Command): void {
  clientCommand(harness, 'submit <text>', 'Queue a task (prints the task; --wait follows it to the end and prints the result)', async (c, fmt, [text], o) => {
    if (o.priority !== undefined && o.priority !== 'normal' && o.priority !== 'high') { throw new UsageError('--priority must be normal or high'); }
    const so = {
      ...(o.id ? { id: String(o.id) } : {}),
      ...(o.idempotencyKey ? { idempotencyKey: String(o.idempotencyKey) } : {}),
      ...(o.priority ? { priority: o.priority as 'normal' | 'high' } : {}),
    };
    if (!o.wait) {
      const task = await c.submit(text, so);
      if (fmt === 'json') { emitJson({ task }); } else { process.stdout.write(`${taskLine(task)}\n`); }
      return;
    }
    const intr = interruptible();
    let result: TaskResult;
    try {
      result = await c.run(text, {
        ...so, signal: intr.signal,
        onEvent: fmt === 'text' ? (e) => { process.stderr.write(`${eventLine(e)}\n`); } : undefined,
      });
    } catch (e) {
      if (intr.interrupted()) { process.exitCode = EXIT_INTERRUPTED; return; }
      throw e;
    } finally { intr.dispose(); }
    if (fmt === 'json') { emitJson({ task: result.task, result }); }
    else {
      process.stdout.write(`${taskLine(result.task)}\n`);
      if (result.final_message) { process.stdout.write(`\n${result.final_message}\n`); }
    }
    if (result.task.state !== 'succeeded') { process.exitCode = EXIT_TASK_NOT_SUCCEEDED; }
  })
    .option('--id <id>', 'Task id to use (default: server-generated)')
    .option('--idempotency-key <key>', 'Repeat-safe submit: the same key returns the same task')
    .option('--priority <priority>', 'normal | high (high goes to the head of the queue)')
    .option('--wait', 'Follow the task until it is terminal and print its result (exit 3 unless succeeded)');

  clientCommand(harness, 'get <id>', 'Show one task', async (c, fmt, [id]) => {
    const task = await c.get(id);
    if (fmt === 'json') { emitJson({ task }); } else { process.stdout.write(`${taskDetail(task)}\n`); }
  });

  clientCommand(harness, 'ls', 'List tasks of this workspace (--all: list every live harness on this machine)', async (_c, fmt, _a, o) => {
    if (o.all) {
      const entries = listLiveHarnesses();
      const harnesses = await Promise.all(entries.map(async (e) => {
        const base = { root: e.root, pid: e.pid, port: e.port, socket: e.socket };
        try {
          const a = await (await HarnessClient.fromWorkspace(e.root, { timeoutMs: 3_000 })).agent();
          return { ...base, provider: a.provider, loop_state: a.loop_state, liveness: a.liveness, current_task_id: a.current_task_id, queue_depth: a.queue_depth };
        } catch (err) {
          return { ...base, error: { code: err instanceof HarnessClientError ? err.code : 'internal', message: (err as Error).message } };
        }
      }));
      if (fmt === 'json') { emitJson({ harnesses }); return; }
      if (!harnesses.length) { process.stdout.write('(no live harness servers)\n'); return; }
      for (const h of harnesses) {
        const where = h.port != null ? `127.0.0.1:${h.port}` : `unix:${h.socket}`;
        const st = 'error' in h && h.error ? `unreachable (${h.error.code})` : `${(h as { provider?: string }).provider} ${(h as { loop_state?: string }).loop_state} queue=${(h as { queue_depth?: number }).queue_depth}`;
        process.stdout.write(`${String(h.pid).padEnd(8)} ${where.padEnd(22)} ${st.padEnd(28)} ${h.root}\n`);
      }
      return;
    }
    const c = await HarnessClient.fromWorkspace(rootOf(o));
    const page = await c.list({
      ...(o.state ? { state: listOpt(o.state) as TaskState[] } : {}),
      ...(o.limit !== undefined ? { limit: intOpt(o.limit, '--limit') } : {}),
      ...(o.cursor ? { cursor: String(o.cursor) } : {}),
    });
    if (fmt === 'json') { emitJson({ tasks: page.tasks, next_cursor: page.next_cursor }); return; }
    if (!page.tasks.length) { process.stdout.write('(no tasks)\n'); }
    for (const t of page.tasks) { process.stdout.write(`${taskLine(t)}\n`); }
    if (page.next_cursor) { process.stdout.write(`… more: --cursor ${page.next_cursor}\n`); }
  }, false)
    .option('--state <states>', 'Comma list: queued,running,waiting_input,retrying,succeeded,failed,cancelled')
    .option('--limit <n>', 'Page size (default 50, max 500)')
    .option('--cursor <cursor>', 'next_cursor from the previous page')
    .option('--all', 'List every live harness server on this machine (global registry)');

  clientCommand(harness, 'cancel <id>', 'Cancel a queued or running task (the loop keeps going)', async (c, fmt, [id], o) => {
    const task = await c.cancel(id, o.reason ? String(o.reason) : undefined);
    if (fmt === 'json') { emitJson({ task }); } else { process.stdout.write(`${taskLine(task)}\n`); }
  }).option('--reason <text>', 'Why (kept in the server log)');

  clientCommand(harness, 'steer <id> <text>', 'Send guidance to a task (queue: next turn boundary; interrupt: cancel the turn and re-dispatch)', async (c, fmt, [id, text], o) => {
    if (o.mode !== undefined && o.mode !== 'queue' && o.mode !== 'interrupt') { throw new UsageError('--mode must be queue or interrupt'); }
    const steer = await c.steer(id, text, {
      ...(o.mode ? { mode: o.mode as 'queue' | 'interrupt' } : {}),
      ...(o.idempotencyKey ? { idempotencyKey: String(o.idempotencyKey) } : {}),
    });
    if (fmt === 'json') { emitJson({ steer }); } else { process.stdout.write(`${steer.id}  ${steer.mode}  ${steer.delivery}${steer.duplicate ? '  (duplicate)' : ''}\n`); }
  })
    .option('--mode <mode>', 'queue (default) | interrupt')
    .option('--idempotency-key <key>', 'Repeat-safe steer');

  clientCommand(harness, 'answer <promptId> [text]', 'Answer an ask_user prompt (free text, or --answers a,b for options)', async (c, fmt, [id, text], o) => {
    const answers = listOpt(o.answers);
    if (!answers?.length && !text) { throw new UsageError('give the answer text or --answers a,b'); }
    const prompt = await c.answer(id, answers?.length ? answers : text);
    if (fmt === 'json') { emitJson({ prompt }); } else { process.stdout.write(`${prompt.id}  ${prompt.state}  ${(prompt.answers ?? []).join(', ')}\n`); }
  }).option('--answers <list>', 'Comma list of chosen options');

  clientCommand(harness, 'prompts', 'List ask_user prompts', async (c, fmt, _a, o) => {
    const st = o.state ? String(o.state) : undefined;
    if (st && !['pending', 'answered', 'expired'].includes(st)) { throw new UsageError('--state must be pending, answered or expired'); }
    const prompts = await c.prompts(st ? { state: st as 'pending' } : {});
    if (fmt === 'json') { emitJson({ prompts }); return; }
    if (!prompts.length) { process.stdout.write('(no prompts)\n'); }
    for (const p of prompts) {
      process.stdout.write(`${p.id}  ${p.state.padEnd(9)} ${p.task_id ?? '-'}  ${clip(p.question, 80)}${p.options.length ? `  [${p.options.join(' | ')}]` : ''}\n`);
    }
  }).option('--state <state>', 'pending | answered | expired');

  clientCommand(harness, 'result <id>', 'Show the result of a terminal task (error invalid_state while it runs)', async (c, fmt, [id]) => {
    const r = await c.result(id);
    if (fmt === 'json') { emitJson({ ...r }); return; }
    process.stdout.write(`${taskDetail(r.task)}\n`);
    if (r.error) { process.stdout.write(`error          ${r.error}\n`); }
    if (r.final_message) { process.stdout.write(`\n${r.final_message}\n`); }
  });

  clientCommand(harness, 'watch', 'Stream events (json: NDJSON envelopes). With --task, stops when the task is terminal unless --follow', async (c, fmt, _a, o) => {
    const intr = interruptible();
    const taskId = o.task ? String(o.task) : undefined;
    const stopOnTerminal = !!taskId && !o.follow;
    const userSince = o.since ? String(o.since) : undefined;
    let since = userSince;
    /** Epoch observed before the task read. Its head cursor is at or past a transition that already happened. */
    let pinnedEpoch: string | null = null;
    /** The task was already terminal: replay retained events, then stop once the stream goes quiet. */
    let replayOnly = false;
    /**
     * Current state of a task that finished before this watch attached.
     * Replay must stop on the transition into THIS state, not an earlier
     * terminal one (`failed` can be requeued and later `succeeded`).
     */
    let settled: string | null = null;
    const ac = new AbortController();
    const onIntr = (): void => { ac.abort(); };
    intr.signal.addEventListener('abort', onIntr, { once: true });
    try {
      if (stopOnTerminal) {
        // Pin the cursor BEFORE reading the task, so a task that finishes
        // between the two is still in the replay. A task that is already
        // terminal never gets another event: without --since the pinned head
        // is at or past that transition, and subscribing there prints nothing.
        if (!since) {
          const h = await c.health();
          if (h.epoch) { pinnedEpoch = h.epoch; since = `${h.epoch}:${h.seq}`; }
        }
        const t = await c.get(taskId!);
        if (TERMINAL.includes(t.state)) {
          if (!userSince && pinnedEpoch) {
            // Rewind to the start of this epoch and replay this task's retained
            // events through its terminal task.state. A watch that attaches
            // after the task finished (or while it finishes) still prints that
            // transition, then stops. If the ring has evicted it, replayOnly
            // ends the watch instead of waiting forever.
            since = `${pinnedEpoch}:0`;
            settled = t.state;
          }
          if (!userSince && fmt === 'text') { process.stderr.write(`task ${t.id} is already ${t.state}\n`); }
          replayOnly = true;
        }
      }
      const it = c.watch({
        signal: ac.signal,
        ...(taskId ? { taskId } : {}),
        ...(since ? { since } : {}),
        ...(o.types ? { types: listOpt(o.types) } : {}),
        ...(o.include ? { include: listOpt(o.include) as ('thinking' | 'raw')[] } : {}),
      })[Symbol.asyncIterator]();
      const emit = (e: HarnessEvent): void => {
        process.stdout.write(fmt === 'json' ? `${JSON.stringify(e)}\n` : `${eventLine(e)}\n`);
      };
      // A rewound replay is buffered so a repeated `failed` (requeued, then failed
      // again) stops on the latest transition into `settled`, and events after
      // that transition are not printed. `succeeded` / `cancelled` are final, so
      // the first match is the only one.
      const replay: HarnessEvent[] = [];
      let cut = -1;
      for (;;) {
        let quiet: ReturnType<typeof setTimeout> | null = null;
        const next = await Promise.race([
          it.next(),
          ...(replayOnly ? [new Promise<'quiet'>((r) => { quiet = setTimeout(() => r('quiet'), WATCH_REPLAY_QUIET_MS); })] : []),
        ]);
        if (quiet) { clearTimeout(quiet); }
        if (next === 'quiet' || next.done) { break; }
        const e = next.value;
        if (settled !== null) {
          replay.push(e);
          const to = (e.data as { to?: string } | null)?.to;
          if (e.type === 'task.state' && e.task_id === taskId && to === settled) {
            cut = replay.length - 1;
            if (settled !== 'failed') { break; }
          }
          continue;
        }
        emit(e);
        if (!stopOnTerminal) { continue; }
        const to = (e.data as { to?: string } | null)?.to;
        if (e.type === 'task.state' && e.task_id === taskId && to && TERMINAL.includes(to)) { break; }
        // A reset may have hidden the terminal transition (restart / gap): ask.
        if (e.type === 'stream.reset' && !replayOnly && TERMINAL.includes((await c.get(taskId!)).state)) { break; }
      }
      // No transition into `settled` was replayed (the ring dropped it, or
      // --types filtered it out): print what the replay did return, e.g. the
      // stream.reset that reports the gap, rather than nothing at all.
      const upTo = cut >= 0 ? cut : replay.length - 1;
      for (let i = 0; i <= upTo; i++) { emit(replay[i]); }
      ac.abort();
      await it.return?.(undefined);
    } finally { intr.signal.removeEventListener('abort', onIntr); ac.abort(); intr.dispose(); }
    if (intr.interrupted()) { process.exitCode = EXIT_INTERRUPTED; }
  })
    .option('--task <id>', 'Only this task\'s events')
    .option('--since <cursor>', 'Resume after this cursor (<epoch>:<seq>); default: live from now')
    .option('--types <list>', 'Comma list of types or families (task, tool, message, turn, …)')
    .option('--include <list>', 'Opt-in kinds: thinking,raw')
    .option('--follow', 'With --task: keep streaming after the task is terminal');

  const agentOut = (fmt: Format, a: Awaited<ReturnType<HarnessClient['agent']>>): void => {
    if (fmt === 'json') { emitJson({ agent: a }); return; }
    const rows: [string, unknown][] = [
      ['root', a.root], ['provider', a.provider], ['model', a.model], ['loop_state', a.loop_state], ['liveness', a.liveness],
      ['current_task', a.current_task_id], ['queue_depth', a.queue_depth], ['office_bound', a.office_bound],
      ['pause_req', a.pause_requested], ['stopping', a.stopping], ['cursor', a.cursor ?? `${a.epoch}:${a.seq}`], ['version', a.version],
    ];
    process.stdout.write(rows.filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k.padEnd(14)} ${String(v)}`).join('\n') + '\n');
  };

  clientCommand(harness, 'agent', 'Show the agent snapshot (loop state, liveness, current task, queue depth)', async (c, fmt) => agentOut(fmt, await c.agent()));
  clientCommand(harness, 'pause', 'Stop picking new tasks at the next turn boundary', async (c, fmt, _a, o) => agentOut(fmt, await c.pause(o.reason ? String(o.reason) : undefined)))
    .option('--reason <text>', 'Why');
  clientCommand(harness, 'resume', 'Resume picking tasks', async (c, fmt) => agentOut(fmt, await c.resume()));
  clientCommand(harness, 'stop', 'Stop the harness process (drains the running turn; --cancel cancels it)', async (c, fmt, _a, o) => {
    agentOut(fmt, await c.stop({ ...(o.cancel ? { cancel: true } : {}), ...(o.reason ? { reason: String(o.reason) } : {}) }));
  })
    .option('--cancel', 'Cancel the running task instead of letting it finish')
    .option('--reason <text>', 'Why');
}

