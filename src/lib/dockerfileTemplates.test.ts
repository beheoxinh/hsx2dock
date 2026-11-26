/**
 * Unit tests for the Dockerfile templates and .dockerignore helper. Run with:
 * node --test src/lib/dockerfileTemplates.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DOCKERFILE_TEMPLATES, addDockerignoreLine } from "./dockerfileTemplates.ts";

test("every template starts with FROM and ends with a newline", () => {
  for (const t of DOCKERFILE_TEMPLATES) {
    const first = t.dockerfile.split("\n").find((l) => l.trim() !== "" && !l.startsWith("#"));
    assert.ok(first?.startsWith("FROM "), `${t.id} starts with ${first}`);
    assert.ok(t.dockerfile.endsWith("\n"), t.id);
    assert.ok(t.dockerignore.endsWith("\n"), t.id);
  }
});

test("template ids are unique and every image tag is pinned", () => {
  const ids = DOCKERFILE_TEMPLATES.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const t of DOCKERFILE_TEMPLATES) {
    for (const line of t.dockerfile.split("\n").filter((l) => l.startsWith("FROM "))) {
      const image = line.split(" ")[1];
      assert.ok(image.includes(":") && !image.endsWith(":latest"), `${t.id}: ${image}`);
    }
  }
});

test("addDockerignoreLine appends once and keeps the newline structure", () => {
  assert.equal(addDockerignoreLine("", "node_modules"), "node_modules\n");
  assert.equal(addDockerignoreLine("dist\n", "node_modules"), "dist\nnode_modules\n");
  assert.equal(addDockerignoreLine("dist", ".git"), "dist\n.git\n");
  assert.equal(addDockerignoreLine("dist\n", "dist"), "dist\n");
});
