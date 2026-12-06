import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Container, Database, FileCog, Hammer, PackagePlus, Settings } from "lucide-react";
import { Button } from "../components/ui/Button";
import { useToast } from "../components/ui/Toast";
import { useModal } from "../components/ui/ModalContext";
import { EngineGate } from "../components/ui/EngineGate";
import { BuilderProjectCard } from "../components/builder/BuilderProjectCard";
import { BuilderDrawer, type BuilderDrawerTab } from "../components/builder/BuilderDrawer";
import { ProjectDialog } from "../components/builder/ProjectDialog";
import { BuilderInstancesPanel } from "../components/builder/BuilderInstancesPanel";
import { EmulationPanel } from "../components/builder/EmulationPanel";
import { BuildCachePanel } from "../components/builder/BuildCachePanel";
import { api } from "../lib/api";
import {
  applyRunSnapshot,
  forgetRuns,
  markBuilderSeen,
  refreshProjects,
  refreshRuns,
  refreshStatus,
  setMaxParallel,
  startBuilderSync,
  takeNewProjectRequest,
  useBuilderSelector,
} from "../lib/builderStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { isActiveStatus } from "../lib/builderSteps";
import { cn } from "../lib/utils";
import { useTranslation } from "../i18n";
import type { BuildProject, BuildRun, DaemonState } from "../types";

interface BuilderPageProps {
  /** Engine state — the page renders an EngineGate panel unless Running. */
  daemonState?: DaemonState;
  /** Opens the Settings tab, where buildx can be installed. */
  onOpenSettings?: () => void;
}

const PARALLEL_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8];

type DialogState = { mode: "new" } | { mode: "edit"; project: BuildProject } | null;

type BuilderSection = "projects" | "builders" | "cache";

/** The section survives a remount (leaving the page and coming back), like the Settings tab. */
let lastBuilderSection: BuilderSection = "projects";

/**
 * Build projects as full-width rows, with a drawer per project. Builds run
 * through buildx (BuildKit) when it is installed, otherwise the classic
 * builder. Live updates come from the Builder store, not from this page.
 * The Builders and Cache sections manage BuildKit instances and their cache.
 */
export const BuilderPage: React.FC<BuilderPageProps> = ({ daemonState = "Running", onOpenSettings }) => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const engineUp = daemonState === "Running";
  const projects = useBuilderSelector((s) => s.projects);
  const projectsLoaded = useBuilderSelector((s) => s.projectsLoaded);
  const runs = useBuilderSelector((s) => s.runs);
  const status = useBuilderSelector((s) => s.status);
  const [section, setSectionState] = useState<BuilderSection>(lastBuilderSection);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<BuilderDrawerTab>("build");
  const [dialog, setDialog] = useState<DialogState>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const setSection = (next: BuilderSection) => {
    lastBuilderSection = next;
    setSectionState(next);
  };

  // On mount: the page is opened, so the failure badge is cleared; the
  // "New build project" request from the Images page is taken once.
  useEffect(() => {
    startBuilderSync();
    markBuilderSeen();
    if (takeNewProjectRequest()) setDialog({ mode: "new" });
    const reload = () =>
      Promise.all([refreshStatus(), refreshProjects(), refreshRuns()])
        .then(() => setLoadError(null))
        .catch((e) => setLoadError(String(e)));
    void reload();
  }, []);

  // The latest run and the active run of each project, from the summaries.
  const byProject = useMemo(() => {
    const out = new Map<string, { last: BuildRun | null; active: BuildRun | null }>();
    for (const r of Object.values(runs)) {
      const entry = out.get(r.project_id) ?? { last: null, active: null };
      if (!entry.last || r.queued_at > entry.last.queued_at) entry.last = r;
      if (isActiveStatus(r.status) && (!entry.active || r.queued_at > entry.active.queued_at)) entry.active = r;
      out.set(r.project_id, entry);
    }
    return out;
  }, [runs]);

  const selectedProject = selectedId ? projects.find((p) => p.id === selectedId) ?? null : null;
  const activeCount = useMemo(() => Object.values(runs).filter((r) => isActiveStatus(r.status)).length, [runs]);

  const openProject = useStableCallback((p: BuildProject) => {
    setDrawerTab("build");
    setSelectedId(p.id);
  });

  const startBuild = useCallback(
    async (p: BuildProject, noCache: boolean, openDrawer: boolean) => {
      try {
        const run = await api.builderStart(p.id, noCache ? { noCache: true } : {});
        applyRunSnapshot(run);
        if (openDrawer) {
          setDrawerTab("build");
          setSelectedId(p.id);
        }
      } catch (e) {
        toast.error(t("builder.page.toast.startFailed"), String(e));
      }
    },
    [toast, t]
  );

  const cancelRun = useCallback(
    (runId: string) => {
      api.builderCancel(runId).catch((e) => toast.error(t("builder.page.toast.cancelFailed"), String(e)));
    },
    [toast, t]
  );

  const deleteProject = useCallback(
    async (p: BuildProject) => {
      const ok = await modal.showConfirm(
        t("builder.page.confirm.deleteBody", { name: p.name }),
        t("builder.page.confirm.deleteTitle"),
        "warning"
      );
      if (!ok) return;
      try {
        await api.builderDeleteProject(p.id);
        forgetRuns(Object.values(runs).filter((r) => r.project_id === p.id).map((r) => r.id));
        if (selectedId === p.id) setSelectedId(null);
        toast.success(t("builder.page.toast.deleted"), p.name);
        await refreshProjects();
      } catch (e) {
        toast.error(t("builder.page.toast.deleteFailed"), String(e));
      }
    },
    [modal, runs, selectedId, toast, t]
  );

  // Card handlers keep one identity so memoised rows skip re-rendering.
  const buildCard = useStableCallback((p: BuildProject) => void startBuild(p, false, true));
  const buildNoCacheCard = useStableCallback((p: BuildProject) => void startBuild(p, true, true));
  const editCard = useStableCallback((p: BuildProject) => setDialog({ mode: "edit", project: p }));
  const deleteCard = useStableCallback((p: BuildProject) => void deleteProject(p));
  const cancelCard = useStableCallback((runId: string) => cancelRun(runId));

  if (!engineUp) {
    return (
      <EngineGate state={daemonState} resource={t("builder.page.gateResource")}>
        {null}
      </EngineGate>
    );
  }

  const parallel = status?.max_parallel ?? 1;
  const sections: { key: BuilderSection; label: string; icon: React.ReactNode }[] = [
    { key: "projects", label: t("builder.page.section.projects"), icon: <Hammer className="h-3.5 w-3.5" /> },
    { key: "builders", label: t("builder.page.section.builders"), icon: <Container className="h-3.5 w-3.5" /> },
    { key: "cache", label: t("builder.page.section.cache"), icon: <Database className="h-3.5 w-3.5" /> },
  ];

  return (
    <div className="mx-auto max-w-7xl space-y-5 p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">{t("builder.page.title")}</h2>
          <p className="mt-1 text-sm text-zinc-400">
            {t("builder.page.subtitle")}
          </p>
        </div>
        {section === "projects" && (
          <Button size="sm" variant="primary" className="rounded-none" onClick={() => setDialog({ mode: "new" })}>
            <PackagePlus className="h-4 w-4" /> {t("builder.page.newProject")}
          </Button>
        )}
      </div>

      {/* Sections */}
      <div role="tablist" aria-label={t("builder.page.sectionsAria")} className="flex gap-0 overflow-x-auto border-b border-zinc-800">
        {sections.map((s) => (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={section === s.key}
            onClick={() => setSection(s.key)}
            className={cn(
              "flex items-center gap-1.5 whitespace-nowrap border-b-2 px-4 py-2 text-xs",
              section === s.key ? "border-indigo-500 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200"
            )}
          >
            {s.icon}
            {s.label}
          </button>
        ))}
      </div>

      {section === "projects" && (
        <>
          {/* Engine status and concurrency */}
          <div className="flex flex-wrap items-center gap-3 border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs">
            {status === null ? (
              <span className="text-zinc-500">{t("builder.page.checkingBuildx")}</span>
            ) : status.buildx_installed ? (
              <span className="inline-flex items-center gap-1.5 border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-emerald-300">
                <Hammer className="h-3.5 w-3.5" /> BuildKit {status.buildx_version ? `· buildx ${status.buildx_version}` : "· buildx"}
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-200">
                <FileCog className="h-3.5 w-3.5" /> {t("builder.page.buildkitMissing")}
                {onOpenSettings && (
                  <Button size="sm" variant="ghost" className="h-6 rounded-none px-2 text-amber-200" onClick={onOpenSettings}>
                    <Settings className="h-3 w-3" /> {t("builder.page.openSettings")}
                  </Button>
                )}
              </span>
            )}
            <span className="ml-auto flex items-center gap-2 text-zinc-400">
              <label htmlFor="builder-parallel">{t("builder.page.parallelBuilds")}</label>
              <select
                id="builder-parallel"
                aria-label={t("builder.page.parallelBuilds")}
                value={parallel}
                disabled={status === null}
                onChange={(e) => {
                  setMaxParallel(Number(e.target.value)).catch((err) => toast.error(t("builder.page.toast.parallelFailed"), String(err)));
                }}
                className={cn("h-7 border border-zinc-700 bg-zinc-900 px-2 text-xs text-zinc-100 outline-none focus:border-blue-500 rounded-none")}
              >
                {PARALLEL_CHOICES.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <span className="text-zinc-500">{t("builder.page.activeCount", { count: activeCount })}</span>
            </span>
          </div>

          {loadError && (
            <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{loadError}</p>
          )}

          {!projectsLoaded ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-[68px] border border-zinc-800 bg-zinc-900/40" />
              ))}
            </div>
          ) : projects.length === 0 ? (
            <div className="border border-dashed border-zinc-800 py-20 text-center">
              <Hammer className="mx-auto mb-3 h-10 w-10 text-zinc-600" />
              <h3 className="text-lg font-semibold text-white">{t("builder.page.emptyTitle")}</h3>
              <p className="mx-auto mt-1 max-w-md text-sm text-zinc-400">
                {t("builder.page.emptyBody")}
              </p>
              <div className="mt-4">
                <Button size="sm" variant="primary" className="rounded-none" onClick={() => setDialog({ mode: "new" })}>
                  <PackagePlus className="h-4 w-4" /> {t("builder.page.newProject")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {projects.map((p) => {
                const entry = byProject.get(p.id);
                return (
                  <BuilderProjectCard
                    key={p.id}
                    project={p}
                    lastRun={entry?.last ?? null}
                    activeRun={entry?.active ?? null}
                    onOpen={openProject}
                    onBuild={buildCard}
                    onBuildNoCache={buildNoCacheCard}
                    onCancel={cancelCard}
                    onEdit={editCard}
                    onDelete={deleteCard}
                  />
                );
              })}
            </div>
          )}
        </>
      )}

      {section === "builders" && (
        <div className="space-y-6">
          <BuilderInstancesPanel />
          <EmulationPanel />
        </div>
      )}

      {section === "cache" && <BuildCachePanel />}

      {selectedProject && (
        <BuilderDrawer
          key={selectedProject.id}
          project={selectedProject}
          initialTab={drawerTab}
          onClose={() => setSelectedId(null)}
          onBuild={(p, noCache) => void startBuild(p, noCache, false)}
          onCancel={cancelRun}
        />
      )}

      {dialog && (
        <ProjectDialog
          project={dialog.mode === "edit" ? dialog.project : null}
          onClose={() => setDialog(null)}
          onSaved={() => setDialog(null)}
        />
      )}
    </div>
  );
};
