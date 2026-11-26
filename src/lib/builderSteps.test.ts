/**
 * Unit tests for the Builder step tree helpers.
 * Run with: node --test src/lib/builderSteps.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INTERNAL_GROUP,
  aggregateStatus,
  cachedStepCount,
  firstErrorStep,
  formatMs,
  groupStepsByStage,
  logsForStep,
  runElapsedMs,
  stepDurationMs,
} from "./builderSteps.ts";
import type { BuildRun, BuildStepState, BuildStepStatus } from "../types";

const step = (
  id: string,
  index: number,
  stage: string | null,
  status: BuildStepStatus = "done",
  extra: Partial<BuildStepState> = {}
): BuildStepState => ({
  id,
  index,
  name: id,
  stage,
  internal: stage === null,
  status,
  started_at: null,
  completed_at: null,
  error: null,
  current: null,
  total: null,
  ...extra,
});

test("steps group by stage in first-appearance order, internal steps last", () => {
  const groups = groupStepsByStage([
    step("a", 0, null),
    step("b", 1, "base"),
    step("c", 2, "build"),
    step("d", 3, "base"),
    step("e", 4, null),
  ]);
  assert.deepEqual(
    groups.map((g) => g.label),
    ["base", "build", INTERNAL_GROUP]
  );
  assert.deepEqual(groups[0].steps.map((s) => s.id), ["b", "d"]);
  assert.equal(groups[2].internal, true);
  assert.deepEqual(groups[2].steps.map((s) => s.id), ["a", "e"]);
});

test("group order follows index even when input is shuffled", () => {
  const groups = groupStepsByStage([step("late", 5, "run"), step("early", 1, "base")]);
  assert.deepEqual(groups.map((g) => g.label), ["base", "run"]);
});

test("aggregate status: error beats running beats waiting; all cached reads as cached", () => {
  assert.equal(aggregateStatus([step("a", 0, "x", "error"), step("b", 1, "x", "running")]), "error");
  assert.equal(aggregateStatus([step("a", 0, "x", "done"), step("b", 1, "x", "running")]), "running");
  assert.equal(aggregateStatus([step("a", 0, "x", "done"), step("b", 1, "x", "waiting")]), "waiting");
  assert.equal(aggregateStatus([step("a", 0, "x", "cached"), step("b", 1, "x", "cached")]), "cached");
  assert.equal(aggregateStatus([step("a", 0, "x", "cached"), step("b", 1, "x", "done")]), "done");
  assert.equal(aggregateStatus([]), "waiting");
});

test("first error step is found in index order", () => {
  const steps = [step("ok", 0, "x"), step("bad2", 2, "x", "error"), step("bad1", 1, "x", "error")];
  assert.equal(firstErrorStep(steps)?.id, "bad1");
  assert.equal(firstErrorStep([step("ok", 0, "x")]), null);
});

test("step duration counts up while running and stops at completion", () => {
  const running = step("r", 0, "x", "running", { started_at: 1_000 });
  assert.equal(stepDurationMs(running, 4_000), 3_000);
  const done = step("d", 0, "x", "done", { started_at: 1_000, completed_at: 1_500 });
  assert.equal(stepDurationMs(done, 9_000), 500);
  assert.equal(stepDurationMs(step("w", 0, "x", "waiting"), 9_000), null);
});

test("logs are filtered by step id and cached steps are counted", () => {
  const logs = [
    { step: "a", text: "one" },
    { step: null, text: "plain" },
    { step: "a", text: "two" },
  ];
  assert.deepEqual(logsForStep(logs, "a").map((l) => l.text), ["one", "two"]);
  assert.equal(cachedStepCount([step("a", 0, "x", "cached"), step("b", 1, "x", "done")]), 1);
});

test("run elapsed uses the recorded duration, or counts up while running", () => {
  const base: BuildRun = {
    id: "r",
    project_id: "p",
    project_name: "p",
    status: "running",
    engine: "buildkit",
    tags: [],
    command: "",
    queued_at: 0,
    started_at: 1_000,
    finished_at: null,
    duration_ms: null,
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
  };
  assert.equal(runElapsedMs(base, 6_000), 5_000);
  assert.equal(runElapsedMs({ ...base, status: "succeeded", finished_at: 3_000, duration_ms: 2_000 }, 99_000), 2_000);
  assert.equal(runElapsedMs({ ...base, started_at: null }, 6_000), null);
});

test("formatMs picks a readable unit", () => {
  assert.equal(formatMs(850), "850ms");
  assert.equal(formatMs(4_250), "4.3s");
  assert.equal(formatMs(184_000), "3m 04s");
  assert.equal(formatMs(3_725_000), "1h 02m");
  assert.equal(formatMs(null), "—");
});
