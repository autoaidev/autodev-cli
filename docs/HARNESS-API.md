# AutoDev Harness API

The harness API lets another program drive an AutoDev agent and watch it in real time. You can submit tasks, cancel them, steer them, answer the agent's questions, and follow a typed, resumable event stream.

One harness serves one agent workspace. It runs the same task loop as `autodev start`, in the same process, and adds a small HTTP server on `127.0.0.1` (`harness serve`), or speaks JSON-RPC over its own stdin and stdout (`harness stdio`, §9). Tasks still go through `TODO.md`, so the agent, the office and the harness all see the same queue.

The design notes are in [HARNESS-API-PLAN.md](HARNESS-API-PLAN.md). This page is the reference.

Contents:

1. [Quick start](#1-quick-start)
2. [Discovery and auth](#2-discovery-and-auth)
3. [Endpoints](#3-endpoints)
4. [Events](#4-events)
5. [Task states and reasons](#5-task-states-and-reasons)
6. [Limits and error codes](#6-limits-and-error-codes)
7. [TypeScript SDK](#7-typescript-sdk)
8. [CLI subcommands](#8-cli-subcommands)
9. [stdio JSON-RPC](#9-stdio-json-rpc)
10. [Kill switch and limitations](#10-kill-switch-and-limitations)
11. [Behaviour changes in 1.6.0](#11-behaviour-changes-in-160)

---

## 1. Quick start

Start a harness on a workspace:

```bash
autodev harness serve ./my-project -p claude-cli
# Harness   : http://127.0.0.1:41873
# Discovery : ./my-project/.autodev/harness.json (0600 — holds the bearer token)
```

The port is random unless you pass `--port`. The port and the token are in `.autodev/harness.json`.

Submit a task and follow it with curl:

```bash
cd my-project
P=$(jq -r .port .autodev/harness.json); T=$(jq -r .token .autodev/harness.json)
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')

curl -s "${A[@]}" -d '{"text":"Add a /healthz endpoint","idempotency_key":"ci-42"}' localhost:$P/v1/tasks
# {"task":{"id":"task-2026-12-11-9f2c1a","state":"queued",...}}   (an idle loop may already report "running")

curl -N "${A[@]}" "localhost:$P/v1/tasks/task-2026-12-11-9f2c1a/events?since=0"
# id: k3f9a1:43
# event: task.state
# data: {"v":1,"epoch":"k3f9a1","seq":43,"type":"task.state","task_id":"task-2026-12-11-9f2c1a","data":{"from":"queued","to":"running",...}}

curl -s "${A[@]}" localhost:$P/v1/tasks/task-2026-12-11-9f2c1a/result
```

Or do the same with the CLI, which finds the harness from the current directory:

```bash
autodev harness submit "Add a /healthz endpoint" --wait
```

Or from TypeScript:

```ts
import { HarnessClient } from 'autodev-cli/harness';

const c = await HarnessClient.fromWorkspace('./my-project');
const r = await c.run('Add a /healthz endpoint', { onEvent: (e) => console.log(e.type) });
console.log(r.task.state, r.final_message);
```

### `harness serve` options

| Option | Meaning |
|---|---|
| `[path]` | Workspace root (default: current directory) |
| `-p, --provider <id>` | Provider, resolved the same way as `autodev start` |
| `-m, --model <model>` | Model for this run |
| `--port <n>` | TCP port on 127.0.0.1. Default `0` (random) |
| `--socket` | Serve on `.autodev/harness.sock` (0600). TCP is then off unless `--port` is also given |
| `--no-office` | Ignore any office binding in `.autodev/settings.json` for this run |
| `--token-file <file>` | Use a stable token from this file, or create the file (0600) with a new token |
| `--allow-origin <origin>` | Allow one browser origin, for example `http://localhost:3000`. Repeatable |

A harness owns its workspace through the root lock `.autodev/harness.lock` (see [Behaviour changes in 1.6.0](#11-behaviour-changes-in-160)). A second `harness serve`, `harness stdio` or `autodev start` on the same root is refused with exit code **75** while the first one is alive. Stop the harness with Ctrl-C, SIGTERM, `POST /v1/agent/stop` or `autodev harness stop`.

---

## 2. Discovery and auth

### The discovery file

On start, the server writes `<root>/.autodev/harness.json`. It is written atomically and with mode `0600`, because it holds the token:

```json
{
  "v": 1,
  "pid": 918734,
  "pidStart": "88451234",
  "port": 41873,
  "socket": null,
  "token": "…43 chars…",
  "epoch": "k3f9a1",
  "startedAt": "2026-12-11T10:00:00.000Z",
  "provider": "claude-cli",
  "root": "/home/me/my-project"
}
```

- `port` is null for a socket-only harness; `socket` is null without `--socket`.
- `pidStart` is the process start time (Linux). With `pid`, it tells a live harness from a stale file left by a crash.
- The file is deleted on a clean exit. If you find one whose pid is not running, it is stale: ignore it. A live harness always holds `.autodev/harness.lock` as well; a `harness.json` whose pid does not hold the lock is a leftover and never blocks a new loop.
- `epoch` changes on every start. Event cursors include it (see [Events](#4-events)).

### Finding every harness on the machine

Each harness also registers in `~/.autodev/harness/registry.json`, a capped list of `{root, pid, pidStart, port, socket}`. Dead entries are pruned when the file is read. `autodev harness ls --all` prints the live ones. The registry holds no tokens; read each root's `harness.json` for that.

### Auth

- Every request except `GET /v1/health` needs `Authorization: Bearer <token>`. A missing or wrong token gets `401 unauthorized`.
- The token is 32 random bytes (base64url). It **changes on every start**. Read it from `harness.json` each time, or pass `--token-file` for a token that stays the same across restarts. To rotate a `--token-file` token, replace the file's contents and restart the harness.
- The server listens on `127.0.0.1` only (or a 0600 unix socket). It is not reachable from other machines.
- The `Host` header must be `127.0.0.1`, `localhost` or `[::1]` (any port). Anything else gets `403 forbidden`. This blocks DNS-rebinding attacks from web pages.
- Requests without an `Origin` header (curl, SDKs, other programs) are allowed. A request with a browser `Origin` gets `403 forbidden` unless that exact origin was allowed with `--allow-origin`. An allowed origin also gets CORS headers and preflight answers.
- Nothing the server prints or returns contains the token. Do not log it yourself.

---

## 3. Endpoints

All bodies are JSON. All errors have one shape:

```json
{"error": {"code": "task_not_found", "message": "task task-2026-12-11-000000 not found"}}
```

| Method | Path | Success |
|---|---|---|
| GET | `/v1/health` | 200 `{ok, version, epoch, seq}` (no auth) |
| GET | `/v1/agent` | 200 `{agent}` |
| POST | `/v1/agent/pause` | 200 `{agent}` |
| POST | `/v1/agent/resume` | 200 `{agent}` |
| POST | `/v1/agent/stop` | 202 `{agent}`, then the process exits |
| POST | `/v1/tasks` | 202 `{task}` new, 200 `{task}` idempotent repeat |
| GET | `/v1/tasks` | 200 `{tasks, next_cursor}` |
| GET | `/v1/tasks/:id` | 200 `{task}` |
| POST | `/v1/tasks/:id/cancel` | 202 `{task}` |
| POST | `/v1/tasks/:id/steer` | 202 `{steer}` |
| GET | `/v1/tasks/:id/result` | 200 `{task, final_message, usage, error}`; 409 until terminal |
| GET | `/v1/prompts` | 200 `{prompts}` |
| POST | `/v1/prompts/:id/answer` | 200 `{prompt}` |
| GET | `/v1/events` | SSE stream |
| GET | `/v1/tasks/:id/events` | SSE stream of one task |
| GET | `/v1/events.ndjson` | 200 `{events, next}` (long-poll) |

### GET /v1/health

No auth, and no details beyond these four fields. Returns 503 with `ok:false` while the loop is starting or restarting.

```json
{"ok": true, "version": "1.5.0", "epoch": "k3f9a1", "seq": 1311}
```

`epoch:seq` is the current end of the event stream. Use it as a `since` cursor to watch only what happens next.

### GET /v1/agent

```json
{"agent": {
  "root": "/home/me/my-project", "provider": "claude-cli", "model": null,
  "loop_state": "running", "liveness": "ok",
  "current_task_id": "task-2026-12-11-9f2c1a", "turn_id": "t-3", "queue_depth": 2,
  "usage": null, "office_bound": false,
  "epoch": "k3f9a1", "seq": 1311, "cursor": "k3f9a1:1311",
  "started_at": "2026-12-11T10:00:00.000Z", "heartbeat_at": "2026-12-11T10:04:10.000Z", "heartbeat_age_ms": 1200,
  "pause_requested": false, "stopping": false, "version": "1.5.0"
}}
```

- `loop_state`: `idle | running | paused | stopping`.
- `liveness`: `ok | stale | dead`, from the loop heartbeat age.
- `pause_requested`: a pause was asked for; `loop_state` becomes `paused` at the next turn boundary.

### POST /v1/agent/pause, /resume, /stop

```bash
curl -s "${A[@]}" -d '{"reason":"maintenance"}' localhost:$P/v1/agent/pause
curl -s "${A[@]}" -X POST localhost:$P/v1/agent/resume
curl -s "${A[@]}" -d '{"cancel":true}' localhost:$P/v1/agent/stop
```

- `pause {reason?}`: stop picking new tasks. The running turn finishes. Returns `{agent}`.
- `resume`: start picking tasks again. It also lifts a rate-limit or re-auth pause, like the `/resume` command. 409 `invalid_state` while stopping.
- `stop {cancel?, reason?}`: 202. By default the harness drains: it picks no new task, lets the running turn finish, then exits. With `cancel:true` it cancels the running task first. Sending `stop` again with `cancel:true` upgrades a drain. After `stop`, new submits get 409 `invalid_state`.

### POST /v1/tasks

```json
{"text": "Fix the flaky login test", "id": "task-2026-12-11-a1b2c3",
 "idempotency_key": "ci-42", "priority": "high", "metadata": {"pr": 812}}
```

| Field | Required | Notes |
|---|---|---|
| `text` | yes | ≤ 64 KB |
| `id` | no | `task-YYYY-MM-DD-hex6`, a UUID or 16 hex chars. Default: generated |
| `idempotency_key` | no | 1-256 chars. A repeat returns the existing task with status 200 instead of 202 |
| `priority` | no | `normal` (default) or `high`. High goes to the head of the queue |
| `metadata` | no | Any JSON object ≤ 16 KB, returned on the task |

Response: 202 `{task}`. The task usually comes back `queued`, but an idle loop may already have picked it, so `running` is possible too. The task is durable in `TODO.md` when this returns, and the loop is woken at once. `delivered_at` is set later, when the loop confirms the line survived (see the `task.delivered` event). 429 `queue_full` when 1,000 tasks are not yet terminal.

The task object:

```json
{"task": {
  "id": "task-2026-12-11-a1b2c3", "text": "Fix the flaky login test",
  "state": "running", "reason": null, "verified": null,
  "source": "harness", "priority": "normal",
  "attempt": 1, "max_attempts": 3,
  "provider": "claude-cli", "model": null, "session_id": null,
  "usage": {"input_tokens": 1200, "output_tokens": 340, "tokens": 1540, "context_pct": 12},
  "pending_prompt_id": null, "delivered_at": "2026-12-11T10:00:21.000Z",
  "final_message": null,
  "created_at": "…", "started_at": "…", "updated_at": "…", "finished_at": null,
  "first_seq": 42, "last_seq": 77,
  "transitions": [
    {"to": "queued", "at": "…", "cause": "submitted", "seq": 42, "reason": null},
    {"to": "running", "at": "…", "cause": "picked", "seq": 44, "reason": null}
  ],
  "metadata": {"pr": 812}
}}
```

- `source`: `harness | office | todo | discord | email`. Tasks already in `TODO.md` when the harness starts are adopted with `source:"todo"`.
- `verified`: only set on `succeeded`. `false` means the engine marked the task done itself (see `forced_done` below).
- `usage`: null when the provider reports no token usage (grok).
- `final_message`: the agent's last message, set when the task is terminal (≤ 32 KB).
- `first_seq` / `last_seq`: the task's range in the event stream.
- `transitions`: the last 32 state changes. `cause` is one of `submitted, delivered, picked, retry, prompt, answered, interrupted, requeued, outcome`.

### GET /v1/tasks

Query: `state` (comma list or repeated), `limit` (1-500, default 50), `cursor` (the previous page's `next_cursor`).

```bash
curl -s "${A[@]}" "localhost:$P/v1/tasks?state=queued,running&limit=20"
# {"tasks":[…],"next_cursor":"…"}     next_cursor is null on the last page
```

The harness keeps every non-terminal task and the last 500 terminal ones, in `.autodev/harness/tasks.json`, so they survive restarts.

### GET /v1/tasks/:id

`{task}`, or 404 `task_not_found`.

### POST /v1/tasks/:id/cancel

Body: `{reason?}`. Returns 202 `{task}`.

- A queued task is cancelled at once: the response already says `cancelled`, and its `TODO.md` line becomes `- [x] … (cancelled)`.
- A running task: the provider turn is stopped, and the task becomes `cancelled` shortly after. Watch for `task.state → cancelled`. The loop keeps going and picks the next task. It does not wait for, verify or retry the cancelled turn.
- A terminal task: 409 `invalid_state`.

### POST /v1/tasks/:id/steer

Send guidance to a task that is queued or running.

```json
{"text": "Use port 8081 instead", "mode": "interrupt", "idempotency_key": "st-1"}
```

- `mode: "queue"` (default): delivered at the next turn boundary.
- `mode: "interrupt"`: the current turn is cancelled and the task is dispatched again with your text in front. This is not a cancel, and it does not count as a retry attempt.

What happens depends on the task's state:

- **Running task.** The steer takes the normal steer path: `durable`, `live` or `buffered` (see `delivery` below). A `buffered` steer is written to `TODO.md` at the next turn boundary. If the task then **succeeds** before that boundary, the text still lands in `TODO.md`, as a new task of its own. If the task is cancelled or fails first, the buffered steer is dropped.
- **Queued task.** The steer is **held** for that task (`delivery: "buffered"`) and put in front of the task's prompt when the loop dispatches it, so it never becomes a separate task. `mode: "interrupt"` on a queued task does the same: there is no turn to interrupt yet.
- **Dropped steers.** A held steer whose task ends before it is dispatched (cancelled, failed, succeeded, or closed because its `TODO.md` line was removed by hand) is dropped. So is a buffered steer for a running task that is cancelled or fails. Either way you get `steer.delivered` with `{"delivery": "dropped", "reason": "task_cancelled" | "task_failed" | "task_succeeded"}`, and the steer stops counting against the limit.
- **Held steers are in memory only.** They are lost when the harness restarts. Only `durable` steers survive a restart. At most 100 steers can be held at once; beyond that, steering a queued task fails with 429 `steer_queue_full`.

Response 202:

```json
{"steer": {"id": "steer-…", "delivery": "durable", "mode": "interrupt",
           "task_id": "task-2026-12-11-a1b2c3", "from": "harness", "duplicate": false}}
```

- `delivery`: `durable` (persisted to `.autodev/pending-steers.jsonl`, survives a restart), `live` (injected into a running session), or `buffered` (held in memory and written to the task at the next boundary).
- `duplicate: true` means the `idempotency_key` was seen before; you get the first receipt back.
- `from` is always set by the server. Clients cannot choose it.
- Events: `steer.accepted`, then `steer.delivered` when the agent has it, or `steer.delivered{delivery:"dropped", reason}` when it never will.
- Errors: 409 `invalid_state` for a terminal task; 429 `steer_queue_full` when 100 steers are undelivered.

### GET /v1/tasks/:id/result

Only for a terminal task (`succeeded`, `failed` or `cancelled`). Otherwise 409 `invalid_state`.

```json
{"task": {…}, "final_message": "Added GET /healthz returning 200 …", "usage": {…}, "error": null}
```

`error` holds the last failure text when the task failed.

### GET /v1/prompts and POST /v1/prompts/:id/answer

When the agent asks the user a question (the `ask_user` tool), a prompt appears here and on the event stream as `prompt.requested`. The task's state becomes `waiting_input`.

```bash
curl -s "${A[@]}" "localhost:$P/v1/prompts?state=pending"
```

```json
{"prompts": [{
  "id": "prompt-0a1b2c3d4e5f", "task_id": "task-2026-12-11-a1b2c3",
  "question": "Which database?", "options": ["postgres", "sqlite"],
  "allow_other": false, "multi_select": false,
  "state": "pending", "answers": null, "by": null,
  "created_at": "…", "answered_at": null
}]}
```

`state` filter: `pending | answered | expired`. Answer with chosen options or free text:

```bash
curl -s "${A[@]}" -d '{"answers":["sqlite"]}' localhost:$P/v1/prompts/prompt-0a1b2c3d4e5f/answer
curl -s "${A[@]}" -d '{"text":"use sqlite for now"}' localhost:$P/v1/prompts/prompt-0a1b2c3d4e5f/answer
```

Returns `{prompt}` with `state:"answered"` and `by:"harness"`. Errors: 400 when an answer is not one of the options (and `allow_other` is false), 404 `prompt_not_found`, 409 `invalid_state` if it was already answered (for example from the office: the first answer wins).

The agent-side producer of prompts (`mcp-operate --harness`, which lets `ask_user` reach the harness without an office) ships in a later phase. Until then, prompts come from producers that call the internal endpoint.

---

## 4. Events

### The envelope

Every event, on every transport, has the same envelope:

```json
{
  "v": 1,
  "epoch": "k3f9a1",
  "seq": 1311,
  "ts": "2026-12-11T10:00:00.123Z",
  "type": "tool.started",
  "task_id": "task-2026-12-11-a1b2c3",
  "turn_id": "t-7",
  "provider": "claude-cli",
  "data": {"call_id": "toolu_01", "name": "Edit", "input": {"file_path": "src/app.ts"}}
}
```

- `epoch` changes every time the harness starts.
- `seq` increases by one for every event within an epoch. It is assigned in one place, so there are no gaps.
- `task_id` is null outside a task. `turn_id` names the provider turn within the task.
- A cursor is `<epoch>:<seq>`, the last event you have.

### Event types

| type | data |
|---|---|
| `agent.state` | `{loop_state, liveness, model}`. Re-sent every 60 s while idle, with `reemit:true` |
| `task.state` | `{from, to, reason, attempt, cause, verified?}` |
| `task.delivered` | `{delivered_at, how, source}` |
| `turn.started` | `{attempt}` |
| `turn.ended` | `{outcome, duration_ms, source}`. `outcome`: `end_turn, cancelled, watchdog, crash, rate_limit, reauth, error` |
| `message` | `{role:"assistant", text, final}`. Text is coalesced (250 ms or 4 KB); one event is at most 32 KB |
| `thinking` | `{text}`. Only with `include=thinking` |
| `tool.started` | `{call_id, name, input, truncated?}` |
| `tool.ended` | `{call_id, name, ok, output, duration_ms, truncated?, error?, error_code?, error_kind?}` — the `error*` keys only on a failed call that reported them |
| `todo.updated` | `{items:[{id,text,state}], removed, total, source}`. Changes only, debounced 500 ms |
| `usage` | `{input_tokens, output_tokens, tokens, context_tokens, context_pct, model}` |
| `prompt.requested` | `{prompt_id, question, options, allow_other, multi_select, steps?}` |
| `prompt.answered` | `{prompt_id, answers, by}` |
| `steer.accepted` / `steer.delivered` | `{steer_id, mode, delivery}`; a dropped steer has `delivery: "dropped"` and `reason` |
| `error` | `{code, message, retryable, retry_at?}`. `code`: `reauth_required, rate_limit, provider_crash, stop_failure, internal` |
| `artifact` | `{path, kind}` |
| `stream.reset` | `{reason: "epoch_changed" \| "cursor_expired", oldest_seq}` |
| `stream.overflow` | `{dropped_from_seq}`. The last event before the server closes a slow client |
| `provider.raw` | `{kind, payload, event_type?}`. Unknown provider events, redacted and capped. Only with `include=raw` |

Tool input and output are capped at 16 KB each (the first and last 8 KB, with `truncated:true`). Secrets are redacted before events are published.

### SSE

`GET /v1/events` streams every event. `GET /v1/tasks/:id/events` streams one task's events (404 if the task is unknown).

Query parameters:

| Param | Meaning |
|---|---|
| `since=<epoch>:<seq>` | Replay everything after this cursor, then continue live. A bare number is a seq in the current epoch. Without it, the stream starts live from now |
| `types=tool,message` | Only these types. Families work: `task`, `turn`, `tool`, `prompt`, `steer`, `agent`, `todo`, `stream`, `provider` |
| `include=thinking,raw` | Opt in to `thinking` and `provider.raw` |
| `task=<id>` | Same as the per-task path |

The `Last-Event-ID` header, if present, wins over `since`. `EventSource` and the SDK send it on reconnect.

Framing:

```
: ok k3f9a1:1310

id: k3f9a1:1311
event: tool.started
data: {"v":1,"epoch":"k3f9a1","seq":1311,"type":"tool.started",...}

: hb k3f9a1:1311
```

- Each event has `id: <epoch>:<seq>`, `event: <type>` and one `data:` line with the envelope.
- Lines starting with `:` are comments. The first one names the stream's start cursor. `: hb <epoch>:<seq>` is a heartbeat, sent every 15 s; it does not use a seq. If you see no bytes at all for 45 s, reconnect.
- `EventSource` in a browser cannot send an `Authorization` header, so use fetch streaming (the SDK does) or an allowed origin with a proxy.

### Resume and reset

- Reconnect with the last id you saw (`Last-Event-ID` or `since`). If it is in the current epoch and still in the buffer, you get every later event once, in order, and then live events. There is no gap between the replay and live.
- If the cursor is from another epoch (the harness restarted) or older than the buffer, the first event is `stream.reset` with `reason: epoch_changed` or `cursor_expired` and `oldest_seq`, the oldest event still buffered. The stream then continues live from now; to also get the buffered events of the new epoch, reconnect with `since=<epoch>:<oldest_seq - 1>` (the SDK's `watch()` does this for you). Re-read `GET /v1/agent` and `GET /v1/tasks` to rebuild your view; task state lives in the registry and survives restarts.
- The buffer holds the last 10,000 events or 16 MB, whichever is smaller.
- A client that does not keep up (2,000 events or 4 MB queued) gets `stream.overflow` and the connection is closed. Reconnect with your last id; the buffer still has the events.

### Long-poll: GET /v1/events.ndjson

For clients that cannot read SSE. Same query as SSE, plus `wait` (seconds, ≤ 30, default 25) and `limit` (≤ 1,000, default 500).

```bash
curl -s "${A[@]}" "localhost:$P/v1/events.ndjson?since=k3f9a1:1311&wait=25"
# {"events":[…],"next":"k3f9a1:1320"}
```

It returns as soon as events arrive, or empty after `wait` seconds. Pass `next` as `since` on the next call. `wait=0` returns what is buffered without waiting. A reset is returned as a `stream.reset` event in `events`.

---

## 5. Task states and reasons

```
          submit (durable in TODO.md)
                │
             queued ─────────── cancel ──────────────┐
                │ loop picks the task                 │
                ▼                                     ▼
  ┌───────► running ◄── answer ── waiting_input    cancelled (final)
  │            │  └──── ask_user ──────►│             ▲
  │  backoff   │                        └── cancel ───┤
  └─ retrying ◄┤ hard fail / rate limit / re-auth     │
               ├── agent marks it done ──► succeeded (final)
               ├── engine forces it done ► succeeded{verified:false}
               ├── retries exhausted ────► failed
               └── cancel ────────────────────────────┘
```

| State | Meaning |
|---|---|
| `queued` | In `TODO.md`, waiting to be picked |
| `running` | The agent is working on it |
| `waiting_input` | The agent asked a question; answer it through `/v1/prompts` |
| `retrying` | A turn failed and the loop is backing off before retrying |
| `succeeded` | Done. Final |
| `failed` | Retries exhausted or blocked. Terminal for you; the line moves to a `## Failed` section of `TODO.md`. The engine may still re-queue it (`reason: requeued`) |
| `cancelled` | Cancelled by you or the office. Final |

`interrupted` appears only as a transition target: a task that was running when the harness restarted goes `running → interrupted → queued` and is picked again.

`reason` explains the state:

| reason | When |
|---|---|
| `agent_done` | The agent checked the task off |
| `forced_done` | The engine checked it off after the agent stopped making progress (`verified:false`) |
| `retries_exhausted` | The attempt limit was reached |
| `stranded` | The task was left running by a previous process |
| `no_progress` | Repeated turns made no progress |
| `provider_error` | The provider failed |
| `reauth_required` | The provider needs a new login. The task goes back to `queued` and the loop pauses |
| `rate_limited` | The provider is rate-limited |
| `cancelled_by_client` / `cancelled_by_office` | Who cancelled it |
| `loop_stopped` | The loop stopped while the task ran |
| `requeued` | A failed task was taken up again |

`succeeded` and `cancelled` are final: nothing follows them. Treat `failed` as the end of the task for your purposes.

---

## 6. Limits and error codes

| Thing | Limit | When exceeded |
|---|---|---|
| Request body | 256 KB | 413 `payload_too_large` |
| Task text / steer text | 64 KB / 32 KB | 400 |
| Non-terminal tasks | 1,000 | 429 `queue_full` |
| Terminal tasks kept | 500 | Oldest dropped |
| Undelivered steers | 100 | 429 `steer_queue_full` |
| Pending prompts | 50 | 429 `prompt_queue_full` |
| SSE streams + long-polls | 32 | 503 `too_many_subscribers` |
| Event buffer | 10,000 events / 16 MB | `stream.reset{cursor_expired}` for older cursors |
| Per-client send queue | 2,000 events / 4 MB | `stream.overflow`, connection closed |
| Idempotency keys (tasks, steers) | 2,000 each, 24 h | Oldest forgotten |
| `transitions[]` per task | 32 | Oldest dropped |
| Request headers / request body time | 10 s / 30 s | Connection closed |

| code | HTTP | Meaning |
|---|---|---|
| `bad_request` | 400 | Invalid body or query (also 405 for a wrong method) |
| `unauthorized` | 401 | Missing or wrong token |
| `forbidden` | 403 | Host or Origin not allowed |
| `not_found` | 404 | No such endpoint |
| `task_not_found` | 404 | No task with that id |
| `prompt_not_found` | 404 | No prompt with that id |
| `invalid_state` | 409 | Not allowed in the current state (result before terminal, cancel or steer a terminal task, answer twice, submit while stopping) |
| `payload_too_large` | 413 | Body over 256 KB |
| `queue_full` | 429 | Too many open tasks |
| `steer_queue_full` | 429 | Too many undelivered steers |
| `prompt_queue_full` | 429 | Too many pending prompts |
| `too_many_subscribers` | 503 | Too many streams |
| `internal` | 500, or 503 while the loop is starting or restarting | Retry 503 after a short wait |

---

## 7. TypeScript SDK

```ts
import { HarnessClient, HarnessClientError } from 'autodev-cli/harness';
```

`autodev-cli/harness` has no dependencies and no side effects on import. The module itself needs Node 18 or newer (global `fetch`); the `autodev-cli` package as a whole declares `engines.node >=22.12`, because the HTML mail parser loads an ESM-only dependency that Node can `require()` only from 22.12. TypeScript resolves `autodev-cli/harness` with `moduleResolution` `node10` (via `typesVersions`), `node16`/`nodenext` and `bundler`. It also re-exports the contract types: `Task`, `TaskState`, `HarnessEvent`, `AgentSnapshot`, `Prompt`, `SteerAccepted`, `TERMINAL_STATES` and the rest.

### Connecting

```ts
// From a workspace: reads .autodev/harness.json and checks the process is alive.
const c = await HarnessClient.fromWorkspace('/path/to/project');

// Or explicitly:
const c2 = new HarnessClient({ baseUrl: 'http://127.0.0.1:41873', token });
const c3 = new HarnessClient({ socketPath: '/path/to/project/.autodev/harness.sock', token });
```

`fromWorkspace` uses the TCP port when there is one and the unix socket otherwise. It throws `HarnessClientError` with code `not_running` when no live harness serves the root. A client made by `fromWorkspace` also re-reads `harness.json` when the server goes away, so `watch()` follows a restarted harness to its new port and token.

Options: `{ baseUrl?, socketPath?, token, root?, timeoutMs? }`. `timeoutMs` (default 30 s) applies to every call except `watch()` and `run()`.

### Methods

| Method | Returns |
|---|---|
| `health()` | `{ok, version, epoch, seq}` |
| `agent()` | `AgentView` (the agent snapshot) |
| `submit(text, {id?, idempotencyKey?, priority?, metadata?})` | `Task` |
| `get(id)` | `Task` |
| `list({state?, limit?, cursor?})` | `{tasks, next_cursor}` |
| `cancel(id, reason?)` | `Task` |
| `steer(id, text, {mode?, idempotencyKey?})` | `SteerAccepted` |
| `answer(promptId, answers: string[] \| string)` | `Prompt` (an array sends `answers`, a string sends `text`) |
| `result(id)` | `TaskResult` `{task, final_message, usage, error?}` |
| `prompts({state?})` | `Prompt[]` |
| `pause(reason?)` / `resume()` | `AgentView` |
| `stop({cancel?, reason?})` | `AgentView`; the server then exits |
| `watch({since?, taskId?, types?, include?, signal?, maxRetries?, idleTimeoutMs?})` | `AsyncIterable<HarnessEvent>` |
| `run(text, {onEvent?, signal?, id?, idempotencyKey?, priority?, metadata?})` | `TaskResult` |

### Errors

Every failure is a `HarnessClientError` with `status` (the HTTP status, or 0 when there was no response), `code` and `message`. The codes are the server's codes from [section 6](#6-limits-and-error-codes), plus:

- `unavailable`: no connection, or the request timed out.
- `not_running`: `fromWorkspace` found no live harness.
- `bad_response`: the server sent something that is not the expected JSON.
- `aborted`: you aborted, or `run()` stopped following.

```ts
try {
  await c.result(id);
} catch (e) {
  if (e instanceof HarnessClientError && e.code === 'invalid_state') { /* not finished yet */ }
}
```

### watch()

```ts
const ac = new AbortController();
for await (const e of c.watch({ taskId, since: cursor, types: ['task', 'tool', 'message'], signal: ac.signal })) {
  if (e.type === 'stream.reset') { await resync(); continue; }
  handle(e);
}
```

- It reads SSE over `fetch` streaming, so it can send the `Authorization` header.
- On a dropped connection it reconnects with `Last-Event-ID` and exponential backoff (250 ms up to 10 s). It throws after `maxRetries` (default 10) failed connects in a row.
- It never yields the same event twice (the de-dupe key is epoch + seq), and it yields `stream.reset` and `stream.overflow` so you can resynchronise.
- After a `stream.reset` (the harness restarted, or your cursor is older than the buffer) it reconnects from the oldest event the server still holds, so the events since the restart are replayed instead of skipped. If that reconnect is reset again, it continues live from now.
- Heartbeats are hidden. If no bytes arrive for `idleTimeoutMs` (default 45 s) it reconnects.
- Breaking out of the loop or aborting `signal` closes the connection.

### run()

```ts
const r = await c.run('Add a /healthz endpoint', {
  idempotencyKey: 'ci-42',
  onEvent: (e) => { if (e.type === 'message') process.stdout.write(String(e.data.text)); },
});
if (r.task.state !== 'succeeded') throw new Error(r.error ?? r.task.reason ?? 'task did not succeed');
```

`run()` submits the task, follows its events until it is `succeeded`, `failed` or `cancelled`, and returns `result()`. If the idempotency key names a task that is already terminal, it returns that task's result straight away. Aborting `signal` stops following but does not cancel the task; call `cancel()` for that.

---

## 8. CLI subcommands

The `autodev harness` client commands are built on the SDK. Each one finds the harness from `--root <path>` (default: the current directory) and takes `--format text|json` (default `text`).

| Command | Does |
|---|---|
| `submit <text> [--id <id>] [--idempotency-key <k>] [--priority high] [--wait]` | Queue a task. `--wait` follows it to the end and prints the result |
| `get <id>` | Show one task |
| `ls [--state a,b] [--limit n] [--cursor c]` | List this workspace's tasks |
| `ls --all` | List every live harness on this machine, with its loop state and queue depth |
| `cancel <id> [--reason <text>]` | Cancel a task |
| `steer <id> <text> [--mode queue\|interrupt] [--idempotency-key <k>]` | Steer a task |
| `prompts [--state pending\|answered\|expired]` | List prompts |
| `answer <promptId> <text>` or `answer <promptId> --answers a,b` | Answer a prompt |
| `result <id>` | Show a terminal task's result |
| `watch [--task <id>] [--since <cursor>] [--types a,b] [--include thinking,raw] [--follow]` | Stream events. With `--task` it stops when the task is terminal, unless `--follow`. A task that is already terminal still prints its retained events through the terminal `task.state`, then ends (text mode also says it is already terminal). Without `--since`, that replay starts at the beginning of the current epoch, so a task that finished before or while the watch connected is not silent; if the ring no longer holds the transition, it prints what the replay returned (a `stream.reset` reports the gap) and stops once the stream has been quiet for 2 s. With `--since`, it replays from that cursor and, if the terminal transition is not in the replay, stops once the stream has been quiet for 2 s. After a `stream.reset` the task is re-read, so a task that finished across a restart ends it too |
| `agent` | Show the agent snapshot |
| `pause [--reason <text>]` / `resume` | Pause or resume the loop |
| `stop [--cancel] [--reason <text>]` | Stop the harness |

With `--format json`, a command prints one JSON object:

```json
{"schema":"autodev.harness.v1","ok":true,"task":{…}}
{"schema":"autodev.harness.v1","ok":false,"error":{"code":"task_not_found","message":"task x not found"}}
```

`watch --format json` prints one event envelope per line (NDJSON) instead.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | API or usage error |
| 2 | No live harness serves the workspace (`not_running`) |
| 3 | `submit --wait`: the task ended `failed` or `cancelled` |
| 130 | Interrupted with Ctrl-C (`watch`, `submit --wait`) |

The commands never print the token.

```bash
id=$(autodev harness submit "Bump the deps" --format json | jq -r .task.id)
autodev harness watch --task "$id" --types task,message
autodev harness result "$id" --format json | jq -r .final_message
autodev harness ls --all
```

---

## 9. stdio JSON-RPC

```bash
autodev harness stdio [path] -p <provider> [-m <model>] [--no-office]
```

`harness stdio` runs the same loop as `harness serve` and speaks newline-delimited JSON-RPC 2.0 on stdin and stdout instead of HTTP. It is meant for embedding: an IDE or a parent agent spawns the CLI as a child process and talks to it over its pipes. There is no token, because only the parent holds the pipes.

A minimal embedding in Node:

```js
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const agent = spawn('autodev', ['harness', 'stdio', './my-project', '-p', 'claude-cli'],
  { stdio: ['pipe', 'pipe', 'inherit'] });              // stderr = the agent's log
let nextId = 1;
let started = false;
const pending = new Map();
const call = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

readline.createInterface({ input: agent.stdout }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {                            // a response
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) { p?.reject(msg.error); } else { p?.resolve(msg.result); }
  } else if (msg.method === 'ready' && !started) {      // the engine is up
    started = true;                                      // (ready repeats after a loop restart)
    await call('events.subscribe', { types: 'task' });
    const { task } = await call('task.submit', { text: 'Add a /health endpoint' });
    console.log('submitted', task.id);
  } else if (msg.method === 'event') {
    const ev = msg.params.event;
    console.log(ev.type, ev.task_id, ev.data);
  }
});
// agent.stdin.end() stops the agent gracefully.
```

### Framing

- One JSON object per line, in both directions. Lines end with `\n`; a trailing `\r` is ignored, and so are empty lines.
- A request line may be at most **256 KB**. A longer line gets a `-32600` error (`data.code: "payload_too_large"`, `id: null`), the rest of that line is discarded, and the process keeps reading.
- **Batches are not supported.** A JSON array gets one `-32600` error with `id: null`. Send one request per line instead; requests are handled concurrently, so you lose nothing.
- A request without an `id` is a notification: it runs, and nothing is sent back (not even an error).
- `params` must be an object (named parameters) or omitted.
- Requests run concurrently, so responses can arrive out of order. Match them by `id`. A response to `events.subscribe` is always written before that subscription's first `event`.

### Methods

Every method maps one to one onto the HTTP endpoint, and `params` uses the same names as the HTTP body or query.

| Method | Params | Result | HTTP equivalent |
|---|---|---|---|
| `agent.get` | — | `{agent}` | `GET /v1/agent` |
| `agent.pause` | `{reason?}` | `{agent}` | `POST /v1/agent/pause` |
| `agent.resume` | — | `{agent}` | `POST /v1/agent/resume` |
| `agent.stop` | `{cancel?, reason?}` | `{agent}`, then the process exits 0 | `POST /v1/agent/stop` |
| `task.submit` | `{text, id?, idempotency_key?, priority?, metadata?}` | `{task, created}`. `created:false` is an idempotent repeat (HTTP 200 instead of 202) | `POST /v1/tasks` |
| `task.get` | `{id}` | `{task}` | `GET /v1/tasks/:id` |
| `task.list` | `{state?, limit?, cursor?}` | `{tasks, next_cursor}` | `GET /v1/tasks` |
| `task.cancel` | `{id, reason?}` | `{task}` | `POST /v1/tasks/:id/cancel` |
| `task.steer` | `{id, text, mode?, idempotency_key?}` | `{steer}` | `POST /v1/tasks/:id/steer` |
| `task.result` | `{id}` | `{task, final_message, output_file?, usage, …}` | `GET /v1/tasks/:id/result` |
| `prompt.list` | `{state?}` | `{prompts}` | `GET /v1/prompts` |
| `prompt.answer` | `{id, answers? \| text?}` | `{prompt}` | `POST /v1/prompts/:id/answer` |
| `events.subscribe` | `{since?, task_id?, types?, include?}` | `{subscription_id, cursor}` | `GET /v1/events` |
| `events.unsubscribe` | `{subscription_id}` | `{unsubscribed}` (`false` if it was already closed) | closing the SSE stream |

`state`, `types` and `include` take a comma-separated string or an array of strings. `since` takes `"<epoch>:<seq>"` or a seq number, exactly like `since=` on SSE (§4); `task_id` filters to one task (it does not have to exist yet).

### Notifications from the agent

| Method | Params | When |
|---|---|---|
| `event` | `{subscription_id, event}` | Every event of a subscription. `event` is the same envelope as in SSE (§4), including `stream.reset` and `stream.overflow`. |
| `heartbeat` | `{cursor}` | Every 15 s (`AUTODEV_HARNESS_HEARTBEAT_MS` overrides it). `cursor` is `"<epoch>:<seq>"` of the newest event, or `null` while the loop is starting. |
| `ready` | `{epoch, cursor, version}` | Each time the engine starts, including after an in-process loop restart (new epoch). Task and event methods answer `-32603` with `data.not_ready: true` until the first `ready`. |
| `subscription.closed` | `{subscription_id, reason}` | The agent ended a subscription on its own: `overflow` (after a `stream.overflow` event), `bus_closed` (loop restart or shutdown) or `sink_error`. Your own `events.unsubscribe` is not announced. |

Up to 32 subscriptions can be open at once (`-32005 too_many_subscribers` after that). If you stop reading stdout, each subscription pauses, and after 2,000 events or 4 MB of backlog it gets `stream.overflow` and closes. Resubscribe with `since` set to the last `seq` you processed; the event buffer still has the rest. The process itself keeps running. While more than 1 MB of output is waiting to be read, the agent stops reading stdin and skips heartbeats; at most 64 requests run at once.

### Errors

Errors use the standard JSON-RPC codes plus the harness codes. The string code from the HTTP API (§6) is always in `error.data.code`:

```json
{"jsonrpc":"2.0","id":7,"error":{"code":-32001,"message":"no task with id task-x","data":{"code":"task_not_found"}}}
```

| JSON-RPC code | `data.code` | Meaning |
|---|---|---|
| -32700 | `bad_request` | The line is not valid JSON (`id: null`) |
| -32600 | `bad_request` / `payload_too_large` | Not a request object, a batch, a bad `id`, or a line over 256 KB |
| -32601 | `not_found` | Unknown method |
| -32602 | `bad_request` | Invalid params (missing `id`, wrong types, unknown state or event type, …) |
| -32603 | `internal` | Internal error. With `data.not_ready: true`: the loop is starting or restarting, retry after `ready` |
| -32001 | `task_not_found` | No task with that id |
| -32002 | `invalid_state` | Not allowed in the current state, including `task.result` before the task is terminal |
| -32003 | `queue_full` | Too many open tasks |
| -32004 | `stream_reset` | Reserved; resets arrive as `stream.reset` events |
| -32005 | `too_many_subscribers` | More than 32 subscriptions |
| -32006 | `steer_queue_full` | Too many undelivered steers |
| -32007 | `prompt_queue_full` | Too many pending prompts |
| -32008 | `prompt_not_found` | No prompt with that id |

### Stdout is the protocol

In stdio mode, stdout carries JSON-RPC and nothing else; every stdout line is a response or a notification.

- All logging goes to stderr: the banner, the loop log, provider messages.
- `process.stdout.write` is replaced by a diversion to stderr, so a stray `console.log` in any module can never corrupt the stream. Only the transport holds the real writer.
- Shell commands the loop launches for per-turn CLI providers run with stdin ignored, and both their stdout and stderr are piped to the agent's stderr (in `start` and `serve` they still inherit the terminal).

Read stderr, or redirect it to a file, so a chatty provider cannot fill the pipe and block the agent.

### Lifecycle

- **Root lock.** `harness stdio` takes the same root lock (`.autodev/harness.lock`) as `serve` and `start`, so it refuses to run on a workspace another loop or harness owns (exit code 75, nothing written to stdout), and they refuse while it runs. It writes **no** `.autodev/harness.json` and no registry entry, because there is nothing another client could connect to. `harness ls --all` therefore does not list it.
- **Stopping.** Closing stdin (EOF) shuts the agent down gracefully through the same path as Ctrl+C and exits 0. So does `agent.stop` (exit 0) and SIGTERM (exit 143) or SIGINT (exit 130). On the way out the root lock is released, and the agent waits up to 1.5 s for stdout to flush.
- If stdout breaks (the parent died), the agent shuts down the same way.

## 10. Kill switch and limitations

**Kill switch.** Set `AUTODEV_HARNESS_ENGINE=0` (or `false`, `off`, `no`) to run the loop without the harness engine. The loop then behaves as it did before the harness existed: no task registry, no event stream, and no task id write-back to `TODO.md`. A blocked task stays `[~]` instead of moving to `## Failed`. `reauth_required` stays `[~]` even with the engine on: an expired token is not a task failure. A PR-mode prepare that cannot create its branch still moves the task to `## Failed` with reason `pr prepare failed`. `harness serve` still starts, but every task and event endpoint answers 503 because there is no engine to attach to. Use this only to rule the harness out when you debug the loop. It does not turn off the root lock; `AUTODEV_ROOT_LOCK=0` does that for `autodev start` (see §11).

**Limitations.**

- **grok has no usage source.** Tasks run on grok providers have `usage: null`, and no `usage` events are sent.
- **`delivered_at` lags.** A task is `delivered` when the loop confirms its `TODO.md` line survived two checks, which can take up to about 20 s. A task can already be `running` before it is `delivered`.
- **Replay does not survive a restart.** The event buffer is in memory, so after a restart every old cursor gets `stream.reset{epoch_changed}`. Tasks, their states and their results do survive (`.autodev/harness/tasks.json`).
- **Local only.** The server binds loopback or a unix socket. To reach it from elsewhere, put your own authenticated proxy in front of it.
- **One agent per harness.** There is no hub that starts or manages several agents. Run one `harness serve` per workspace and use `ls --all` to find them.
- **`ask_user` without an office** needs the `mcp-operate --harness` producer, which ships in a later phase.
- **Thinking is opt-in** (`include=thinking`), and only providers that report reasoning separately produce it.

## 11. Behaviour changes in 1.6.0

These affect `autodev start` for every user, not only harness users.

**`start` takes a root lock.** Every `autodev start` now claims `<root>/.autodev/harness.lock`, the same lock `harness serve` and `harness stdio` take, so only one CLI loop runs per workspace even without an office. The file holds `{v, pid, pidStart, kind, at}` (mode 0600) and is removed on every normal exit.

**It waits, then refuses with exit code 75.** If another live loop or harness holds the lock, `start` waits up to the shutdown budget plus 1.5 s (`AUTODEV_SHUTDOWN_TIMEOUT_MS`, default 3 s, so 4.5 s by default) for it to go away; an app restart spawns the new loop while the old one is still shutting down. If the holder is still there, `start` prints `… already owns this workspace (.autodev/harness.lock)` and exits **75** (`EX_TEMPFAIL`: "already running, try later"), not 1. `harness serve` and `harness stdio` refuse with 75 too. A supervisor should treat 75 as "already running" and not retry it as a crash. The office duplicate guard (`.autodev/ws-presence.lock`) still exits 0, as before.

**When a lock counts as stale.** The holder touches the lock's mtime every 10 s. A lock is stale, and taken over without `--force`, when:

- its pid is gone, or is a zombie (Linux);
- on Linux, the recorded process start time does not match (a recycled pid);
- it was not refreshed for 30 s where the start time cannot be checked (Windows, macOS). This covers a holder killed with `taskkill` or TerminateProcess, and a pid reused after a reboot;
- on Linux, it was not refreshed for 2 min (a holder in another pid namespace or on another host sharing the folder);
- it is empty or unparsable and older than 2 s.

A lock that exists but cannot be read (permissions) is never removed.

**It fails open.** The lock must never stop a loop from starting because of an unexpected error. On a filesystem without hard links (exFAT/FAT, vboxsf, CIFS/SMB, some FUSE mounts) it falls back to an exclusive create. Any other lock error, or a holder that cannot be identified, only prints a warning, and the loop runs without the lock. `start` refuses only when it has positively identified a live holder.

**Recovering.**

- `autodev start --force` starts anyway, without waiting, even if another loop holds the lock.
- If you are sure no loop is running, delete `.autodev/harness.lock`.
- Kill switch: `AUTODEV_ROOT_LOCK=0` (or `false`, `off`, `no`) makes `start` skip the root lock and the `harness.json` check completely, as before 1.6.0. The office presence guard still applies.

**Limitation.** The VS Code extension's in-process loop does not take the root lock yet, so it can still run beside a CLI loop on the same workspace.

**Harness changes in the same release:** held steers for queued tasks and `steer.delivered{delivery:"dropped"}` (§3, steer); the SDK replays a new epoch's events after `stream.reset`; `watch --task` ends on an already-terminal task; this release declared `engines.node >=18` and `typesVersions` for `autodev-cli/harness`. The current Node requirement is in §7.
