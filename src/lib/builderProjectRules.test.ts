/**
 * Unit tests for the B2 project rules (remote contexts, bake, outputs, secrets,
 * advanced fields, platform emulation). Run with:
 * node --test src/lib/builderProjectRules.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyProject,
  isRemoteContext,
  normalizeProject,
  platformState,
  withProjectDefaults,
  validateProject,
} from "./builderProject.ts";
import type { BuildProject, BinfmtStatus } from "../types/index.ts";

const valid = (): BuildProject => ({
  ...emptyProject(),
  name: "web",
  context_dir: "/home/me/web",
  tags: ["web:latest"],
});

test("remote context prefixes are detected", () => {
  assert.equal(isRemoteContext("https://github.com/acme/app.git"), true);
  assert.equal(isRemoteContext("git@github.com:acme/app.git"), true);
  assert.equal(isRemoteContext("github.com/acme/app"), true);
  assert.equal(isRemoteContext("  ssh://host/repo  "), true);
  assert.equal(isRemoteContext("/home/me/app"), false);
  assert.equal(isRemoteContext(""), false);
});

test("a valid local project has no errors", () => {
  assert.deepEqual(validateProject(valid()), {});
});

test("dockerfile projects need a tag, bake projects do not", () => {
  assert.ok(validateProject({ ...valid(), tags: [""] }).tags);
  assert.equal(validateProject({ ...valid(), kind: "bake", tags: [] }).tags, undefined);
});

test("bake refuses oci and tar outputs and needs relative bake files", () => {
  const oci = validateProject({ ...valid(), kind: "bake", output: "oci", output_dest: "/tmp/x.tar" });
  assert.ok(oci.output);
  const abs = validateProject({ ...valid(), kind: "bake", bake_files: ["/abs/docker-bake.hcl"] });
  assert.ok(abs.bake);
  const ok = validateProject({ ...valid(), kind: "bake", bake_files: ["docker-bake.hcl"] });
  assert.equal(ok.bake, undefined);
});

test("remote contexts refuse bake and watch", () => {
  const remote = { ...valid(), context_dir: "https://github.com/acme/app.git" };
  assert.ok(validateProject({ ...remote, kind: "bake" }).bake);
  assert.ok(validateProject({ ...remote, watch: true }).watch);
  assert.deepEqual(validateProject(remote), {});
});

test("oci and tar outputs need an absolute destination", () => {
  assert.ok(validateProject({ ...valid(), output: "tar", output_dest: "" }).output_dest);
  assert.ok(validateProject({ ...valid(), output: "oci", output_dest: "rel/app.tar" }).output_dest);
  assert.equal(validateProject({ ...valid(), output: "oci", output_dest: "/tmp/app.tar" }).output_dest, undefined);
});

test("push after and kind load need the load output and a tag", () => {
  assert.ok(validateProject({ ...valid(), output: "push", push_after: true }).push_after);
  assert.equal(validateProject({ ...valid(), output: "load", push_after: true }).push_after, undefined);
  assert.ok(validateProject({ ...valid(), output: "push", kind_cluster: "dev" }).kind_cluster);
  assert.ok(validateProject({ ...valid(), tags: [""], kind_cluster: "dev" }).kind_cluster);
  assert.equal(validateProject({ ...valid(), kind_cluster: "dev" }).kind_cluster, undefined);
});

test("compose file and service go together and need a tag", () => {
  assert.ok(validateProject({ ...valid(), compose_file: "/x/compose.yaml" }).compose);
  assert.ok(validateProject({ ...valid(), compose_service: "api" }).compose);
  assert.ok(validateProject({ ...valid(), tags: [""], compose_file: "/x/c.yaml", compose_service: "api" }).compose);
  assert.equal(
    validateProject({ ...valid(), compose_file: "/x/c.yaml", compose_service: "api" }).compose,
    undefined
  );
});

test("watch debounce is limited to 300..60000 ms", () => {
  assert.ok(validateProject({ ...valid(), watch_debounce_ms: 299 }).watch_debounce_ms);
  assert.ok(validateProject({ ...valid(), watch_debounce_ms: 60001 }).watch_debounce_ms);
  assert.equal(validateProject({ ...valid(), watch_debounce_ms: 1500 }).watch_debounce_ms, undefined);
});

test("secrets need unique ids, absolute files or env names", () => {
  const sec = (id: string, source: "file" | "env", value: string) => ({ id, source, value });
  assert.equal(validateProject({ ...valid(), secrets: [sec("npm", "file", "/home/me/.npmrc")] }).secrets, undefined);
  assert.ok(validateProject({ ...valid(), secrets: [sec("npm", "file", "rel/.npmrc")] }).secrets);
  assert.ok(validateProject({ ...valid(), secrets: [sec("npm", "env", "NPM TOKEN")] }).secrets);
  assert.equal(validateProject({ ...valid(), secrets: [sec("t", "env", "NPM_TOKEN")] }).secrets, undefined);
  assert.ok(
    validateProject({ ...valid(), secrets: [sec("a", "env", "X"), sec("a", "env", "Y")] }).secrets
  );
  assert.ok(validateProject({ ...valid(), secrets: [sec("", "env", "X")] }).secrets);
});

test("advanced field formats are checked", () => {
  assert.equal(validateProject({ ...valid(), add_hosts: ["db:10.0.0.5", "api:host-gateway", "v6:::1"] }).add_hosts, undefined);
  assert.ok(validateProject({ ...valid(), add_hosts: ["db"] }).add_hosts);
  assert.equal(validateProject({ ...valid(), shm_size: "256m" }).shm_size, undefined);
  assert.ok(validateProject({ ...valid(), shm_size: "256mb" }).shm_size);
  assert.equal(validateProject({ ...valid(), ulimits: ["nofile=1024:2048"] }).ulimits, undefined);
  assert.ok(validateProject({ ...valid(), ulimits: ["nofile"] }).ulimits);
  assert.equal(validateProject({ ...valid(), cache_from: ["type=registry,ref=reg/app:cache"] }).cache, undefined);
  assert.ok(validateProject({ ...valid(), cache_to: ["reg/app:cache"] }).cache);
  assert.ok(validateProject({ ...valid(), platforms: ["amd64"] }).platforms);
  assert.equal(validateProject({ ...valid(), platforms: ["linux/arm/v7"] }).platforms, undefined);
});

test("labels need unique keys", () => {
  assert.ok(validateProject({ ...valid(), labels: [{ key: "a", value: "1" }, { key: "a", value: "2" }] }).labels);
  assert.ok(validateProject({ ...valid(), labels: [{ key: " ", value: "1" }] }).labels);
});

test("normalize drops blanks and clears fields the output does not use", () => {
  const n = normalizeProject({
    ...valid(),
    tags: [" web:latest ", ""],
    platforms: ["", "linux/amd64"],
    add_hosts: ["  "],
    output: "push",
    push_after: true,
    kind_cluster: "dev",
    output_dest: "/tmp/x.tar",
    watch: true,
  });
  assert.deepEqual(n.tags, ["web:latest"]);
  assert.deepEqual(n.platforms, ["linux/amd64"]);
  assert.deepEqual(n.add_hosts, []);
  assert.equal(n.push_after, false);
  assert.equal(n.kind_cluster, "");
  assert.equal(n.output_dest, "");
  assert.equal(n.watch, true);
  assert.equal(normalizeProject({ ...valid(), context_dir: "git@x:y.git", watch: true }).watch, false);
});

test("platform state uses native and enabled emulators", () => {
  const binfmt: BinfmtStatus = {
    native: "linux/amd64",
    emulators: [{ name: "qemu-arm64", enabled: true, interpreter: "qemu-aarch64", platform: "linux/arm64" }],
    platforms: ["linux/amd64", "linux/arm64"],
  };
  assert.equal(platformState("linux/amd64", binfmt), "native");
  assert.equal(platformState("linux/arm64", binfmt), "emulated");
  assert.equal(platformState("linux/s390x", binfmt), "missing");
  assert.equal(platformState("linux/amd64", null), "unknown");
});

test("withProjectDefaults repairs projects saved before B2", () => {
  const old = { ...emptyProject(), kind: "", output: "", watch_debounce_ms: 0 } as unknown as Parameters<typeof withProjectDefaults>[0];
  delete (old as unknown as Record<string, unknown>).secrets;
  const p = withProjectDefaults(old);
  assert.equal(p.kind, "dockerfile");
  assert.equal(p.output, "load");
  assert.equal(p.watch_debounce_ms, 1500);
  assert.deepEqual(p.secrets, []);
  assert.deepEqual(validateProject({ ...p, name: "x", context_dir: "/tmp/x", tags: ["a:1"] }).watch_debounce_ms, undefined);
});
