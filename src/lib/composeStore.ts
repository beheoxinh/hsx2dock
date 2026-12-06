/**
 * Shared store for Compose operations (`ops`), ref-counted per-project `busy`
 * state, and ref-counted Tauri event listeners (`compose-progress`,
 * `compose-watch-ended`).
 *
 * Unifies operations started from ComposePage and from inside ComposeDrawer
 * (pull, build, volume backup/restore) into one queue displayed by
 * ComposeProgressPanel.
 */
import { useSyncExternalStore } from "react";
import { disposeListener, events } from "./api";
import { appendOpLines, type OpLine } from "./composeOpLines";
import { newOpId } from "./composeProject";
import type { ComposeOp } from "../components/compose/ComposeProgressPanel";
import type { ComposeWatchEnded } from "../types";

/** Operations kept in the progress panel; running ones are never dropped. */
export const MAX_COMPOSE_OPS = 20;

export interface ComposeStoreSnapshot {
  ops: ComposeOp[];
  busyCounts: Record<string, number>;
}

export type ComposeRunResult<T> = { ok: true; value: T } | { ok: false; error: string };

let snapshot: ComposeStoreSnapshot = {
  ops: [],
  busyCounts: {},
};

const listeners = new Set<() => void>();
const watchEndedListeners = new Set<(e: ComposeWatchEnded) => void>();

/** Ref-counted Tauri event listener state. */
let listenerRefs = 0;
let offProgress: (() => void) | null = null;
let offWatchEnded: (() => void) | null = null;
let pendingLines: OpLine[] = [];
let lineFrame = 0;

const nextFrame: (cb: () => void) => number =
  typeof requestAnimationFrame === "function"
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16) as unknown as number;

const cancelFrame: (id: number) => void =
  typeof cancelAnimationFrame === "function"
    ? (id) => cancelAnimationFrame(id)
    : (id) => clearTimeout(id);

function emit(patch: Partial<ComposeStoreSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

function pushOp(prev: ComposeOp[], op: ComposeOp): ComposeOp[] {
  const extra = prev.length + 1 - MAX_COMPOSE_OPS;
  const kept = extra > 0 ? prev.filter((o, i) => i >= extra || o.status === "running") : prev;
  return [...kept, op];
}

function flushLines(): void {
  lineFrame = 0;
  const batch = pendingLines;
  pendingLines = [];
  if (batch.length === 0) return;
  const nextOps = appendOpLines(snapshot.ops, batch);
  if (nextOps !== snapshot.ops) {
    emit({ ops: nextOps });
  }
}

function queueLine(opId: string, line: string): void {
  pendingLines.push({ opId, line });
  if (!lineFrame) {
    lineFrame = nextFrame(flushLines);
  }
}

function attachListeners(): void {
  if (offProgress || offWatchEnded) return;
  offProgress = disposeListener(
    events.onComposeProgress(({ op_id, line }) => {
      queueLine(op_id, line);
    })
  );
  offWatchEnded = disposeListener(
    events.onComposeWatchEnded((e) => {
      if (snapshot.ops.some((o) => o.id === e.op_id)) {
        const failed = e.code !== null && e.code !== 0;
        const ops = snapshot.ops.map((o) =>
          o.id === e.op_id
            ? {
                ...o,
                status: failed ? ("error" as const) : ("ok" as const),
                error: failed ? `Watch exited with code ${e.code}` : undefined,
                finished: Date.now(),
              }
            : o
        );
        emit({ ops });
      }
      for (const cb of watchEndedListeners) cb(e);
    })
  );
}

function detachListeners(): void {
  if (lineFrame) {
    cancelFrame(lineFrame);
    lineFrame = 0;
  }
  pendingLines = [];
  if (offProgress) {
    offProgress();
    offProgress = null;
  }
  if (offWatchEnded) {
    offWatchEnded();
    offWatchEnded = null;
  }
}

export function retainComposeListeners(): () => void {
  listenerRefs += 1;
  if (listenerRefs === 1) attachListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    listenerRefs = Math.max(0, listenerRefs - 1);
    if (listenerRefs === 0) detachListeners();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const release = retainComposeListeners();
  return () => {
    listeners.delete(listener);
    release();
  };
}

export function getComposeStore(): ComposeStoreSnapshot {
  return snapshot;
}

export function useComposeStore<T>(selector: (s: ComposeStoreSnapshot) => T): T {
  return useSyncExternalStore(subscribe, () => selector(snapshot));
}

export function isProjectBusy(busyCounts: Record<string, number>, project: string): boolean {
  return (busyCounts[project] ?? 0) > 0;
}

export function subscribeComposeWatchEnded(cb: (e: ComposeWatchEnded) => void): () => void {
  watchEndedListeners.add(cb);
  return () => watchEndedListeners.delete(cb);
}

function incBusy(project: string): void {
  const count = (snapshot.busyCounts[project] ?? 0) + 1;
  emit({ busyCounts: { ...snapshot.busyCounts, [project]: count } });
}

function decBusy(project: string): void {
  const prev = snapshot.busyCounts[project] ?? 0;
  if (prev <= 0) return;
  const next = { ...snapshot.busyCounts };
  if (prev === 1) delete next[project];
  else next[project] = prev - 1;
  emit({ busyCounts: next });
}

/**
 * Runs a Compose or volume operation: increments the project's ref-counted
 * busy counter, records it in the unified op list (progress lines stream
 * into ComposeProgressPanel), and decrements busy on settlement.
 */
export async function runComposeOp<T>(
  project: string,
  title: string,
  fn: (opId: string) => Promise<T>
): Promise<ComposeRunResult<T>> {
  const id = newOpId();
  const nextOps = pushOp(snapshot.ops, {
    id,
    project,
    title,
    status: "running",
    lines: [],
    started: Date.now(),
  });
  const count = (snapshot.busyCounts[project] ?? 0) + 1;
  emit({
    ops: nextOps,
    busyCounts: { ...snapshot.busyCounts, [project]: count },
  });
  try {
    const value = await fn(id);
    if (snapshot.ops.some((o) => o.id === id)) {
      emit({
        ops: snapshot.ops.map((o) =>
          o.id === id ? { ...o, status: "ok", finished: Date.now() } : o
        ),
      });
    }
    return { ok: true, value };
  } catch (e) {
    const error = String(e);
    if (snapshot.ops.some((o) => o.id === id)) {
      emit({
        ops: snapshot.ops.map((o) =>
          o.id === id ? { ...o, status: "error", error, finished: Date.now() } : o
        ),
      });
    }
    return { ok: false, error };
  } finally {
    decBusy(project);
  }
}

/** Starts a long-lived `compose watch` op entry (does not mark the project busy). */
export function beginWatchOp(project: string, title: string): string {
  const id = newOpId();
  emit({
    ops: pushOp(snapshot.ops, {
      id,
      project,
      title,
      status: "running",
      lines: [],
      started: Date.now(),
    }),
  });
  return id;
}

export function failComposeOp(id: string, error: string): void {
  if (!snapshot.ops.some((o) => o.id === id)) return;
  emit({
    ops: snapshot.ops.map((o) =>
      o.id === id ? { ...o, status: "error", error, finished: Date.now() } : o
    ),
  });
}

export function dismissComposeOp(id: string): void {
  if (!snapshot.ops.some((o) => o.id === id)) return;
  emit({ ops: snapshot.ops.filter((o) => o.id !== id) });
}

export function clearFinishedComposeOps(): void {
  if (snapshot.ops.every((o) => o.status === "running")) return;
  emit({ ops: snapshot.ops.filter((o) => o.status === "running") });
}

// ---------------------------------------------------------------------------
// Unsaved editor drafts preserved across accidental unmounts
// ---------------------------------------------------------------------------

export interface SavedEditorDraft {
  draft: string;
  original: string | null;
}

const savedDrafts = new Map<string, SavedEditorDraft>();

export function saveEditorDraft(key: string, draft: string, original: string | null): void {
  savedDrafts.set(key, { draft, original });
}

export function takeEditorDraft(key: string): SavedEditorDraft | null {
  const entry = savedDrafts.get(key) ?? null;
  if (entry) savedDrafts.delete(key);
  return entry;
}

export function clearEditorDraft(key: string): void {
  savedDrafts.delete(key);
}

export function clearProjectEditorDrafts(projectPath: string, overridePath?: string): void {
  for (const key of [...savedDrafts.keys()]) {
    if (
      key === `config:${projectPath}` ||
      (overridePath && key === `config:${overridePath}`) ||
      key.startsWith(`env:${projectPath}|`)
    ) {
      savedDrafts.delete(key);
    }
  }
}

/** Exposed for testing/diagnostics to avoid unused-helper warnings. */
export { incBusy as _incBusyForTest, decBusy as _decBusyForTest };
