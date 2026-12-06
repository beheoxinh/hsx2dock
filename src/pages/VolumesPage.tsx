import { useModal } from "../components/ui/ModalContext";
import { useToast } from "../components/ui/Toast";
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../i18n";
import { motion, AnimatePresence } from "framer-motion";
import { HardDrive, Plus, Trash2, Search, X, AlertTriangle, Copy, Check } from "lucide-react";
import { Card } from "../components/ui/Card";
import { SkeletonList } from "../components/ui/Skeleton";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { api } from "../lib/api";

/** Docker names anonymous volumes with a random 64-hex id; `prune_volumes` only removes these. */
const isAnonymousVolume = (name: string) => /^[0-9a-f]{64}$/.test(name);
import { formatBytes } from "../lib/utils";
import type { VolumeItem, DaemonState } from "../types";
import { EngineGate } from "../components/ui/EngineGate";
import { useProgressiveList } from "../hooks/useProgressiveList";
import { useListSort } from "../hooks/useListSort";
import { SortControl } from "../components/ui/SortControl";
import { sortItems } from "../lib/listSort";

const VOLUME_SORT_KEYS = ["name", "size", "driver", "in_use"] as const;
const VOLUME_SORT_GETTERS = {
  name: (v: VolumeItem) => v.name,
  size: (v: VolumeItem) => v.size,
  driver: (v: VolumeItem) => v.driver,
  in_use: (v: VolumeItem) => Boolean(v.in_use),
};

interface VolumesPageProps {
  refreshKey?: number;
  /** Engine state — the page renders an EngineGate panel unless Running. */
  daemonState?: DaemonState;
}

export const VolumesPage: React.FC<VolumesPageProps> = ({
  refreshKey,
  daemonState = "Running",
}) => {
  const { t } = useTranslation();
  const modal = useModal();
  const toast = useToast();
  const volumeSortOptions = useMemo(
    () => [
      { key: "name" as const, label: t("volumes.sort.name") },
      { key: "size" as const, label: t("volumes.sort.size") },
      { key: "driver" as const, label: t("volumes.sort.driver") },
      { key: "in_use" as const, label: t("volumes.sort.inUse") },
    ],
    [t]
  );
  const [volumes, setVolumes] = useState<VolumeItem[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [newVolumeName, setNewVolumeName] = useState("");
  const [newDriver, setNewDriver] = useState("local");
  const [creating, setCreating] = useState(false);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [autoPrune, setAutoPrune] = useState(false);
  const [pruningAuto, setPruningAuto] = useState(false);

  const loadVolumes = async (checkAutoPrune: boolean = true) => {
    try {
      setLoading(true);
      setLoadError(null);
      const list = await api.listVolumes();
      setVolumes(list);

      if (checkAutoPrune) {
        try {
          const cfg = await api.getAppConfig();
          const enabled = !!cfg.auto_prune_isolated_volumes;
          setAutoPrune(enabled);

          // Backend prune_volumes only removes unused anonymous (64-hex) volumes;
          // named volumes are preserved even when unmounted.
          const hasAnonymousUnused = list.some(
            (v) => !v.protected && !v.in_use && isAnonymousVolume(v.name)
          );

          if (enabled && hasAnonymousUnused) {
            setPruningAuto(true);
            const count = await api.pruneVolumes();
            if (count > 0) {
              toast.success(
                t("volumes.autoPrune.cleanedTitle"),
                count === 1
                  ? t("volumes.autoPrune.cleanedBodyOne")
                  : t("volumes.autoPrune.cleanedBodyMany", { count })
              );
              const updated = await api.listVolumes();
              setVolumes(updated);
            }
          }
        } catch {
          // ignore background check errors
        } finally {
          setPruningAuto(false);
        }
      }
    } catch (e) {
      const msg = String(e);
      setLoadError(msg);
      toast.error(t("volumes.loadError.toastTitle"), msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadVolumes();
  }, [refreshKey]);

  const handleCopyPath = (path: string) => {
    navigator.clipboard.writeText(path);
    setCopiedPath(path);
    toast.success(t("volumes.copyPath.toastTitle"), path);
    setTimeout(() => {
      setCopiedPath((current) => (current === path ? null : current));
    }, 2000);
  };

  const handleToggleAutoPrune = async () => {
    const next = !autoPrune;
    setAutoPrune(next);
    try {
      await api.patchAppConfig({ auto_prune_isolated_volumes: next });
      toast.success(
        next ? t("volumes.autoPrune.enabledTitle") : t("volumes.autoPrune.disabledTitle"),
        next ? t("volumes.autoPrune.enabledBody") : t("volumes.autoPrune.disabledBody")
      );
      if (next) {
        await loadVolumes(true);
      }
    } catch (e) {
      setAutoPrune(!next);
      toast.error(t("volumes.autoPrune.updateFailed"), String(e));
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newVolumeName.trim()) return;

    try {
      setCreating(true);
      await api.createVolume(newVolumeName.trim(), newDriver.trim() || "local");
      setModalOpen(false);
      setNewVolumeName("");
      setNewDriver("local");
      await loadVolumes();
    } catch (err) {
      toast.error(t("volumes.create.failedTitle"), String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRemove = async (name: string) => {
    const confirmed = await modal.showConfirm(
      t("volumes.remove.confirmBody", { name }),
      t("volumes.remove.confirmTitle"),
      "danger"
    );
    if (!confirmed) return;
    try {
      // Never force on the first attempt; an in-use refusal offers the forced path.
      await api.removeVolume(name, false);
    } catch (err) {
      const message = String(err);
      if (!/in use|being used|must be forced|conflict|referenced/i.test(message)) {
        toast.error(t("volumes.remove.failedTitle"), message);
        return;
      }
      const forced = await modal.showConfirm(
        t("volumes.remove.forceBody", { error: message }),
        t("volumes.remove.forceTitle"),
        "danger"
      );
      if (!forced) return;
      try {
        await api.removeVolume(name, true);
      } catch (forceErr) {
        toast.error(t("volumes.remove.failedTitle"), String(forceErr));
        return;
      }
    }
    await loadVolumes();
  };

  const totalSize = volumes.reduce((sum, v) => sum + (v.size ?? 0), 0);

  const handlePrune = async () => {
    const hint = totalSize > 0 ? t("volumes.prune.confirmSizeHint", { size: formatBytes(totalSize) }) : "";
    const confirmed = await modal.showConfirm(
      t("volumes.prune.confirmBody", { hint }),
      t("volumes.prune.confirmTitle"),
      "warning"
    );
    if (!confirmed) return;
    try {
      const deletedCount = await api.pruneVolumes();
      toast.success(t("volumes.prune.doneTitle"), t("volumes.prune.doneBody", { count: deletedCount }));
      await loadVolumes();
    } catch (err) {
      toast.error(t("volumes.prune.errorTitle"), String(err));
    }
  };

  // Kind-managed volumes belong to cluster nodes and are managed through Kubernetes.
  // Hide them from the user's volume list so core cluster state is kept out of sight.
  const [sort, setSort] = useListSort("volumes", VOLUME_SORT_KEYS, { key: "name", dir: "asc" });
  const filteredVolumes = sortItems(
    volumes.filter((v) => !v.protected && v.name.toLowerCase().includes(search.toLowerCase())),
    VOLUME_SORT_GETTERS,
    sort,
    (v) => v.name
  );

  // Engine off → designed feature panel instead of fetch errors.
  const progressive = useProgressiveList(filteredVolumes, `${search}|${sort.key}|${sort.dir}`);

  if (daemonState !== "Running") {
    return (
      <EngineGate state={daemonState} resource="volumes">
        {null}
      </EngineGate>
    );
  }

  return (
    <div className="p-8 space-y-6 max-w-7xl mx-auto h-full flex flex-col">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">{t("volumes.title")}</h2>
          <p className="text-sm text-zinc-400 mt-1">
            {t("volumes.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative w-64">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              placeholder={t("volumes.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-9 pl-9 pr-4 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-blue-500"
            />
          </div>

          <SortControl value={sort} options={volumeSortOptions} onChange={setSort} label={t("volumes.sort.label")} />

          {/* Auto-prune Anonymous Volumes Toggle */}
          <button
            type="button"
            onClick={handleToggleAutoPrune}
            title={
              autoPrune
                ? t("volumes.autoPrune.onTooltip")
                : t("volumes.autoPrune.offTooltip")
            }
            className={`flex items-center gap-2 h-9 px-3 rounded-none border text-xs font-medium transition-all ${
              autoPrune
                ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20 shadow-sm shadow-emerald-500/10"
                : "bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full transition-colors ${
                autoPrune
                  ? pruningAuto
                    ? "bg-emerald-400 animate-ping"
                    : "bg-emerald-400"
                  : "bg-zinc-600"
              }`}
            />
            <span className="whitespace-nowrap font-medium">{t("volumes.autoPrune.label")}</span>
            <div
              className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer rounded-none border-2 border-transparent transition-colors duration-200 ease-in-out ${
                autoPrune ? "bg-emerald-500" : "bg-zinc-700"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-3 w-3 transform rounded-none bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                  autoPrune ? "translate-x-3" : "translate-x-0"
                }`}
              />
            </div>
          </button>

          <Button variant="outline" size="sm" onClick={handlePrune} className="gap-2">
            <Trash2 className="w-4 h-4 text-rose-400" />
            <span>{t("volumes.prune.button")}</span>
          </Button>

          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setNewVolumeName("");
              setNewDriver("local");
              setModalOpen(true);
            }}
            className="gap-2"
          >
            <Plus className="w-4 h-4" />
            <span>{t("volumes.create.button")}</span>
          </Button>
        </div>
      </div>

      {/* Volumes List */}
      <div className="flex-1 overflow-y-auto space-y-3 pb-8">
        {loading && volumes.length === 0 && <SkeletonList rows={4} actions={4} />}
        {loadError && (
          <div className="p-4 border border-rose-500/30 bg-rose-500/10 rounded-none flex items-center justify-between gap-3 text-xs text-rose-300">
            <span className="truncate">{t("volumes.loadError.inline", { error: loadError })}</span>
            <Button variant="outline" size="sm" onClick={() => loadVolumes(false)} className="shrink-0">
              {t("common.app.retry")}
            </Button>
          </div>
        )}
        <AnimatePresence>
          {progressive.visible.map((vol) => (
            <motion.div
              key={vol.name}
              layout={progressive.animate}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98 }}
            >
              <Card className="rounded-none flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 hover:border-zinc-700/80 transition-all">
                <div className="flex items-start gap-3.5 min-w-0 flex-1">
                  <div className="w-10 h-10 rounded-none bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 shrink-0 mt-0.5">
                    <HardDrive className="w-5 h-5" />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {vol.in_use ? (
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-none bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 shrink-0">
                          {t("volumes.badge.inUse")}
                        </span>
                      ) : (
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-none bg-zinc-800 text-zinc-400 border border-zinc-700/60 shrink-0">
                          {t("volumes.badge.isolated")}
                        </span>
                      )}
                      {vol.protected && (
                        <span className="text-[10px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded-none bg-sky-500/10 text-sky-300 border border-sky-500/30 shrink-0">
                          {t("volumes.badge.kind")}
                        </span>
                      )}
                      <span className="font-semibold text-white tracking-tight text-sm truncate">
                        {vol.name}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 text-xs text-zinc-400 mt-1.5">
                      <span className="px-1.5 py-0.5 rounded-none bg-zinc-800/80 text-zinc-300 text-[11px] font-mono shrink-0">
                        {vol.driver}
                      </span>
                      {typeof vol.size === "number" && (
                        <span className="flex items-center gap-1 font-sans text-zinc-300 text-xs shrink-0">
                          {formatBytes(vol.size)}
                          {vol.restricted_dirs && vol.restricted_dirs > 0 ? (
                            <span
                              className="flex items-center gap-1 text-amber-400"
                              title={t("volumes.badge.partialTooltip", { count: vol.restricted_dirs })}
                            >
                              <AlertTriangle className="w-3 h-3" />
                              {t("volumes.badge.partial")}
                            </span>
                          ) : null}
                        </span>
                      )}

                      {/* Mountpoint Path - smaller font, full width towards the right, with copy button in front */}
                      <div className="flex items-center gap-1.5 min-w-0 flex-1 ml-1 group/path">
                        <button
                          type="button"
                          onClick={() => handleCopyPath(vol.mountpoint)}
                          title={t("volumes.copyPath.tooltip")}
                          className="p-1 rounded-none text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 transition-all shrink-0 opacity-70 group-hover/path:opacity-100"
                        >
                          {copiedPath === vol.mountpoint ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <span
                          className="font-mono text-[11px] text-zinc-400 truncate flex-1 hover:text-zinc-200 transition-colors"
                          title={vol.mountpoint}
                        >
                          {vol.mountpoint}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0 self-end sm:self-center ml-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemove(vol.name)}
                    disabled={vol.protected}
                    title={
                      vol.protected
                        ? t("volumes.actions.protectedTooltip")
                        : t("volumes.actions.removeTooltip")
                    }
                    className={
                      vol.protected
                        ? "text-zinc-600 cursor-not-allowed"
                        : "text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10"
                    }
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              </Card>
            </motion.div>
          ))}
        </AnimatePresence>
        {progressive.hasMore && <div ref={progressive.sentinelRef} className="h-8" aria-hidden="true" />}

        {!loading && !loadError && filteredVolumes.length === 0 && (
          <div className="py-16 text-center text-zinc-400">
            <HardDrive className="w-10 h-10 mx-auto text-zinc-400 mb-3" />
            <p className="font-medium text-white">{t("volumes.empty.title")}</p>
            <p className="text-xs text-zinc-400 mt-1">
              {t("volumes.empty.subtitle")}
            </p>
          </div>
        )}
      </div>

      {/* Create Modal */}
      <ModalShell
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        busy={creating}
        ariaLabel={t("volumes.createModal.title")}
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-lg text-white">{t("volumes.createModal.title")}</h3>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setModalOpen(false)}
            disabled={creating}
            title={t("common.app.close")}
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("volumes.createModal.nameLabel")}
            </label>
            <input
              type="text"
              placeholder={t("volumes.createModal.namePlaceholder")}
              value={newVolumeName}
              onChange={(e) => setNewVolumeName(e.target.value)}
              required
              className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("volumes.createModal.driverLabel")}
            </label>
            <input
              type="text"
              value={newDriver}
              onChange={(e) => setNewDriver(e.target.value)}
              className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="pt-2 flex justify-end gap-3">
            <Button type="button" variant="ghost" onClick={() => setModalOpen(false)} disabled={creating}>
              {t("common.app.cancel")}
            </Button>
            <Button type="submit" variant="primary" isLoading={creating}>
              {t("common.app.create")}
            </Button>
          </div>
        </form>
      </ModalShell>
    </div>
  );
};
