import React from "react";
import { Power, RefreshCw, Sun, Moon } from "lucide-react";
import { useState, useEffect } from "react";
import { Button } from "../ui/Button";
import { StatusBadge } from "../ui/StatusBadge";
import { summarizeClusters } from "../../lib/clusterHealth";
import { useRunningContainersCount } from "../../lib/containerStore";
import { api } from "../../lib/api";
import { useTheme } from "../../lib/theme";
import { useTranslation } from "../../i18n";
import type { DaemonState, KindCluster } from "../../types";

interface HeaderProps {
  daemonState: DaemonState;
  onToggleEngine: () => void;
  isToggling?: boolean;
  onRefresh?: () => void;
  /** Opens the Containers page from the running containers badge. */
  onOpenContainers?: () => void;
  /** Opens the Kubernetes page from the cluster status badge. */
  onOpenClusters?: () => void;
}

export const Header = React.memo<HeaderProps>(function Header({
  daemonState,
  onToggleEngine,
  isToggling = false,
  onRefresh,
  onOpenContainers,
  onOpenClusters,
}) {
  const isRunning = daemonState === "Running";
  const stateStr = typeof daemonState === "string" ? daemonState : "Error";
  const { effective, setTheme } = useTheme();
  const { lang, setLanguage, t } = useTranslation();
  const isDark = effective === "dark";
  const [clusters, setClusters] = useState<KindCluster[]>([]);

  // Cluster status next to the daemon badge. Clusters can only change while
  // the engine is up, so the poll is idle otherwise.
  useEffect(() => {
    if (!isRunning) {
      setClusters([]);
      return;
    }
    let disposed = false;
    let inflight = false;
    const load = () => {
      // Hidden window: nobody reads the badge. A slow answer: skip the tick
      // instead of stacking another `kind get clusters` behind it.
      if (inflight || document.hidden) return;
      inflight = true;
      api
        .listKindClusters()
        .then((list) => {
          if (!disposed) {
            setClusters((prev) => {
              if (
                prev.length === list.length &&
                prev.every(
                  (c, i) =>
                    c.name === list[i]?.name &&
                    c.running === list[i]?.running &&
                    c.pod_count === list[i]?.pod_count &&
                    c.running_pod_count === list[i]?.running_pod_count &&
                    c.api_ready === list[i]?.api_ready
                )
              ) {
                return prev;
              }
              return list;
            });
          }
        })
        .catch(() => {
          /* engine went away mid-poll — keep the last snapshot */
        })
        .finally(() => {
          inflight = false;
        });
    };
    load();
    // A window hidden to the tray polls nothing; the next visible tick catches up.
    const timer = window.setInterval(() => {
      if (!document.hidden) load();
    }, 10_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [isRunning]);

  const health = summarizeClusters(clusters, isRunning);
  const storeRunningContainers = useRunningContainersCount();
  const runningContainersCount = isRunning ? storeRunningContainers : 0;
  const runningClustersCount = isRunning ? clusters.filter((c) => c.running).length : 0;

  const toggleTheme = () => {
    setTheme(isDark ? "light" : "dark");
  };

  const toggleLanguage = () => {
    const next = lang === "en" ? "vi" : "en";
    setLanguage(next);
    api.patchAppConfig({ language: next }).catch(() => {});
  };

  return (
    <header className="h-16 px-6 bg-zinc-950/95 border-b border-zinc-800/80 flex items-center justify-between select-none z-10">
      <div className="flex items-center gap-5">
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-medium text-zinc-400">{t("common.header.daemonLabel")}</span>
          <StatusBadge status={stateStr} pulse={isRunning} />
        </div>

        {runningContainersCount > 0 && (
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-zinc-400">{t("common.header.containersLabel")}</span>
            <button
              type="button"
              onClick={onOpenContainers}
              disabled={!onOpenContainers}
              title={t("common.header.containersTitle", { count: runningContainersCount })}
              aria-label={t("common.header.containersAria", { count: runningContainersCount })}
              className="rounded-none transition-opacity hover:opacity-80 disabled:cursor-default disabled:hover:opacity-100"
            >
              <StatusBadge
                status="running"
                label={t("common.header.containersRunning", { count: runningContainersCount })}
                tone="success"
                pulse
              />
            </button>
          </div>
        )}

        {runningClustersCount > 0 && (
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-zinc-400">{t("common.header.k8sLabel")}</span>
            <button
              type="button"
              onClick={onOpenClusters}
              disabled={!onOpenClusters}
              title={health.detail}
              aria-label={t("common.header.k8sAria", { label: health.clusters.label })}
              className="rounded-none transition-opacity hover:opacity-80 disabled:cursor-default disabled:hover:opacity-100"
            >
              <StatusBadge
                status={health.clusters.label}
                tone={health.clusters.tone}
                pulse={health.clusters.pulse}
              />
            </button>

            {/* Per-cluster health only appears once there is something to report. */}
            {health.pods && (
              <span title={t("common.header.podsTitle", { label: health.pods.label })}>
                <StatusBadge status={health.pods.label} tone={health.pods.tone} />
              </span>
            )}
            {health.api && (
              <span title={t("common.header.apiTitle")}>
                <StatusBadge status={health.api.label} tone={health.api.tone} />
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleLanguage}
          title={t("common.header.switchLang")}
          aria-label={t("common.header.switchLang")}
          className="h-8 px-2 text-[11px] font-semibold tracking-wider text-zinc-300 hover:text-white border border-zinc-800/80"
        >
          {lang.toUpperCase()}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          title={isDark ? t("common.header.switchToLight") : t("common.header.switchToDark")}
          className="text-zinc-400 hover:text-white"
        >
          {isDark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-indigo-400" />}
        </Button>

        {onRefresh && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onRefresh}
            title={t("common.header.refreshData")}
            className="text-zinc-400 hover:text-white"
          >
            <RefreshCw className="w-4 h-4" />
          </Button>
        )}

        <Button
          variant={isRunning ? "danger" : "primary"}
          size="sm"
          onClick={onToggleEngine}
          isLoading={isToggling}
          className="gap-2 font-medium shadow-lg"
        >
          <Power className="w-3.5 h-3.5" />
          <span>{isRunning ? t("common.header.stopDaemon") : t("common.header.startDaemon")}</span>
        </Button>
      </div>
    </header>
  );
});
