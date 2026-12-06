import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  Ban,
  Bell,
  Boxes,
  Cable,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  FileText,
  Folder,
  Globe,
  Hexagon,
  History,
  Layers,
  Loader2,
  Package,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Ship,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useModal } from "../ui/ModalContext";
import { useToast } from "../ui/Toast";
import { InteractiveTerminal } from "../terminal/InteractiveTerminal";
import { YamlApplyModal } from "./YamlApplyModal";
import { SelectorLogsModal } from "./SelectorLogsModal";
import { KubeShellModal } from "./KubeShellModal";
import { AddonsPanel } from "./AddonsPanel";
import { IngressPanel } from "./IngressPanel";
import { HelmPanel } from "./HelmPanel";
import { PortForwardPanel } from "./PortForwardPanel";
import { PortForwardDialog } from "./PortForwardDialog";
import { ServiceLinksPanel } from "./ServiceLinksPanel";
import { HistoryPanel } from "./HistoryPanel";
import { AlertsPanel } from "./AlertsPanel";
import { parsePodContainerPorts, type ContainerPort } from "../../lib/portForward";
import { api, disposeListener, events as apiEvents } from "../../lib/api";
import { useProgressiveList } from "../../hooks/useProgressiveList";
import { formatBytes, formatRelativeTime } from "../../lib/utils";
import { stripServerFields } from "../../lib/k8sYaml";
import { useTranslation, type TranslationKey } from "../../i18n";
import type {
  K8sClusterSummary,
  K8sConfigInfo,
  K8sEventInfo,
  K8sMetrics,
  K8sNodeInfo,
  K8sPodInfo,
  K8sPvcInfo,
  K8sNamespaceInfo,
  K8sIngressInfo,
  K8sPvInfo,
  K8sServiceInfo,
  K8sWorkloadInfo,
  KindCluster,
  MetricsServerStatus,
} from "../../types";

export type MonitorTab =
  | "overview"
  | "nodes"
  | "podlist"
  | "workloads"
  | "services"
  | "config"
  | "pvcs"
  | "namespaces"
  | "events"
  | "addons"
  | "ingress"
  | "helm"
  | "forwards"
  | "history"
  | "alerts";

const TABS: { id: MonitorTab; labelKey: TranslationKey; icon: React.ElementType }[] = [
  { id: "overview", labelKey: "kubernetes.monitor.tab.overview", icon: Activity },
  { id: "nodes", labelKey: "kubernetes.monitor.tab.nodes", icon: Server },
  { id: "podlist", labelKey: "kubernetes.monitor.tab.podlist", icon: Package },
  { id: "workloads", labelKey: "kubernetes.monitor.tab.workloads", icon: Boxes },
  { id: "services", labelKey: "kubernetes.monitor.tab.services", icon: Folder },
  { id: "config", labelKey: "kubernetes.monitor.tab.config", icon: FileText },
  { id: "pvcs", labelKey: "kubernetes.monitor.tab.pvcs", icon: Package },
  { id: "namespaces", labelKey: "kubernetes.monitor.tab.namespaces", icon: Hexagon },
  { id: "events", labelKey: "kubernetes.monitor.tab.events", icon: ScrollText },
  { id: "addons", labelKey: "kubernetes.monitor.tab.addons", icon: Puzzle },
  { id: "ingress", labelKey: "kubernetes.monitor.tab.ingress", icon: Globe },
  { id: "helm", labelKey: "kubernetes.monitor.tab.helm", icon: Ship },
  { id: "forwards", labelKey: "kubernetes.monitor.tab.forwards", icon: Cable },
  { id: "history", labelKey: "kubernetes.monitor.tab.history", icon: History },
  { id: "alerts", labelKey: "kubernetes.monitor.tab.alerts", icon: Bell },
];

/**
 * Remote ports of a service, parsed from the `port[:nodePort]/PROTO, ...`
 * string kind.rs builds in parse_services. Returns distinct port numbers.
 */
function servicePorts(ports: string): number[] {
  const out: number[] = [];
  for (const part of ports.split(",")) {
    const m = /^\s*(\d+)(?::\d+)?\/[A-Za-z]+\s*$/.exec(part);
    if (!m) continue;
    const n = Number(m[1]);
    if (n >= 1 && n <= 65535 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** "1250m" → "1.25 cores"; "90m" → "90m". */

const phaseBadge: Record<string, string> = {
  Running: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",
  Pending: "bg-amber-500/10 text-amber-300 border-amber-500/30",
  Failed: "bg-rose-500/10 text-rose-300 border-rose-500/30",
  Succeeded: "bg-sky-500/10 text-sky-300 border-sky-500/30",
};

function UsageBar({ pct, danger }: { pct: number; danger?: boolean }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const color =
    danger || clamped > 85 ? "bg-rose-500" : clamped > 65 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <div className="h-1.5 w-full min-w-16 rounded-none bg-zinc-800">
      <div
        className={`h-full rounded-none ${color} transition-all duration-500`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

function StatTile({
  label,
  value,
  sub,
  icon: Icon,
  tone = "zinc",
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
  icon: React.ElementType;
  tone?: "zinc" | "emerald" | "amber" | "rose" | "sky" | "indigo";
}) {
  const tones = {
    zinc: "text-zinc-300",
    emerald: "text-emerald-300",
    amber: "text-amber-300",
    rose: "text-rose-300",
    sky: "text-sky-300",
    indigo: "text-indigo-300",
  } as const;
  return (
    <div className="rounded-none border border-zinc-800/80 bg-zinc-900/60 px-4 py-3">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-zinc-500">
        <Icon className="h-3 w-3" />
        {label}
      </div>
      <div className={`mt-1 text-xl font-semibold tabular-nums ${tones[tone]}`}>{value}</div>
      {sub && <div className="mt-0.5 text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

/**
 * Live monitoring for one running kind cluster: summary, node & pod resource
 * usage (via metrics-server when present), workloads, and events. Data is
 * polled from kubectl inside the control-plane node — no host kubectl needed.
 */
export const ClusterMonitor: React.FC<{
  cluster: string;
  /**
   * Per-cluster numbers already shown on the cluster card (docker stats of the
   * node containers). Used as the usage fallback so Detail never goes blank
   * just because metrics-server has not answered yet.
   */
  clusterStats?: KindCluster | null;
  initialTab?: MonitorTab;
  onClusterChanged?: () => void;
}> = ({ cluster, clusterStats, initialTab, onClusterChanged }) => {
  const { t, translateStatus } = useTranslation();
  const toast = useToast();
  const fmtCpu = (m: number): string =>
    m >= 1000 ? t("kubernetes.monitor.cpuCores", { cores: (m / 1000).toFixed(2) }) : `${Math.round(m)}m`;
  // Ad-hoc refreshes (after an action, "Refresh now") resolve whenever kubectl
  // answers; by then the user may have switched clusters. `forCluster` drops a
  // result that belongs to a cluster no longer on screen.
  const clusterRef = useRef(cluster);
  clusterRef.current = cluster;
  const forCluster =
    <T,>(apply: (v: T) => void) => {
      const owner = cluster;
      return (v: T) => {
        if (clusterRef.current === owner) apply(v);
      };
    };
  const logsSeq = useRef(0);
  const summaryLoadedRef = useRef(false);
  const [tab, setTab] = useState<MonitorTab>(initialTab ?? "overview");
  const [childRefreshKey, setChildRefreshKey] = useState(0);
  const [summary, setSummary] = useState<K8sClusterSummary | null>(null);
  const [nodes, setNodes] = useState<K8sNodeInfo[]>([]);
  const [pods, setPods] = useState<K8sPodInfo[]>([]);
  const [events, setEvents] = useState<K8sEventInfo[]>([]);
  const [workloads, setWorkloads] = useState<K8sWorkloadInfo[]>([]);
  const [metrics, setMetrics] = useState<K8sMetrics | null>(null);
  const [monitorError, setMonitorError] = useState<string | null>(null);
  // One namespace filter for every tab (Lens-style); pods keeps its own
  // search box on top of it.
  const [nsFilter, setNsFilter] = useState("all");
  const [podSearch, setPodSearch] = useState("");
  const [installingMs, setInstallingMs] = useState(false);
  // Real metrics-server state (deployment/pods/`kubectl top`), polled with the
  // slow tick — keeps "installed but warming up" distinct from "not installed".
  const [msStatus, setMsStatus] = useState<MetricsServerStatus | null>(null);
  const modal = useModal();

  // Extra resource listings (tab-scoped, polled with the slow tick).
  const [services, setServices] = useState<K8sServiceInfo[]>([]);
  const [configs, setConfigs] = useState<K8sConfigInfo[]>([]);
  const [pvcs, setPvcs] = useState<K8sPvcInfo[]>([]);
  const [ingresses, setIngresses] = useState<K8sIngressInfo[]>([]);
  const [pvs, setPvs] = useState<K8sPvInfo[]>([]);
  const [namespaceList, setNamespaceList] = useState<K8sNamespaceInfo[]>([]);
  // Node name while a cordon/uncordon/drain/remove request is in flight.
  const [nodeBusy, setNodeBusy] = useState<string | null>(null);
  // Adding a worker takes about a minute; its kind output streams into the toolbar.
  const [addingWorker, setAddingWorker] = useState(false);
  const [workerLine, setWorkerLine] = useState<string | null>(null);
  // Workloads with a scale or rolling restart in flight. The ref is the guard
  // (a double click lands before React re-renders); the state disables buttons.
  const workloadOpsRef = useRef<Set<string>>(new Set());
  const [workloadOps, setWorkloadOps] = useState<Set<string>>(() => new Set());
  const workloadKey = (kind: string, ns: string, name: string) =>
    `${kind.toLowerCase()}/${ns}/${name}`;
  const claimWorkload = (key: string) => {
    if (workloadOpsRef.current.has(key)) return false;
    workloadOpsRef.current.add(key);
    setWorkloadOps(new Set(workloadOpsRef.current));
    return true;
  };
  const releaseWorkload = (key: string) => {
    workloadOpsRef.current.delete(key);
    setWorkloadOps(new Set(workloadOpsRef.current));
  };

  // Pod / workload logs viewer (workloadKind set → aggregated workload logs).
  const [logsFor, setLogsFor] = useState<
    { ns: string; name: string; workloadKind?: string } | null
  >(null);
  const [logsText, setLogsText] = useState<string>("");
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);

  // Workload scale prompt.
  const [scaleFor, setScaleFor] = useState<
    { kind: string; ns: string; name: string; current: number } | null
  >(null);
  const [scaleValue, setScaleValue] = useState("1");

  // Resource YAML / events viewers + pod terminal.
  const [yamlFor, setYamlFor] = useState<
    { kind: string; ns: string | null; name: string } | null
  >(null);
  const [yamlText, setYamlText] = useState("");
  const [yamlLoading, setYamlLoading] = useState(false);
  const [yamlError, setYamlError] = useState<string | null>(null);
  const [eventsFor, setEventsFor] = useState<
    { kind: string; ns: string | null; name: string } | null
  >(null);
  const [eventsList, setEventsList] = useState<K8sEventInfo[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [terminalFor, setTerminalFor] = useState<
    { ns: string; name: string; shell: string; mode: "shell" | "debug" } | null
  >(null);
  // "ns/name" while a shell probe is in flight (prevents double-clicks).
  const [terminalBusy, setTerminalBusy] = useState<string | null>(null);
  // Apply YAML / quick deploy, selector logs, and the kubectl shell.
  /** Bumped after an apply so an open YAML viewer shows the new state. */
  const [yamlReload, setYamlReload] = useState(0);
  const [applyFor, setApplyFor] = useState<
    { tab: "yaml" | "quick"; yaml?: string; title?: string } | null
  >(null);
  const [selectorLogsFor, setSelectorLogsFor] = useState<
    {
      ns: string;
      title: string;
      selector?: string;
      workloadKind?: string;
      workloadName?: string;
    } | null
  >(null);
  const [kubeShellOpen, setKubeShellOpen] = useState(false);
  // Port-forward dialog for one service or pod port; pod YAML fetch in flight.
  const [forwardFor, setForwardFor] = useState<
    { kind: "svc" | "pod"; ns: string; name: string; port: number } | null
  >(null);
  const [podForwardBusy, setPodForwardBusy] = useState<string | null>(null);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    logsSeq.current += 1;
    summaryLoadedRef.current = false;
    workloadOpsRef.current.clear();
    setWorkloadOps(new Set());
    setTab(initialTab ?? "overview");
    setChildRefreshKey(0);
    setSummary(null);
    setNodes([]);
    setPods([]);
    setEvents([]);
    setWorkloads([]);
    setServices([]);
    setConfigs([]);
    setPvcs([]);
    setIngresses([]);
    setPvs([]);
    setNamespaceList([]);
    setLogsFor(null);
    setLogsText("");
    setLogsLoading(false);
    setLogsError(null);
    setScaleFor(null);
    setScaleValue("1");
    setMetrics(null);
    setMonitorError(null);
    setNsFilter("all");
    setPodSearch("");
    setInstallingMs(false);
    setYamlFor(null);
    setYamlText("");
    setYamlLoading(false);
    setYamlError(null);
    setYamlReload(0);
    setEventsFor(null);
    setEventsList([]);
    setEventsLoading(false);
    setEventsError(null);
    setTerminalFor(null);
    setTerminalBusy(null);
    setMsStatus(null);
    setNodeBusy(null);
    setAddingWorker(false);
    setWorkerLine(null);
    setApplyFor(null);
    setSelectorLogsFor(null);
    setKubeShellOpen(false);
    setForwardFor(null);
    setPodForwardBusy(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster]);

  // A stopped cluster has nothing to query: every tick would spend three
  // `docker exec kubectl` calls just to fail. `null` stats = not known yet, so
  // poll as before; the effects re-arm the moment the cluster comes back.
  const live = clusterStats ? clusterStats.running : true;

  useEffect(() => {
    if (!live) return;
    const needPods = tab === "overview" || tab === "podlist";
    const needMetrics = tab === "overview" || tab === "nodes" || tab === "podlist";
    const needSummaryInitial = !summaryLoadedRef.current;
    if (tab !== "overview" && !needPods && !needMetrics && !needSummaryInitial) {
      return;
    }
    let alive = true;
    // A slow API server must not let ticks pile up behind it.
    let inflight = false;

    const fast = async () => {
      if (inflight || document.hidden) return;
      const fetchSummary = tab === "overview" || !summaryLoadedRef.current;
      if (!fetchSummary && !needPods && !needMetrics) return;
      inflight = true;
      try {
        const tasks: Promise<void>[] = [];
        let firstErr: unknown = null;
        const recordErr = (e: unknown) => {
          if (firstErr === null) firstErr = e;
        };
        if (fetchSummary) {
          tasks.push(
            api
              .getClusterSummary(cluster)
              .then((v) => {
                summaryLoadedRef.current = true;
                if (alive) setSummary(v);
              })
              .catch(recordErr)
          );
        }
        if (needPods) {
          tasks.push(
            api
              .getClusterPods(cluster)
              .then((v) => {
                if (alive) setPods(v);
              })
              .catch(recordErr)
          );
        }
        if (needMetrics) {
          tasks.push(
            api
              .getClusterMetrics(cluster)
              .then((v) => {
                if (alive) setMetrics(v);
              })
              .catch(recordErr)
          );
        }
        await Promise.all(tasks);
        if (alive) {
          setMonitorError(firstErr !== null ? String(firstErr) : null);
        }
      } finally {
        inflight = false;
      }
    };
    void fast();
    // A window hidden to the tray polls nothing; the next visible tick catches up.
    // 12s: scoped to only the kubectl calls needed by the active tab.
    const shouldPoll = tab === "overview" || needPods || needMetrics;
    const t1 = shouldPoll
      ? window.setInterval(() => {
          if (!document.hidden) void fast();
        }, 12000)
      : undefined;
    return () => {
      alive = false;
      if (t1 !== undefined) window.clearInterval(t1);
    };
  }, [cluster, tab, live]);

  // Tab-scoped slow poll (15s): only query the kubectl resources needed by the
  // active tab instead of spawning 9 concurrent `docker exec kubectl` calls.
  useEffect(() => {
    if (!live) return;
    let alive = true;

    // A slow API server (or a cluster still booting) made 15s ticks stack up
    // behind each other, each spawning more `docker exec kubectl` processes.
    let inflight = false;
    const settle = <T,>(p: Promise<T>, apply: (v: T) => void) =>
      p.then((v) => {
        if (alive) apply(v);
      }).catch(() => {});

    const fetchTab = async () => {
      if (inflight || document.hidden) return;
      inflight = true;
      try {
        if (tab === "overview") {
          await Promise.all([
            settle(api.getClusterNodes(cluster), setNodes),
            settle(api.getClusterEvents(cluster), setEvents),
          ]);
        } else if (tab === "nodes") {
          await settle(api.getClusterNodes(cluster), setNodes);
        } else if (tab === "workloads") {
          await settle(api.getClusterWorkloads(cluster), setWorkloads);
        } else if (tab === "services") {
          await Promise.all([
            settle(api.getClusterServices(cluster), setServices),
            settle(api.getClusterIngresses(cluster), setIngresses),
          ]);
        } else if (tab === "config") {
          await settle(api.getClusterConfigResources(cluster), setConfigs);
        } else if (tab === "pvcs") {
          await Promise.all([
            settle(api.getClusterPvcs(cluster), setPvcs),
            settle(api.getClusterPvs(cluster), setPvs),
          ]);
        } else if (tab === "namespaces") {
          await settle(api.getClusterNamespaces(cluster), setNamespaceList);
        } else if (tab === "events") {
          await settle(api.getClusterEvents(cluster), setEvents);
        }
      } finally {
        inflight = false;
      }
    };

    fetchTab();
    const t2 = window.setInterval(() => {
      if (!document.hidden) fetchTab();
    }, 15000);
    return () => {
      alive = false;
      window.clearInterval(t2);
    };
  }, [cluster, tab, live]);

  // Metrics-server is a *post-start* check. A freshly started cluster needs
  // roughly a minute before the addon has had a chance to become ready; probing
  // sooner turns a warming component into a "install metrics-server" prompt.
  // Once the cluster is up we wait out that first minute, then re-check every
  // 60s so a genuine failure still gets surfaced.
  useEffect(() => {
    let alive = true;
    let timeout: number | undefined;
    let interval: number | undefined;

    if (clusterStats?.api_ready !== true) {
      // Stopped (or still booting): nothing to probe and no stale prompt.
      setMsStatus(null);
      return;
    }

    const startedAtMs = clusterStats?.last_started_at
      ? clusterStats.last_started_at * 1000
      : null;
    const waitMs = startedAtMs ? Math.max(0, 60_000 - (Date.now() - startedAtMs)) : 0;

    const probe = () => {
      if (document.hidden) return;
      api
        .metricsServerStatus(cluster)
        .then((s) => {
          if (alive) setMsStatus(s);
        })
        .catch(() => {
          /* an unreachable cluster is already reported by the fast poll */
        });
    };

    timeout = window.setTimeout(() => {
      if (!alive) return;
      probe();
      interval = window.setInterval(probe, 60_000);
    }, waitMs);

    return () => {
      alive = false;
      if (timeout) window.clearTimeout(timeout);
      if (interval) window.clearInterval(interval);
    };
  }, [cluster, clusterStats?.api_ready, clusterStats?.last_started_at]);

  const { namespaces, podCountByNs } = useMemo(() => {
    // Pod namespaces alone would hide kube-system from the filter until a pod
    // exists there; the namespace list keeps the picker complete.
    const set = new Set<string>(namespaceList.map((n) => n.name));
    const counts = new Map<string, number>();
    for (const p of pods) {
      set.add(p.namespace);
      counts.set(p.namespace, (counts.get(p.namespace) ?? 0) + 1);
    }
    return { namespaces: Array.from(set).sort(), podCountByNs: counts };
  }, [pods, namespaceList]);

  const nodeMetricsByName = useMemo(() => {
    const m = new Map(metrics?.nodes.map((n) => [n.name, n]) ?? []);
    return m;
  }, [metrics]);

  const podMetricsByKey = useMemo(() => {
    const m = new Map(metrics?.pods.map((p) => [`${p.namespace}/${p.name}`, p]) ?? []);
    return m;
  }, [metrics]);

  const filteredPods = useMemo(() => {
    const q = podSearch.trim().toLowerCase();
    return pods.filter((p) => {
      if (nsFilter !== "all" && p.namespace !== nsFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.namespace.toLowerCase().includes(q) ||
        p.node.toLowerCase().includes(q) ||
        p.images.some((i) => i.toLowerCase().includes(q))
      );
    });
  }, [pods, nsFilter, podSearch]);

  // Lens-style namespace scope shared by every namespaced tab. Lists stay raw
  // in state and are filtered at render time, so switching the selector never
  // costs a round trip.
  const inScope = (ns: string) => nsFilter === "all" || ns === nsFilter;
  const filteredWorkloads = useMemo(
    () => workloads.filter((w) => inScope(w.namespace)),
    [workloads, nsFilter]
  );
  const filteredEvents = useMemo(
    () => events.filter((e) => inScope(e.namespace)),
    [events, nsFilter]
  );
  const filteredServices = useMemo(
    () => services.filter((s) => inScope(s.namespace)),
    [services, nsFilter]
  );
  const filteredConfigs = useMemo(
    () => configs.filter((c) => inScope(c.namespace)),
    [configs, nsFilter]
  );
  const filteredPvcs = useMemo(
    () => pvcs.filter((p) => inScope(p.namespace)),
    [pvcs, nsFilter]
  );
  const filteredIngresses = useMemo(
    () => ingresses.filter((i) => inScope(i.namespace)),
    [ingresses, nsFilter]
  );

  const totalCpuCap = useMemo(() => nodes.reduce((a, n) => a + n.cpuCapacityM, 0), [nodes]);
  const totalMemCap = useMemo(
    () => nodes.reduce((a, n) => a + n.memCapacityBytes, 0),
    [nodes]
  );
  const totalCpuUsed = useMemo(
    () => (metrics?.nodes ?? []).reduce((a, n) => a + n.cpuM, 0),
    [metrics]
  );
  const totalMemUsed = useMemo(
    () => (metrics?.nodes ?? []).reduce((a, n) => a + n.memBytes, 0),
    [metrics]
  );

  const { warnings, warningCount } = useMemo(() => {
    const top: K8sEventInfo[] = [];
    let count = 0;
    for (const e of events) {
      if (e.type === "Warning") {
        count += 1;
        if (top.length < 6) top.push(e);
      }
    }
    return { warnings: top, warningCount: count };
  }, [events]);

  const podsProg = useProgressiveList(filteredPods, `${cluster}|${nsFilter}|${podSearch}`, 100);
  const workloadsProg = useProgressiveList(filteredWorkloads, `${cluster}|${nsFilter}`, 100);
  const eventsProg = useProgressiveList(filteredEvents, `${cluster}|${nsFilter}`, 100);
  const servicesProg = useProgressiveList(filteredServices, `${cluster}|${nsFilter}`, 100);
  const ingressesProg = useProgressiveList(filteredIngresses, `${cluster}|${nsFilter}`, 100);
  const configsProg = useProgressiveList(filteredConfigs, `${cluster}|${nsFilter}`, 100);
  const pvcsProg = useProgressiveList(filteredPvcs, `${cluster}|${nsFilter}`, 100);
  const pvsProg = useProgressiveList(pvs, cluster, 100);
  const namespacesProg = useProgressiveList(namespaceList, cluster, 100);
  const modalEventsProg = useProgressiveList(
    eventsList,
    `${cluster}|${eventsFor?.ns ?? ""}|${eventsFor?.name ?? ""}`,
    100
  );

  // Live counts from the polled lists — used instead of the summary's numbers
  // whenever the lists loaded, so one flaky sub-query can't zero out the tiles.
  const phaseCounts = useMemo(() => {
    if (pods.length === 0) return null;
    const c = { Running: 0, Pending: 0, Failed: 0, Succeeded: 0 };
    for (const p of pods) {
      if (p.phase in c) c[p.phase as keyof typeof c] += 1;
    }
    return c;
  }, [pods]);
  const liveReadyNodes = useMemo(() => {
    if (nodes.length === 0) return null;
    return `${nodes.filter((n) => n.ready).length}/${nodes.length}`;
  }, [nodes]);

  const installMetricsServer = async () => {
    const owner = cluster;
    try {
      setInstallingMs(true);
      // The command applies the manifest, patches --kubelet-insecure-tls,
      // waits for the rollout and for `kubectl top` — up to ~4 minutes.
      const status = await api.installMetricsServer(owner);
      if (clusterRef.current !== owner) return;
      setMsStatus(status);
      // Fresh usage numbers as soon as the API answers.
      api.getClusterMetrics(owner).then(forCluster(setMetrics)).catch(() => {});
      if (status.top_works) {
        toast.success(
          t("kubernetes.monitor.overview.msReadyToast"),
          t("kubernetes.monitor.overview.msReadyDesc")
        );
      } else if (status.installed) {
        toast.info(
          t("kubernetes.monitor.overview.msInstalledToast"),
          status.message ?? t("kubernetes.monitor.overview.msInstalledDesc")
        );
      } else {
        toast.error(
          t("kubernetes.monitor.overview.msIncompleteToast"),
          status.message ?? t("kubernetes.monitor.overview.msIncompleteDesc")
        );
      }
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.overview.msInstallFailedToast"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        setInstallingMs(false);
      }
    }
  };

  // ---- Pod / workload / resource actions ----

  const loadLogs = async (
    ns: string,
    name: string,
    tail = 300,
    workloadKind?: string
  ) => {
    // Only the newest request may write: switching pods (or clusters) while
    // an older, slower fetch is in flight used to show the wrong pod's logs.
    const seq = ++logsSeq.current;
    setLogsLoading(true);
    setLogsError(null);
    try {
      const text = workloadKind
        ? await api.getWorkloadLogs(cluster, workloadKind, ns, name, tail)
        : await api.getPodLogs(cluster, ns, name, tail);
      if (seq === logsSeq.current) setLogsText(text);
    } catch (e) {
      if (seq === logsSeq.current) {
        setLogsText("");
        setLogsError(String(e));
      }
    } finally {
      if (seq === logsSeq.current) setLogsLoading(false);
    }
  };

  useEffect(() => {
    if (logsFor) loadLogs(logsFor.ns, logsFor.name, 300, logsFor.workloadKind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logsFor?.ns, logsFor?.name, logsFor?.workloadKind, cluster]);

  /** Opens the YAML or events viewer for a resource. */
  const openResourceView = (
    kind: string,
    ns: string | null,
    name: string,
    mode: "yaml" | "events" = "yaml"
  ) => {
    if (mode === "events") setEventsFor({ kind, ns, name });
    else setYamlFor({ kind, ns, name });
  };

  /** Streams aggregated workload logs through the shared logs modal. */
  const openWorkloadLogs = (kind: string, ns: string, name: string) => {
    setLogsFor({ ns, name, workloadKind: kind });
  };

  /**
   * Opens a terminal in a pod. The image may have no shell at all (distroless
   * — `exec: "sh": executable file not found in $PATH`), so the shell is probed
   * first and, when none exists, the user can inject a busybox debug container.
   */
  const openPodTerminal = async (ns: string, name: string) => {
    if (terminalBusy) return;
    const owner = cluster;
    try {
      setTerminalBusy(`${ns}/${name}`);
      const shell = await api.detectPodShell(owner, ns, name);
      if (clusterRef.current !== owner) return;
      if (shell) {
        setTerminalFor({ ns, name, shell, mode: "shell" });
        return;
      }
      const useDebug = await modal.showConfirm(
        t("kubernetes.monitor.pods.noShellMsg", { name }),
        t("kubernetes.monitor.pods.noShellTitle"),
        "info"
      );
      if (clusterRef.current !== owner) return;
      if (useDebug) setTerminalFor({ ns, name, shell: "/bin/sh", mode: "debug" });
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.pods.terminalUnavailable"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        setTerminalBusy(null);
      }
    }
  };

  useEffect(() => {
    if (!yamlFor) return;
    let alive = true;
    setYamlLoading(true);
    setYamlError(null);
    setYamlText("");
    api
      .getResourceYaml(cluster, yamlFor.kind, yamlFor.ns, yamlFor.name)
      .then((y) => {
        if (alive) setYamlText(y);
      })
      .catch((e) => {
        if (alive) setYamlError(String(e));
      })
      .finally(() => {
        if (alive) setYamlLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yamlFor?.kind, yamlFor?.ns, yamlFor?.name, cluster, yamlReload]);

  useEffect(() => {
    if (!eventsFor) return;
    let alive = true;
    setEventsLoading(true);
    setEventsError(null);
    setEventsList([]);
    api
      .getResourceEvents(cluster, eventsFor.ns ?? "", eventsFor.name)
      .then((ev) => {
        if (alive) setEventsList(ev);
      })
      .catch((e) => {
        if (alive) setEventsError(String(e));
      })
      .finally(() => {
        if (alive) setEventsLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventsFor?.ns, eventsFor?.name, cluster]);

  /** Opens a port-forward on one service port; asks first when there are several. */
  const forwardService = async (s: K8sServiceInfo) => {
    const owner = cluster;
    const ports = servicePorts(s.ports);
    if (ports.length === 0) {
      toast.info(
        t("kubernetes.monitor.services.noPorts"),
        t("kubernetes.monitor.services.noPortsDesc", { ns: s.namespace, name: s.name })
      );
      return;
    }
    let port = ports[0];
    if (ports.length > 1) {
      const pick = await modal.showChoice(
        t("kubernetes.monitor.services.forwardChoiceMsg", { name: s.name }),
        ports.map((p) => ({
          value: String(p),
          label: t("kubernetes.monitor.services.portOption", { port: p }),
        })),
        t("kubernetes.monitor.services.forwardChoiceTitle"),
        "info"
      );
      if (clusterRef.current !== owner || pick === null) return;
      port = Number(pick);
    }
    if (clusterRef.current === owner) {
      setForwardFor({ kind: "svc", ns: s.namespace, name: s.name, port });
    }
  };

  /** Reads the pod's container ports from its YAML, then opens a port-forward. */
  const forwardPod = async (p: K8sPodInfo) => {
    if (podForwardBusy) return;
    const owner = cluster;
    setPodForwardBusy(`${p.namespace}/${p.name}`);
    let ports: ContainerPort[] = [];
    try {
      const yaml = await api.getResourceYaml(owner, "pod", p.namespace, p.name);
      if (clusterRef.current !== owner) return;
      ports = parsePodContainerPorts(yaml);
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.pods.forwardFailed"), String(e));
      }
      return;
    } finally {
      if (clusterRef.current === owner) {
        setPodForwardBusy(null);
      }
    }
    if (clusterRef.current !== owner) return;
    if (ports.length === 0) {
      toast.info(
        t("kubernetes.monitor.pods.noContainerPorts"),
        t("kubernetes.monitor.pods.noContainerPortsDesc", { name: p.name })
      );
      return;
    }
    let chosen = ports[0];
    if (ports.length > 1) {
      const pick = await modal.showChoice(
        t("kubernetes.monitor.pods.forwardChoiceMsg", { name: p.name }),
        ports.map((cp, i) => ({
          value: String(i),
          label: `${cp.container} ${cp.port}/${cp.protocol}`,
        })),
        t("kubernetes.monitor.pods.forwardChoiceTitle"),
        "info"
      );
      if (clusterRef.current !== owner || pick === null) return;
      chosen = ports[Number(pick)];
    }
    if (clusterRef.current === owner) {
      setForwardFor({ kind: "pod", ns: p.namespace, name: p.name, port: chosen.port });
    }
  };

  const handleDeletePod = async (p: K8sPodInfo) => {
    const owner = cluster;
    const ok = await modal.showConfirm(
      t("kubernetes.monitor.pods.deleteConfirm", { name: p.name, ns: p.namespace }),
      t("kubernetes.monitor.pods.deleteTitle"),
      "danger"
    );
    if (!ok || clusterRef.current !== owner) return;
    try {
      await api.deletePod(owner, p.namespace, p.name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.pods.deletedToast"), `${p.namespace}/${p.name}`);
      api.getClusterPods(owner).then(forCluster(setPods)).catch(() => {});
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.page.toast.deleteFailed"), String(e));
      }
    }
  };

  const handleDeleteResource = async (
    kind: string,
    ns: string | null,
    name: string,
    label: string
  ) => {
    const owner = cluster;
    const target = ns ? `${ns}/${name}` : name;
    const ok = await modal.showConfirm(
      t("kubernetes.monitor.resource.deleteConfirm", { label, target }),
      t("kubernetes.monitor.resource.deleteTitle", { label }),
      "danger"
    );
    if (!ok || clusterRef.current !== owner) return;
    try {
      await api.deleteK8sResource(owner, kind, ns, name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.resource.deletedToast", { label }), target);
      slowRefresh();
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.page.toast.deleteFailed"), String(e));
      }
    }
  };

  const handleRestart = async (w: K8sWorkloadInfo) => {
    const owner = cluster;
    const key = workloadKey(w.kind, w.namespace, w.name);
    if (!claimWorkload(key)) return;
    try {
      await api.restartWorkload(owner, w.kind.toLowerCase(), w.namespace, w.name);
      if (clusterRef.current === owner) {
        toast.success(
          t("kubernetes.monitor.workloads.restartStarted"),
          `${w.kind} ${w.namespace}/${w.name}`
        );
      }
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.workloads.restartFailed"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        releaseWorkload(key);
      }
    }
  };

  const handleScaleSubmit = async () => {
    if (!scaleFor) return;
    const parsed = Number(scaleValue);
    if (scaleValue.trim() === "" || !Number.isInteger(parsed) || parsed < 0) {
      toast.error(
        t("kubernetes.monitor.workloads.invalidReplicas"),
        t("kubernetes.monitor.workloads.invalidReplicasDesc")
      );
      return;
    }
    const owner = cluster;
    const target = scaleFor;
    const key = workloadKey(target.kind, target.ns, target.name);
    if (!claimWorkload(key)) return;
    try {
      await api.scaleWorkload(
        owner,
        target.kind.toLowerCase(),
        target.ns,
        target.name,
        parsed
      );
      if (clusterRef.current !== owner) return;
      toast.success(
        t("kubernetes.monitor.workloads.scaledToast"),
        t("kubernetes.monitor.workloads.scaledDesc", { name: target.name, replicas: parsed })
      );
      setScaleFor(null);
      api.getClusterWorkloads(owner).then(forCluster(setWorkloads)).catch(() => {});
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.workloads.scaleFailed"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        releaseWorkload(key);
      }
    }
  };

  // Kubernetes spells this `spec.unschedulable`; the UI uses the familiar
  // Cordon/Uncordon wording so it matches what `kubectl cordon` reports.
  const handleToggleCordon = async (n: K8sNodeInfo) => {
    if (nodeBusy || addingWorker) return;
    const owner = cluster;
    const cordon = !n.unschedulable;
    setNodeBusy(n.name);
    try {
      await api.setNodeSchedulable(owner, n.name, !cordon);
      if (clusterRef.current !== owner) return;
      toast.success(
        cordon ? t("kubernetes.monitor.nodes.cordonedToast") : t("kubernetes.monitor.nodes.uncordonedToast"),
        n.name
      );
      api.getClusterNodes(owner).then(forCluster(setNodes)).catch(() => {});
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(
          cordon ? t("kubernetes.monitor.nodes.cordonFailed") : t("kubernetes.monitor.nodes.uncordonFailed"),
          String(e)
        );
      }
    } finally {
      if (clusterRef.current === owner) {
        setNodeBusy(null);
      }
    }
  };

  const handleDrain = async (n: K8sNodeInfo) => {
    if (nodeBusy || addingWorker) return;
    const owner = cluster;
    const ok = await modal.showConfirm(
      t("kubernetes.monitor.nodes.drainConfirm", { name: n.name }),
      t("kubernetes.monitor.nodes.drainTitle"),
      "danger"
    );
    if (!ok || clusterRef.current !== owner) return;
    setNodeBusy(n.name);
    try {
      const out = await api.drainNode(owner, n.name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.nodes.drainedToast"), n.name);
      // kubectl warns about unmanaged pods on stderr; keep that visible in the
      // dev console without turning a completed drain into an error toast.
      if (out.trim()) console.info("drain:", out.trim());
      api.getClusterNodes(owner).then(forCluster(setNodes)).catch(() => {});
      api.getClusterPods(owner).then(forCluster(setPods)).catch(() => {});
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.nodes.drainFailed"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        setNodeBusy(null);
      }
    }
  };

  // Worker-add output (kind-progress, action "node") for this cluster only.
  useEffect(() => {
    return disposeListener(
      apiEvents.onKindProgress((p) => {
        if (p.action === "node" && p.name === cluster) setWorkerLine(p.line);
      })
    );
  }, [cluster]);

  // Control planes are never offered for removal.
  const isControlPlane = (n: K8sNodeInfo) =>
    n.roles.some((r) => r === "control-plane" || r === "master");

  const refreshNodes = () => api.getClusterNodes(cluster).then(forCluster(setNodes)).catch(() => {});

  const handleAddWorker = async () => {
    if (addingWorker || nodeBusy) return;
    const owner = cluster;
    setAddingWorker(true);
    setWorkerLine(t("kubernetes.page.log.addingWorker", { name: owner }));
    try {
      const node = await api.addClusterWorker(owner);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.page.toast.workerAdded"), node);
      refreshNodes();
      onClusterChanged?.();
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.page.toast.addWorkerFailed"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        setAddingWorker(false);
        setWorkerLine(null);
      }
    }
  };

  const handleRemoveNode = async (n: K8sNodeInfo) => {
    if (nodeBusy || addingWorker) return;
    const owner = cluster;
    const ok = await modal.showConfirm(
      t("kubernetes.monitor.nodes.removeConfirm", { name: n.name }),
      t("kubernetes.monitor.nodes.removeModalTitle"),
      "danger"
    );
    if (!ok || clusterRef.current !== owner) return;
    setNodeBusy(n.name);
    try {
      await api.removeClusterNode(owner, n.name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.nodes.removedToast"), n.name);
      refreshNodes();
      api.getClusterPods(owner).then(forCluster(setPods)).catch(() => {});
      onClusterChanged?.();
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.monitor.nodes.removeFailed"), String(e));
      }
    } finally {
      if (clusterRef.current === owner) {
        setNodeBusy(null);
      }
    }
  };

  const handleCreateNamespace = async () => {
    const owner = cluster;
    const input = await modal.showPrompt(
      t("kubernetes.monitor.namespaces.createPrompt"),
      "",
      t("kubernetes.monitor.namespaces.createTitle")
    );
    if (input === null || clusterRef.current !== owner) return;
    const name = input.trim();
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name) || name.length > 63) {
      toast.error(
        t("kubernetes.monitor.namespaces.invalidName"),
        t("kubernetes.monitor.namespaces.invalidNameDesc")
      );
      return;
    }
    try {
      await api.createNamespace(owner, name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.namespaces.createdToast"), name);
      api.getClusterNamespaces(owner).then(forCluster(setNamespaceList)).catch(() => {});
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.page.toast.createFailed"), String(e));
      }
    }
  };

  const handleDeleteNamespace = async (n: K8sNamespaceInfo) => {
    const owner = cluster;
    // Deleting a namespace cascades to everything inside it, so this prompt
    // spells that out instead of reusing the generic resource wording.
    const ok = await modal.showConfirm(
      t("kubernetes.monitor.namespaces.deleteConfirm", { name: n.name }),
      t("kubernetes.monitor.namespaces.deleteModalTitle"),
      "danger"
    );
    if (!ok || clusterRef.current !== owner) return;
    try {
      await api.deleteK8sResource(owner, "namespace", null, n.name);
      if (clusterRef.current !== owner) return;
      toast.success(t("kubernetes.monitor.namespaces.deletedToast"), n.name);
      if (nsFilter === n.name) setNsFilter("all");
      slowRefresh();
    } catch (e) {
      if (clusterRef.current === owner) {
        toast.error(t("kubernetes.page.toast.deleteFailed"), String(e));
      }
    }
  };

  const refreshActiveTabData = (activeTab: MonitorTab, includePods = true) => {
    if (activeTab === "overview") {
      api.getClusterNodes(cluster).then(forCluster(setNodes)).catch(() => {});
      api.getClusterEvents(cluster).then(forCluster(setEvents)).catch(() => {});
    } else if (activeTab === "nodes") {
      api.getClusterNodes(cluster).then(forCluster(setNodes)).catch(() => {});
    } else if (activeTab === "podlist") {
      if (includePods) api.getClusterPods(cluster).then(forCluster(setPods)).catch(() => {});
    } else if (activeTab === "workloads") {
      api.getClusterWorkloads(cluster).then(forCluster(setWorkloads)).catch(() => {});
    } else if (activeTab === "services") {
      api.getClusterServices(cluster).then(forCluster(setServices)).catch(() => {});
      api.getClusterIngresses(cluster).then(forCluster(setIngresses)).catch(() => {});
      setChildRefreshKey((k) => k + 1);
    } else if (activeTab === "config") {
      api.getClusterConfigResources(cluster).then(forCluster(setConfigs)).catch(() => {});
    } else if (activeTab === "pvcs") {
      api.getClusterPvcs(cluster).then(forCluster(setPvcs)).catch(() => {});
      api.getClusterPvs(cluster).then(forCluster(setPvs)).catch(() => {});
    } else if (activeTab === "namespaces") {
      api.getClusterNamespaces(cluster).then(forCluster(setNamespaceList)).catch(() => {});
    } else if (activeTab === "events") {
      api.getClusterEvents(cluster).then(forCluster(setEvents)).catch(() => {});
    } else {
      setChildRefreshKey((k) => k + 1);
    }
  };

  const slowRefresh = () => {
    refreshActiveTabData(tab, true);
    api.getClusterSummary(cluster).then(forCluster(setSummary)).catch(() => {});
  };

  const refreshNow = () => {
    api
      .getClusterSummary(cluster)
      .then(forCluster((s) => {
        setSummary(s);
        setMonitorError(null);
      }))
      .catch(forCluster((e) => setMonitorError(String(e))));
    api.getClusterPods(cluster).then(forCluster(setPods)).catch(() => {});
    api.getClusterMetrics(cluster).then(forCluster(setMetrics)).catch(() => {});
    refreshActiveTabData(tab, false);
  };

  const cpuPct = totalCpuCap > 0 ? (totalCpuUsed / totalCpuCap) * 100 : 0;
  const memPct = totalMemCap > 0 ? (totalMemUsed / totalMemCap) * 100 : 0;
  // Usage is missing only when neither source produced data — one failing
  // query must not blank the other's numbers.
  const noMetrics =
    !metrics?.nodes.length &&
    !metrics?.pods.length &&
    (!!metrics?.error || (msStatus?.installed === true && !msStatus.top_works));

  // Fallback numbers from the cluster card (docker stats over the node
  // containers). The Metrics API needs metrics-server; docker stats always
  // works, so Detail shows live usage even before the API catches up.
  const hostCpuPct = clusterStats?.cpu_percent ?? null;
  const fallbackMemBytes =
    clusterStats?.mem_used_mb != null
      ? clusterStats.mem_used_mb * 1024 * 1024
      : null;
  // Same denominator as the CPU tile's "% of host": the machine's RAM, not
  // the node cgroups. Falls back to the summed node capacity when unknown.
  const hostMemTotalBytes =
    clusterStats?.host_mem_total_mb != null && clusterStats.host_mem_total_mb > 0
      ? clusterStats.host_mem_total_mb * 1024 * 1024
      : null;

  return (
    <section className="rounded-none border border-zinc-800/80 bg-zinc-900/40 overflow-hidden">
      {/* Header: title + live chip + refresh info */}
      <div className="flex items-center gap-3 px-5 py-3 border-b border-zinc-800/80">
        <Hexagon className="h-4 w-4 text-indigo-400" />
        <span className="text-sm font-semibold text-white">{t("kubernetes.monitor.headerTitle")}</span>
        <span className="text-xs text-zinc-500 font-mono">{cluster}</span>
        <div className="ml-auto flex items-center gap-3 text-[11px] text-zinc-500">
          {summary && (
            <span className="flex items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  summary.ready ? "bg-emerald-400" : "bg-rose-400"
                }`}
              />
              {summary.ready ? t("kubernetes.monitor.statusHealthy") : t("kubernetes.monitor.statusDegraded")} ·{" "}
              {summary.gitVersion || "?"}
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              title={t("kubernetes.monitor.applyYamlTitle")}
              className="h-7 gap-1.5 rounded-none px-2.5 text-[11px]"
              onClick={() => setApplyFor({ tab: "yaml" })}
            >
              <FileCode2 className="h-3.5 w-3.5" />
              {t("kubernetes.monitor.applyYaml")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              title={t("kubernetes.monitor.quickDeployTitle")}
              className="h-7 gap-1.5 rounded-none px-2.5 text-[11px]"
              onClick={() => setApplyFor({ tab: "quick" })}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("kubernetes.monitor.quickDeploy")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              title={t("kubernetes.monitor.kubeShellTitle")}
              className="h-7 gap-1.5 rounded-none px-2.5 text-[11px]"
              onClick={() => setKubeShellOpen(true)}
            >
              <Terminal className="h-3.5 w-3.5" />
              {t("kubernetes.monitor.kubeShell")}
            </Button>
          </div>
          <span>{t("kubernetes.monitor.autoRefresh")}</span>
        </div>
      </div>

      {monitorError && (
        <div className="mx-5 mt-3 rounded-none border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {t("kubernetes.monitor.apiError", { error: monitorError })}
        </div>
      )}

      {summary?.errors && summary.errors.length > 0 && (
        <div className="mx-5 mt-3 rounded-none border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <span className="font-semibold">{t("kubernetes.monitor.partialData")}</span>{" "}
          {summary.errors.join(" · ")}
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-1 px-4 pt-2 border-b border-zinc-800/60 overflow-x-auto">
        {TABS.map(({ id, labelKey, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`flex shrink-0 whitespace-nowrap items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-none transition-colors ${
              tab === id
                ? "text-white border-b-2 border-indigo-400 bg-zinc-800/40"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {t(labelKey)}
            {id === "events" && warningCount > 0 && (
              <span className="ml-0.5 rounded-none bg-rose-500/20 px-1.5 text-[10px] text-rose-300">
                {warningCount}
              </span>
            )}
          </button>
        ))}
        {(tab === "podlist" ||
          tab === "workloads" ||
          tab === "services" ||
          tab === "config" ||
          tab === "pvcs" ||
          tab === "events") && (
          <select
            value={nsFilter}
            onChange={(e) => setNsFilter(e.target.value)}
            title={t("kubernetes.monitor.nsFilterAria")}
            aria-label={t("kubernetes.monitor.nsFilterAria")}
            className="ml-auto mb-1 h-7 max-w-52 rounded-none bg-zinc-950 border border-zinc-800 px-2 text-[11px] text-zinc-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="all">{t("kubernetes.monitor.nsAll", { count: pods.length })}</option>
            {namespaces.map((ns) => (
              <option key={ns} value={ns}>
                {t("kubernetes.monitor.nsItem", { ns, count: podCountByNs.get(ns) ?? 0 })}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="p-5">
        {/* ============ OVERVIEW ============ */}
        {tab === "overview" && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatTile
                label={t("kubernetes.monitor.overview.apiServer")}
                icon={CheckCircle2}
                tone={summary?.ready ? "emerald" : "rose"}
                value={summary?.ready ? t("common.status.ready") : t("common.status.notReady")}
                sub={summary?.readyMessage ?? summary?.platform ?? undefined}
              />
              <StatTile
                label={t("kubernetes.monitor.overview.nodes")}
                icon={Server}
                value={
                  liveReadyNodes ??
                  (summary ? `${summary.readyNodes}/${summary.nodeCount}` : "—")
                }
                sub={t("kubernetes.monitor.overview.readyTotal")}
              />
              <StatTile
                label={t("kubernetes.monitor.overview.namespaces")}
                icon={Boxes}
                value={namespaces.length || summary?.namespaceCount || "—"}
              />
              <StatTile
                label={t("kubernetes.monitor.overview.pods")}
                icon={Package}
                value={
                  pods.length ||
                  (summary
                    ? summary.podRunning + summary.podPending + summary.podFailed
                    : "—")
                }
                sub={t("kubernetes.monitor.overview.activePods")}
              />
            </div>

            {/* Pod phase breakdown */}
            <div className="rounded-none border border-zinc-800/80 bg-zinc-900/60 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  {t("kubernetes.monitor.overview.podPhases")}
                </span>
                {noMetrics && msStatus && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <span
                      className={`flex items-center gap-1.5 text-[11px] ${
                        msStatus.installed ? "text-amber-300" : "text-zinc-500"
                      }`}
                    >
                      {msStatus.installed ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <AlertTriangle className="h-3 w-3" />
                      )}
                      {msStatus.installed
                        ? t("kubernetes.monitor.overview.msInstalledPrefix", {
                            state: msStatus.top_works
                              ? t("kubernetes.monitor.overview.msWarming")
                              : msStatus.ready
                                ? t("kubernetes.monitor.overview.msWaiting")
                                : t("kubernetes.monitor.overview.msNotReady"),
                          })
                        : t("kubernetes.monitor.overview.msNotInstalled")}
                    </span>
                    <button
                      onClick={installMetricsServer}
                      disabled={installingMs}
                      title={msStatus.message ?? undefined}
                      className="flex items-center gap-1.5 rounded-none border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20 disabled:opacity-60"
                    >
                      {installingMs ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : msStatus.installed ? (
                        <RotateCw className="h-3 w-3" />
                      ) : (
                        <Download className="h-3 w-3" />
                      )}
                      {installingMs
                        ? t("kubernetes.monitor.overview.msRepairing")
                        : msStatus.installed
                          ? t("kubernetes.monitor.overview.msRepair")
                          : t("kubernetes.monitor.overview.msInstall")}
                    </button>
                  </div>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {(
                  [
                    ["Running", phaseCounts?.Running ?? summary?.podRunning, "text-emerald-300"],
                    ["Pending", phaseCounts?.Pending ?? summary?.podPending, "text-amber-300"],
                    ["Failed", phaseCounts?.Failed ?? summary?.podFailed, "text-rose-300"],
                    ["Succeeded", phaseCounts?.Succeeded ?? summary?.podSucceeded, "text-sky-300"],
                  ] as const
                ).map(([label, count, tone]) => (
                  <div key={label} className="rounded-none bg-zinc-950/60 border border-zinc-800/60 px-3 py-2">
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                      {translateStatus(label)}
                    </div>
                    <div className={`text-lg font-semibold tabular-nums ${tone}`}>
                      {count ?? "—"}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Cluster resource usage */}
            <div className="grid gap-3 lg:grid-cols-2">
              {(
                [
                  {
                    label: t("kubernetes.monitor.overview.clusterCpu"),
                    used: totalCpuUsed,
                    cap: totalCpuCap,
                    pct: cpuPct,
                    fmt: fmtCpu,
                    icon: Activity,
                    capSuffix: "",
                    fallbackText:
                      hostCpuPct != null
                        ? t("kubernetes.monitor.overview.ofHost", { pct: hostCpuPct.toFixed(1) })
                        : null,
                    fallbackPct: hostCpuPct,
                  },
                  {
                    label: t("kubernetes.monitor.overview.clusterMem"),
                    used: totalMemUsed,
                    // Report memory against the host's RAM, matching the CPU
                    // tile; node capacity is only a fallback.
                    cap: hostMemTotalBytes ?? totalMemCap,
                    pct:
                      hostMemTotalBytes != null
                        ? (totalMemUsed / hostMemTotalBytes) * 100
                        : memPct,
                    fmt: formatBytes,
                    icon: Server,
                    capSuffix: hostMemTotalBytes != null ? t("kubernetes.monitor.overview.ofHostSuffix") : "",
                    fallbackText:
                      fallbackMemBytes != null
                        ? `${formatBytes(fallbackMemBytes)} / ${
                            hostMemTotalBytes != null
                              ? `${formatBytes(hostMemTotalBytes)}${t("kubernetes.monitor.overview.ofHostSuffix")}`
                              : totalMemCap > 0
                                ? formatBytes(totalMemCap)
                                : "?"
                          }`
                        : null,
                    fallbackPct:
                      fallbackMemBytes != null && (hostMemTotalBytes ?? totalMemCap) > 0
                        ? (fallbackMemBytes / (hostMemTotalBytes ?? totalMemCap)) * 100
                        : null,
                  },
                ] as const
              ).map(
                ({
                  label,
                  used,
                  cap,
                  pct,
                  fmt,
                  icon: Icon,
                  capSuffix,
                  fallbackText,
                  fallbackPct,
                }) => {
                  // Metrics API numbers win; docker-stats numbers fill in
                  // while metrics-server is warming up or absent.
                  const live = (metrics?.nodes.length ?? 0) > 0 && cap > 0;
                  const showPct = live ? pct : fallbackPct;
                  return (
                <div
                  key={label}
                  className="rounded-none border border-zinc-800/80 bg-zinc-900/60 px-4 py-3"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-zinc-400">
                      <Icon className="h-3.5 w-3.5" />
                      {label}
                    </span>
                    <span className="font-mono text-zinc-300">
                      {live
                        ? `${fmt(used)} / ${fmt(cap)}${capSuffix}`
                        : fallbackText ?? t("kubernetes.monitor.overview.na")}
                    </span>
                  </div>
                  <div className="mt-2">
                    {live || fallbackText != null ? (
                      <>
                        {showPct != null && <UsageBar pct={showPct} />}
                        {showPct != null && (
                          <div className="mt-1 text-right font-mono text-[11px] text-zinc-400">
                            {showPct.toFixed(1)}%
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                        <span>
                          {msStatus?.installed
                            ? msStatus.message ?? t("kubernetes.monitor.overview.msInstalledFallback")
                            : msStatus?.message ?? t("kubernetes.monitor.overview.msNotInstalledFallback")}
                        </span>
                        {msStatus?.pods.length ? (
                          <span className="font-mono text-zinc-400">
                            {msStatus.pods
                              .map(
                                (p) =>
                                  `${p.name}:${p.phase}${p.ready ? "" : "!"}${p.reason ? `(${p.reason})` : ""}`
                              )
                              .join(" | ")}
                          </span>
                        ) : null}
                        {msStatus && !msStatus.installed && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={installMetricsServer}
                            disabled={installingMs}
                            className="gap-1.5 ml-auto"
                          >
                            {installingMs && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            )}
                            {t("kubernetes.monitor.overview.msInstall")}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                  );
                }
              )}
            </div>

            {/* Recent warnings */}
            <div className="rounded-none border border-zinc-800/80 bg-zinc-900/60 p-4">
              <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                {t("kubernetes.monitor.overview.recentWarnings")}
              </span>
              {warnings.length === 0 ? (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" /> {t("kubernetes.monitor.overview.noWarnings")}
                </p>
              ) : (
                <ul className="mt-2 space-y-1.5">
                  {warnings.map((e, i) => (
                    <li key={i} className="flex items-start gap-2 text-xs">
                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-rose-400" />
                      <span className="shrink-0 font-mono text-rose-300">{e.reason}</span>
                      <span className="min-w-0 truncate text-zinc-400">
                        {e.object}: {e.message}
                      </span>
                      <span className="ml-auto shrink-0 text-[10px] text-zinc-600">
                        {e.lastTimestamp ? formatRelativeTime(e.lastTimestamp) : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* ============ NODES ============ */}
        {tab === "nodes" && (
          <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 truncate font-mono text-[11px] text-zinc-500">
              {addingWorker ? workerLine : t("kubernetes.monitor.nodes.hint")}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5 rounded-none"
              title={t("kubernetes.monitor.nodes.addWorkerTitle")}
              disabled={addingWorker || nodeBusy !== null || !!monitorError}
              isLoading={addingWorker}
              onClick={() => void handleAddWorker()}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("kubernetes.monitor.nodes.addWorker")}
            </Button>
          </div>
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colNode")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colStatus")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colRoles")}</th>
                  <th className="px-3 py-2 min-w-36">{t("kubernetes.monitor.nodes.colCpu")}</th>
                  <th className="px-3 py-2 min-w-36">{t("kubernetes.monitor.nodes.colMemory")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colKubelet")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colRuntime")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colIp")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                  <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => {
                  const m = nodeMetricsByName.get(n.name);
                  const cpuPctN = m && n.cpuCapacityM > 0 ? (m.cpuM / n.cpuCapacityM) * 100 : 0;
                  const memPctN =
                    m && n.memCapacityBytes > 0 ? (m.memBytes / n.memCapacityBytes) * 100 : 0;
                  return (
                    <tr key={n.name} className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20">
                      <td className="px-3 py-2 font-mono text-zinc-200">{n.name}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-none border px-1.5 py-0.5 text-[10px] ${
                            n.ready
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                          }`}
                        >
                          {n.status === "Ready"
                            ? t("common.status.ready")
                            : n.status === "NotReady"
                              ? t("common.status.notReady")
                              : n.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-zinc-400">
                        {n.roles.length ? n.roles.join(", ") : t("kubernetes.monitor.nodes.workerRole")}
                      </td>
                      <td className="px-3 py-2">
                        {m ? (
                          <div className="space-y-1">
                            <UsageBar pct={cpuPctN} />
                            <span className="font-mono text-[10px] text-zinc-400">
                              {fmtCpu(m.cpuM)} / {fmtCpu(n.cpuCapacityM)}
                            </span>
                          </div>
                        ) : (
                          <span className="font-mono text-[10px] text-zinc-600">
                            {t("kubernetes.monitor.nodes.cap", { val: fmtCpu(n.cpuCapacityM) })}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {m ? (
                          <div className="space-y-1">
                            <UsageBar pct={memPctN} />
                            <span className="font-mono text-[10px] text-zinc-400">
                              {formatBytes(m.memBytes)} / {formatBytes(n.memCapacityBytes)}
                            </span>
                          </div>
                        ) : (
                          <span className="font-mono text-[10px] text-zinc-600">
                            {t("kubernetes.monitor.nodes.cap", { val: formatBytes(n.memCapacityBytes) })}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-zinc-400">{n.kubeletVersion}</td>
                      <td className="px-3 py-2 text-zinc-500" title={n.containerRuntime}>
                        {n.containerRuntime.split("://")[0]}
                      </td>
                      <td className="px-3 py-2 font-mono text-zinc-400">{n.internalIp}</td>
                      <td className="px-3 py-2 text-zinc-500">
                        {n.created ? formatRelativeTime(n.created) : "-"}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          {n.unschedulable && (
                            <span className="rounded-none border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                              {t("kubernetes.monitor.nodes.cordoned")}
                            </span>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            title={n.unschedulable ? t("kubernetes.monitor.nodes.uncordon") : t("kubernetes.monitor.nodes.cordon")}
                            disabled={nodeBusy !== null || addingWorker}
                            onClick={() => void handleToggleCordon(n)}
                            className="rounded-none"
                          >
                            {nodeBusy === n.name ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Ban className="h-3.5 w-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.nodes.drain")}
                            disabled={nodeBusy !== null || addingWorker}
                            onClick={() => void handleDrain(n)}
                            className="rounded-none"
                          >
                            <ArrowDownToLine className="h-3.5 w-3.5" />
                          </Button>
                          {!isControlPlane(n) && (
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.nodes.removeTitle")}
                              disabled={nodeBusy !== null || addingWorker}
                              onClick={() => void handleRemoveNode(n)}
                              className="rounded-none hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {nodes.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.nodes.loading")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          </div>
        )}

        {/* ============ PODS ============ */}
        {tab === "podlist" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                <input
                  value={podSearch}
                  onChange={(e) => setPodSearch(e.target.value)}
                  placeholder={t("kubernetes.monitor.pods.searchPlaceholder")}
                  className="h-8 w-64 rounded-none bg-zinc-950 border border-zinc-800 pl-8 pr-3 text-xs text-white placeholder-zinc-600 focus:outline-none focus:border-indigo-500"
                />
              </div>
              <span className="ml-auto text-[11px] text-zinc-500">
                {t("kubernetes.monitor.pods.count", { count: filteredPods.length })}
              </span>
            </div>

            <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colPod")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colPhase")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colReady")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colRestarts")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNode")}</th>
                    <th className="px-3 py-2 min-w-28">{t("kubernetes.monitor.nodes.colCpu")}</th>
                    <th className="px-3 py-2 min-w-28">{t("kubernetes.monitor.nodes.colMemory")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                    <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {podsProg.visible.map((p) => {
                    const m = podMetricsByKey.get(`${p.namespace}/${p.name}`);
                    return (
                      <tr
                        key={`${p.namespace}/${p.name}`}
                        className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                      >
                        <td className="px-3 py-2 text-zinc-500">{p.namespace}</td>
                        <td
                          className="px-3 py-2 font-mono text-zinc-200 max-w-56 truncate"
                          title={p.images.join(", ")}
                        >
                          {p.name}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                              phaseBadge[p.phase] ?? "border-zinc-700 text-zinc-400"
                            }`}
                          >
                            {translateStatus(p.phase)}
                            {p.reason && p.phase !== "Running" ? ` (${p.reason})` : ""}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-zinc-300">
                          {p.readyContainers}/{p.totalContainers}
                        </td>
                        <td
                          className={`px-3 py-2 font-mono ${
                            p.restarts > 0 ? "text-amber-300" : "text-zinc-400"
                          }`}
                        >
                          {p.restarts}
                        </td>
                        <td className="px-3 py-2 font-mono text-zinc-500">{p.node}</td>
                        <td className="px-3 py-2 font-mono text-zinc-300">
                          {m ? fmtCpu(m.cpuM) : "—"}
                        </td>
                        <td className="px-3 py-2 font-mono text-zinc-300">
                          {m ? formatBytes(m.memBytes) : "—"}
                        </td>
                        <td className="px-3 py-2 text-zinc-500">
                          {p.created ? formatRelativeTime(p.created) : "-"}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.viewLogs")}
                              aria-label={t("kubernetes.monitor.pods.viewLogsAria")}
                              onClick={() => setLogsFor({ ns: p.namespace, name: p.name })}
                              className="h-6 w-6 text-zinc-400 hover:text-white"
                            >
                              <FileText className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.openShell")}
                              aria-label={t("kubernetes.monitor.pods.openShellAria")}
                              disabled={p.phase !== "Running" || terminalBusy !== null}
                              onClick={() => openPodTerminal(p.namespace, p.name)}
                              className="h-6 w-6 text-zinc-400 hover:text-emerald-300 disabled:opacity-40"
                            >
                              {terminalBusy === `${p.namespace}/${p.name}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Terminal className="h-3.5 w-3.5" />
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.forwardPort")}
                              aria-label={t("kubernetes.monitor.pods.forwardPortAria")}
                              disabled={podForwardBusy !== null}
                              onClick={() => void forwardPod(p)}
                              className="h-6 w-6 text-zinc-400 hover:text-emerald-300 disabled:opacity-40"
                            >
                              {podForwardBusy === `${p.namespace}/${p.name}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Cable className="h-3.5 w-3.5" />
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.viewYaml")}
                              aria-label={t("kubernetes.monitor.pods.viewYaml")}
                              onClick={() =>
                                openResourceView("pod", p.namespace, p.name)
                              }
                              className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                            >
                              <FileCode2 className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.viewEvents")}
                              aria-label={t("kubernetes.monitor.pods.viewEvents")}
                              onClick={() =>
                                openResourceView("pod", p.namespace, p.name, "events")
                              }
                              className="h-6 w-6 text-zinc-400 hover:text-amber-300"
                            >
                              <ScrollText className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.pods.deletePod")}
                              aria-label={t("kubernetes.monitor.pods.deletePod")}
                              onClick={() => handleDeletePod(p)}
                              className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredPods.length === 0 && (
                    <tr>
                      <td colSpan={10} className="px-3 py-8 text-center text-zinc-500">
                        {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.pods.noMatch")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {podsProg.hasMore && <div ref={podsProg.sentinelRef} className="h-4" aria-hidden="true" />}
            </div>
          </div>
        )}

        {/* ============ WORKLOADS ============ */}
        {tab === "workloads" && (
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colKind")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colReadyDesired")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colAvailable")}</th>
                  <th className="px-3 py-2 min-w-32">{t("kubernetes.monitor.workloads.colHealth")}</th>
                  <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {workloadsProg.visible.map((w) => {
                  const healthy = w.desired > 0 && w.ready >= w.desired;
                  const wk = w.kind.toLowerCase();
                  return (
                    <tr
                      key={`${w.kind}/${w.namespace}/${w.name}`}
                      className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                    >
                      <td className="px-3 py-2 text-zinc-400">{w.kind}</td>
                      <td className="px-3 py-2 text-zinc-500">{w.namespace}</td>
                      <td className="px-3 py-2 font-mono text-zinc-200">{w.name}</td>
                      <td className="px-3 py-2 font-mono text-zinc-300">
                        {w.ready}/{w.desired}
                      </td>
                      <td className="px-3 py-2 font-mono text-zinc-400">{w.available}</td>
                      <td className="px-3 py-2">
                        {w.desired === 0 ? (
                          <span className="text-[10px] text-zinc-500">
                            {t("kubernetes.monitor.workloads.scaledToZero")}
                          </span>
                        ) : (
                          <UsageBar pct={(w.ready / w.desired) * 100} danger={!healthy} />
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          {(wk === "deployment" || wk === "statefulset") && (
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.workloads.scale")}
                              disabled={workloadOps.has(workloadKey(w.kind, w.namespace, w.name))}
                              onClick={() => {
                                setScaleValue(String(w.desired));
                                setScaleFor({
                                  kind: w.kind,
                                  ns: w.namespace,
                                  name: w.name,
                                  current: w.desired,
                                });
                              }}
                              className="h-6 w-6 rounded-none text-zinc-400 hover:text-white"
                            >
                              <Activity className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.rollingRestart")}
                            disabled={workloadOps.has(workloadKey(w.kind, w.namespace, w.name))}
                            onClick={() => handleRestart(w)}
                            className="h-6 w-6 text-zinc-400 hover:text-white"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.streamLogs")}
                            aria-label={t("kubernetes.monitor.workloads.streamLogs")}
                            onClick={() =>
                              openWorkloadLogs(w.kind.toLowerCase(), w.namespace, w.name)
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-white"
                          >
                            <FileText className="h-3.5 w-3.5" />
                          </Button>
                          {(wk === "deployment" || wk === "statefulset" || wk === "daemonset") && (
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.workloads.allPodsLogs")}
                              aria-label={t("kubernetes.monitor.workloads.allPodsLogsAria")}
                              onClick={() =>
                                setSelectorLogsFor({
                                  ns: w.namespace,
                                  title: t("kubernetes.monitor.workloads.allPodsLogsTitle", {
                                    kind: w.kind,
                                    ns: w.namespace,
                                    name: w.name,
                                  }),
                                  workloadKind: wk,
                                  workloadName: w.name,
                                })
                              }
                              className="h-6 w-6 text-zinc-400 hover:text-emerald-300"
                            >
                              <Layers className="h-3.5 w-3.5" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.viewYaml")}
                            aria-label={t("kubernetes.monitor.workloads.viewYamlAria")}
                            onClick={() =>
                              openResourceView(w.kind.toLowerCase(), w.namespace, w.name)
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                          >
                            <FileCode2 className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.viewEvents")}
                            aria-label={t("kubernetes.monitor.workloads.viewEventsAria")}
                            onClick={() =>
                              openResourceView(
                                w.kind.toLowerCase(),
                                w.namespace,
                                w.name,
                                "events"
                              )
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-amber-300"
                          >
                            <ScrollText className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.deleteWorkload")}
                            onClick={() =>
                              handleDeleteResource(wk, w.namespace, w.name, w.kind)
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {filteredWorkloads.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.workloads.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {workloadsProg.hasMore && <div ref={workloadsProg.sentinelRef} className="h-4" aria-hidden="true" />}
          </div>
        )}

        {/* ============ EVENTS ============ */}
        {tab === "events" && (
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colType")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colReason")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colObject")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colMessage")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colCount")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.events.colLastSeen")}</th>
                </tr>
              </thead>
              <tbody>
                {eventsProg.visible.map((e, i) => (
                  <tr
                    key={i}
                    className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                  >
                    <td className="px-3 py-2">
                      <span
                        className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                          e.type === "Warning"
                            ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                            : "border-zinc-700 text-zinc-400"
                        }`}
                      >
                        {e.type === "Warning"
                          ? t("kubernetes.monitor.events.typeWarning")
                          : e.type === "Normal"
                            ? t("kubernetes.monitor.events.typeNormal")
                            : e.type}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-300">{e.reason}</td>
                    <td className="px-3 py-2 font-mono text-zinc-400">{e.object}</td>
                    <td className="px-3 py-2 text-zinc-500">{e.namespace}</td>
                    <td className="px-3 py-2 max-w-96 truncate text-zinc-400" title={e.message}>
                      {e.message}
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-400">{e.count}</td>
                    <td className="px-3 py-2 text-zinc-500">
                      {e.lastTimestamp ? formatRelativeTime(e.lastTimestamp) : "-"}
                    </td>
                  </tr>
                ))}
                {filteredEvents.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.events.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {eventsProg.hasMore && <div ref={eventsProg.sentinelRef} className="h-4" aria-hidden="true" />}
          </div>
        )}
        {/* ============ ADDONS ============ */}
        {tab === "addons" && (
          <AddonsPanel cluster={cluster} refreshKey={childRefreshKey} />
        )}

        {/* ============ INGRESS CONTROLLERS ============ */}
        {tab === "ingress" && (
          <IngressPanel cluster={cluster} onOpenAddons={() => setTab("addons")} refreshKey={childRefreshKey} />
        )}

        {/* ============ HELM ============ */}
        {tab === "helm" && (
          <HelmPanel key={cluster} cluster={cluster} refreshKey={childRefreshKey} />
        )}

        {/* ============ PORT-FORWARDS ============ */}
        {tab === "forwards" && (
          <PortForwardPanel cluster={cluster} refreshKey={childRefreshKey} />
        )}

        {/* ============ HISTORY ============ */}
        {tab === "history" && (
          <HistoryPanel cluster={cluster} refreshKey={childRefreshKey} />
        )}

        {/* ============ ALERTS ============ */}
        {tab === "alerts" && (
          <AlertsPanel cluster={cluster} refreshKey={childRefreshKey} />
        )}

        {/* ============ SERVICES ============ */}
        {tab === "services" && (
          <div className="space-y-5">
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.services.colType")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.services.colClusterIp")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.services.colPorts")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                  <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {servicesProg.visible.map((s) => (
                  <tr
                    key={`${s.namespace}/${s.name}`}
                    className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                  >
                    <td className="px-3 py-2 text-zinc-500">{s.namespace}</td>
                    <td className="px-3 py-2 font-mono text-zinc-200">{s.name}</td>
                    <td className="px-3 py-2 text-zinc-400">{s.type}</td>
                    <td className="px-3 py-2 font-mono text-zinc-400">{s.clusterIp}</td>
                    <td className="px-3 py-2 font-mono text-zinc-400">{s.ports}</td>
                    <td className="px-3 py-2 text-zinc-500">
                      {s.created ? formatRelativeTime(s.created) : "-"}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        title={
                          s.selector
                            ? t("kubernetes.monitor.services.podLogsTitle", { selector: s.selector })
                            : t("kubernetes.monitor.services.noSelectorTitle")
                        }
                        aria-label={t("kubernetes.monitor.services.podLogsAria")}
                        disabled={!s.selector}
                        onClick={() =>
                          setSelectorLogsFor({
                            ns: s.namespace,
                            selector: s.selector,
                            title: t("kubernetes.monitor.services.modalTitle", { name: s.name }),
                          })
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-emerald-300 disabled:opacity-30"
                      >
                        <Layers className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.services.forwardTitle")}
                        aria-label={t("kubernetes.monitor.services.forwardAria")}
                        disabled={servicePorts(s.ports).length === 0}
                        onClick={() => void forwardService(s)}
                        className="h-6 w-6 text-zinc-400 hover:text-emerald-300 disabled:opacity-30"
                      >
                        <Cable className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.workloads.viewYaml")}
                        aria-label={t("kubernetes.monitor.services.viewYamlAria")}
                        onClick={() => openResourceView("service", s.namespace, s.name)}
                        className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                      >
                        <FileCode2 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.workloads.viewEvents")}
                        aria-label={t("kubernetes.monitor.services.viewEventsAria")}
                        onClick={() =>
                          openResourceView("service", s.namespace, s.name, "events")
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-amber-300"
                      >
                        <ScrollText className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.services.deleteTitle")}
                        onClick={() => handleDeleteResource("service", s.namespace, s.name, "Service")}
                        className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
                {filteredServices.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.services.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {servicesProg.hasMore && <div ref={servicesProg.sentinelRef} className="h-4" aria-hidden="true" />}
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2 px-1">
              <Folder className="h-3.5 w-3.5 text-zinc-500" />
              <h3 className="text-xs font-semibold text-zinc-300">{t("kubernetes.monitor.ingresses.heading")}</h3>
              <span className="text-[11px] text-zinc-500">{filteredIngresses.length}</span>
            </div>
            <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                    <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.ingresses.colClass")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.ingresses.colHosts")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.ingresses.colAddress")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.ingresses.colTls")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                    <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {ingressesProg.visible.map((i) => (
                    <tr
                      key={`${i.namespace}/${i.name}`}
                      className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                    >
                      <td className="px-3 py-2 text-zinc-500">{i.namespace}</td>
                      <td className="px-3 py-2 font-mono text-zinc-200">{i.name}</td>
                      <td className="px-3 py-2 text-zinc-400">{i.className || "—"}</td>
                      <td
                        className="px-3 py-2 font-mono text-zinc-300 max-w-64 truncate"
                        title={i.hosts}
                      >
                        {i.hosts || "—"}
                      </td>
                      <td className="px-3 py-2 font-mono text-zinc-400">{i.address || "—"}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                            i.tls
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : "border-zinc-700 text-zinc-500"
                          }`}
                        >
                          {i.tls ? "TLS" : "—"}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-zinc-500">
                        {i.created ? formatRelativeTime(i.created) : "-"}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.viewYaml")}
                            aria-label={t("kubernetes.monitor.ingresses.viewYamlAria")}
                            onClick={() => openResourceView("ingress", i.namespace, i.name)}
                            className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                          >
                            <FileCode2 className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.ingresses.deleteTitle")}
                            aria-label={t("kubernetes.monitor.ingresses.deleteTitle")}
                            onClick={() =>
                              handleDeleteResource("ingress", i.namespace, i.name, "Ingress")
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {filteredIngresses.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-3 py-8 text-center text-zinc-500">
                        {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.ingresses.empty")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {ingressesProg.hasMore && <div ref={ingressesProg.sentinelRef} className="h-4" aria-hidden="true" />}
            </div>
          </div>

          <div>
            <h3 className="mb-2 px-1 text-xs font-semibold text-zinc-300">
              {t("kubernetes.monitor.services.linksHeading")}
            </h3>
            <ServiceLinksPanel cluster={cluster} refreshKey={childRefreshKey} />
          </div>
          </div>
        )}
        {tab === "config" && (
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colKind")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.config.colKeys")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                  <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {configsProg.visible.map((c) => (
                  <tr
                    key={`${c.resourceKind}/${c.namespace}/${c.name}`}
                    className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                  >
                    <td className="px-3 py-2 text-zinc-500">{c.namespace}</td>
                    <td className="px-3 py-2 font-mono text-zinc-200">{c.name}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                          c.resourceKind === "Secret"
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                            : "border-zinc-700 text-zinc-400"
                        }`}
                      >
                        {c.resourceKind}
                      </span>
                    </td>
                    <td
                      className="px-3 py-2 font-mono text-zinc-400 max-w-64 truncate"
                      title={c.keys.join(", ")}
                    >
                      {c.keys.length ? c.keys.join(", ") : "—"}
                    </td>
                    <td className="px-3 py-2 text-zinc-500">
                      {c.created ? formatRelativeTime(c.created) : "-"}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.workloads.viewYaml")}
                        aria-label={t("kubernetes.monitor.config.viewYamlAria")}
                        onClick={() =>
                          openResourceView(
                            c.resourceKind === "Secret" ? "secret" : "configmap",
                            c.namespace,
                            c.name
                          )
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                      >
                        <FileCode2 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.workloads.viewEvents")}
                        aria-label={t("kubernetes.monitor.config.viewEventsAria")}
                        onClick={() =>
                          openResourceView(
                            c.resourceKind === "Secret" ? "secret" : "configmap",
                            c.namespace,
                            c.name,
                            "events"
                          )
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-amber-300"
                      >
                        <ScrollText className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.config.deleteTitle", { kind: c.resourceKind })}
                        onClick={() =>
                          handleDeleteResource(
                            c.resourceKind === "Secret" ? "secret" : "configmap",
                            c.namespace,
                            c.name,
                            c.resourceKind
                          )
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
                {filteredConfigs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.config.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {configsProg.hasMore && <div ref={configsProg.sentinelRef} className="h-4" aria-hidden="true" />}
          </div>
        )}

        {/* ============ PVCs ============ */}
        {tab === "pvcs" && (
          <div className="space-y-5">
          <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                  <th className="px-3 py-2">{t("kubernetes.monitor.pods.colNamespace")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colStatus")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colCapacity")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colAccess")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colClass")}</th>
                  <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                  <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {pvcsProg.visible.map((p) => (
                  <tr
                    key={`${p.namespace}/${p.name}`}
                    className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                  >
                    <td className="px-3 py-2 text-zinc-500">{p.namespace}</td>
                    <td className="px-3 py-2 font-mono text-zinc-200">{p.name}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                          p.status === "Bound"
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            : p.status === "Pending"
                              ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                              : "border-zinc-700 text-zinc-400"
                        }`}
                      >
                        {p.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-300">{p.capacity || "—"}</td>
                    <td className="px-3 py-2 text-zinc-500">{p.accessModes}</td>
                    <td className="px-3 py-2 text-zinc-500">{p.storageClass || "—"}</td>
                    <td className="px-3 py-2 text-zinc-500">
                      {p.created ? formatRelativeTime(p.created) : "-"}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.workloads.viewYaml")}
                        aria-label={t("kubernetes.monitor.pvcs.viewYamlAria")}
                        onClick={() =>
                          openResourceView("persistentvolumeclaim", p.namespace, p.name)
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                      >
                        <FileCode2 className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.monitor.pvcs.deleteTitle")}
                        onClick={() =>
                          handleDeleteResource(
                            "persistentvolumeclaim",
                            p.namespace,
                            p.name,
                            "PVC"
                          )
                        }
                        className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
                {filteredPvcs.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-3 py-8 text-center text-zinc-500">
                      {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.pvcs.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {pvcsProg.hasMore && <div ref={pvcsProg.sentinelRef} className="h-4" aria-hidden="true" />}
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2 px-1">
              <Package className="h-3.5 w-3.5 text-zinc-500" />
              <h3 className="text-xs font-semibold text-zinc-300">{t("kubernetes.monitor.pvs.heading")}</h3>
              <span className="text-[11px] text-zinc-500">{pvs.length}</span>
              <span className="text-[10px] text-zinc-600">{t("kubernetes.monitor.pvs.clusterScoped")}</span>
            </div>
            <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                    <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colCapacity")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colAccess")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pvs.colReclaim")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colStatus")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pvcs.colClass")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.pvs.colClaim")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                    <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {pvsProg.visible.map((v) => (
                    <tr
                      key={v.name}
                      className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                    >
                      <td className="px-3 py-2 font-mono text-zinc-200">{v.name}</td>
                      <td className="px-3 py-2 font-mono text-zinc-300">{v.capacity || "—"}</td>
                      <td className="px-3 py-2 text-zinc-500">{v.accessModes}</td>
                      <td className="px-3 py-2 text-zinc-400">{v.reclaimPolicy}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                            v.status === "Bound"
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : v.status === "Available"
                                ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
                                : "border-zinc-700 text-zinc-400"
                          }`}
                        >
                          {v.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-zinc-500">{v.storageClass || "—"}</td>
                      <td className="px-3 py-2 font-mono text-zinc-400">{v.claim || "—"}</td>
                      <td className="px-3 py-2 text-zinc-500">
                        {v.created ? formatRelativeTime(v.created) : "-"}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.workloads.viewYaml")}
                            aria-label={t("kubernetes.monitor.pvs.viewYamlAria")}
                            onClick={() => openResourceView("persistentvolume", null, v.name)}
                            className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                          >
                            <FileCode2 className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title={t("kubernetes.monitor.pvs.deleteTitle")}
                            aria-label={t("kubernetes.monitor.pvs.deleteAria")}
                            onClick={() =>
                              handleDeleteResource("persistentvolume", null, v.name, "PersistentVolume")
                            }
                            className="h-6 w-6 text-zinc-400 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {pvs.length === 0 && (
                    <tr>
                      <td colSpan={9} className="px-3 py-8 text-center text-zinc-500">
                        {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.pvs.empty")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {pvsProg.hasMore && <div ref={pvsProg.sentinelRef} className="h-4" aria-hidden="true" />}
            </div>
          </div>
          </div>
        )}

        {/* ============ NAMESPACES ============ */}
        {tab === "namespaces" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-zinc-500">
                {t("kubernetes.monitor.namespaces.count", { count: namespaceList.length })}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleCreateNamespace()}
                className="ml-auto gap-1.5"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("kubernetes.monitor.namespaces.create")}
              </Button>
            </div>
            <div className="overflow-x-auto rounded-none border border-zinc-800/80 select-text">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                    <th className="px-3 py-2">{t("kubernetes.monitor.workloads.colName")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colStatus")}</th>
                    <th className="px-3 py-2">{t("kubernetes.monitor.nodes.colAge")}</th>
                    <th className="px-3 py-2 text-right">{t("kubernetes.monitor.nodes.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {namespacesProg.visible.map((n) => {
                    const system = ["default", "kube-system", "kube-public", "kube-node-lease"].includes(
                      n.name
                    );
                    return (
                      <tr
                        key={n.name}
                        className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20"
                      >
                        <td className="px-3 py-2 font-mono text-zinc-200">{n.name}</td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex rounded-none border px-1.5 py-0.5 text-[10px] ${
                              n.status === "Active"
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                            }`}
                          >
                            {translateStatus(n.status)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-zinc-500">
                          {n.created ? formatRelativeTime(n.created) : "-"}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center justify-end gap-1">
                            {system && (
                              <span className="mr-1 text-[10px] text-zinc-600">
                                {t("kubernetes.monitor.namespaces.systemBadge")}
                              </span>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              title={t("kubernetes.monitor.workloads.viewYaml")}
                              aria-label={t("kubernetes.monitor.namespaces.viewYamlAria")}
                              onClick={() => openResourceView("namespace", null, n.name)}
                              className="h-6 w-6 text-zinc-400 hover:text-sky-300"
                            >
                              <FileCode2 className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title={
                                system
                                  ? t("kubernetes.monitor.namespaces.systemProtectedTitle")
                                  : t("kubernetes.monitor.namespaces.deleteTitle")
                              }
                              aria-label={t("kubernetes.monitor.namespaces.deleteTitle")}
                              disabled={system}
                              onClick={() => void handleDeleteNamespace(n)}
                              className="h-6 w-6 text-zinc-400 hover:text-rose-400 disabled:opacity-30"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {namespaceList.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-3 py-8 text-center text-zinc-500">
                        {monitorError ? t("kubernetes.monitor.unreachable") : t("kubernetes.monitor.namespaces.empty")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {namespacesProg.hasMore && <div ref={namespacesProg.sentinelRef} className="h-4" aria-hidden="true" />}
            </div>
          </div>
        )}
      </div>

      {/* Pod logs modal */}
      <ModalShell
        open={logsFor !== null}
        onClose={() => setLogsFor(null)}
        ariaLabel={
          logsFor
            ? t("kubernetes.monitor.logsModal.aria", {
                prefix: logsFor.workloadKind ? `${logsFor.workloadKind}/` : "",
                ns: logsFor.ns,
                name: logsFor.name,
              })
            : t("kubernetes.monitor.logsModal.defaultAria")
        }
        className="flex w-[80vw] h-[90vh] flex-col rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {logsFor && (
          <>
            <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
              <FileText className="h-4 w-4 text-zinc-400" />
              <span className="text-sm font-semibold text-white">
                {logsFor.workloadKind ? `${logsFor.workloadKind}/` : ""}
                {logsFor.ns}/{logsFor.name}
              </span>
              <span className="text-[11px] text-zinc-500">{t("kubernetes.monitor.logsModal.subtitle")}</span>
              <div className="ml-auto flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("kubernetes.monitor.logsModal.reload")}
                  onClick={() =>
                    loadLogs(logsFor.ns, logsFor.name, 300, logsFor.workloadKind)
                  }
                  className="h-7 w-7 rounded-none text-zinc-400 hover:text-white"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? "animate-spin" : ""}`} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("kubernetes.monitor.logsModal.copy")}
                  onClick={() => navigator.clipboard.writeText(logsText).catch(() => {})}
                  className="h-7 w-7 rounded-none text-zinc-400 hover:text-white"
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("common.app.close")}
                  onClick={() => setLogsFor(null)}
                  className="h-7 w-7 rounded-none text-zinc-400 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
            <div className="flex-1 overflow-auto bg-zinc-950/60 px-4 py-3 select-text">
              {logsLoading ? (
                <p className="text-xs text-zinc-500">{t("kubernetes.monitor.logsModal.loading")}</p>
              ) : logsError ? (
                <p className="text-xs text-rose-400">{logsError}</p>
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-zinc-300 select-text">
                  {logsText || t("kubernetes.monitor.logsModal.empty")}
                </pre>
              )}
            </div>
          </>
        )}
      </ModalShell>

      {/* Resource YAML modal */}
      <ModalShell
        open={yamlFor !== null}
        onClose={() => setYamlFor(null)}
        ariaLabel={
          yamlFor
            ? t("kubernetes.monitor.yamlModal.aria", { kind: yamlFor.kind, name: yamlFor.name })
            : t("kubernetes.monitor.yamlModal.defaultAria")
        }
        className="w-[80vw] h-[90vh] flex flex-col rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {yamlFor && (
          <>
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">
                  {yamlFor.kind} · {yamlFor.name}
                </p>
                <p className="text-[11px] text-zinc-500">
                  {yamlFor.ns ? `namespace ${yamlFor.ns}` : t("kubernetes.monitor.pvs.clusterScoped")}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  title={t("kubernetes.monitor.yamlModal.editTitle")}
                  disabled={!yamlText || yamlLoading}
                  onClick={() =>
                    setApplyFor({
                      tab: "yaml",
                      yaml: stripServerFields(yamlText),
                      title: t("kubernetes.monitor.yamlModal.editWindowTitle", {
                        kind: yamlFor.kind,
                        name: yamlFor.name,
                      }),
                    })
                  }
                  className="mr-1 h-7 rounded-none px-2.5 text-[11px]"
                >
                  {t("common.app.edit")}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("kubernetes.monitor.yamlModal.copy")}
                  aria-label={t("kubernetes.monitor.yamlModal.copy")}
                  disabled={!yamlText}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(yamlText);
                      toast.success(t("kubernetes.monitor.yamlModal.copied"));
                    } catch (e) {
                      toast.error(t("kubernetes.page.copyFailed"), String(e));
                    }
                  }}
                  className="h-7 w-7 rounded-none text-zinc-400"
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("common.app.close")}
                  aria-label={t("kubernetes.monitor.yamlModal.closeAria")}
                  onClick={() => setYamlFor(null)}
                  className="h-7 w-7 rounded-none text-zinc-400"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-auto px-4 py-3 select-text">
              {yamlLoading ? (
                <div className="flex items-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("kubernetes.monitor.yamlModal.loading")}
                </div>
              ) : yamlError ? (
                <p className="text-xs text-rose-400">{yamlError}</p>
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-zinc-300 select-text">
                  {yamlText}
                </pre>
              )}
            </div>
          </>
        )}
      </ModalShell>

      {/* Resource events modal */}
      <ModalShell
        open={eventsFor !== null}
        onClose={() => setEventsFor(null)}
        ariaLabel={
          eventsFor
            ? t("kubernetes.monitor.eventsModal.aria", { kind: eventsFor.kind, name: eventsFor.name })
            : t("kubernetes.monitor.eventsModal.defaultAria")
        }
        className="w-[80vw] h-[90vh] flex flex-col rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {eventsFor && (
          <>
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">
                  {t("kubernetes.monitor.eventsModal.heading", { kind: eventsFor.kind, name: eventsFor.name })}
                </p>
                <p className="text-[11px] text-zinc-500">
                  {eventsFor.ns ? `namespace ${eventsFor.ns}` : t("kubernetes.monitor.pvs.clusterScoped")}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("kubernetes.monitor.eventsModal.copy")}
                  aria-label={t("kubernetes.monitor.eventsModal.copy")}
                  disabled={eventsList.length === 0}
                  onClick={async () => {
                    const text = eventsList
                      .map(
                        (e) =>
                          `[${e.type}] ${e.reason} on ${e.object}: ${e.message} (count: ${e.count})`
                      )
                      .join("\n");
                    try {
                      await navigator.clipboard.writeText(text);
                      toast.success(
                        t("kubernetes.monitor.eventsModal.copiedToast"),
                        t("kubernetes.monitor.eventsModal.copiedDesc", { count: eventsList.length })
                      );
                    } catch (err) {
                      toast.error(t("kubernetes.page.copyFailed"), String(err));
                    }
                  }}
                  className="h-7 w-7 rounded-none text-zinc-400"
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  title={t("common.app.close")}
                  aria-label={t("kubernetes.monitor.eventsModal.closeAria")}
                  onClick={() => setEventsFor(null)}
                  className="h-7 w-7 rounded-none text-zinc-400"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-auto select-text">
              {eventsLoading ? (
                <div className="flex items-center gap-2 px-4 py-3 text-xs text-zinc-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("kubernetes.monitor.eventsModal.loading")}
                </div>
              ) : eventsError ? (
                <p className="px-4 py-3 text-xs text-rose-400">{eventsError}</p>
              ) : eventsList.length === 0 ? (
                <p className="px-4 py-6 text-center text-xs text-zinc-500">
                  {t("kubernetes.monitor.eventsModal.empty")}
                </p>
              ) : (
                <>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-zinc-800 bg-zinc-900/80 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colType")}</th>
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colReason")}</th>
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colObject")}</th>
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colMessage")}</th>
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colCount")}</th>
                      <th className="px-3 py-2 font-medium">{t("kubernetes.monitor.events.colLastSeen")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {modalEventsProg.visible.map((ev, i) => (
                      <tr key={i} className="hover:bg-zinc-800/30">
                        <td className="px-3 py-2">
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded-none border ${
                              ev.type === "Warning"
                                ? "bg-rose-500/10 text-rose-300 border-rose-500/30"
                                : "bg-zinc-800 text-zinc-400 border-zinc-700"
                            }`}
                          >
                            {ev.type === "Warning"
                              ? t("kubernetes.monitor.events.typeWarning")
                              : ev.type === "Normal"
                                ? t("kubernetes.monitor.events.typeNormal")
                                : ev.type}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-mono text-zinc-300">{ev.reason}</td>
                        <td className="px-3 py-2 font-mono text-zinc-500">{ev.object}</td>
                        <td
                          className="px-3 py-2 text-zinc-400 max-w-md truncate"
                          title={ev.message}
                        >
                          {ev.message}
                        </td>
                        <td className="px-3 py-2 font-mono text-zinc-400">{ev.count}</td>
                        <td className="px-3 py-2 text-zinc-500">
                          {ev.lastTimestamp ? formatRelativeTime(ev.lastTimestamp) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {modalEventsProg.hasMore && (
                  <div ref={modalEventsProg.sentinelRef} className="h-4" aria-hidden="true" />
                )}
                </>
              )}
            </div>
          </>
        )}
      </ModalShell>

      {/* YAML apply / quick deploy */}
      {applyFor && (
        <YamlApplyModal
          cluster={cluster}
          initialYaml={applyFor.yaml}
          initialTab={applyFor.tab}
          title={applyFor.title}
          onClose={() => setApplyFor(null)}
          onApplied={() => {
            slowRefresh();
            setYamlReload((n) => n + 1);
          }}
        />
      )}

      {/* Selector logs (all pods of a workload or a label selector) */}
      {selectorLogsFor && (
        <SelectorLogsModal
          cluster={cluster}
          namespace={selectorLogsFor.ns}
          selector={selectorLogsFor.selector}
          workloadKind={selectorLogsFor.workloadKind}
          workloadName={selectorLogsFor.workloadName}
          title={selectorLogsFor.title}
          onClose={() => setSelectorLogsFor(null)}
        />
      )}

      {kubeShellOpen && (
        <KubeShellModal cluster={cluster} onClose={() => setKubeShellOpen(false)} />
      )}

      {/* Pod terminal modal */}
      <ModalShell
        open={terminalFor !== null}
        onClose={() => setTerminalFor(null)}
        ariaLabel={
          terminalFor
            ? t("kubernetes.monitor.terminalModal.aria", { name: terminalFor.name })
            : t("kubernetes.monitor.terminalModal.defaultAria")
        }
        className="w-[80vw] h-[90vh] flex flex-col rounded-none border border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {terminalFor && (
          <>
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">
                  {t("kubernetes.monitor.terminalModal.heading", { name: terminalFor.name })}
                </p>
                <p className="text-[11px] text-zinc-500">
                  {cluster} · namespace {terminalFor.ns} ·{" "}
                  {terminalFor.mode === "debug"
                    ? t("kubernetes.monitor.terminalModal.debugContainer")
                    : terminalFor.shell}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon"
                title={t("kubernetes.monitor.terminalModal.close")}
                aria-label={t("kubernetes.monitor.terminalModal.close")}
                onClick={() => setTerminalFor(null)}
                className="h-7 w-7 rounded-none text-zinc-400"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 min-h-0">
              <InteractiveTerminal
                containerId={`${cluster}-control-plane`}
                cmd={
                  terminalFor.mode === "debug"
                    ? [
                        // Ephemeral busybox container for images with no shell.
                        "kubectl",
                        "--kubeconfig=/etc/kubernetes/admin.conf",
                        "debug",
                        "-it",
                        terminalFor.name,
                        "-n",
                        terminalFor.ns,
                        "--image=busybox:1.36",
                        "--",
                        "/bin/sh",
                      ]
                    : [
                        "kubectl",
                        "--kubeconfig=/etc/kubernetes/admin.conf",
                        "exec",
                        "-n",
                        terminalFor.ns,
                        terminalFor.name,
                        "-i",
                        "-t",
                        "--",
                        terminalFor.shell,
                      ]
                }
              />
            </div>
          </>
        )}
      </ModalShell>

      {/* Scale modal */}
      <ModalShell
        open={scaleFor !== null}
        onClose={() => setScaleFor(null)}
        busy={
          !!scaleFor &&
          workloadOps.has(workloadKey(scaleFor.kind, scaleFor.ns, scaleFor.name))
        }
        ariaLabel={
          scaleFor
            ? t("kubernetes.monitor.scaleModal.aria", { kind: scaleFor.kind, name: scaleFor.name })
            : t("kubernetes.monitor.scaleModal.defaultAria")
        }
        className="w-full max-w-sm rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {scaleFor && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleScaleSubmit();
            }}
          >
            <div className="border-b border-zinc-800 px-4 py-3">
              <span className="text-sm font-semibold text-white">
                {t("kubernetes.monitor.scaleModal.title", { kind: scaleFor.kind, name: scaleFor.name })}
              </span>
              <p className="text-[11px] text-zinc-500 mt-0.5">
                {t("kubernetes.monitor.scaleModal.subtitle", { ns: scaleFor.ns, count: scaleFor.current })}
              </p>
            </div>
            <div className="px-4 py-4">
              <label htmlFor="scale-replicas-input" className="block text-xs text-zinc-400 mb-1">
                {t("kubernetes.monitor.scaleModal.replicas")}
              </label>
              <input
                id="scale-replicas-input"
                type="text"
                inputMode="numeric"
                value={scaleValue}
                disabled={workloadOps.has(workloadKey(scaleFor.kind, scaleFor.ns, scaleFor.name))}
                onChange={(e) => setScaleValue(e.target.value)}
                className="h-9 w-full px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                autoFocus
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
              <Button
                variant="ghost"
                size="sm"
                className="rounded-none"
                disabled={workloadOps.has(workloadKey(scaleFor.kind, scaleFor.ns, scaleFor.name))}
                onClick={() => setScaleFor(null)}
              >
                {t("common.app.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                className="rounded-none"
                disabled={
                  scaleValue.trim() === "" ||
                  !Number.isInteger(Number(scaleValue)) ||
                  Number(scaleValue) < 0 ||
                  workloadOps.has(workloadKey(scaleFor.kind, scaleFor.ns, scaleFor.name))
                }
              >
                {t("kubernetes.monitor.scaleModal.submit")}
              </Button>
            </div>
          </form>
        )}
      </ModalShell>

      {/* Port-forward dialog for a service or pod port */}
      {forwardFor && (
        <PortForwardDialog
          cluster={cluster}
          namespace={forwardFor.ns}
          kind={forwardFor.kind}
          name={forwardFor.name}
          remotePort={forwardFor.port}
          onClose={() => setForwardFor(null)}
          onStarted={() => setForwardFor(null)}
        />
      )}

      {/* Footer: manual refresh */}
      <div className="flex items-center justify-end gap-2 border-t border-zinc-800/80 px-5 py-2.5">
        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 rounded-none text-xs text-zinc-400 hover:text-white"
          onClick={refreshNow}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("kubernetes.monitor.refreshNow")}
        </Button>
      </div>
    </section>
  );
};
