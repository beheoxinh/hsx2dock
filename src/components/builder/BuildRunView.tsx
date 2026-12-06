import React, { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ScrollText, ListTree } from "lucide-react";
import { TerminalViewer } from "../ui/TerminalViewer";
import { cn, formatBytes } from "../../lib/utils";
import { useBuilderSelector, holdRun, loadRunDetail } from "../../lib/builderStore";
import {
  INTERNAL_GROUP,
  cachedStepCount,
  firstErrorStep,
  formatMs,
  groupStepsByStage,
  runElapsedMs,
  stepDurationMs,
  type StepGroup,
} from "../../lib/builderSteps";
import type { BuildLogLine, BuildRun, BuildStepState } from "../../types";
import {
  PostActionRow,
  RunMetaChips,
  RunStatusBadge,
  StepStatusBadge,
  TagBadge,
  runLoadedImage,
  runStatusLabel,
  shortImageId,
} from "./builderUi";
import { PostBuildActions } from "./PostBuildActions";
import { useVisibleInterval } from "../../lib/useVisibleInterval";
import { useTranslation } from "../../i18n";

const NO_STEPS: BuildStepState[] = [];
const NO_LOGS: BuildLogLine[] = [];

/** Leaf timer so 1s ticks only re-render the elapsed text span, not the whole BuildRunView. */
const ElapsedTime: React.FC<{
  active: boolean;
  compute: (now: number) => number | null;
}> = ({ active, compute }) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (active) setNow(Date.now());
  }, [active]);
  useVisibleInterval(() => setNow(Date.now()), active ? 1000 : null);

  return <>{formatMs(compute(now))}</>;
};

const StepLogOutput = React.memo<{ lines: readonly string[] }>(({ lines }) => {
  const text = useMemo(() => lines.join("\n"), [lines]);
  return (
    <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-zinc-300">
      {text}
    </pre>
  );
});

/**
 * One run in detail: summary bar, the step tree grouped by stage (failed step
 * open, per-step logs on click), and the full raw log in a terminal view.
 * The store owns the data; this view only holds the run open while mounted.
 */
export const BuildRunView: React.FC<{ run: BuildRun }> = ({ run }) => {
  const { t } = useTranslation();
  const data = useBuilderSelector((s) => s.data[run.id]);
  const steps = data?.steps ?? NO_STEPS;
  const logs = data?.logs ?? NO_LOGS;
  const [rawChosen, setRawChosen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set([INTERNAL_GROUP]));
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  // Keep the run's data alive while this view shows it; fill it from the backend.
  useEffect(() => {
    const release = holdRun(run.id);
    void loadRunDetail(run.id);
    return release;
  }, [run.id]);

  const groups = useMemo(() => groupStepsByStage(steps), [steps]);
  const errorStep = useMemo(() => firstErrorStep(steps), [steps]);
  const errorId = errorStep?.id ?? null;

  // A failed step opens by itself so its error is visible without a click.
  useEffect(() => {
    if (!errorId) return;
    setOpen((prev) => (prev.has(errorId) ? prev : new Set(prev).add(errorId)));
  }, [errorId]);

  const logsByStep = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const l of logs) {
      if (!l.step) continue;
      let list = map.get(l.step);
      if (!list) {
        list = [];
        map.set(l.step, list);
      }
      list.push(l.text);
    }
    return map;
  }, [logs]);

  const rawText = useMemo(() => logs.map((l) => l.text).join("\n") + (logs.length ? "\n" : ""), [logs]);
  const showRaw = rawChosen || steps.length === 0;
  const total = run.total_steps || steps.length;
  const cached = Math.max(run.cached_steps, cachedStepCount(steps));

  const toggle = (set: Set<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const engineLabel = run.engine === "buildkit" ? t("builder.run.engine.buildkit") : t("builder.run.engine.classic");

  return (
    <div className="space-y-3">
      {/* Summary bar */}
      <div className="grid grid-cols-2 divide-zinc-800 border border-zinc-800 sm:grid-cols-4 sm:divide-x">
        <div className="flex min-w-0 items-center gap-2 px-3 py-2">
          <RunStatusBadge status={run.status} />
          <div className="min-w-0">
            <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.run.status")}</p>
            <p className="text-xs text-zinc-200">{runStatusLabel(run.status)}</p>
          </div>
        </div>
        <div className="min-w-0 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.run.engineElapsed")}</p>
          <p className="font-mono text-xs text-zinc-200">
            {engineLabel} ·{" "}
            <ElapsedTime active={run.status === "running"} compute={(now) => runElapsedMs(run, now)} />
          </p>
        </div>
        <div className="min-w-0 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.run.cachedSteps")}</p>
          <p className="font-mono text-xs text-zinc-200">
            {cached}/{total || "—"}
          </p>
        </div>
        <div className="min-w-0 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.run.image")}</p>
          <p className="truncate font-mono text-xs text-zinc-200" title={run.image_id ?? undefined}>
            {shortImageId(run.image_id)}
            {run.image_size != null ? ` · ${formatBytes(run.image_size)}` : ""}
          </p>
        </div>
      </div>

      <RunMetaChips run={run} />

      {run.tags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {run.tags.map((tag) => (
            <TagBadge key={tag} tag={tag} />
          ))}
        </div>
      )}

      {run.error && (
        <p className="whitespace-pre-wrap border border-rose-500/40 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-200">
          {run.error}
        </p>
      )}

      {run.post.length > 0 && (
        <div className="divide-y divide-zinc-800/80 border border-zinc-800">
          {run.post.map((a, i) => (
            <PostActionRow key={`${a.kind}-${a.target}-${i}`} action={a} />
          ))}
        </div>
      )}

      {runLoadedImage(run) && <PostBuildActions run={run} />}

      {/* View switch */}
      <div className="flex items-center justify-between">
        <div className="flex border border-zinc-700" role="group" aria-label={t("builder.run.logViewAria")}>
          <button
            type="button"
            aria-pressed={!showRaw}
            disabled={steps.length === 0}
            onClick={() => setRawChosen(false)}
            className={cn(
              "flex items-center gap-1.5 px-2.5 py-1 text-xs disabled:opacity-40",
              !showRaw ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            )}
          >
            <ListTree className="h-3.5 w-3.5" /> {t("builder.run.steps")}
          </button>
          <button
            type="button"
            aria-pressed={showRaw}
            onClick={() => setRawChosen(true)}
            className={cn(
              "flex items-center gap-1.5 border-l border-zinc-700 px-2.5 py-1 text-xs",
              showRaw ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            )}
          >
            <ScrollText className="h-3.5 w-3.5" /> {t("builder.run.rawLog")}
          </button>
        </div>
        <span className="text-[11px] text-zinc-500">
          {t("builder.run.logLines", { count: logs.length.toLocaleString() })}
          {run.engine === "classic" ? t("builder.run.classicNoStepTree") : ""}
        </span>
      </div>

      {showRaw ? (
        <div className="h-[360px] overflow-hidden border border-zinc-800 bg-zinc-950 p-2">
          {logs.length === 0 && steps.length === 0 ? (
            <p className="text-xs text-zinc-500">
              {run.status === "queued" ? t("builder.run.waitingSlot") : t("builder.run.noOutput")}
            </p>
          ) : (
            <TerminalViewer logs={rawText} />
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {groups.map((g: StepGroup) => {
            const isCollapsed = collapsed.has(g.key);
            return (
              <div key={g.key} className="border border-zinc-800">
                <button
                  type="button"
                  onClick={() => setCollapsed((s) => toggle(s, g.key))}
                  aria-expanded={!isCollapsed}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800/40"
                >
                  {isCollapsed ? <ChevronRight className="h-3.5 w-3.5 text-zinc-500" /> : <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />}
                  <StepStatusBadge status={g.status} />
                  <span className="font-mono text-xs text-zinc-200">{g.label}</span>
                  <span className="ml-auto text-[11px] text-zinc-500">{t("builder.run.groupSteps", { count: g.steps.length })}</span>
                </button>
                {!isCollapsed &&
                  g.steps.map((s) => {
                    const isOpen = open.has(s.id);
                    const stepLines = isOpen ? logsByStep.get(s.id) : undefined;
                    return (
                      <div key={s.id} className="border-t border-zinc-800/80">
                        <button
                          type="button"
                          onClick={() => setOpen((set) => toggle(set, s.id))}
                          aria-expanded={isOpen}
                          className={cn(
                            "flex w-full items-center gap-2 px-3 py-1.5 pl-8 text-left hover:bg-zinc-800/40",
                            s.status === "error" && "bg-rose-500/5"
                          )}
                        >
                          <StepStatusBadge status={s.status} />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-300" title={s.name}>
                            {s.name}
                          </span>
                          {s.status === "running" && s.total != null && s.total > 0 && (
                            <span className="font-mono text-[10px] text-zinc-500">
                              {formatBytes(s.current ?? 0)} / {formatBytes(s.total)}
                            </span>
                          )}
                          <span className="w-16 shrink-0 text-right font-mono text-[11px] text-zinc-500">
                            {s.status === "cached" ? (
                              t("builder.run.stepCached")
                            ) : (
                              <ElapsedTime active={s.status === "running"} compute={(now) => stepDurationMs(s, now)} />
                            )}
                          </span>
                        </button>
                        {isOpen && (
                          <div className="bg-zinc-950 px-3 py-2 pl-8">
                            {s.error && <p className="mb-1 font-mono text-[11px] text-rose-300">{s.error}</p>}
                            {!stepLines || stepLines.length === 0 ? (
                              <p className="text-[11px] text-zinc-600">{s.status === "cached" ? t("builder.run.servedFromCache") : t("builder.run.noStepOutput")}</p>
                            ) : (
                              <StepLogOutput lines={stepLines} />
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })}
          {groups.length === 0 && <p className="text-xs text-zinc-500">{t("builder.run.waitingFirstStep")}</p>}
        </div>
      )}
    </div>
  );
};
