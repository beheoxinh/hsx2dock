import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  X,
  FileText,
  Activity,
  Terminal as TerminalIcon,
  Search,
  Copy,
  Check,
  RotateCw,
  Pencil,
  Settings2,
  Play,
  Pause,
  AlertTriangle,
} from "lucide-react";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { useModal } from "../components/ui/ModalContext";
import { TerminalViewer } from "../components/ui/TerminalViewer";
import { InteractiveTerminal } from "../components/terminal/InteractiveTerminal";
import { useTerminalFontSize } from "../lib/terminalSettings";
import { useToast } from "../components/ui/Toast";
import { api } from "../lib/api";
import { primeContainerStore } from "../lib/containerStore";
import { useTranslation } from "../i18n";
import { formatBytes } from "../lib/utils";
import type { ContainerDetails, ContainerStats, ResourceLimits } from "../types";

interface ContainerDetailsDrawerProps {
  containerId: string | null;
  initialTab?: "logs" | "inspect" | "stats" | "terminal";
  /** true = the Debug flow: start the container if needed, then attach a shell. */
  debug?: boolean;
  /** Open straight into the resource-limits editor (row-level Edit button). */
  editLimits?: boolean;
  /** Open full configuration editor (recreate wizard) with container details. */
  onOpenEditConfig?: (details: ContainerDetails) => void;
  onClose: () => void;
}

interface ContainerStatsTabProps {
  containerId: string;
  isRunning: boolean;
  details: ContainerDetails | null;
  reloadSeq: number;
}

const ContainerStatsTab = React.memo<ContainerStatsTabProps>(function ContainerStatsTab({
  containerId,
  isRunning,
  details,
  reloadSeq,
}) {
  const { t } = useTranslation();
  const [stats, setStats] = useState<ContainerStats | null>(null);

  useEffect(() => {
    setStats(null);
  }, [containerId]);

  // Live telemetry: while the Stats tab is open on a running container, refresh
  // the figures every 2s. One request at a time; a switch of container or tab
  // cancels the loop so a late answer cannot land on the wrong view.
  useEffect(() => {
    if (!containerId) return;
    let cancelled = false;
    let busy = false;
    const tick = async () => {
      if (busy || (typeof document !== "undefined" && document.hidden)) return;
      busy = true;
      try {
        const next = await api.getContainerStats(containerId);
        if (!cancelled) setStats(next);
      } catch {
        /* keep the last figures; the next tick retries */
      } finally {
        busy = false;
      }
    };
    void tick();
    if (!isRunning) {
      return () => {
        cancelled = true;
      };
    }
    const timer = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [containerId, isRunning, reloadSeq]);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4">
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
          <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            {t("containers.details.stats.cpuCompute")}
          </span>
          <div className="text-3xl font-extrabold text-blue-400 mt-2 font-mono">
            {stats ? `${stats.cpu_percent.toFixed(2)}%` : "0%"}
          </div>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
          <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            {t("containers.details.stats.memoryAllocated")}
          </span>
          <div className="text-3xl font-extrabold text-emerald-400 mt-2 font-mono">
            {stats ? formatBytes(stats.mem_usage) : "0 B"}
          </div>
          <span className="text-xs text-zinc-500 mt-1 block">
            {t("containers.details.stats.limit", {
              limit: stats
                ? formatBytes(stats.mem_limit)
                : t("containers.details.stats.unlimited"),
            })}
          </span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
          <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            {t("containers.details.stats.netRx")}
          </span>
          <div className="text-3xl font-extrabold text-zinc-200 mt-2 font-mono">
            {stats ? formatBytes(stats.net_rx) : "0 B"}
          </div>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
          <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
            {t("containers.details.stats.netTx")}
          </span>
          <div className="text-3xl font-extrabold text-zinc-200 mt-2 font-mono">
            {stats ? formatBytes(stats.net_tx) : "0 B"}
          </div>
        </div>
      </div>

      <div className="bg-zinc-900/40 border border-zinc-800 rounded-2xl p-6 space-y-4 text-xs shadow-lg">
        <h4 className="font-semibold text-white text-sm">
          {t("containers.details.stats.networkAndMounts")}
        </h4>
        <div className="flex justify-between py-2 border-b border-zinc-800/40">
          <span className="text-zinc-500">{t("containers.details.stats.internalIpv4")}</span>
          <span className="font-mono text-zinc-200">
            {details?.ip_address || t("common.app.none")}
          </span>
        </div>
        <div className="py-2">
          <span className="text-zinc-500 block mb-2 font-medium">
            {t("containers.details.stats.mountpoints")}
          </span>
          {details?.mounts && details.mounts.length > 0 ? (
            <ul className="space-y-1.5 font-mono text-zinc-300">
              {details.mounts.map((m, i) => (
                <li
                  key={i}
                  className="bg-zinc-950/60 px-3 py-1.5 rounded-lg border border-zinc-800/50"
                >
                  {m}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-zinc-600">{t("containers.details.stats.noMounts")}</span>
          )}
        </div>
      </div>
    </div>
  );
});

export const ContainerDetailsDrawer: React.FC<ContainerDetailsDrawerProps> = ({
  containerId,
  initialTab = "logs",
  debug = false,
  editLimits = false,
  onOpenEditConfig,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<"logs" | "inspect" | "stats" | "terminal">(initialTab);
  const [details, setDetails] = useState<ContainerDetails | null>(null);
  const [logs, setLogs] = useState<string>("");
  const [, setLoading] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [copied, setCopied] = useState(false);
  const [logsCopied, setLogsCopied] = useState(false);
  const [logFilter, setLogFilter] = useState("");
  const [limitsDraft, setLimitsDraft] = useState<ResourceLimits | null>(null);
  const [savingLimits, setSavingLimits] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [followLogs, setFollowLogs] = useState(false);
  const [terminalActive, setTerminalActive] = useState(false);
  const [confirmingClose, setConfirmingClose] = useState(false);
  const confirmingCloseRef = useRef(false);
  const toast = useToast();
  const modal = useModal();
  const { t, translateStatus } = useTranslation();
  const terminalFontSize = useTerminalFontSize();
  const isRunning = details?.state === "running";

  const handleSaveLimits = async () => {
    if (!containerId || !limitsDraft) return;
    try {
      setSavingLimits(true);
      await api.updateContainerResources(containerId, {
        memory_mb: limitsDraft.memory_mb?.trim() || "",
        cpus: limitsDraft.cpus?.trim() || "",
        cpuset_cpus: limitsDraft.cpuset_cpus?.trim() || "",
        cpu_shares: limitsDraft.cpu_shares?.trim() || "",
        pids_limit: limitsDraft.pids_limit?.trim() || "",
        restart_policy: limitsDraft.restart_policy?.trim() || "",
        restart_max_retries: limitsDraft.restart_max_retries?.trim() || "",
      });
      toast.success(t("containers.details.limitsUpdated"));
      setLimitsDraft(null);
      await loadAll();
    } catch (err) {
      toast.error(t("containers.details.limitsUpdateFailed"), String(err));
    } finally {
      setSavingLimits(false);
    }
  };

  /** Switch to the inspect tab and open the limits editor with a fresh draft
      (empty advanced fields mean "leave unchanged" on save). */
  const openLimitsEditor = () => {
    if (!details) return;
    setActiveTab("inspect");
    setLimitsDraft({
      ...details.limits,
      cpuset_cpus: "",
      cpu_shares: "",
      pids_limit: "",
      restart_policy: details.restart_policy ?? "",
      restart_max_retries: "",
    });
  };

  // Row-level Edit: once THIS container's details land, jump straight into
  // the editor. Tracked per id so closing and re-opening still re-triggers.
  const [autoEditFor, setAutoEditFor] = useState<string | null>(null);
  useEffect(() => {
    if (!editLimits) setAutoEditFor(null);
  }, [editLimits]);
  useEffect(() => {
    if (
      editLimits &&
      details &&
      details.id === containerId &&
      autoEditFor !== containerId
    ) {
      setAutoEditFor(containerId);
      openLimitsEditor();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editLimits, details, containerId, autoEditFor]);

  const startRename = () => {
    setNameDraft((details?.name || "").replace(/^\//, ""));
    setRenaming(true);
  };

  const handleRename = async () => {
    if (!containerId) return;
    const next = nameDraft.trim().replace(/^\//, "");
    if (!next) {
      toast.error(t("containers.details.nameRequiredTitle"), t("containers.details.nameRequiredDesc"));
      return;
    }
    if (next === (details?.name || "").replace(/^\//, "")) {
      setRenaming(false);
      return;
    }
    // Docker's own rule: [a-zA-Z0-9][a-zA-Z0-9_.-]*
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(next)) {
      toast.error(
        t("containers.details.invalidNameTitle"),
        t("containers.details.invalidNameDesc")
      );
      return;
    }
    try {
      setSavingName(true);
      await api.renameContainer(containerId, next);
      // Routes and group members follow the new name on the backend.
      void primeContainerStore(true);
      toast.success(
        t("containers.details.renamedTitle"),
        t("containers.details.renamedDesc", { name: next })
      );
      setRenaming(false);
      await loadAll();
    } catch (err) {
      toast.error(t("containers.details.renameFailed"), String(err));
    } finally {
      setSavingName(false);
    }
  };

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // Only the latest load may apply its results: switching containers (or a
  // reload click) while an older load is in flight must not let the slower
  // answer overwrite the drawer with another container's data.
  const loadSeq = useRef(0);
  const detailsRef = useRef<ContainerDetails | null>(null);
  detailsRef.current = details;
  const rawInspectInflightRef = useRef<{ seq: number; promise: Promise<ContainerDetails> } | null>(
    null
  );

  const ensureRawInspect = useCallback(async (): Promise<ContainerDetails | null> => {
    if (!containerId) return null;
    if (detailsRef.current?.id === containerId && detailsRef.current.raw_json) {
      return detailsRef.current;
    }
    const seq = loadSeq.current;
    if (rawInspectInflightRef.current && rawInspectInflightRef.current.seq === seq) {
      return rawInspectInflightRef.current.promise;
    }
    const promise = api.inspectContainer(containerId, true).then(
      (det) => {
        if (rawInspectInflightRef.current?.promise === promise) {
          rawInspectInflightRef.current = null;
        }
        if (seq === loadSeq.current) {
          setDetails(det);
          setInspectError(null);
        }
        return det;
      },
      (err) => {
        if (rawInspectInflightRef.current?.promise === promise) {
          rawInspectInflightRef.current = null;
        }
        if (seq === loadSeq.current) {
          setInspectError(String(err));
        }
        throw err;
      }
    );
    rawInspectInflightRef.current = { seq, promise };
    return promise;
  }, [containerId]);

  const loadAll = async () => {
    if (!containerId) return;
    const seq = ++loadSeq.current;
    const includeRaw = activeTab === "inspect";
    setReloadSeq((s) => s + 1);
    try {
      setLoading(true);
      setInspectError(null);
      setLogsError(null);
      const inspectPromise = api.inspectContainer(containerId, includeRaw);
      if (includeRaw) {
        const tracked = inspectPromise.then(
          (det) => {
            if (rawInspectInflightRef.current?.seq === seq) rawInspectInflightRef.current = null;
            return det;
          },
          (err) => {
            if (rawInspectInflightRef.current?.seq === seq) rawInspectInflightRef.current = null;
            throw err;
          }
        );
        tracked.catch(() => {});
        rawInspectInflightRef.current = { seq, promise: tracked };
      } else {
        rawInspectInflightRef.current = null;
      }
      const [det, log] = await Promise.allSettled([
        inspectPromise,
        api.getContainerLogs(containerId, "400"),
      ]);
      if (seq !== loadSeq.current) return;

      if (det.status === "fulfilled") {
        setDetails((prev) => {
          if (!includeRaw && prev && prev.id === det.value.id && prev.raw_json && !det.value.raw_json) {
            return { ...det.value, raw_json: prev.raw_json };
          }
          return det.value;
        });
      } else {
        setInspectError(String(det.reason));
      }
      if (log.status === "fulfilled") {
        setLogs(log.value);
      } else {
        setLogsError(String(log.reason));
      }
    } catch (e) {
      console.error(e);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  // A different container must not show the previous one's details or logs
  // while its own load is in flight. Bumping loadSeq also drops any answer
  // still on its way for the old container.
  useEffect(() => {
    setDetails(null);
    setLogs("");
    setInspectError(null);
    setLogsError(null);
    setLimitsDraft(null);
    setRenaming(false);
    setTerminalActive(false);
    rawInspectInflightRef.current = null;
    if (containerId) {
      loadAll();
    }
    return () => {
      loadSeq.current++;
      rawInspectInflightRef.current = null;
    };
  }, [containerId]);

  // Fetch full raw inspect JSON lazily only when the Inspect tab is active.
  useEffect(() => {
    if (activeTab !== "inspect" || !containerId) return;
    if (detailsRef.current?.id === containerId && detailsRef.current.raw_json) return;
    void ensureRawInspect().catch(() => {});
  }, [activeTab, containerId, ensureRawInspect]);

  useEffect(() => {
    if (activeTab !== "terminal") {
      setTerminalActive(false);
    }
  }, [activeTab]);

  // Optional live-tail follow on the Logs tab.
  useEffect(() => {
    if (!containerId || activeTab !== "logs" || !followLogs) return;
    let cancelled = false;
    let busy = false;
    const tick = async () => {
      if (busy || (typeof document !== "undefined" && document.hidden)) return;
      busy = true;
      try {
        const next = await api.getContainerLogs(containerId, "400");
        if (!cancelled) {
          setLogsError(null);
          setLogs((prev) => (prev === next ? prev : next));
        }
      } catch (err) {
        if (!cancelled) setLogsError(String(err));
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [containerId, activeTab, followLogs]);

  const handleCopyInspect = async () => {
    let rawJson = details?.raw_json;
    if (!rawJson && containerId) {
      try {
        const det = await ensureRawInspect();
        rawJson = det?.raw_json;
      } catch (err) {
        toast.error(t("containers.details.inspectCopyFailed"), String(err));
        return;
      }
    }
    if (!rawJson) return;
    try {
      await navigator.clipboard.writeText(rawJson);
      setCopied(true);
      toast.success(
        t("containers.details.inspectCopiedTitle"),
        t("containers.details.inspectCopiedDesc")
      );
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.error(t("containers.details.inspectCopyFailed"), String(err));
    }
  };

  const handleCopyLogs = async () => {
    const textToCopy = logFilter ? filteredLogs : logs;
    if (!textToCopy) {
      toast.info(
        t("containers.details.nothingToCopyTitle"),
        t("containers.details.nothingToCopyDesc")
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setLogsCopied(true);
      toast.success(
        t("containers.details.logsCopiedTitle"),
        t("containers.details.logsCopiedDesc")
      );
      setTimeout(() => setLogsCopied(false), 2000);
    } catch (err) {
      toast.error(t("containers.details.logsCopyFailed"), String(err));
    }
  };

  const handleRequestClose = useCallback(async () => {
    if (confirmingCloseRef.current) return;
    if (terminalActive && activeTab === "terminal") {
      confirmingCloseRef.current = true;
      setConfirmingClose(true);
      try {
        const confirmed = await modal.showConfirm(
          t("containers.details.closeTerminalConfirmBody"),
          t("containers.details.closeTerminalConfirmTitle"),
          "warning"
        );
        if (!confirmed) return;
      } finally {
        confirmingCloseRef.current = false;
        setConfirmingClose(false);
      }
    }
    onClose();
  }, [terminalActive, activeTab, modal, onClose, t]);

  if (!containerId) return null;

  const filteredLogs = logFilter
    ? logs
        .split("\n")
        .filter((l) => l.toLowerCase().includes(logFilter.toLowerCase()))
        .join("\n")
    : logs;

  return (
    <ModalShell
      open={!!containerId}
      onClose={handleRequestClose}
      busy={confirmingClose}
      ariaLabel={t("containers.details.ariaLabel", {
        name: details?.name.replace(/^\//, "") || containerId.slice(0, 12),
      })}
      className="w-full max-w-4xl h-[90vh] bg-zinc-950 border border-zinc-800/80 rounded-none flex flex-col shadow-2xl"
    >
      {/* Header */}
      <div className="h-16 px-6 border-b border-zinc-800 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              {renaming ? (
                <div className="flex items-center gap-2">
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleRename();
                      if (e.key === "Escape") setRenaming(false);
                    }}
                    placeholder={t("containers.details.namePlaceholder")}
                    className="h-8 w-56 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-sm text-white outline-none focus:border-blue-500"
                  />
                  <Button
                    size="sm"
                    onClick={handleRename}
                    disabled={savingName || !nameDraft.trim()}
                    isLoading={savingName}
                  >
                    {t("common.app.save")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRenaming(false)} disabled={savingName}>
                    {t("common.app.cancel")}
                  </Button>
                </div>
              ) : (
                <>
                  <span className="font-semibold text-white tracking-tight truncate">
                    {details?.name.replace(/^\//, "") || containerId.slice(0, 12)}
                  </span>
                  <button
                    type="button"
                    title={t("containers.details.renameAction")}
                    aria-label={t("containers.details.renameAction")}
                    onClick={startRename}
                    className="p-1 rounded-md text-zinc-500 hover:text-white hover:bg-zinc-800/60 transition-colors"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-xs px-2.5 py-1 rounded-none bg-zinc-800/80 text-zinc-400 font-mono border border-zinc-700/60">
                    {containerId.slice(0, 12)}
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button variant="ghost" size="icon" onClick={loadAll} title={t("containers.details.reloadData")}>
                <RotateCw className="w-4 h-4" />
              </Button>

              {onOpenEditConfig && details && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onOpenEditConfig(details)}
                  title={t("containers.details.editConfigTitle")}
                  aria-label={t("containers.details.editConfigAria")}
                  className="text-amber-400 hover:text-amber-300 hover:bg-amber-500/10"
                >
                  <Settings2 className="w-4 h-4" />
                </Button>
              )}

              <Button variant="ghost" size="icon" onClick={handleRequestClose} title={t("common.app.close")}>
                <X className="w-5 h-5" />
              </Button>
            </div>
          </div>

          {/* Tab Navigation */}
          <div className="flex items-center gap-6 px-6 border-b border-zinc-800 text-sm font-medium">
            <button
              onClick={() => setActiveTab("logs")}
              className={`py-3 flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
                activeTab === "logs"
                  ? "border-blue-500 text-blue-400 font-semibold"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <FileText className="w-4 h-4" />
              {t("containers.details.tabs.logs")}
            </button>
            <button
              onClick={() => setActiveTab("stats")}
              className={`py-3 flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
                activeTab === "stats"
                  ? "border-blue-500 text-blue-400 font-semibold"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Activity className="w-4 h-4" />
              {t("containers.details.tabs.stats")}
            </button>
            <button
              onClick={() => setActiveTab("inspect")}
              className={`py-3 flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
                activeTab === "inspect"
                  ? "border-blue-500 text-blue-400 font-semibold"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <TerminalIcon className="w-4 h-4" />
              {t("containers.details.tabs.inspect")}
            </button>
            <button
              onClick={() => setActiveTab("terminal")}
              className={`py-3 flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
                activeTab === "terminal"
                  ? "border-emerald-500 text-emerald-400 font-semibold"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <TerminalIcon className="w-4 h-4 text-emerald-400" />
              {t("containers.details.tabs.terminal")}
            </button>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-6">
            {activeTab === "logs" && (
              <div className="h-full flex flex-col space-y-3">
                <div className="flex items-center justify-between">
                  <div className="relative w-64">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" />
                    <input
                      type="text"
                      placeholder={t("containers.details.logs.searchPlaceholder")}
                      value={logFilter}
                      onChange={(e) => setLogFilter(e.target.value)}
                      className="w-full h-8 pl-8 pr-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant={followLogs ? "secondary" : "outline"}
                      size="sm"
                      onClick={() => setFollowLogs((v) => !v)}
                      className="gap-1.5"
                      title={
                        followLogs
                          ? t("containers.details.logs.pauseFollowTitle")
                          : t("containers.details.logs.followTitle")
                      }
                    >
                      {followLogs ? (
                        <>
                          <Pause className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">{t("containers.details.logs.live")}</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 text-zinc-400" />
                          <span>{t("containers.details.logs.follow")}</span>
                        </>
                      )}
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleCopyLogs} className="gap-2">
                      {logsCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{logsCopied ? t("common.app.copied") : t("containers.details.logs.copy")}</span>
                    </Button>
                  </div>
                </div>

                {logsError && (
                  <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 break-words">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      {t("containers.details.logs.loadFailed", { error: logsError })}
                    </span>
                    <Button variant="ghost" size="sm" onClick={loadAll} className="text-rose-200 h-7">
                      {t("common.app.retry")}
                    </Button>
                  </div>
                )}

                <div className="flex-1 bg-zinc-950 border border-zinc-800 rounded-none p-3 overflow-hidden shadow-inner flex flex-col select-text">
                  <TerminalViewer
                    logs={
                      logFilter
                        ? filteredLogs || t("containers.details.logs.noMatch")
                        : logs ||
                          (logsError
                            ? t("containers.details.logs.unableToDisplay")
                            : t("containers.details.logs.empty"))
                    }
                  />
                </div>
              </div>
            )}

            {activeTab === "stats" && (
              <ContainerStatsTab
                containerId={containerId}
                isRunning={isRunning}
                details={details}
                reloadSeq={reloadSeq}
              />
            )}

            {activeTab === "inspect" && (
              <div className="h-full flex flex-col space-y-3">
                {inspectError && (
                  <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 break-words">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      {t("containers.details.inspect.loadFailed", { error: inspectError })}
                    </span>
                    <Button variant="ghost" size="sm" onClick={loadAll} className="text-rose-200 h-7">
                      {t("common.app.retry")}
                    </Button>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500 font-mono">
                    {t("containers.details.inspect.subtitle")}
                  </span>
                  <Button variant="outline" size="sm" onClick={handleCopyInspect} className="gap-2">
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? t("common.app.copied") : t("containers.details.inspect.copyJson")}</span>
                  </Button>
                </div>

                {/* Quick actions banner */}
                {details && onOpenEditConfig && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 flex items-center justify-between">
                    <div>
                      <span className="text-xs font-semibold text-white block">
                        {t("containers.details.inspect.editFullTitle")}
                      </span>
                      <span className="text-[11px] text-zinc-400 block mt-0.5">
                        {t("containers.details.inspect.editFullDesc")}
                      </span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenEditConfig(details)}
                      className="gap-1.5 text-xs text-amber-400 border-amber-500/30 hover:bg-amber-500/10"
                    >
                      <Settings2 className="w-3.5 h-3.5" />
                      {t("containers.details.inspect.editAndRecreate")}
                    </Button>
                  </div>
                )}

                {/* Resource limits snapshot + inline editor */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-300">
                      {t("containers.details.inspect.resourceLimits")}
                    </span>
                    {!limitsDraft && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setLimitsDraft(
                            details?.limits ?? {
                              memory_mb: "",
                              cpus: "",
                              cpuset_cpus: "",
                              cpu_shares: "",
                              pids_limit: "",
                              restart_policy: details?.restart_policy ?? "",
                              restart_max_retries: "",
                            }
                          )
                        }
                        className="gap-1.5 text-xs text-zinc-400 hover:text-white"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        {t("common.app.edit")}
                      </Button>
                    )}
                  </div>

                  {!limitsDraft && (
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[11px] sm:grid-cols-3">
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.memory")}</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.memory_mb
                            ? t("containers.details.limits.mib", { val: details.limits.memory_mb })
                            : t("containers.details.limits.unlimited")}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.cpu")}</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpus
                            ? t("containers.details.limits.cores", { val: details.limits.cpus })
                            : t("containers.details.limits.unlimited")}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.cpuSet")}</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpuset_cpus || t("containers.details.limits.all")}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.shares")}</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpu_shares || t("containers.details.limits.default")}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.pids")}</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.pids_limit || t("containers.details.limits.unlimited")}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">{t("containers.details.limits.restartPolicy")}</dt>
                        <dd className="text-zinc-200">
                          {details?.restart_policy || details?.limits?.restart_policy || "—"}
                          {details?.limits?.restart_policy === "on-failure" &&
                          details?.limits?.restart_max_retries
                            ? ` ${t("containers.details.limits.maxRetries", {
                                count: details.limits.restart_max_retries,
                              })}`
                            : ""}
                        </dd>
                      </div>
                    </dl>
                  )}

                  {limitsDraft && (
                    <div className="mt-2 space-y-2">
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.memoryMib")}</span>
                          <input
                            type="text"
                            value={limitsDraft.memory_mb ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, memory_mb: e.target.value })
                            }
                            placeholder="512"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.cpuCores")}</span>
                          <input
                            type="text"
                            value={limitsDraft.cpus ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, cpus: e.target.value })
                            }
                            placeholder="1.5"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.cpuSet")}</span>
                          <input
                            type="text"
                            value={limitsDraft.cpuset_cpus ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, cpuset_cpus: e.target.value })
                            }
                            placeholder="0-2,4"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.cpuShares")}</span>
                          <input
                            type="text"
                            value={limitsDraft.cpu_shares ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, cpu_shares: e.target.value })
                            }
                            placeholder="1024"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.pidsLimit")}</span>
                          <input
                            type="text"
                            value={limitsDraft.pids_limit ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, pids_limit: e.target.value })
                            }
                            placeholder="256"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.restartPolicy")}</span>
                          <select
                            value={limitsDraft.restart_policy ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, restart_policy: e.target.value })
                            }
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 text-xs text-white outline-none focus:border-zinc-600"
                          >
                            <option value="">{t("containers.details.limits.leaveUnchanged")}</option>
                            <option value="no">no</option>
                            <option value="always">always</option>
                            <option value="unless-stopped">unless-stopped</option>
                            <option value="on-failure">on-failure</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">{t("containers.details.limits.restartRetries")}</span>
                          <input
                            type="text"
                            value={limitsDraft.restart_max_retries ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({
                                ...limitsDraft,
                                restart_max_retries: e.target.value,
                              })
                            }
                            placeholder="5"
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 font-mono text-xs text-white outline-none focus:border-zinc-600 placeholder:text-zinc-700"
                            disabled={(limitsDraft.restart_policy || "") !== "on-failure"}
                          />
                        </label>
                      </div>
                      <p className="text-[11px] text-zinc-600">
                        {t("containers.details.limits.emptyHint")}
                      </p>
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setLimitsDraft(null)}
                          disabled={savingLimits}
                        >
                          {t("common.app.cancel")}
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={handleSaveLimits}
                          disabled={savingLimits}
                        >
                          {savingLimits ? t("common.app.saving") : t("common.app.save")}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex-1 bg-zinc-950 border border-zinc-800 rounded-none p-4 overflow-hidden shadow-inner">
                  <pre className="h-full font-mono text-xs text-blue-300/90 overflow-y-auto whitespace-pre-wrap select-text leading-relaxed">
                    {details?.raw_json ||
                      (inspectError
                        ? t("containers.details.inspect.inspectFailed", { error: inspectError })
                        : t("containers.details.inspect.loading"))}
                  </pre>
                </div>
              </div>
            )}

            {activeTab === "terminal" && (
              <div className="h-full flex flex-col space-y-3 min-h-0">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500 font-mono">
                    {isRunning
                      ? t("containers.details.terminal.interactiveLive")
                      : debug
                        ? t("containers.details.terminal.debugAttaching")
                        : t("containers.details.terminal.notRunning")}
                  </span>
                  {isRunning && (
                    <span className="text-[10px] text-zinc-600 font-mono">
                      {t("containers.details.terminal.typeHint")}
                    </span>
                  )}
                </div>

                <div className="flex-1 bg-zinc-950 border border-zinc-800 rounded-none p-3 overflow-hidden shadow-inner flex flex-col min-h-0">
                  {isRunning || debug ? (
                    <InteractiveTerminal
                      key={containerId + (debug ? ":debug" : "")}
                      containerId={containerId}
                      debug={debug}
                      fontSize={terminalFontSize}
                      onSessionLive={() => {
                        setTerminalActive(true);
                        // the Debug flow may have just started the container
                        void loadAll();
                      }}
                      onSessionEnded={() => {
                        setTerminalActive(false);
                      }}
                    />
                  ) : (
                    <div className="h-full flex flex-col items-center justify-center gap-3 text-center px-6">
                      <p className="text-sm text-zinc-400">
                        {t("containers.details.terminal.stateNoticePrefix")}{" "}
                        <span className="font-semibold">
                          {details?.state
                            ? translateStatus(details.state)
                            : t("containers.details.terminal.stateNotRunning")}
                        </span>
                        .
                      </p>
                      <p className="text-xs text-zinc-600 max-w-sm">
                        {t("containers.details.terminal.debugHint")}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
    </ModalShell>
  );
};
