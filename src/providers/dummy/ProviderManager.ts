import * as fs from 'fs';
import * as path from 'path';
import { ProviderId } from '../../providers';
import { ProviderKind, Logger, DispatchRequest, DispatchOutcome } from '../base/contract';
import { ProviderManager } from '../base/ProviderManager';
import { DummyProviderEvents } from './ProviderEvents';
import { DummyProviderModels } from './ProviderModels';
import { DummyProviderSessions } from './ProviderSessions';
import { DummyProviderState } from './ProviderState';
import { DummyProviderNormalizer } from './ProviderNormalizer';
import { DummyProviderUsage } from './ProviderUsage';
import { extractUserText, parseDummyCommand, parseDummyLongMarker } from './commands';
import type { DummyLongCommand } from './commands';
import { completeDummyTodo, generateDummyTurn } from './traces';
import { DummyOfficeBridge, DummyOfficeConnect } from './office';
import { HookEventFactory } from '../base/factories';
import type { HookEvent } from '../base/types';
import { CANCELLED_EXIT_CODE, waitUntil } from '../base/cancel';

/** File (under `<root>/.autodev/`) where every cancelled dummy turn is recorded,
 *  one JSON line each: {ts, session_id, mode, ticks, elapsed_ms}. */
export const DUMMY_CANCEL_LOG = 'dummy-cancelled.jsonl';

/** A long-running dummy turn in flight (see parseDummyLongMarker). */
interface RunningDummyTurn {
  mode: DummyLongCommand['mode'];
  /** End the turn now; no-op once ended. */
  finish(how: 'completed' | 'cancelled' | 'closed'): void;
  /** Resolves once the turn has ended (exit file written, idle). */
  done: Promise<void>;
}

export class DummyProvider extends ProviderManager {
  readonly id: ProviderId = 'dummy';
  readonly label = 'Dummy Agent';
  readonly kind: ProviderKind = 'sdk';
  readonly family = 'dummy';
  readonly events = new DummyProviderEvents();
  readonly models = new DummyProviderModels();
  readonly sessions = new DummyProviderSessions();
  readonly state = new DummyProviderState();
  readonly normalizer = new DummyProviderNormalizer();
  readonly usage = new DummyProviderUsage();

  /** Optional office WS bridge — tests (and office runs) can attach one. */
  readonly office = new DummyOfficeBridge();

  /** Long-running turns in flight, by root (at most one per root). */
  private readonly _running = new Map<string, RunningDummyTurn>();
  /** How many times cancel() was called (any root) — test observability. */
  cancelCalls = 0;

  /** True while a long-running ([dummy:hang|sleep|stubborn]) turn is in flight. */
  isTurnRunning(root: string): boolean { return this._running.has(root); }

  /**
   * IProvider.cancel: end the in-flight long turn as CANCELLED (exit file
   * CANCELLED_EXIT_CODE, Stop{stop_reason:'cancelled'}, a line in
   * `.autodev/dummy-cancelled.jsonl`) and resolve true once it has stopped.
   * True when nothing is in flight. A `[dummy:stubborn]` turn ignores the cancel
   * and resolves false (exercises the loop's fallback path). Never throws.
   */
  async cancel(root: string, log: Logger): Promise<boolean> {
    this.cancelCalls++;
    try {
      const t = this._running.get(root);
      if (!t) { return true; }
      if (t.mode === 'stubborn') {
        log('Dummy: stubborn turn — ignoring cancel');
        return await waitUntil(() => !this._running.has(root), 200);
      }
      t.finish('cancelled');
      await t.done;
      log('Dummy: turn cancelled');
      return true;
    } catch {
      return false;
    }
  }

  override close(root: string, log: Logger): void {
    this._running.get(root)?.finish('closed');
    super.close(root, log);
  }

  connectOffice(opts: DummyOfficeConnect): void {
    this.office.connect(opts);
  }

  async dispatch(req: DispatchRequest, ctx: { log: Logger; showOutput?: () => void }): Promise<DispatchOutcome> {
    ctx.showOutput?.();
    this.state.markBusy(req.root);
    try {
      fs.writeFileSync(req.stdoutFile, '', 'utf8');
      fs.writeFileSync(req.exitFile, '', 'utf8');
    } catch { /* ignore */ }

    let prompt = '';
    try { prompt = fs.readFileSync(req.combinedFile, 'utf8'); }
    catch {
      try { prompt = fs.readFileSync(req.messageFile, 'utf8'); } catch { prompt = ''; }
    }

    const userText = extractUserText(prompt);
    const cmd = parseDummyCommand(userText);
    const long = parseDummyLongMarker(prompt);
    ctx.log(`Dummy: handling command "${long ? long.mode : cmd.kind}" (${userText.length} chars)`);

    let sessionId = req.resolvedSessionId;
    if (!sessionId) {
      sessionId = (await this.sessions.resolveLatest(req.root)) ?? this.sessions.create(req.root, req.settings.sessionName || 'dummy-session').id;
    }

    if (long) {
      this._startLongTurn(req, ctx.log, long, sessionId);
      return {}; // in flight: isBusy() stays true until it ends or is cancelled
    }

    const turn = generateDummyTurn(req.root, cmd, sessionId);
    for (const ev of turn.events) {
      this.events.append(req.root, ev);
      if (this.office.isConnected) { this.office.sendHookEvent(ev); }
    }
    this.sessions.appendMessages(req.root, sessionId, turn.transcript);

    try { fs.writeFileSync(req.stdoutFile, turn.stdout, 'utf8'); } catch { /* ignore */ }
    // Before the exit file: the loop decides "done" vs "remind" from TODO.md
    // the moment it sees the exit. A still-open line costs a whole reminder turn.
    try { completeDummyTodo(req.root, prompt); } catch { /* ignore */ }
    try { fs.writeFileSync(req.exitFile, '0\n', 'utf8'); } catch { /* ignore */ }
    this.state.markIdle(req.root);
    ctx.log(`Dummy: turn complete (${turn.events.length} hook events)`);
    return {};
  }

  /** Run a long turn in the background: ticks to stdout every 50 ms until it
   *  completes (sleep/stubborn/hang cap) or is cancelled. */
  private _startLongTurn(req: DispatchRequest, log: Logger, long: DummyLongCommand, sessionId: string): void {
    const root = req.root;
    this._running.get(root)?.finish('closed'); // never two turns on one root
    const factory = HookEventFactory.make({ cwd: root, sessionId, provider: 'dummy' });
    const emit = (ev: HookEvent): void => {
      this.events.append(root, ev);
      if (this.office.isConnected) { this.office.sendHookEvent(ev); }
    };
    const callId = `call-dummy-${long.mode}-${Date.now().toString(36)}`;
    const input = { command: `dummy ${long.mode} ${long.ms}` };
    emit(factory.sessionStart());
    emit(factory.userPromptSubmit(`[dummy:${long.mode} ${long.ms}]`));
    emit(factory.toolStart('Bash', input, callId));
    const startedAt = Date.now();
    let ticks = 0;
    let ended = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const ticker = setInterval(() => {
      ticks++;
      try { fs.appendFileSync(req.stdoutFile, `tick ${ticks}\n`, 'utf8'); } catch { /* ignore */ }
      this.state.markBusy(root); // keeps lastActivity fresh, like a streaming agent
    }, 50);
    ticker.unref?.();
    const finish = (how: 'completed' | 'cancelled' | 'closed'): void => {
      if (ended) { return; }
      ended = true;
      clearInterval(ticker);
      clearTimeout(cap);
      if (this._running.get(root) === turn) { this._running.delete(root); }
      if (how === 'completed') {
        emit(factory.toolEnd('Bash', { ...input, output: `ran ${ticks} ticks` }, callId));
        emit(factory.stop());
        emit(factory.sessionEnd('completed'));
        try { fs.appendFileSync(req.stdoutFile, `[dummy: ${long.mode} turn complete]\n`, 'utf8'); } catch { /* ignore */ }
        // Same as a short turn: tick the named TODO line before the exit file,
        // so the loop does not send a "mark TODO" reminder after a finished sleep.
        try { completeDummyTodo(root, fs.readFileSync(req.combinedFile, 'utf8')); } catch { /* ignore */ }
        try { fs.writeFileSync(req.exitFile, '0\n', 'utf8'); } catch { /* ignore */ }
      } else if (how === 'cancelled') {
        emit(factory.toolEnd('Bash', { ...input, output: '[cancelled]' }, callId, true));
        emit({ ...factory.stop(), stop_reason: 'cancelled' });
        emit(factory.sessionEnd('cancelled'));
        try { fs.appendFileSync(req.stdoutFile, '[dummy: turn cancelled]\n', 'utf8'); } catch { /* ignore */ }
        try {
          const dir = path.join(root, '.autodev');
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(path.join(dir, DUMMY_CANCEL_LOG), JSON.stringify({
            ts: new Date().toISOString(), session_id: sessionId, mode: long.mode, ticks, elapsed_ms: Date.now() - startedAt,
          }) + '\n', 'utf8');
        } catch { /* ignore */ }
        try { fs.writeFileSync(req.exitFile, `${CANCELLED_EXIT_CODE}\n`, 'utf8'); } catch { /* ignore */ }
      }
      this.state.markIdle(root);
      log(`Dummy: ${long.mode} turn ${how} after ${ticks} ticks`);
      resolveDone();
    };
    const cap = setTimeout(() => finish('completed'), long.ms);
    cap.unref?.();
    const turn: RunningDummyTurn = { mode: long.mode, finish, done };
    this._running.set(root, turn);
  }
}

/** Singleton used by the default registry — tests can reach `.office`. */
export const dummyProvider = new DummyProvider();
