import React, { useCallback, useMemo } from "react";
import { openExternalUrl } from "../lib/api";
import {
  Activity,
  Bug,
  Cpu,
  ExternalLink,
  FileText,
  HardDrive,
  Layers,
  Network,
  Pause,
  Play,
  RotateCw,
  Square,
  Terminal,
  Trash2,
  Settings2,
  Globe,
  Wrench,
  AlertTriangle,
  Loader2,
} from "lucide-react";
import { Card } from "./ui/Card";
import { Button } from "./ui/Button";
import { useToast } from "./ui/Toast";
import { formatBytes, sortNames, truncateId } from "../lib/utils";
import { portChipsDetailed, type DetailedPortChip } from "../lib/portExposure";
import { useContainerOp, type PendingOp } from "../lib/containerOps";
import { useContainerStats } from "../lib/containerStore";
import { useTranslation, type TranslationKey } from "../i18n";
import type { ContainerItem, ContainerStats } from "../types";

export type ContainerAction =
  | "start"
  | "stop"
  | "restart"
  | "pause"
  | "remove";

interface ContainerCardProps {
  container: ContainerItem;
  stats?: ContainerStats;
  sizeBytes?: number;
  busy?: boolean;
  /** Pointer-down handle from `useDraggable`; omitted for non-draggable cards. */
  dragHandle?: { onPointerDown: (e: React.PointerEvent) => void };
  /** Highlight the card while it is the drag origin. */
  isDragSource?: boolean;
  compact?: boolean;
  onAction: (action: ContainerAction) => void;
  onOpenDetails: (
    tab?: "logs" | "inspect" | "stats" | "terminal",
    debug?: boolean
  ) => void;
  onEditContainer?: () => void;
  onRepairNetwork?: () => void;
  gatewayRoutes?: Array<{ domain: string; path?: string | null }> | null;
  gatewayDomain?: string | null;
}

/**
 * One published port. A published port is a link that opens it in the browser;
 * an exposed-only port (never published) is inert text. A wildcard binding gets
 * a small amber dot rather than a whole warning banner — it is worth knowing,
 * not worth shouting about.
 */
const PortChipBadge: React.FC<{ chip: DetailedPortChip; containerName: string }> = ({
  chip,
  containerName,
}) => {
  const toast = useToast();
  const { t } = useTranslation();
  const base =
    "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] leading-none";
  const tone = chip.public || chip.ephemeral
    ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
    : chip.scope === "specific"
      ? "border-sky-500/30 bg-sky-500/10 text-sky-200"
      : "border-zinc-700/60 bg-zinc-800/60 text-zinc-200";
  const scopeNote =
    chip.hostPort === null
      ? t("containers.card.port.exposedNotPublished")
      : chip.scope === "wildcard"
        ? t("containers.card.port.wildcard")
        : chip.scope === "specific"
          ? t("containers.card.port.specific", { ip: chip.hostIp ?? "" })
          : t("containers.card.port.loopback");
  const ephemeralNote = chip.ephemeral
    ? t("containers.card.port.ephemeralNote")
    : "";
  const title = `${chip.label}/${chip.protocol} — ${scopeNote}${ephemeralNote}`;

  const inner = (
    <>
      {chip.public && (
        <span
          aria-hidden="true"
          className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
        />
      )}
      {chip.hostPort !== null && chip.scope === "specific" && (
        <span
          aria-hidden="true"
          className="w-1.5 h-1.5 rounded-full bg-sky-400 shrink-0"
        />
      )}
      <span>
        {chip.hostPort !== null && chip.scope === "specific"
          ? `${chip.hostIp}:${chip.label}`
          : chip.label}
      </span>
      {chip.protocol !== "tcp" && (
        <span className="text-zinc-400">/{chip.protocol}</span>
      )}
      {chip.ephemeral && (
        <span className="rounded bg-amber-500/20 px-1 py-0.5 text-[9px] uppercase tracking-wider text-amber-300">
          {t("containers.card.port.ephemeralBadge")}
        </span>
      )}
      {chip.url && <ExternalLink className="w-2.5 h-2.5 opacity-60" />}
    </>
  );

  /**
   * A `target="_blank"` anchor does not leave the Tauri webview — it either
   * does nothing or opens a second app window. Hand the URL to the shell
   * plugin instead, which runs the desktop's own opener (`xdg-open`).
   * The href stays so the URL is still visible, copyable and middle-clickable.
   */
  const openInBrowser = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!chip.url) return;
      openExternalUrl(chip.url).catch((err) => {
        // A failed open used to be invisible; say what happened and hand the
        // user the URL so the click is never a dead end.
        toast.error(t("containers.card.openBrowserError"), `${chip.url} — ${err}`);
      });
    },
    [chip.url, toast, t]
  );

  if (!chip.url) {
    return (
      <span className={`${base} ${tone}`} title={title}>
        {inner}
      </span>
    );
  }

  return (
    <a
      href={chip.url}
      target="_blank"
      rel="noreferrer"
      title={t("containers.card.port.openTitle", { title })}
      aria-label={t("containers.card.port.openAria", {
        name: containerName,
        port: String(chip.hostPort ?? ""),
      })}
      onClick={openInBrowser}
      className={`${base} ${tone} hover:border-blue-500/60 hover:text-white transition-colors`}
    >
      {inner}
    </a>
  );
};

const PENDING_KEYS: Record<string, [TranslationKey, TranslationKey]> = {
  start: ["containers.card.pending.starting", "containers.card.pending.waitingStart"],
  stop: ["containers.card.pending.stopping", "containers.card.pending.waitingStop"],
  restart: ["containers.card.pending.restarting", "containers.card.pending.waitingRestart"],
  pause: ["containers.card.pending.pausing", "containers.card.pending.waitingPause"],
  unpause: ["containers.card.pending.resuming", "containers.card.pending.waitingResume"],
  remove: ["containers.card.pending.removing", "containers.card.pending.waitingRemove"],
};

function translateOpVerb(op: string, t: (k: TranslationKey) => string): string {
  switch (op) {
    case "start":
      return t("containers.ops.verb.start");
    case "stop":
      return t("containers.ops.verb.stop");
    case "restart":
      return t("containers.ops.verb.restart");
    case "pause":
      return t("containers.ops.verb.pause");
    case "unpause":
      return t("containers.ops.verb.unpause");
    case "remove":
      return t("containers.ops.verb.remove");
    default:
      return op;
  }
}

/**
 * Replaces the lifecycle buttons while an action is in flight: a spinning
 * indicator for the running call, a slower dimmed one while it waits for a
 * concurrency slot. The card stays interactive for logs/details.
 */
const PendingIndicator: React.FC<{ pending: PendingOp; name: string }> = ({
  pending,
  name,
}) => {
  const { t } = useTranslation();
  const [activeKey, waitingKey] = PENDING_KEYS[pending.op] ?? [
    "containers.card.pending.working",
    "containers.card.pending.waiting",
  ];
  const queued = pending.phase === "queued";
  const label = t(queued ? waitingKey : activeKey);
  return (
    <span
      role="status"
      aria-live="polite"
      aria-label={`${name}: ${label}`}
      title={label}
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium ${
        queued
          ? "border-zinc-700/70 bg-zinc-800/60 text-zinc-400"
          : "border-blue-500/40 bg-blue-500/10 text-blue-300"
      }`}
    >
      <Loader2
        className={`w-3.5 h-3.5 animate-spin ${queued ? "opacity-60 [animation-duration:2s]" : ""}`}
      />
      <span className="whitespace-nowrap">{label}</span>
    </span>
  );
};

/**
 * One container, rendered identically whether it sits in the flat list or
 * inside a group card. `compact` trims the padding and tightens the stats grid
 * for the nested case; the figures themselves stay, because the group header's
 * aggregate pills are a summary, not a replacement for per-container data.
 */
export const ContainerCard = React.memo<ContainerCardProps>(function ContainerCard({
  container: c,
  stats: statsProp,
  sizeBytes,
  busy: busyProp = false,
  dragHandle,
  isDragSource = false,
  compact = false,
  onAction,
  onOpenDetails,
  onEditContainer,
  onRepairNetwork,
  gatewayRoutes: propGatewayRoutes,
  gatewayDomain,
}) {
  const isRunning = c.state === "running";
  const name = c.name.replace(/^\//, "");
  const toast = useToast();
  const { t, translateStatus } = useTranslation();
  // Subscribed per card, so a group pass or 2s stats tick only re-renders the
  // specific cards it touches.
  const pending = useContainerOp(c.id);
  const liveStats = useContainerStats(c.id);
  const stats = statsProp ?? liveStats;
  const busy = busyProp || !!pending;

  // Combine gatewayDomain (legacy single prop) and gatewayRoutes (list)
  const activeRoutes = useMemo(() => {
    if (propGatewayRoutes && propGatewayRoutes.length > 0) {
      return propGatewayRoutes;
    }
    if (gatewayDomain) {
      return [{ domain: gatewayDomain, path: null }];
    }
    return [];
  }, [propGatewayRoutes, gatewayDomain]);

  const handleOpenRoute = useCallback(
    (domain: string, path?: string | null) => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!isRunning) return;
      const url = `https://${domain}${path || ""}`;
      openExternalUrl(url).catch((err) => {
        toast.error(t("containers.card.openBrowserError"), `${url} — ${err}`);
      });
    },
    [isRunning, toast, t]
  );

  // One chip per published port: the host→container mapping is readable at a
  // glance, and clicking a published port opens it in the browser.
  const chips = useMemo(() => portChipsDetailed(c), [c]);

  return (
    <Card
      data-container-card={c.id}
      className={`flex flex-col lg:flex-row lg:items-center justify-between transition-colors duration-150 ${
        compact ? "gap-3 p-3" : "gap-5 p-4"
      } ${
        dragHandle ? "cursor-grab active:cursor-grabbing" : ""
      } ${
        isDragSource
          ? "opacity-50 border-indigo-500/60"
          : "hover:border-zinc-700/80"
      }`}
      {...(dragHandle ?? {})}
    >
      {/* Left: identity (Status dot + Name + ID on row 1, Image on row 2) */}
      <div className={`flex items-start min-w-0 flex-1 lg:max-w-[340px] xl:max-w-[420px] ${compact ? "gap-2.5" : "gap-3.5"}`}>
        <div
          className={`shrink-0 rounded-xl bg-zinc-800/80 border border-zinc-700/60 flex items-center justify-center text-zinc-300 mt-0.5 ${
            compact ? "w-8 h-8" : "w-9 h-9"
          }`}
        >
          <Layers className={compact ? "w-4 h-4" : "w-4.5 h-4.5"} />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            {/* Status indicator dot positioned directly in front of the container name */}
            <span
              className="relative flex h-2.5 w-2.5 shrink-0"
              title={
                pending
                  ? t("containers.card.statusPending", {
                      state: translateStatus(c.state),
                      op: translateOpVerb(pending.op, t),
                    })
                  : t("containers.card.status", { state: translateStatus(c.state) })
              }
            >
              {pending && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400 opacity-60" />
              )}
              <span
                className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                  pending
                    ? "bg-blue-400"
                    : isRunning
                    ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]"
                    : c.state.includes("pause")
                    ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.6)]"
                    : c.state.includes("restart")
                    ? "bg-blue-400 shadow-[0_0_6px_rgba(96,165,250,0.6)]"
                    : "bg-zinc-500"
                }`}
              />
            </span>

            <span
              className={`font-semibold text-white tracking-tight truncate ${
                compact ? "text-sm" : "text-sm"
              }`}
              title={name}
            >
              {name}
            </span>

            <span className="font-mono text-[11px] text-zinc-400 shrink-0">
              {truncateId(c.id)}
            </span>
          </div>
          <div className="flex items-center text-xs text-zinc-400 pl-4.5">
            <span
              className="truncate font-mono text-[11px] text-zinc-400 hover:text-zinc-300 transition-colors"
              title={c.image}
            >
              {c.image}
            </span>
          </div>
        </div>
      </div>

      {/* Middle: Metrics on top row (CPU, MEMORY, STORAGE), Network & Port tags on bottom row */}
      <div className="flex flex-col gap-1.5 flex-1 min-w-0 lg:px-2">
        {/* Row 1: CPU, Memory, Storage */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950/60 border border-zinc-800/80 font-mono text-[11px] text-zinc-300">
            <Cpu className="w-3 h-3 text-blue-400 shrink-0" />
            <span className="text-zinc-500 text-[10px] font-sans uppercase font-medium mr-0.5">{t("containers.card.cpu")}</span>
            <span>{isRunning && stats ? `${stats.cpu_percent.toFixed(1)}%` : "—"}</span>
          </div>

          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950/60 border border-zinc-800/80 font-mono text-[11px] text-zinc-300">
            <Activity className="w-3 h-3 text-emerald-400 shrink-0" />
            <span className="text-zinc-500 text-[10px] font-sans uppercase font-medium mr-0.5">{t("containers.card.mem")}</span>
            <span>{isRunning && stats ? formatBytes(stats.mem_usage) : "—"}</span>
          </div>

          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950/60 border border-zinc-800/80 font-mono text-[11px] text-zinc-300">
            <HardDrive className="w-3 h-3 text-amber-400 shrink-0" />
            <span className="text-zinc-500 text-[10px] font-sans uppercase font-medium mr-0.5">{t("containers.card.disk")}</span>
            <span>{sizeBytes === undefined ? "—" : formatBytes(sizeBytes)}</span>
          </div>
        </div>

        {/* Row 2: Network badge at start, followed by published Ports */}
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          {/* Network badge / Repair Network button if broken */}
          {c.broken_networks && c.broken_networks.length > 0 ? (
            sortNames(c.broken_networks).map((net) => (
              <button
                key={`broken-${net}`}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRepairNetwork?.();
                }}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 transition-colors font-mono text-[10px] font-medium cursor-pointer shadow-sm shadow-amber-950/30"
                title={t("containers.card.brokenNetworkTitle", { net })}
              >
                <AlertTriangle className="w-2.5 h-2.5 text-amber-400 shrink-0" />
                <span className="font-semibold">{t("containers.card.fixNetwork", { net })}</span>
                <Wrench className="w-2.5 h-2.5 text-amber-300 shrink-0 opacity-80" />
              </button>
            ))
          ) : c.networks && c.networks.length > 0 ? (
            sortNames(c.networks).map((net) => (
              <span
                key={net}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/10 border border-indigo-500/25 text-indigo-300 font-mono text-[10px] font-medium"
                title={t("containers.card.connectedNetwork", { net })}
              >
                <Network className="w-2.5 h-2.5 text-indigo-400" />
                <span>{net}</span>
              </span>
            ))
          ) : (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-900 border border-zinc-800 text-zinc-400 font-mono text-[10px]"
              title={t("containers.card.defaultBridge")}
            >
              <Network className="w-2.5 h-2.5 text-zinc-500" />
              <span>bridge</span>
            </span>
          )}

          {/* Published port tags */}
          {chips.length === 0 ? (
            <span className="text-[11px] text-zinc-600 font-mono italic">{t("containers.card.noPublishedPorts")}</span>
          ) : (
            chips.map((chip, i) => (
              <div key={`${chip.hostPort}-${chip.containerPort}-${chip.protocol}-${i}`} className="inline-flex items-center gap-1">
                <PortChipBadge
                  chip={chip}
                  containerName={name}
                />
              </div>
            ))
          )}
        </div>

        {/* Row 3: Dedicated row for Gateway Virtual Domain Routes */}
        {activeRoutes.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            {activeRoutes.map((r: { domain: string; path?: string | null }, i: number) => {
              const routeUrl = `https://${r.domain}${r.path || ""}`;
              if (!isRunning) {
                return (
                  <span
                    key={`${r.domain}-${i}`}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-zinc-900/80 border border-zinc-800 text-zinc-500 font-mono text-[10px] font-medium cursor-not-allowed select-none opacity-60"
                    title={t("containers.card.gatewayStoppedTitle", { url: routeUrl })}
                  >
                    <Globe className="w-2.5 h-2.5 text-zinc-600 shrink-0" />
                    <span>{r.domain}{r.path || ""}</span>
                  </span>
                );
              }

              return (
                <a
                  key={`${r.domain}-${i}`}
                  href={routeUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={handleOpenRoute(r.domain, r.path)}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-violet-500/15 border border-violet-500/30 text-violet-300 font-mono text-[10px] font-medium hover:bg-violet-500/25 hover:border-violet-400/50 hover:text-white transition cursor-pointer shadow-sm shadow-violet-950/30"
                  title={t("containers.card.gatewayOpenTitle", { url: routeUrl })}
                >
                  <Globe className="w-2.5 h-2.5 text-violet-400 shrink-0" />
                  <span>{r.domain}{r.path || ""}</span>
                  <ExternalLink className="w-2.5 h-2.5 opacity-60 shrink-0" />
                </a>
              );
            })}
          </div>
        )}
      </div>

      {/* Right: actions */}
      <div
        className={`flex items-center gap-1.5 ${
          compact ? "shrink-0" : "self-end lg:self-center shrink-0"
        }`}
      >
        {pending ? (
          <PendingIndicator pending={pending} name={name} />
        ) : isRunning ? (
          <>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onOpenDetails("terminal")}
              title={t("containers.card.action.shellTitle")}
              aria-label={t("containers.card.action.shellAria", { name })}
              disabled={busy}
              className="text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10"
            >
              <Terminal className="w-4 h-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onAction("pause")}
              disabled={busy}
              title={t("containers.card.action.pauseTitle")}
              aria-label={t("containers.card.action.pauseAria", { name })}
              className="text-amber-400 hover:text-amber-300 hover:bg-amber-500/10"
            >
              <Pause className="w-4 h-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onAction("stop")}
              disabled={busy}
              title={t("containers.card.action.stopTitle")}
              aria-label={t("containers.card.action.stopAria", { name })}
              className="text-rose-400 hover:text-rose-300 hover:bg-rose-500/10"
            >
              <Square className="w-4 h-4 fill-current" />
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onAction("start")}
              disabled={busy}
              title={t("containers.card.action.startTitle")}
              aria-label={t("containers.card.action.startAria", { name })}
              className="text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10"
            >
              <Play className="w-4 h-4 fill-current" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onOpenDetails("terminal", true)}
              disabled={busy}
              title={t("containers.card.action.debugTitle")}
              aria-label={t("containers.card.action.debugAria", { name })}
              className="text-amber-400 hover:text-amber-300 hover:bg-amber-500/10"
            >
              <Bug className="w-4 h-4" />
            </Button>
          </>
        )}

        <Button
          variant="ghost"
          size="icon"
          onClick={() => onAction("restart")}
          disabled={busy}
          title={t("containers.card.action.restartTitle")}
          aria-label={t("containers.card.action.restartAria", { name })}
          className="text-blue-400 hover:text-blue-300 hover:bg-blue-500/10"
        >
          <RotateCw className="w-4 h-4" />
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onClick={() => onOpenDetails("logs")}
          title={t("containers.card.action.logsTitle")}
          aria-label={t("containers.card.action.logsAria", { name })}
          className="text-zinc-400 hover:text-white"
        >
          <FileText className="w-4 h-4" />
        </Button>

        {onEditContainer && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onEditContainer}
            title={t("containers.card.action.editTitle")}
            aria-label={t("containers.card.action.editAria", { name })}
            className="text-amber-400 hover:text-amber-300 hover:bg-amber-500/10"
          >
            <Settings2 className="w-4 h-4" />
          </Button>
        )}

        <Button
          variant="ghost"
          size="icon"
          onClick={() => onAction("remove")}
          disabled={busy}
          title={t("containers.card.action.deleteTitle")}
          aria-label={t("containers.card.action.deleteAria", { name })}
          className="text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10"
        >
          <Trash2 className="w-4 h-4" />
        </Button>
      </div>
    </Card>
  );
});
