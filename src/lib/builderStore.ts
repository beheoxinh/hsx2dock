/**
 * App-wide store for the Builder tab: build projects, run summaries, the
 * live steps and logs of runs, and the sidebar badge state.
 *
 * It lives outside React so a build keeps streaming while the Builder page
 * is unmounted, and so the badge and finish toasts work from any page. The
 * listeners are registered once (`startBuilderSync`); progress is folded in
 * once per animation frame so a chatty build does not re-render per line.
 */
import { useMemo, useSyncExternalStore } from "react";
import { api, events } from "./api";
import {
  MAX_RUN_LOG_LINES,
  MAX_STORED_RUNS,
  appendLogs,
  detailsToPrune,
  isFinished,
  mergeSteps,
  runsToEvict,
  sidebarBadge,
} from "./builderStoreModel";
import type {
  BuildLogLine,
  BuildProject,
  BuildRun,
  BuildStepState,
  BuilderProgressPayload,
  BuilderStatus,
} from "../types";

/** Steps and logs of one run, as the drawer renders them. */
export interface RunData {
  steps: BuildStepState[];
  logs: BuildLogLine[];
  /** Incremented whenever `logs` changes, for incremental terminal append. */
  logSeq: number;
  /** True once a snapshot or a progress event has been applied. */
  loaded: boolean;
}

export interface BuilderState {
  status: BuilderStatus | null;
  projects: BuildProject[];
  projectsLoaded: boolean;
  /** Run summaries by id (active and finished). */
  runs: Record<string, BuildRun>;
  /** Live detail by run id; pruned for finished runs nobody is viewing. */
  data: Record<string, RunData>;
  /** When the user last opened Builder (ms); a later failure shows the badge. */
  seenAt: number;
  /** Set by "New build project" on another page; consumed once by the Builder page. */
  newProjectRequested: boolean;
}

const SEEN_KEY = "builder.seenAt";

function readSeenAt(): number {
  try {
    const n = Number(localStorage.getItem(SEEN_KEY));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

let state: BuilderState = {
  status: null,
  projects: [],
  projectsLoaded: false,
  runs: {},
  data: {},
  seenAt: readSeenAt(),
  newProjectRequested: false,
};

const listeners = new Set<() => void>();
const finishListeners = new Set<(run: BuildRun) => void>();
/** Runs open in a view right now (ref-counted); their detail is never pruned. */
const viewing = new Map<string, number>();

function setState(patch: Partial<BuilderState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  startBuilderSync();
  return () => listeners.delete(listener);
}

/** Reads a slice of the store. Selectors must return stored references, not new objects. */
export function useBuilderSelector<T>(selector: (s: BuilderState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export function getBuilderState(): BuilderState {
  return state;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

function upsertRun(run: BuildRun): void {
  const runs = { ...state.runs, [run.id]: run };
  let data = state.data;
  const all = Object.values(runs);
  if (all.length > MAX_STORED_RUNS) {
    for (const id of runsToEvict(all, MAX_STORED_RUNS, new Set(viewing.keys()))) {
      delete runs[id];
      if (data[id]) {
        if (data === state.data) data = { ...state.data };
        delete data[id];
      }
    }
  }
  setState({ runs, data });
}

/** Drops steps and logs of finished runs that are past the grace period and not open. */
function pruneDetails(now: number = Date.now()): void {
  const ids = detailsToPrune(Object.values(state.runs), Object.keys(state.data), new Set(viewing.keys()), now);
  if (ids.length === 0) return;
  const data = { ...state.data };
  for (const id of ids) delete data[id];
  setState({ data });
}

function onRunEvent(run: BuildRun): void {
  const prev = state.runs[run.id];
  upsertRun(run);
  if (isFinished(run) && (!prev || !isFinished(prev))) {
    pruneDetails();
    finishListeners.forEach((l) => l(run));
  }
}

// ---------------------------------------------------------------------------
// Progress (batched per animation frame)
// ---------------------------------------------------------------------------

let pendingProgress: BuilderProgressPayload[] = [];
let progressTimer = 0;
let progressUsesRaf = false;

function scheduleProgressFlush(): void {
  if (progressTimer) return;
  const hidden = typeof document !== "undefined" && document.hidden;
  if (!hidden && typeof requestAnimationFrame === "function") {
    progressUsesRaf = true;
    progressTimer = requestAnimationFrame(flushProgress);
  } else {
    progressUsesRaf = false;
    progressTimer = setTimeout(flushProgress, 100) as unknown as number;
  }
}

function flushProgress(): void {
  progressTimer = 0;
  progressUsesRaf = false;
  const batch = pendingProgress;
  pendingProgress = [];
  if (batch.length === 0) return;
  const data = { ...state.data };
  for (const p of batch) {
    const cur = data[p.run_id] ?? { steps: [], logs: [], logSeq: 0, loaded: false };
    const nextLogs = appendLogs(cur.logs, p.logs, MAX_RUN_LOG_LINES);
    const logsChanged = nextLogs !== cur.logs;
    data[p.run_id] = {
      steps: mergeSteps(cur.steps, p.steps),
      logs: nextLogs,
      logSeq: logsChanged ? cur.logSeq + 1 : cur.logSeq,
      loaded: true,
    };
  }
  setState({ data });
}

function onProgressEvent(p: BuilderProgressPayload): void {
  pendingProgress.push(p);
  scheduleProgressFlush();
}

/**
 * Fills a run's steps and logs from the backend snapshot. Live data that
 * arrived meanwhile is kept for steps; logs preserve live data once at the
 * line cap or when live progress outpaced the fetched snapshot.
 */
export async function loadRunDetail(runId: string): Promise<void> {
  const seqBefore = state.data[runId]?.logSeq ?? 0;
  try {
    const d = await api.builderRunDetail(runId);
    const cur = state.data[runId];
    const curRun = state.runs[d.run.id];
    const nextRun = !curRun || isFinished(d.run) || !isFinished(curRun) ? d.run : curRun;
    const steps = cur ? mergeSteps(d.steps, cur.steps) : d.steps;
    const keepCurLogs =
      cur !== undefined &&
      (cur.logs.length >= MAX_RUN_LOG_LINES ||
        cur.logs.length > d.logs.length ||
        (cur.logSeq !== seqBefore && cur.logs.length >= d.logs.length));
    const logs = (keepCurLogs ? cur.logs : d.logs).slice(-MAX_RUN_LOG_LINES);
    const logSeq = keepCurLogs
      ? cur.logSeq
      : (cur?.logSeq ?? 0) + (logs.length > 0 || (cur?.logs.length ?? 0) > 0 ? 1 : 0);
    setState({
      runs: { ...state.runs, [d.run.id]: nextRun },
      data: { ...state.data, [runId]: { steps, logs, logSeq, loaded: true } },
    });
  } catch {
    /* the run may have been deleted meanwhile; the view shows what it has */
  }
}

/** Keeps a run's detail alive while a view shows it. Returns the release function. */
export function holdRun(runId: string): () => void {
  viewing.set(runId, (viewing.get(runId) ?? 0) + 1);
  return () => {
    const n = (viewing.get(runId) ?? 1) - 1;
    if (n > 0) viewing.set(runId, n);
    else viewing.delete(runId);
    pruneDetails();
  };
}

// ---------------------------------------------------------------------------
// Projects, status, badge
// ---------------------------------------------------------------------------

export async function refreshProjects(): Promise<void> {
  try {
    const projects = await api.builderListProjects();
    setState({ projects, projectsLoaded: true });
  } finally {
    if (!state.projectsLoaded) setState({ projectsLoaded: true });
  }
}

/** Reads buildx status and the active runs the backend already holds. */
export async function refreshStatus(): Promise<BuilderStatus> {
  const status = await api.builderStatus();
  const runs = { ...state.runs };
  for (const r of status.active) {
    const cur = runs[r.id];
    if (!cur || !isFinished(cur)) runs[r.id] = r;
  }
  setState({ status, runs });
  return status;
}

export async function setMaxParallel(value: number): Promise<void> {
  const applied = await api.builderSetMaxParallel(value);
  if (state.status) setState({ status: { ...state.status, max_parallel: applied } });
}

/**
 * Loads the run list (all projects) into the summaries, so the cards show the
 * last result and the badge sees failures from before this session. A finished
 * summary is never replaced by an older active one from a late response.
 */
export async function refreshRuns(limit: number = MAX_STORED_RUNS): Promise<void> {
  const list = await api.builderListRuns(null, limit);
  const runs = { ...state.runs };
  for (const r of list) {
    const cur = runs[r.id];
    if (!cur || isFinished(r) || !isFinished(cur)) runs[r.id] = r;
  }
  setState({ runs });
}

/** Records a run returned by a command (`builder_start`) before its events arrive. */
export function applyRunSnapshot(run: BuildRun): void {
  upsertRun(run);
}

/** Removes runs from the store (history deleted). Their live data goes too. */
export function forgetRuns(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const runs = { ...state.runs };
  const data = { ...state.data };
  for (const id of ids) {
    delete runs[id];
    delete data[id];
  }
  setState({ runs, data });
}

/** Opens Builder: the badge's "seen" mark moves to now. */
export function markBuilderSeen(): void {
  const seenAt = Date.now();
  try {
    localStorage.setItem(SEEN_KEY, String(seenAt));
  } catch {
    /* storage blocked: the badge simply returns after a restart */
  }
  setState({ seenAt });
}

/** Asks Builder to open its "New build project" dialog on its next mount. */
export function requestNewProject(): void {
  setState({ newProjectRequested: true });
}

/** True once per request: the Builder page calls it on mount. */
export function takeNewProjectRequest(): boolean {
  if (!state.newProjectRequested) return false;
  setState({ newProjectRequested: false });
  return true;
}

/** Called once per finished run that was seen going from active to done. */
export function subscribeBuilderFinished(cb: (run: BuildRun) => void): () => void {
  finishListeners.add(cb);
  startBuilderSync();
  return () => finishListeners.delete(cb);
}

/** Sidebar badge for Builder: active count, or a red dot after an unseen failure. */
export function useBuilderBadge() {
  const runs = useBuilderSelector((s) => s.runs);
  const seenAt = useBuilderSelector((s) => s.seenAt);
  return useMemo(() => sidebarBadge(Object.values(runs), seenAt), [runs, seenAt]);
}

// ---------------------------------------------------------------------------
// Listener registration (once per app)
// ---------------------------------------------------------------------------

let syncStarted = false;

/**
 * Subscribes to the backend events once. Safe to call repeatedly. Without a
 * Tauri bridge (plain browser, tests) the listeners simply never attach.
 */
export function startBuilderSync(): void {
  if (syncStarted) return;
  syncStarted = true;
  const ignore = () => {};
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && progressTimer && progressUsesRaf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(progressTimer);
        progressTimer = 0;
        progressUsesRaf = false;
        flushProgress();
      }
    });
  }
  events.onBuilderRun(onRunEvent).catch(ignore);
  events.onBuilderProgress(onProgressEvent).catch(ignore);
  events
    .onBuilderProjectsChanged(() => {
      void refreshProjects().catch(ignore);
      void refreshStatus().catch(ignore);
    })
    .catch(ignore);
}
