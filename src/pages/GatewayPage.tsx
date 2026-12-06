import React, { useState, useEffect, useMemo } from "react";
import { setGatewayRoutes, useContainerStore } from "../lib/containerStore";
import { findMappedContainer, mappedTargetDrift } from "../lib/gatewayDrift";
import { useTranslation } from "../i18n";
import {
  Globe,
  ShieldCheck,
  ShieldAlert,
  Power,
  Plus,
  Trash2,
  ExternalLink,
  Edit2,
  FileText,
  Server,
  CheckCircle2,
  AlertTriangle,
  Info,
  RefreshCw,
  Settings,
  Box,
  Compass,
  Eraser,
} from "lucide-react";
import { HostsManagerModal } from "../components/gateway/HostsManagerModal";
import { api, disposeListener, events, openExternalUrl } from "../lib/api";
import { useToast } from "../components/ui/Toast";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { SkeletonList } from "../components/ui/Skeleton";
import { SortControl } from "../components/ui/SortControl";
import { useListSort } from "../hooks/useListSort";
import { sortItems } from "../lib/listSort";
import type {
  CaddyInstallStatus,
  GatewayRoute,
  HostsSyncStatus,
  ContainerItem,
  DaemonState,
} from "../types";

const ROUTE_SORT_KEYS = ["domain", "type", "container", "status", "target"] as const;
/** Stable empty list: a fresh [] per render keeps store consumers stable. */
const NO_CONTAINERS: ContainerItem[] = [];

const buildRouteUrl = (
  domain: string,
  path: string | null | undefined,
  httpsPort?: number
): string => {
  const clean = domain.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const slash = clean.indexOf("/");
  const host = slash === -1 ? clean : clean.slice(0, slash);
  const domainPath = slash === -1 ? "" : clean.slice(slash);
  const portSuffix = httpsPort && httpsPort !== 443 ? `:${httpsPort}` : "";
  const rawPath = path?.trim() ? path.trim() : domainPath;
  const effectivePath = rawPath && !rawPath.startsWith("/") ? `/${rawPath}` : rawPath;
  return `https://${host}${portSuffix}${effectivePath}`;
};
interface GatewayPageProps {
  daemonState: DaemonState;
}

export const GatewayPage: React.FC<GatewayPageProps> = ({ daemonState }) => {
  const { t } = useTranslation();
  const toast = useToast();
  const routeSortOptions = useMemo(
    () => [
      { key: "domain" as const, label: t("gateway.sort.domain") },
      { key: "type" as const, label: t("gateway.sort.type") },
      { key: "container" as const, label: t("gateway.sort.container") },
      { key: "status" as const, label: t("gateway.sort.status") },
      { key: "target" as const, label: t("gateway.sort.target") },
    ],
    [t]
  );
  const [status, setStatus] = useState<CaddyInstallStatus | null>(null);
  const [routes, setRoutes] = useState<GatewayRoute[]>([]);
  const [hostsSync, setHostsSync] = useState<HostsSyncStatus | null>(null);
  const [isLocalEndpoint, setIsLocalEndpoint] = useState(false);
  // Live from the shared store: a fetched-once copy kept showing a container
  // as running (or stopped) until the page was reopened.
  const containerStore = useContainerStore();
  const allContainers: ContainerItem[] =
    isLocalEndpoint && daemonState === "Running" ? containerStore.containers : NO_CONTAINERS;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Route id → upstream answered a TCP connect on the last probe. */
  const [upstreamUp, setUpstreamUp] = useState<Record<string, boolean>>({});
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<"freeland" | "mapped">("mapped");
  const [isHostsManagerOpen, setIsHostsManagerOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<GatewayRoute | null>(null);
  const [formSubdomain, setFormSubdomain] = useState("");
  const [formSuffix, setFormSuffix] = useState(".localhost");
  const [formCustomSuffix, setFormCustomSuffix] = useState("");
  const [formTarget, setFormTarget] = useState("");
  const [formPath, setFormPath] = useState("");
  const [formStripPrefix, setFormStripPrefix] = useState(false);
  const [formContainerName, setFormContainerName] = useState("");
  const [formGroupName, setFormGroupName] = useState("");
  const [formNote, setFormNote] = useState("");

  // Helper to parse domain into subdomain and suffix
  const parseDomain = (domain: string) => {
    let clean = domain.trim();
    if (clean.startsWith("http://")) clean = clean.substring(7);
    if (clean.startsWith("https://")) clean = clean.substring(8);

    if (clean.endsWith(".localhost")) {
      return { sub: clean.replace(/\.localhost$/, ""), suff: ".localhost", custom: "" };
    } else if (clean.endsWith(".local")) {
      return { sub: clean.replace(/\.local$/, ""), suff: ".local", custom: "" };
    } else if (clean.endsWith(".internal")) {
      return { sub: clean.replace(/\.internal$/, ""), suff: ".internal", custom: "" };
    } else if (clean.endsWith(".dev")) {
      return { sub: clean.replace(/\.dev$/, ""), suff: ".dev", custom: "" };
    } else {
      const dot = clean.indexOf(".");
      if (dot > 0) {
        return { sub: clean.slice(0, dot), suff: "custom", custom: clean.slice(dot) };
      }
      return { sub: clean, suff: "custom", custom: "" };
    }
  };

  const getFullDomain = () => {
    const sub = formSubdomain.trim().replace(/^\.+|\.+$/g, "");
    if (!sub) return "";
    if (formSuffix === "custom") {
      const cust = formCustomSuffix.trim();
      if (!cust) return sub;
      return `${sub}${cust.startsWith(".") ? cust : `.${cust}`}`;
    }
    return `${sub}${formSuffix}`;
  };

  const fetchData = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const [st, r, hs, ep] = await Promise.all([
        api.getGatewayStatus(),
        api.listGatewayRoutes(),
        api.checkHostsSync(),
        api.getActiveEndpoint().catch(() => null),
      ]);
      setStatus(st);
      setRoutes(r);
      setHostsSync(hs);
      setIsLocalEndpoint(!ep || ep.kind === "local");
    } catch (err) {
      const msg = String(err);
      setLoadError(msg);
      toast.error(t("gateway.loadError.toastTitle"), msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [daemonState]);

  // The backend sweeper removes routes of deleted containers while the
  // auto-clear toggle is on; mirror its result here.
  useEffect(() => {
    const unlistenPruned = disposeListener(
      events.onGatewayRoutesPruned((p) => {
        setRoutes(p.routes);
        setGatewayRoutes(p.routes);
        const domains = p.removed.map((r) => r.domain).join(", ");
        toast.info(
          t("gateway.orphans.prunedTitle"),
          p.removed.length === 1
            ? t("gateway.orphans.prunedBodyOne", { domains })
            : t("gateway.orphans.prunedBodyMany", { count: p.removed.length, domains })
        );
        api.checkHostsSync().then(setHostsSync).catch(() => {});
      })
    );
    const unlistenEndpoint = disposeListener(
      events.onEndpointChanged(() => {
        api
          .getActiveEndpoint()
          .then((ep) => setIsLocalEndpoint(!ep || ep.kind === "local"))
          .catch(() => setIsLocalEndpoint(false));
      })
    );
    return () => {
      unlistenPruned();
      unlistenEndpoint();
    };
  }, []);

  /**
   * Mapped routes whose container no longer exists (deleted, not stopped).
   * Only claimed once the container list is known: an empty list while the
   * engine starts would mark every route.
   */
  const [routeSort, setRouteSort] = useListSort("gatewayRoutes", ROUTE_SORT_KEYS, {
    key: "domain",
    dir: "asc",
  });
  const sortedRoutes = sortItems(
    routes,
    {
      domain: (r) => r.domain,
      type: (r) => (r.container_name?.trim() ? "mapped" : "freeland"),
      container: (r) => r.container_name?.trim() || r.group_name?.trim() || "",
      // Live first: enabled and its container running, then idle, then off.
      status: (r) => {
        if (!r.enabled) return 2;
        if (!r.container_name?.trim() || !isLocalEndpoint) return 0;
        return findMappedContainer(r, allContainers)?.state === "running" ? 0 : 1;
      },
      target: (r) => r.target,
    },
    routeSort,
    (r) => `${r.domain}${r.path ?? ""}`
  );

  const orphanRoutes =
    isLocalEndpoint && daemonState === "Running" && allContainers.length > 0
      ? routes.filter((r) => r.container_name?.trim() && !findMappedContainer(r, allContainers))
      : [];

  // Probe every enabled route's upstream while the gateway runs, so a route
  // that would answer 502 is visible here instead of only in the browser.
  const gatewayRunning = Boolean(status?.running);
  useEffect(() => {
    if (!gatewayRunning) {
      setUpstreamUp({});
      return;
    }
    let cancelled = false;
    let inflight = false;
    const probe = async () => {
      if (inflight || document.hidden) return;
      inflight = true;
      try {
        const res = await api.probeGatewayUpstreams();
        if (!cancelled) setUpstreamUp(Object.fromEntries(res.map((p) => [p.id, p.reachable])));
      } catch {
        /* keep the last answer */
      } finally {
        inflight = false;
      }
    };
    void probe();
    const t = window.setInterval(probe, 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [gatewayRunning, routes]);

  /**
   * Saves a full route list. The backend persists before reloading Caddy, so
   * a reload failure still means the routes were saved: keep them in the UI
   * instead of showing the old list. Any other failure re-reads the truth.
   */
  const commitRoutes = async (updated: GatewayRoute[]): Promise<boolean> => {
    try {
      await api.saveGatewayRoutes(updated);
      setGatewayRoutes(updated);
      setRoutes(updated);
      return true;
    } catch (err) {
      const msg = String(err);
      if (msg.includes("Routes saved")) {
        setGatewayRoutes(updated);
        setRoutes(updated);
      } else {
        api.listGatewayRoutes().then(setRoutes).catch(() => {});
      }
      throw err;
    }
  };

  const handleFixTarget = async (route: GatewayRoute, target: string) => {
    const updated = routes.map((r) => (r.id === route.id ? { ...r, target } : r));
    try {
      await commitRoutes(updated);
      toast.success(t("gateway.fixTarget.successTitle"), t("gateway.fixTarget.successBody", { domain: route.domain, target }));
    } catch (err) {
      toast.error(t("gateway.fixTarget.errorTitle"), String(err));
    }
  };

  const handleToggleGateway = async () => {
    if (!status) return;
    try {
      setActionInProgress("toggle");
      const next = !status.running;
      await api.toggleGateway(next);
      toast.success(
        next ? t("gateway.toggle.startedTitle") : t("gateway.toggle.stoppedTitle"),
        next ? t("gateway.toggle.startedBody") : t("gateway.toggle.stoppedBody")
      );
      await fetchData();
    } catch (err) {
      toast.error(t("gateway.toggle.errorTitle"), String(err));
    } finally {
      setActionInProgress(null);
    }
  };

  const handleTrustCa = async () => {
    try {
      setActionInProgress("trust");
      await api.trustGatewayCa();
      toast.success(t("gateway.trustCa.successTitle"), t("gateway.trustCa.successBody"));
      await fetchData();
    } catch (err) {
      toast.error(t("gateway.trustCa.errorTitle"), String(err));
    } finally {
      setActionInProgress(null);
    }
  };

  const handleSyncHosts = async () => {
    try {
      setActionInProgress("hosts");
      await api.syncHostsFile();
      toast.success(t("gateway.syncHosts.successTitle"), t("gateway.syncHosts.successBody"));
      await fetchData();
    } catch (err) {
      toast.error(t("gateway.syncHosts.errorTitle"), String(err));
    } finally {
      setActionInProgress(null);
    }
  };

  const handleToggleAutoClear = async () => {
    if (!status) return;
    const next = !status.auto_clear_orphans;
    try {
      await api.setGatewayAutoClearOrphans(next);
      setStatus({ ...status, auto_clear_orphans: next });
      toast.info(
        t("gateway.autoClear.toastTitle"),
        next
          ? t("gateway.autoClear.enabledBody")
          : t("gateway.autoClear.disabledBody")
      );
    } catch (err) {
      toast.error(t("gateway.autoClear.errorTitle"), String(err));
    }
  };

  const handleClearOrphans = async () => {
    try {
      setActionInProgress("orphans");
      const res = await api.clearOrphanGatewayRoutes();
      setRoutes(res.routes);
      setGatewayRoutes(res.routes);
      toast.success(
        t("gateway.orphans.clearedTitle"),
        res.removed.length
          ? t("gateway.orphans.clearedRemoved", { domains: res.removed.map((r) => r.domain).join(", ") })
          : t("gateway.orphans.clearedNone")
      );
      api.checkHostsSync().then(setHostsSync).catch(() => {});
    } catch (err) {
      toast.error(t("gateway.orphans.errorTitle"), String(err));
    } finally {
      setActionInProgress(null);
    }
  };

  const handleToggleAutoStart = async () => {
    if (!status) return;
    try {
      const next = !status.auto_start;
      await api.setGatewayAutoStart(next);
      setStatus({ ...status, auto_start: next });
      toast.info(
        t("gateway.autoStart.toastTitle"),
        next ? t("gateway.autoStart.enabledBody") : t("gateway.autoStart.disabledBody")
      );
    } catch (err) {
      toast.error(t("gateway.autoStart.errorTitle"), String(err));
    }
  };

  const handleToggleRoute = async (routeId: string) => {
    const updated = routes.map((r) =>
      r.id === routeId ? { ...r, enabled: !r.enabled } : r
    );
    try {
      await commitRoutes(updated);
      toast.info(t("gateway.route.updatedTitle"), t("gateway.route.updatedBody"));
    } catch (err) {
      toast.error(t("gateway.route.updateErrorTitle"), String(err));
    }
  };

  const handleDeleteRoute = async (routeId: string) => {
    const updated = routes.filter((r) => r.id !== routeId);
    try {
      await commitRoutes(updated);
      toast.success(t("gateway.route.deletedTitle"), t("gateway.route.deletedBody"));
      // Auto check hosts sync after deletion
      const hs = await api.checkHostsSync();
      setHostsSync(hs);
    } catch (err) {
      toast.error(t("gateway.route.deleteErrorTitle"), String(err));
    }
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalDomain = getFullDomain();
    if (!finalDomain || !formTarget.trim()) {
      toast.error(t("gateway.route.validationTitle"), t("gateway.route.validationBody"));
      return;
    }

    let cleanDomain = finalDomain.toLowerCase();
    if (cleanDomain.startsWith("http://")) cleanDomain = cleanDomain.substring(7);
    if (cleanDomain.startsWith("https://")) cleanDomain = cleanDomain.substring(8);

    let cleanTarget = formTarget.trim();
    if (cleanTarget.startsWith("http://")) cleanTarget = cleanTarget.substring(7);
    if (cleanTarget.startsWith("https://")) cleanTarget = cleanTarget.substring(8);

    const newRoute: GatewayRoute = {
      id: editingRoute ? editingRoute.id : `route-${Date.now()}`,
      domain: cleanDomain,
      target: cleanTarget,
      path: formPath.trim() ? formPath.trim() : null,
      strip_prefix: formStripPrefix,
      container_name: modalMode === "mapped" ? (formContainerName.trim() || null) : null,
      group_name: modalMode === "mapped" ? (formGroupName.trim() || null) : null,
      note: modalMode === "freeland" ? (formNote.trim() || null) : (editingRoute?.note ?? null),
      enabled: editingRoute ? editingRoute.enabled : true,
      auto_detected: editingRoute ? editingRoute.auto_detected : false,
    };

    let updated: GatewayRoute[];
    if (editingRoute) {
      updated = routes.map((r) => (r.id === editingRoute.id ? newRoute : r));
    } else {
      updated = [...routes, newRoute];
    }

    try {
      await commitRoutes(updated);
      setIsModalOpen(false);
      setEditingRoute(null);
      toast.success(t("gateway.route.savedTitle"), t("gateway.route.savedBody", { domain: cleanDomain }));
      const hs = await api.checkHostsSync();
      setHostsSync(hs);
    } catch (err) {
      toast.error(t("gateway.route.saveErrorTitle"), String(err));
    }
  };

  // Collect open published container ports from allContainers (running only)
  const openContainerPorts: Array<{
    container: ContainerItem;
    hostPort: number;
    containerPort: number;
  }> = [];

  allContainers.forEach((c) => {
    if (c.state === "running" && c.published_ports) {
      c.published_ports.forEach((p) => {
        if (p.host_port) {
          openContainerPorts.push({
            container: c,
            hostPort: p.host_port,
            containerPort: p.container_port,
          });
        }
      });
    }
  });

  return (
    <div className="h-full overflow-y-auto px-6 py-6 space-y-6 text-zinc-100">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-800/80 pb-5">
        <div>
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-none bg-violet-500/10 border border-violet-500/20 text-violet-400">
              <Globe className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-zinc-100 flex items-center gap-2">
                {t("gateway.title")}
                {status?.running && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-none text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                    {/* Static on purpose: an endless pulse repaints the webview every frame. */}
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    {t("gateway.activeBadge")}
                  </span>
                )}
              </h1>
              <p className="text-xs text-zinc-400 mt-0.5">
                {t("gateway.subtitle")}
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <Button
            variant="outline"
            size="sm"
            onClick={fetchData}
            disabled={loading}
            className="text-xs gap-1.5 border-zinc-800 bg-zinc-900/60 hover:bg-zinc-800 text-zinc-300"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            {t("common.app.refresh")}
          </Button>

          <Button
            size="sm"
            onClick={handleToggleGateway}
            disabled={!status?.installed || actionInProgress === "toggle"}
            title={
              !status?.installed
                ? t("gateway.installTooltip")
                : undefined
            }
            className={`text-xs gap-1.5 font-medium ${
              status?.running
                ? "bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/30"
                : "bg-emerald-600 hover:bg-emerald-500 text-white"
            }`}
          >
            <Power className="w-3.5 h-3.5" />
            {status?.running ? t("gateway.stopButton") : t("gateway.startButton")}
          </Button>
        </div>
      </div>

      {/* Top Status Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Gateway State Card */}
        <div className="p-4 rounded-none border border-zinc-800/80 bg-zinc-900/40 space-y-3">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span className="flex items-center gap-1.5 font-medium text-zinc-300">
              <Server className="w-4 h-4 text-violet-400" />
              {t("gateway.card.supervisorTitle")}
            </span>
            <span className="font-mono text-[11px] text-zinc-500">
              {status?.installed ? `v${status.version || status.latest}` : t("gateway.card.notInstalled")}
            </span>
          </div>

          <div className="flex items-baseline justify-between pt-1">
            <div className="text-sm font-medium">
              {!status?.installed ? (
                <span className="text-amber-400">{t("gateway.card.caddyNotInstalled")}</span>
              ) : status?.running ? (
                <span className="text-emerald-400">
                  {t("gateway.card.listening", { http: status?.http_port, https: status?.https_port })}
                </span>
              ) : (
                <span className="text-zinc-500">{t("gateway.card.inactive")}</span>
              )}
            </div>
            <span className="text-xs font-mono text-zinc-500">{t("gateway.card.adminLabel")}</span>
          </div>

          <div className="text-[11px] text-zinc-500 flex items-center justify-between border-t border-zinc-800/60 pt-2">
            <span className="flex items-center gap-1.5">
              <span>{status?.installed ? t("gateway.card.autoStartLabel") : t("gateway.card.installHint")}</span>
            </span>
            <button
              type="button"
              onClick={handleToggleAutoStart}
              disabled={!status?.installed}
              className={`px-2 py-0.5 rounded-none text-[10px] font-medium transition disabled:opacity-40 ${
                status?.auto_start
                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                  : "bg-zinc-800 text-zinc-400 border border-zinc-700"
              }`}
            >
              {status?.auto_start ? t("common.app.enabled") : t("common.app.disabled")}
            </button>
          </div>
        </div>

        {/* Local CA Trust Card */}
        <div className="p-4 rounded-none border border-zinc-800/80 bg-zinc-900/40 space-y-3">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span className="flex items-center gap-1.5 font-medium text-zinc-300">
              {status?.trusted ? (
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-amber-400" />
              )}
              {t("gateway.card.sslTitle")}
            </span>
            <span className="text-[11px] font-mono text-zinc-500">{t("gateway.card.internalCa")}</span>
          </div>

          <div className="flex items-center justify-between pt-1">
            <div className="text-xs">
              {status?.trusted ? (
                <span className="text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {t("gateway.card.caTrusted")}
                </span>
              ) : (
                <span className="text-amber-400 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" /> {t("gateway.card.caUntrusted")}
                </span>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleTrustCa}
              disabled={!status?.installed || actionInProgress === "trust"}
              className="text-xs h-7 px-2.5 border-zinc-700 bg-zinc-800/60 hover:bg-zinc-700 text-zinc-200"
            >
              {t("gateway.card.trustCaButton")}
            </Button>
          </div>

          <div className="text-[11px] text-zinc-500 border-t border-zinc-800/60 pt-2">
            {t("gateway.card.sslDesc")}
          </div>
        </div>

        {/* /etc/hosts Sync Card */}
        <div className="p-4 rounded-none border border-zinc-800/80 bg-zinc-900/40 space-y-3">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span className="flex items-center gap-1.5 font-medium text-zinc-300">
              <FileText className="w-4 h-4 text-sky-400" />
              {t("gateway.card.hostsTitle")}
            </span>
            <span className="text-[11px] font-mono text-zinc-500">{t("gateway.card.localDns")}</span>
          </div>

          <div className="flex items-center justify-between pt-1">
            <div className="text-xs">
              {hostsSync?.synced ? (
                <span className="text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {t("gateway.card.hostsSynced")}
                </span>
              ) : (
                <span className="text-amber-400 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {hostsSync?.managed_domains.length ? t("gateway.card.hostsSyncRequired") : t("gateway.card.hostsUpToDate")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={handleSyncHosts}
                disabled={actionInProgress === "hosts" || (hostsSync?.synced && hostsSync.managed_domains.length === 0)}
                className="text-xs h-7 px-2.5 border-zinc-700 bg-zinc-800/60 hover:bg-zinc-700 text-zinc-200"
              >
                {t("gateway.card.syncHostsButton")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsHostsManagerOpen(true)}
                className="text-xs h-7 px-2 border-zinc-700 bg-zinc-800/60 hover:bg-zinc-700 text-zinc-300"
                title={t("gateway.card.openHostsManagerTooltip")}
              >
                <Settings className="w-3 h-3" />
              </Button>
            </div>
          </div>

          <div className="text-[11px] text-zinc-500 border-t border-zinc-800/60 pt-2 flex items-center justify-between">
            <span>{hostsSync?.tampered ? t("gateway.card.hostsTampered") : t("gateway.card.hostsNative")}</span>
            <button
              type="button"
              onClick={() => setIsHostsManagerOpen(true)}
              className="text-sky-400 hover:underline"
            >
              {t("gateway.card.manageHostsLink")}
            </button>
          </div>
        </div>
      </div>

      {/* Virtual Domain Routes Table */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold tracking-tight text-zinc-200">
              {t("gateway.routes.title")}
            </h2>
            <p className="text-xs text-zinc-500">
              {t("gateway.routes.subtitle")}
            </p>
          </div>

          <div className="flex items-center gap-2">
          {routes.length > 1 && (
            <SortControl value={routeSort} options={routeSortOptions} onChange={setRouteSort} label={t("gateway.sort.label")} />
          )}
          {isLocalEndpoint && orphanRoutes.length > 0 && (
            <button
              type="button"
              onClick={handleClearOrphans}
              disabled={actionInProgress === "orphans"}
              title={
                orphanRoutes.length === 1
                  ? t("gateway.routes.clearOrphansTooltipOne", {
                      details: orphanRoutes.map((r) => `${r.domain} → ${r.container_name}`).join(", "),
                    })
                  : t("gateway.routes.clearOrphansTooltipMany", {
                      count: orphanRoutes.length,
                      details: orphanRoutes.map((r) => `${r.domain} → ${r.container_name}`).join(", "),
                    })
              }
              className="flex items-center gap-1.5 h-8 px-3 rounded-none border border-rose-500/30 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 text-xs font-medium transition disabled:opacity-50"
            >
              <Eraser className="w-3.5 h-3.5" />
              {t("gateway.routes.clearOrphansButton", { count: orphanRoutes.length })}
            </button>
          )}
          <button
            type="button"
            onClick={handleToggleAutoClear}
            disabled={!status || !isLocalEndpoint}
            title={
              !isLocalEndpoint
                ? t("gateway.routes.autoClearRemoteTooltip")
                : status?.auto_clear_orphans
                ? t("gateway.routes.autoClearOnTooltip")
                : t("gateway.routes.autoClearOffTooltip")
            }
            className={`flex items-center gap-2 h-8 px-3 rounded-none border text-xs font-medium transition disabled:opacity-50 ${
              status?.auto_clear_orphans
                ? "bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20"
                : "bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${status?.auto_clear_orphans ? "bg-amber-400" : "bg-zinc-600"}`}
            />
            {t("gateway.routes.autoClearButton")}
          </button>
          <Button
            size="sm"
            onClick={() => {
              setEditingRoute(null);
              setModalMode("mapped");
              setFormSubdomain("");
              setFormSuffix(".localhost");
              setFormCustomSuffix("");
              setFormTarget("");
              setFormPath("");
              setFormStripPrefix(false);
              setFormContainerName("");
              setFormGroupName("");
              setFormNote("");
              setIsModalOpen(true);
            }}
            className="text-xs gap-1.5 bg-zinc-100 hover:bg-white text-zinc-900 font-medium"
          >
            <Plus className="w-3.5 h-3.5" />
            {t("gateway.routes.addButton")}
          </Button>
          </div>
        </div>

        {loading && routes.length === 0 && <SkeletonList rows={3} actions={3} />}
        {loadError && routes.length === 0 && (
          <div className="p-4 border border-rose-500/30 bg-rose-500/10 rounded-none flex items-center justify-between gap-3 text-xs text-rose-300">
            <span className="truncate">{t("gateway.loadError.inline", { error: loadError })}</span>
            <Button variant="outline" size="sm" onClick={fetchData} className="shrink-0">
              {t("common.app.retry")}
            </Button>
          </div>
        )}
        {!loading && !loadError && routes.length === 0 ? (
          <div className="p-8 text-center rounded-none border border-dashed border-zinc-800 bg-zinc-900/20 space-y-2">
            <Globe className="w-8 h-8 text-zinc-600 mx-auto" />
            <div className="text-sm font-medium text-zinc-300">{t("gateway.routes.emptyTitle")}</div>
            <p className="text-xs text-zinc-500 max-w-sm mx-auto">
              {t("gateway.routes.emptyBodyPrefix")} <code className="text-violet-400">myapp.localhost</code> {t("common.app.or")} <code className="text-violet-400">api.local.dev</code> {t("gateway.routes.emptyBodySuffix")}
            </p>
          </div>
        ) : routes.length > 0 ? (
          <div className="rounded-none border border-zinc-800/80 bg-zinc-900/40 overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-950/60 border-b border-zinc-800/80 text-zinc-400 font-medium">
                <tr>
                  <th className="py-2.5 px-4 w-12">{t("gateway.routes.colStatus")}</th>
                  <th className="py-2.5 px-4">{t("gateway.routes.colType")}</th>
                  <th className="py-2.5 px-4">{t("gateway.routes.colDomainPath")}</th>
                  <th className="py-2.5 px-4">{t("gateway.routes.colTarget")}</th>
                  <th className="py-2.5 px-4">{t("gateway.routes.colContainerGroup")}</th>
                  <th className="py-2.5 px-4 text-right">{t("gateway.routes.colActions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60 text-zinc-300">
                {sortedRoutes.map((r) => {
                  const fullUrl = buildRouteUrl(r.domain, r.path, status?.https_port);
                  const isMapped = Boolean(r.container_name && r.container_name.trim().length > 0);

                  // Check local container status only when local endpoint is active
                  // so local routes are never compared against remote containers.
                  let containerRunning = false;
                  let targetContainer: ContainerItem | undefined;
                  if (isMapped && isLocalEndpoint) {
                    targetContainer = findMappedContainer(r, allContainers);
                    containerRunning = targetContainer?.state === "running";
                  }
                  const drift =
                    isMapped && isLocalEndpoint
                      ? mappedTargetDrift(r, targetContainer)
                      : { drifted: false, suggestion: null };
                  const reachable = r.enabled ? upstreamUp[r.id] : undefined;

                  const isInactive = isMapped && isLocalEndpoint && !containerRunning;

                  return (
                    <tr
                      key={r.id}
                      className={`transition ${
                        isInactive
                          ? "bg-zinc-950/40 text-zinc-500 opacity-60"
                          : "hover:bg-zinc-800/30 text-zinc-300"
                      }`}
                    >
                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => handleToggleRoute(r.id)}
                          className={`w-4 h-4 rounded-none border transition flex items-center justify-center ${
                            r.enabled
                              ? "bg-emerald-500/20 border-emerald-500 text-emerald-400"
                              : "border-zinc-700 bg-zinc-800 text-transparent"
                          }`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${r.enabled ? "bg-emerald-400" : "bg-transparent"}`} />
                        </button>
                      </td>
                      <td className="py-3 px-4">
                        {isMapped ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-none text-[10px] font-medium bg-violet-500/10 text-violet-300 border border-violet-500/25">
                            <Box className="w-3 h-3 text-violet-400" />
                            {t("gateway.routes.typeMapped")}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-none text-[10px] font-medium bg-amber-500/10 text-amber-300 border border-amber-500/25">
                            <Compass className="w-3 h-3 text-amber-400" />
                            {t("gateway.routes.typeFreeland")}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <span className={`font-medium ${isInactive ? "text-zinc-400" : "text-zinc-100"}`}>
                            {r.domain}
                          </span>
                          {r.path && (
                            <span className="px-1.5 py-0.5 rounded-none text-[10px] font-mono bg-zinc-800 border border-zinc-700 text-sky-300">
                              {r.path}
                              {r.strip_prefix ? t("gateway.routes.stripSuffix") : ""}
                            </span>
                          )}
                          {r.enabled && status?.running && !isInactive && (
                            <button
                              type="button"
                              onClick={() =>
                                openExternalUrl(fullUrl).catch((err) =>
                                  toast.error(t("gateway.route.openUrlError"), String(err))
                                )
                              }
                              className="text-zinc-500 hover:text-violet-400 transition"
                              title={t("gateway.routes.openUrlTooltip", { url: fullUrl })}
                              aria-label={t("gateway.routes.openUrlTooltip", { url: fullUrl })}
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-mono text-zinc-400">
                        <div className="flex flex-col gap-1">
                          <span className="inline-flex items-center gap-1.5">
                            {reachable !== undefined && (
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  reachable ? "bg-emerald-400" : "bg-rose-500"
                                }`}
                                title={
                                  reachable
                                    ? t("gateway.routes.upstreamAnswers")
                                    : t("gateway.routes.upstreamNotAnsweringTooltip")
                                }
                              />
                            )}
                            {r.target}
                          </span>
                          {drift.drifted && (
                            <span className="inline-flex items-center gap-1.5 font-sans text-[10px] text-amber-300">
                              <AlertTriangle className="w-3 h-3" />
                              {drift.suggestion
                                ? t("gateway.routes.driftPublishes", { port: drift.suggestion.split(":").pop() ?? "" })
                                : t("gateway.routes.driftNoLongerPublished")}
                              {drift.suggestion && (
                                <button
                                  type="button"
                                  onClick={() => handleFixTarget(r, drift.suggestion!)}
                                  className="px-1.5 py-0.5 rounded-none border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-200"
                                >
                                  {t("gateway.routes.fixButton")}
                                </button>
                              )}
                            </span>
                          )}
                          {!drift.drifted && reachable === false && (
                            <span className="font-sans text-[10px] text-rose-400">{t("gateway.routes.notAnswering502")}</span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex flex-col">
                          {isMapped ? (
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  !isLocalEndpoint
                                    ? "bg-zinc-500"
                                    : containerRunning
                                    ? "bg-emerald-400"
                                    : "bg-rose-500"
                                }`}
                              />
                              <span className={containerRunning ? "text-zinc-200" : "text-zinc-400"}>
                                {r.container_name}
                              </span>
                              {!isLocalEndpoint ? (
                                <span className="text-[10px] text-zinc-500 font-medium">
                                  {t("gateway.routes.localBadge")}
                                </span>
                              ) : (
                                !containerRunning && (
                                  <span className="text-[10px] text-rose-400 font-medium">
                                    ({targetContainer ? targetContainer.state : allContainers.length > 0 ? t("gateway.routes.deletedBadge") : t("gateway.routes.offlineBadge")})
                                  </span>
                                )
                              )}
                            </div>
                          ) : r.note ? (
                            <span className="text-zinc-300">{r.note}</span>
                          ) : (
                            <span className="text-zinc-500 italic">{t("gateway.routes.customTarget")}</span>
                          )}
                          {r.group_name && (
                            <span className="text-[10px] text-zinc-500 font-mono">
                              {t("gateway.routes.groupPrefix", { group: r.group_name })}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingRoute(r);
                              const parsed = parseDomain(r.domain);
                              setModalMode(r.container_name ? "mapped" : "freeland");
                              setFormSubdomain(parsed.sub);
                              setFormSuffix(parsed.suff);
                              setFormCustomSuffix(parsed.custom);
                              setFormTarget(r.target);
                              setFormPath(r.path || "");
                              setFormStripPrefix(r.strip_prefix || false);
                              setFormContainerName(r.container_name || "");
                              setFormGroupName(r.group_name || "");
                              setFormNote(r.note || "");
                              setIsModalOpen(true);
                            }}
                            className="p-1.5 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded-none transition"
                            title={t("gateway.routes.editTooltip")}
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteRoute(r.id)}
                            className="p-1.5 text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-none transition"
                            title={t("gateway.routes.deleteTooltip")}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      {/* Information Callout */}
      <div className="p-4 rounded-none border border-zinc-800/80 bg-zinc-900/30 flex items-start gap-3 text-xs text-zinc-400">
        <Info className="w-4 h-4 text-violet-400 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-medium text-zinc-300">{t("gateway.callout.title")}</div>
          <p>
            {t("gateway.callout.p1a")} <code className="text-zinc-300 font-mono">.localhost</code> {t("gateway.callout.p1b")} <code className="text-violet-400 font-mono">api.localhost</code>{t("gateway.callout.p1c")} <code className="text-zinc-300 font-mono">/etc/hosts</code>{t("gateway.callout.p1d")}
          </p>
          <p>
            {t("gateway.callout.p2a")} <code className="text-violet-400 font-mono">myproject.local.dev</code>{t("gateway.callout.p2b")} <strong>{t("gateway.card.syncHostsButton")}</strong> {t("gateway.callout.p2c")} <code className="text-zinc-300 font-mono">/etc/hosts</code>.
          </p>
        </div>
      </div>

      {/* Add / Edit Route Modal */}
      <ModalShell
        open={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        ariaLabel={editingRoute ? t("gateway.modal.editTitle") : t("gateway.modal.newTitle")}
        className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-none shadow-2xl"
      >
        <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
            <Globe className="w-4 h-4 text-violet-400" />
            {editingRoute ? t("gateway.modal.editTitle") : t("gateway.modal.newTitle")}
          </h3>
          <button
            type="button"
            onClick={() => setIsModalOpen(false)}
            aria-label={t("common.app.close")}
            className="text-zinc-500 hover:text-zinc-300 text-sm"
          >
            &times;
          </button>
        </div>

        {/* Mode Switcher Tabs */}
        <div className="flex border-b border-zinc-800 bg-zinc-950/70 p-1 gap-1">
          <button
            type="button"
            disabled={!!editingRoute}
            onClick={() => setModalMode("mapped")}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-none transition flex items-center justify-center gap-2 ${
              modalMode === "mapped"
                ? "bg-zinc-800 text-violet-300 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            } ${editingRoute && modalMode !== "mapped" ? "opacity-30 cursor-not-allowed" : ""}`}
          >
            <Box className="w-3.5 h-3.5" />
            {t("gateway.modal.tabMapped")}
            {editingRoute && modalMode === "mapped" && (
              <span className="text-[10px] text-zinc-500 font-normal">{t("gateway.modal.locked")}</span>
            )}
          </button>
          <button
            type="button"
            disabled={!!editingRoute}
            onClick={() => {
              setModalMode("freeland");
              if (!editingRoute) {
                setFormContainerName("");
                setFormGroupName("");
              }
            }}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-none transition flex items-center justify-center gap-2 ${
              modalMode === "freeland"
                ? "bg-zinc-800 text-amber-300 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            } ${editingRoute && modalMode !== "freeland" ? "opacity-30 cursor-not-allowed" : ""}`}
          >
            <Compass className="w-3.5 h-3.5" />
            {t("gateway.modal.tabFreeland")}
            {editingRoute && modalMode === "freeland" && (
              <span className="text-[10px] text-zinc-500 font-normal">{t("gateway.modal.locked")}</span>
            )}
          </button>
        </div>

        <form onSubmit={handleSaveModal} className="p-4 space-y-4">
          {modalMode === "mapped" ? (
            <>
              {/* Active Container Port Picker */}
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.selectPortLabel")}
                </label>
                {openContainerPorts.length > 0 ? (
                  <select
                    className="w-full px-3 py-2 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-200 focus:outline-none focus:border-violet-500"
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      const [cId, hostPortStr] = val.split("|");
                      const c = allContainers.find((x) => x.id === cId);
                      if (!c) return;
                      const hp = parseInt(hostPortStr, 10);
                      setFormTarget(`127.0.0.1:${hp}`);
                      const safeName = c.name.replace(/^\//, "").toLowerCase().replace(/[^a-z0-9-]/g, "-");
                      setFormSubdomain(safeName);
                      setFormSuffix(".localhost");
                      setFormCustomSuffix("");
                      setFormContainerName(c.name.replace(/^\//, ""));
                      setFormGroupName(c.compose_project || "");
                    }}
                    defaultValue={
                      formContainerName && formTarget
                        ? openContainerPorts.find(
                            (p) =>
                              p.container.name.replace(/^\//, "") === formContainerName &&
                              `127.0.0.1:${p.hostPort}` === formTarget
                          )
                          ? `${openContainerPorts.find(
                              (p) =>
                                p.container.name.replace(/^\//, "") === formContainerName &&
                                `127.0.0.1:${p.hostPort}` === formTarget
                            )?.container.id}|${openContainerPorts.find(
                              (p) =>
                                p.container.name.replace(/^\//, "") === formContainerName &&
                                `127.0.0.1:${p.hostPort}` === formTarget
                            )?.hostPort}`
                          : ""
                        : ""
                    }
                  >
                    <option value="" disabled>{t("gateway.modal.selectPortPlaceholder")}</option>
                    {openContainerPorts.map((item, idx) => {
                      const cName = item.container.name.replace(/^\//, "");
                      return (
                        <option
                          key={`${item.container.id}-${item.hostPort}-${idx}`}
                          value={`${item.container.id}|${item.hostPort}`}
                        >
                          {cName} ({item.container.compose_project ? t("gateway.modal.composePrefix", { project: item.container.compose_project }) : t("gateway.modal.isolated")}) → :{item.hostPort}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <div className="p-3 rounded-none border border-zinc-800 bg-zinc-950/60 text-xs text-zinc-400 space-y-1">
                    <p className="text-amber-400 font-medium flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      {isLocalEndpoint
                        ? t("gateway.modal.noContainersTitle")
                        : t("gateway.modal.remoteActiveTitle")}
                    </p>
                    <p className="text-[11px] text-zinc-500">
                      {isLocalEndpoint
                        ? <>{t("gateway.modal.noContainersHintBefore")} <strong>{t("gateway.routes.typeFreeland")}</strong> {t("gateway.modal.noContainersHintAfter")}</>
                        : <>{t("gateway.modal.remoteActiveHintBefore")} <strong>{t("gateway.routes.typeFreeland")}</strong> {t("gateway.modal.remoteActiveHintAfter")}</>}
                    </p>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.domainLabel")}
                </label>
                <div className="flex items-center gap-2">
                  <div className="flex-1 relative">
                    <input
                      type="text"
                      required
                      placeholder={t("gateway.modal.subdomainMappedPlaceholder")}
                      value={formSubdomain}
                      onChange={(e) => setFormSubdomain(e.target.value)}
                      className="w-full px-3 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 font-mono focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    {[".localhost", ".local", ".internal", ".dev"].map((suff) => (
                      <button
                        key={suff}
                        type="button"
                        onClick={() => setFormSuffix(suff)}
                        className={`px-2 py-1 rounded-none text-xs font-mono transition-colors border ${
                          formSuffix === suff
                            ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                            : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {suff}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setFormSuffix("custom")}
                      className={`px-2 py-1 rounded-none text-xs font-mono transition-colors border ${
                        formSuffix === "custom"
                          ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                          : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {t("gateway.modal.customButton")}
                    </button>
                  </div>
                </div>

                {formSuffix === "custom" && (
                  <div className="flex items-center gap-2 pt-1.5">
                    <span className="text-[11px] text-zinc-400">{t("gateway.modal.customSuffixLabel")}</span>
                    <input
                      type="text"
                      placeholder={t("gateway.modal.customSuffixPlaceholder")}
                      value={formCustomSuffix}
                      onChange={(e) => setFormCustomSuffix(e.target.value)}
                      className="flex-1 h-7 px-2 rounded-none bg-zinc-950 border border-zinc-800 text-xs text-white font-mono focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between text-[11px] text-zinc-500 mt-1">
                  <span>{t("gateway.modal.fullDomain")} <code className="text-violet-300 font-mono font-medium">{getFullDomain() || "—"}</code></span>
                  <span>{formSuffix === ".localhost" ? t("gateway.modal.noHostsNeeded") : t("gateway.modal.requiresHostsSync")}</span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.targetLabel")}
                </label>
                <input
                  type="text"
                  required
                  placeholder={t("gateway.modal.targetMappedPlaceholder")}
                  value={formTarget}
                  onChange={(e) => setFormTarget(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 font-mono focus:outline-none focus:border-violet-500"
                />
              </div>
            </>
          ) : (
            <>
              {/* Freeland / Custom Route Mode */}
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.domainLabel")}
                </label>
                <div className="flex items-center gap-2">
                  <div className="flex-1 relative">
                    <input
                      type="text"
                      required
                      placeholder={t("gateway.modal.subdomainFreelandPlaceholder")}
                      value={formSubdomain}
                      onChange={(e) => setFormSubdomain(e.target.value)}
                      className="w-full px-3 py-1.5 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 font-mono focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    {[".localhost", ".local", ".internal", ".dev"].map((suff) => (
                      <button
                        key={suff}
                        type="button"
                        onClick={() => setFormSuffix(suff)}
                        className={`px-2 py-1 rounded-none text-xs font-mono transition-colors border ${
                          formSuffix === suff
                            ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                            : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {suff}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setFormSuffix("custom")}
                      className={`px-2 py-1 rounded-none text-xs font-mono transition-colors border ${
                        formSuffix === "custom"
                          ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                          : "bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {t("gateway.modal.customButton")}
                    </button>
                  </div>
                </div>

                {formSuffix === "custom" && (
                  <div className="flex items-center gap-2 pt-1.5">
                    <span className="text-[11px] text-zinc-400">{t("gateway.modal.customSuffixLabel")}</span>
                    <input
                      type="text"
                      placeholder={t("gateway.modal.customSuffixPlaceholder")}
                      value={formCustomSuffix}
                      onChange={(e) => setFormCustomSuffix(e.target.value)}
                      className="flex-1 h-7 px-2 rounded-none bg-zinc-950 border border-zinc-800 text-xs text-white font-mono focus:border-violet-500 focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between text-[11px] text-zinc-500 mt-1">
                  <span>{t("gateway.modal.fullDomain")} <code className="text-violet-300 font-mono font-medium">{getFullDomain() || "—"}</code></span>
                  <span>{formSuffix === ".localhost" ? t("gateway.modal.noHostsNeeded") : t("gateway.modal.requiresHostsSync")}</span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.targetLabel")}
                </label>
                <input
                  type="text"
                  required
                  placeholder={t("gateway.modal.targetFreelandPlaceholder")}
                  value={formTarget}
                  onChange={(e) => setFormTarget(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 font-mono focus:outline-none focus:border-violet-500"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  {t("gateway.modal.noteLabel")}
                </label>
                <input
                  type="text"
                  placeholder={t("gateway.modal.notePlaceholder")}
                  value={formNote}
                  onChange={(e) => setFormNote(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 focus:outline-none focus:border-violet-500"
                />
              </div>
            </>
          )}

          {/* Path Mapping & Strip Prefix Option */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-zinc-800/60">
            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1">
                {t("gateway.modal.pathPrefixLabel")}
              </label>
              <input
                type="text"
                placeholder={t("gateway.modal.pathPrefixPlaceholder")}
                value={formPath}
                onChange={(e) => setFormPath(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-zinc-950 border border-zinc-800 rounded-none text-zinc-100 font-mono focus:outline-none focus:border-violet-500"
              />
            </div>
            <div className="flex items-center pt-5">
              <label className="flex items-center gap-2 cursor-pointer text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={formStripPrefix}
                  onChange={(e) => setFormStripPrefix(e.target.checked)}
                  className="rounded-none border-zinc-700 bg-zinc-950 text-violet-600 focus:ring-0"
                />
                <span>{t("gateway.modal.stripPathLabel")}</span>
              </label>
            </div>
          </div>

          <div className="pt-2 flex items-center justify-end gap-2 border-t border-zinc-800/80">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsModalOpen(false)}
              className="text-xs border-zinc-800 text-zinc-400 hover:text-zinc-200"
            >
              {t("common.app.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="text-xs bg-violet-600 hover:bg-violet-500 text-white font-medium"
            >
              {editingRoute ? t("gateway.modal.saveChanges") : t("gateway.modal.createRoute")}
            </Button>
          </div>
        </form>
      </ModalShell>

      {/* Advanced /etc/hosts Manager Modal */}
      <HostsManagerModal
        isOpen={isHostsManagerOpen}
        onClose={() => setIsHostsManagerOpen(false)}
        onUpdated={fetchData}
      />
    </div>
  );
};
