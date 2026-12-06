import React from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  BellRing,
  Copy,
  Download,
  Ellipsis,
  Eye,
  EyeOff,
  FileKey2,
  FolderOpen,
  GitMerge,
  Hammer,
  HeartPulse,
  Layers,
  Loader2,
  PackageCheck,
  PanelRightOpen,
  Pin,
  PinOff,
  Play,
  Power,
  RotateCw,
  SlidersHorizontal,
  Square,
  Tags,
} from "lucide-react";
import { ClusterOverflowMenu, type OverflowItem } from "../k8s/ClusterOverflowMenu";
import { IconAction, IconBadge, InfoCell, PortChip, STATUS_STYLE } from "./composeUi";
import { Sparkline } from "./Sparkline";
import {
  projectCounts,
  projectHealth,
  projectPorts,
  projectStatus,
} from "../../lib/composeProject";
import type { ProjectHistory } from "../../lib/composeHistory";
import { cn, formatBytes } from "../../lib/utils";
import type { ComposeImageUpdate, ComposeProjectInfo } from "../../types";
import { useTranslation } from "../../i18n";

/**
 * Handlers receive their project, so the page can pass one stable function per
 * action instead of a closure per row. Numbers are primitives so that React.memo
 * skips the card when a stats tick did not change this project's values.
 */
type ProjectHandler = (p: ComposeProjectInfo) => void;

export interface ComposeProjectCardProps {
  project: ComposeProjectInfo;
  busy: boolean;
  /** Summed over the project's containers in the last stats tick; sampled = containers seen. */
  cpu: number;
  mem: number;
  sampled: number;
  /** CPU and memory samples recorded for this project (sparklines). */
  history: ProjectHistory;
  /** Unacknowledged compose alerts for this project, and the newest one's text. */
  alertCount: number;
  latestAlert?: string;
  /** Services whose registry image is newer than the local one. */
  updates: ComposeImageUpdate[];
  onOpen: ProjectHandler;
  onUp: ProjectHandler;
  onUpOptions: ProjectHandler;
  onRestart: ProjectHandler;
  onStop: ProjectHandler;
  onDown: ProjectHandler;
  onPull: ProjectHandler;
  onBuild: ProjectHandler;
  onPullUpdates: ProjectHandler;
  onShowAlerts: ProjectHandler;
  onStartWatch: ProjectHandler;
  onStopWatch: ProjectHandler;
  onExport: ProjectHandler;
  onTogglePin: ProjectHandler;
  onCopyPath: ProjectHandler;
  onOpenFolder: ProjectHandler;
}

/**
 * One compose project as a full-width row card: status icon, name and file,
 * icon badges and actions on top; an info strip with services, ports, health
 * and resource use below. Clicking the card opens the details drawer.
 */
const ComposeProjectCardView: React.FC<ComposeProjectCardProps> = (props) => {
  const { t, translateStatus } = useTranslation();
  const { project: p, busy, history, cpu, mem, sampled } = props;
  // Bind the project into a handler; the menu and buttons take no arguments.
  const act = (fn: ProjectHandler) => () => fn(p);
  const status = projectStatus(p);
  const style = STATUS_STYLE[status];
  const statusLabel = t(style.labelKey);
  const { running, total } = projectCounts(p);
  const ports = projectPorts(p);
  const health = projectHealth(p);
  const hasFile = Boolean(p.path) && !p.config_error;
  const anyRunning = running > 0;
  const noFileHint = t("compose.card.noFileHint");
  // Build and watch only make sense when the file declares them.
  const hasBuild = (p.declared ?? []).some((s) => s.build);
  const hasWatch = (p.declared ?? []).some((s) => s.watch);
  const sourceHint =
    p.source === "settings"
      ? t("compose.card.source.settings")
      : p.source === "pinned"
        ? t("compose.card.source.pinned")
        : t("compose.card.source.labels");

  const menu: OverflowItem[] = [
    {
      key: "pull",
      label: t("compose.card.menu.pull"),
      icon: <Download className="h-3.5 w-3.5" />,
      onSelect: act(props.onPull),
      disabled: busy || !hasFile,
      title: hasFile ? t("compose.card.menu.pullTitle") : noFileHint,
    },
    ...(hasBuild
      ? [
          {
            key: "build",
            label: t("compose.card.menu.build"),
            icon: <Hammer className="h-3.5 w-3.5" />,
            onSelect: act(props.onBuild),
            disabled: busy || !hasFile,
            title: hasFile ? t("compose.card.menu.buildTitle") : noFileHint,
          },
        ]
      : []),
    {
      key: "options",
      label: t("compose.card.menu.upOptions"),
      icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
      onSelect: act(props.onUpOptions),
      disabled: busy || !hasFile,
      title: hasFile ? t("compose.card.menu.upOptionsTitle") : noFileHint,
      dividerBefore: true,
    },
    ...(hasWatch
      ? [
          p.watching
            ? {
                key: "watch-stop",
                label: t("compose.card.menu.stopWatch"),
                icon: <EyeOff className="h-3.5 w-3.5" />,
                onSelect: act(props.onStopWatch),
                disabled: busy,
                title: t("compose.card.menu.stopWatchTitle"),
                dividerBefore: true,
              }
            : {
                key: "watch-start",
                label: t("compose.card.menu.startWatch"),
                icon: <Eye className="h-3.5 w-3.5" />,
                onSelect: act(props.onStartWatch),
                disabled: busy || !hasFile,
                title: hasFile ? t("compose.card.menu.startWatchTitle") : noFileHint,
                dividerBefore: true,
              },
        ]
      : []),
    {
      key: "export",
      label: t("compose.card.menu.export"),
      icon: <PackageCheck className="h-3.5 w-3.5" />,
      onSelect: act(props.onExport),
      disabled: !p.path,
      title: p.path ? t("compose.card.menu.exportTitle") : noFileHint,
      dividerBefore: true,
    },
    {
      key: "pin",
      label: p.pinned ? t("compose.card.menu.unpin") : t("compose.card.menu.pin"),
      icon: p.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
      onSelect: act(props.onTogglePin),
      disabled: !p.path || p.source === "settings",
      title:
        p.source === "settings"
          ? t("compose.card.menu.pinSettingsTitle")
          : p.pinned
            ? t("compose.card.menu.unpinTitle")
            : t("compose.card.menu.pinTitle"),
      dividerBefore: true,
    },
    {
      key: "copy",
      label: t("compose.card.menu.copyPath"),
      icon: <Copy className="h-3.5 w-3.5" />,
      onSelect: act(props.onCopyPath),
      disabled: !p.path,
    },
    {
      key: "folder",
      label: t("compose.card.menu.openFolder"),
      icon: <FolderOpen className="h-3.5 w-3.5" />,
      onSelect: act(props.onOpenFolder),
      disabled: !p.working_dir,
    },
    {
      key: "down",
      label: t("compose.card.menu.down"),
      icon: <Power className="h-3.5 w-3.5" />,
      onSelect: act(props.onDown),
      disabled: busy || p.services.length === 0,
      danger: true,
      dividerBefore: true,
      title: hasFile
        ? t("compose.card.menu.downTitleFile")
        : t("compose.card.menu.downTitleName"),
    },
  ];

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={act(props.onOpen)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          props.onOpen(p);
        }
      }}
      className="group cursor-pointer rounded-none border border-zinc-800 bg-zinc-900/70 transition-colors hover:border-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60"
    >
      <div className="flex items-center gap-3 border-b border-zinc-800/80 px-4 py-3">
        <span
          role="img"
          aria-label={t("compose.card.statusAria", { label: statusLabel })}
          title={t("compose.card.statusTitle", { label: statusLabel, running, total })}
          className={cn("flex h-8 w-8 shrink-0 items-center justify-center border", style.box)}
        >
          {busy ? (
            <Loader2 className={cn("h-4 w-4 animate-spin", style.icon)} aria-hidden="true" />
          ) : (
            <Layers className={cn("h-4 w-4", style.icon)} aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate font-semibold text-white" title={p.name}>
              {p.name}
            </h3>
            {p.pinned && <Pin className="h-3 w-3 shrink-0 text-indigo-400" aria-label={t("compose.card.pinnedAria")} />}
          </div>
          <p className="truncate font-mono text-[11px] text-zinc-500" title={p.path || sourceHint}>
            {p.path || t("compose.card.fileUnknown")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {props.alertCount > 0 && (
            // Clickable badge: opens the alert list; the newest message is the hint.
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                props.onShowAlerts(p);
              }}
              title={
                props.latestAlert
                  ? t("compose.card.alertsTitle", { count: props.alertCount, message: props.latestAlert })
                  : t("compose.card.alertsTitleFallback")
              }
              aria-label={t("compose.card.alertsAria", { count: props.alertCount })}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-none border border-rose-500/50 bg-rose-500/10 px-1.5 font-mono text-[11px] text-rose-300 hover:bg-rose-500/20"
            >
              <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
              {props.alertCount}
            </button>
          )}
          {props.updates.length > 0 && (
            // Clicking pulls just the services that have a newer image.
            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                props.onPullUpdates(p);
              }}
              title={t("compose.card.updatesTitle", { services: props.updates.map((u) => u.service).join(", ") })}
              aria-label={t("compose.card.updatesAria", { count: props.updates.length })}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-none border border-amber-500/40 bg-amber-500/10 px-1.5 text-[11px] text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
            >
              <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
              {props.updates.length === 1
                ? t("compose.card.updatesOne")
                : t("compose.card.updatesMany", { count: props.updates.length })}
            </button>
          )}
          {p.config_error && (
            <IconBadge tone="danger" hint={t("compose.card.badge.configError", { error: p.config_error })}>
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          {p.watching && (
            <IconBadge tone="success" hint={t("compose.card.badge.watching")}>
              {/* Static: a watch runs for hours and a pulse repaints every frame. */}
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          {p.override_file && (
            <IconBadge tone="info" hint={t("compose.card.badge.override", { file: p.override_file })}>
              <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          {health !== "none" && (
            <IconBadge
              tone={health === "healthy" ? "success" : health === "starting" ? "info" : "warning"}
              hint={t("compose.card.badge.health", { health: translateStatus(health) })}
            >
              <HeartPulse className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          {p.env_file && (
            <IconBadge tone="neutral" hint={t("compose.card.badge.env", { file: p.env_file })}>
              <FileKey2 className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          {(p.profiles?.length ?? 0) > 0 && (
            <IconBadge tone="accent" hint={t("compose.card.badge.profiles", { profiles: p.profiles!.join(", ") })}>
              <Tags className="h-3.5 w-3.5" aria-hidden="true" />
            </IconBadge>
          )}
          <span className="mx-1 h-6 w-px bg-zinc-800" aria-hidden="true" />
          {status === "running" ? (
            <IconAction title={t("compose.card.action.restartAll")} onClick={act(props.onRestart)} disabled={busy} className="rounded-none">
              <RotateCw className="h-4 w-4" />
            </IconAction>
          ) : (
            <IconAction
              title={
                hasFile
                  ? t("compose.card.action.upAll")
                  : p.services.length > 0
                    ? t("compose.card.action.startExisting")
                    : noFileHint
              }
              onClick={act(props.onUp)}
              disabled={busy || (!hasFile && p.services.length === 0)}
              className="rounded-none text-emerald-300"
            >
              <Play className="h-4 w-4" />
            </IconAction>
          )}
          <IconAction
            title={t("compose.card.action.stopAll")}
            onClick={act(props.onStop)}
            disabled={busy || !anyRunning}
            className="rounded-none"
          >
            <Square className="h-4 w-4" />
          </IconAction>
          <IconAction title={t("compose.card.action.openDetails")} onClick={act(props.onOpen)} className="rounded-none">
            <PanelRightOpen className="h-4 w-4" />
          </IconAction>
          <span onClick={(e) => e.stopPropagation()}>
            <ClusterOverflowMenu
              items={menu}
              label={t("compose.card.menu.moreActionsAria", { name: p.name })}
              icon={<Ellipsis className="h-4 w-4" />}
            />
          </span>
        </div>
      </div>

      <dl className="grid grid-cols-2 divide-zinc-800 sm:grid-cols-3 lg:grid-cols-[8rem_8rem_minmax(0,1fr)_9rem_9rem_7rem] lg:divide-x">
        <InfoCell label={t("compose.card.cell.services")} title={t("compose.card.cell.servicesTitle")}>
          <span className={cn(status === "partial" && "text-amber-300")}>
            {running}/{total}
          </span>
        </InfoCell>
        <InfoCell label={t("compose.card.cell.containers")}>
          {p.services.filter((c) => c.state === "running").length}/{p.services.length}
        </InfoCell>
        <InfoCell label={t("compose.card.cell.ports")} className="col-span-2 sm:col-span-1">
          {ports.length === 0 ? (
            <span className="text-zinc-600">—</span>
          ) : (
            <span className="flex flex-wrap gap-1">
              {ports.slice(0, 6).map((port) => (
                <PortChip key={`${port.published}/${port.protocol}`} port={port} small />
              ))}
              {ports.length > 6 && <span className="text-zinc-500">+{ports.length - 6}</span>}
            </span>
          )}
        </InfoCell>
        <InfoCell label={t("compose.card.cell.cpu")} title={t("compose.card.cell.cpuTitle")}>
          {sampled > 0 ? (
            <span className="flex items-center gap-2">
              {`${cpu.toFixed(1)}%`}
              <Sparkline values={history.cpu} label={t("compose.card.cell.cpuHistory")} className="text-sky-400" />
            </span>
          ) : (
            "—"
          )}
        </InfoCell>
        <InfoCell label={t("compose.card.cell.memory")} title={t("compose.card.cell.memoryTitle")}>
          {sampled > 0 ? (
            <span className="flex items-center gap-2">
              {formatBytes(mem)}
              <Sparkline values={history.mem} label={t("compose.card.cell.memoryHistory")} className="text-violet-400" />
            </span>
          ) : (
            "—"
          )}
        </InfoCell>
        <InfoCell label={t("compose.card.cell.source")} title={sourceHint}>
          <span className="text-zinc-400">
            {p.source === "labels"
              ? t("compose.card.source.shortLabels")
              : p.source === "settings"
                ? t("compose.card.source.shortSettings")
                : t("compose.card.source.shortSaved")}
          </span>
        </InfoCell>
      </dl>
    </div>
  );
};

/** Memoised: skips re-rendering when neither its project nor its values changed. */
export const ComposeProjectCard = React.memo(ComposeProjectCardView);
