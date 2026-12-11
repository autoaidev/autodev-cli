// ---------------------------------------------------------------------------
// Task tombstones — the durable record of CANCELLED task ids
// (docs/HARNESS-API-PLAN.md §3.4 "cancel (queued)", §3.5, §6 "Tombstones").
//
// A cancelled task's TODO.md line is rewritten to `- [x] <date> [id] text
// (cancelled)`. A provider that rewrites TODO.md itself (grok) can restore the old
// `[ ]` line from its own copy; the loop then sees the tombstone, re-applies the
// cancellation and never dispatches the task. Persisted to
// `.autodev/harness/tombstones.json` (atomic tmp → rename) so a restart keeps
// honouring cancels. Capped (FIFO evict) — the plan's 2000.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';

export const TOMBSTONES_FILE = path.join('.autodev', 'harness', 'tombstones.json');
export const MAX_TOMBSTONES = 2000;

export interface TaskTombstone {
  id: string;
  /** cancelled_by_client | cancelled_by_office | … (free text, short). */
  reason: string;
  /** ISO time the cancel was recorded. */
  at: string;
}

export class TaskTombstones {
  private readonly _byId = new Map<string, TaskTombstone>();
  private _file: string | null = null;

  constructor(private readonly _cap: number = MAX_TOMBSTONES) {}

  /** Bind to a workspace root and load its persisted tombstones (replaces memory). */
  load(root: string | undefined): void {
    this._byId.clear();
    this._file = root ? path.join(root, TOMBSTONES_FILE) : null;
    if (!this._file) { return; }
    try {
      const raw = JSON.parse(fs.readFileSync(this._file, 'utf8')) as unknown;
      const list = Array.isArray(raw) ? raw : [];
      for (const t of list) {
        const o = t as Partial<TaskTombstone>;
        if (o && typeof o.id === 'string' && o.id) {
          this._byId.set(o.id, { id: o.id, reason: String(o.reason ?? 'cancelled'), at: String(o.at ?? '') });
        }
      }
      this._trim();
    } catch { /* absent / corrupt → start empty */ }
  }

  has(id: string | undefined): boolean { return !!id && this._byId.has(id); }
  get(id: string): TaskTombstone | undefined { return this._byId.get(id); }
  get size(): number { return this._byId.size; }
  list(): TaskTombstone[] { return [...this._byId.values()]; }

  add(id: string, reason: string): void {
    if (!id) { return; }
    this._byId.delete(id); // re-insert → newest
    this._byId.set(id, { id, reason, at: new Date().toISOString() });
    this._trim();
    this._save();
  }

  remove(id: string): void {
    if (this._byId.delete(id)) { this._save(); }
  }

  /**
   * Drop every tombstone whose id `keep` rejects (A6: ids no longer present in
   * TODO.md — the cancelled line was archived / deleted — so a re-added task with
   * the same id is not silently re-cancelled). One save. Returns how many went.
   */
  prune(keep: (id: string) => boolean): number {
    let n = 0;
    for (const id of [...this._byId.keys()]) {
      if (!keep(id)) { this._byId.delete(id); n++; }
    }
    if (n) { this._save(); }
    return n;
  }

  private _trim(): void {
    while (this._byId.size > this._cap) {
      const oldest = this._byId.keys().next().value as string | undefined;
      if (oldest === undefined) { break; }
      this._byId.delete(oldest);
    }
  }

  private _save(): void {
    if (!this._file) { return; }
    try {
      fs.mkdirSync(path.dirname(this._file), { recursive: true });
      const tmp = `${this._file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.list()), 'utf8');
      fs.renameSync(tmp, this._file);
    } catch { /* best-effort: memory still honours the cancel this run */ }
  }
}
