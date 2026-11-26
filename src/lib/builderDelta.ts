/**
 * Compares a build run with the previous successful run of the same project:
 * duration and image size deltas, shown as ↑/↓ in the history.
 */
import type { BuildRun } from "../types";

export interface RunDelta {
  /** The earlier successful run the comparison is made against. */
  previous: BuildRun | null;
  /** Current minus previous, ms. Null when either side is unknown. */
  durationMs: number | null;
  /** Current minus previous, bytes. Null when either side is unknown. */
  sizeBytes: number | null;
}

/** Newest succeeded run of the same project queued before `run`. */
export function previousSuccess(run: BuildRun, runs: readonly BuildRun[]): BuildRun | null {
  let best: BuildRun | null = null;
  for (const r of runs) {
    if (r.id === run.id || r.project_id !== run.project_id) continue;
    if (r.status !== "succeeded" || r.queued_at >= run.queued_at) continue;
    if (!best || r.queued_at > best.queued_at) best = r;
  }
  return best;
}

/** Delta of `run` against its previous successful run within `runs`. */
export function runDelta(run: BuildRun, runs: readonly BuildRun[]): RunDelta {
  const previous = previousSuccess(run, runs);
  if (!previous || run.status !== "succeeded") return { previous, durationMs: null, sizeBytes: null };
  const durationMs =
    run.duration_ms != null && previous.duration_ms != null ? run.duration_ms - previous.duration_ms : null;
  const sizeBytes =
    run.image_size != null && previous.image_size != null ? run.image_size - previous.image_size : null;
  return { previous, durationMs, sizeBytes };
}
