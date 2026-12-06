import React, { useEffect, useMemo, useState } from "react";
import { Database, Eraser, Gauge, Loader2, Trash2 } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { useModal } from "../ui/ModalContext";
import { DialogShell, inputClass } from "../compose/composeUi";
import { api } from "../../lib/api";
import { cn, formatBytes } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import {
  customPruneOptions,
  describePrune,
  formatLastActivity,
  getPrunePresets,
  prunePresetOptions,
  sharePercent,
  type PrunePresetId,
} from "../../lib/builderTools";
import type { BuilderInstance, CacheRecord, CachePruneOptions, CacheUsage } from "../../types";
import { sectionLabel } from "./builderUi";

/** Records drawn before "show more". */
const RECORD_PAGE = 100;

type PruneChoice = PrunePresetId | "custom";

/**
 * BuildKit cache: pick a builder, measure its usage on demand, prune it. The
 * measurement is the costly call, so it runs only from its button, never on
 * mount or on an interval.
 */
export const BuildCachePanel: React.FC = () => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const [builders, setBuilders] = useState<BuilderInstance[]>([]);
  /** "" = the current builder. */
  const [builder, setBuilder] = useState("");
  const [usage, setUsage] = useState<CacheUsage | null>(null);
  const [usageFor, setUsageFor] = useState<string>("");
  const [measuring, setMeasuring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(RECORD_PAGE);
  const [pruneOpen, setPruneOpen] = useState(false);
  const [danglingBusy, setDanglingBusy] = useState(false);

  useEffect(() => {
    api
      .builderInstances()
      .then(setBuilders)
      .catch(() => setBuilders([]));
  }, []);

  const measure = async () => {
    setMeasuring(true);
    setError(null);
    try {
      setUsage(await api.builderCacheUsage(builder || null));
      setUsageFor(builder);
      setLimit(RECORD_PAGE);
    } catch (e) {
      setError(String(e));
    } finally {
      setMeasuring(false);
    }
  };

  const onBuilderChange = (next: string) => {
    setBuilder(next);
    // Numbers belong to the builder they were measured on.
    setUsage(null);
    setError(null);
  };

  const onPruned = (reclaimed: number) => {
    setPruneOpen(false);
    toast.success(t("builder.cache.toast.pruned"), t("builder.cache.toast.reclaimed", { size: formatBytes(reclaimed) }));
    // The totals are stale now; measuring again is a deliberate click.
    setUsage(null);
  };

  const pruneDanglingImages = async () => {
    const ok = await modal.showConfirm(
      t("builder.cache.confirm.danglingBody"),
      t("builder.cache.confirm.danglingTitle"),
      "warning"
    );
    if (!ok) return;
    setDanglingBusy(true);
    try {
      const [count, space] = await api.pruneImages(true);
      toast.success(t("builder.cache.toast.danglingRemoved"), t("builder.cache.toast.danglingSummary", { count, space: formatBytes(space) }));
    } catch (e) {
      toast.error(t("builder.cache.toast.danglingFailed"), String(e));
    } finally {
      setDanglingBusy(false);
    }
  };

  const builderLabel = usageFor || t("builder.cache.currentBuilderLower");
  const records = usage?.records ?? [];
  const shownRecords = records.slice(0, limit);

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-white">{t("builder.cache.title")}</h3>
        <span className="text-xs text-zinc-500">{t("builder.cache.subtitle")}</span>
      </div>

      {/* Actions */}
      <div className="flex flex-wrap items-end gap-2 border border-zinc-800 bg-zinc-900/40 p-3">
        <label className="min-w-[12rem]">
          <span className={sectionLabel}>{t("builder.cache.builderLabel")}</span>
          <select
            aria-label={t("builder.cache.builderLabel")}
            className={cn(inputClass, "rounded-none")}
            value={builder}
            onChange={(e) => onBuilderChange(e.target.value)}
            disabled={measuring}
          >
            <option value="">{t("builder.cache.currentBuilder")}</option>
            {builders.map((b) => (
              <option key={b.name} value={b.name}>
                {b.name} ({b.driver})
              </option>
            ))}
          </select>
        </label>
        <Button size="sm" variant="primary" className="rounded-none" disabled={measuring} onClick={() => void measure()}>
          {measuring ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Gauge className="h-3.5 w-3.5" />}
          {measuring ? t("builder.cache.measuring") : usage ? t("builder.cache.measureAgain") : t("builder.cache.measure")}
        </Button>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" variant="outline" className="rounded-none" disabled={measuring} onClick={() => setPruneOpen(true)}>
            <Eraser className="h-3.5 w-3.5" /> {t("builder.cache.pruneButton")}
          </Button>
          <Button size="sm" variant="outline" className="rounded-none" disabled={danglingBusy} onClick={() => void pruneDanglingImages()}>
            {danglingBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            {t("builder.cache.removeDangling")}
          </Button>
        </div>
      </div>

      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 break-words">{error}</p>}

      {!usage ? (
        <div className="border border-dashed border-zinc-800 py-10 text-center text-xs text-zinc-500">
          {measuring ? t("builder.cache.reading") : t("builder.cache.emptyPrompt")}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-px border border-zinc-800 bg-zinc-800 text-xs sm:grid-cols-3">
            <Stat label={t("builder.cache.stat.total", { builder: builderLabel })} value={formatBytes(usage.total)} />
            <Stat label={t("builder.cache.stat.reclaimable")} value={formatBytes(usage.reclaimable)} hint={t("builder.cache.stat.reclaimableHint")} tone="text-emerald-300" />
            <Stat label={t("builder.cache.stat.shared")} value={formatBytes(usage.shared)} hint={t("builder.cache.stat.sharedHint")} tone="text-sky-300" />
          </div>

          {usage.by_type.length > 0 && (
            <div className="space-y-1.5 border border-zinc-800 bg-zinc-900/40 p-3 text-xs">
              <span className={sectionLabel}>{t("builder.cache.byType")}</span>
              {usage.by_type.map(([type, bytes]) => {
                const pct = sharePercent(bytes, usage.total);
                return (
                  <div key={type} className="grid grid-cols-[minmax(7rem,12rem)_1fr_6rem] items-center gap-3">
                    <span className="truncate font-mono text-[11px] text-zinc-300" title={type}>
                      {type || t("common.app.unknown")}
                    </span>
                    <div className="h-2 bg-zinc-800" title={t("builder.cache.pctOfTotal", { pct })}>
                      <div className="h-2 bg-indigo-500/70" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="text-right font-mono text-[11px] text-zinc-400">{formatBytes(bytes)}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div>
            <span className={sectionLabel}>{t("builder.cache.largestRecords", { count: records.length })}</span>
            {records.length === 0 ? (
              <p className="border border-dashed border-zinc-800 py-6 text-center text-xs text-zinc-500">{t("builder.cache.empty")}</p>
            ) : (
              <ul className="divide-y divide-zinc-800 border border-zinc-800 text-xs">
                {shownRecords.map((r) => (
                  <RecordRow key={r.id} record={r} />
                ))}
              </ul>
            )}
            {records.length > shownRecords.length && (
              <div className="mt-2 text-center">
                <Button size="sm" variant="outline" className="rounded-none" onClick={() => setLimit((n) => n + RECORD_PAGE)}>
                  {t("builder.cache.showMore", { left: records.length - shownRecords.length })}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {pruneOpen && (
        <PruneCacheDialog builder={builder} builderLabel={builderLabel} onClose={() => setPruneOpen(false)} onPruned={onPruned} />
      )}
    </section>
  );
};

const Stat: React.FC<{ label: string; value: string; hint?: string; tone?: string }> = ({ label, value, hint, tone }) => (
  <div className="bg-zinc-950 px-3 py-2" title={hint}>
    <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
    <div className={cn("mt-0.5 font-mono text-sm", tone ?? "text-zinc-100")}>{value}</div>
  </div>
);

const RecordRow: React.FC<{ record: CacheRecord }> = ({ record: r }) => {
  const { t } = useTranslation();
  return (
    <li className="grid grid-cols-1 items-center gap-2 px-3 py-2 md:grid-cols-[1fr_7rem_6rem_7rem_auto]">
      <span className="min-w-0 truncate font-mono text-zinc-200" title={r.description}>
        {r.description || r.id}
      </span>
      <span className="truncate text-[11px] text-zinc-500" title={t("builder.cache.recordKind", { kind: r.kind })}>
        {r.kind || "—"}
      </span>
      <span className="font-mono text-zinc-300">{formatBytes(r.size)}</span>
      <span className="text-[11px] text-zinc-500" title={t("builder.cache.recordUsage", { lastUsed: r.last_used, count: r.usage_count })}>
        {formatLastActivity(r.last_used)}
      </span>
      <span className="flex flex-wrap gap-1">
        {r.reclaimable && <Badge tone="border-emerald-500/40 text-emerald-300 bg-emerald-500/10">{t("builder.cache.badge.reclaimable")}</Badge>}
        {r.shared && <Badge tone="border-sky-500/40 text-sky-300 bg-sky-500/10">{t("builder.cache.badge.shared")}</Badge>}
        {r.in_use && <Badge tone="border-amber-500/40 text-amber-300 bg-amber-500/10">{t("builder.cache.badge.inUse")}</Badge>}
      </span>
    </li>
  );
};

const Badge: React.FC<{ tone: string; children: React.ReactNode }> = ({ tone, children }) => (
  <span className={cn("border px-1.5 py-0.5 text-[10px] uppercase tracking-wider rounded-none", tone)}>{children}</span>
);

interface PruneCacheDialogProps {
  /** "" = current builder. */
  builder: string;
  builderLabel: string;
  onClose: () => void;
  onPruned: (reclaimed: number) => void;
}

/** Preset or custom prune. The request is built and previewed before the confirm. */
const PruneCacheDialog: React.FC<PruneCacheDialogProps> = ({ builder, builderLabel, onClose, onPruned }) => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const [choice, setChoice] = useState<PruneChoice>("unused-7d");
  const [until, setUntil] = useState("");
  const [maxUsedSpace, setMaxUsedSpace] = useState("");
  const [includeAll, setIncludeAll] = useState(false);
  const [busy, setBusy] = useState(false);

  const planned = useMemo((): { options: CachePruneOptions } | { error: string } => {
    if (choice !== "custom") return { options: prunePresetOptions(choice, builder) };
    return customPruneOptions({ until, maxUsedSpace, includeAll, builder: builder || null });
  }, [choice, until, maxUsedSpace, includeAll, builder]);

  const preview = "options" in planned ? describePrune(planned.options) : [];
  const isEverything = "options" in planned && !!planned.options.all;
  const presets = getPrunePresets();

  const run = async () => {
    if (!("options" in planned)) return;
    const lines = describePrune(planned.options).map((l) => `• ${l}`);
    const ok = await modal.showConfirm(
      t("builder.cache.prune.confirmBody", { builder: builderLabel, lines: lines.join("\n") }),
      t("builder.cache.prune.title"),
      isEverything ? "danger" : "warning"
    );
    if (!ok) return;
    setBusy(true);
    try {
      const reclaimed = await api.builderCachePrune(planned.options);
      onPruned(reclaimed);
    } catch (e) {
      toast.error(t("builder.cache.prune.failed"), String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell
      title={t("builder.cache.prune.title")}
      subtitle={builderLabel}
      icon={<Database className="h-4 w-4" />}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button size="sm" variant="ghost" className="rounded-none" disabled={busy} onClick={onClose}>
            {t("common.app.cancel")}
          </Button>
          <Button
            size="sm"
            variant={isEverything ? "danger" : "primary"}
            className="rounded-none"
            disabled={busy || !("options" in planned)}
            onClick={() => void run()}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5" />}
            {busy ? t("builder.cache.prune.pruning") : t("builder.cache.prune.action")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-xs">
        <div>
          <span className={sectionLabel}>{t("builder.cache.prune.whatToRemove")}</span>
          <div className="flex flex-wrap gap-1.5">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                title={p.hint}
                aria-pressed={choice === p.id}
                onClick={() => setChoice(p.id)}
                className={cn(
                  "border px-2.5 py-1.5 rounded-none",
                  choice === p.id ? "border-indigo-500 bg-indigo-500/10 text-white" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                )}
              >
                {p.label}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={choice === "custom"}
              onClick={() => setChoice("custom")}
              className={cn(
                "border px-2.5 py-1.5 rounded-none",
                choice === "custom" ? "border-indigo-500 bg-indigo-500/10 text-white" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
              )}
            >
              {t("builder.cache.prune.custom")}
            </button>
          </div>
        </div>

        {choice === "custom" && (
          <div className="grid grid-cols-1 gap-3 border border-zinc-800 bg-zinc-900/40 p-3 md:grid-cols-2">
            <label>
              <span className={sectionLabel}>{t("builder.cache.prune.unusedLonger")}</span>
              <input
                className={inputClass}
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                placeholder="24h"
                aria-label={t("builder.cache.prune.unusedLonger")}
              />
            </label>
            <label>
              <span className={sectionLabel}>{t("builder.cache.prune.keepAtMost")}</span>
              <input
                className={inputClass}
                value={maxUsedSpace}
                onChange={(e) => setMaxUsedSpace(e.target.value)}
                placeholder="5GB"
                aria-label={t("builder.cache.prune.keepAtMost")}
              />
            </label>
            <label className="flex items-center gap-2 text-zinc-300 md:col-span-2">
              <input type="checkbox" checked={includeAll} onChange={(e) => setIncludeAll(e.target.checked)} />
              {t("builder.cache.prune.includeAll")}
            </label>
          </div>
        )}

        <div className="border border-zinc-800 bg-zinc-950/60 p-3">
          <span className={sectionLabel}>{t("builder.cache.prune.willRemove")}</span>
          {"error" in planned ? (
            <p className="text-amber-300">{planned.error}</p>
          ) : (
            <ul className="list-disc space-y-1 pl-4 text-zinc-300">
              {preview.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </DialogShell>
  );
};
