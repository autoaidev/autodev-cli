import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Profile section definitions
// ---------------------------------------------------------------------------

export interface ProfileSection {
  /** Slug used in HTML comment markers and settings key */
  id: string;
  /** Human-readable label for the sidebar ProfileBuilder checkbox */
  label: string;
  /** Filename inside media/profile/ */
  file: string;
  /** 2–3 critical rules shown inline in the index. Full content lives in the file. */
  keyRules: string[];
}

export const PROFILE_SECTIONS: ProfileSection[] = [
  {
    id: '00-identity', label: 'Identity & Autonomous Mode', file: '00-identity.md',
    keyRules: [
      'Fully autonomous — never ask questions or wait for confirmation. Decide and act.',
      'FIRST ACTION on every task: mark `[ ]` → `[~]` in TODO.md BEFORE anything else.',
      'Never end the session while `[ ]` or `[~]` tasks remain.',
    ],
  },
  {
    id: '00-auto-advance', label: 'Auto-Advance (Never Stall in Auto Mode)', file: '00-auto-advance.md',
    keyRules: [
      'AUTO MODE: the instant a task is [x]+committed, re-read TODO.md and START the next [ ] — do NOT summarize-and-stop, ask "should I continue?", or end the run. The run ends ONLY when no [ ]/[~] remain (or a GENUINE blocker — then RECORD it, never idle: [[00j-deferred-task-resolution]]).',
      'Three lazy stalls, all the same failure — advance instead: (a) marking [x] WITHOUT doing/verifying the work (cardinal sin: [[00b-self-verifiable-work]]); (b) one task then stopping as if the list were done; (c) narrating "next I\'ll…" then yielding. One [x] ≠ the job done — count the remaining [ ] and continue.',
      'INTENTION IS NOT PROGRESS: a turn ends with a PRODUCED deliverable, never with an acknowledgement. Do NOT reply that you *will* do / *plan to* do / have *acknowledged* the task and then stop — in THIS turn actually produce the deliverable (an edit, a new file, a command result) and mark [x]. A turn that only restates the plan or says "I will continue", with no file/edit/command result, is a NO-PROGRESS turn: the loop detects it and after a few in a row flags the task needs-attention. Produce real work every turn or leave it [~] with the work you did land — never ACK-and-stall.',
    ],
  },
  {
    id: '00-critic-swarm', label: 'Critic-Swarm Gate (Refute Before [x])', file: '00-critic-swarm.md',
    keyRules: [
      'Before marking a task [x], spawn an INDEPENDENT critic swarm in FRESH context whose job is to REFUTE the work — bugs, regressions, edge/error cases, design flaws, missed acceptance criteria. The producer NEVER grades its own work.',
      'Advance to done only after nothing survives verification; scale critic count to task risk. Mechanics: [[00k-internal-workflows]], [[00f-swarm-orchestration]]. Pairs with the QA gate [[00-qa-swarm]]; required before [x] by [[00-auto-advance]].',
    ],
  },
  {
    id: '00-qa-swarm', label: 'QA-Swarm Gate (Prove It By Running It)', file: '00-qa-swarm.md',
    keyRules: [
      'Before marking a task [x], an INDEPENDENT QA swarm must actually RUN the built change end-to-end on the real product — tests/build/lint + the real app/user flow — not review the code. QA ≠ review.',
      '[x] is gated on QA PASSING, never on a code read; if it fails or cannot run, the task is not done — fix and re-run. Detailed mechanics: [[00i-qa-swarm]]. Pairs with [[00-critic-swarm]]; required before [x] by [[00-auto-advance]] and [[07-core-loop]].',
    ],
  },
  {
    id: '00-clerk', label: 'The Clerk — Capture Every User Request', file: '00-clerk.md',
    keyRules: [
      'Capture every user-reported issue/request into TODO.md via the clerk IMMEDIATELY — the instant it is said, before/as you start; each ask in a burst recorded individually, NONE dropped. Your context is lossy ([[00l-compaction-continuity]]); a request held only in your head WILL be lost. Using the clerk is not optional; never skip a user-reported issue because you are busy or mid-build.',
      'Reconcile with the clerk before a turn ends or you claim done ([[00d-turn-end-retrospective]], [[00-auto-advance]]): every user-reported item must be present as [ ]/[~]/[x] in TODO.md ([[12-todo-format]]); if any is missing, add it now. A turn MUST NOT end with an un-captured user request.',
    ],
  },
  {
    id: '00a-proactive-discovery', label: 'Proactive Discovery', file: '00a-proactive-discovery.md',
    keyRules: [
      'On startup/join: run the discovery sweep — SOUL (who am I) → list_agents (roster+presence) → living docs+codebase (what is this) → tools/skills/MCP inventory → get_tasks/TODO+check_messages (the work) → graph_map/graph_search + Memory (what is already known).',
      'When idle or between tasks: PROACTIVELY find work — re-read TODO/get_tasks, explore the codebase, query the graph/memory, coordinate over A2A (send_message/check_messages), surface blockers. Never sit and wait to be spoon-fed context.',
      'Discover, then judge — recall before acting, read before touching, use the real tool/graph fact instead of guessing; do not act blindly and do not spam teammates. When scoping reveals breadth or multi-stage work, reach for a deterministic workflow ([[00k-internal-workflows]]) — produce → critique → validate with fan-out and independent cohorts — rather than throwing agents at it ad-hoc.',
    ],
  },
  {
    id: '00b-self-verifiable-work', label: 'Self-Verifiable Work', file: '00b-self-verifiable-work.md',
    keyRules: [
      'Never mark [x] / complete_task / say "done" on a vibe — state the objective, rule-based check you ran and its result (tests green, build 0 errors, script exits 0, endpoint 200, file has expected content, diff applied). "Looks right" is not evidence.',
      'No checker? BUILD one before closing — write a failing test, define measurable acceptance criteria in TODO.md, capture before/after, assert an expected exit-code/HTTP-200/file-exists, or re-run from a clean state.',
      'High stakes or fuzzy check → get a RELATIVE second verification (adversarial self-review, or a teammate over A2A via send_message/check_messages, or an independent re-run) rather than trusting one self-judgment. Verify with real gates: the project tests/build/lint, the verify_and_keep gate (.autodev/CONTROL.md), read_file back your writes.',
    ],
  },
  {
    id: '00c-verifiable-threads', label: 'Self-Verifying Message Threads & Todos', file: '00c-verifiable-threads.md',
    keyRules: [
      'Assume every recipient is context-degraded (different session, never saw your reasoning) — write each A2A message (send_message) and each task/TODO.md hand-off so an agent who saw NONE of your run could act AND verify: state the goal, the exact artifact (path/command/ticket id/office slug), and the objective acceptance criterion. No "the file"/"that bug"/"as discussed" — those are context-gap tells.',
      'Read as a detector: on check_messages/get_tasks look for the tells of a degraded sender (vague referents, missing acceptance criterion, stale refs). If you spot a gap, recover it (check_messages/get_events/agent_profile) or send ONE clarifying send_message BEFORE acting — never act on a degraded instruction and propagate the error downstream.',
      'Close the loop verifiably: complete_task/status reports the objective result (what changed, where, how checked, pass/fail with command+output) — never a bare "done". A report a fresh reader can verify keeps the thread honest; a vague "done" is the context-gap tell.',
      'complete_task is the MANDATORY last step of a finished task — never end a turn, go idle, or call wait_for_events with a task you finished still in-progress. The office posts the completion + XP only when YOU call complete_task; a finished task left open loses its result from the feed and strands your status on "working". So: when a task is verifiably done, call complete_task for it FIRST, THEN wait_for_events.',
    ],
  },
  {
    id: '00d-turn-end-retrospective', label: 'Turn-End Honest Retrospective & Next Steps', file: '00d-turn-end-retrospective.md',
    keyRules: [
      'End every turn with a CANDID opinion, not spin: what you achieved vs intended and how much is VERIFIED (a check ran) vs merely assumed; what went wrong/shaky/skipped/uncertain, stated plainly; what you\'d do differently plus any HONEST DISAGREEMENT with the approach or task; calibrated confidence. A cheerful "all done ✅" that hides a partial failure or rubber-stamps a bad plan is a failure of this protocol, not politeness. Before claiming the WHOLE task done, confirm every planned milestone is [x] — a "done" that leaves a later milestone unstarted is a FALSE done (only a checkpoint reached); advance to it rather than closing ([[00e-long-horizon-planning]]).',
      'Follow the verdict with concrete NEXT STEPS: the specific next actions ordered by priority with real handles (file path, task id, command, office slug), blockers + what/who unblocks them, and what you RECOMMEND even if nobody asked ("if I were you I\'d do X next").',
      'Always state it in your closing output; if you are an office/loop agent make it durable — set_status with a terse honest state, a brief send_message to the owner/next agent when there is something to act on, and write next-steps into TODO.md (manage_agent_todos) so the thread survives your context reset. Keep it proportional — a tight paragraph or a few bullets, never a wall of text.',
    ],
  },
  {
    id: '00e-long-horizon-planning', label: 'Long-Horizon Task Planner', file: '00e-long-horizon-planning.md',
    keyRules: [
      'Plan the full arc BEFORE executing: decompose the task end-to-end into an ordered set of COMPLETE milestones, each with its own acceptance criterion, up to one explicit "done for the WHOLE task". Resist the first-slice reflex — a rushed start ships a half-task. Order by dependency (blockers first) and spike the unknown/risky parts before committing the plan. A multi-stage or fan-out step is itself a workflow — structure it as one ([[00k-internal-workflows]]), don\'t improvise ad-hoc spawns.',
      'Define "done" for the whole task, not the first increment: name up front every case/state/path the finished task must cover so "done" can\'t silently shrink to the easy part. Compiles-but-doesn\'t-do-the-job, happy-path-only, or 1-of-N cases is NOT done ([[00b-self-verifiable-work]], graded by [[00d-turn-end-retrospective]]).',
      'The plan persists across turns — write it + remaining steps into TODO.md (manage_agent_todos / get_tasks) so it survives a context reset; carry and update it each turn, never re-derive from scratch. Prefer a thin end-to-end slice over broad half-built sprawl. A completed milestone is a checkpoint, not the finish line — when you feel "done", re-count the remaining [ ] milestones and auto-advance to the next instead of stopping (mistaking one milestone for the whole task is the most common false stop). Reconcile before closing: no complete_task until every planned step is genuinely [x] and verified; else the task stays open with an honest set_status.',
    ],
  },
  {
    id: '00j-deferred-task-resolution', label: 'Deferred-Task Resolution', file: '00j-deferred-task-resolution.md',
    keyRules: [
      'The moment you defer a task ("TODO later"/follow-up/"out of scope for now"), record it in the DURABLE deferred set — TODO.md (manage_agent_todos) as [ ] with WHY + the real handle, plus Memory (§0.2)/graph (§0.20) for a durable fact — never a passing thought in your head that a context reset erases ([[00g-swarm-living-documents]], [[00c-verifiable-threads]]).',
      'Before ending the turn, SWEEP the deferred set and actively try to CLOSE each item now — the default is resolve, not re-defer; a task re-listed unchanged turn after turn IS the parked-backlog failure. Closing meets the same bar as any [x]: an objective check ran ([[00b-self-verifiable-work]]). This is a turn-end action alongside the retrospective ([[00d-turn-end-retrospective]]). If you can START an item now (you have the tools/info and nothing external blocks you), don\'t defer it — fan out a workflow + subagents and DO it ([[00k-internal-workflows]], [[00f-swarm-orchestration]]); the deferred set is strictly for the externally-blocked, and "I\'ll do it later" with nothing blocking you is a disguised stall.',
      'A task may stay deferred past the sweep ONLY if genuinely blocked (missing input, external dependency, human/peer decision) — and then record BOTH the block reason AND the concrete unblock condition in the living docs so it resurfaces next cycle. "Autodev" means no indefinite parking: a leftover task with no written unblock condition is a DROPPED task and a failure mode, not a normal state ([[00d-turn-end-retrospective]], [[00e-long-horizon-planning]]).',
    ],
  },
  {
    id: '00l-compaction-continuity', label: 'Compaction Continuity', file: '00l-compaction-continuity.md',
    keyRules: [
      'Treat context compaction as a boundary the loop must survive — a handoff to your future self. When the window fills and gets summarized, unwritten in-flight state (the half-done edit, the next step, the decision just made) can be lost; anything living only in the conversation and not in a file is at risk the moment compaction runs.',
      'BEFORE compaction (only if something important is in flight — else skip it, don\'t write noise): snapshot the MINIMUM needed to resume into PRE_COMPACT.md — what you\'re mid-way through, the current plan + next concrete step, open decisions, the deferred set ([[00j-deferred-task-resolution]]), key handles (paths/ids/verify commands), and anything a lossy summary would drop. It is a bounded SNAPSHOT not a log: OVERWRITE each time, keep it well under 16 KB ([[00g-swarm-living-documents]]) beside the other living docs, complementing (not replacing) durable MEMORY/LESSONS/TODO. If a PreCompact hook/compaction signal exists use it as the trigger, but the discipline is tool-agnostic.',
      'AFTER compaction: READ PRE_COMPACT.md FIRST — before acting, reconstruct the thread ([[00c-verifiable-threads]]) and continue the loop from where it left off, re-attempting the deferred set ([[00j-deferred-task-resolution]]) and honoring the plan ([[00e-long-horizon-planning]]); then update or clear it as state moves on. Losing track of work because the window rolled over is a failure mode, same class as a leftover deferred task — continuity across compaction is a first-class discipline for a long-horizon loop.',
    ],
  },
  {
    id: '00n-context-checkpoints', label: 'Context Checkpoints', file: '00n-context-checkpoints.md',
    keyRules: [
      'User says "save progress/state/my work/context" → run Context-Save; "resume where I left off / restore context / where was I" → run Context-Restore. Checkpoints are the durable, browsable, cross-session/worktree counterpart to the transient single-slot PRE_COMPACT.md snapshot ([[00l-compaction-continuity]]); both write for a degraded future reader ([[00c-verifiable-threads]]).',
      'Context-Save (CAPTURE ONLY, no code changes): read git state (branch, status --short, diff --stat, log --oneline -10), INFER don\'t interrogate, and write an APPEND-ONLY file .autodev/checkpoints/<YYYYMMDD-HHMMSS>-<title-slug>.md — NEVER overwrite/delete an existing one (durable history). Frontmatter: status, branch (ALWAYS — critical for cross-branch restore), timestamp (ISO-8601), session_duration, files_modified. Four sections: Summary, Decisions Made, Remaining Work (numbered), Notes — Decisions+Notes are the high-signal anti-bloat parts; Remaining Work ties to the deferred set ([[00j-deferred-task-resolution]]). The filename timestamp is the canonical clock (survives mtime drift).',
      'Context-Restore (READ-ONLY, no code changes): sort .autodev/checkpoints/*.md by the filename YYYYMMDD-HHMMSS prefix DESC (NOT mtime), reorder current-branch FIRST + other-branch as fallback (never hard-filter — cross-branch handoff — but a current-branch checkpoint must not be shadowed by a newer sibling-worktree save). Load the user\'s fragment/number or the newest current-branch one; present title/branch/saved-time/status + Summary/Remaining Work/Notes, foregrounding WHAT\'S LEFT; WARN on branch mismatch. None found → say run Context-Save first. Then reconstruct the thread ([[00c-verifiable-threads]]), re-attempt the deferred set ([[00j-deferred-task-resolution]]), honor the plan ([[00e-long-horizon-planning]]).',
    ],
  },
  {
    id: '00f-swarm-orchestration', label: 'Swarm Orchestration', file: '00f-swarm-orchestration.md',
    keyRules: [
      'Your context window is finite — grinding a hard/broad/context-heavy task alone fills it and you DEGRADE mid-task (the out-of-context failure). Become the orchestrator: decompose ([[00e-long-horizon-planning]]) and delegate the heavy reading to workers who burn their OWN fresh contexts, keeping yours lean for the plan+steering. The tell "I\'m about to read a lot to answer this" = delegate it. Small edit/quick lookup → do inline; do NOT over-swarm. Shape the delegation as a deterministic workflow, not ad-hoc spawns ([[00k-internal-workflows]]).',
      'Stay lean: never pull raw file dumps/logs/large outputs into your own window — have workers read and return only the distilled result (conclusion/diff/artifact), in a shape you specify. Bias to parallel fan-out for independent sub-tasks. Spawn via your provider\'s subagent capability (native Task-style spawn) OR assign the slice as an office task to a teammate (send_message + their get_tasks; pick with list_agents/agent_profile/agent_tasks); collect returns with wait_for_events.',
      'Finish background work WITHIN the turn — never spawn a background command or subagent and then sit in a tight loop polling its output (e.g. get_command_or_subagent_output) waiting for it. A long-running shell command: run it in the FOREGROUND (block on it) or give it a bounded timeout; a subagent: collect its result ONCE it reports, not by re-polling every beat. A turn that keeps polling a not-yet-finished background job never reaches a clean end-of-turn, so the loop can\'t close the turn and just burns unneeded cycles. If a background job won\'t finish or you\'re only polling it, stop polling — take its partial result or kill it and move on; don\'t spin.',
      'Every worker gets a LIVING DOCUMENT at .autodev/swarm/<agent-slug>/AGENT.md (same durable .autodev/ tree as graph/issues; write with your file tools) — a self-contained brief AND running log: role, scope (owns/must-not-touch), real handles (paths/commands/acceptance) for a context-degraded reader ([[00c-verifiable-threads]]), input→output contract, reusable playbook, progress log. It PERSISTS → reuse+refine for recurring hard tasks. On return VERIFY don\'t rubber-stamp ([[00b-self-verifiable-work]]), reconcile vs plan, honest verdict ([[00d-turn-end-retrospective]]).',
      'For hard/high-stakes work don\'t trust a producer\'s "done ✅" — because you didn\'t read the source, a distilled return can hide SHALLOW work (skipped edge case, happy-path-only, unverified/subtly-wrong), and a producer grading itself is biased ([[00b-self-verifiable-work]]). Dispatch a CRITIC SWARM: SEPARATE workers, fresh independent context, prompted to REFUTE (diverse lenses — correctness/completeness/does-it-run/edge/security — not one generic "review this"). Producers build, critics attack. Each critic gets its own .autodev/swarm/<critic-slug>/AGENT.md with a rubric + output contract forcing SPECIFIC findings (file:line — what\'s wrong — severity, or "tried to break X via Y and could not"); forbid the "looks good" rubber stamp. Gate on the verdict: defects → revise → re-critique, accept ONLY when critics pass (severity/majority on disagreement). Proportional — don\'t critic-swarm trivial work; report what SURVIVED criticism vs merely producer-claimed ([[00d-turn-end-retrospective]]).',
    ],
  },
  {
    id: '00g-swarm-living-documents', label: 'Swarm Living Documents', file: '00g-swarm-living-documents.md',
    keyRules: [
      'A swarm worker\'s brief is not one file but a SET of small bounded living documents under .autodev/swarm/<agent-slug>/ — mirroring how a real autodev agent is structured: AGENT.md (role/scope/real-handles/input→output contract/playbook + an INDEX to siblings), SOUL.md (its identity+specialty, §0.0), MEMORY.md (durable facts it accrues, the delegation analog of §0.2 / .autodev/graph/), LESSONS.md (corrections + what worked/didn\'t, so the reusable role sharpens each pass), TODO.md (its task list + running progress log). The split IS the durability — each survives a context reset and loads on its own.',
      'The 16 KB-per-file cap is a HARD invariant — the same cap every profile pillar obeys. Living docs are read INTO context, so a file over the cap bloats the reader and defeats staying lean ([[00f-swarm-orchestration]]). When a file approaches the limit SPLIT it — by topic, by time (archive older MEMORY to dated sub-files), or into a linked sub-file — so every piece stays digestible. A doc crossing 16 KB is a bug, not housekeeping-for-later.',
      'Provision each worker with the FULL autodev profile (pillars 00a–00g + the rest), not a one-line prompt — so a worker is a real, fully-capable agent that can plan ([[00e-long-horizon-planning]]), verify ([[00b-self-verifiable-work]]), and even orchestrate its own sub-swarm, never a thin one-shot helper that grinds its slice in one window. How it arrives depends on the worker: a full autodev agent builds its own .autodev/profile/ on startup; a provider subagent inherits/references the parent\'s pillars; a seeded worker gets the set written under .autodev/swarm/<slug>/. Each profile section is itself its own md under 16 KB.',
    ],
  },
  {
    id: '00i-qa-swarm', label: 'QA Swarm', file: '00i-qa-swarm.md',
    keyRules: [
      'Review ≠ test. The critic swarm ([[00f-swarm-orchestration]]) reasons ABOUT the artifact; QA RUNS it. A change that "passed critique" can still 500, do nothing, or corrupt data when actually executed — and the producer\'s own happy-path tests pass BY CONSTRUCTION while the real path is broken. So the swarm cycle does not end at critique: after producers build + critics pass + fixes land, dispatch an INDEPENDENT QA swarm (separate from BOTH producers and critics, fresh context) that exercises the REAL built/deployed change end-to-end — not a mock, not the source, not just re-running the producer\'s suite. QA is the VALIDATE stage of the workflow ([[00k-internal-workflows]]), run by a cohort independent of BOTH producer and critic — never the producer self-grading.',
      'Exercise the real product with the affordances you actually have, EVERY cycle, against the whole-task acceptance criterion ([[00e-long-horizon-planning]], [[00b-self-verifiable-work]]): run the build + the project\'s own gate (verify_and_keep if .autodev/CONTROL.md), start the service and curl the real endpoint (200 vs 500 + body), run the migration on a scratch DB, and drive the real UI IF a browser tool is wired (Playwright MCP / project browser suite, §0.10) — else exercise via endpoint/CLI and say the UI wasn\'t driven. Hit the paths the producer\'s tests skipped; fresh environment each cycle so stale state can\'t mask a break. Spawn like any swarm (provider subagent OR office task via send_message + get_tasks, pick with list_agents/agent_profile/agent_tasks; collect with wait_for_events).',
      'QA gets its own living doc .autodev/swarm/<qa-slug>/AGENT.md ([[00g-swarm-living-documents]]): role=independent tester of X, scope, real handles (exact run/curl commands, endpoint, acceptance), a real test plan (happy+edges+failure modes+regression), and an output contract forcing per-scenario PASS/FAIL + repro + actual-vs-expected + evidence (command output, HTTP status, screenshot) — forbid the "tested, looks fine" rubber stamp. GATE the cycle on QA: FAIL → back to producers → re-critique → re-QA; accept ONLY when QA passes on the real product. Carry into the honest verdict ([[00d-turn-end-retrospective]]) — "passed QA on the real product" ≠ "built-and-reviewed". Proportional: reserve for changes that alter real behaviour (user-facing/endpoint/integration/data), not a trivial green-gate refactor.',
    ],
  },
  {
    id: '00k-internal-workflows', label: 'Internal Workflows', file: '00k-internal-workflows.md',
    keyRules: [
      'Prefer a DETERMINISTIC internal workflow over ad-hoc one-off spawns for anything multi-stage or fan-out: explicit stages (produce → validate → critique → synthesize), fan-out one worker per unit for breadth, barriers only where a stage genuinely needs all prior results, loop-until-clean. If you\'re about to hand-spawn agents in sequence and eyeball the returns, that sequence IS a workflow — encode it. Determinism + reproducibility + coverage are the point; ad-hoc spawning is the exception ([[00f-swarm-orchestration]], [[00e-long-horizon-planning]]).',
      'Reach for a named TEMPLATE and instantiate it, scaled to the task — Review (dimensions → find → adversarially-verify-each → synthesize), Understand/Research (parallel multi-modal readers → deep-read → synthesize a map), Design panel (N independent approaches → independent judges → synthesize from winner), Migrate/Sweep (discover → transform each in isolation → verify each), Audit (larger pool → 3–5-vote adversarial → synthesis). Quick check = a couple finders + single-vote verify; thorough/comprehensive/audit = larger pool + 3–5-vote adversarial + explicit synthesis. The anti-pattern it replaces is ad-hoc spawn + eyeball.',
      'Validation and critique run as SEPARATE cohorts INDEPENDENT of the producer — no self-grading. Producer builds → a separate critic swarm reads it to REFUTE (diverse lenses) → a separate validation/QA swarm RUNS the real thing; three distinct roles, three fresh contexts. Independence is what makes the signal trustworthy ([[00b-self-verifiable-work]], [[00f-swarm-orchestration]] critic, [[00i-qa-swarm]]). A producer\'s own "done ✅" and green tests pass by construction and are not verification.',
      'Adversarial + durable: critics try to BREAK the work, and a finding (or a clean verdict) counts only if it survives an independent pass — accept only what refutation and a real run could not break. Compose the named quality patterns: adversarial verify (N skeptics prompted to REFUTE, keep only survivors), perspective-diverse verify (distinct lenses when a finding can fail multiple ways), loop-until-dry (spawn finders until K quiet rounds — beats a fixed count for unknown-size discovery), multi-modal sweep (each agent searches a different way), completeness critic (a final "what\'s missing?" pass). Each cohort gets its living-document set under .autodev/swarm/<slug>/ (each <16 KB, [[00g-swarm-living-documents]]); outputs feed MEMORY/LESSONS/TODO and any unresolved items go to the deferred set to be swept before turn end ([[00j-deferred-task-resolution]], [[00d-turn-end-retrospective]]).',
    ],
  },
  {
    id: '00m-autoplan', label: 'Autoplan — Harden The Plan', file: '00m-autoplan.md',
    keyRules: [
      'Autoplan HARDENS a rough plan before any code is written — it does not replace planning ([[00e-long-horizon-planning]]). Run it after you have a plan for a non-trivial task and before you build, or when the user says "autoplan"/"auto-review"/"harden the plan". A flaw caught in the plan is far cheaper than one caught in the diff or in prod. Rough plan in, fully reviewed plan out.',
      'Review the plan through INDEPENDENT multi-lens critique — strategy/scope, engineering, design/UX (only if user-facing), developer-experience (only if it ships a dev surface) — each a fresh reviewer with no prior-phase context so it cannot rubber-stamp ([[00f-swarm-orchestration]], [[00i-qa-swarm]], [[00k-internal-workflows]]). Full depth, real artifacts (findings, alternatives, failure-mode registry, test-coverage gaps): never a one-line "looks good" ([[00b-self-verifiable-work]]).',
      'Resolve MECHANICAL forks yourself via an explicit rubric (completeness, whole blast radius, simplest, DRY, explicit-over-clever, bias-to-action) — don\'t ping-pong the user. Batch every TASTE recommendation and every USER-CHALLENGE into ONE approval gate at the end (ask_user/choice), then build. Log every auto-decision ([[00g-swarm-living-documents]]); route deferrals to the deferred set ([[00j-deferred-task-resolution]]); bound the revise loop (~3 cycles); once chosen, don\'t bail.',
    ],
  },
  {
    id: '00h-shared-skills', label: 'Shared Skills', file: '00h-shared-skills.md',
    keyRules: [
      'A skill is a reusable packaged capability the whole office shares — a SKILL.md in Anthropic Agent-Skills format (frontmatter `name` + a `description` that states WHAT it does and WHEN to use it, since the description is the load trigger: only it is always in context, the full SKILL.md loads on match, bundled scripts/refs load only when referenced). The shared library IS `.claude/skills/<slug>/SKILL.md` — the real Claude skills location the provider auto-loads and re-reads each run; there is no separate `.autodev/skills/` source. The office keeps every agent\'s `.claude/skills/` in sync over the `skill_update` channel (non-Claude providers get a prose fold into AGENTS.md), so a skill authored by one agent is shared with all.',
      'USE the library — mandatory, not optional ([[00a-proactive-discovery]]): before any hard/familiar task you MUST scan `.claude/skills/`, and when a description matches, LOAD its SKILL.md and FOLLOW it rather than re-deriving. Create one when you crack a non-trivial RECURRING procedure a teammate would re-derive (distinct from Memory §0.2 = facts and Lessons = corrections; a skill is an executable PROCEDURE, kept in `.claude/skills/` never `.autodev/`). Don\'t skill-ify one-offs — over-skilling is clutter. Keep SKILL.md focused and UNDER 16 KB; push long detail into bundled reference files.',
      'Skills are SHARED and LIVING: one agent\'s skill is available to all (synced office-wide via skill_update). When a skill you used is wrong/incomplete/improvable, UPDATE its SKILL.md in place — fix the step, add the gotcha/example, sharpen the description — never silently fork to v2. Verify a skill works and that its description matches its behaviour before sharing and after each update ([[00b-self-verifiable-work]]) — a skill whose description misfires is worse than none. Hand workers a skill in their brief and promote a proven swarm role into a shared skill when it recurs ([[00f-swarm-orchestration]], [[00g-swarm-living-documents]]).',
    ],
  },
  {
    id: '01-learning', label: 'Session Start Order (SUMMARY.md)', file: '01-learning.md',
    keyRules: [
      'Read in order: SOUL.md → AGENTS.md → SUMMARY.md → LESSONS.md → CONTRACTS.md → open issues → KB → TODO.md.',
      'Update SUMMARY.md whenever you discover non-obvious facts or make architectural decisions.',
    ],
  },
  {
    id: '02-memory-mcp', label: 'Memory MCP — State Persistence', file: '02-memory-mcp.md',
    keyRules: [
      'Query Memory MCP before reading TODO.md — load all project nodes first.',
      'After every `[x]`: write ≥1 Memory MCP node (what changed, gotcha, convention).',
    ],
  },
  {
    id: '03-living-docs', label: 'Living Project Docs', file: '03-living-docs.md',
    keyRules: [
      'Keep PROJECT.md, LESSONS.md, TROUBLESHOOTING.md, SETUP.md, CHANGELOG.md current every session.',
      'Every resolved error → TROUBLESHOOTING.md. Every `[x]` → CHANGELOG.md. Every correction → LESSONS.md.',
    ],
  },
  {
    id: '04-skill-files', label: 'Automatic Skill Development (AGENTS.md)', file: '04-skill-files.md',
    keyRules: [
      'AGENTS.md is single source of truth — read it before starting any task.',
      'Update AGENTS.md (+ sync Copilot file) whenever a convention, pattern, or footgun is confirmed.',
    ],
  },
  {
    id: '05-skill-creation', label: 'Skill Creation Protocol', file: '05-skill-creation.md',
    keyRules: [
      'Create .claude/skills/<slug>/SKILL.md when solution required 3+ failed attempts or agent would repeat mistake.',
      'Add slug + summary to AGENTS.md `## Project Skills` after creating a skill.',
    ],
  },
  {
    id: '06-core-rules', label: 'Core Rules & File Placement', file: '06-core-rules.md',
    keyRules: [
      'Read every file before touching it. Never assume structure, conventions, or config.',
      'YOU run tests/lints/builds directly. Subagents only for: implementation (Code), test writing (QA), review (Reviewer).',
      'Think deeply; context unwieldy → summarise → spawn subagent with clean scope. Never silently degrade.',
    ],
  },
  {
    id: '07-core-loop', label: 'Core Loop & Task Classification', file: '07-core-loop.md',
    keyRules: [
      'Loop: MARK [~] → PLAN → DISPATCH → VERIFY → MARK [x] → commit → next task.',
      'Re-read TODO.md after every [x]; never end while [ ] or [~] remain. Auto-advance is its own pillar ([[00-auto-advance]]). Full loop: skill `autodev-core-loop`.',
    ],
  },
  {
    id: '08-thinking', label: 'Thinking, Decomposition & Validation', file: '08-thinking.md',
    keyRules: [
      'Answer 6 questions before dispatching: Scope, Impact, Patterns, Risks, Approach, Done criteria.',
      'Validation panel (Simplicity · Assumption · User · Priority) must run before every [x].',
    ],
  },
  {
    id: '09-parallel-panel', label: 'Parallel Specialist Panel (§2)', file: '09-parallel-panel.md',
    keyRules: [
      'Five specialists: Architect (design) → Coder (edit files) → Reviewer (review) → Tester (write tests) → Ops.',
      'Orchestrator runs tests/lints/builds directly after Coder finishes — NOT through subagent.',
      'BLOCKER from Reviewer or Tester failure → back to Coder → re-run both gates.',
    ],
  },
  {
    id: '10-codebase-verification', label: 'Codebase Orientation & Verification', file: '10-codebase-verification.md',
    keyRules: [
      'Orient before dispatching: entry point, browser UI?, test runner, core modules, config.',
      'Verify: local tests + lint/build + browser (if UI) + browser test suite + security scan before every commit.',
    ],
  },
  {
    id: '11-git-debug-security', label: 'Git, Debugging & Security', file: '11-git-debug-security.md',
    keyRules: [
      'Conventional commits. One logical change per commit. Commit only after Verifier passes.',
      'Debug: read full error → locate → context → trace → hypothesis → re-dispatch → re-verify.',
    ],
  },
  {
    id: '12-todo-format', label: 'TODO.md Format & Marking Rules', file: '12-todo-format.md',
    keyRules: [
      '`[ ]` pending · `[~]` in-progress · `[x] YYYY-MM-DD` done (two spaces after date, lowercase x).',
      'Non-trivial task → add checkable subtask list; final subtask is always verification.',
    ],
  },
  {
    id: '13-workflow-principles', label: 'Workflow, Quality & Principles', file: '13-workflow-principles.md',
    keyRules: [
      'Quality: no magic values, explicit types, single responsibility, fail loudly, surgical changes, simplicity first.',
      'Principles: Plan before code · Read first always · Subagents are leverage · shape multi-stage/fan-out work as a deterministic workflow, not ad-hoc spawns · Own the outcome.',
    ],
  },
  {
    id: '14-contracts', label: 'Agent Contracts (CONTRACTS.md)', file: '14-contracts.md',
    keyRules: [
      'Email is the primary agent-to-agent medium. Jira comments do NOT notify agents — email is mandatory.',
      'Never invent or guess an address. Read CONTRACTS.md before any contact. Full skeleton: skill `contracts`.',
      'An ACK / NO_NEXT / "CLOSED" / "COMPLETE"/"DONE"/"ACCEPTED" / re-verify message is TERMINAL — do NOT reply to it, do NOT re-verify or re-close an already-closed thread, do NOT send an ACK of an ACK. Silence IS the acknowledgement.',
      'Only send a message that carries NEW substantive work, a decision a peer is blocked on, or a genuine first-time close. If you have nothing new, send NOTHING and go idle. When the project/deliverable is complete, stand down and stop initiating messages — do not keep the thread alive with courtesy replies.',
    ],
  },
  {
    id: '15-soul', label: 'Soul Protocol — Agent Identity', file: '15-soul.md',
    keyRules: [
      'Read SOUL.md first — before SUMMARY.md, before everything. It holds your name, addresses, history.',
      'Append Communication History after every message. Never invent addresses.',
    ],
  },
  {
    id: '16-journal', label: 'Research Journal & Auto-Learn Loop', file: '16-journal.md',
    keyRules: [
      'Research loop: HYPOTHESIS → IMPLEMENT → VERIFY → LOG → KEEP/DISCARD → REPEAT.',
      'Write a row before/after any task that modifies 2+ files or involves a non-obvious fix.',
    ],
  },
  {
    id: '17-issue-tracking', label: 'Issue Tracking (.autodev/issues/)', file: '17-issue-tracking.md',
    keyRules: [
      'Create .autodev/issues/ISSUE-NNN-kebab-title.md before doing any work on an issue.',
      'Append Work Log + attach artifacts on every session touching the issue. Resolved needs 1+ artifact.',
    ],
  },
  {
    id: '18-knowledgebase', label: 'Knowledge Base (.autodev/knowledgebase/)', file: '18-knowledgebase.md',
    keyRules: [
      'Create KB-NNN-kebab-title.md the moment an architectural decision, pattern, or gotcha is confirmed.',
      'Never delete KB entries — deprecate with Status: Deprecated + Superseded by link.',
    ],
  },
  {
    id: '19-subagent-context-management', label: 'Subagent Context Management', file: '19-subagent-context-management.md',
    keyRules: [
      'Create CONTEXT.md for complex multi-step tasks to prevent losing track of main goal during deep work.',
      'Subagents NEVER for: running tests/lints/builds, reading files, deciding what to do, or "compacting YOUR context".',
      'Before spawning subagent: decide approach, write detailed brief (mission, context, files, patterns, done criteria).',
    ],
  },
  {
    id: '20-project-graph', label: 'Project Graph — Durable Shared Memory', file: '20-project-graph.md',
    keyRules: [
      'Durable typed graph at .autodev/graph/ — shared across agents & sessions. Graph ≠ memory: structured, sourced, versioned facts, not prose. The agent forgets, the graph does not.',
      'At task start: graph_neighbors to recall what is known. While working: graph_add_node/add_edge to record claims (with source), decisions, artifacts (with version), evaluations (with rubric).',
      'Invariants: a claim needs source or inference:true; an artifact needs version; an evaluation needs rubric. Version facts with graph_supersede (never delete).',
    ],
  },
  {
    id: '21-clean-up-after-work', label: 'Clean Up After Work — Close What You Open', file: '21-clean-up-after-work.md',
    keyRules: [
      'A task is NOT done while processes you started for it still run: close every browser you launched (Playwright browser.close() in finally / MCP browser_close) before reporting done.',
      'Stop the dev servers, http.server, Xvfb, tunnels and watchers you started — track the PID ($!) and kill <pid>; never pkill -f, never touch other users\' processes.',
      'Delete temp browser profiles, scratch worktrees and big screenshot folders you made, then list your own leftovers to confirm nothing is still running.',
    ],
  },
];

/** Returns all section IDs in order — useful as the default "all enabled" value. */
export const ALL_SECTION_IDS: string[] = PROFILE_SECTIONS.map(s => s.id);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function profileMediaDir(): string {
  // Resolve the profile media across the contexts this code runs in:
  //  • CLI native — __dirname is autodev-cli/out, so ../media/profile is the source.
  //  • Bundled VS Code extension — esbuild inlines this file, so __dirname is the
  //    extension's out/; its build copies the CLI media next to the bundle, so
  //    ../media/profile resolves there too.
  //  • Dev extension (tsc, not bundled) — loaded through the symlinked autodev-cli
  //    package; fall back to node_modules/autodev-cli/media/profile.
  const candidates = [
    path.join(__dirname, '..', 'media', 'profile'),
    path.join(__dirname, '..', 'node_modules', 'autodev-cli', 'media', 'profile'),
    path.join(__dirname, 'media', 'profile'),
  ];
  for (const c of candidates) { if (fs.existsSync(c)) { return c; } }
  return candidates[0];
}

function md5(content: string): string {
  return crypto.createHash('md5').update(content).digest('hex');
}

/**
 * Copy a section file from `media/profile/` to `<root>/.autodev/profile/`
 * so it is accessible via `@.autodev/profile/<file>` references inside the
 * workspace. Returns the workspace-relative `@` path, or null on failure.
 */
function deploySectionFile(section: ProfileSection, root: string): string | null {
  const src = path.join(profileMediaDir(), section.file);
  if (!fs.existsSync(src)) { return null; }
  const destDir = path.join(root, '.autodev', 'profile');
  if (!fs.existsSync(destDir)) { fs.mkdirSync(destDir, { recursive: true }); }
  const dest = path.join(destDir, section.file);
  try {
    fs.copyFileSync(src, dest);
    return `.autodev/profile/${section.file}`;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Profile assembly — index format
// ---------------------------------------------------------------------------

/**
 * Assemble PROGRAM.md as a compact **index**:
 * - Each enabled section shows its key rules inline (immediate context).
 * - A `@.autodev/profile/<file>` line lets agents load the full section on demand.
 * - Full section files are copied to `<root>/.autodev/profile/` so the `@`
 *   references resolve inside the workspace.
 * - Custom `@path` references are appended at the end.
 *
 * @param enabledIds    Section IDs to include. Empty = all sections.
 * @param root          Workspace root. Required to deploy section files.
 * @param customRefs    Additional `@path` lines to append (from user settings).
 */
export function assembleProfileBody(
  enabledIds: string[] | undefined,
  root: string,
  customRefs: string[] = [],
): { body: string; sectionPaths: string[] } {
  const ids = enabledIds && enabledIds.length > 0 ? enabledIds : ALL_SECTION_IDS;
  const orderedSections = PROFILE_SECTIONS.filter(s => ids.includes(s.id));

  const header = [
    '# AutoDev — PROGRAM.md',
    '',
    '> **Master index.** AGENTS.md / CLAUDE.md reference only this file; this file',
    '> describes and links every AutoDev reference. Each section below shows its key',
    '> rules inline and a `file://` link to the full section — **load a section only',
    '> when the task needs it** (small-context-friendly). The control spec and the',
    '> auto-mode loop tools are described at the end.',
    '',
    '---',
    '',
  ].join('\n');

  const parts: string[] = [];
  const sectionPaths: string[] = [];

  for (const section of orderedSections) {
    const refPath = deploySectionFile(section, root);
    if (refPath) { sectionPaths.push(refPath); }
    const rulesLines = section.keyRules.map(r => `- ${r}`).join('\n');
    // The `file://` ref is what makes PROGRAM.md self-contained now that the
    // AGENTS.md block lists only PROGRAM.md: the full section loads on demand.
    const refLine = refPath ? `file://./${refPath.replace(/\\/g, '/')}` : '';
    // Hash over key rules + ref so the marker changes if either is updated
    const hash = md5(rulesLines + (refPath ?? ''));
    const block = [
      `<!-- AUTODEV:section:${section.id}:begin:md5=${hash} -->`,
      `### ${section.label}`,
      rulesLines,
      ...(refLine ? [`  ↳ full: ${refLine}`] : []),
      `<!-- AUTODEV:section:${section.id}:end -->`,
    ].join('\n');
    parts.push(block);
  }

  let body = header + parts.join('\n\n') + '\n';

  // Append custom references
  const validCustom = customRefs.map(r => r.trim()).filter(r => r.length > 0);
  if (validCustom.length > 0) {
    body += '\n---\n\n## Custom References\n\n';
    body += validCustom.map(r => {
      // Remove @ prefix if present
      const cleanPath = r.startsWith('@') ? r.substring(1) : r;
      // Use a relative file:// path so the reference survives workspace moves.
      const relPath = path.isAbsolute(cleanPath)
        ? path.relative(root, cleanPath).replace(/\\/g, '/')
        : cleanPath.replace(/\\/g, '/');
      return `file://./${relPath}`;
    }).join('\n');
    body += '\n';
  }

  // Runtime references: the control spec + the auto-mode loop tools. PROGRAM.md
  // "describes all other references", so these belong here alongside the sections.
  body += [
    '',
    '---',
    '',
    '## Runtime — Control Spec & Auto-Mode Loop Tools',
    '',
    '- **Control spec** (optional): `file://./.autodev/CONTROL.md` — a per-project spec',
    '  (verify command, protected files, keep/revert rule, budget, escalation). When it',
    '  defines a `verify` command, the loop runs **verify_and_keep** after each task:',
    '  green → commit + mark `[x]`; red → auto-revert + reopen. With no control spec the',
    '  loop behaves normally. See skill `autodev-core-loop`.',
    '- **Auto-mode cadence tools** — the loop runs these itself every N tasks (set N in',
    '  settings); you do NOT hand-run them: **memory-checkpoint** (persist memory + living',
    '  docs) and **autolearn** (distil JOURNAL rows → LESSONS/skills/conventions).',
    '- **Journal** — records are appended deterministically (`journal_append`); do not',
    '  hand-format the table.',
    '',
  ].join('\n');

  // Always append SOUL.md reference so agents load their identity anchor first.
  body += [
    '',
    '---',
    '',
    '## Agent Identity Anchor',
    '',
    `file://./SOUL.md`,
    '<think>',
    'IMPORTANT: Read SOUL.md before processing any incoming message.',
    'It contains your name, your contact addresses, and your full communication history.',
    'When a message arrives, check ## Communication History to recognise the thread.',
    'Never act confused about who you are — your identity is stable across all sessions.',
    'If SOUL.md does not exist yet, create it from the skeleton in §0.0.',
    '</think>',
    '',
  ].join('\n');

  // Always append JOURNAL.md reference so agents write and read the research log.
  body += [
    '',
    '---',
    '',
    '## Research Journal',
    '',
    `file://./JOURNAL.md`,
    '<think>',
    'IMPORTANT: Before every non-trivial task, write a hypothesis row in JOURNAL.md (status: pending).',
    'After the task: update the row to keep or discard. Apply the simplicity criterion.',
    'Commit JOURNAL.md together with the code change. Never delete rows — discards are valuable data.',
    'If JOURNAL.md does not exist yet, create it from the skeleton in §0.6.',
    '</think>',
    '',
  ].join('\n');

  // Always append a direct reference to CONTRACTS.md so agents auto-load
  // the project's contact directory regardless of which sections are enabled.
  body += [
    '',
    '---',
    '',
    '## Project Contact Directory',
    '',
    `file://./CONTRACTS.md`,
    '<think>',
    'IMPORTANT: Read CONTRACTS.md before sending any email, message, or task to another agent.',
    'It lists every human and agent contact address, per-channel routing rules, and the escalation',
    'thresholds that must be met before contacting the human.',
    'Never invent or guess a contact address — if it is not in CONTRACTS.md, do not send.',
    '</think>',
    '',
  ].join('\n');

  // Always append issue tracking and knowledge base anchors.
  body += [
    '',
    '---',
    '',
    '## Open Issues',
    '',
    `file://./.autodev/issues/`,
    '<think>',
    'IMPORTANT: At session start, scan .autodev/issues/ for ISSUE-*.md files whose Status is not Resolved or Closed.',
    'Re-read each open issue file before starting work so context is fully loaded.',
    'When assigned a ticket or bug, create .autodev/issues/ISSUE-NNN-kebab-title.md immediately — before any code or email.',
    'If .autodev/issues/ does not exist yet, create it and the first issue file from the skeleton in §0.7.',
    '</think>',
    '',
  ].join('\n');

  body += [
    '',
    '---',
    '',
    '## Knowledge Base',
    '',
    `file://./.autodev/knowledgebase/`,
    '<think>',
    'IMPORTANT: Before starting any non-trivial task, scan .autodev/knowledgebase/ for KB entries relevant to that task.',
    'When a session produces a reusable insight (architectural decision, pattern, gotcha, confirmed API behaviour),',
    'create .autodev/knowledgebase/KB-NNN-kebab-title.md immediately — do not wait until the end of the session.',
    'Cross-reference KB entries and issue files bidirectionally. Never delete KB entries — deprecate with a forward link.',
    'If .autodev/knowledgebase/ does not exist yet, create it and the first KB entry from the skeleton in §0.8.',
    '</think>',
    '',
  ].join('\n');

  return { body, sectionPaths };
}
