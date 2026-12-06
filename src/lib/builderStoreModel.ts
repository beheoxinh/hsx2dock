/**
 * Pure state transitions of the Builder live store: merging progress into a
 * run's steps, capping logs, and choosing what to forget. The store in
 * `builderStore.ts` owns the state and the listeners; this file owns the rules.
 */
import type { BuildLogLine, BuildRun, BuildStepState } from "../types";

/** Log lines kept per run in memory; the oldest fall off first. */
export const MAX_RUN_LOG_LINES = 5000;
/** Finished runs keep their steps and logs this long unless they are open. */
export const DETAIL_GRACE_MS = 10 * 60_000;
/** Run summaries kept in memory; the oldest finished ones go first. */
export const MAX_STORED_RUNS = 200;

/** Merges changed steps by id into `current`, keeping first-appearance order. */
export function mergeSteps(current: readonly BuildStepState[], incoming: readonly BuildStepState[]): BuildStepState[] {
  if (incoming.length === 0) return current as BuildStepState[];
  const byId = new Map<string, BuildStepState>();
  for (const s of current) byId.set(s.id, s);
  for (const s of incoming) byId.set(s.id, s);
  return [...byId.values()].sort((a, b) => a.index - b.index);
}

/** Appends new log lines and drops the oldest beyond `cap`. Returns `current` when nothing is new. */
export function appendLogs(
  current: readonly BuildLogLine[],
  incoming: readonly BuildLogLine[],
  cap: number = MAX_RUN_LOG_LINES
): BuildLogLine[] {
  if (incoming.length === 0) return current as BuildLogLine[];
  const all = current.length + incoming.length > cap
    ? [...current, ...incoming].slice(-cap)
    : [...current, ...incoming];
  return all;
}

export function isFinished(run: BuildRun): boolean {
  return run.status !== "queued" && run.status !== "running";
}

/**
 * Run ids whose step and log data can be dropped: finished more than the grace
 * period ago and not open in a view right now.
 */
export function detailsToPrune(
  runs: readonly BuildRun[],
  detailIds: readonly string[],
  viewing: ReadonlySet<string>,
  nowMs: number,
  graceMs: number = DETAIL_GRACE_MS
): string[] {
  const finishedAt = new Map<string, number>();
  for (const r of runs) {
    if (isFinished(r)) finishedAt.set(r.id, r.finished_at ?? r.queued_at);
  }
  return detailIds.filter((id) => {
    if (viewing.has(id)) return false;
    const at = finishedAt.get(id);
    // A run that is not in the summary list (or still active) keeps its data.
    return at !== undefined && nowMs - at > graceMs;
  });
}

/**
 * Run ids to forget so the summary map stays within `max`. Only finished runs
 * that are not currently being viewed are dropped, oldest first; active runs
 * are never removed.
 */
export function runsToEvict(
  runs: readonly BuildRun[],
  max: number = MAX_STORED_RUNS,
  viewing: ReadonlySet<string> = new Set()
): string[] {
  const excess = runs.length - max;
  if (excess <= 0) return [];
  return runs
    .filter((r) => isFinished(r) && !viewing.has(r.id))
    .sort((a, b) => a.queued_at - b.queued_at)
    .slice(0, excess)
    .map((r) => r.id);
}

/** The most recently finished run, or null when none has finished. */
export function latestFinished(runs: readonly BuildRun[]): BuildRun | null {
  let best: BuildRun | null = null;
  for (const r of runs) {
    if (!isFinished(r)) continue;
    const at = r.finished_at ?? r.queued_at;
    if (!best || at > (best.finished_at ?? best.queued_at)) best = r;
  }
  return best;
}

/**
 * Sidebar badge: a count of active runs wins; otherwise a red dot when the
 * latest finished run failed after the user last opened Builder (`seenAt`, ms).
 */
export function sidebarBadge(
  runs: readonly BuildRun[],
  seenAt: number
): { kind: "count"; count: number } | { kind: "dot" } | null {
  const active = runs.reduce((n, r) => (r.status === "queued" || r.status === "running" ? n + 1 : n), 0);
  if (active > 0) return { kind: "count", count: active };
  const last = latestFinished(runs);
  if (last && last.status === "failed" && (last.finished_at ?? last.queued_at) > seenAt) return { kind: "dot" };
  return null;
}
