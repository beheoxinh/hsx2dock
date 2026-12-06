/**
 * Published-port presentation.
 *
 * Docker publishes `-p 8080:80` on every interface (`0.0.0.0` and `[::]`).
 * Those listeners are DNAT rules, so they bypass ufw/firewalld — worth knowing
 * about, which is why a wildcard binding is marked on the card, but not worth a
 * page-wide banner. This module is the single place that decides which
 * bindings count as public and how a binding is labelled, so the card badge
 * and any future surface cannot drift apart.
 *
 * Pure logic only: no DOM, no Tauri IPC, no engine.
 */
import type { PublishedPort } from "../types";

/** Linux rootless `pasta` ephemeral port range (`net.ipv4.ip_local_port_range`). */
export const EPHEMERAL_PORT_MIN = 32768;
export const EPHEMERAL_PORT_MAX = 60999;

/** True when `port` falls inside the default Linux ephemeral port range. */
export function isEphemeralHostPort(port: number | null | undefined): boolean {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= EPHEMERAL_PORT_MIN &&
    port <= EPHEMERAL_PORT_MAX
  );
}

/** True when a port string (`"40000"` or `"32000-33000"`) overlaps the ephemeral range. */
export function portSpecHasEphemeral(portSpec: string): boolean {
  const trimmed = portSpec.trim();
  if (!trimmed) return false;
  const parts = trimmed.split("-");
  if (parts.length === 1) {
    if (!/^\d+$/.test(trimmed)) return false;
    return isEphemeralHostPort(Number.parseInt(trimmed, 10));
  }
  if (parts.length === 2 && /^\d+$/.test(parts[0].trim()) && /^\d+$/.test(parts[1].trim())) {
    const start = Number.parseInt(parts[0].trim(), 10);
    const end = Number.parseInt(parts[1].trim(), 10);
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    return lo <= EPHEMERAL_PORT_MAX && hi >= EPHEMERAL_PORT_MIN;
  }
  return false;
}

/** Bind addresses that mean "listen on every interface". */
const WILDCARD_HOSTS = new Set([
  "",
  "0.0.0.0",
  "::",
  "[::]",
  "*",
  "0:0:0:0:0:0:0:0",
]);

export type BindingScope = "wildcard" | "loopback" | "specific";

/** True when the engine bound the port on every interface, not just loopback. */
export function isPublicBinding(hostIp?: string | null): boolean {
  return WILDCARD_HOSTS.has((hostIp ?? "").trim().toLowerCase());
}

/** True when the bind address is loopback (`127.0.0.0/8`, `::1`, or `localhost`). */
export function isLoopbackBinding(hostIp?: string | null): boolean {
  const ip = (hostIp ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return false;
  if (ip === "::1" || ip === "localhost" || ip === "0:0:0:0:0:0:0:1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
    return ip.split(".").every((octet) => Number(octet) <= 255);
  }
  return false;
}

/** Classifies a host bind IP into wildcard, loopback, or a specific LAN/host IP. */
export function bindingScope(hostIp?: string | null): BindingScope {
  if (isPublicBinding(hostIp)) return "wildcard";
  if (isLoopbackBinding(hostIp)) return "loopback";
  return "specific";
}

function formatHostForUrl(hostIp: string): string {
  const clean = hostIp.trim().replace(/^\[|\]$/g, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

/**
 * A binding as the card should render it: one row per published port, with the
 * bits the user actually needs (which host port maps where, and whether it is
 * reachable beyond this machine).
 */
export interface PortChip {
  /** Host port to open in the browser; null for an exposed-only port. */
  hostPort: number | null;
  containerPort: number;
  protocol: string;
  /** True when bound on every interface (reachable from the network). */
  public: boolean;
  /** `8080 → 80` or just `443` when the port is not published. */
  label: string;
  /** URL to open, when the binding is reachable from this machine. */
  url: string | null;
}

export interface DetailedPortChip extends PortChip {
  hostIp: string;
  scope: BindingScope;
  ephemeral: boolean;
}

/** The port fields `portChips` reads — a subset of `ContainerItem`. */
export interface PortSource {
  published_ports?: PublishedPort[];
  ports?: string;
}

/**
 * Turns a container's structured bindings into render-ready chips with binding
 * scope (`wildcard` / `loopback` / `specific`) and ephemeral port metadata.
 */
export function portChipsDetailed(container: PortSource): DetailedPortChip[] {
  const structured = container.published_ports ?? [];
  if (structured.length > 0) {
    return structured.map((p) => {
      const proto = (p.protocol ?? "").trim() || "tcp";
      const hostIp = (p.host_ip ?? "").trim();
      const scope = bindingScope(hostIp);
      const publicBinding = scope === "wildcard";
      const urlHost = scope === "specific" ? formatHostForUrl(hostIp) : "localhost";
      return {
        hostPort: p.host_port,
        containerPort: p.container_port,
        protocol: proto,
        public: publicBinding,
        hostIp,
        scope,
        ephemeral: isEphemeralHostPort(p.host_port),
        label: `${p.host_port} → ${p.container_port}`,
        // Only TCP has a browsable scheme; udp/sctp ports have no URL.
        url: proto === "tcp" ? `http://${urlHost}:${p.host_port}` : null,
      };
    });
  }

  // Legacy fallback: `8080->80/tcp, 443/tcp`.
  return parseLegacyPorts(container.ports ?? "");
}

/**
 * Turn a container's structured bindings into render-ready chips.
 *
 * Loopback bindings get a `localhost` URL; wildcard bindings get one too, since
 * a listener on every interface is by definition reachable on localhost. Ports
 * that are only exposed (never published) have no URL.
 *
 * Falls back to parsing the legacy `ports` string for containers whose summary
 * came from an older backend, so the card never regresses to raw text.
 */
export function portChips(container: PortSource): PortChip[] {
  return portChipsDetailed(container).map(
    ({ hostPort, containerPort, protocol, public: isPub, label, url }) => ({
      hostPort,
      containerPort,
      protocol,
      public: isPub,
      label,
      url,
    })
  );
}

/** Parse `docker ps`-style port text when no structured data is available. */
function parseLegacyPorts(ports: string): DetailedPortChip[] {
  if (!ports?.trim()) return [];

  return ports
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const [left, right] = part.includes("->") ? part.split("->") : [null, part];
      const [portText, protoText] = (right ?? "").split("/");
      const containerPort = Number.parseInt(portText ?? "", 10);
      if (Number.isNaN(containerPort)) return [];

      const proto = (protoText ?? "tcp").trim() || "tcp";
      // `0.0.0.0:8080`, `127.0.0.1:8080`, `[::1]:8080`, or bare `8080`.
      const hostPort = left
        ? Number.parseInt(left.split(":").pop() ?? "", 10)
        : NaN;
      const published = !Number.isNaN(hostPort);
      const ip = left?.includes(":") ? left.slice(0, left.lastIndexOf(":")).trim() : "";
      const scope: BindingScope = published ? bindingScope(ip) : "loopback";
      const isPublic = published && scope === "wildcard";
      const urlHost = scope === "specific" ? formatHostForUrl(ip) : "localhost";

      return [
        {
          hostPort: published ? hostPort : null,
          containerPort,
          protocol: proto,
          public: isPublic,
          hostIp: ip,
          scope,
          ephemeral: published && isEphemeralHostPort(hostPort),
          label: published
            ? `${hostPort} → ${containerPort}`
            : `${containerPort}`,
          url: published && proto === "tcp" ? `http://${urlHost}:${hostPort}` : null,
        },
      ];
    });
}
