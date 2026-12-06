import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileCog, FolderOpen, History, ListTree, Hammer, Square, X, RotateCw } from "lucide-react";
import { Button } from "../ui/Button";
import { useModal } from "../ui/ModalContext";
import { IconAction, InfoCell } from "../compose/composeUi";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { refreshProjects, useBuilderSelector } from "../../lib/builderStore";
import { cn } from "../../lib/utils";
import { isActiveStatus } from "../../lib/builderSteps";
import { isRemoteContext } from "../../lib/builderProject";
import { useTranslation } from "../../i18n";
import type { BuildProject, BuildRun } from "../../types";
import { BuildRunView } from "./BuildRunView";
import { BuildHistoryTab } from "./BuildHistoryTab";
import { ProjectForm } from "./ProjectForm";
import { FilesTab } from "./FilesTab";
import { RunStatusBadge, runStatusLabel, shortPath, TagBadge } from "./builderUi";

export type BuilderDrawerTab = "build" | "history" | "config" | "files";

export interface BuilderDrawerProps {
  project: BuildProject;
  initialTab?: BuilderDrawerTab;
  onClose: () => void;
  onBuild: (p: BuildProject, noCache: boolean) => void;
  onCancel: (runId: string) => void;
}

/**
 * Everything about one build project: the live or latest run, the run history
 * and the project settings. Opens from a card; the run data lives in the store.
 */
export const BuilderDrawer: React.FC<BuilderDrawerProps> = ({
  project: p,
  initialTab = "build",
  onClose,
  onBuild,
  onCancel,
}) => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const [tab, setTab] = useState<BuilderDrawerTab>(initialTab);
  const [pickedRunId, setPickedRunId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [filesDirty, setFilesDirty] = useState(false);
  const confirmingRef = useRef(false);
  const runs = useBuilderSelector((s) => s.runs);
  const remote = isRemoteContext(p.context_dir);
  const tabs: { key: BuilderDrawerTab; label: string; icon: React.ReactNode; localOnly?: boolean }[] = [
    { key: "build", label: t("builder.drawer.tab.build"), icon: <ListTree className="h-3.5 w-3.5" /> },
    { key: "history", label: t("builder.drawer.tab.history"), icon: <History className="h-3.5 w-3.5" /> },
    { key: "files", label: t("builder.drawer.tab.files"), icon: <FolderOpen className="h-3.5 w-3.5" />, localOnly: true },
    { key: "config", label: t("builder.drawer.tab.config"), icon: <FileCog className="h-3.5 w-3.5" /> },
  ];
  const visibleTabs = tabs.filter((tb) => !(tb.localOnly && remote));

  const confirmLeaveFiles = useCallback(async (): Promise<boolean> => {
    if (tab !== "files" || !filesDirty) return true;
    if (confirmingRef.current) return false;
    confirmingRef.current = true;
    try {
      return await modal.showConfirm(
        t("builder.drawer.unsavedBody"),
        t("builder.drawer.unsavedTitle"),
        "warning"
      );
    } finally {
      confirmingRef.current = false;
    }
  }, [tab, filesDirty, modal, t]);

  const requestClose = useCallback(async () => {
    if (!(await confirmLeaveFiles())) return;
    onClose();
  }, [confirmLeaveFiles, onClose]);

  const requestTab = useCallback(
    async (next: BuilderDrawerTab) => {
      if (next === tab) return;
      if (!(await confirmLeaveFiles())) return;
      if (tab === "files") setFilesDirty(false);
      setTab(next);
    },
    [tab, confirmLeaveFiles]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void requestClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);

  // This project's runs, newest first.
  const projectRuns = useMemo(
    () =>
      Object.values(runs)
        .filter((r) => r.project_id === p.id)
        .sort((a, b) => b.queued_at - a.queued_at),
    [runs, p.id]
  );
  const activeRun = projectRuns.find((r) => isActiveStatus(r.status)) ?? null;
  const latestRun = projectRuns[0] ?? null;
  const picked: BuildRun | null = pickedRunId ? runs[pickedRunId] ?? null : null;
  const shownRun: BuildRun | null = picked ?? activeRun ?? latestRun;

  const save = async (next: BuildProject) => {
    setSaving(true);
    try {
      await api.builderSaveProject(next);
      toast.success(t("builder.drawer.projectSaved"), next.name);
      await refreshProjects();
    } catch (e) {
      toast.error(t("builder.drawer.saveFailed"), String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => void requestClose()}>
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t("builder.drawer.ariaLabel", { name: p.name })}
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-[min(1120px,94vw)] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl rounded-none"
      >
        {/* Header */}
        <div className="border-b border-zinc-800 px-5 py-3">
          <div className="flex items-center gap-3">
            {shownRun ? (
              <RunStatusBadge status={shownRun.status} className="h-9 w-9" />
            ) : (
              <span className="flex h-9 w-9 shrink-0 items-center justify-center border border-zinc-800 bg-zinc-900 text-zinc-500">
                <Hammer className="h-4 w-4" />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold text-white">{p.name}</h2>
              <p className="truncate font-mono text-[11px] text-zinc-500" title={p.context_dir}>
                {shortPath(p.context_dir, 100)} · {p.dockerfile}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <IconAction title={t("builder.drawer.closeTitle")} onClick={() => void requestClose()}>
                <X className="h-4 w-4" />
              </IconAction>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 divide-zinc-800 border border-zinc-800 sm:grid-cols-4 sm:divide-x">
            <InfoCell label={t("builder.drawer.lastBuild")}>{latestRun ? runStatusLabel(latestRun.status) : t("builder.drawer.never")}</InfoCell>
            <InfoCell label={t("builder.drawer.runs")}>{projectRuns.length}</InfoCell>
            <InfoCell label={t("builder.drawer.target")}>{p.target || t("builder.drawer.lastStage")}</InfoCell>
            <InfoCell label={t("builder.drawer.tags")} title={p.tags.join(", ")}>
              <span className="flex flex-wrap gap-1">
                {p.tags.slice(0, 3).map((tag) => (
                  <TagBadge key={tag} tag={tag} />
                ))}
                {p.tags.length > 3 && <span className="text-zinc-500">+{p.tags.length - 3}</span>}
              </span>
            </InfoCell>
          </div>
        </div>

        {/* Tabs */}
        <div role="tablist" className="flex gap-0 overflow-x-auto border-b border-zinc-800 px-3">
          {visibleTabs.map((tb) => (
            <button
              key={tb.key}
              type="button"
              role="tab"
              aria-selected={tab === tb.key}
              onClick={() => void requestTab(tb.key)}
              className={cn(
                "flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs",
                tab === tb.key ? "border-indigo-500 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200"
              )}
            >
              {tb.icon}
              {tb.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {tab === "build" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" className="rounded-none" onClick={() => onBuild(p, false)}>
                  <RotateCw className="h-3.5 w-3.5" /> {t("builder.drawer.rebuild")}
                </Button>
                <Button size="sm" variant="outline" className="rounded-none" onClick={() => onBuild(p, true)}>
                  <Hammer className="h-3.5 w-3.5" /> {t("builder.drawer.rebuildNoCache")}
                </Button>
                {activeRun && (
                  <Button size="sm" variant="danger" className="rounded-none" onClick={() => onCancel(activeRun.id)}>
                    <Square className="h-3.5 w-3.5" /> {t("common.app.cancel")}
                  </Button>
                )}
                {picked && (
                  <Button size="sm" variant="ghost" className="rounded-none" onClick={() => setPickedRunId(null)}>
                    {t("builder.drawer.backToLatest")}
                  </Button>
                )}
              </div>
              {shownRun ? (
                <BuildRunView key={shownRun.id} run={shownRun} />
              ) : (
                <p className="border border-dashed border-zinc-800 py-12 text-center text-sm text-zinc-500">
                  {t("builder.drawer.noBuildYet")}
                </p>
              )}
            </div>
          )}
          {tab === "history" && (
            <BuildHistoryTab
              project={p}
              onOpenRun={(id) => {
                setPickedRunId(id);
                setTab("build");
              }}
            />
          )}
          {tab === "files" && !remote && <FilesTab key={p.id} project={p} onDirtyChange={setFilesDirty} />}
          {tab === "config" && (
            <ProjectForm
              key={p.updated_at}
              initial={p}
              saving={saving}
              submitLabel={t("builder.form.saveProject")}
              onSubmit={save}
            />
          )}
        </div>
      </aside>
    </div>
  );
};
