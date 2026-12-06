import React from "react";
import {
  Ban,
  Archive,
  CheckCircle2,
  Circle,
  CircleDot,
  Clock,
  Eye,
  Layers,
  Plug,
  Upload,
  XCircle,
} from "lucide-react";
import { cn, formatBytes } from "../../lib/utils";
import { formatMs } from "../../lib/builderSteps";
import { getLanguage, t, useTranslation } from "../../i18n";
import type { BuildRun, BuildRunStatus, BuildStepStatus, PostAction } from "../../types";

/** Tone of a run or step status, as text colour and box. */
const TONE = {
  success: "text-emerald-400 bg-emerald-500/10 border-emerald-500/40",
  danger: "text-rose-400 bg-rose-500/10 border-rose-500/40",
  info: "text-sky-400 bg-sky-500/10 border-sky-500/40",
  cached: "text-zinc-300 bg-zinc-800/70 border-zinc-600",
  muted: "text-zinc-500 bg-zinc-900 border-zinc-800",
  warning: "text-amber-300 bg-amber-500/10 border-amber-500/40",
} as const;

export function runStatusLabel(status: BuildRunStatus): string {
  switch (status) {
    case "queued":
      return t("builder.status.queued");
    case "running":
      return t("builder.status.running");
    case "succeeded":
      return t("builder.status.succeeded");
    case "failed":
      return t("builder.status.failed");
    case "cancelled":
      return t("builder.status.cancelled");
  }
}

const RUN_STATUS_STYLE: Record<BuildRunStatus, { icon: React.ReactNode; tone: keyof typeof TONE }> = {
  queued: { icon: <Clock className="h-3.5 w-3.5" />, tone: "muted" },
  running: { icon: <CircleDot className="h-3.5 w-3.5" />, tone: "info" },
  succeeded: { icon: <CheckCircle2 className="h-3.5 w-3.5" />, tone: "success" },
  failed: { icon: <XCircle className="h-3.5 w-3.5" />, tone: "danger" },
  cancelled: { icon: <Ban className="h-3.5 w-3.5" />, tone: "cached" },
};

/** Square status badge for a run. The hint is the tooltip and accessible name. */
export const RunStatusBadge: React.FC<{ status: BuildRunStatus; hint?: string; className?: string }> = ({
  status,
  hint,
  className,
}) => {
  const { t } = useTranslation();
  const style = RUN_STATUS_STYLE[status];
  const text = hint ?? runStatusLabel(status);
  void t;
  return (
    <span
      role="img"
      aria-label={text}
      title={text}
      className={cn("inline-flex h-6 w-6 shrink-0 cursor-help items-center justify-center border rounded-none", TONE[style.tone], className)}
    >
      {style.icon}
    </span>
  );
};

const STEP_STYLE: Record<BuildStepStatus, { icon: React.ReactNode; tone: keyof typeof TONE }> = {
  waiting: { icon: <Circle className="h-3.5 w-3.5" />, tone: "muted" },
  running: { icon: <CircleDot className="h-3.5 w-3.5" />, tone: "info" },
  done: { icon: <CheckCircle2 className="h-3.5 w-3.5" />, tone: "success" },
  cached: { icon: <Archive className="h-3.5 w-3.5" />, tone: "cached" },
  error: { icon: <XCircle className="h-3.5 w-3.5" />, tone: "danger" },
};

function stepStatusLabel(status: BuildStepStatus): string {
  switch (status) {
    case "waiting":
      return t("builder.step.waiting");
    case "running":
      return t("builder.step.running");
    case "done":
      return t("builder.step.done");
    case "cached":
      return t("builder.step.cached");
    case "error":
      return t("builder.step.error");
  }
}

/** Step status badge; cached steps have their own mark. */
export const StepStatusBadge: React.FC<{ status: BuildStepStatus }> = ({ status }) => {
  useTranslation();
  const style = STEP_STYLE[status];
  const label = stepStatusLabel(status);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn("inline-flex h-5 w-5 shrink-0 items-center justify-center border rounded-none", TONE[style.tone])}
    >
      {style.icon}
    </span>
  );
};

/**
 * Change against the previous successful run. A longer build or a bigger image
 * is red (↑), a faster or smaller one green (↓). Nothing renders for zero.
 */
export const DeltaText: React.FC<{ value: number | null; kind: "duration" | "size" }> = ({ value, kind }) => {
  const { t } = useTranslation();
  if (value == null || value === 0) return null;
  const up = value > 0;
  const text = kind === "duration" ? formatMs(Math.abs(value)) : formatBytes(Math.abs(value));
  const hint = t(up ? "builder.delta.up" : "builder.delta.down", { value: text });
  return (
    <span
      title={hint}
      aria-label={hint}
      className={cn("font-mono text-[11px]", up ? "text-rose-400" : "text-emerald-400")}
    >
      {up ? "↑" : "↓"} {text}
    </span>
  );
};

/** Small square tag template badge. */
export const TagBadge: React.FC<{ tag: string }> = ({ tag }) => (
  <span className="max-w-[16rem] truncate border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300" title={tag}>
    {tag}
  </span>
);

/** "2 Jan, 14:03" from unix milliseconds. */
export function formatWhen(ms: number | null | undefined): string {
  if (!ms) return "—";
  const locale = getLanguage() === "vi" ? "vi-VN" : undefined;
  return new Date(ms).toLocaleString(locale, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "5m ago" style from unix milliseconds. */
export function timeAgo(ms: number | null | undefined, now: number = Date.now()): string {
  if (!ms) return "—";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return t("builder.time.secondsAgo", { count: s });
  if (s < 3600) return t("builder.time.minutesAgo", { count: Math.floor(s / 60) });
  if (s < 86400) return t("builder.time.hoursAgo", { count: Math.floor(s / 3600) });
  return t("builder.time.daysAgo", { count: Math.floor(s / 86400) });
}

/** Short image id ("sha256:abc…" → "abc123def456"). */
export function shortImageId(id: string | null | undefined): string {
  if (!id) return "—";
  return id.replace(/^sha256:/, "").slice(0, 12);
}

/** Path of a context folder, shortened from the left for narrow cells. */
export function shortPath(path: string, max = 60): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;
}

export const sectionLabel = "mb-1.5 block text-[11px] uppercase tracking-wider text-zinc-500";

/** Human label of a run's output. Runs recorded before B2 have "" and loaded the image. */
export function outputName(output: string): string {
  switch (output) {
    case "":
    case "load":
      return t("builder.output.load");
    case "push":
      return t("builder.output.push");
    case "oci":
      return t("builder.output.oci");
    case "tar":
      return t("builder.output.tar");
    default:
      return output;
  }
}

/** Whether a finished run left an image in the local store that the post actions can use. */
export function runLoadedImage(run: BuildRun): boolean {
  return run.status === "succeeded" && (run.output === "load" || run.output === "") && run.image_id !== null;
}

/** Kind, output and trigger of a run as small square chips; the trigger uses an icon with a hint. */
export const RunMetaChips: React.FC<{ run: BuildRun }> = ({ run }) => {
  const { t } = useTranslation();
  const trigger =
    run.trigger === "watch"
      ? { icon: <Eye className="h-3 w-3" />, hint: t("builder.meta.triggerWatch"), tone: "text-sky-300 border-sky-500/40 bg-sky-500/10" }
      : run.trigger === "mcp"
        ? { icon: <Plug className="h-3 w-3" />, hint: t("builder.meta.triggerMcp"), tone: "text-indigo-300 border-indigo-500/40 bg-indigo-500/10" }
        : null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {run.kind === "bake" && (
        <span className="inline-flex items-center gap-1 border border-violet-500/40 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-300" title={t("builder.meta.bakeHint")}>
          <Layers className="h-3 w-3" /> {t("builder.meta.bakeChip")}
        </span>
      )}
      <span className="inline-flex items-center gap-1 border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 text-[10px] text-zinc-300" title={t("builder.meta.outputHint")}>
        {run.output === "push" ? <Upload className="h-3 w-3" /> : null}
        {outputName(run.output)}
      </span>
      {trigger && (
        <span role="img" aria-label={trigger.hint} title={trigger.hint} className={cn("inline-flex h-5 w-5 items-center justify-center border", trigger.tone)}>
          {trigger.icon}
        </span>
      )}
    </div>
  );
};

/** One post-build step: push, kind load or compose attach, with its error when it failed. */
export const PostActionRow: React.FC<{ action: PostAction }> = ({ action }) => {
  const { t } = useTranslation();
  const label =
    action.kind === "push"
      ? t("builder.postAction.push")
      : action.kind === "kind"
        ? t("builder.postAction.kind")
        : t("builder.postAction.compose");
  const hint = t(action.ok ? "builder.postAction.done" : "builder.postAction.failed", { label });
  return (
    <div className="flex items-start gap-2 px-3 py-1.5 text-xs">
      <span
        role="img"
        aria-label={hint}
        title={hint}
        className={cn("mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center border", action.ok ? TONE.success : TONE.danger)}
      >
        {action.ok ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-zinc-200">
          {label} <span className="font-mono text-[11px] text-zinc-400">{action.target}</span>
        </p>
        {action.error && <p className="whitespace-pre-wrap break-words font-mono text-[11px] text-rose-300">{action.error}</p>}
      </div>
    </div>
  );
};
