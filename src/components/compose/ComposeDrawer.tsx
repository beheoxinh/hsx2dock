import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Combine,
  Database,
  FileCode2,
  FileKey2,
  GitFork,
  Layers,
  ListTree,
  Loader2,
  Play,
  Power,
  RotateCw,
  ScrollText,
  SlidersHorizontal,
  Square,
  TerminalSquare,
  X,
} from "lucide-react";
import { useModal } from "../ui/ModalContext";
import { useToast } from "../ui/Toast";
import { GroupLogsModal } from "../groups/GroupLogsModal";
import { ServicesTab } from "./ServicesTab";
import { GraphTab } from "./GraphTab";
import { ConfigTab } from "./ConfigTab";
import { EnvTab } from "./EnvTab";
import { TerminalTab } from "./TerminalTab";
import { VolumesTab } from "./VolumesTab";
import { MergedTab } from "./MergedTab";
import { useDrawerOps } from "./useDrawerOps";
import { ExposeDialog, ScaleDialog } from "./ComposeDialogs";
import { IconAction, InfoCell, STATUS_STYLE } from "./composeUi";
import { api } from "../../lib/api";
import { clearProjectEditorDrafts } from "../../lib/composeStore";
import { projectUsage } from "../../lib/composeStats";
import { isRunning, projectCounts, projectStatus, serviceRows, type ComposeServiceRow } from "../../lib/composeProject";
import { cn, formatBytes } from "../../lib/utils";
import type {
  ComposeProjectInfo,
  ComposeServiceAction,
  ContainerItem,
  ContainerStats,
  GatewayRoute,
} from "../../types";
import { useTranslation, type TranslationKey } from "../../i18n";

export type DrawerTab = "services" | "logs" | "graph" | "volumes" | "config" | "merged" | "env" | "terminal";

export interface ComposeDrawerProps {
  project: ComposeProjectInfo;
  stats: Record<string, ContainerStats>;
  routes: GatewayRoute[];
  busy: boolean;
  initialTab?: DrawerTab;
  onClose: () => void;
  onUp: () => void;
  onUpOptions: () => void;
  onRestart: () => void;
  onStop: () => void;
  onDown: () => void;
  onServiceAction: (row: ComposeServiceRow, action: ComposeServiceAction, replicas?: number) => void;
  onRefresh: () => void;
}

const TABS: { key: DrawerTab; labelKey: TranslationKey; icon: React.ReactNode; needsFile?: boolean }[] = [
  { key: "services", labelKey: "compose.drawer.tab.services", icon: <ListTree className="h-3.5 w-3.5" /> },
  { key: "logs", labelKey: "compose.drawer.tab.logs", icon: <ScrollText className="h-3.5 w-3.5" /> },
  { key: "graph", labelKey: "compose.drawer.tab.graph", icon: <GitFork className="h-3.5 w-3.5" /> },
  { key: "volumes", labelKey: "compose.drawer.tab.volumes", icon: <Database className="h-3.5 w-3.5" /> },
  { key: "config", labelKey: "compose.drawer.tab.config", icon: <FileCode2 className="h-3.5 w-3.5" />, needsFile: true },
  { key: "merged", labelKey: "compose.drawer.tab.merged", icon: <Combine className="h-3.5 w-3.5" />, needsFile: true },
  { key: "env", labelKey: "compose.drawer.tab.env", icon: <FileKey2 className="h-3.5 w-3.5" />, needsFile: true },
  { key: "terminal", labelKey: "compose.drawer.tab.terminal", icon: <TerminalSquare className="h-3.5 w-3.5" /> },
];

/** Last path segment, for the file selector. */
function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** The minimal ContainerItem the shared log viewer needs. */
function asContainerItems(rows: ComposeServiceRow[]): ContainerItem[] {
  return rows.flatMap((r) =>
    r.containers.map((c) => ({
      id: c.id,
      short_id: c.id.slice(0, 12),
      name: c.name,
      image: c.image,
      state: c.state,
      status: c.state,
      created: 0,
      ports: c.ports,
      compose_service: r.name,
    }))
  );
}

/**
 * Everything about one compose project in a right-hand panel: per-service
 * table with actions, live logs, the depends_on graph, the compose file and
 * env file editors, and a shell into any running container.
 */
export const ComposeDrawer: React.FC<ComposeDrawerProps> = (props) => {
  const { project: p, stats, routes, busy, onClose } = props;
  const modal = useModal();
  const { t } = useTranslation();
  const [tab, setTab] = useState<DrawerTab>(props.initialTab ?? "services");
  const [visited, setVisited] = useState<Set<DrawerTab>>(new Set([props.initialTab ?? "services"]));
  const [dirty, setDirty] = useState<{ config: boolean; env: boolean }>({ config: false, env: false });
  const [logService, setLogService] = useState<string | null>(null);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [scaleRow, setScaleRow] = useState<ComposeServiceRow | null>(null);
  const [exposeRow, setExposeRow] = useState<ComposeServiceRow | null>(null);
  // Which file the Compose file tab edits: the base file or the override file.
  const [cfgFile, setCfgFile] = useState<"base" | "override">("base");
  const toast = useToast();
  // Pull, build and volume operations run through the shared composeStore (see useDrawerOps).
  const ops = useDrawerOps(p.name);
  const anyBusy = busy || ops.busy;
  const activeCfg: "base" | "override" = p.override_file && cfgFile === "override" ? "override" : "base";
  const configPath = activeCfg === "override" && p.override_file ? p.override_file : p.path;

  const rows = useMemo(() => serviceRows(p), [p]);
  const status = projectStatus(p);
  const style = STATUS_STYLE[status];
  const { running, total } = projectCounts(p);
  const usage = projectUsage(p, stats);
  const hasFile = Boolean(p.path) && !p.config_error;
  const canEditFile = Boolean(p.path);

  const open = (next: DrawerTab) => {
    setTab(next);
    setVisited((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
  };

  const requestClose = useCallback(async () => {
    if (dirty.config || dirty.env) {
      const ok = await modal.showConfirm(
        t("compose.drawer.confirm.closeBody"),
        t("compose.drawer.confirm.closeTitle"),
        "warning"
      );
      if (!ok) return;
      clearProjectEditorDrafts(p.path, p.override_file);
    }
    onClose();
  }, [dirty, modal, onClose, p.path, p.override_file, t]);

  useEffect(() => {
    if (!dirty.config && !dirty.env) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty.config, dirty.env]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Dialogs above the drawer handle their own Escape first.
      if (e.key === "Escape" && !scaleRow && !exposeRow) void requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose, scaleRow, exposeRow]);

  // Switching files remounts the editor (key below); unsaved edits of the old file are dropped only on confirm.
  const switchConfigFile = async (next: "base" | "override") => {
    if (next === activeCfg) return;
    if (dirty.config) {
      const ok = await modal.showConfirm(
        t("compose.drawer.confirm.switchBody"),
        t("compose.drawer.confirm.closeTitle"),
        "warning"
      );
      if (!ok) return;
      setConfigDirty(false);
    }
    setCfgFile(next);
  };

  // The list is refreshed after each run, so the project card shows the new state too.
  const pullService = async (row: ComposeServiceRow): Promise<boolean> => {
    const r = await ops.run(p.name, t("compose.page.op.pull", { name: row.name }), (opId) =>
      api.composePull(p.path, { services: [row.name] }, opId)
    );
    props.onRefresh();
    if (r.ok) toast.info(t("compose.drawer.toast.pulled", { service: row.name }), t("compose.drawer.toast.recreateHint"));
    return r.ok;
  };

  const buildService = async (row: ComposeServiceRow): Promise<boolean> => {
    const r = await ops.run(p.name, t("compose.page.op.build", { name: row.name }), (opId) =>
      api.composeBuild(p.path, { services: [row.name] }, opId)
    );
    props.onRefresh();
    if (r.ok) toast.info(t("compose.drawer.toast.built", { service: row.name }), t("compose.drawer.toast.recreateHint"));
    return r.ok;
  };

  const setConfigDirty = useCallback((d: boolean) => setDirty((s) => (s.config === d ? s : { ...s, config: d })), []);
  const setEnvDirty = useCallback((d: boolean) => setDirty((s) => (s.env === d ? s : { ...s, env: d })), []);

  // Logs: the selected service's containers, or all. Keyed by the id list so
  // the viewer does not restart on every 5s refresh of the project.
  const logRows = logService ? rows.filter((r) => r.name === logService) : rows;
  const logKey = logRows.flatMap((r) => r.containers.map((c) => c.id)).join(",");
  const logContainers = useMemo(() => asContainerItems(logRows), [logKey]);

  const anyRunning = running > 0;
  const statusLabel = t(style.labelKey);

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => void requestClose()}>
      <aside
        role="dialog"
        aria-label={t("compose.drawer.ariaLabel", { name: p.name })}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-[min(1120px,94vw)] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {/* Header */}
        <div className="border-b border-zinc-800 px-5 py-3">
          <div className="flex items-center gap-3">
            <span
              role="img"
              aria-label={t("compose.card.statusAria", { label: statusLabel })}
              title={t("compose.card.statusTitle", { label: statusLabel, running, total })}
              className={cn("flex h-9 w-9 shrink-0 items-center justify-center border", style.box)}
            >
              {anyBusy ? (
                <Loader2 className={cn("h-4 w-4 animate-spin", style.icon)} aria-hidden="true" />
              ) : (
                <Layers className={cn("h-4 w-4", style.icon)} aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold text-white">{p.name}</h2>
              <p className="truncate font-mono text-[11px] text-zinc-500" title={p.path}>
                {p.path || t("compose.drawer.fileUnknown")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {anyRunning ? (
                <IconAction title={t("compose.card.action.restartAll")} onClick={props.onRestart} disabled={anyBusy}>
                  <RotateCw className="h-4 w-4" />
                </IconAction>
              ) : null}
              <IconAction
                title={
                  hasFile
                    ? t("compose.drawer.action.upAll")
                    : p.services.length > 0
                      ? t("compose.drawer.action.startExisting")
                      : t("compose.drawer.action.needsFile")
                }
                onClick={props.onUp}
                disabled={anyBusy || (!hasFile && p.services.length === 0)}
                className="text-emerald-300"
              >
                <Play className="h-4 w-4" />
              </IconAction>
              <IconAction title={t("compose.drawer.action.upOptions")} onClick={props.onUpOptions} disabled={anyBusy || !hasFile}>
                <SlidersHorizontal className="h-4 w-4" />
              </IconAction>
              <IconAction title={t("compose.drawer.action.stopAll")} onClick={props.onStop} disabled={anyBusy || !anyRunning}>
                <Square className="h-4 w-4" />
              </IconAction>
              <IconAction title={t("compose.drawer.action.down")} onClick={props.onDown} disabled={anyBusy || p.services.length === 0} danger>
                <Power className="h-4 w-4" />
              </IconAction>
              <span className="mx-1 h-6 w-px bg-zinc-800" aria-hidden="true" />
              <IconAction title={t("compose.drawer.action.close")} onClick={() => void requestClose()}>
                <X className="h-4 w-4" />
              </IconAction>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 divide-zinc-800 border border-zinc-800 sm:grid-cols-5 sm:divide-x">
            <InfoCell label={t("compose.card.cell.services")}>
              {t("compose.drawer.cell.running", { running, total })}
            </InfoCell>
            <InfoCell label={t("compose.drawer.cell.containers")}>{p.services.length}</InfoCell>
            <InfoCell label={t("compose.card.cell.cpu")}>{usage.sampled ? `${usage.cpu.toFixed(1)}%` : "—"}</InfoCell>
            <InfoCell label={t("compose.card.cell.memory")}>{usage.sampled ? formatBytes(usage.mem) : "—"}</InfoCell>
            <InfoCell label={t("compose.drawer.cell.profiles")} title={(p.profiles ?? []).join(", ")}>
              {(p.profiles ?? []).length ? p.profiles!.join(", ") : "—"}
            </InfoCell>
          </div>
          {p.config_error && (
            <p className="mt-2 border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 font-mono text-[11px] text-rose-200">
              {p.config_error}
            </p>
          )}
        </div>

        {/* Tabs */}
        <div role="tablist" className="flex gap-0 overflow-x-auto border-b border-zinc-800 px-3">
          {TABS.map((item) => {
            const disabled = item.needsFile && !canEditFile;
            const isDirty = (item.key === "config" && dirty.config) || (item.key === "env" && dirty.env);
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={tab === item.key}
                disabled={disabled}
                title={disabled ? t("compose.drawer.tab.noFileTitle") : undefined}
                onClick={() => open(item.key)}
                className={cn(
                  "flex items-center gap-1.5 whitespace-nowrap rounded-none border-b-2 px-3 py-2 text-xs",
                  tab === item.key ? "border-indigo-500 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200",
                  disabled && "cursor-not-allowed opacity-40"
                )}
              >
                {item.icon}
                {t(item.labelKey)}
                {isDirty && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-label={t("compose.drawer.tab.unsavedAria")} />}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-hidden p-4">
          {tab === "services" && (
            <div className="h-full overflow-y-auto">
              <ServicesTab
                rows={rows}
                stats={stats}
                routes={routes}
                hasFile={hasFile}
                filePath={p.path}
                busy={anyBusy}
                onPull={pullService}
                onBuild={buildService}
                onAction={(row, action) => props.onServiceAction(row, action)}
                onScale={setScaleRow}
                onExpose={setExposeRow}
                onLogs={(row) => {
                  setLogService(row.name);
                  open("logs");
                }}
                onTerminal={(row) => {
                  setTerminalId(row.containers.find(isRunning)?.id ?? null);
                  open("terminal");
                }}
              />
            </div>
          )}

          {tab === "logs" && (
            <div className="flex h-full min-h-0 flex-col gap-2">
              <div className="flex flex-wrap gap-1">
                {[null, ...rows.filter((r) => r.containers.length > 0).map((r) => r.name)].map((name) => (
                  <button
                    key={name ?? "__all"}
                    type="button"
                    onClick={() => setLogService(name)}
                    className={cn(
                      "border px-2 py-0.5 text-[11px]",
                      logService === name
                        ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-200"
                        : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                    )}
                  >
                    {name ?? t("compose.drawer.logs.allServices")}
                  </button>
                ))}
              </div>
              <div className="min-h-0 flex-1">
                {logContainers.length > 0 ? (
                  <GroupLogsModal
                    key={logKey}
                    embedded
                    isOpen
                    onClose={() => undefined}
                    groupName={logService ? `${p.name} / ${logService}` : p.name}
                    containers={logContainers}
                  />
                ) : (
                  <p className="p-6 text-center text-sm text-zinc-500">{t("compose.drawer.logs.empty")}</p>
                )}
              </div>
            </div>
          )}

          {tab === "volumes" && (
            <div className="h-full">
              <VolumesTab project={p.name} busy={anyBusy} run={(title, fn) => ops.run(p.name, title, fn)} />
            </div>
          )}

          {tab === "graph" && (
            <div className="h-full overflow-auto">
              <GraphTab
                rows={rows}
                onSelect={(row) => {
                  if (row.containers.length) {
                    setLogService(row.name);
                    open("logs");
                  }
                }}
              />
            </div>
          )}

          {/* Editors stay mounted once opened so drafts survive tab switches. */}
          {canEditFile && visited.has("config") && (
            <div className={cn("flex h-full flex-col gap-2", tab !== "config" && "hidden")}>
              {p.override_file && (
                <div role="group" aria-label={t("compose.drawer.config.fileGroupAria")} className="flex shrink-0 items-center gap-3 text-xs">
                  <div className="inline-flex border border-zinc-700">
                    {(["base", "override"] as const).map((k) => {
                      const path = k === "base" ? p.path : p.override_file!;
                      const active = activeCfg === k;
                      return (
                        <button
                          key={k}
                          type="button"
                          aria-pressed={active}
                          title={path}
                          onClick={() => void switchConfigFile(k)}
                          className={cn(
                            "px-3 py-1 font-mono text-[11px]",
                            active ? "bg-indigo-500/15 text-indigo-200" : "text-zinc-400 hover:text-zinc-200"
                          )}
                        >
                          {baseName(path)}
                        </button>
                      );
                    })}
                  </div>
                  <span className="text-[11px] text-zinc-500">{t("compose.drawer.config.overrideNote")}</span>
                </div>
              )}
              {/* Keyed by file so each editor starts with its own clean state. */}
              <div className="min-h-0 flex-1">
                <ConfigTab
                  key={configPath}
                  filePath={configPath}
                  busy={anyBusy}
                  onSaved={props.onRefresh}
                  onApply={props.onUp}
                  onDirtyChange={setConfigDirty}
                  active={tab === "config"}
                />
              </div>
            </div>
          )}
          {canEditFile && tab === "merged" && <MergedTab key={p.path} filePath={p.path} />}
          {canEditFile && visited.has("env") && (
            <div className={cn("h-full", tab !== "env" && "hidden")}>
              <EnvTab
                filePath={p.path}
                busy={anyBusy}
                onSaved={props.onRefresh}
                onApply={props.onUp}
                onDirtyChange={setEnvDirty}
                active={tab === "env"}
              />
            </div>
          )}

          {tab === "terminal" && <TerminalTab rows={rows} containerId={terminalId} onSelect={setTerminalId} />}
        </div>
      </aside>

      {/* Dialog clicks must not reach the drawer backdrop below. */}
      <div onClick={(e) => e.stopPropagation()}>
      {scaleRow && (
        <ScaleDialog
          service={scaleRow.name}
          current={scaleRow.containers.length}
          declared={scaleRow.spec?.replicas ?? 1}
          onClose={() => setScaleRow(null)}
          onSubmit={(n) => {
            props.onServiceAction(scaleRow, "scale", n);
            setScaleRow(null);
          }}
        />
      )}
      {exposeRow && <ExposeDialog project={p} row={exposeRow} onClose={() => setExposeRow(null)} />}
      </div>
    </div>
  );
};
