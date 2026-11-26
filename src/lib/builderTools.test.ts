/**
 * Unit tests for the Builder B3 helpers (scan triage, cache prune, instances, emulation).
 * Run with: node --test src/lib/builderTools.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendScanLine,
  customPruneOptions,
  describePrune,
  filterVulnerabilities,
  formatLastActivity,
  isFixable,
  isTrivyMissing,
  isValidDuration,
  isValidSpace,
  NO_VULN_FILTER,
  needsEmulationSetup,
  parseDriverOptions,
  parsePlatforms,
  prunePresetOptions,
  severityRank,
  sharePercent,
  sortVulnerabilities,
  validateBuilderName,
  canRemoveBuilder,
  nodeSummary,
} from "./builderTools.ts";
import type { Vulnerability } from "../types/index.ts";

const vuln = (p: Partial<Vulnerability>): Vulnerability => ({
  id: "CVE-0000-0000",
  package: "libc",
  installed: "1.0",
  fixed: "",
  severity: "LOW",
  title: "t",
  url: "",
  target: "app",
  ...p,
});

test("severityRank orders critical to unknown and puts unknown labels last", () => {
  assert.ok(severityRank("CRITICAL") < severityRank("high"));
  assert.ok(severityRank("low") < severityRank("unknown"));
  assert.ok(severityRank("unknown") < severityRank("bogus"));
});

test("sortVulnerabilities puts the most severe first and is stable by id", () => {
  const sorted = sortVulnerabilities([
    vuln({ id: "CVE-2", severity: "LOW" }),
    vuln({ id: "CVE-3", severity: "HIGH" }),
    vuln({ id: "CVE-1", severity: "HIGH" }),
  ]);
  assert.deepEqual(sorted.map((v) => v.id), ["CVE-1", "CVE-3", "CVE-2"]);
});

test("filterVulnerabilities applies severity, fixable and text filters together", () => {
  const list = [
    vuln({ id: "CVE-A", severity: "HIGH", fixed: "2.0", package: "openssl" }),
    vuln({ id: "CVE-B", severity: "HIGH", fixed: "", package: "zlib" }),
    vuln({ id: "CVE-C", severity: "LOW", fixed: "1.1", title: "OpenSSL bug" }),
  ];
  assert.equal(filterVulnerabilities(list, NO_VULN_FILTER).length, 3);
  assert.deepEqual(
    filterVulnerabilities(list, { ...NO_VULN_FILTER, severity: "high" }).map((v) => v.id),
    ["CVE-A", "CVE-B"]
  );
  assert.deepEqual(
    filterVulnerabilities(list, { ...NO_VULN_FILTER, fixableOnly: true }).map((v) => v.id),
    ["CVE-A", "CVE-C"]
  );
  assert.deepEqual(
    filterVulnerabilities(list, { severity: "HIGH", text: "  ZLIB ", fixableOnly: false }).map((v) => v.id),
    ["CVE-B"]
  );
  assert.deepEqual(
    filterVulnerabilities(list, { ...NO_VULN_FILTER, text: "openssl" }).map((v) => v.id),
    ["CVE-A", "CVE-C"]
  );
});

test("isFixable needs a non-blank fixed version", () => {
  assert.equal(isFixable({ fixed: "" }), false);
  assert.equal(isFixable({ fixed: "  " }), false);
  assert.equal(isFixable({ fixed: "1.2.3" }), true);
});

test("isTrivyMissing recognises the not-installed error only", () => {
  assert.equal(isTrivyMissing("trivy is not installed"), true);
  assert.equal(isTrivyMissing("Trivy NOT INSTALLED in app data"), true);
  assert.equal(isTrivyMissing("scan failed: manifest unknown"), false);
});

test("appendScanLine keeps only the newest lines", () => {
  let lines: string[] = [];
  for (let i = 0; i < 120; i++) lines = appendScanLine(lines, `l${i}`);
  assert.equal(lines.length, 50);
  assert.equal(lines[0], "l70");
  assert.equal(lines.at(-1), "l119");
  assert.deepEqual(appendScanLine(["a"], "b", 5), ["a", "b"]);
});

test("sharePercent handles zero and clamps", () => {
  assert.equal(sharePercent(0, 0), 0);
  assert.equal(sharePercent(5, 0), 0);
  assert.equal(sharePercent(1, 3), 33);
  assert.equal(sharePercent(9, 3), 100);
});

test("prune presets map to buildx options with builder passed through", () => {
  assert.deepEqual(prunePresetOptions("unused-24h", null), { builder: null, until: "24h" });
  assert.deepEqual(prunePresetOptions("unused-7d", "mybuilder"), { builder: "mybuilder", until: "168h" });
  assert.deepEqual(prunePresetOptions("keep-5gb", ""), { builder: null, max_used_space: "5GB" });
  assert.deepEqual(prunePresetOptions("everything", null), { builder: null, all: true });
});

test("duration and size validation", () => {
  assert.equal(isValidDuration("24h"), true);
  assert.equal(isValidDuration("1h30m"), true);
  assert.equal(isValidDuration("7d"), false);
  assert.equal(isValidDuration("soon"), false);
  assert.equal(isValidSpace("5GB"), true);
  assert.equal(isValidSpace("500 MB"), true);
  assert.equal(isValidSpace("5 GiB"), false);
});

test("custom prune requires a condition unless including all", () => {
  const base = { until: "", maxUsedSpace: "", includeAll: false, builder: null };
  assert.ok("error" in customPruneOptions(base));
  assert.ok("error" in customPruneOptions({ ...base, until: "x" }));
  assert.ok("error" in customPruneOptions({ ...base, maxUsedSpace: "lots" }));
  assert.deepEqual(customPruneOptions({ ...base, includeAll: true }), { options: { builder: null, all: true } });
  assert.deepEqual(customPruneOptions({ ...base, until: " 48h ", maxUsedSpace: "2GB", builder: "b" }), {
    options: { builder: "b", until: "48h", max_used_space: "2GB" },
  });
});

test("describePrune lists every condition in plain words", () => {
  const lines = describePrune({ builder: null, until: "24h", max_used_space: "5GB", all: true });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /still referenced/);
  assert.match(lines[1], /24h/);
  assert.match(lines[2], /5GB/);
  assert.equal(describePrune({ builder: null }).length, 1);
});

test("builder name validation and removal rule", () => {
  assert.notEqual(validateBuilderName("  "), null);
  assert.notEqual(validateBuilderName("bad name"), null);
  assert.notEqual(validateBuilderName("-lead"), null);
  assert.equal(validateBuilderName("multi-arch_1.0"), null);
  assert.equal(canRemoveBuilder("docker"), false);
  assert.equal(canRemoveBuilder("docker-container"), true);
});

test("nodeSummary counts running nodes", () => {
  assert.equal(nodeSummary([]), "No nodes");
  assert.equal(nodeSummary([{ status: "running" }, { status: "stopped" }]), "1/2 running");
});

test("parseDriverOptions keeps key=value lines and reports the rest", () => {
  const r = parseDriverOptions("image=moby/buildkit:latest\n\n network=host \nbogus\n=novalue");
  assert.deepEqual(r.opts, ["image=moby/buildkit:latest", "network=host"]);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /Line 4/);
});

test("parsePlatforms splits on commas and spaces and dedupes", () => {
  const r = parsePlatforms("linux/amd64, linux/arm64/v8 linux/amd64 nonsense");
  assert.deepEqual(r.platforms, ["linux/amd64", "linux/arm64/v8"]);
  assert.deepEqual(r.invalid, ["nonsense"]);
});

test("formatLastActivity shows relative time or the raw text", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  assert.equal(formatLastActivity(null, now), "—");
  assert.equal(formatLastActivity("2026-01-01T11:59:30Z", now), "just now");
  assert.equal(formatLastActivity("2026-01-01T11:30:00Z", now), "30m ago");
  assert.equal(formatLastActivity("2026-01-01T11:00:00Z", now), "1h ago");
  assert.equal(formatLastActivity("2025-12-30T12:00:00Z", now), "2d ago");
  assert.equal(formatLastActivity("yesterday-ish", now), "yesterday-ish");
});

test("emulation setup is needed only without an enabled emulator", () => {
  assert.equal(needsEmulationSetup([]), true);
  assert.equal(needsEmulationSetup([{ enabled: false, platform: "linux/arm64" }]), true);
  assert.equal(needsEmulationSetup([{ enabled: true, platform: null }]), true);
  assert.equal(needsEmulationSetup([{ enabled: false, platform: null }, { enabled: true, platform: "linux/arm64" }]), false);
});
