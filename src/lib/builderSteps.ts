/**
 * Pure helpers for the Builder step tree: grouping steps by stage, aggregate
 * status, durations and per-step log filtering. No React, no Tauri.
 */
import type { BuildLogLine, BuildRun, BuildStepState, BuildStepStatus } from "../types";

/** Key and label of the group that holds every internal step. */
export const INTERNAL_GROUP = "internal";

export interface StepGroup {
  key: string;
  label: string;
  internal: boolean;
  steps: BuildStepState[];
  /** Worst-first aggregate: error > running > waiting > done/cached. */
  status: BuildStepStatus;
}

/** Steps in the order they first appeared. Does not mutate the input. */
export function sortSteps(steps: readonly BuildStepState[]): BuildStepState[] {
  return [...steps].sort((a, b) => a.index - b.index);
}

/** Aggregate status of a list of steps (empty list = waiting). */
export function aggregateStatus(steps: readonly BuildStepState[]): BuildStepStatus {
  if (steps.some((s) => s.status === "error")) return "error";
  if (steps.some((s) => s.status === "running")) return "running";
  if (steps.length === 0 || steps.some((s) => s.status === "waiting")) return "waiting";
  return steps.every((s) => s.status === "cached") ? "cached" : "done";
}

/**
 * Groups steps by stage (`stage` from "[base 2/3]"). Internal steps (and any
 * step without a stage) go into one trailing "internal" group. Stage groups
 * keep the order of their first step.
 */
export function groupStepsByStage(steps: readonly BuildStepState[]): StepGroup[] {
  const stageGroups = new Map<string, BuildStepState[]>();
  const internal: BuildStepState[] = [];
  for (const step of sortSteps(steps)) {
    if (step.internal || !step.stage) {
      internal.push(step);
      continue;
    }
    const list = stageGroups.get(step.stage);
    if (list) list.push(step);
    else stageGroups.set(step.stage, [step]);
  }
  const groups: StepGroup[] = [...stageGroups.entries()].map(([stage, list]) => ({
    key: `stage:${stage}`,
    label: stage,
    internal: false,
    steps: list,
    status: aggregateStatus(list),
  }));
  if (internal.length > 0) {
    groups.push({
      key: INTERNAL_GROUP,
      label: INTERNAL_GROUP,
      internal: true,
      steps: internal,
      status: aggregateStatus(internal),
    });
  }
  return groups;
}

/** Id of the first failed step, or null. Used to auto-expand the failure. */
export function firstErrorStep(steps: readonly BuildStepState[]): BuildStepState | null {
  return sortSteps(steps).find((s) => s.status === "error") ?? null;
}

/** Milliseconds a step took; a running step counts up to `now`. */
export function stepDurationMs(step: BuildStepState, now: number): number | null {
  if (step.started_at == null) return null;
  const end = step.completed_at ?? (step.status === "running" ? now : null);
  return end == null ? null : Math.max(0, end - step.started_at);
}

/** Log lines that belong to one step (matched by step id). */
export function logsForStep(logs: readonly BuildLogLine[], stepId: string): BuildLogLine[] {
  return logs.filter((l) => l.step === stepId);
}

/** Steps that finished from cache. */
export function cachedStepCount(steps: readonly BuildStepState[]): number {
  return steps.reduce((n, s) => (s.status === "cached" ? n + 1 : n), 0);
}

/** Elapsed run time in ms: the recorded duration, or a live count while running. */
export function runElapsedMs(run: BuildRun, now: number): number | null {
  if (run.duration_ms != null) return run.duration_ms;
  if (run.started_at == null) return null;
  const end = run.finished_at ?? (run.status === "running" ? now : null);
  return end == null ? null : Math.max(0, end - run.started_at);
}

/** "850ms", "4.2s", "3m 04s", "1h 02m". */
export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const total = Math.floor(s);
  const m = Math.floor(total / 60);
  const rem = total % 60;
  if (m < 60) return `${m}m ${String(rem).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function isActiveStatus(status: BuildRun["status"]): boolean {
  return status === "queued" || status === "running";
}
