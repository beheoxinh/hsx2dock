/**
 * Pure helpers for the Builder B3 screens: image scan triage, build cache
 * prune presets, builder instance forms and emulation hints. No React, no
 * Tauri, so every rule here is covered by `builderTools.test.ts`.
 */
import type { CachePruneOptions, Emulator, Vulnerability } from "../types/index.ts";
import { t } from "../i18n/core.ts";

// ---------------------------------------------------------------------------
// Vulnerability triage
// ---------------------------------------------------------------------------

export const SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** 0 = most severe. Unrecognised labels sort after "unknown". */
export function severityRank(severity: string): number {
  const i = SEVERITIES.indexOf(severity.trim().toLowerCase() as Severity);
  return i < 0 ? SEVERITIES.length : i;
}

/** A finding has a fixed version when Trivy reports one. */
export function isFixable(v: Pick<Vulnerability, "fixed">): boolean {
  return v.fixed.trim().length > 0;
}

/** Most severe first; ties keep their order, then sort by CVE id. */
export function sortVulnerabilities(list: readonly Vulnerability[]): Vulnerability[] {
  return [...list].sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.id.localeCompare(b.id));
}

export interface VulnFilter {
  /** Single selected severity, or null for all. */
  severity: string | null;
  /** Free text, matched against id, package, title and target. */
  text: string;
  fixableOnly: boolean;
}

export const NO_VULN_FILTER: VulnFilter = { severity: null, text: "", fixableOnly: false };

export function filterVulnerabilities(list: readonly Vulnerability[], filter: VulnFilter): Vulnerability[] {
  const needle = filter.text.trim().toLowerCase();
  const sev = filter.severity?.toLowerCase() ?? null;
  return list.filter((v) => {
    if (sev && v.severity.toLowerCase() !== sev) return false;
    if (filter.fixableOnly && !isFixable(v)) return false;
    if (needle) {
      const hay = `${v.id} ${v.package} ${v.title} ${v.target}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

/** True when the backend error says Trivy is not installed. */
export function isTrivyMissing(message: string): boolean {
  return /not installed/i.test(message);
}

/** Keeps the newest `max` lines of the Trivy log. */
export function appendScanLine(lines: readonly string[], line: string, max = 50): string[] {
  const next = [...lines, line];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** Share of `part` in `total`, 0..100, rounded. Zero total gives 0. */
export function sharePercent(part: number, total: number): number {
  if (!(total > 0) || !(part > 0)) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

// ---------------------------------------------------------------------------
// Cache prune
// ---------------------------------------------------------------------------

export type PrunePresetId = "unused-24h" | "unused-7d" | "keep-5gb" | "everything";

export interface PrunePreset {
  id: PrunePresetId;
  label: string;
  hint: string;
}

export const PRUNE_PRESETS: readonly PrunePreset[] = [
  { id: "unused-24h", label: "Unused > 24h", hint: "Records not used in the last 24 hours" },
  { id: "unused-7d", label: "Unused > 7 days", hint: "Records not used in the last 7 days" },
  { id: "keep-5gb", label: "Keep at most 5 GB", hint: "Oldest unused records go until the cache fits in 5 GB" },
  { id: "everything", label: "Everything", hint: "All build cache, including records still referenced" },
];

export function getPrunePresets(): PrunePreset[] {
  return [
    { id: "unused-24h", label: t("builder.cache.preset.unused24h.label"), hint: t("builder.cache.preset.unused24h.hint") },
    { id: "unused-7d", label: t("builder.cache.preset.unused7d.label"), hint: t("builder.cache.preset.unused7d.hint") },
    { id: "keep-5gb", label: t("builder.cache.preset.keep5gb.label"), hint: t("builder.cache.preset.keep5gb.hint") },
    { id: "everything", label: t("builder.cache.preset.everything.label"), hint: t("builder.cache.preset.everything.hint") },
  ];
}

/** Builds the prune request for a preset. `builder` "" or null = current builder. */
export function prunePresetOptions(id: PrunePresetId, builder: string | null): CachePruneOptions {
  const base: CachePruneOptions = { builder: builder || null };
  switch (id) {
    case "unused-24h":
      return { ...base, until: "24h" };
    case "unused-7d":
      return { ...base, until: "168h" };
    case "keep-5gb":
      return { ...base, max_used_space: "5GB" };
    case "everything":
      return { ...base, all: true };
  }
}

/** Go-style duration as buildx accepts it: "24h", "90m", "1h30m". */
export function isValidDuration(value: string): boolean {
  return /^(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/.test(value.trim());
}

/** Storage size such as "500MB" or "5 GB". */
export function isValidSpace(value: string): boolean {
  return /^\d+(\.\d+)?\s*(B|KB|MB|GB|TB)$/i.test(value.trim());
}

export interface CustomPruneInput {
  until: string;
  maxUsedSpace: string;
  includeAll: boolean;
  builder: string | null;
}

/** Validates the custom form; returns either the request or an error to show. */
export function customPruneOptions(input: CustomPruneInput): { options: CachePruneOptions } | { error: string } {
  const until = input.until.trim();
  const rawSpace = input.maxUsedSpace.trim();
  if (until && !isValidDuration(until)) return { error: t("builder.cache.validate.badDuration", { until }) };
  if (rawSpace && !isValidSpace(rawSpace)) return { error: t("builder.cache.validate.badSpace", { space: rawSpace }) };
  const space = rawSpace.replace(/\s+/g, "");
  if (!until && !space && !input.includeAll) {
    return { error: t("builder.cache.validate.empty") };
  }
  const options: CachePruneOptions = { builder: input.builder || null };
  if (until) options.until = until;
  if (space) options.max_used_space = space;
  if (input.includeAll) options.all = true;
  return { options };
}

/** Plain-language list of what a prune request removes, for the confirm dialog. */
export function describePrune(options: CachePruneOptions): string[] {
  const lines: string[] = [];
  if (options.all) lines.push(t("builder.cache.describe.all"));
  if (options.until) lines.push(t("builder.cache.describe.until", { until: options.until }));
  if (options.max_used_space) {
    lines.push(t("builder.cache.describe.maxSpace", { space: options.max_used_space }));
  }
  if (options.filters?.length) lines.push(t("builder.cache.describe.filters", { filters: options.filters.join(", ") }));
  if (lines.length === 0) lines.push(t("builder.cache.describe.default"));
  return lines;
}

// ---------------------------------------------------------------------------
// Builder instances
// ---------------------------------------------------------------------------

const BUILDER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/** Null when the name is usable as a builder name. */
export function validateBuilderName(name: string): string | null {
  const n = name.trim();
  if (!n) return t("builder.instances.validate.emptyName");
  if (!BUILDER_NAME.test(n)) return t("builder.instances.validate.badName");
  return null;
}

/** Removal is refused by the backend for docker-driver builders; hide it there. */
export function canRemoveBuilder(driver: string): boolean {
  return driver !== "docker";
}

export function isNodeRunning(status: string): boolean {
  return status.trim().toLowerCase() === "running";
}

/** "3/3 running", "0/2 running", or "No nodes". */
export function nodeSummary(nodes: readonly { status: string }[]): string {
  if (nodes.length === 0) return t("builder.instances.noNodes");
  const running = nodes.filter((n) => isNodeRunning(n.status)).length;
  return t("builder.instances.nodesRunning", { running, total: nodes.length });
}

/** Free-form key=value lines, one option per line. Blank lines are skipped. */
export function parseDriverOptions(text: string): { opts: string[]; errors: string[] } {
  const opts: string[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      errors.push(t("builder.instances.validate.driverOptLine", { line: i + 1, text: line }));
      return;
    }
    opts.push(line);
  });
  return { opts, errors };
}

const PLATFORM = /^[a-z0-9]+(\/[a-z0-9._-]+){1,2}$/;

/** Comma or space separated platforms such as linux/amd64, linux/arm64/v8. */
export function parsePlatforms(text: string): { platforms: string[]; invalid: string[] } {
  const platforms: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const p = raw.trim();
    if (!p) continue;
    if (!PLATFORM.test(p)) {
      invalid.push(p);
      continue;
    }
    if (!platforms.includes(p)) platforms.push(p);
  }
  return { platforms, invalid };
}

/** "" -> "Never", otherwise a relative time when the value parses as a date. */
export function formatLastActivity(value: string | null, now: number = Date.now()): string {
  if (!value) return "—";
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) return value;
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return t("builder.time.justNow");
  if (s < 3600) return t("builder.time.minutesAgo", { count: Math.floor(s / 60) });
  if (s < 86400) return t("builder.time.hoursAgo", { count: Math.floor(s / 3600) });
  return t("builder.time.daysAgo", { count: Math.floor(s / 86400) });
}

// ---------------------------------------------------------------------------
// Emulation
// ---------------------------------------------------------------------------

/** Copyable commands. The app never runs them: they need root on the host. */
export const BINFMT_COMMANDS = {
  rootfulDocker: "sudo docker run --privileged --rm tonistiigi/binfmt --install all",
  fedora: "sudo dnf install qemu-user-static",
  debian: "sudo apt install qemu-user-static binfmt-support",
} as const;

export function emulatorLabel(e: Pick<Emulator, "enabled">): string {
  return e.enabled ? t("common.app.enabled") : t("common.app.disabled");
}

/** Platforms that cannot be built here yet: none registered as native or enabled. */
export function needsEmulationSetup(emulators: readonly Pick<Emulator, "enabled" | "platform">[]): boolean {
  // Only CPU emulators count: binfmt entries without a platform (wine, jar, …) cannot run foreign RUN steps.
  return !emulators.some((e) => e.enabled && !!e.platform);
}
