/**
 * Unit tests for the Builder project form model.
 * Run with: node --test src/lib/builderProject.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyProject, normalizeProject, unknownTagTokens, validateProject } from "./builderProject.ts";

const valid = () => ({
  ...emptyProject(),
  name: "web",
  context_dir: "/home/me/web",
  tags: ["web:{git-sha}", "web:latest"],
});

test("a complete project validates", () => {
  assert.deepEqual(validateProject(valid()), {});
});

test("missing name, context, dockerfile and tags are reported", () => {
  const errors = validateProject({ ...emptyProject(), tags: [" "] });
  assert.ok(errors.name);
  assert.ok(errors.context_dir);
  assert.ok(errors.tags);
  assert.equal(validateProject({ ...valid(), dockerfile: "/abs/Dockerfile" }).dockerfile !== undefined, true);
});

test("unknown template tokens are rejected, known ones pass", () => {
  assert.deepEqual(unknownTagTokens(["a:{git-sha}-{date}", "b:{gitsha}"]), ["{gitsha}"]);
  assert.ok(validateProject({ ...valid(), tags: ["x:{nope}"] }).tags);
});

test("build arg names must be present and unique", () => {
  const blank = validateProject({ ...valid(), build_args: [{ key: " ", value: "x" }] });
  assert.ok(blank.build_args);
  const dup = validateProject({
    ...valid(),
    build_args: [
      { key: "A", value: "1" },
      { key: "A", value: "2" },
    ],
  });
  assert.ok(dup.build_args);
});

test("normalize trims text, drops blank tags and build args, defaults the Dockerfile", () => {
  const out = normalizeProject({
    ...valid(),
    name: "  web ",
    dockerfile: "  ",
    tags: ["  a:1 ", "", "  "],
    build_args: [{ key: " K ", value: " v " }, { key: " ", value: "drop" }],
    target: " builder ",
  });
  assert.equal(out.name, "web");
  assert.equal(out.dockerfile, "Dockerfile");
  assert.deepEqual(out.tags, ["a:1"]);
  assert.deepEqual(out.build_args, [{ key: "K", value: " v " }]);
  assert.equal(out.target, "builder");
});
