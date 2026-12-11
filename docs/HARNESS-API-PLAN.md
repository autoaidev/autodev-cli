# AutoDev Harness API: plan

Status: approved 2026-12-11 ("make all"). P0 + P1 shipped in CLI 1.5.0. Open questions decided in §10; implementation notes in §11.

**Goal.** Other programs should be able to drive an AutoDev agent and watch it in real time. Driving means submit, cancel, steer and answer. Watching means a typed, resumable event stream.

**Constraint (from the user).** grok-harness was an experiment. From it we take only the *API surface*: the command and endpoint shape, the status model and the watch-stream shape. The engine stays the AutoDev CLI's own: the task loop, providers, persistent sessions, steering, acks and hook events. The harness is a **thin layer over existing seams**. It is not a second runtime.

Paths are relative to `autodev-cli/` unless they are prefixed with `grok-harness/`.

---

## 1. What grok-harness exposes (API surface only)

| Aspect | grok-harness | Borrow? |
|---|---|---|
| Control transport | A loopback HTTP server per run, on `127.0.0.1:0` with a random port. Discovered via `control.json` `{host,port,token,pid}` (`grok-harness/grokh/control.py:30-36,111-118`) | **Yes**: a loopback server plus a discovery file. Fix: the file must be 0600; grok's uses the default umask (`grokh/paths.py:72`) |
| Endpoints | Only `POST /say`, `POST /stop` and `GET /state` (`control.py:76-109`). There is **no submit, list, result or event endpoint** | Borrow the verbs. Add the missing ones |
| Auth | Bearer token compared with `hmac.compare_digest`. The `Host` header must be localhost (anti-DNS-rebinding). Body capped at 256 KB (413). Errors are `{"error":msg}`. Clients cannot spoof `from:"harness"` (`control.py:27,44,51-55,65-74,100-102`) | **Yes, all of it** |
| Status model | `status` plus `phase`. Terminal: `done, blocked, failed, stopped, budget, no-progress, aborted, not-started`. Live: `starting, running, waiting-network`. Initial: `queued`. **Derived** `dead`/`stale` come from the pid and heartbeat (`grokh/runstate.py:30-32,576,932-949`; `supervisor.py:351-361`) | Borrow **state + reason code**, the **derived liveness**, and the `transitions[]` history (capped at 60). Do not copy the 8 terminal states; fold them into 3 terminal states plus a `reason` |
| Status object | A flat run record: `id, status, phase, round, turns, restarts, failures, created/started/updated/finished, reason, transitions[]` (`runstate.py:574-579`) | Borrow the shape (§4.2) |
| Event stream | `events.jsonl` interleaves raw grok ACP lines with `{"type":"harness","event":…,"at","round",…}` lines (`supervisor.py:363-368,857-860`). Harness event types are `transition, prompt, turn_end, message_received, worker_killed, asset_harvested`. `turn_end.outcome` takes a reason enum (`supervisor.py:1062-1131`) | Borrow the `turn.ended{outcome}` and `prompt{kind,msg_id}` ideas |
| Steer | `say` handles normal and urgent messages. Urgent means cancel the turn and then deliver, killing the worker after 30 s. Delivery is write-to-inbox-first (`control.py:6,145-153`; `supervisor.py:1051-1054,1112-1117`) | Borrow `mode: queue \| interrupt`. AutoDev already has durable steers |
| Embedding | `grokh acp`: an ACP JSON-RPC facade on stdio, where `session/list` lists runs and `session/load` replays and then follows a run (`grokh/acpserver.py:196-259`) | Borrow the idea of a stdio JSON-RPC mode. Use AutoDev's own method names, not ACP (§3.1) |
| CLI | Every command has a `--format=json` mode, and errors are `{"schema","ok":false,"error":{code,message}}` (`grokh/jsonout.py:96-112`) | **Yes**, for the `autodev harness …` client subcommands |

**Do not copy, and why:**

1. **No event ids, sequence numbers or timestamps** on worker events (`supervisor.py:859-860`). Resume means "re-read the last 4 MB and substring-filter it" (`acpserver.py:53-88,75-77`). There is also a replay→follow gap that silently drops lines (`acpserver.py:65-85,220-222`). We use monotonic `seq` and Last-Event-ID instead.
2. **Polling everywhere**: 0.2 s, 0.3 s, 0.5 s and 5 s loops (`acpserver.py:110,299-304`; `cli.py:930,1702`). We push from in-process subscribers.
3. **Unbounded growth**: `events.jsonl`, `inbox.jsonl` (re-parsed every loop), the `delivered[]` list, and the in-memory queues (`retain.py:21`; `runstate.py:501-518`; `supervisor.py:189,280`). We cap everything (§6).
4. **Raw provider schema as the public schema.** The ACP facade forwards grok `sessionUpdate`s verbatim and flattens harness events to text (`acpserver.py:135-143`). We normalize every provider into one schema.
5. **`GET /state` serializes a shallow copy while another thread mutates it**, and the ACP waiter maps have no lock (`control.py:80`; `acpserver.py:48-49,235`). We build snapshots on the event-loop thread only.
6. **"Cancel" that does not cancel.** ACP `session/cancel` only stops the client's wait (`acpserver.py:300-302`). Our cancel actually stops the provider turn.
7. **Submit by shelling out to the CLI** inside a global lock with `redirect_stdout` (`acpserver.py:312-336`). We expose submit as a first-class API.
8. Its internals (supervisor, queue daemon, worktrees, audit floors and so on) are out of scope. AutoDev's loop already covers that role.

---

## 2. What AutoDev already has, and the gaps

### 2.1 Usable machinery (the seams)

| Need | Existing machinery | Citation |
|---|---|---|
| Durable task queue | `TODO.md` lines `- [ ] [id] text`, where `[~]` means running and `[x]` means done. Ids look like `task-YYYY-MM-DD-hex6`, or a UUID/16-hex id from a server | `src/todo.ts:6-10,16,56,90-122` |
| Enqueue path | Office WS `user_message` → `todoWriter.appendIfAbsent` → `TodoTaskVerifier.track` → ack, then wake the loop | `src/webSocketPoller.ts:711-791`; `src/taskLoop.ts:3290` (`_wakeIdleSleep`, wired to `setOnTaskAppend` at `:855`) |
| Delivery ack | `task_ack` is sent only after the line is durably in `TODO.md`. Replays are deduped by `seen-deliveries.json` (cap 2000) | `webSocketPoller.ts:59-65,157-208,789,891-902` |
| Task loop | `_setState` → `task_start` → `sendToAi` → `_waitForTaskCompletion`. Loop states are `idle\|running\|stopping\|paused` | `taskLoop.ts:101,2244,2318,2361,2371` |
| Exit classification | `cliExit` returns `done\|deferred\|rate_limit\|remind\|give_up\|hard_fail`. Hard fails back off, retry, then block and send `task_fail` | `src/cliExit.ts:29-35,91-115`; `taskLoop.ts:3741-3826` |
| Lifecycle choke point | `_notifyWebhook` already carries `task_start/progress/checkin/done/fail`, `rate_limit`, `reauth_required` and `agent_*` | `taskLoop.ts:4123` (frames: `src/webhook.ts:75-162`) |
| Steering | `_handleSteer(text, onDelivered, id)`. ACP steers are durable through `.autodev/pending-steers.jsonl` (persisted before the ack, redelivered at turn boundaries). Live injection for claude-tui, copilot-sdk, opencode-sdk and grok-tui. Otherwise a buffer flushed to `TODO.md` | `taskLoop.ts:1335-1471,1511-1588`; `src/pendingSteers.ts:29-104` |
| Commands | `/restart /clear /retry /resume` go through `_handleCommand` | `src/core/commands.ts:10-15`; `taskLoop.ts:1272` |
| Provider abstraction | `IProvider{resolveSession, dispatch, isBusy, close}` over 10 provider ids | `src/providers/base/contract.ts:62-78`; `src/providers.ts:5` |
| Persistent ACP | `AcpSession.runTurn` (with watchdog), `steer/steerTracked`, `cancel()` → `session/cancel`, and `close()` | `src/providers/acp/AcpSession.ts:711,833-910` |
| Normalized events | The `HookEvent` type and `EVENT_TYPE_MAP` (for example `PreToolUse→tool_start`, `StopFailure→stop_failure`). ACP maps text→`Notification`, tool_call→`PreToolUse`/`PostToolUse[Failure]`, and `usage_update`→usage registry | `src/providers/base/ProviderNormalizer.ts:22-34,383-403`; `AcpSession.ts:626-705` |
| Token usage | `UsagePayload{tokens,inputTokens,outputTokens,contextTokens,contextPct}`, stored per root. Sources: ACP, copilot-sdk, opencode-sdk, and the Claude transcript tail. **Grok has none** | `src/providers/base/types.ts:15-21`; `usageRegistry.ts:25-44`; `taskLoop.ts:1760,1805` |
| Secret redaction | `redactDeep` is applied before forwarding | `taskLoop.ts:1689-1786` |
| Transcripts | `sessions --all`, and `session-show <id> --json` returning `{role,text,ts?}` | `src/commands/sessions.ts:10,44`; `types.ts:8-12` |
| Local server precedent | `mcp-operate --http-port`: a loopback Streamable-HTTP MCP server | `src/commands/mcpOperate.ts:1663-1716` |
| ask_user | `create_choice_request` plus a `get_choice_answer` poll. The **office UI is the only answer path** | `mcpOperate.ts:1516-1625` |
| Test double | The `dummy` provider, plus the `HookEventFactory`/`DispatchRequestFactory` test factories | `src/providers/base/factories.ts`; `test/providers.dummy*.ts` |

### 2.2 How an external program drives an agent today

1. **Files.** Run `autodev start <ws> -p <provider>`, append `- [ ] [id] text` to `TODO.md`, poll `TODO.md`, and tail `.autodev/hooks-events.jsonl`. Problems: up to 30 s of wake latency (`src/core/settingsLoader.ts:301`); writes race with the in-process writer (`todoWriteManager.ts:3-12`); and lifecycle events never appear without an office.
2. **Pretend to be pixel-office.** Run a WS server, bind the agent with `connect --url`, push A2A `task` frames, and receive `task_ack`, lifecycle and `hook_event` frames. This is the closest thing to a harness today. It is heavyweight and the protocol is undocumented.
3. **In-process SDK.** Use `autodev-cli/sdk/index` with `LoopCallbacks`. Steer and cancel are private or missing, and importing the package root runs the commander parser (`package.json:10,57-59`).

### 2.3 Gaps the harness must close

| # | Gap | Citation |
|---|---|---|
| G1 | No local control or watch API (only the MCP proxy) | `mcpOperate.ts:1663` |
| G2 | No per-task status object. Blocked and retry state is in-memory maps that `start()` clears | `taskLoop.ts:419-462,633-638` |
| G3 | **Fake "done"**: the `give_up` and attempt-limit paths write `[x]` without sending `task_fail` | `taskLoop.ts:2210-2232,3843-3851` |
| G4 | Events have no `seq`, no `task_id`, no replay and no rotation. There are 7+ independent writers to `hooks-events.jsonl`; Claude and Copilot native hooks write raw payloads with no `event_type` | `hooksManager.ts:88-121`; `liveNarration.ts:69-75`; `ProviderEvents.ts:18-38`; `grok/tui.ts:225-231`; `opencode/acp.ts:117`; `opencode/sdk.ts:342`; `copilot/sdk.ts:357` |
| G5 | Lifecycle events are emitted only when office-bound (`_notifyWebhook` is a no-op without `serverBaseUrl`) | `taskLoop.ts:738-744,4123-4125` |
| G6 | The hook forwarder is a 10 s batched poll, deduped by sha1, office-only, and starts at end-of-file | `taskLoop.ts:1689-1786` |
| G7 | No "cancel current task, keep the loop running". `IProvider` has no `cancel`. `stop()` does not cancel the turn. Per-turn CLI children are untracked. There is no `/cancel` command | `contract.ts:62-78`; `taskLoop.ts:997-1028`; `src/core/adapters.ts:61-68` |
| G8 | `grok-acp` steers are not durable: they ack immediately | `taskLoop.ts:1429-1435,1494-1498` |
| G9 | ask_user has no local or programmatic answer path | `mcpOperate.ts:1516-1625` |
| G10 | `start --todo` is ignored, and `start` has no SIGTERM handler | `src/commands/start.ts:28,103,128-134`; `taskLoop.ts:879` |
| G11 | Unbounded: `hooks-events.jsonl`, `_pendingSteers`, the per-task maps, `AcpSession._narrationBuf`, and the forwarder's whole-chunk reads | `taskLoop.ts:1459,1733`; `AcpSession.ts:251,694-705` (`_narrationBuf`), `:587-597` (stdout line `buf`) |
| G12 | The A2A `task_start` uses a random `taskId`; the real id only travels in `metadata.task.id` | `src/webhook.ts:101` |
| G13 | One-loop-per-root is enforced only when office-bound: `ws-presence.lock` is written by `WebSocketPoller` after the WS connects | `webSocketPoller.ts:144,301`; `start.ts:40-47` |
| G14 | `TodoTaskVerifier` (the durability check behind `task_ack`) is owned by `WebSocketPoller`, so it does not exist without an office | `webSocketPoller.ts:207-208` |
| G15 | `_currentTask` holds the task *text*, not its id. Several payloads (`task_checkin`, retry `task_progress`) carry only text, and tasks without an `[id]` are keyed by text | `taskLoop.ts:2243` |
| G16 | `mcp-operate` (the home of `ask_user`) exits without `--url/--key`, and is attached to providers only through the office-bound managed MCP config | `mcpOperate.ts:173-175`; `configManager.ts:393` |
| G17 | `failed` is not terminal in the engine: blocked tasks stay `[~]`, `autoResetPendingTasks` resets every `[~]` at startup, and a fresh pick clears `_blockedTasks` | `taskLoop.ts:1908-1910,2200` |

---

## 3. Design

### 3.1 Shape and transport

```
autodev harness serve [path] -p <provider> [--port 0] [--socket] [--no-office] [--token-file f]
autodev harness stdio [path] -p <provider>        # JSON-RPC 2.0 over stdin/stdout (embedding)
autodev harness submit|get|ls|cancel|steer|answer|watch [--format=json]   # thin clients (dogfood)
```

`harness serve` runs **the same `TaskLoopRunner`** as `autodev start`, in the same process, with a `HarnessServer` attached. One process is one agent workspace. Today the one-loop-per-root rule is enforced only when office-bound (G13). The harness makes `.autodev/harness.json` (pid + start time) a **root lock**: `start`, `harness serve` and the app spawner all refuse to start when either that file or `ws-presence.lock` names a live process. An office binding, if configured, keeps working alongside the harness.

**Transport: HTTP/1.1 JSON for control, and SSE for watching.** This uses the stdlib `node:http` server and needs no new dependency.

- SSE fits a one-way event stream, and `Last-Event-ID` resume is built into the protocol and into `EventSource`.
- It works through `curl -N`, survives proxies, and is trivial to consume from any language.
- WebSocket would add a server implementation (the CLI has only a raw WS *client*) and buys nothing, because control is request/response anyway.
- A unix socket (`--socket` → `.autodev/harness.sock`, 0600) is offered for local-only use.

**Stdio JSON-RPC** is for embedding (an IDE or a parent agent spawns the CLI as a child). It uses newline-delimited JSON-RPC 2.0. The method names mirror REST, and events arrive as `event` notifications with the identical envelope. Logs go to stderr.

**Why not an ACP facade (grok-harness did one):** ACP models one chat session. The harness models a task queue with status. An ACP facade can be layered later on top of the same core (open question Q5).

### 3.2 Discovery and auth

- On start, the server writes `.autodev/harness.json` with mode **0600**, atomically (tmp → rename):
  `{v:1, pid, pidStart, port|null, socket|null, token, epoch, startedAt, provider, root}`
  It is deleted on clean exit. A stale file is detected by pid plus start time, the same identity check grok uses.
- Auth: `Authorization: Bearer <token>`, compared in constant time. The token is a fresh `randomBytes(32)` base64url on each start unless `--token-file` is given. The server binds `127.0.0.1` only. The `Host` header must be `127.0.0.1`/`localhost`/`[::1]`, otherwise the request gets 403. Requests without an `Origin` header are allowed; a browser `Origin` is rejected unless `--allow-origin` is set.
- Body cap: 256 KB, otherwise 413. Errors use one shape: `{"error":{"code":"task_not_found","message":"…"}}`.
- The `from` field on steers and answers is set by the server (`"harness"`, `"office"` or `"todo"`). A client cannot choose it.
- Multi-agent: each agent runs its own server. Discovery uses `~/.autodev/harness/registry.json`, a capped list of `{root, pid, port, socket}` that is cleaned of dead pids. `autodev harness ls --all` lists the live agents. A hub that *spawns* agents is out of scope for v1 (Q1).

### 3.3 Endpoints (v1)

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/v1/health` | — | `{ok, version, epoch, seq}` (unauthenticated, no details) |
| GET | `/v1/agent` | — | Agent snapshot (§4.3) |
| POST | `/v1/agent/pause` / `/resume` / `/stop` | `{reason?}`; `stop` also takes `{cancel?}` | `{agent}`. `stop` drains the current turn (`stop:{cancel:true}` cancels it) and then exits |
| POST | `/v1/tasks` | `{text, id?, idempotency_key?, priority?: "normal"\|"high", metadata?}` | **202** `{task}` (state `queued`, `delivered_at:null`) once the line is appended. `task.delivered` follows when `TodoTaskVerifier` confirms the line survived (2 ticks, the same rule as today's `task_ack`). 200 with the existing task if the idempotency key repeats |
| GET | `/v1/tasks` | `?state=queued,running&limit=50&cursor=` | `{tasks:[…], next_cursor}` |
| GET | `/v1/tasks/:id` | — | `{task}` (§4.2) |
| POST | `/v1/tasks/:id/cancel` | `{reason?}` | **202** `{task}`. The terminal `task.state→cancelled` event follows |
| POST | `/v1/tasks/:id/steer` | `{text, mode?: "queue"\|"interrupt", idempotency_key?}` | **202** `{steer:{id, delivery:"durable"\|"live"\|"buffered"}}`, then `steer.delivered` |
| GET | `/v1/tasks/:id/result` | — | `{task, final_message, output_file?, usage, files_changed?}` (409 if not terminal) |
| GET | `/v1/prompts` | `?state=pending` | `{prompts:[…]}` (ask_user requests) |
| POST | `/v1/prompts/:id/answer` | `{answers:[…] \| text}` | `{prompt}` |
| GET | `/v1/events` | `?since=<epoch:seq>&task=<id>&types=tool,message&include=thinking` + `Last-Event-ID` | `text/event-stream` |
| GET | `/v1/events.ndjson` | same + `&wait=25` | Long-poll batch `{events:[…], next}`, for clients that cannot use SSE |
| GET | `/v1/tasks/:id/events` | same | SSE filtered to one task |

`priority:"high"` uses a new `insertTaskAtHead` that inserts before the **first `[ ]` line in the file**, because `parseTodo` and `pickNextTask` ignore sections (`todo.ts:122`) and `appendTask` adds at the bottom of `## Todo` (`todo.ts:246`). The verifier re-inserts a clobbered high-priority line at the head too. Submit calls `_wakeIdleSleep()`, so pickup is immediate and does not wait for the 30 s interval.

Internal endpoints (same token, not part of the public SDK): `POST /v1/internal/prompts` and `GET /v1/internal/prompts/:id/answer?wait=50`, used by `mcp-operate --harness` (§3.4).

### 3.4 How each operation maps onto the engine (no parallel system)

| Operation | Engine path |
|---|---|
| submit | The **same function the office WS path uses**, extracted as `LoopControl.enqueue(text, id)`: `todoWriter.appendIfAbsent` → `TodoTaskVerifier.track` → `_wakeIdleSleep()` (`webSocketPoller.ts:782-790`). The verifier moves from `WebSocketPoller` into `LoopControl` so it runs with or without an office (G14). Every task gets an id: tasks adopted from `TODO.md` without `[id]` get a stable hash id written back to the line (G15) |
| steer | `LoopControl.steer()` → `_handleSteer(text, onDelivered, id)` (`taskLoop.ts:1335`). `mode:"interrupt"` uses the cancel invariant (§3.5) with `resume:true`: it runs `provider.cancel()` and re-dispatches the task with the steer prepended. The interrupted turn does **not** count as an attempt and does not produce a `remind`, so it can never escalate to `give_up` |
| cancel (queued) | The registry records a **tombstone** for the id. `todoWriter` rewrites the line to `- [x] <date> [id] text (cancelled)` (Q2). `pickNextTask` skips tombstoned ids and re-applies the `[x]` if a provider (for example grok rewriting `TODO.md`) restores the `[ ]` line |
| cancel (running) | `provider.cancel()` plus the **cancel invariant** in §3.5. This does **not** stop the loop |
| pause / resume / stop | The existing loop states `paused`/`stopping` (`taskLoop.ts:101,997`) |
| answer | `mcp-operate` gets a **local mode**, `--harness <root>`, that runs without `--url/--key` (G16). In harness-only mode it serves `ask_user` only: no office proxy and no presence socket. Registration happens in `syncProjectMcpServers` itself, which today adds the `pixel-office` entry only when `origin && key` (`configManager.ts:368`), and `replaceProjectBuiltinMcp` overwrites built-in entries on every sync. So the sync adds an `mcp-operate . --harness` entry whenever a live `harness.json` exists, and appends `--harness` to `opArgs` when an office is also bound. The loop's startup sync currently runs only when office-bound (`taskLoop.ts:728`), so harness mode also runs it after `harness.json` is written and before the provider starts. A `harness.json` whose pid is dead is ignored. `ask_user` then posts to `POST /v1/internal/prompts`. When an office is *also* bound, the prompt goes to **both** the office (`create_choice_request`) and the harness, and the first answer wins. The other side gets `prompt.answered{by}`, and the office request is closed. The existing 50 s per-call cap and the `request_id` re-call contract (`mcpOperate.ts:1516-1625`) stay unchanged. This closes G9 |
| events | §4.4 |
| result | The registry record, including `final_message` (the last assistant message, capped at 32 KB and stored in the registry so ring eviction cannot lose it), plus the existing `.autodev/output/<provider>/<id>.txt` (`tailOutput.ts:20-50`), plus `session-show --json` |

### 3.5 Cancel invariant (running task)

Cancellation is hard to get right in the current loop, because many code paths can act on a task after its turn ends. The review found these:

- The completion abort *resolves* the wait into the success path.
- `onCliExit` (`taskLoop.ts:3674-3890`) can `remind`, `give_up`→`markDone`, or `hard_fail`→`_backoffSleep` (up to 120 s, `:3784`). After that sleep it re-marks `[~]`, adds the task to `_blockedTasks`, and emits `task_fail`.
- Provider busy-loops run *after* the wait (`:2400-2542`, up to 10-30 min) with no abort hook, then fall into the verify gate (~`:2652`) and `task_done` (~`:2778`).
- The retry hook re-dispatches `[~]` lines (`:2051-2057`).
- `cleanup()` always nulls `_taskCompletionAbort`, even when the hook now belongs to the next task.

Patching each site separately would miss some, so the design is **one invariant, enforced by one helper**:

1. `LoopControl.cancel(taskId)` creates `this._cancel = {taskId, done: Promise}` and records the tombstone. Then it aborts `_taskCompletionAbort` and starts `provider.cancel()`. `done` resolves when the provider reports the turn ended, or after the 30 s SIGKILL-and-restart fallback.
2. `isCancelled(taskId)` is checked **after every `await` and before every side effect** on the task in the post-dispatch path:
   - `onCliExit`, right after its existing `if (cancelled)` and after each await inside it;
   - the first post-wait guard, ahead of the hard-fail and `_pendingRetry` guards;
   - after the provider busy-loops;
   - before the verify gate, the no-progress check, `markInProgress`, `markDone` and `task_done`;
   - in the retry re-dispatch hook.
   `_backoffSleep` also wakes on cancel. A lint-style unit test lists these sites, so a new await without the check fails review.
3. One finalizer, `_finalizeCancelled(taskId)`. It awaits `_cancel.done` **before** the loop may pick the next task, so the next task never lands on a still-busy session and the old turn's exit file and hook lines are not attributed to it. It also clears `_pendingRetry`, `_hardFailAttempts` and `_blockedTasks` for the id, rewrites the line `[x] … (cancelled)`, emits `task.state→cancelled`, and sends `task_fail{reason:cancelled}` (or a new `task_cancelled` frame) to the office.
4. `cleanup()` clears `_taskCompletionAbort` only if it still owns the hook (it compares the token).

An `interrupt` steer uses the same machinery with `{resume:true}`. The finalizer then re-dispatches the same task with the steer prepended instead of tombstoning it, and the attempt counter is not incremented.

---

## 4. Schemas

### 4.1 Task state machine (provider-independent)

```
            submit (durable in TODO.md)
                  │
               queued ──────────── cancel ─────────────┐
                  │ loop picks ([~], task_start)        │
                  ▼                                     ▼
   ┌──────────► running ◄──── answer ──── waiting_input   cancelled (terminal)
   │              │  └──── ask_user ─────────►│         ▲
   │   backoff    │                           └─cancel──┤
   └── retrying ◄─┤ hard_fail / rate_limit / reauth      │
                  │                                      │
                  ├── [x] by agent ──────► succeeded (terminal)
                  ├── forced [x] (give_up/attempt cap) ► succeeded{verified:false}
                  ├── retries exhausted / blocked ─────► failed (terminal)
                  └── cancel ────────────────────────────┘
   harness/loop restart with a [~] task: running → interrupted → queued (the loop's stranded reconcile)
   failed → queued (reason: requeued) when the engine re-claims a blocked [~] task (G17)
   reauth_required: running → queued (the engine resets the line to [ ]; taskLoop.ts:2964), agent loop_state → paused
```

- **States:** `queued | running | waiting_input | retrying | succeeded | failed | cancelled`, plus the transient `interrupted`. Seven stored states plus one transient state.
- **Terminal states:** `succeeded | cancelled` are final. `failed` is terminal for a client (the task outcome is reported), but it can be followed by `failed → queued{reason:requeued}`, because the engine re-claims blocked `[~]` tasks at startup (G17). A P0 option instead moves failed lines to a `## Failed` section; see Q2. The detail goes in `reason` (borrowed from grok-harness), not in more states:
  - `reason ∈ {agent_done, forced_done, retries_exhausted, stranded, no_progress, provider_error, reauth_required, rate_limited, cancelled_by_client, cancelled_by_office, loop_stopped, requeued}`.
- `succeeded.verified=false` makes **G3 visible** instead of hiding it. The forced-done paths stay, but they are labeled.
- Sources:
  - `retrying` comes from the `hard_fail` backoff branch (`taskLoop.ts:3741-3787`).
  - `failed` comes from the `task_fail` sites (`:3789-3826`, `:2104-2168`).
  - `waiting_input` comes from an ask_user prompt bound to the current task.
- The **agent liveness** is derived, as in grok-harness (`runstate.py:932-949`): `GET /v1/agent` reports `liveness: ok|stale|dead`, from the heartbeat age and the provider pid.

### 4.2 Task object

```jsonc
{
  "id": "task-2026-12-10-a1b2c3",
  "text": "Fix the flaky login test",
  "state": "running",
  "reason": null,
  "verified": null,                 // succeeded only: false when forced
  "source": "harness",              // harness | office | todo | discord | email
  "priority": "normal",
  "attempt": 1, "max_attempts": 3,
  "provider": "grok-acp", "model": "grok-4", "session_id": "…",
  "usage": { "input_tokens": 0, "output_tokens": 0, "tokens": 0, "context_pct": 41 },  // null for grok (no source)
  "pending_prompt_id": null,
  "delivered_at": "…",            // set when TodoTaskVerifier confirms the line (§3.3)
  "final_message": null,           // terminal only, ≤ 32 KB
  "created_at": "…", "started_at": "…", "updated_at": "…", "finished_at": null,
  "first_seq": 1042, "last_seq": 1311,   // event range, for fast per-task replay
  "transitions": [ { "to": "running", "at": "…", "cause": "picked", "seq": 1043 } ]  // capped at 32; cause ∈ submitted|delivered|picked|retry|prompt|answered|interrupted|requeued|outcome
}
```

Persistence: `.autodev/harness/tasks.json`, written atomically and debounced to 500 ms. It keeps every non-terminal task plus the **last 500 terminal tasks**. This also replaces the in-memory per-task maps (`_blockedTasks`, `_taskAttempts`, `_hardFailAttempts`, `_strandCount`, `_noProgressCount`, `_pendingRetry`; `taskLoop.ts:425-462`), so the state survives a restart (G2). `_preTaskCommit` stays in memory, because it is only meaningful within one process. Tasks that already sit in `TODO.md` when the harness starts are adopted with `source:"todo"`.

### 4.3 Agent snapshot

`{root, provider, model, loop_state: idle|running|paused|stopping, liveness, current_task_id, queue_depth, usage, office_bound, epoch, seq, started_at, version}`

### 4.4 Event envelope

Every event has the same envelope:

```jsonc
{
  "v": 1,
  "epoch": "k3f9",                  // changes on every harness start
  "seq": 1311,                      // monotonic within the epoch, assigned at ONE point
  "ts": "2026-12-10T10:00:00.123Z",
  "type": "tool.started",
  "task_id": "task-2026-12-10-a1b2c3",   // null outside a task
  "turn_id": "t-7",                 // provider turn within the task
  "provider": "grok-acp",
  "data": { … }
}
```

The SSE framing is `id: <epoch>:<seq>`, `event: <type>` and `data: <envelope json>`.

| type | data | Source (existing) |
|---|---|---|
| `agent.state` | `{loop_state, liveness, model}` | `_setState` / `onStatusChange` (`taskLoop.ts:4118`) |
| `task.state` | `{from, to, reason, attempt, verified?}` | Lifecycle listener at `_notifyWebhook` (`:4123`) plus registry transitions |
| `turn.started` / `turn.ended` | `{outcome: end_turn\|cancelled\|watchdog\|crash\|rate_limit\|reauth\|error, duration_ms}` | `sendToAi` (`:2361`), `cliExit` classification, ACP `Stop`/`StopFailure`/`SessionEnd` (`AcpSession.ts:816-822`) |
| `message` | `{role:"assistant", text, final}` (coalesced, see §6) | `Notification`, i.e. assistant text (`AcpSession.ts:694-705`, `liveNarration`) |
| `thinking` | `{text}`, opt-in via `include=thinking` | ACP reasoning (`AcpSession.ts:637-638`). Today reasoning and assistant text share `_narrationBuf` and both come out as `Notification`. P1 gives reasoning its own hook kind, `AgentThought`, so the two can be told apart |
| `tool.started` | `{call_id, name, input}` (truncated) | `PreToolUse` → `tool_start` |
| `tool.ended` | `{call_id, name, ok, output, duration_ms}` | `PostToolUse` / `PostToolUseFailure` |
| `todo.updated` | `{items:[{id,text,state}]}` (diff) | `TODO.md` watcher, plus the agent's TodoWrite tool calls |
| `usage` | `{input_tokens, output_tokens, tokens, context_tokens, context_pct, model}` | `usageRegistry` / Claude transcript tail (`types.ts:15-21`) |
| `prompt.requested` / `prompt.answered` | `{prompt_id, question, options[], allow_other, multi_select, steps?}` / `{prompt_id, answers, by}` | ask_user (§3.4) |
| `task.delivered` | `{delivered_at}` | `TodoTaskVerifier` confirmation (the same moment as today's `task_ack`) |
| `steer.accepted` / `steer.delivered` | `{steer_id, mode, delivery}` | `_handleSteer` + `onDelivered`, plus `pending-steers.jsonl` |
| `error` | `{code: reauth_required\|rate_limit\|provider_crash\|stop_failure\|internal, message, retryable, retry_at?}` | `StopFailure`, `reauth_required`, `rate_limit` |
| `artifact` | `{path, kind}` | `task_output`/`claude_output` artifact frames (`webhook.ts`), and the output file |
| `stream.reset` | `{reason: epoch_changed\|cursor_expired, oldest_seq}` | The harness itself: the client must re-fetch snapshots |
| `stream.overflow` | `{dropped_from_seq}`, the final event before the server closes a slow client | The harness itself |

Unknown provider events pass through as `provider.raw` **only** with `include=raw`. They are redacted and size-capped. This keeps the public schema closed while keeping a debug escape hatch.

**Heartbeats.** The SSE comment `: hb <epoch>:<seq>` is sent every 15 s and does not consume a seq. The stdio transport sends a `heartbeat` notification. `agent.state` is re-emitted every 60 s while idle, so a client can tell a quiet agent from a dead one.

**Replay.**

- `since` or `Last-Event-ID` with the same epoch and `seq ≥ oldest retained` replays from the ring buffer, then switches to live with no gap. The subscriber is registered *before* the replay snapshot is taken, and duplicates are filtered by seq. This fixes grok's replay→follow gap.
- An older cursor or a different epoch gets `stream.reset`. The client then calls `GET /v1/agent` and `GET /v1/tasks` and continues from the current seq.
- With `--journal`, the ring is backed by `.autodev/harness/events.jsonl`, so replay survives a restart within the retention window (the epoch is kept and seq continues from the journal tail).

### 4.5 One ingest point (fixes G4/G5/G6 without a second event system)

```
 in-process writers ─┐                                        ┌─► hooks-events.jsonl (unchanged format, +seq,+task_id fields)
 (ACP emitHook,       ├─► HookBus.record(ev) ─► normalize ─► seq ├─► office WS forwarder (replaces the 10s poll)
  ProviderEvents,     │      (redactDeep,       (ProviderNormalizer ├─► harness ring buffer ─► SSE/stdio subscribers
  liveNarration,      │       task_id stamp)     + EVENT_TYPE_MAP)  └─► registry (task.state / usage)
  grok _emitGrokHook) │
 out-of-process ──────┘  (Claude/Copilot native hook scripts, opencode plugin:
 writers                  HookBus tails hooks-events.jsonl by byte offset with fs.watch
                          plus a 1s fallback; lines carrying this process's own _hb marker are skipped)
 lifecycle: _notifyWebhook ──► HookBus.lifecycle(...)  (fires locally even with no office: G5)
```

- **`HookBus`** (new, `src/core/hookBus.ts`) becomes the single in-process sink. The existing writers (`appendHookEventLine`, `ProviderEvents.append`, `_emitGrokHook`, the opencode ACP/SDK writers, `copilot/sdk.ts`) are changed to call `HookBus.record()`. The file format is unchanged except for the additive `seq` and `task_id` fields, so the desktop app's tailer (`autodev-app/src/main/agentManager.ts:1217-1270`) keeps working.
- Out-of-process writers cannot be changed to call a function, so the bus tails the file. That is the same file, read in a better way.
- **Self-dedupe marker.** Every line HookBus writes carries `_hb:{nonce}`, a random per-process value. It is not the epoch, because `--journal` keeps the epoch across restarts. On tail, the bus skips only lines with **its own** nonce. Lines written by another process's HookBus (an app or extension loop, a second CLI) are ingested and get a local seq. A bare `seq` field is not used as the marker, because it would drop other processes' lines.
- **Task correlation.** A new `_currentTaskId` and `turn_id` (`_currentTask` is the task text; G15) are written at dispatch to `.autodev/current-turn.json`. The out-of-process writers (`hook-append.js` from `hooksManager.ts:103-121`, the opencode plugin template) read that file and stamp `task_id`/`turn_id` **when they write the line**. `current-turn.json` is cleared at turn end. The updated writers **always** write the `task_id` key: `null` between turns, never inferred later. Only a line with no `task_id` key at all (an old or un-updated writer) falls back to bus-time stamping, and it carries `task_id_inferred:true`. Stamping at write time means *tailing* lag no longer misattributes lines. A hook script that itself runs after the next turn starts can still be misattributed. That window is the hook-script spawn latency, typically well under 1 s, and only Claude/Copilot native hooks have it.
- **Office forwarder as a bus subscriber.** This removes the 10 s poll and the sha1 dedupe, a **side benefit for pixel-office latency**, gated behind a flag in P1. The subscriber must keep the two jobs the 10 s tick does today:
  - heartbeating `hook-forwarder.lock` (`taskLoop.ts:1700-1715`), so the `mcp-operate` bridge tailer (`mcpOperate.ts:909`) does not forward too;
  - the Claude transcript usage tail (`_tailClaudeUsageFromTranscript`).
  Lifecycle events stay on the A2A frames and are not duplicated as `hook_event`.
- The opencode plugin also writes to the global sink `~/.autodev/hooks-events.jsonl` (`openCodeHooksManager.ts:46`). HookBus tails the per-root file only. The plugin is changed to write per-root when `AUTODEV_ROOT` is set.

---

## 5. Engine prerequisites (P0)

These are small fixes in the existing engine that the API needs, and that are worth doing anyway.

1. **`IProvider.cancel?(root, log): Promise<boolean>`** (`contract.ts:62-78`). Closes G7.
   - ACP providers call `AcpSession.cancel()` (`AcpSession.ts:885`), with a SIGKILL plus session restart after 30 s if the turn does not end (grok's urgent pattern).
   - claude-tui and grok-tui send an interrupt through tmux.
   - copilot-sdk and opencode-sdk use their SDK abort.
   - Per-turn CLI providers: `NodeProcessLauncher` keeps the child handle and kills the process tree (`adapters.ts:61-68`).
2. **Cancel semantics in the loop:** the cancel invariant (§3.5), so a cancelled or interrupted turn never reaches the verify gate, `remind`, `give_up` or `task_done`. Add a **`/cancel` command** to `KNOWN_SLASH_COMMANDS` (`core/commands.ts:10-15`), so the office gets it too.
3. **`LoopControl` facade** on `TaskLoopRunner`: public `enqueue`, `steer`, `cancelCurrent`, `command` and `snapshot`. These wrap the private `_handleSteer`, `_handleCommand` and `_wakeIdleSleep` (`taskLoop.ts:3290`), plus the extracted WS enqueue body. `TodoTaskVerifier` moves from `WebSocketPoller` into `LoopControl`, and `insertTaskAtHead` is added to `todo.ts`.
4. Makes G3 visible. **Label forced done:** the `give_up` and attempt-limit paths (`taskLoop.ts:2210-2232,3843-3851`) emit `task.state{to:succeeded, verified:false, reason:forced_done}`.
5. **`grok-acp` on the durable steer path** (`_acpSteerKind`, `taskLoop.ts:1494-1498`). Closes G8.
6. Closes G10. **`start --todo` honored** (`start.ts:28` → `LoopStartOptions`), and **SIGTERM** handled like SIGINT (`start.ts:128-134`).
7. **Fix the package entry:** add an explicit `exports["./harness"]: "./out/harness/client.js"`. The existing `./*` pattern would resolve it to `out/harness.js`. Also stop `main` from running the CLI parser on import (`package.json:10,57-59`).
8. **Root lock without an office:** `harness.json` and `ws-presence.lock` are checked by `start`, `harness serve` and the app spawner (G13).
9. **G12:** `task_start` reuses the real task id as the A2A `taskId` instead of minting a random one (`webhook.ts:101`). The harness itself always uses the real id, so this is a small office-side consistency fix.

---

## 6. Backpressure and caps (everything bounded)

| Thing | Cap | On overflow |
|---|---|---|
| Event ring buffer | 10,000 events **and** 16 MB | Evict oldest. Cursors older than that get `stream.reset` |
| Per-subscriber send queue | 2,000 events or 4 MB | Send `stream.overflow`, close. The client resumes from its last id (the ring has it) |
| SSE / stdio subscribers | 32 | 503 `too_many_subscribers` |
| `tool.*` input/output | 16 KB each: head 8 KB + tail 8 KB, `truncated:true` | — |
| `message` text | Coalesced per 250 ms or 4 KB. Single event ≤ 32 KB | Split into several events |
| `thinking` | Off by default. Same caps as `message` | — |
| `AcpSession._narrationBuf` (`:251`) / stdout line `buf` (`:587-597`) | Force-flush narration at 4 KB. Cap a single ACP stdout line at 8 MB, then drop it with an `error{internal}` event (G11) | — |
| Task registry | Up to 1,000 non-terminal tasks (submit then returns 429 `queue_full`). 500 terminal kept | Evict oldest terminal |
| `transitions[]` per task | 32 | Drop oldest |
| Pending steers | 100 total. `_pendingSteers` is one global list (`taskLoop.ts:1459`), so the cap is global | 429 `steer_queue_full` |
| Pending prompts | 50 | 429 `prompt_queue_full` |
| Request body | 256 KB | 413 |
| Idempotency keys (tasks and steers) | 2,000 each, LRU, 24 h TTL | Evict oldest |
| `events.ndjson` long-polls | Count toward the 32-subscriber cap. `wait` ≤ 30 s | 503 |
| HTTP timeouts (non-SSE routes) | `headersTimeout` 10 s, `requestTimeout` 30 s, keep-alive 5 s | Socket closed |
| Tombstones | 2,000, kept while the line is still in `TODO.md` | Evict oldest |
| `--journal` file | 2 segments × 32 MB | Rotate, drop the oldest segment |
| `hooks-events.jsonl` | Rotate at 64 MB, keep 1 (`.1`) | The app tailer and `cliExit.scanHooksForFailure` (which reads the last 64 KB) must handle a rotated file (Q8) |
| `todo.updated` | Debounced to 500 ms. Diff only | — |

---

## 7. Client SDK and examples

### 7.1 curl

```bash
H=$(cat .autodev/harness.json); P=$(jq -r .port <<<"$H"); T=$(jq -r .token <<<"$H")
A=(-H "Authorization: Bearer $T" -H 'content-type: application/json')

curl -s "${A[@]}" -d '{"text":"Add a /healthz endpoint","idempotency_key":"ci-42"}' localhost:$P/v1/tasks
# → {"task":{"id":"task-2026-12-10-9f2c1a","state":"queued",...}}

curl -N "${A[@]}" "localhost:$P/v1/tasks/task-2026-12-10-9f2c1a/events?since=0"
# id: k3f9:1043
# event: task.state
# data: {"v":1,"epoch":"k3f9","seq":1043,"type":"task.state","data":{"from":"queued","to":"running",...}}

curl -s "${A[@]}" -d '{"text":"Use port 8081","mode":"interrupt"}' localhost:$P/v1/tasks/task-2026-12-10-9f2c1a/steer
curl -s "${A[@]}" -X POST localhost:$P/v1/tasks/task-2026-12-10-9f2c1a/cancel
```

### 7.2 TypeScript SDK (`autodev-cli/harness`, about 250 LOC, no dependencies, Node ≥ 18 fetch)

```ts
export class HarnessClient {
  static fromWorkspace(root: string): Promise<HarnessClient>;          // reads .autodev/harness.json
  constructor(opts: { baseUrl: string; token: string });
  agent(): Promise<AgentSnapshot>;
  submit(text: string, o?: { id?: string; idempotencyKey?: string; priority?: 'normal'|'high'; metadata?: Record<string, unknown> }): Promise<Task>;
  get(id: string): Promise<Task>;
  list(q?: { state?: TaskState[]; limit?: number; cursor?: string }): Promise<Page<Task>>;
  cancel(id: string, reason?: string): Promise<Task>;
  steer(id: string, text: string, o?: { mode?: 'queue'|'interrupt'; idempotencyKey?: string }): Promise<SteerReceipt>;
  answer(promptId: string, answers: string[] | string): Promise<Prompt>;
  result(id: string): Promise<TaskResult>;
  prompts(q?: { state?: 'pending' | 'answered' }): Promise<Prompt[]>;
  pause(reason?: string): Promise<AgentSnapshot>;
  resume(): Promise<AgentSnapshot>;
  stop(o?: { cancel?: boolean; reason?: string }): Promise<AgentSnapshot>;
  /** Auto-reconnects with Last-Event-ID; surfaces stream.reset; AbortSignal to stop. */
  watch(q?: { since?: string; taskId?: string; types?: EventType[]; signal?: AbortSignal }): AsyncIterable<HarnessEvent>;
  /** submit + watch until terminal; returns the result. */
  run(text: string, o?: { onEvent?: (e: HarnessEvent) => void; signal?: AbortSignal }): Promise<TaskResult>;
}
export type HarnessEvent = { v: 1; epoch: string; seq: number; ts: string; type: EventType;
  task_id: string | null; turn_id?: string; provider: string; data: unknown };   // discriminated union per §4.4
```

The `autodev harness submit|watch|…` subcommands are built on this client, with `--format=json` (borrowed from grok-harness). That way the CLI dogfoods its own API.

### 7.3 stdio JSON-RPC

Methods: `agent.get, agent.pause, agent.resume, agent.stop, task.submit, task.get, task.list, task.cancel, task.steer, task.result, prompt.list, prompt.answer, events.subscribe{since,task_id,types}, events.unsubscribe`.

Notifications: `event` (the envelope) and `heartbeat`.

Error codes are the JSON-RPC standard ones plus `-32001 task_not_found`, `-32002 invalid_state` (also "result not terminal"), `-32003 queue_full`, `-32004 stream_reset`, `-32005 too_many_subscribers`, `-32006 steer_queue_full`, `-32007 prompt_queue_full`, `-32008 prompt_not_found`. HTTP uses the same string codes in `{"error":{"code"}}`.

**Stdout hygiene.** In stdio mode, stdout belongs to JSON-RPC. The logger's `console.log` is redirected to stderr, and `NodeProcessLauncher` spawns children with `['ignore','pipe','pipe']` piped to stderr instead of `stdio:'inherit'`. A test asserts that every stdout line parses as JSON-RPC.

---

## 8. Phased plan

| Phase | Scope | Main touch points | Estimate |
|---|---|---|---|
| **P0: Engine prerequisites** | §5 items 1-9 | `src/providers/base/contract.ts`; each provider's `cancel` (`acp/AcpSession.ts`, `grok/tui.ts`, `claude/*`, `copilot/sdk.ts`, `opencode/sdk.ts`); `core/adapters.ts`; `core/commands.ts`; `taskLoop.ts` (LoopControl, cancel invariant §3.5, forced-done label, `_acpSteerKind`, tombstones); `todo.ts` (`insertTaskAtHead`); `webSocketPoller.ts` (verifier moves out); `webhook.ts` (G12); `commands/start.ts`; `sdk/index.ts`; `package.json` | 3-4 d |
| **P1: HookBus, registry, state machine** | Single ingest with seq/task_id, normalizer to envelope, ring buffer, `_notifyWebhook` local listener, `TaskRegistry` persisted, TODO watcher → `todo.updated`, office forwarder as a subscriber (flagged) | new `src/core/hookBus.ts`, `src/harness/registry.ts`, `src/harness/normalize.ts`, `src/harness/ring.ts`; edit `liveNarration.ts`, `ProviderEvents.ts`, `grok/tui.ts`, `opencode/{acp,sdk}.ts`, `copilot/sdk.ts`, `hooksManager.ts` (hook script stamps from `current-turn.json`), `openCodeHooksManager.ts`, `AcpSession.ts` (`AgentThought`), `taskLoop.ts:1689-1786,4123` | 4-5 d |
| **P2: HTTP + SSE server** | `harness serve`, discovery file, auth, all §3.3 endpoints, caps, ndjson long-poll | new `src/harness/server.ts`, `src/harness/auth.ts`, `src/commands/harness.ts`; register in `src/cli.ts:95-115` | 2-3 d |
| **P3: Clients** | TS SDK, `harness submit/watch/...` subcommands, `harness stdio`, `harness ls --all` registry, docs | new `src/harness/client.ts`, `src/harness/stdio.ts`; `docs/HARNESS-API.md` (the user-facing reference) | 2 d |
| **P4: ask_user local path, rotation, polish** | `mcp-operate --harness` local mode, dual post with first answer winning, registration in the provider MCP config; `hooks-events.jsonl` rotation and an app tailer fix; `--journal`; optional ACP facade | `commands/mcpOperate.ts:173-175,1516-1625`; `configManager.ts:368-393` (`syncProjectMcpServers`); `hooksManager.ts`; `cliExit.ts`; `autodev-app/src/main/agentManager.ts` (tailer) | 2-3 d |

The total is about 13-17 dev-days. P0 and P1 are useful on their own: they give the office real cancel, labeled forced-done, durable grok-acp steers and lower event latency. Ship them first.

Per the release rules, ship as a CLI minor (for example 1.5.0). Then bump the app's `bundle:cli` devDep pin, and republish the extension if the shared core changes.

---

## 9. Test plan

**Unit** (vitest, under `test/`):

- `harnessStateMachine.test.ts`: table-driven. Every allowed transition, every rejected transition (409 `invalid_state`), that `succeeded` and `cancelled` are final, and that `failed` can move only to `queued{requeued}`. Forced-done gives `verified:false`.
- `harnessNormalize.parity.test.ts`: for each provider (fixtures from `HookEventFactory`, plus captured Claude/Copilot raw hook payloads), check that the output maps to the right envelope type. Extends `normalizer.parity`.
- `hookBus.test.ts`: seq is strictly monotonic across concurrent in-process and tailed writers; tailed lines are not double-counted; redaction is applied; `task_id` is stamped only inside a turn.
- `harnessRing.test.ts`: eviction by count and by bytes; `stream.reset` for an old cursor or a changed epoch; a slow subscriber gets `stream.overflow` and the others are unaffected.
- `harnessAuth.test.ts`: a missing or wrong token gives 401; a bad Host gives 403; a browser Origin gives 403; a body over 256 KB gives 413; `harness.json` has mode 0600; a client cannot spoof `from`.

**Integration** (the `dummy` provider, a real server on port 0, using the TS client):

1. Happy path: submit → `queued` → `running` → `tool.*`/`message`/`usage` → `succeeded`, then check `result()`.
2. Idempotent submit returns the same task.
3. Cancel a queued task, and cancel a running task, each at four points: during the wait, during the post-wait busy-loop, during `hard_fail` backoff, and right after `[x]` appears. Check that the turn really stops (dummy observes the abort), that the loop keeps going and picks the next task, and that the TODO line is rewritten. Check that no `task_done`, `remind`, verify-gate run or `git reset` happens. Check that a tombstoned line restored by the provider is re-cancelled.
4. Steer in `queue` and `interrupt` modes. Durable steer across `kill -9` and restart (extends `durableSteer.test.ts`).
5. A hook line **written** during task A but **tailed** after task B started keeps task A's `task_id` (it was stamped from `current-turn.json` at write time). A line written between turns gets `task_id:null`. The test lines are written from a child process with no `_hb` marker, so the tail path is exercised.
6. Watch with disconnect and reconnect using Last-Event-ID: no gaps and no duplicates. Restart without a journal gives `stream.reset`; with `--journal` the stream continues.
7. ask_user from `mcp-operate --harness` → `prompt.requested` → `POST answer` → the tool returns the answer. With an office mock also bound, the first answer wins and the other side sees `prompt.answered`.
8. Hard fail → `retrying` → `failed{retries_exhausted}` (extends `taskFailStatusTruth`, `cliExitHardFail`).
9. A stranded `[~]` task at startup → `interrupted` → `queued` → `running` (extends `strandedReconcile`).
10. Stdio JSON-RPC conformance: the same scenarios through `harness stdio`, and every stdout line parses as JSON-RPC.
11. Coexistence: a harness plus a mocked office WS, both receive lifecycle events, with a single forwarder (`hook-forwarder.lock` still held). A second `harness serve` or `start` on the same root is refused.
12. `priority:high` is picked next, even after a simulated `TODO.md` clobber.

**Soak and chaos (manual, run before release):**

- A 1-hour run with grok-acp and claude-cli, submitting 50 tasks, with a client that disconnects randomly. Check that RSS is flat (the caps hold), that every task reaches a terminal state, and that there are no seq gaps.
- A flood client that never reads its stream: it is closed with `stream.overflow`, and server memory stays bounded.

---

## 10. Open questions

1. **Q1. Scope of one server.** Is it one harness per agent workspace (proposed), or a hub that spawns and manages several agents, like a grokh runs directory?
2. **Q2. Cancelled tasks in `TODO.md`.** Rewrite the line as `[x] … (cancelled)` (proposed; the parser stays unchanged), remove it, or add a new `[-]` marker (needs a `todo.ts` change, and older loops will not understand it)?
   Related: should failed (blocked) lines move to a `## Failed` section, so they are not re-claimed at startup (G17)?
3. **Q3. Queue backing.** Keep `TODO.md` as the durable queue (proposed: it is what the agent sees and edits), or add a harness-only queue that feeds one task at a time?
4. **Q4. Reasoning in the stream.** Should `thinking` be opt-in (proposed) or on by default?
5. **Q5. ACP facade.** Do we also want `autodev harness acp`, so Zed and other ACP clients see each task as a session? (Deferred.)
6. **Q6. Office forwarder.** Can the office forwarder move to the push bus in P1 (lower pixel-office latency), or should it stay on the 10 s poll until the harness ships?
7. **Q7. Token lifetime.** Should the token rotate on every `serve` start (proposed), or should a stable token be persisted for long-lived integrations (`--token-file`)?
8. **Q8. `hooks-events.jsonl` rotation.** Rotating it means updating the desktop app's tailer at the same time. Should rotation land in P4 alongside that app release?

### Decisions (2026-12-11)

The user approved the plan with the proposed answers:

| Q | Decision |
|---|---|
| Q1 | One harness per agent workspace. No hub in v1. |
| Q2 | Cancelled tasks are rewritten as `- [x] … (cancelled)`; the parser is unchanged. Failed (blocked) lines move to a `## Failed` section, so the startup reset does not re-claim them (G17). |
| Q3 | `TODO.md` stays the durable queue. |
| Q4 | `thinking` events are opt-in (`include=thinking`). |
| Q5 | The ACP facade is deferred and not built in v1. |
| Q6 | The office forwarder moves to the push bus in P1 behind a flag that defaults OFF. The 10 s poll stays the default until the bus path is validated. |
| Q7 | The token rotates on every `serve` start. `--token-file` gives a stable token. |
| Q8 | `hooks-events.jsonl` rotation lands in P4, together with the app tailer fix. |

---

## 11. Implementation notes (deviations from this plan)

Recorded as each phase shipped.

**P0 + P1 (CLI 1.5.0)**

- **Hook-line keys.** `hooks-events.jsonl` lines get `seq`, `_hb`, `_task_id` and `_turn_id`, not a bare `task_id`/`turn_id`. Claude Code's own `TaskCreated`/`TaskCompleted` payloads already carry `task_id`, and pixel-office reads it, so the harness keys are prefixed (`HOOK_LINE_KEYS` in `src/core/hookBus.ts`).
- **`current-turn.json`** is `{task_id, turn_id, pid, pidStart}`. The bus is its only writer. Readers (hook scripts v3, the opencode plugin, `hookSink`) treat a file from a dead writer as `null`.
- **Cancel on the office wire** is `task_fail{reason:'cancelled', cancelled:true, cancel_reason}`; there is no new frame. `task_done` carries `verified` and `reason` (`agent_done` or `forced_done`).
- **`## Failed`.** Lines for `retries_exhausted`, `stranded` and `no_progress` move there as `- [x] <date> [id] text (failed: <reason>)`. They are not archived, and they do not block idle: `all_tasks_done`/`agent_idle` carry an additive `needs_attention: n` instead. To re-queue a task, un-check it and keep the date. `reauth_required` keeps the 1.4.227 behaviour: the line stays `[~]` and blocked.
- **Stable ids** are salted per workspace (`.autodev/harness/id-salt`), so they never collide across workspaces in the office's global task-id space. Ids are written back only at dispatch, never at startup. Ids that are tombstoned, archived (`DONE.md`) or terminal in the registry are reserved, so they are not reused.
- **Kill switch.** `AUTODEV_HARNESS_ENGINE=0` turns off the bus, the registry, id write-back, the `## Failed` move and G12 ids.
- **Ring size.** The ring starts lean (1,000 events / 2 MB). It grows to the §6 caps on `HookBus.enableFullRetention()` or on the first subscriber.
- **Office forwarder.** `settings.hookForwarder: 'poll' | 'bus'`, default `'poll'` (Q6).
- **Provider cancel.** Every provider has `cancel?()`, bounded at 33 s, under the loop's 35 s `cancelTimeoutMs`. Per-turn CLIs fall back to `NodeProcessLauncher.killActive()`.

**P2 + P3 (CLI 1.6.0)**

- **stdio publishes nothing.** `harness stdio` writes no `.autodev/harness.json` and no `~/.autodev/harness/registry.json` entry (nothing else could connect to it). It holds only the root lock, so `harness ls --all` does not list it.
- **Extra stdio notifications.** Besides `event` and `heartbeat`, stdio sends `ready` `{epoch, cursor, version}` each time the engine (re)starts, and `subscription.closed` `{subscription_id, reason}` when the server ends a subscription (overflow, loop restart, sink error; a client unsubscribe is not announced).
- **No JSON-RPC batches.** A batch (JSON array) is rejected with `-32600`; send one request per line.
- **Root lock `.autodev/harness.lock`.** Taken atomically by `start`, `harness serve` and `harness stdio` (§3.2 only described `harness.json`). `harness.json` alone no longer locks a root: it counts only while its pid holds the live lock. A refusal because another loop owns the root exits **75** (`EX_TEMPFAIL`) instead of 1; the office-presence duplicate path keeps exit 0. `start` waits `shutdownTimeoutMs() + 1.5 s` for a live holder first. The holder refreshes the lock's mtime every 10 s; staleness = dead or zombie pid, mismatched start identity (Linux), no refresh for 30 s where the identity cannot be checked (Windows/macOS) or 2 min on Linux. The lock fails open for `start`: no hard links → O_EXCL fallback; any other lock error → warning, loop runs unlocked. Kill switch `AUTODEV_ROOT_LOCK=0` (start only). The VS Code extension's in-process loop does not take the lock (known gap).
- **Held steers.** A steer for a queued task is held in memory and prepended to the task's prompt at dispatch (`interrupt` on a queued task behaves the same). When the task ends first, or is closed because its `TODO.md` line was removed (the engine calls `LoopControl.dropSteersFor` on every terminal registry transition), the steer is reported as `steer.delivered{delivery:"dropped", reason}`; so is a turn-boundary steer for a running task that is cancelled or fails. A turn-boundary steer for a task that succeeds still becomes a new TODO task. Held steers are lost on restart; overflow (100) is `steer_queue_full`.
- **`AUTODEV_NO_OFFICE`.** `harness serve|stdio --no-office` sets `AUTODEV_NO_OFFICE=1` for the process and its children, so provider-launched `autodev mcp-operate` bridges refuse to reach the office too (not only the loop's own WS).
- **`GET /v1/events.ndjson`** returns one JSON object `{"events":[…],"next":"<cursor>"}`, not one event per line as the name suggests.
- **SDK reset handling.** On `stream.reset` the SDK reconnects from `<epoch>:<oldest_seq - 1>` so the new epoch's buffered events are replayed (de-dupe key = epoch + seq); `autodev harness watch --task` ends on an already-terminal task and re-reads the task after a reset.
- **Package.** `engines.node >=18` (the CLI runs on 18; some optional dependencies such as mailparser declare 20) and `typesVersions` so `moduleResolution: node10` consumers resolve `autodev-cli/harness`.
