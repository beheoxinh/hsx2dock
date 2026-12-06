import React from "react";
import { Loader2, Play, Search, Square, X } from "lucide-react";
import { cn } from "../../lib/utils";
import {
  SORT_KEYS,
  STATUS_FILTERS,
  type SortKey,
  type StatusFilter,
} from "../../lib/k8sClusterList";
import { Button } from "../ui/Button";
import { useTranslation, type TranslationKey } from "../../i18n";

const STATUS_CHIP_KEYS: Record<StatusFilter, TranslationKey> = {
  all: "kubernetes.toolbar.filterAll",
  running: "common.status.running",
  stopped: "common.status.stopped",
  degraded: "kubernetes.health.degraded",
};

const SORT_KEYS_LABEL: Record<SortKey, TranslationKey> = {
  name: "kubernetes.toolbar.sort.name",
  status: "kubernetes.toolbar.sort.status",
  created: "kubernetes.toolbar.sort.created",
  cpu: "kubernetes.toolbar.sort.cpu",
  memory: "kubernetes.toolbar.sort.memory",
};

export interface BulkProgress {
  action: "start" | "stop";
  done: number;
  total: number;
  failed: number;
}

export interface ClusterToolbarProps {
  query: string;
  onQuery: (q: string) => void;
  status: StatusFilter;
  onStatus: (s: StatusFilter) => void;
  counts: Record<StatusFilter, number>;
  tag: string | null;
  onTag: (t: string | null) => void;
  tags: string[];
  sort: SortKey;
  onSort: (s: SortKey) => void;
  /** Visible cards / total clusters, shown when a filter hides some. */
  visibleCount: number;
  totalCount: number;
  /** Clusters that Start all / Stop all would act on. */
  startableCount: number;
  stoppableCount: number;
  onBulkStart: () => void;
  onBulkStop: () => void;
  bulkProgress: BulkProgress | null;
  disabled: boolean;
}

const chipClass = (active: boolean) =>
  cn(
    "inline-flex items-center gap-1.5 h-6 px-2.5 rounded-none border text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500",
    active
      ? "bg-blue-500/15 border-blue-500/40 text-blue-200"
      : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
  );

/**
 * One compact row above the list: search, status and tag chips, then
 * Start all / Stop all and sort.
 */
export const ClusterToolbar: React.FC<ClusterToolbarProps> = (p) => {
  const { t } = useTranslation();
  const running = p.bulkProgress !== null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="relative w-full sm:w-56">
        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
        <input
          type="text"
          aria-label={t("kubernetes.toolbar.searchAria")}
          placeholder={t("kubernetes.toolbar.searchPlaceholder")}
          value={p.query}
          onChange={(e) => p.onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && p.query) p.onQuery("");
          }}
          className="w-full h-8 pl-8 pr-8 rounded-none bg-zinc-900 border border-zinc-800 text-xs text-white placeholder-zinc-400 focus:outline-none focus:border-blue-500"
        />
        {p.query && (
          <button
            type="button"
            aria-label={t("kubernetes.toolbar.clearSearch")}
            title={t("kubernetes.toolbar.clearSearch")}
            onClick={() => p.onQuery("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-none text-zinc-500 hover:text-white outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("kubernetes.toolbar.filterAria")}>
        {STATUS_FILTERS.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={p.status === s}
            onClick={() => p.onStatus(s)}
            className={chipClass(p.status === s)}
          >
            <span>{t(STATUS_CHIP_KEYS[s])}</span>
            <span className="font-mono text-[10px] text-zinc-500">{p.counts[s]}</span>
          </button>
        ))}
      </div>

      {p.tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mx-1 h-4 w-px bg-zinc-800" aria-hidden="true" />
          <span className="text-[11px] text-zinc-500">{t("kubernetes.toolbar.tags")}</span>
          {p.tags.map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={p.tag === tag}
              title={t("kubernetes.toolbar.tagTitle", { tag })}
              onClick={() => p.onTag(p.tag === tag ? null : tag)}
              className={chipClass(p.tag === tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 sm:ml-auto">
        <Button
          variant="outline"
          size="sm"
          onClick={p.onBulkStart}
          disabled={p.disabled || running || p.startableCount === 0}
          title={
            p.startableCount === 0
              ? t("kubernetes.toolbar.startAllDisabledTitle")
              : p.startableCount === 1
                ? t("kubernetes.toolbar.startAllOneTitle")
                : t("kubernetes.toolbar.startAllManyTitle", { count: p.startableCount })
          }
          className="gap-1.5 h-7 rounded-none"
        >
          <Play className="w-3.5 h-3.5" />
          <span>{t("kubernetes.toolbar.startAll")}</span>
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={p.onBulkStop}
          disabled={p.disabled || running || p.stoppableCount === 0}
          title={
            p.stoppableCount === 0
              ? t("kubernetes.toolbar.stopAllDisabledTitle")
              : p.stoppableCount === 1
                ? t("kubernetes.toolbar.stopAllOneTitle")
                : t("kubernetes.toolbar.stopAllManyTitle", { count: p.stoppableCount })
          }
          className="gap-1.5 h-7 rounded-none"
        >
          <Square className="w-3.5 h-3.5" />
          <span>{t("kubernetes.toolbar.stopAll")}</span>
        </Button>

        {p.bulkProgress && (
          <span
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-1.5 font-mono text-[11px] text-zinc-300"
          >
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            {p.bulkProgress.action === "start"
              ? t("kubernetes.toolbar.bulkStarting", { done: p.bulkProgress.done, total: p.bulkProgress.total })
              : t("kubernetes.toolbar.bulkStopping", { done: p.bulkProgress.done, total: p.bulkProgress.total })}
            {p.bulkProgress.failed > 0 && (
              <span className="text-rose-400"> · {t("kubernetes.toolbar.bulkFailed", { failed: p.bulkProgress.failed })}</span>
            )}
          </span>
        )}

        <div className="flex items-center gap-1.5">
          <label htmlFor="cluster-sort" className="text-[11px] text-zinc-500">
            {t("common.sort.label")}
          </label>
          <select
            id="cluster-sort"
            value={p.sort}
            onChange={(e) => p.onSort(e.target.value as SortKey)}
            className="h-7 px-2 rounded-none bg-zinc-900 border border-zinc-800 text-xs text-zinc-200 focus:outline-none focus:border-blue-500"
          >
            {SORT_KEYS.map((k) => (
              <option key={k} value={k}>
                {t(SORT_KEYS_LABEL[k])}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
};
