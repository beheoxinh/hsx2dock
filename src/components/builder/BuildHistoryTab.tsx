import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "../ui/Button";
import { useModal } from "../ui/ModalContext";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { forgetRuns, useBuilderSelector } from "../../lib/builderStore";
import { runDelta } from "../../lib/builderDelta";
import { formatMs, isActiveStatus, runElapsedMs } from "../../lib/builderSteps";
import { formatBytes } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { BuildProject, BuildRun } from "../../types";
import { DeltaText, RunStatusBadge, formatWhen, runStatusLabel, shortImageId } from "./builderUi";

const HISTORY_LIMIT = 200;

/**
 * Every run of one project, newest first. Each row shows its change against
 * the previous successful run. The list refetches whenever a run changes state.
 */
export const BuildHistoryTab: React.FC<{ project: BuildProject; onOpenRun: (runId: string) => void }> = ({
  project,
  onOpenRun,
}) => {
  const modal = useModal();
  const toast = useToast();
  const { t } = useTranslation();
  const runs = useBuilderSelector((s) => s.runs);
  const [fetched, setFetched] = useState<BuildRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setFetched(await api.builderListRuns(project.id, HISTORY_LIMIT));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load, runs]);

  // Backend rows, overlaid with the live summary; runs started since the fetch are added.
  const rows = useMemo(() => {
    const byId = new Map<string, BuildRun>();
    for (const r of fetched ?? []) byId.set(r.id, runs[r.id] ?? r);
    for (const r of Object.values(runs)) {
      if (r.project_id === project.id && !byId.has(r.id)) byId.set(r.id, r);
    }
    return [...byId.values()].sort((a, b) => b.queued_at - a.queued_at);
  }, [fetched, runs, project.id]);

  const removeRun = async (run: BuildRun) => {
    const ok = await modal.showConfirm(
      t("builder.history.deleteBody", { name: project.name }),
      t("builder.history.deleteTitle"),
      "warning"
    );
    if (!ok) return;
    try {
      await api.builderDeleteRun(run.id);
      forgetRuns([run.id]);
      await load();
    } catch (e) {
      toast.error(t("builder.history.deleteFailed"), String(e));
    }
  };

  const clearHistory = async () => {
    const finished = rows.filter((r) => !isActiveStatus(r.status));
    if (finished.length === 0) return;
    const ok = await modal.showConfirm(
      finished.length === 1
        ? t("builder.history.clearBodyOne", { name: project.name })
        : t("builder.history.clearBodyMany", { count: finished.length, name: project.name }),
      t("builder.history.clearTitle"),
      "warning"
    );
    if (!ok) return;
    try {
      const removed = await api.builderClearHistory(project.id);
      forgetRuns(finished.map((r) => r.id));
      toast.success(
        t("builder.history.cleared"),
        removed === 1 ? t("builder.history.clearedOne") : t("builder.history.clearedMany", { count: removed })
      );
      await load();
    } catch (e) {
      toast.error(t("builder.history.clearFailed"), String(e));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-zinc-400">
          {rows.length === 1 ? t("builder.history.countOne") : t("builder.history.countMany", { count: rows.length })}
          {rows.length >= HISTORY_LIMIT ? t("builder.history.newestLimit", { limit: HISTORY_LIMIT }) : ""}
        </p>
        <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={() => void clearHistory()} disabled={rows.length === 0}>
          <Trash2 className="h-3.5 w-3.5 text-rose-400" /> {t("builder.history.clearButton")}
        </Button>
      </div>
      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}
      {rows.length === 0 && fetched !== null && !error ? (
        <p className="border border-dashed border-zinc-800 py-10 text-center text-sm text-zinc-500">{t("builder.history.empty")}</p>
      ) : (
        <div className="overflow-x-auto border border-zinc-800">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="bg-zinc-900/80 text-[10px] uppercase tracking-wider text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.status")}</th>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.started")}</th>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.duration")}</th>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.image")}</th>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.cached")}</th>
                <th className="px-3 py-2 font-medium">{t("builder.history.col.tags")}</th>
                <th className="px-3 py-2 font-medium" aria-label={t("builder.history.col.actionsAria")} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const delta = runDelta(r, rows);
                const active = isActiveStatus(r.status);
                return (
                  <tr
                    key={r.id}
                    onClick={() => onOpenRun(r.id)}
                    className="cursor-pointer border-t border-zinc-800/80 text-zinc-300 hover:bg-zinc-800/40"
                  >
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <RunStatusBadge status={r.status} />
                        <span className="text-[11px]">{runStatusLabel(r.status)}</span>
                      </div>
                      {r.error && <p className="mt-0.5 max-w-[220px] truncate text-[10px] text-rose-300" title={r.error}>{r.error}</p>}
                    </td>
                    <td className="px-3 py-2 text-zinc-400" title={formatWhen(r.queued_at)}>{formatWhen(r.queued_at)}</td>
                    <td className="px-3 py-2 font-mono">
                      <div>{formatMs(runElapsedMs(r, Date.now()))}</div>
                      <DeltaText value={delta.durationMs} kind="duration" />
                    </td>
                    <td className="px-3 py-2 font-mono">
                      <div title={r.image_id ?? undefined}>{shortImageId(r.image_id)}</div>
                      <div className="text-zinc-400">{r.image_size != null ? formatBytes(r.image_size) : "—"}</div>
                      <DeltaText value={delta.sizeBytes} kind="size" />
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-400">
                      {r.total_steps > 0 ? `${r.cached_steps}/${r.total_steps}` : "—"}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex max-w-[240px] flex-col gap-0.5">
                        {r.tags.slice(0, 2).map((tag) => (
                          <span key={tag} className="truncate font-mono text-[10px] text-zinc-400" title={tag}>{tag}</span>
                        ))}
                        {r.tags.length > 2 && <span className="text-[10px] text-zinc-600">{t("builder.history.moreTags", { count: r.tags.length - 2 })}</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 rounded-none"
                        title={active ? t("builder.history.cannotDeleteActive") : t("builder.history.deleteThisBuild")}
                        disabled={active}
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeRun(r);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
