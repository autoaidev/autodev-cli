import { appendTask, appendTaskIfAbsent, resetToTodo, resetAllInProgress, markDone, markInProgress, Task,
    insertTaskAtHead, markCancelled, moveTaskToFailed, assignTaskId, requeueUncheckedTerminalLines, RequeuedLine, RequeueOptions,
    requeueFailedTask, FailedTaskLine } from './todo';

/**
 * Serialises all mutating TODO.md operations so concurrent callers
 * (email poller, webhook poller, discord poller, sidebar "Add task", task loop)
 * never overwrite each other's changes.
 *
 * Each write operation is queued per file path and executes only after all
 * previously enqueued operations for that path have settled (resolved or
 * rejected).  The queue is purely in-process — it does not use file locks,
 * which is sufficient because all writes originate from within this extension.
 */
class TodoWriteManager {
    private readonly _tails = new Map<string, Promise<unknown>>();

    private _enqueue<T>(filePath: string, op: () => T): Promise<T> {
        const tail = this._tails.get(filePath) ?? Promise.resolve();
        // Use two-arg .then so the queue keeps draining even if a prior op threw.
        const result: Promise<T> = (tail as Promise<void>).then(() => op(), () => op());
        // Store a never-rejecting tail so subsequent ops always get a chance to run.
        this._tails.set(filePath, result.then(() => undefined, () => undefined));
        return result;
    }

    /** Append a new task to the Todo section and return its generated task ID. */
    append(filePath: string, text: string, id?: string): Promise<string> {
        return this._enqueue(filePath, () => appendTask(filePath, text, id));
    }

    /**
     * Idempotent-by-id append: append the task only if no line with this id is
     * already present in the file. The presence check + append run as a SINGLE
     * enqueued op, so two concurrent callers (the WS immediate write and the
     * verify-poller re-append) can never both write the same id — exactly one
     * line is ever produced. Returns the id.
     */
    appendIfAbsent(filePath: string, text: string, id: string): Promise<string> {
        return this._enqueue(filePath, () => appendTaskIfAbsent(filePath, text, id));
    }

    /** Reset a single [~] in-progress task back to [ ]. */
    resetToTodo(filePath: string, task: Task): Promise<void> {
        return this._enqueue(filePath, () => resetToTodo(filePath, task));
    }

    /** Reset ALL [~] in-progress tasks back to [ ]. */
    resetAllInProgress(filePath: string): Promise<void> {
        return this._enqueue(filePath, () => resetAllInProgress(filePath));
    }

    /** Mark a task as [x] done in TODO.md. */
    markDone(filePath: string, task: Task): Promise<void> {
        return this._enqueue(filePath, () => markDone(filePath, task));
    }

    /** Idempotent-by-id insert BEFORE the first `[ ]` line (`priority: high`). */
    insertAtHeadIfAbsent(filePath: string, text: string, id: string): Promise<string> {
        return this._enqueue(filePath, () => insertTaskAtHead(filePath, text, id));
    }

    /** Rewrite a task line to `- [x] <date> [id] text (cancelled)`. */
    markCancelled(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>): Promise<boolean> {
        return this._enqueue(filePath, () => markCancelled(filePath, task));
    }

    /** Move a task line into `## Failed` as `- [x] <date> [id] text (failed: reason)`. */
    moveToFailed(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>, reason: string): Promise<boolean> {
        return this._enqueue(filePath, () => moveTaskToFailed(filePath, task, reason));
    }

    /** Write a stable `[id]` into an id-less task line. */
    assignId(filePath: string, task: Pick<Task, 'id' | 'text' | 'line'>, id: string): Promise<boolean> {
        return this._enqueue(filePath, () => assignTaskId(filePath, task, id));
    }

    /** Re-queue cancelled / failed lines the user un-checked (todo.ts documents the rule). */
    requeueUnchecked(filePath: string, opts: RequeueOptions = {}): Promise<RequeuedLine[]> {
        return this._enqueue(filePath, () => requeueUncheckedTerminalLines(filePath, opts));
    }

    /** Put one `## Failed` line back in the queue as `[ ]` (outage re-queue). */
    requeueFailed(filePath: string, f: Pick<FailedTaskLine, 'id' | 'text'>): Promise<boolean> {
        return this._enqueue(filePath, () => requeueFailedTask(filePath, f));
    }

    /** Move a [ ] task to [~] in-progress (used to flag a provider hard-failure
     *  as blocked/needs-attention instead of falsely marking it [x] done). */
    markInProgress(filePath: string, task: Task): Promise<void> {
        return this._enqueue(filePath, () => markInProgress(filePath, task));
    }
}

/** Singleton — import this everywhere instead of calling todo.ts write functions directly. */
export const todoWriter = new TodoWriteManager();
