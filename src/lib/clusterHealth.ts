import type { KindCluster } from "../types";
import { t } from "../i18n/core.ts";

/** Colour vocabulary shared by `StatusBadge` and the header health summary. */
export type HealthTone = "neutral" | "success" | "warning" | "danger" | "info";

export interface HealthBadge {
  label: string;
  tone: HealthTone;
}

export interface ClusterHealth {
  /** Cluster-count badge, e.g. `2 Running`, `0/1 Running`, `None`. */
  clusters: HealthBadge & { pulse: boolean };
  /** Pod health; null until a running control plane reports counts. */
  pods: HealthBadge | null;
  /** API readiness; null when no running cluster has answered yet. */
  api: HealthBadge | null;
  /** Per-cluster summary for the badge tooltip, one line per cluster. */
  detail: string;
}

/**
 * Rolls the per-cluster snapshot the backend already sends into the four
 * compact badges the header shows.
 *
 * The important rule: a label carrying a count must not inherit the
 * `StatusBadge` "contains the word running" heuristic — `0/1 Running` is a
 * stopped cluster, not a healthy one. Tone is therefore decided here, from
 * the counts, and passed down explicitly.
 */
export const summarizeClusters = (
  clusters: KindCluster[],
  engineRunning: boolean
): ClusterHealth => {
  const total = clusters.length;
  const running = clusters.filter((c) => c.running).length;

  const clusterLabel =
    total === 0
      ? engineRunning
        ? t("kubernetes.lib.health.none")
        : "—"
      : running === total
        ? t("kubernetes.lib.health.runningCount", { count: running })
        : t("kubernetes.lib.health.runningRatio", { running, total });

  const clusterTone: HealthTone =
    running === 0 ? "neutral" : running === total ? "success" : "warning";

  // A stopped or unreachable cluster reports null counts; `?? 0` keeps those
  // out of the totals so the badge reflects only what the control plane
  // actually told us.
  const totalPods = clusters.reduce((n, c) => n + (c.pod_count ?? 0), 0);
  const runningPods = clusters.reduce((n, c) => n + (c.running_pod_count ?? 0), 0);
  const podsKnown = clusters.some((c) => c.running && c.pod_count != null);
  // Not every non-running pod is a problem (completed Jobs, CrashLoopBackOff),
  // so a partial count is informational — amber here would cry wolf forever.
  const pods: HealthBadge | null =
    !podsKnown || totalPods === 0
      ? null
      : {
          label: t("kubernetes.lib.health.podsRatio", { running: runningPods, total: totalPods }),
          tone: runningPods === totalPods ? "success" : "info",
        };

  const apiReported = clusters.filter((c) => c.running && c.api_ready !== null);
  const apiDown = apiReported.filter((c) => c.api_ready === false).length;
  const api: HealthBadge | null =
    apiReported.length === 0
      ? null
      : {
          label: apiDown > 0 ? t("kubernetes.lib.health.apiDown", { count: apiDown }) : t("kubernetes.lib.health.apiReady"),
          tone: apiDown > 0 ? "danger" : "success",
        };

  const detail = total
    ? clusters
        .map((c) => {
          const stateLabel = c.running
            ? t("kubernetes.lib.health.clusterRunning")
            : t("kubernetes.lib.health.clusterStopped");
          const bits = [`${c.name}: ${stateLabel}`];
          if (c.running && c.pod_count != null) {
            bits.push(
              t("kubernetes.lib.health.detailPods", {
                running: c.running_pod_count ?? 0,
                total: c.pod_count,
              })
            );
          }
          if (c.running && c.api_ready != null) {
            bits.push(
              c.api_ready
                ? t("kubernetes.lib.health.detailApiReady")
                : t("kubernetes.lib.health.detailApiUnreachable")
            );
          }
          return bits.join(" · ");
        })
        .join("\n")
    : t("kubernetes.lib.health.noClusters");

  return {
    clusters: {
      label: clusterLabel,
      tone: clusterTone,
      // Pulse only when everything is healthy; a warning badge that blinks
      // reads as "activity" rather than "attention".
      pulse: running > 0 && running === total,
    },
    pods,
    api,
    detail,
  };
};
