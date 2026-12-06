import React from "react";
import { Archive, Eye, Globe, Hammer, Layers, Pencil, Square, Trash2, Upload, Zap } from "lucide-react";
import { Button } from "../ui/Button";
import { IconAction, IconBadge, type BadgeTone } from "../compose/composeUi";
import { useBuilderSelector } from "../../lib/builderStore";
import { isActiveStatus, runElapsedMs, formatMs } from "../../lib/builderSteps";
import { isRemoteContext } from "../../lib/builderProject";
import { formatBytes } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { BuildProject, BuildRun } from "../../types";
import { RunStatusBadge, TagBadge, formatWhen, shortPath, timeAgo } from "./builderUi";

/** Tags shown on a card before the rest collapse into a count. */
const CARD_TAGS = 2;

export interface BuilderProjectCardProps {
  project: BuildProject;
  /** Most recent run of this project (any status), or null. */
  lastRun: BuildRun | null;
  /** The queued or running run of this project, or null. */
  activeRun: BuildRun | null;
  onOpen: (p: BuildProject) => void;
  onBuild: (p: BuildProject) => void;
  onBuildNoCache: (p: BuildProject) => void;
  onCancel: (runId: string) => void;
  onEdit: (p: BuildProject) => void;
  onDelete: (p: BuildProject) => void;
}

/**
 * Live step count of an active run. It subscribes on its own, so the card
 * itself does not re-render on every progress frame.
 */
const LiveProgress: React.FC<{ run: BuildRun }> = ({ run }) => {
  const { t } = useTranslation();
  const steps = useBuilderSelector((s) => s.data[run.id]?.steps);
  const list = steps ?? [];
  const done = list.filter((s) => s.status === "done" || s.status === "cached" || s.status === "error").length;
  const total = Math.max(run.total_steps, list.length);
  const current = list.find((s) => s.status === "running")?.name;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div className="hidden min-w-0 w-64 shrink-0 xl:block" aria-label={t("builder.card.progressAria", { done, total })}>
      <div className="flex items-center justify-between font-mono text-[11px] text-sky-300">
        <span>
          {run.status === "queued" ? t("builder.card.queued") : t("builder.card.stepsProgress", { done, total: total || "?" })}
        </span>
        <span className="text-zinc-500">{run.status === "running" ? formatMs(runElapsedMs(run, Date.now())) : ""}</span>
      </div>
      <div className="mt-1 h-1 w-full bg-zinc-800">
        <div className="h-full bg-sky-500" style={{ width: `${pct}%` }} />
      </div>
      {current && <p className="mt-0.5 truncate font-mono text-[10px] text-zinc-500" title={current}>{current}</p>}
    </div>
  );
};

/**
 * One build project as a full-width row: identity, tag templates, the last
 * result, live progress and the actions. The whole row opens the drawer.
 */
/**
 * Small square badges about what the project is: watched (with the backend's
 * watch state), bake, remote context, pushed or archived output. Each has a hint.
 */
const CardBadges: React.FC<{ project: BuildProject }> = ({ project: p }) => {
  const { t } = useTranslation();
  const watch = useBuilderSelector((s) => s.status?.watching.find((w) => w.project_id === p.id) ?? null);
  const watchState: { tone: BadgeTone; hint: string } | null = !p.watch
    ? null
    : watch?.error
      ? { tone: "danger", hint: t("builder.card.watchFailed", { error: watch.error }) }
      : watch?.partial
        ? { tone: "warning", hint: t("builder.card.watchPartial", { dirs: watch.dirs }) }
        : watch
          ? {
              tone: "info",
              hint: watch.dirs === 1 ? t("builder.card.watchActiveOne") : t("builder.card.watchActiveMany", { dirs: watch.dirs }),
            }
          : { tone: "muted", hint: t("builder.card.watchPending") };
  const remote = isRemoteContext(p.context_dir);
  return (
    <div className="hidden shrink-0 items-center gap-1 sm:flex">
      {watchState && (
        <IconBadge hint={watchState.hint} tone={watchState.tone}>
          <Eye className="h-3.5 w-3.5" />
        </IconBadge>
      )}
      {p.kind === "bake" && (
        <IconBadge hint={t("builder.card.bakeHint")} tone="accent">
          <Layers className="h-3.5 w-3.5" />
        </IconBadge>
      )}
      {remote && (
        <IconBadge hint={t("builder.card.remoteHint")} tone="info">
          <Globe className="h-3.5 w-3.5" />
        </IconBadge>
      )}
      {p.output === "push" && (
        <IconBadge hint={t("builder.card.pushHint")} tone="accent">
          <Upload className="h-3.5 w-3.5" />
        </IconBadge>
      )}
      {(p.output === "oci" || p.output === "tar") && (
        <IconBadge hint={p.output === "oci" ? t("builder.card.ociHint") : t("builder.card.tarHint")} tone="neutral">
          <Archive className="h-3.5 w-3.5" />
        </IconBadge>
      )}
    </div>
  );
};

const BuilderProjectCardImpl: React.FC<BuilderProjectCardProps> = ({
  project: p,
  lastRun,
  activeRun,
  onOpen,
  onBuild,
  onBuildNoCache,
  onCancel,
  onEdit,
  onDelete,
}) => {
  const { t } = useTranslation();
  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };
  const active = activeRun !== null && isActiveStatus(activeRun.status);
  const hiddenTags = Math.max(0, p.tags.length - CARD_TAGS);

  return (
    <div
      onClick={() => onOpen(p)}
      className="group flex cursor-pointer items-center gap-4 border border-zinc-800 bg-zinc-900/60 px-4 py-3 transition-colors hover:border-zinc-600 hover:bg-zinc-900 rounded-none"
    >
      {active && activeRun ? (
        <RunStatusBadge status={activeRun.status} />
      ) : lastRun ? (
        <RunStatusBadge status={lastRun.status} />
      ) : (
        <IconBadge hint={t("builder.card.neverBuilt")} tone="muted">
          <Hammer className="h-3.5 w-3.5" />
        </IconBadge>
      )}

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-white">{p.name}</span>
          <CardBadges project={p} />
          <div className="hidden min-w-0 items-center gap-1 md:flex">
            {p.tags.slice(0, CARD_TAGS).map((tag) => (
              <TagBadge key={tag} tag={tag} />
            ))}
            {hiddenTags > 0 && <span className="text-[10px] text-zinc-500">+{hiddenTags}</span>}
          </div>
        </div>
        <p className="truncate font-mono text-[11px] text-zinc-500" title={`${p.context_dir} · ${p.dockerfile}`}>
          {shortPath(p.context_dir)}
          {p.dockerfile !== "Dockerfile" ? ` · ${p.dockerfile}` : ""}
          {p.target ? t("builder.card.targetSegment", { target: p.target }) : ""}
        </p>
      </div>

      {/* Last result */}
      <div className="hidden shrink-0 text-right text-[11px] text-zinc-400 lg:block" title={lastRun ? formatWhen(lastRun.queued_at) : undefined}>
        {lastRun ? (
          <>
            <div>{timeAgo(lastRun.queued_at)}</div>
            <div className="font-mono text-zinc-500">
              {formatMs(runElapsedMs(lastRun, Date.now()))}
              {lastRun.image_size != null ? ` · ${formatBytes(lastRun.image_size)}` : ""}
            </div>
          </>
        ) : (
          <div className="text-zinc-600">{t("builder.card.neverBuilt")}</div>
        )}
      </div>

      {active && activeRun && <LiveProgress run={activeRun} />}

      <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
        <Button
          size="sm"
          variant="primary"
          className="rounded-none"
          onClick={stop(() => onBuild(p))}
          title={t("builder.card.buildTitle")}
        >
          <Zap className="h-3.5 w-3.5" /> {t("builder.card.buildButton")}
        </Button>
        <IconAction title={t("builder.card.buildNoCacheTitle")} onClick={() => onBuildNoCache(p)}>
          <Hammer className="h-4 w-4" />
        </IconAction>
        {active && activeRun && (
          <IconAction title={t("builder.card.cancelTitle")} onClick={() => onCancel(activeRun.id)} danger>
            <Square className="h-4 w-4" />
          </IconAction>
        )}
        <IconAction title={t("builder.card.editTitle")} onClick={() => onEdit(p)}>
          <Pencil className="h-4 w-4" />
        </IconAction>
        <IconAction title={t("builder.card.deleteTitle")} onClick={() => onDelete(p)} danger>
          <Trash2 className="h-4 w-4" />
        </IconAction>
      </div>
    </div>
  );
};

export const BuilderProjectCard = React.memo(BuilderProjectCardImpl);
BuilderProjectCard.displayName = "BuilderProjectCard";
