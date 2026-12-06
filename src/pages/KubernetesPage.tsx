import { installBinary } from "../lib/binaryUpdates";
import { useModal } from "../components/ui/ModalContext";
import { useToast } from "../components/ui/Toast";
import { useTranslation } from "../i18n";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Hexagon,
  Plus,
  Download,
  Loader2,
  Package,
  RefreshCw,
  AlertTriangle,
  Rocket,
  ArrowLeft,
} from "lucide-react";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { StatusBadge } from "../components/ui/StatusBadge";
import { Switch } from "../components/ui/Switch";
import { ClusterMonitor, type MonitorTab } from "../components/k8s/ClusterMonitor";
import { ClusterCard } from "../components/k8s/ClusterCard";
import { ClusterToolbar, type BulkProgress } from "../components/k8s/ClusterToolbar";
import { ClusterPrefsDialog } from "../components/k8s/ClusterPrefsDialog";
import { YamlApplyModal } from "../components/k8s/YamlApplyModal";
import { KubeShellModal } from "../components/k8s/KubeShellModal";
import { CreateClusterWizard } from "../components/k8s/CreateClusterWizard";
import { LocalRegistryModal } from "../components/k8s/LocalRegistryModal";
import { SnapshotsModal } from "../components/k8s/SnapshotsModal";
import { HistoryPanel } from "../components/k8s/HistoryPanel";
import { AlertsPanel } from "../components/k8s/AlertsPanel";
import { listen } from "@tauri-apps/api/event";
import { api, disposeListener, events } from "../lib/api";
import { HISTORY_REFRESH_MS, historyToCardSeries } from "../lib/clusterHistory";
import { peekDashboardClusters } from "../lib/dashboardStore";
import {
  browserStorage,
  collectTags,
  filterClusters,
  isAccessStale,
  normalizeColor,
  normalizeTags,
  readListView,
  settleWithConcurrency,
  sortClusters,
  statusCounts,
  writeListView,
  type ListView,
  type SortKey,
  type StatusFilter,
} from "../lib/k8sClusterList";
import type {
  ClusterAccess,
  ClusterAlert,
  ClusterAlertsEvent,
  ClusterSpec,
  KindCluster,
  KindClusterPrefs,
  KindInstallStatus,
  KindProgressPayload,
  PortForwardInfo,
} from "../types";
import type { DaemonState } from "../types";
import { EngineGate } from "../components/ui/EngineGate";

const DEFAULT_PREFS: KindClusterPrefs = { autoStart: false, nodeCpuM: 0, nodeMemoryMb: 0 };
const NO_FORWARDS: PortForwardInfo[] = [];
const NO_ALERTS: ClusterAlert[] = [];
const NO_LOG_LINES: KindProgressPayload[] = [];

interface CardHandlers {
  onToggleAutoStart: () => void;
  onOpenMonitor: () => void;
  onTogglePower: () => void;
  onOpenShell: () => void;
  onApply: (tab: "yaml" | "quick") => void;
  onPrefs: () => void;
  onCopyKubeconfig: () => void;
  onAddWorker: () => void;
  onOpenSnapshots: () => void;
  onAddHostKubeconfig: () => void;
  onRemoveHostKubeconfig: () => void;
  onOpenHostTerminal: () => void;
  onCopyContext: () => void;
  onDelete: () => void;
  onClearLog: () => void;
  onMenuOpenChange: (open: boolean) => void;
}

export type OpenClusterFocus =
  | string
  | { cluster: string; tab?: MonitorTab; initialTab?: MonitorTab }
  | { name: string; tab?: MonitorTab; initialTab?: MonitorTab };

interface KubernetesPageProps {
  refreshKey?: number;
  /** Engine state — the page renders an EngineGate panel unless Running. */
  daemonState?: DaemonState;
  /** Cluster a tray row or alert asked to open; null opens the cluster list. */
  openCluster?: OpenClusterFocus | null;
  onOpenClusterConsumed?: () => void;
}

function parseOpenCluster(val: unknown): { name: string; tab?: MonitorTab } | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? { name: trimmed } : null;
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const rawName = obj.cluster ?? obj.name;
    if (typeof rawName === "string" && rawName.trim()) {
      const rawTab = obj.tab ?? obj.initialTab;
      return {
        name: rawName.trim(),
        tab: typeof rawTab === "string" ? (rawTab as MonitorTab) : undefined,
      };
    }
  }
  return null;
}

export const KubernetesPage: React.FC<KubernetesPageProps> = ({
  refreshKey,
  daemonState = "Running",
  openCluster,
  onOpenClusterConsumed,
}) => {
  // Engine off → clusters are unreachable by definition; keep zero polling or
  // fetch effects mounted while the engine is not Running.
  if (daemonState !== "Running") {
    return (
      <EngineGate state={daemonState} resource="kubernetes">
        {null}
      </EngineGate>
    );
  }
  return (
    <KubernetesView
      refreshKey={refreshKey}
      openCluster={openCluster}
      onOpenClusterConsumed={onOpenClusterConsumed}
    />
  );
};

const KubernetesView: React.FC<{
  refreshKey?: number;
  openCluster?: OpenClusterFocus | null;
  onOpenClusterConsumed?: () => void;
}> = ({ refreshKey, openCluster, onOpenClusterConsumed }) => {
  const modal = useModal();
  const toast = useToast();
  const { t } = useTranslation();
  const [status, setStatus] = useState<KindInstallStatus | null>(null);
  // Seeded from the dashboard cache so the cards paint at once; the first
  // pass below revalidates them.
  const [clusters, setClusters] = useState<KindCluster[]>(peekDashboardClusters);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // kind binary install state (driven by kind-install-progress events).
  const [installing, setInstalling] = useState(false);
  const [installPct, setInstallPct] = useState<number | null>(null);
  const [installDetail, setInstallDetail] = useState<string | null>(null);

  // Create-cluster wizard; its defaults come from Settings → Kubernetes.
  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaults, setCreateDefaults] = useState({ nodes: 1, image: "" });
  const [creating, setCreating] = useState(false);
  const [registryOpen, setRegistryOpen] = useState(false);

  // One long-running kind operation at a time (create/delete/kubeconfig).
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<KindProgressPayload[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  // Per-cluster sparkline history: pods/cpu/mem come from the backend history,
  // disk is accumulated from the polled list (the backend does not carry it).
  const [history, setHistory] = useState<
    Record<string, { pods: number[]; cpu: number[]; mem: number[]; disk: number[] }>
  >({});

  // Port-forwards across all clusters; each card receives its own slice.
  const [forwards, setForwards] = useState<PortForwardInfo[]>([]);

  // Active alerts per cluster, from the first pull and the pushed events.
  const [alertsByCluster, setAlertsByCluster] = useState<Record<string, ClusterAlert[]>>({});

  // Cluster whose snapshots modal is open (null = closed).
  const [snapshotsFor, setSnapshotsFor] = useState<string | null>(null);

  // Full monitoring screen for the selected cluster (null = cluster list).
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [detailInitialTab, setDetailInitialTab] = useState<MonitorTab | undefined>(undefined);
  const [offlineTab, setOfflineTab] = useState<"history" | "alerts">("history");
  const [apiReadyOverride, setApiReadyOverride] = useState<Record<string, boolean>>({});
  const detailOpen = detailFor !== null;
  const detailCluster = useMemo(
    () => (detailFor ? clusters.find((c) => c.name === detailFor) ?? null : null),
    [clusters, detailFor]
  );

  // A tray cluster row sets `openCluster`; open that monitor once per change.
  const consumedOpenRef = useRef<OpenClusterFocus | null>(null);
  useEffect(() => {
    if (!openCluster) {
      consumedOpenRef.current = null;
      return;
    }
    if (openCluster === consumedOpenRef.current) return;
    consumedOpenRef.current = openCluster;
    const parsed = parseOpenCluster(openCluster);
    if (!parsed) return;
    setDetailFor(parsed.name);
    setDetailInitialTab(parsed.tab);
    if (parsed.tab === "alerts") setOfflineTab("alerts");
    else if (parsed.tab === "history") setOfflineTab("history");
    onOpenClusterConsumed?.();
  }, [openCluster, onOpenClusterConsumed]);

  // A window-level request (e.g. an alert click-through) opens that monitor.
  useEffect(() => {
    const onOpenCluster = (event: Event) => {
      const parsed = parseOpenCluster((event as CustomEvent<unknown>).detail);
      if (!parsed) return;
      setDetailFor(parsed.name);
      setDetailInitialTab(parsed.tab);
      if (parsed.tab === "alerts") setOfflineTab("alerts");
      else if (parsed.tab === "history") setOfflineTab("history");
    };
    window.addEventListener("hsx:open-cluster", onOpenCluster);
    return () => window.removeEventListener("hsx:open-cluster", onOpenCluster);
  }, []);

  // Port-forwards: poll every 5 s while the list view is active and the document is visible.
  useEffect(() => {
    if (detailOpen) return;
    let cancelled = false;
    let inFlight = false;
    const load = () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      api
        .listPortForwards()
        .then((list) => {
          if (!cancelled) setForwards(list);
        })
        .catch(() => {
          /* keep the last list; the next tick retries */
        })
        .finally(() => {
          inFlight = false;
        });
    };
    load();
    const timer = window.setInterval(load, 5000);
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [detailOpen]);

  // Alerts: one pull on mount, then the pushed `cluster-alerts` events.
  useEffect(() => {
    let cancelled = false;
    api
      .listClusterAlerts()
      .then((list) => {
        if (cancelled) return;
        const grouped: Record<string, ClusterAlert[]> = {};
        for (const a of list) {
          if (!grouped[a.cluster]) grouped[a.cluster] = [];
          grouped[a.cluster].push(a);
        }
        // Events that arrived before this pull are newer; they win.
        setAlertsByCluster((prev) => ({ ...grouped, ...prev }));
      })
      .catch(() => {});
    const unlisten = disposeListener(
      listen<ClusterAlertsEvent>("cluster-alerts", (e) =>
        setAlertsByCluster((prev) => ({ ...prev, [e.payload.cluster]: e.payload.alerts }))
      )
    );
    return () => {
      cancelled = true;
      unlisten();
    };
  }, []);

  // Per-cluster prefs (auto-start, per-node caps) mirrored from the config.
  const [prefsByName, setPrefsByName] = useState<Record<string, KindClusterPrefs>>({});
  const [prefsEdit, setPrefsEdit] = useState<
    (KindClusterPrefs & { name: string; isNew?: boolean }) | null
  >(null);
  const [prefsSaving, setPrefsSaving] = useState(false);
  // Master switch: start auto-start clusters together with the engine.
  const [engineAutoStart, setEngineAutoStart] = useState(false);
  const [autoStartBusy, setAutoStartBusy] = useState(false);
  // Toggles stay inert until the persisted prefs are read, so the first click
  // can never write back a stale `false` over an enabled cluster.
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const loadPrefs = async () => {
    try {
      const cfg = await api.getAppConfig();
      setPrefsByName(cfg.kind_cluster_prefs ?? {});
      setEngineAutoStart(cfg.kind_auto_start ?? false);
    } catch (e) {
      console.error(e);
    } finally {
      setPrefsLoaded(true);
    }
  };
  const savePrefs = async () => {
    if (!prefsEdit) return;
    const trimmed: KindClusterPrefs = {
      autoStart: prefsEdit.autoStart,
      nodeCpuM: Math.max(0, Math.round(prefsEdit.nodeCpuM || 0)),
      nodeMemoryMb: Math.max(0, Math.round(prefsEdit.nodeMemoryMb || 0)),
      color: normalizeColor(prefsEdit.color),
      tags: normalizeTags(prefsEdit.tags ?? []),
    };
    try {
      setPrefsSaving(true);
      await api.setClusterPrefs(prefsEdit.name, trimmed);
      setPrefsByName((p) => ({ ...p, [prefsEdit.name]: trimmed }));
      toast.success(t("kubernetes.page.toast.prefsSaved"), prefsEdit.name);
      setPrefsEdit(null);
      await loadAll();
    } catch (e) {
      toast.error(t("kubernetes.page.toast.prefsSaveFailed"), String(e));
    } finally {
      setPrefsSaving(false);
    }
  };
  const prefsFor = (name: string): KindClusterPrefs =>
    prefsByName[name] ?? DEFAULT_PREFS;

  /** Master auto-start switch: engine up → start the marked clusters. */
  const toggleEngineAutoStart = async (next: boolean) => {
    try {
      setAutoStartBusy(true);
      await api.patchAppConfig({ kind_auto_start: next });
      setEngineAutoStart(next);
      const marked = Object.values(prefsByName).filter((p) => p.autoStart).length;
      toast.success(
        next
          ? t("kubernetes.page.toast.autoStartEnabled")
          : t("kubernetes.page.toast.autoStartDisabled"),
        next
          ? marked === 1
            ? t("kubernetes.page.toast.autoStartEnabledOne")
            : t("kubernetes.page.toast.autoStartEnabledMany", { count: marked })
          : t("kubernetes.page.toast.autoStartDisabledDesc")
      );
    } catch (e) {
      toast.error(t("kubernetes.page.toast.autoStartUpdateFailed"), String(e));
    } finally {
      setAutoStartBusy(false);
    }
  };

  /** Per-cluster switch on each card (honoured when the master is on). */
  const toggleClusterAutoStart = async (c: KindCluster) => {
    const current = prefsFor(c.name);
    const next = { ...current, autoStart: !current.autoStart };
    try {
      await api.setClusterPrefs(c.name, next);
      setPrefsByName((p) => ({ ...p, [c.name]: next }));
      toast.success(
        next.autoStart
          ? t("kubernetes.page.toast.clusterAutoStartOn")
          : t("kubernetes.page.toast.clusterAutoStartOff"),
        next.autoStart
          ? engineAutoStart
            ? t("kubernetes.page.toast.clusterAutoStartWillStart", { name: c.name })
            : t("kubernetes.page.toast.clusterAutoStartNeedMaster", { name: c.name })
          : t("kubernetes.page.toast.clusterAutoStartWait", { name: c.name })
      );
    } catch (e) {
      toast.error(t("kubernetes.page.toast.autoStartUpdateFailed"), String(e));
    }
  };

  // Disk samples for the card sparklines (capped ring buffer), recorded once
  // per poll only when the backend reported a non-null disk size.
  const recordDiskSamples = (list: KindCluster[]) => {
    setHistory((prev) => {
      const next: typeof prev = {};
      for (const c of list) {
        if (prev[c.name]) next[c.name] = prev[c.name];
      }
      for (const c of list) {
        if (!c.running || c.disk_size_bytes == null) continue;
        const cur = next[c.name] ?? { pods: [], cpu: [], mem: [], disk: [] };
        next[c.name] = {
          ...cur,
          disk: [...cur.disk, c.disk_size_bytes].slice(-40),
        };
      }
      return next;
    });
  };

  // Each load gets a sequence number: a slow pass that started before a
  // newer one (refresh clicked twice, engine restarted) must not overwrite it.
  const loadSeq = useRef(0);
  const loadAll = async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    // Install status is a local file read; show it without waiting for the
    // cluster pass, which talks to Docker and every API server.
    api
      .kindStatus()
      .then((st) => seq === loadSeq.current && setStatus(st))
      .catch(() => {});
    try {
      const list = await api.listKindClusters();
      if (seq !== loadSeq.current) return;
      setClusters(list);
      recordDiskSamples(list);
      setLoadError(null);
    } catch (e) {
      if (seq === loadSeq.current) setLoadError(String(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
    // Create/delete add or drop per-cluster prefs.
    loadPrefs();
  };

  useEffect(() => {
    loadAll();
  }, [refreshKey]);

  // Silent cluster refresh (no loading spinner) for the background card poll.
  const refreshInflight = useRef(false);
  const refreshClusters = async () => {
    // A slow kind/docker answer must not stack polls on top of each other.
    if (refreshInflight.current) return;
    refreshInflight.current = true;
    const seq = loadSeq.current;
    try {
      const list = await api.listKindClusters();
      // A full load started meanwhile owns the list now.
      if (seq !== loadSeq.current) return;
      setClusters(list);
      recordDiskSamples(list);
      setLoadError(null);
    } catch {
      /* keep last-known list; cards simply stop updating until the next poll */
    } finally {
      refreshInflight.current = false;
    }
  };

  // Running-cluster cards need fresh uptime/pods/usage — poll gently so the
  // stats and sparklines stay alive without user interaction. Pause while
  // ClusterMonitor (or another detail view) is open, unless we are waiting for
  // a booting cluster's /readyz check, in which case reuse this same poll.
  const waitingReadyName =
    detailCluster &&
    detailCluster.running &&
    detailCluster.api_ready === false &&
    !apiReadyOverride[detailCluster.name]
      ? detailCluster.name
      : null;
  const waitingReadyRef = useRef<string | null>(null);
  waitingReadyRef.current = waitingReadyName;
  const detailOpenRef = useRef(detailOpen);
  detailOpenRef.current = detailOpen;
  const pausedByDetailRef = useRef(false);

  const hasRunning = clusters.some((c) => c.running);
  const shouldPollClusters = hasRunning && (!detailOpen || waitingReadyName !== null);
  useEffect(() => {
    if (detailOpen && waitingReadyName === null) {
      pausedByDetailRef.current = true;
    }
    if (!shouldPollClusters) return;
    let cancelled = false;
    const tick = async () => {
      // Nobody is looking at a hidden window: skip the docker round-trips.
      if (document.hidden || cancelled) return;
      await refreshClusters();
      const readyTarget = waitingReadyRef.current;
      if (cancelled || !readyTarget) return;
      try {
        const s = await api.getClusterSummary(readyTarget);
        if (!cancelled && s.ready) {
          setApiReadyOverride((prev) => ({ ...prev, [readyTarget]: true }));
        }
      } catch {
        /* still starting */
      }
    };
    if (pausedByDetailRef.current) {
      pausedByDetailRef.current = false;
      void tick();
    }
    const t = window.setInterval(() => void tick(), 10_000);
    const onVisible = () => {
      if (!document.hidden && waitingReadyRef.current) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldPollClusters, waitingReadyName !== null]);

  useEffect(() => {
    setApiReadyOverride((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const name of Object.keys(next)) {
        const c = clusters.find((x) => x.name === name);
        if (!c || !c.running || c.api_ready === true) {
          delete next[name];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [clusters]);

  // Backend history (pods, cpu, mem) for running clusters. Read by the ref so
  // the interval below does not restart on every list refresh.
  const clustersRef = useRef<KindCluster[]>([]);
  useEffect(() => {
    clustersRef.current = clusters;
  }, [clusters]);

  const [listLoadedOnce, setListLoadedOnce] = useState(false);
  useEffect(() => {
    if (!loading) setListLoadedOnce(true);
  }, [loading]);

  const historyInflight = useRef(false);
  const refreshHistory = async () => {
    if (historyInflight.current) return;
    const running = clustersRef.current.filter((c) => c.running).map((c) => c.name);
    if (running.length === 0) return;
    historyInflight.current = true;
    try {
      const results = await Promise.allSettled(
        running.map((name) => api.clusterHistory(name, "1h"))
      );
      setHistory((prev) => {
        const next = { ...prev };
        results.forEach((r, i) => {
          const name = running[i];
          if (r.status !== "fulfilled") return;
          // A cluster deleted while the request was in flight gets no entry.
          if (!clustersRef.current.some((c) => c.name === name)) return;
          const series = historyToCardSeries(r.value);
          next[name] = {
            pods: series.pods,
            cpu: series.cpu,
            mem: series.mem,
            disk: prev[name]?.disk ?? [],
          };
        });
        return next;
      });
    } finally {
      historyInflight.current = false;
    }
  };

  // First pull once the list has loaded, then every HISTORY_REFRESH_MS while
  // visible and on the cluster list (paused while detail view is open).
  useEffect(() => {
    if (!listLoadedOnce || detailOpen) return;
    void refreshHistory();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshHistory();
    }, HISTORY_REFRESH_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listLoadedOnce, detailOpen]);

  // Pre-fill the create wizard from Settings → Kubernetes defaults.
  useEffect(() => {
    api
      .getAppConfig()
      .then((cfg) => {
        setCreateDefaults({
          nodes: cfg.kind_default_nodes ?? 1,
          image: cfg.kind_default_image ?? "",
        });
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const unlistenProgress = disposeListener(events.onKindProgress((payload) => {
      setLogLines((prev) => [...prev.slice(-199), payload]);
    }));

    const unlistenInstall = disposeListener(events.onKindInstallProgress((payload) => {
      if (payload.error) {
        setInstalling(false);
        setInstallPct(null);
        setInstallDetail(null);
        toast.error(t("kubernetes.page.toast.kindInstallFailed"), payload.error);
        return;
      }
      if (payload.fraction != null) {
        setInstallPct(Math.min(100, Math.round(payload.fraction * 100)));
      }
      if (payload.detail) {
        setInstallDetail(payload.detail);
      }
      if (payload.done) {
        setInstalling(false);
        setInstallPct(100);
        toast.success(
          t("kubernetes.page.toast.kindInstalled"),
          t("kubernetes.page.toast.kindInstalledDesc")
        );
        api.kindStatus().then(setStatus).catch(() => {});
      }
    }));

    return () => {
      unlistenProgress();
      unlistenInstall();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the live log pinned to the bottom while kind streams output.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logLines]);

  const handleInstall = async () => {
    try {
      setInstalling(true);
      setInstallPct(0);
      setInstallDetail(null);
      // Through the shared store, so Settings shows the same run and an
      // update there cannot start alongside this install.
      await installBinary("kind");
    } catch (e) {
      setInstalling(false);
      setInstallPct(null);
      setInstallDetail(null);
      toast.error(t("kubernetes.page.toast.kindInstallFailed"), String(e));
    }
  };

  /** Creates from the wizard; `config` is a hand-edited kind YAML that wins over `spec`. */
  const handleCreate = async (name: string, spec: ClusterSpec, config?: string) => {
    if (busyOp) return;
    try {
      setCreating(true);
      setBusyOp("create");
      setLogLines([{ action: "create", name, line: t("kubernetes.page.log.creating", { name }) }]);
      await api.createKindClusterAdvanced(name, spec, config);
      setLogLines((prev) => prev.filter((l) => l.name !== name));
      setCreateOpen(false);
      toast.success(
        t("kubernetes.page.toast.clusterReady"),
        t("kubernetes.page.toast.clusterReadyDesc", { name })
      );
      await loadAll();
    } catch (err) {
      toast.error(t("kubernetes.page.toast.createFailed"), String(err));
    } finally {
      setCreating(false);
      setBusyOp(null);
    }
  };

  /** Adds a worker to a running cluster; the kind output streams onto its card. */
  const handleAddWorker = async (name: string) => {
    if (busyOp) return;
    try {
      setBusyOp("node");
      setLogLines([{ action: "node", name, line: t("kubernetes.page.log.addingWorker", { name }) }]);
      const node = await api.addClusterWorker(name);
      toast.success(t("kubernetes.page.toast.workerAdded"), node);
      await loadAll();
    } catch (err) {
      toast.error(t("kubernetes.page.toast.addWorkerFailed"), String(err));
    } finally {
      setBusyOp(null);
    }
  };

  const handleDelete = async (name: string) => {
    const confirmed = await modal.showConfirm(
      t("kubernetes.page.confirm.deleteMessage", { name }),
      t("kubernetes.page.confirm.deleteTitle"),
      "danger"
    );
    if (!confirmed || busyOp) return;
    try {
      setBusyOp("delete");
      setLogLines([{ action: "delete", name, line: t("kubernetes.page.log.deleting", { name }) }]);
      await api.deleteKindCluster(name);
      setLogLines((prev) => prev.filter((l) => l.name !== name));
      // A new cluster with the same name must not inherit these.
      const without = <T,>(m: Record<string, T>): Record<string, T> => {
        const { [name]: _gone, ...rest } = m;
        return rest;
      };
      setAlertsByCluster(without);
      setPrefsByName(without);
      toast.success(
        t("kubernetes.page.toast.clusterDeleted"),
        t("kubernetes.page.toast.clusterDeletedDesc", { name })
      );
      await loadAll();
    } catch (err) {
      toast.error(t("kubernetes.page.toast.deleteFailed"), String(err));
    } finally {
      setBusyOp(null);
    }
  };

  const handleKubeconfig = async (name: string) => {
    if (busyOp) return;
    try {
      setBusyOp("kubeconfig");
      const path = await api.getKindKubeconfig(name);
      try {
        await navigator.clipboard.writeText(path);
        toast.success(
          t("kubernetes.page.toast.kubeconfigCopied"),
          t("kubernetes.page.toast.kubeconfigUseHint", { path })
        );
      } catch {
        toast.info(t("kubernetes.page.toast.kubeconfigReady"), path);
      }
      await loadAll();
    } catch (err) {
      toast.error(t("kubernetes.page.toast.kubeconfigFailed"), String(err));
    } finally {
      setBusyOp(null);
    }
  };

  const handleTogglePower = async (c: KindCluster) => {
    if (busyOp) return;
    try {
      setBusyOp("power");
      setPowerFor(c.name);
      setLogLines([
        {
          action: c.running ? "stop" : "start",
          name: c.name,
          line: c.running
            ? t("kubernetes.page.log.stopping", { name: c.name })
            : t("kubernetes.page.log.starting", { name: c.name }),
        },
      ]);
      if (c.running) {
        await api.stopKindCluster(c.name);
        toast.success(
          t("kubernetes.page.toast.clusterStopped"),
          t("kubernetes.page.toast.clusterStoppedDesc", { name: c.name })
        );
      } else {
        await api.startKindCluster(c.name);
        toast.success(
          t("kubernetes.page.toast.clusterStarted"),
          t("kubernetes.page.toast.clusterStartedDesc", { name: c.name })
        );
      }
      await loadAll();
    } catch (err) {
      toast.error(t("kubernetes.page.toast.clusterActionFailed"), String(err));
    } finally {
      setBusyOp(null);
      setPowerFor(null);
    }
  };

  // List view: sort and filters are remembered per browser; the search text is not.
  const [view, setView] = useState<ListView>(() => readListView(browserStorage()));
  const patchView = (patch: Partial<ListView>) => setView((v) => ({ ...v, ...patch }));
  useEffect(() => {
    writeListView(browserStorage(), view);
  }, [view]);
  const [query, setQuery] = useState("");

  // Progress of a Start all / Stop all run.
  const [bulk, setBulk] = useState<BulkProgress | null>(null);

  // Host access per cluster. Fetched only for running clusters, reused for
  // 30 s, so the 10 s poll does not turn into a TCP probe per card per tick.
  const [access, setAccess] = useState<Record<string, { data: ClusterAccess | null; at: number }>>({});
  const accessRef = useRef(access);
  accessRef.current = access;
  const accessInflight = useRef(new Set<string>());
  const refreshAccess = (name: string) => {
    if (accessInflight.current.has(name)) return;
    accessInflight.current.add(name);
    api
      .getClusterAccess(name)
      .then((data) => setAccess((p) => ({ ...p, [name]: { data, at: Date.now() } })))
      .catch(() => setAccess((p) => ({ ...p, [name]: { data: null, at: Date.now() } })))
      .finally(() => accessInflight.current.delete(name));
  };
  useEffect(() => {
    if (detailOpen) return;
    const now = Date.now();
    const live = new Set<string>();
    for (const c of clusters) {
      if (!c.running) continue;
      live.add(c.name);
      if (!document.hidden && isAccessStale(accessRef.current[c.name]?.at, now)) {
        refreshAccess(c.name);
      }
    }
    // A stopped cluster's entry is dropped, so its next start fetches afresh
    // instead of showing the answer from before it stopped.
    setAccess((prev) => {
      const gone = Object.keys(prev).filter((n) => !live.has(n));
      if (gone.length === 0) return prev;
      const next = { ...prev };
      for (const n of gone) delete next[n];
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusters, detailOpen]);

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden || detailOpenRef.current) return;
      const now = Date.now();
      for (const c of clustersRef.current) {
        if (c.running && isAccessStale(accessRef.current[c.name]?.at, now)) {
          refreshAccess(c.name);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [powerFor, setPowerFor] = useState<string | null>(null);
  const [shellFor, setShellFor] = useState<string | null>(null);
  const [applyFor, setApplyFor] = useState<{ cluster: string; tab: "yaml" | "quick" } | null>(null);
  const [menuOpenFor, setMenuOpenFor] = useState<string | null>(null);

  const allTags = useMemo(
    () => collectTags(clusters.map((c) => prefsByName[c.name])),
    [clusters, prefsByName]
  );
  const counts = useMemo(() => statusCounts(clusters), [clusters]);
  const visible = useMemo(
    () =>
      sortClusters(
        filterClusters(clusters, (name) => prefsByName[name], {
          query,
          status: view.status,
          tag: view.tag,
        }),
        view.sort
      ),
    [clusters, prefsByName, query, view.status, view.tag, view.sort]
  );
  const filtersActive = query.trim() !== "" || view.status !== "all" || view.tag !== null;
  const clearFilters = () => {
    setQuery("");
    patchView({ status: "all", tag: null });
  };

  // Start all / Stop all act on every cluster, whatever the filters show.
  const { startable, stoppable } = useMemo(() => {
    const startList: string[] = [];
    const stopList: string[] = [];
    for (const c of clusters) {
      if (c.running) stopList.push(c.name);
      else startList.push(c.name);
    }
    return { startable: startList, stoppable: stopList };
  }, [clusters]);

  /** Start or stop the given clusters, two at a time; failures are reported, not fatal. */
  const bulkRun = async (action: "start" | "stop", names: string[]) => {
    if (busyOp || names.length === 0) return;
    setBusyOp("bulk");
    let failed = 0;
    setBulk({ action, done: 0, total: names.length, failed: 0 });
    try {
      const results = await settleWithConcurrency(
        names,
        2,
        async (name) => {
          try {
            if (action === "start") await api.startKindCluster(name);
            else await api.stopKindCluster(name);
          } catch (e) {
            failed++;
            setBulk((b) => (b ? { ...b, failed } : b));
            throw e;
          }
        },
        (done, total) => setBulk((b) => (b ? { ...b, done, total } : b))
      );
      const errors = results.flatMap((r) => (r.ok ? [] : [r]));
      const okCount = names.length - errors.length;
      if (errors.length === 0) {
        toast.success(
          action === "start"
            ? t("kubernetes.page.toast.bulkStartFinished")
            : t("kubernetes.page.toast.bulkStopFinished"),
          action === "start"
            ? okCount === 1
              ? t("kubernetes.page.toast.bulkStartedOne")
              : t("kubernetes.page.toast.bulkStartedMany", { count: okCount })
            : okCount === 1
              ? t("kubernetes.page.toast.bulkStoppedOne")
              : t("kubernetes.page.toast.bulkStoppedMany", { count: okCount })
        );
      } else {
        toast.error(
          action === "start"
            ? t("kubernetes.page.toast.bulkStartFailed", {
                failed: errors.length,
                total: names.length,
              })
            : t("kubernetes.page.toast.bulkStopFailed", {
                failed: errors.length,
                total: names.length,
              }),
          errors
            .slice(0, 3)
            .map((r) => `${r.item}: ${String(r.error)}`)
            .join("; ")
        );
      }
    } finally {
      setBulk(null);
      setBusyOp(null);
      await loadAll();
    }
  };

  /** Merge into / remove from the user's ~/.kube/config, after a confirm. */
  const hostKubeconfigAction = async (c: KindCluster, mode: "add" | "remove") => {
    if (busyOp) return;
    const path = access[c.name]?.data?.hostKubeconfig ?? "~/.kube/config";
    const backup = `${path}.hsx2dock.bak`;
    const confirmed = await modal.showConfirm(
      mode === "add"
        ? t("kubernetes.page.confirm.hostKubeconfigAdd", { path, name: c.name, backup })
        : t("kubernetes.page.confirm.hostKubeconfigRemove", { path, name: c.name, backup }),
      mode === "add"
        ? t("kubernetes.page.confirm.hostKubeconfigAddTitle")
        : t("kubernetes.page.confirm.hostKubeconfigRemoveTitle"),
      mode === "add" ? "warning" : "danger"
    );
    if (!confirmed) return;
    try {
      setBusyOp("host-kubeconfig");
      const msg =
        mode === "add"
          ? await api.exportKubeconfigToHost(c.name)
          : await api.removeKubeconfigFromHost(c.name);
      toast.success(
        mode === "add"
          ? t("kubernetes.page.toast.hostKubeconfigAdded")
          : t("kubernetes.page.toast.hostKubeconfigRemoved"),
        msg
      );
      refreshAccess(c.name);
    } catch (err) {
      toast.error(
        mode === "add"
          ? t("kubernetes.page.toast.hostKubeconfigAddFailed")
          : t("kubernetes.page.toast.hostKubeconfigRemoveFailed"),
        String(err)
      );
    } finally {
      setBusyOp(null);
    }
  };

  const openHostTerminal = async (name: string) => {
    try {
      const msg = await api.openClusterTerminal(name);
      toast.info(t("kubernetes.page.toast.terminalOpened"), msg);
    } catch (err) {
      toast.error(t("kubernetes.page.toast.terminalFailed"), String(err));
    }
  };

  const copyContext = async (name: string) => {
    const ctx = `kind-${name}`;
    try {
      await navigator.clipboard.writeText(ctx);
      toast.success(t("kubernetes.page.toast.contextCopied"), ctx);
    } catch (e) {
      toast.error(t("kubernetes.page.copyFailed"), String(e));
    }
  };

  const openPrefs = (name: string) => {
    const p = prefsFor(name);
    setPrefsEdit({
      name,
      autoStart: p.autoStart,
      nodeCpuM: p.nodeCpuM,
      nodeMemoryMb: p.nodeMemoryMb,
      color: p.color ?? "",
      tags: p.tags ?? [],
    });
  };

  // Group forwards and log lines by cluster so unaffected ClusterCards keep
  // identical array props and React.memo skips re-rendering them.
  const forwardsByCluster = useMemo(() => {
    const map = new Map<string, PortForwardInfo[]>();
    for (const f of forwards) {
      let list = map.get(f.cluster);
      if (!list) {
        list = [];
        map.set(f.cluster, list);
      }
      list.push(f);
    }
    return map;
  }, [forwards]);

  const { logLinesByCluster, orphanLogLines } = useMemo(() => {
    const names = new Set(clusters.map((c) => c.name));
    const byCluster = new Map<string, KindProgressPayload[]>();
    const orphans: KindProgressPayload[] = [];
    for (const l of logLines) {
      const name = l.name;
      if (!name || !names.has(name)) {
        orphans.push(l);
        continue;
      }
      let list = byCluster.get(name);
      if (!list) {
        list = [];
        byCluster.set(name, list);
      }
      list.push(l);
    }
    return { logLinesByCluster: byCluster, orphanLogLines: orphans };
  }, [logLines, clusters]);

  // Stable per-cluster handler objects so React.memo(ClusterCard) never sees
  // fresh closure identities on unrelated page updates.
  const latestActionsRef = useRef({
    toggleClusterAutoStart,
    handleTogglePower,
    openPrefs,
    handleKubeconfig,
    handleAddWorker,
    hostKubeconfigAction,
    openHostTerminal,
    copyContext,
    handleDelete,
  });
  latestActionsRef.current = {
    toggleClusterAutoStart,
    handleTogglePower,
    openPrefs,
    handleKubeconfig,
    handleAddWorker,
    hostKubeconfigAction,
    openHostTerminal,
    copyContext,
    handleDelete,
  };
  const cardHandlersRef = useRef(new Map<string, CardHandlers>());
  const handlersFor = (name: string): CardHandlers => {
    let cached = cardHandlersRef.current.get(name);
    if (!cached) {
      const findCluster = () => clustersRef.current.find((x) => x.name === name);
      cached = {
        onToggleAutoStart: () => {
          const c = findCluster();
          if (c) void latestActionsRef.current.toggleClusterAutoStart(c);
        },
        onOpenMonitor: () => {
          setDetailInitialTab(undefined);
          setDetailFor(name);
        },
        onTogglePower: () => {
          const c = findCluster();
          if (c) void latestActionsRef.current.handleTogglePower(c);
        },
        onOpenShell: () => setShellFor(name),
        onApply: (tab) => setApplyFor({ cluster: name, tab }),
        onPrefs: () => latestActionsRef.current.openPrefs(name),
        onCopyKubeconfig: () => void latestActionsRef.current.handleKubeconfig(name),
        onAddWorker: () => void latestActionsRef.current.handleAddWorker(name),
        onOpenSnapshots: () => setSnapshotsFor(name),
        onAddHostKubeconfig: () => {
          const c = findCluster();
          if (c) void latestActionsRef.current.hostKubeconfigAction(c, "add");
        },
        onRemoveHostKubeconfig: () => {
          const c = findCluster();
          if (c) void latestActionsRef.current.hostKubeconfigAction(c, "remove");
        },
        onOpenHostTerminal: () => void latestActionsRef.current.openHostTerminal(name),
        onCopyContext: () => void latestActionsRef.current.copyContext(name),
        onDelete: () => void latestActionsRef.current.handleDelete(name),
        onClearLog: () => setLogLines((prev) => prev.filter((l) => l.name !== name)),
        onMenuOpenChange: (open) => setMenuOpenFor(open ? name : null),
      };
      cardHandlersRef.current.set(name, cached);
    }
    return cached;
  };

  return (
    <div className="p-8 space-y-6 max-w-7xl mx-auto h-full flex flex-col overflow-y-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">
            {t("kubernetes.page.title")}
          </h2>
          <p className="text-sm text-zinc-400 mt-1">
            {t("kubernetes.page.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <Switch
            checked={engineAutoStart}
            onChange={toggleEngineAutoStart}
            disabled={autoStartBusy || !prefsLoaded}
            label={t("kubernetes.page.autoStart")}
            title={t("kubernetes.page.autoStartTitle")}
          />

          {status?.installed && (
            <span
              title={status.path ?? undefined}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-none bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs font-medium"
            >
              <Hexagon className="w-3.5 h-3.5" />
              {t("kubernetes.page.kindVersionBadge", {
                version: status.version ?? status.latest,
              })}
            </span>
          )}

          <Button
            variant="ghost"
            size="icon"
            onClick={loadAll}
            title={t("common.app.refresh")}
            className="rounded-none text-zinc-400 hover:text-white hover:bg-zinc-800"
          >
            <RefreshCw className={loading ? "w-4 h-4 animate-spin" : "w-4 h-4"} />
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setRegistryOpen(true)}
            title={t("kubernetes.page.registryTitle")}
            className="gap-2 rounded-none"
          >
            <Package className="w-4 h-4" />
            <span>{t("kubernetes.page.registryButton")}</span>
          </Button>

          {status?.installed && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => setCreateOpen(true)}
              disabled={!!busyOp}
              className="gap-2 rounded-none"
            >
              <Plus className="w-4 h-4" />
              <span>{t("kubernetes.page.createCluster")}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Engine / load problems */}
      {loadError && (
        <div className="flex items-center gap-2.5 px-4 py-3 rounded-none bg-amber-500/10 border border-amber-500/30 text-sm text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* kind binary not installed */}
      {status && !status.installed && (
        <Card className="p-6">
          <div className="flex flex-col sm:flex-row sm:items-center gap-4">
            <div className="flex-1">
              <h3 className="text-sm font-semibold text-white">
                {status.supported
                  ? t("kubernetes.page.kindNotInstalledTitle")
                  : t("kubernetes.page.kindUnsupportedTitle")}
              </h3>
              <p className="text-xs text-zinc-400 mt-1">
                {status.supported
                  ? t("kubernetes.page.kindNotInstalledDesc", { version: status.latest })
                  : t("kubernetes.page.kindUnsupportedDesc")}
              </p>
              {installing && (
                <div className="mt-3 max-w-md">
                  <div className="flex justify-between text-[11px] text-zinc-500 mb-1 font-mono">
                    <span>{installDetail ?? t("kubernetes.page.installStarting")}</span>
                    <span>{installPct !== null ? `${installPct}%` : "…"}</span>
                  </div>
                  <div className="h-1.5 rounded-none bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full bg-blue-500 transition-all duration-200"
                      style={{ width: `${installPct ?? 5}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
            {status.supported && (
              <Button
                variant="primary"
                size="sm"
                onClick={handleInstall}
                disabled={installing}
                className="gap-2 self-start sm:self-center"
              >
                {installing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                <span>
                  {installing
                    ? t("kubernetes.page.installing")
                    : t("kubernetes.page.installKindBtn", { version: status.latest })}
                </span>
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Live kind output for each cluster lives inside its card. */}

      {/* Cluster list — hidden while the full monitoring screen is open. */}
      {!detailFor && (
        <>
          {/* Kind output for clusters with no card yet (still being created). */}
          {orphanLogLines.length > 0 && (
            <div className="rounded-none border border-zinc-800 bg-zinc-950 overflow-hidden">
              <div className="flex items-center justify-between px-3.5 py-2 border-b border-zinc-800/80 bg-zinc-900/50">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  {t("kubernetes.page.kindOutputHeader", {
                    name: orphanLogLines[0]?.name ?? t("kubernetes.page.kindOutputDefaultCluster"),
                  })}
                </span>
                <div className="flex items-center gap-3">
                  <button
                    onClick={async () => {
                      const text = orphanLogLines.map((l) => l.line).join("\n");
                      if (!text) return;
                      try {
                        await navigator.clipboard.writeText(text);
                        toast.success(
                          t("kubernetes.page.kindOutputCopied"),
                          orphanLogLines.length === 1
                            ? t("kubernetes.page.kindOutputLinesOne")
                            : t("kubernetes.page.kindOutputLinesMany", {
                                count: orphanLogLines.length,
                              })
                        );
                      } catch (e) {
                        toast.error(t("kubernetes.page.copyFailed"), String(e));
                      }
                    }}
                    className="text-[11px] text-zinc-500 hover:text-zinc-300"
                  >
                    {t("common.app.copy")}
                  </button>
                  <button
                    onClick={() =>
                      setLogLines((prev) =>
                        prev.filter((l) => clusters.some((c) => c.name === l.name))
                      )
                    }
                    className="text-[11px] text-zinc-500 hover:text-zinc-300"
                  >
                    {t("common.app.clear")}
                  </button>
                </div>
              </div>
              <div
                ref={logRef}
                className="px-3.5 py-2.5 max-h-44 overflow-y-auto font-mono text-xs leading-relaxed space-y-0.5 select-text"
              >
                {orphanLogLines.map((l, i) => (
                  <div
                    key={i}
                    className={
                      /error|failed|exit status/i.test(l.line)
                        ? "text-rose-400"
                        : "text-zinc-400"
                    }
                  >
                    {l.line}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Toolbar: search, filters, sort, bulk actions */}
          {clusters.length > 0 && (
            <ClusterToolbar
              query={query}
              onQuery={setQuery}
              status={view.status}
              onStatus={(st: StatusFilter) => patchView({ status: st })}
              counts={counts}
              tag={view.tag}
              onTag={(t) => patchView({ tag: t })}
              tags={allTags}
              sort={view.sort}
              onSort={(k: SortKey) => patchView({ sort: k })}
              visibleCount={visible.length}
              totalCount={clusters.length}
              startableCount={startable.length}
              stoppableCount={stoppable.length}
              onBulkStart={() => bulkRun("start", startable)}
              onBulkStop={() => bulkRun("stop", stoppable)}
              bulkProgress={bulk}
              disabled={!!busyOp}
            />
          )}

          {/* Cluster grid */}
          {visible.length > 0 && (
            <div className="grid grid-cols-1 gap-4">
              <AnimatePresence mode="popLayout">
                {visible.map((c) => {
                  const handlers = handlersFor(c.name);
                  return (
                    <motion.div
                      key={c.name}
                      layout
                      initial={{ opacity: 0, scale: 0.97 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.95 }}
                      transition={{ duration: 0.16 }}
                      className="relative"
                      style={{ zIndex: menuOpenFor === c.name ? 30 : undefined }}
                    >
                      <ClusterCard
                        cluster={c}
                        prefs={prefsFor(c.name)}
                        access={access[c.name] ? access[c.name].data : undefined}
                        history={history[c.name]}
                        forwards={forwardsByCluster.get(c.name) ?? NO_FORWARDS}
                        alerts={alertsByCluster[c.name] ?? NO_ALERTS}
                        busy={!!busyOp}
                        powerBusy={powerFor === c.name}
                        kindInstalled={!!status?.installed}
                        prefsLoaded={prefsLoaded}
                        logLines={logLinesByCluster.get(c.name) ?? NO_LOG_LINES}
                        onToggleAutoStart={handlers.onToggleAutoStart}
                        onOpenMonitor={handlers.onOpenMonitor}
                        onTogglePower={handlers.onTogglePower}
                        onOpenShell={handlers.onOpenShell}
                        onApply={handlers.onApply}
                        onPrefs={handlers.onPrefs}
                        onCopyKubeconfig={handlers.onCopyKubeconfig}
                        onAddWorker={handlers.onAddWorker}
                        onOpenSnapshots={handlers.onOpenSnapshots}
                        onAddHostKubeconfig={handlers.onAddHostKubeconfig}
                        onRemoveHostKubeconfig={handlers.onRemoveHostKubeconfig}
                        onOpenHostTerminal={handlers.onOpenHostTerminal}
                        onCopyContext={handlers.onCopyContext}
                        onDelete={handlers.onDelete}
                        onClearLog={handlers.onClearLog}
                        onMenuOpenChange={handlers.onMenuOpenChange}
                      />
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          )}

          {/* Empty state: no clusters at all */}
          {!loading && clusters.length === 0 && (
            <div className="py-16 text-center text-zinc-400">
              <Hexagon className="w-10 h-10 mx-auto text-zinc-400 mb-3" />
              <p className="font-medium text-white">{t("kubernetes.page.emptyTitle")}</p>
              <p className="text-xs text-zinc-500 mt-1">
                {status?.installed
                  ? t("kubernetes.page.emptyDescInstalled")
                  : t("kubernetes.page.emptyDescNotInstalled")}
              </p>
              {status?.installed && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setCreateOpen(true)}
                  disabled={!!busyOp}
                  className="mt-4 gap-2"
                >
                  <Rocket className="w-4 h-4" />
                  <span>{t("kubernetes.page.createFirstCluster")}</span>
                </Button>
              )}
            </div>
          )}

          {/* Empty state: filters hide everything */}
          {clusters.length > 0 && visible.length === 0 && (
            <div className="py-12 text-center text-zinc-400">
              <p className="font-medium text-white">{t("kubernetes.page.noMatchTitle")}</p>
              <p className="text-xs text-zinc-500 mt-1">
                {filtersActive
                  ? t("kubernetes.page.noMatchFiltered")
                  : t("kubernetes.page.noMatchEmpty")}
              </p>
              {filtersActive && (
                <Button variant="outline" size="sm" onClick={clearFilters} className="mt-4">
                  {t("kubernetes.page.clearFilters")}
                </Button>
              )}
            </div>
          )}

        </>
      )}

      {/* Detail monitoring — explicit fallback when missing, stopped, or warming up */}
      {detailFor && !detailCluster && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDetailFor(null);
                setDetailInitialTab(undefined);
                onOpenClusterConsumed?.();
              }}
              className="gap-1.5 rounded-none"
              title={t("kubernetes.page.backToListTitle")}
            >
              <ArrowLeft className="w-4 h-4" />
              <span>{t("kubernetes.page.backToList")}</span>
            </Button>
            <span className="text-white font-medium">{detailFor}</span>
          </div>
          {loading && !listLoadedOnce ? (
            <div className="flex items-center gap-2 rounded-none border border-zinc-800 bg-zinc-900/50 px-4 py-6 text-sm text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{t("kubernetes.page.loadingDetails")}</span>
            </div>
          ) : (
            <div className="space-y-3 rounded-none border border-zinc-800 bg-zinc-900/50 px-5 py-6">
              <p className="text-sm font-medium text-white">{t("kubernetes.page.notFoundTitle")}</p>
              <p className="text-xs text-zinc-400">
                {t("kubernetes.page.notFoundDescPrefix")}{" "}
                <span className="font-mono text-zinc-200">{detailFor}</span>{" "}
                {t("kubernetes.page.notFoundDescSuffix")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-none gap-1.5"
                  onClick={() => {
                    setDetailFor(null);
                    setDetailInitialTab(undefined);
                    onOpenClusterConsumed?.();
                  }}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  {t("kubernetes.page.backToList")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-none gap-1.5"
                  onClick={() => void loadAll()}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t("common.app.refresh")}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {detailFor && detailCluster && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setDetailFor(null);
                setDetailInitialTab(undefined);
                onOpenClusterConsumed?.();
              }}
              className="gap-1.5 rounded-none"
              title={t("kubernetes.page.backToListTitle")}
            >
              <ArrowLeft className="w-4 h-4" />
              <span>{t("kubernetes.page.backToList")}</span>
            </Button>
            <StatusBadge
              status={detailCluster.running ? "Running" : "Stopped"}
              pulse={detailCluster.running}
              className="rounded-none"
            />
            <span className="text-white font-medium">{detailCluster.name}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="rounded-none"
                disabled={!!busyOp}
                onClick={() => setSnapshotsFor(detailCluster.name)}
              >
                {t("kubernetes.page.snapshotsBtn")}
              </Button>
              {!detailCluster.running && (
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-none"
                  disabled={!!busyOp || !status?.installed}
                  isLoading={powerFor === detailCluster.name}
                  onClick={() => void handleTogglePower(detailCluster)}
                >
                  {t("kubernetes.page.startCluster")}
                </Button>
              )}
            </div>
          </div>

          {!detailCluster.running ? (
            <div className="space-y-4">
              <div className="flex flex-col gap-3 rounded-none border border-zinc-800 bg-zinc-900/60 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm font-medium text-white">
                    {t("kubernetes.page.stoppedTitlePrefix")}{" "}
                    <span className="font-mono">{detailCluster.name}</span>{" "}
                    {t("kubernetes.page.stoppedTitleSuffix")}
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    {t("kubernetes.page.stoppedDesc")}
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  className="shrink-0 rounded-none"
                  disabled={!!busyOp || !status?.installed}
                  isLoading={powerFor === detailCluster.name}
                  onClick={() => void handleTogglePower(detailCluster)}
                >
                  {t("kubernetes.page.startCluster")}
                </Button>
              </div>

              <div className="flex items-center gap-1 border-b border-zinc-800">
                {(["history", "alerts"] as const).map((tabKey) => (
                  <button
                    key={tabKey}
                    type="button"
                    onClick={() => setOfflineTab(tabKey)}
                    className={`px-3 py-2 text-xs font-medium rounded-none transition-colors ${
                      offlineTab === tabKey
                        ? "border-b-2 border-indigo-400 bg-zinc-800/40 text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {tabKey === "history"
                      ? t("kubernetes.page.offlineTab.history")
                      : t("kubernetes.page.offlineTab.alerts")}
                  </button>
                ))}
              </div>
              {offlineTab === "history" ? (
                <HistoryPanel cluster={detailCluster.name} />
              ) : (
                <AlertsPanel cluster={detailCluster.name} />
              )}
            </div>
          ) : detailCluster.api_ready === false && !apiReadyOverride[detailCluster.name] ? (
            <div className="space-y-4">
              <div className="flex flex-col gap-3 rounded-none border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-sm text-amber-300 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  {t("kubernetes.page.apiNotReadyBefore")}{" "}
                  <span className="font-mono">{detailCluster.name}</span>{" "}
                  {t("kubernetes.page.apiNotReadyMiddle")} <code>/readyz</code>{" "}
                  {t("kubernetes.page.apiNotReadyAfter")}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 rounded-none gap-1.5"
                  onClick={async () => {
                    await refreshClusters();
                    try {
                      const s = await api.getClusterSummary(detailCluster.name);
                      if (s.ready) {
                        setApiReadyOverride((prev) => ({ ...prev, [detailCluster.name]: true }));
                      }
                    } catch {
                      /* still booting */
                    }
                  }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t("kubernetes.page.checkNow")}
                </Button>
              </div>

              <div className="flex items-center gap-1 border-b border-zinc-800">
                {(["history", "alerts"] as const).map((tabKey) => (
                  <button
                    key={tabKey}
                    type="button"
                    onClick={() => setOfflineTab(tabKey)}
                    className={`px-3 py-2 text-xs font-medium rounded-none transition-colors ${
                      offlineTab === tabKey
                        ? "border-b-2 border-indigo-400 bg-zinc-800/40 text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {tabKey === "history"
                      ? t("kubernetes.page.offlineTab.history")
                      : t("kubernetes.page.offlineTab.alerts")}
                  </button>
                ))}
              </div>
              {offlineTab === "history" ? (
                <HistoryPanel cluster={detailCluster.name} />
              ) : (
                <AlertsPanel cluster={detailCluster.name} />
              )}
            </div>
          ) : (
            <ClusterMonitor
              key={detailFor}
              cluster={detailFor}
              clusterStats={detailCluster}
              initialTab={detailInitialTab}
              onClusterChanged={() => {
                void refreshClusters();
              }}
            />
          )}
        </div>
      )}

      {/* Cluster settings: colour, tags, auto-start, per-node caps */}
      <AnimatePresence>
        {prefsEdit && (
          <ClusterPrefsDialog
            draft={{
              ...prefsEdit,
              color: prefsEdit.color ?? "",
              tags: prefsEdit.tags ?? [],
            }}
            knownTags={allTags}
            saving={prefsSaving}
            onChange={(next) => setPrefsEdit(next)}
            onSave={savePrefs}
            onClose={() => setPrefsEdit(null)}
          />
        )}
      </AnimatePresence>

      {/* kubectl shell and YAML / quick deploy, scoped to the cluster they were opened for */}
      {snapshotsFor && (
        <SnapshotsModal
          cluster={snapshotsFor}
          running={!!clusters.find((x) => x.name === snapshotsFor)?.running}
          onClose={() => setSnapshotsFor(null)}
          onChanged={() => {
            void loadAll();
          }}
        />
      )}
      {shellFor && <KubeShellModal cluster={shellFor} onClose={() => setShellFor(null)} />}
      {applyFor && (
        <YamlApplyModal
          cluster={applyFor.cluster}
          initialTab={applyFor.tab}
          onClose={() => setApplyFor(null)}
          onApplied={() => refreshClusters()}
        />
      )}

      {createOpen && (
        <CreateClusterWizard
          defaults={createDefaults}
          busy={creating}
          logLines={logLines}
          existingNames={clusters.map((c) => c.name)}
          onCreate={handleCreate}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {registryOpen && (
        <LocalRegistryModal clusters={clusters} onClose={() => setRegistryOpen(false)} />
      )}
    </div>
  );
};
