/**
 * Unit tests for the Builder live store rules: step merge, log cap, pruning,
 * eviction and the sidebar badge.
 * Run with: node --test src/lib/builderStoreModel.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DETAIL_GRACE_MS,
  appendLogs,
  detailsToPrune,
  latestFinished,
  mergeSteps,
  runsToEvict,
  sidebarBadge,
} from "./builderStoreModel.ts";
import type { BuildLogLine, BuildRun, BuildRunStatus, BuildStepState } from "../types";

const st = (id: string, index: number, status: BuildStepState["status"]): BuildStepState => ({
  id,
  index,
  name: id,
  stage: "base",
  internal: false,
  status,
  started_at: null,
  completed_at: null,
  error: null,
  current: null,
  total: null,
});

const run = (id: string, status: BuildRunStatus, queued: number, finished: number | null): BuildRun => ({
  id,
  project_id: "p",
  project_name: "p",
  status,
  engine: "buildkit",
  tags: [],
  command: "",
  queued_at: queued,
  started_at: queued,
  finished_at: finished,
  duration_ms: finished == null ? null : finished - queued,
  image_id: null,
  image_size: null,
  error: null,
  total_steps: 0,
  cached_steps: 0,
  no_cache: false,
  pull: false,
  kind: "build",
  output: "load",
  trigger: "manual",
  post: [],
});

test("merge replaces steps by id and keeps first-appearance order", () => {
  const current = [st("a", 0, "running"), st("b", 1, "waiting")];
  const merged = mergeSteps(current, [st("b", 1, "done"), st("c", 2, "running")]);
  assert.deepEqual(merged.map((s) => [s.id, s.status]), [
    ["a", "running"],
    ["b", "done"],
    ["c", "running"],
  ]);
  assert.equal(current[1].status, "waiting", "input must not be mutated");
});

test("an empty merge returns the same array", () => {
  const current = [st("a", 0, "done")];
  assert.equal(mergeSteps(current, []), current);
});

test("logs are appended and capped, dropping the oldest", () => {
  const cur: BuildLogLine[] = [
    { step: "a", text: "1" },
    { step: "a", text: "2" },
    { step: "a", text: "3" },
  ];
  const next = appendLogs(cur, [{ step: "b", text: "4" }, { step: "b", text: "5" }], 4);
  assert.deepEqual(next.map((l) => l.text), ["2", "3", "4", "5"]);
  assert.equal(appendLogs(cur, []), cur);
});

test("finished runs past the grace period are pruned unless being viewed", () => {
  const now = 10_000_000;
  const runs = [
    run("old", "succeeded", 0, now - DETAIL_GRACE_MS - 1),
    run("viewed", "failed", 0, now - DETAIL_GRACE_MS - 1),
    run("recent", "succeeded", 0, now - 1_000),
    run("active", "running", 0, null),
  ];
  const pruned = detailsToPrune(runs, ["old", "viewed", "recent", "active", "unknown"], new Set(["viewed"]), now);
  assert.deepEqual(pruned, ["old"]);
});

test("eviction drops the oldest finished runs and never active ones", () => {
  const runs = [
    run("active-old", "running", 1, null),
    run("f1", "succeeded", 2, 3),
    run("f2", "failed", 4, 5),
    run("f3", "succeeded", 6, 7),
  ];
  assert.deepEqual(runsToEvict(runs, 3), ["f1"]);
  assert.deepEqual(runsToEvict(runs, 1), ["f1", "f2", "f3"]);
  assert.deepEqual(runsToEvict(runs, 10), []);
});

test("latest finished run ignores active runs", () => {
  const runs = [run("a", "running", 9, null), run("b", "succeeded", 1, 2), run("c", "failed", 3, 8)];
  assert.equal(latestFinished(runs)?.id, "c");
});

test("sidebar badge: active count wins, then a red dot for an unseen failure", () => {
  const failed = [run("f", "failed", 1, 100)];
  assert.deepEqual(sidebarBadge([...failed, run("r", "running", 200, null)], 0), { kind: "count", count: 1 });
  assert.deepEqual(sidebarBadge(failed, 50), { kind: "dot" });
  assert.equal(sidebarBadge(failed, 150), null, "opened Builder after the failure");
  assert.equal(sidebarBadge([run("ok", "succeeded", 1, 100)], 0), null);
});
