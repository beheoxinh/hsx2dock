/**
 * Unit tests for the run-vs-previous-success delta.
 * Run with: node --test src/lib/builderDelta.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { previousSuccess, runDelta } from "./builderDelta.ts";
import type { BuildRun, BuildRunStatus } from "../types";

const run = (
  id: string,
  queued: number,
  status: BuildRunStatus,
  duration: number | null,
  size: number | null,
  project = "p1"
): BuildRun => ({
  id,
  project_id: project,
  project_name: project,
  status,
  engine: "buildkit",
  tags: [],
  command: "",
  queued_at: queued,
  started_at: queued,
  finished_at: queued + (duration ?? 0),
  duration_ms: duration,
  image_id: null,
  image_size: size,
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

test("previous success is the newest succeeded run of the same project before this one", () => {
  const runs = [
    run("new", 500, "succeeded", 1_000, 100),
    run("failed-mid", 400, "failed", 900, 90),
    run("old-ok", 300, "succeeded", 2_000, 120),
    run("other", 350, "succeeded", 1, 1, "p2"),
    run("oldest", 100, "succeeded", 3_000, 150),
  ];
  assert.equal(previousSuccess(runs[0], runs)?.id, "old-ok");
});

test("delta is current minus previous for duration and size", () => {
  const current = run("cur", 500, "succeeded", 1_500, 300);
  const runs = [current, run("prev", 300, "succeeded", 1_000, 350)];
  const d = runDelta(current, runs);
  assert.equal(d.previous?.id, "prev");
  assert.equal(d.durationMs, 500);
  assert.equal(d.sizeBytes, -50);
});

test("no delta without a previous success or for non-succeeded runs", () => {
  const first = run("first", 100, "succeeded", 1_000, 10);
  assert.deepEqual(runDelta(first, [first]), { previous: null, durationMs: null, sizeBytes: null });
  const failed = run("f", 500, "failed", 10, null);
  const runs = [failed, run("prev", 300, "succeeded", 1_000, 350)];
  assert.equal(runDelta(failed, runs).durationMs, null);
});

test("unknown size on one side yields a null size delta", () => {
  const current = run("cur", 500, "succeeded", 1_000, null);
  const runs = [current, run("prev", 300, "succeeded", 1_000, 350)];
  assert.equal(runDelta(current, runs).sizeBytes, null);
  assert.equal(runDelta(current, runs).durationMs, 0);
});
