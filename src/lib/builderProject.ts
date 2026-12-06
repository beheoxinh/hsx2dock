/**
 * Project form model: an empty project, the rules the backend enforces (mirrored
 * so the form can show early errors), normalisation before save, and the
 * helpers the form needs for remote contexts and platform emulation.
 */
import type { BinfmtStatus, BuildProject } from "../types";

/** Tokens a tag template may use; the backend expands them (local time). */
export const TAG_TOKENS = ["git-sha", "git-branch", "date", "time", "datetime", "timestamp", "project"] as const;

/** Tokens in `tags` that are not known, e.g. `{gitsha}` (typo). */
export function unknownTagTokens(tags: readonly string[]): string[] {
  const known = new Set<string>(TAG_TOKENS);
  const out = new Set<string>();
  for (const tag of tags) {
    for (const m of tag.matchAll(/\{([^{}]*)\}/g)) {
      if (!known.has(m[1])) out.add(m[0]);
    }
  }
  return [...out];
}

/** Prefixes that make a build context a Git or URL source instead of a local folder. */
export const REMOTE_PREFIXES = ["https://", "http://", "git://", "git@", "ssh://", "github.com/"] as const;

/** True when the context is a Git/URL source (no local files, no watch, no bake). */
export function isRemoteContext(dir: string): boolean {
  const d = dir.trim();
  return REMOTE_PREFIXES.some((prefix) => d.startsWith(prefix));
}

/** Platforms offered as chips; free text covers the rest. */
export const COMMON_PLATFORMS = [
  "linux/amd64",
  "linux/arm64",
  "linux/arm/v7",
  "linux/386",
  "linux/riscv64",
  "linux/ppc64le",
  "linux/s390x",
] as const;

export type PlatformState = "native" | "emulated" | "missing" | "unknown";

/** Whether the host runs a platform natively, through an emulator, or not at all. */
export function platformState(platform: string, binfmt: BinfmtStatus | null): PlatformState {
  if (!binfmt) return "unknown";
  if (platform === binfmt.native) return "native";
  if (binfmt.platforms.includes(platform)) return "emulated";
  return "missing";
}

export function emptyProject(): BuildProject {
  return {
    id: "",
    name: "",
    context_dir: "",
    dockerfile: "Dockerfile",
    tags: [""],
    build_args: [],
    target: "",
    platforms: [],
    no_cache: false,
    pull: false,
    created_at: 0,
    updated_at: 0,
    kind: "dockerfile",
    secrets: [],
    ssh: false,
    network: "",
    add_hosts: [],
    labels: [],
    shm_size: "",
    ulimits: [],
    cache_from: [],
    cache_to: [],
    builder: "",
    output: "load",
    output_dest: "",
    push_after: false,
    kind_cluster: "",
    compose_file: "",
    compose_service: "",
    bake_files: [],
    bake_targets: [],
    watch: false,
    watch_debounce_ms: 1500,
  };
}

/**
 * Fills fields that projects saved before B2 lack or hold as "" / 0, so the form
 * opens with valid choices (the backend applies the same defaults on save).
 */
export function withProjectDefaults(p: BuildProject): BuildProject {
  const base = emptyProject();
  const merged: BuildProject = { ...base, ...p };
  for (const k of Object.keys(base) as (keyof BuildProject)[]) {
    if (merged[k] === undefined || merged[k] === null) (merged as unknown as Record<string, unknown>)[k] = base[k];
  }
  if (merged.kind !== "bake") merged.kind = "dockerfile";
  if (!merged.output) merged.output = "load";
  if (!merged.watch_debounce_ms) merged.watch_debounce_ms = base.watch_debounce_ms;
  return merged;
}

export interface ProjectErrors {
  name?: string;
  context_dir?: string;
  dockerfile?: string;
  tags?: string;
  build_args?: string;
  kind?: string;
  bake?: string;
  platforms?: string;
  network?: string;
  secrets?: string;
  add_hosts?: string;
  labels?: string;
  shm_size?: string;
  ulimits?: string;
  cache?: string;
  output?: string;
  output_dest?: string;
  push_after?: string;
  kind_cluster?: string;
  compose?: string;
  watch?: string;
  watch_debounce_ms?: string;
}

export type ProjectErrorKey = keyof ProjectErrors;

/** `name:1.2.3.4` or `name:host-gateway`. */
export const ADD_HOST_RE = /^[^\s:]+:(host-gateway|[0-9A-Fa-f.:]+)$/;
/** `64m`, `1g`, `512000b`; "" (default) is checked by the caller. */
export const SHM_SIZE_RE = /^\d+[bkmgBKMG]?$/;
/** `nofile=1024:2048`, `nofile=1024`, or `memlock=-1:-1`. */
export const ULIMIT_RE = /^[a-z]+=(-1|\d+)(:(-1|\d+))?$/;
/** Environment variable name for an env secret. */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Build arg name. */
export const BUILD_ARG_NAME_RE = /^[A-Za-z0-9_]+$/;
/** Secret id. */
export const SECRET_ID_RE = /^[A-Za-z0-9_.-]+$/;
/** Bake target name. */
export const BAKE_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** `linux/amd64`, `linux/arm/v7`, `windows/amd64`. */
export const PLATFORM_RE = /^[a-z0-9]+(\/[a-z0-9._-]+){1,2}$/;
/** buildx cache spec: starts with `type=`. */
export const CACHE_SPEC_RE = /^type=[a-z]+(,.+)?$/i;

const isAbsolute = (path: string) => path.startsWith("/");
const hasParentSegment = (path: string) => path.split(/[\\/]/).includes("..");

function isValidIpv6Literal(addr: string): boolean {
  if (!addr || !addr.includes(":")) return false;
  // Basic structural check for IPv6 (with optional :: compression and IPv4 tail).
  if ((addr.match(/::/g) ?? []).length > 1) return false;
  return /^[0-9A-Fa-f:.]+$/.test(addr);
}

/** Mirrors Rust `buildx::validate_image_ref` (including IPv6 `[::1]` registry hosts). */
export function validateImageRef(ref: string): string | null {
  if (!ref || ref.length > 255) return `Invalid tag '${ref}': length must be 1–255.`;
  if (ref.includes("@")) return `Invalid tag '${ref}': digests cannot be used as build tags.`;
  const slashIdx = ref.lastIndexOf("/");
  const afterSlash = slashIdx >= 0 ? slashIdx + 1 : 0;
  const colonInTail = ref.indexOf(":", afterSlash);
  const lastColon = ref.lastIndexOf(":");
  let name = ref;
  let tag: string | null = null;
  if (colonInTail !== -1 && lastColon >= afterSlash) {
    name = ref.slice(0, lastColon);
    tag = ref.slice(lastColon + 1);
  }
  if (tag !== null) {
    if (!tag || tag.length > 128) return `Invalid tag '${ref}': the tag part must be 1–128 characters.`;
    if (/^[.-]/.test(tag) || !/^[A-Za-z0-9_.-]+$/.test(tag)) {
      return `Invalid tag '${ref}': the tag part allows letters, digits, '_', '.' and '-' and cannot start with '.' or '-'.`;
    }
  }
  const parts = name.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) return `Invalid tag '${ref}': empty path component.`;
    const isHost =
      i === 0 &&
      parts.length > 1 &&
      (part.includes(".") || part.includes(":") || part === "localhost" || part.startsWith("["));
    if (isHost) {
      if (part.startsWith("[")) {
        const close = part.indexOf("]");
        if (close < 0) return `Invalid tag '${ref}': invalid IPv6 registry host.`;
        const addr = part.slice(1, close);
        const rest = part.slice(close + 1);
        if (!isValidIpv6Literal(addr)) return `Invalid tag '${ref}': invalid IPv6 registry host.`;
        if (rest) {
          if (!/^:\d+$/.test(rest)) return `Invalid tag '${ref}': invalid registry host port.`;
          const port = Number(rest.slice(1));
          if (!Number.isInteger(port) || port > 65535) return `Invalid tag '${ref}': invalid registry host port.`;
        }
        continue;
      }
      if (!/^[A-Za-z0-9.:-]+$/.test(part)) return `Invalid tag '${ref}': invalid registry host.`;
      continue;
    }
    if (!/^[a-z0-9._-]+$/.test(part)) {
      return `Invalid tag '${ref}': repository names must be lowercase letters, digits, '.', '_' or '-'.`;
    }
    if (!/^[a-z0-9].*[a-z0-9]$|^[a-z0-9]$/.test(part)) {
      return `Invalid tag '${ref}': path components must start and end with a letter or digit.`;
    }
  }
  return null;
}

function validateTagTemplate(template: string, projectName: string): string | null {
  const tpl = template.trim();
  if (!tpl) return "Empty tag.";
  let out = "";
  let rest = tpl;
  while (true) {
    const open = rest.indexOf("{");
    if (open === -1) {
      out += rest;
      break;
    }
    out += rest.slice(0, open);
    const after = rest.slice(open + 1);
    const close = after.indexOf("}");
    if (close === -1) return `Unclosed '{' in tag '${tpl}'.`;
    const token = after.slice(0, close);
    const proj =
      projectName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[.-]+|[.-]+$/g, "") || "project";
    const sample: Record<string, string> = {
      "git-sha": "0000000",
      "git-branch": "main",
      date: "20260101",
      time: "090507",
      datetime: "20260101-090507",
      timestamp: "1700000000",
      project: proj,
    };
    if (!(token in sample)) return `Unknown token {${token}}.`;
    out += sample[token];
    rest = after.slice(close + 1);
  }
  return validateImageRef(out);
}

function duplicates(items: readonly string[]): boolean {
  return new Set(items).size !== items.length;
}

/** Field errors that would make the backend refuse the project. Empty object = valid. */
export function validateProject(p: BuildProject): ProjectErrors {
  const e: ProjectErrors = {};
  const remote = isRemoteContext(p.context_dir);
  const isBake = p.kind === "bake";
  const tags = p.tags.map((t) => t.trim()).filter(Boolean);

  if (!p.name.trim()) e.name = "Name is required.";
  if (!p.context_dir.trim()) e.context_dir = "Choose a build context folder.";

  if (!isBake) {
    const df = p.dockerfile.trim();
    if (!df) e.dockerfile = "Dockerfile path is required.";
    else if (isAbsolute(df) || hasParentSegment(df)) e.dockerfile = "Use a path relative to the context.";
  }
  if (!isBake && tags.length === 0) e.tags = "At least one tag is required.";
  const unknown = unknownTagTokens(tags);
  if (unknown.length > 0) {
    e.tags = `Unknown token ${unknown.join(", ")}.`;
  } else {
    for (const t of tags) {
      const tagErr = validateTagTemplate(t, p.name);
      if (tagErr) {
        e.tags = tagErr;
        break;
      }
    }
  }

  if (remote && isBake) e.bake = "Remote contexts cannot use bake files.";
  if (isBake && p.bake_files.some((f) => isAbsolute(f.trim()) || hasParentSegment(f.trim()) || f.trim() === "")) {
    e.bake = "Bake files are relative to the context and cannot be empty.";
  } else if (isBake && p.bake_targets.some((t) => !BAKE_TARGET_RE.test(t.trim()))) {
    e.bake = "Bake target names must start with a letter or digit and use only letters, digits, '_', '.' or '-'.";
  }

  const badPlatform = p.platforms.find((x) => !PLATFORM_RE.test(x.trim()));
  if (badPlatform) e.platforms = `Not a platform: ${badPlatform}.`;

  if (!isBake) {
    const keys = p.build_args.map((a) => a.key.trim());
    if (keys.some((k) => k === "")) e.build_args = "Every build argument needs a name.";
    else if (keys.some((k) => !BUILD_ARG_NAME_RE.test(k))) {
      e.build_args = "Build argument names may only use letters, digits and '_'.";
    } else if (duplicates(keys)) e.build_args = "Build argument names must be unique.";

    if (!["", "default", "host", "none"].includes(p.network)) e.network = "Unknown network mode.";

    const secretIds = p.secrets.map((s) => s.id.trim());
    if (secretIds.some((id) => !SECRET_ID_RE.test(id))) {
      e.secrets = "Each secret id may only use letters, digits, '_', '-' and '.'.";
    } else if (duplicates(secretIds)) {
      e.secrets = "Secret ids must be unique.";
    } else if (p.secrets.some((s) => (s.source === "file" ? !isAbsolute(s.value.trim()) : !ENV_NAME_RE.test(s.value.trim())))) {
      e.secrets = "File secrets need an absolute path; env secrets need a variable name.";
    }

    if (p.add_hosts.some((h) => !ADD_HOST_RE.test(h.trim()))) e.add_hosts = "Use name:ip or name:host-gateway.";
    const labelKeys = p.labels.map((l) => l.key.trim());
    if (labelKeys.some((k) => k === "")) e.labels = "Every label needs a key.";
    else if (labelKeys.some((k) => /\s/.test(k) || k.includes("="))) e.labels = "Label keys cannot contain spaces or '='.";
    else if (duplicates(labelKeys)) e.labels = "Label keys must be unique.";
    if (p.shm_size.trim() && !SHM_SIZE_RE.test(p.shm_size.trim())) e.shm_size = "Use a number with an optional b, k, m or g.";
    if (p.ulimits.some((u) => !ULIMIT_RE.test(u.trim()))) e.ulimits = "Use name=soft or name=soft:hard (or -1), e.g. nofile=1024:2048.";
    if ([...p.cache_from, ...p.cache_to].some((c) => c.trim() && !CACHE_SPEC_RE.test(c.trim()))) {
      e.cache = "Cache specs start with type=, e.g. type=registry,ref=reg/app:cache.";
    }
  }

  if (p.output === "oci" || p.output === "tar") {
    if (isBake) e.output = "Bake builds can only load or push.";
    if (!isAbsolute(p.output_dest.trim())) e.output_dest = "Give an absolute file path for this output.";
  }
  if (p.push_after && (p.output !== "load" || tags.length === 0)) {
    e.push_after = "Push after build needs the load output and at least one tag.";
  }
  if (p.kind_cluster && (p.output !== "load" || tags.length === 0)) {
    e.kind_cluster = "Loading into kind needs the load output and a tag.";
  }
  if ((p.compose_file.trim() === "") !== (p.compose_service.trim() === "")) {
    e.compose = "Pick both a compose file and a service, or neither.";
  } else if (p.compose_file && tags.length === 0) {
    e.compose = "Attaching to a compose service needs a tag.";
  }

  if (remote && p.watch) e.watch = "Remote contexts cannot be watched.";
  if (!Number.isInteger(p.watch_debounce_ms) || p.watch_debounce_ms < 300 || p.watch_debounce_ms > 60000) {
    e.watch_debounce_ms = "Debounce must be between 300 and 60000 ms.";
  }
  return e;
}

/** Trims text fields and drops blank entries before saving. */
export function normalizeProject(p: BuildProject): BuildProject {
  const remote = isRemoteContext(p.context_dir);
  const local = !remote;
  const isBake = p.kind === "bake" && local;
  const output = isBake && (p.output === "oci" || p.output === "tar") ? "load" : p.output;
  const load = output === "load";
  const tags = p.tags.map((t) => t.trim()).filter(Boolean);
  return {
    ...p,
    kind: isBake ? "bake" : "dockerfile",
    output,
    name: p.name.trim(),
    context_dir: p.context_dir.trim(),
    dockerfile: p.dockerfile.trim() || "Dockerfile",
    tags,
    build_args: p.build_args
      .map((a) => ({ key: a.key.trim(), value: a.value }))
      .filter((a) => a.key !== ""),
    target: p.target.trim(),
    platforms: p.platforms.map((x) => x.trim()).filter(Boolean),
    secrets: p.secrets.map((s) => ({ id: s.id.trim(), source: s.source, value: s.value.trim() })),
    network: p.network.trim(),
    add_hosts: p.add_hosts.map((h) => h.trim()).filter(Boolean),
    labels: p.labels.map((l) => ({ key: l.key.trim(), value: l.value })).filter((l) => l.key !== ""),
    shm_size: p.shm_size.trim(),
    ulimits: p.ulimits.map((u) => u.trim()).filter(Boolean),
    cache_from: p.cache_from.map((c) => c.trim()).filter(Boolean),
    cache_to: p.cache_to.map((c) => c.trim()).filter(Boolean),
    builder: p.builder.trim(),
    output_dest: output === "oci" || output === "tar" ? p.output_dest.trim() : "",
    push_after: load && tags.length > 0 ? p.push_after : false,
    kind_cluster: load && tags.length > 0 ? p.kind_cluster : "",
    compose_file: p.compose_file.trim(),
    compose_service: p.compose_service.trim(),
    bake_files: p.bake_files.map((f) => f.trim()).filter(Boolean),
    bake_targets: p.bake_targets.map((t) => t.trim()).filter(Boolean),
    watch: local ? p.watch : false,
  };
}
