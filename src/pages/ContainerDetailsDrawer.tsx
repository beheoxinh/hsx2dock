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
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [logs, setLogs] = useState<string>("");
  const [, setLoading] = useState(false);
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
      toast.success("Resource limits updated");
      setLimitsDraft(null);
      await loadAll();
    } catch (err) {
      toast.error("Could not update limits", String(err));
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
      toast.error("Name required", "A container name cannot be empty.");
      return;
    }
    if (next === (details?.name || "").replace(/^\//, "")) {
      setRenaming(false);
      return;
    }
    // Docker's own rule: [a-zA-Z0-9][a-zA-Z0-9_.-]*
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(next)) {
      toast.error(
        "Invalid name",
        "Use letters, digits, '_', '.' and '-' (must start with a letter or digit)."
      );
      return;
    }
    try {
      setSavingName(true);
      await api.renameContainer(containerId, next);
      // Routes and group members follow the new name on the backend.
      void primeContainerStore(true);
      toast.success("Container renamed", `Now named ${next}`);
      setRenaming(false);
      await loadAll();
    } catch (err) {
      toast.error("Could not rename container", String(err));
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
  const loadAll = async () => {
    if (!containerId) return;
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setInspectError(null);
      setLogsError(null);
      const [det, log, st] = await Promise.allSettled([
        api.inspectContainer(containerId),
        api.getContainerLogs(containerId, "400"),
        api.getContainerStats(containerId),
      ]);
      if (seq !== loadSeq.current) return;

      if (det.status === "fulfilled") {
        setDetails(det.value);
      } else {
        setInspectError(String(det.reason));
      }
      if (log.status === "fulfilled") {
        setLogs(log.value);
      } else {
        setLogsError(String(log.reason));
      }
      if (st.status === "fulfilled") setStats(st.value);
    } catch (e) {
      console.error(e);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  // A different container must not show the previous one's details, logs or
  // stats while its own load is in flight. Bumping loadSeq also drops any
  // answer still on its way for the old container.
  useEffect(() => {
    setDetails(null);
    setStats(null);
    setLogs("");
    setInspectError(null);
    setLogsError(null);
    setLimitsDraft(null);
    setRenaming(false);
    setTerminalActive(false);
    if (containerId) {
      loadAll();
    }
    return () => {
      loadSeq.current++;
    };
  }, [containerId]);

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

  // Live telemetry: while the Stats tab is open on a running container, refresh
  // the figures every 2s. One request at a time; a switch of container or tab
  // cancels the loop so a late answer cannot land on the wrong view.
  useEffect(() => {
    if (!containerId || activeTab !== "stats" || !isRunning) return;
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
    const timer = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [containerId, activeTab, isRunning]);

  const handleCopyInspect = async () => {
    if (!details?.raw_json) return;
    try {
      await navigator.clipboard.writeText(details.raw_json);
      setCopied(true);
      toast.success("Copied to clipboard", "Raw container inspect JSON copied.");
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.error("Could not copy inspect JSON", String(err));
    }
  };

  const handleCopyLogs = async () => {
    const textToCopy = logFilter ? filteredLogs : logs;
    if (!textToCopy) {
      toast.info("Nothing to copy", "No matching log lines to copy.");
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setLogsCopied(true);
      toast.success("Logs copied", "Container logs copied to clipboard.");
      setTimeout(() => setLogsCopied(false), 2000);
    } catch (err) {
      toast.error("Could not copy logs", String(err));
    }
  };

  const handleRequestClose = useCallback(async () => {
    if (confirmingCloseRef.current) return;
    if (terminalActive && activeTab === "terminal") {
      confirmingCloseRef.current = true;
      setConfirmingClose(true);
      try {
        const confirmed = await modal.showConfirm(
          "An interactive terminal session is still active. Closing this dialog will terminate the session.",
          "Close Active Terminal?",
          "warning"
        );
        if (!confirmed) return;
      } finally {
        confirmingCloseRef.current = false;
        setConfirmingClose(false);
      }
    }
    onClose();
  }, [terminalActive, activeTab, modal, onClose]);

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
      ariaLabel={`Container details: ${details?.name.replace(/^\//, "") || containerId.slice(0, 12)}`}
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
                    placeholder="container-name"
                    className="h-8 w-56 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-sm text-white outline-none focus:border-blue-500"
                  />
                  <Button
                    size="sm"
                    onClick={handleRename}
                    disabled={savingName || !nameDraft.trim()}
                    isLoading={savingName}
                  >
                    Save
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRenaming(false)} disabled={savingName}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <>
                  <span className="font-semibold text-white tracking-tight truncate">
                    {details?.name.replace(/^\//, "") || containerId.slice(0, 12)}
                  </span>
                  <button
                    type="button"
                    title="Rename container"
                    aria-label="Rename container"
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
              <Button variant="ghost" size="icon" onClick={loadAll} title="Reload Data">
                <RotateCw className="w-4 h-4" />
              </Button>

              {onOpenEditConfig && details && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onOpenEditConfig(details)}
                  title="Edit container & recreate (ports, env, mounts, command)"
                  aria-label="Edit container configuration"
                  className="text-amber-400 hover:text-amber-300 hover:bg-amber-500/10"
                >
                  <Settings2 className="w-4 h-4" />
                </Button>
              )}

              <Button variant="ghost" size="icon" onClick={handleRequestClose} title="Close">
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
              Logs Stream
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
              Live Telemetry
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
              Inspect JSON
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
              Exec Terminal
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
                      placeholder="Search log lines..."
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
                      title={followLogs ? "Pause live log tail" : "Follow live log output"}
                    >
                      {followLogs ? (
                        <>
                          <Pause className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">Live</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 text-zinc-400" />
                          <span>Follow</span>
                        </>
                      )}
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleCopyLogs} className="gap-2">
                      {logsCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{logsCopied ? "Copied" : "Copy logs"}</span>
                    </Button>
                  </div>
                </div>

                {logsError && (
                  <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 break-words">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Failed to load logs: {logsError}
                    </span>
                    <Button variant="ghost" size="sm" onClick={loadAll} className="text-rose-200 h-7">
                      Retry
                    </Button>
                  </div>
                )}

                <div className="flex-1 bg-zinc-950 border border-zinc-800 rounded-none p-3 overflow-hidden shadow-inner flex flex-col select-text">
                  <TerminalViewer
                    logs={
                      logFilter
                        ? filteredLogs || "No log lines match your filter."
                        : logs || (logsError ? "Unable to display logs." : "No logs output recorded.")
                    }
                  />
                </div>
              </div>
            )}

            {activeTab === "stats" && (
              <div className="space-y-6">
                <div className="grid grid-cols-2 gap-4">
                  <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
                    <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                      CPU Compute
                    </span>
                    <div className="text-3xl font-extrabold text-blue-400 mt-2 font-mono">
                      {stats ? `${stats.cpu_percent.toFixed(2)}%` : "0%"}
                    </div>
                  </div>
                  <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
                    <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                      Memory Allocated
                    </span>
                    <div className="text-3xl font-extrabold text-emerald-400 mt-2 font-mono">
                      {stats ? formatBytes(stats.mem_usage) : "0 B"}
                    </div>
                    <span className="text-xs text-zinc-500 mt-1 block">
                      Limit: {stats ? formatBytes(stats.mem_limit) : "Unlimited"}
                    </span>
                  </div>
                  <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
                    <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                      Network Inbound (RX)
                    </span>
                    <div className="text-3xl font-extrabold text-zinc-200 mt-2 font-mono">
                      {stats ? formatBytes(stats.net_rx) : "0 B"}
                    </div>
                  </div>
                  <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 shadow-lg">
                    <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                      Network Outbound (TX)
                    </span>
                    <div className="text-3xl font-extrabold text-zinc-200 mt-2 font-mono">
                      {stats ? formatBytes(stats.net_tx) : "0 B"}
                    </div>
                  </div>
                </div>

                <div className="bg-zinc-900/40 border border-zinc-800 rounded-2xl p-6 space-y-4 text-xs shadow-lg">
                  <h4 className="font-semibold text-white text-sm">Network Configuration & Mounts</h4>
                  <div className="flex justify-between py-2 border-b border-zinc-800/40">
                    <span className="text-zinc-500">Internal IPv4</span>
                    <span className="font-mono text-zinc-200">
                      {details?.ip_address || "None"}
                    </span>
                  </div>
                  <div className="py-2">
                    <span className="text-zinc-500 block mb-2 font-medium">Mountpoints:</span>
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
                      <span className="text-zinc-600">No mounted volumes</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeTab === "inspect" && (
              <div className="h-full flex flex-col space-y-3">
                {inspectError && (
                  <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 break-words">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Failed to inspect container: {inspectError}
                    </span>
                    <Button variant="ghost" size="sm" onClick={loadAll} className="text-rose-200 h-7">
                      Retry
                    </Button>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500 font-mono">
                    Complete Docker Container Inspection
                  </span>
                  <Button variant="outline" size="sm" onClick={handleCopyInspect} className="gap-2">
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? "Copied" : "Copy JSON"}</span>
                  </Button>
                </div>

                {/* Quick actions banner */}
                {details && onOpenEditConfig && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 flex items-center justify-between">
                    <div>
                      <span className="text-xs font-semibold text-white block">
                        Edit Full Configuration
                      </span>
                      <span className="text-[11px] text-zinc-400 block mt-0.5">
                        Modify ports, environment variables, mounts, command or image (recreate)
                      </span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenEditConfig(details)}
                      className="gap-1.5 text-xs text-amber-400 border-amber-500/30 hover:bg-amber-500/10"
                    >
                      <Settings2 className="w-3.5 h-3.5" />
                      Edit & Recreate
                    </Button>
                  </div>
                )}

                {/* Resource limits snapshot + inline editor */}
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-300">
                      Resource limits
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
                        Edit
                      </Button>
                    )}
                  </div>

                  {!limitsDraft && (
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[11px] sm:grid-cols-3">
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">Memory</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.memory_mb
                            ? `${details.limits.memory_mb} MiB`
                            : "unlimited"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">CPU</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpus
                            ? `${details.limits.cpus} cores`
                            : "unlimited"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">CPU set</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpuset_cpus || "all"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">Shares</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.cpu_shares || "default"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">PIDs</dt>
                        <dd className="text-zinc-200">
                          {details?.limits?.pids_limit || "unlimited"}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-zinc-500">Restart policy</dt>
                        <dd className="text-zinc-200">
                          {details?.restart_policy || details?.limits?.restart_policy || "—"}
                          {details?.limits?.restart_policy === "on-failure" &&
                          details?.limits?.restart_max_retries
                            ? ` (max ${details.limits.restart_max_retries})`
                            : ""}
                        </dd>
                      </div>
                    </dl>
                  )}

                  {limitsDraft && (
                    <div className="mt-2 space-y-2">
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">Memory (MiB)</span>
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
                          <span className="text-[11px] text-zinc-500">CPU (cores)</span>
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
                          <span className="text-[11px] text-zinc-500">CPU set</span>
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
                          <span className="text-[11px] text-zinc-500">CPU shares</span>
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
                          <span className="text-[11px] text-zinc-500">PIDs limit</span>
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
                          <span className="text-[11px] text-zinc-500">Restart policy</span>
                          <select
                            value={limitsDraft.restart_policy ?? ""}
                            onChange={(e) =>
                              setLimitsDraft({ ...limitsDraft, restart_policy: e.target.value })
                            }
                            className="h-8 w-full rounded-md border border-zinc-800 bg-zinc-950/60 px-2 text-xs text-white outline-none focus:border-zinc-600"
                          >
                            <option value="">leave unchanged</option>
                            <option value="no">no</option>
                            <option value="always">always</option>
                            <option value="unless-stopped">unless-stopped</option>
                            <option value="on-failure">on-failure</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-zinc-500">Restart retries (on-failure)</span>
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
                        Leaving a field empty keeps its current value — the engine can
                        change a limit but cannot remove one.
                      </p>
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setLimitsDraft(null)}
                          disabled={savingLimits}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={handleSaveLimits}
                          disabled={savingLimits}
                        >
                          {savingLimits ? "Saving…" : "Save"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex-1 bg-zinc-950 border border-zinc-800 rounded-none p-4 overflow-hidden shadow-inner">
                  <pre className="h-full font-mono text-xs text-blue-300/90 overflow-y-auto whitespace-pre-wrap select-text leading-relaxed">
                    {details?.raw_json ||
                      (inspectError ? `Inspect failed: ${inspectError}` : "Loading inspect JSON...")}
                  </pre>
                </div>
              </div>
            )}

            {activeTab === "terminal" && (
              <div className="h-full flex flex-col space-y-3 min-h-0">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-zinc-500 font-mono">
                    {isRunning
                      ? "Interactive shell — stdin is live"
                      : debug
                        ? "Debug — starting container & attaching…"
                        : "Container is not running"}
                  </span>
                  {isRunning && (
                    <span className="text-[10px] text-zinc-600 font-mono">
                      type to interact · exit ends the session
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
                        This container is{" "}
                        <span className="font-semibold">
                          {details?.state || "not running"}
                        </span>
                        .
                      </p>
                      <p className="text-xs text-zinc-600 max-w-sm">
                        A shell needs a running container. Use the Debug action on
                        the container row to start it and attach a shell
                        automatically.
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
