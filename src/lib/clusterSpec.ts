/**
 * Pure helpers for the kind cluster wizard: the default spec, field
 * validation hints, preset handling and the local registry ref mapping.
 * Mirrors `kind_spec` / `kind_registry` on the Rust side; the backend stays
 * the authority (its preview `errors` decide whether a cluster can be made).
 */
import type { ClusterPreset, ClusterSpec, HostMountSpec, PortMappingSpec } from "../types";
import { t } from "../i18n/core.ts";

export const MAX_NODES = 10;
export const CONTROL_PLANE_OPTIONS = [1, 3, 5] as const;
/** Host ports the app reserves for its own API forwards. */
export const RESERVED_HOST_PORTS = { min: 16443, max: 16999 } as const;
/** Ephemeral range that is never forwarded to the host. */
export const UNFORWARDED_HOST_PORTS = { min: 32768, max: 60999 } as const;
export const PORT_RANGE_HINT =
  "Host ports 16443–16999 are reserved; 32768–60999 are not forwarded to the host.";
export function portRangeHint(): string {
  return t("kubernetes.lib.spec.portRangeHint");
}
/** Rough working-set estimate per kind node, shown as a hint only. */
export const RAM_PER_NODE_GB = 1.5;
export const LOCAL_REGISTRY_HOST = "localhost:5001";

const NAME_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const FEATURE_GATE_PATTERN = /^[A-Za-z][A-Za-z0-9]*=(true|false)$/;
const PROTOCOLS = new Set(["TCP", "UDP", "SCTP"]);

function isValidIpv4(ip: string): boolean {
  const m = IPV4_PATTERN.exec(ip);
  if (!m) return false;
  return m.slice(1, 5).every((o) => Number(o) <= 255);
}

function isValidIpv6(ip: string): boolean {
  if (!ip || ip.includes(":::")) return false;
  const halves = ip.split("::");
  if (halves.length > 2) return false;
  const parseGroups = (part: string, allowIpv4Tail: boolean): number | null => {
    if (!part) return 0;
    const segs = part.split(":");
    let count = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (allowIpv4Tail && i === segs.length - 1 && seg.includes(".")) {
        if (!isValidIpv4(seg)) return null;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(seg)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };
  if (halves.length === 1) {
    return parseGroups(halves[0], true) === 8;
  }
  const left = parseGroups(halves[0], false);
  const right = parseGroups(halves[1], true);
  return left !== null && right !== null && left + right < 8;
}

export function defaultClusterSpec(): ClusterSpec {
  return {
    image: null,
    controlPlanes: 1,
    workers: 0,
    ingress: false,
    ingressHttpPort: 18080,
    ingressHttpsPort: 18443,
    portMappings: [],
    mounts: [],
    podSubnet: null,
    serviceSubnet: null,
    featureGates: [],
    localRegistry: false,
  };
}

/** Spec pre-filled from Settings → Kubernetes defaults (total node count, image). */
export function specFromDefaults(totalNodes: number, image: string): ClusterSpec {
  const nodes = Math.min(MAX_NODES, Math.max(1, Math.round(totalNodes) || 1));
  return { ...defaultClusterSpec(), image: image.trim() || null, workers: nodes - 1 };
}

/** Deep copy, so editing a form never mutates a preset or a saved spec. */
export function cloneSpec(spec: ClusterSpec): ClusterSpec {
  return {
    ...spec,
    portMappings: spec.portMappings.map((p) => ({ ...p })),
    mounts: spec.mounts.map((m) => ({ ...m })),
    featureGates: [...spec.featureGates],
  };
}

export function totalNodes(spec: ClusterSpec): number {
  return spec.controlPlanes + spec.workers;
}

/** Largest worker count allowed next to the chosen control-plane count. */
export function maxWorkers(controlPlanes: number): number {
  return MAX_NODES - controlPlanes;
}

export function sameSpec(a: ClusterSpec, b: ClusterSpec): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Applies a preset: a fresh copy of its spec, so the preset itself stays untouched. */
export function applyPreset(preset: ClusterPreset): ClusterSpec {
  return cloneSpec({ ...defaultClusterSpec(), ...preset.spec });
}

/** A user preset built from the wizard's current spec. */
export function presetFromSpec(name: string, description: string, spec: ClusterSpec): ClusterPreset {
  return {
    name: name.trim(),
    description: description.trim(),
    builtin: false,
    spec: cloneSpec(spec),
  };
}

export function validateClusterName(name: string): string | null {
  const value = name.trim();
  if (!value) return t("kubernetes.lib.spec.nameRequired");
  // Mirrors `check_cluster_name` in kind.rs: the name reaches kind arguments
  // and node-state paths.
  if (!NAME_PATTERN.test(value) || value.includes("..")) {
    return t("kubernetes.lib.spec.namePattern");
  }
  if (value.length > 50) return t("kubernetes.lib.spec.nameMax");
  return null;
}

export function validatePresetName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return t("kubernetes.lib.spec.presetNameRequired");
  if (trimmed.length > 60) return t("kubernetes.lib.spec.presetNameLength");
  return null;
}

export function validateImage(image: string | null): string | null {
  if (image === null) return null;
  if (!image || image.length > 255 || /[\s"'\\]/.test(image)) {
    return t("kubernetes.lib.spec.imageInvalid");
  }
  return null;
}

export function validateContainerPort(port: number): string | null {
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? null
    : t("kubernetes.lib.spec.portRange");
}

/** Host port check; the reserved and unforwarded ranges get a specific message. */
export function validateHostPort(port: number): string | null {
  const base = validateContainerPort(port);
  if (base) return base;
  if (port >= RESERVED_HOST_PORTS.min && port <= RESERVED_HOST_PORTS.max) {
    return t("kubernetes.lib.spec.portReserved");
  }
  if (port >= UNFORWARDED_HOST_PORTS.min && port <= UNFORWARDED_HOST_PORTS.max) {
    return t("kubernetes.lib.spec.portUnforwarded");
  }
  return null;
}

/** Empty means "no subnet" (kind default); anything else must be an IPv4 or IPv6 CIDR. */
export function validateCidr(cidr: string | null): string | null {
  const value = (cidr ?? "").trim();
  if (!value) return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1 || value.indexOf("/", slash + 1) !== -1) {
    return t("kubernetes.lib.spec.cidrFormat");
  }
  const ip = value.slice(0, slash);
  const lenStr = value.slice(slash + 1);
  if (!/^\d+$/.test(lenStr)) {
    return t("kubernetes.lib.spec.cidrFormat");
  }
  const prefix = Number(lenStr);
  if (IPV4_PATTERN.test(ip)) {
    if (!isValidIpv4(ip) || prefix > 32) return t("kubernetes.lib.spec.cidrIpv4Invalid");
    return null;
  }
  if (ip.includes(":")) {
    if (!isValidIpv6(ip) || prefix > 128) return t("kubernetes.lib.spec.cidrIpv6Invalid");
    return null;
  }
  return t("kubernetes.lib.spec.cidrFormat");
}

export function validateFeatureGate(gate: string): string | null {
  return FEATURE_GATE_PATTERN.test(gate.trim())
    ? null
    : t("kubernetes.lib.spec.featureGateFormat");
}

export function validateMount(mount: HostMountSpec): string | null {
  const host = mount.hostPath.trim();
  if (!host) return t("kubernetes.lib.spec.mountHostRequired");
  if (!(host.startsWith("/") || /^[A-Za-z]:[\\/]/.test(host)) || mount.hostPath.includes("..")) {
    return t("kubernetes.lib.spec.mountHostAbsolute");
  }
  const target = mount.containerPath.trim();
  if (!target.startsWith("/") || mount.containerPath.includes("..") || target === "/") {
    return t("kubernetes.lib.spec.mountContainerAbsolute");
  }
  if (
    target === "/var/lib/containerd" ||
    target.startsWith("/var/lib/containerd/") ||
    target === "/etc/kubernetes" ||
    target.startsWith("/etc/kubernetes/")
  ) {
    return t("kubernetes.lib.spec.mountManaged", { path: mount.containerPath });
  }
  return null;
}

/**
 * Every field-level problem in the spec, as readable lines. Backend preview
 * errors are separate; these are the checks the form can make up front.
 */
export function validateSpec(spec: ClusterSpec): string[] {
  const issues: string[] = [];
  const imageIssue = validateImage(spec.image);
  if (imageIssue) issues.push(imageIssue);
  if (!(CONTROL_PLANE_OPTIONS as readonly number[]).includes(spec.controlPlanes)) {
    issues.push(t("kubernetes.lib.spec.controlPlanesInvalid"));
  }
  if (totalNodes(spec) > MAX_NODES) {
    issues.push(t("kubernetes.lib.spec.maxNodes", { max: MAX_NODES }));
  }
  if (spec.ingress) {
    for (const port of [spec.ingressHttpPort, spec.ingressHttpsPort]) {
      const issue = validateHostPort(port);
      if (issue) issues.push(t("kubernetes.lib.spec.ingressPortIssue", { port, issue }));
    }
  }
  spec.portMappings.forEach((p, i) => {
    const c = validateContainerPort(p.containerPort);
    if (c) issues.push(t("kubernetes.lib.spec.portMappingContainerIssue", { index: i + 1, issue: c }));
    if (!PROTOCOLS.has((p.protocol ?? "").toUpperCase())) {
      issues.push(t("kubernetes.lib.spec.portMappingProtocolInvalid", { index: i + 1 }));
    }
    const h = validateHostPort(p.hostPort);
    if (h) issues.push(t("kubernetes.lib.spec.portMappingHostIssue", { index: i + 1, issue: h }));
  });
  const hostPorts: { port: number; proto: string }[] = [
    ...(spec.ingress
      ? [
          { port: spec.ingressHttpPort, proto: "TCP" },
          { port: spec.ingressHttpsPort, proto: "TCP" },
        ]
      : []),
    ...spec.portMappings.map((p) => ({
      port: p.hostPort,
      proto: (p.protocol || "TCP").toUpperCase(),
    })),
  ];
  const seen = new Set<string>();
  for (const { port, proto } of hostPorts) {
    const key = `${port}/${proto}`;
    if (seen.has(key)) {
      issues.push(t("kubernetes.lib.spec.hostPortDuplicate", { port, proto }));
    }
    seen.add(key);
  }
  const podIssue = validateCidr(spec.podSubnet);
  if (podIssue) issues.push(t("kubernetes.lib.spec.podSubnetIssue", { issue: podIssue }));
  const svcIssue = validateCidr(spec.serviceSubnet);
  if (svcIssue) issues.push(t("kubernetes.lib.spec.serviceSubnetIssue", { issue: svcIssue }));
  spec.featureGates.forEach((g) => {
    const issue = validateFeatureGate(g);
    if (issue) issues.push(t("kubernetes.lib.spec.featureGateIssue", { gate: g, issue }));
  });
  const mountTargets = new Set<string>();
  spec.mounts.forEach((m, i) => {
    const issue = validateMount(m);
    if (issue) {
      issues.push(t("kubernetes.lib.spec.mountIssue", { index: i + 1, issue }));
      return;
    }
    const norm = m.containerPath.trim().replace(/\/+$/, "");
    if (mountTargets.has(norm)) {
      issues.push(
        t("kubernetes.lib.spec.mountContainerDuplicate", {
          index: i + 1,
          path: m.containerPath,
        })
      );
    } else {
      mountTargets.add(norm);
    }
  });
  return issues;
}

/** Starting values for a new row in the port mappings table. */
export const NEW_PORT_MAPPING: PortMappingSpec = { containerPort: 80, hostPort: 8080, protocol: "TCP" };
export const NEW_MOUNT: HostMountSpec = { hostPath: "", containerPath: "", readOnly: false };

/**
 * Mirror of the backend's local registry ref: `nginx:1.27` becomes
 * `localhost:5001/nginx:1.27`, a registry host is dropped, `library/` is
 * stripped and a missing tag becomes `:latest`. Null for an empty reference.
 */
export function localRegistryRef(image: string): string | null {
  const trimmed = image.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const noDigest = trimmed.split("@")[0];
  const slash = noDigest.indexOf("/");
  const first = slash === -1 ? "" : noDigest.slice(0, slash);
  const rest = slash === -1 ? noDigest : noDigest.slice(slash + 1);
  const hasHost = first.includes(".") || first.includes(":") || first === "localhost";
  const path = (hasHost ? rest : noDigest).replace(/^library\//, "");
  const last = path.slice(path.lastIndexOf("/") + 1);
  return `${LOCAL_REGISTRY_HOST}/${last.includes(":") ? path : `${path}:latest`}`;
}
