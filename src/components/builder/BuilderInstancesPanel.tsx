import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Check, Container, Cpu, Loader2, Play, Plus, RefreshCw, Square, Star, Trash2 } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { useModal } from "../ui/ModalContext";
import { DialogShell, IconAction, IconBadge, inputClass } from "../compose/composeUi";
import { api } from "../../lib/api";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import {
  canRemoveBuilder,
  formatLastActivity,
  isNodeRunning,
  nodeSummary,
  parseDriverOptions,
  parsePlatforms,
  validateBuilderName,
} from "../../lib/builderTools";
import type { BuilderInstance, BuilderInstanceAction, CreateBuilderInstance } from "../../types";
import { sectionLabel } from "./builderUi";

/** Platform chips drawn per row before the "+N" overflow. */
const PLATFORM_CHIP_LIMIT = 6;

/** Distinct platforms across a builder's nodes, native first as the backend reports them. */
function platformsOf(b: BuilderInstance): string[] {
  const out: string[] = [];
  for (const n of b.nodes) for (const p of n.platforms) if (!out.includes(p)) out.push(p);
  return out;
}

function buildkitVersion(b: BuilderInstance): string {
  const v = b.nodes.find((n) => n.version)?.version;
  return v ? v : "—";
}

/**
 * Buildx builders as full-width rows, with the actions each one allows. Loads
 * on mount (the section opening) and on the refresh button only; no polling.
 */
export const BuilderInstancesPanel: React.FC = () => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const [instances, setInstances] = useState<BuilderInstance[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** "name:action" while that request runs; only that button shows a spinner. */
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [showNew, setShowNew] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setInstances(await api.builderInstances());
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (b: BuilderInstance, action: BuilderInstanceAction) => {
    if (action === "rm") {
      const ok = await modal.showConfirm(
        t("builder.instances.removeBody", { name: b.name }),
        t("builder.instances.removeTitle"),
        "warning"
      );
      if (!ok) return;
    }
    setBusy(`${b.name}:${action}`);
    try {
      setInstances(await api.builderInstanceAction(b.name, action));
      toast.success(t(`builder.instances.actionDone.${action}`, { name: b.name }));
    } catch (e) {
      toast.error(t("builder.instances.actionFailed", { name: b.name, action }), String(e));
    } finally {
      setBusy(null);
    }
  };

  const create = async (options: CreateBuilderInstance) => {
    setCreating(true);
    try {
      setInstances(await api.builderInstanceCreate(options));
      toast.success(
        t("builder.instances.created", { name: options.name }),
        options.bootstrap ? t("builder.instances.startedAndReady") : undefined
      );
      setShowNew(false);
    } catch (e) {
      toast.error(t("builder.instances.createFailed"), String(e));
    } finally {
      setCreating(false);
    }
  };

  const isBusy = (b: BuilderInstance, action: string) => busy === `${b.name}:${action}`;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-white">{t("builder.instances.title")}</h3>
        <span className="text-xs text-zinc-500">{t("builder.instances.subtitle")}</span>
        <div className="ml-auto flex items-center gap-2">
          <IconAction title={t("builder.instances.refreshTitle")} onClick={() => void refresh()} disabled={loading}>
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </IconAction>
          <Button size="sm" variant="primary" className="rounded-none" onClick={() => setShowNew(true)}>
            <Plus className="h-3.5 w-3.5" /> {t("builder.instances.newBuilder")}
          </Button>
        </div>
      </div>

      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 break-words">{error}</p>}

      {instances === null ? (
        <div className="space-y-2">
          {[0, 1].map((i) => (
            <div key={i} className="h-[60px] border border-zinc-800 bg-zinc-900/40" />
          ))}
        </div>
      ) : instances.length === 0 ? (
        <div className="border border-dashed border-zinc-800 py-12 text-center text-sm text-zinc-500">
          {t("builder.instances.empty")}
        </div>
      ) : (
        <ul className="space-y-2">
          {instances.map((b) => {
            const platforms = platformsOf(b);
            const running = b.nodes.some((n) => isNodeRunning(n.status));
            const removable = canRemoveBuilder(b.driver);
            const DriverIcon = b.driver === "docker" ? Cpu : Container;
            return (
              <li
                key={b.name}
                className={cn(
                  "grid grid-cols-[auto_1fr_auto] items-center gap-3 border bg-zinc-900/50 px-3 py-2.5",
                  b.current ? "border-indigo-500/50" : "border-zinc-800"
                )}
              >
                <IconBadge hint={b.driver === "docker" ? t("builder.instances.driverDocker") : t("builder.instances.driverOther", { driver: b.driver })} tone={running ? "success" : "muted"}>
                  <DriverIcon className="h-3.5 w-3.5" />
                </IconBadge>

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-mono text-sm font-medium text-zinc-100">{b.name}</span>
                    {b.current && (
                      <span
                        title={t("builder.instances.currentTitle")}
                        className="inline-flex items-center gap-1 border border-indigo-500/40 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-300 rounded-none"
                      >
                        <Star className="h-2.5 w-2.5" /> {t("builder.instances.currentBadge")}
                      </span>
                    )}
                    <span className="text-[11px] text-zinc-500">{b.driver}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
                    <span title={b.nodes.map((n) => `${n.name}: ${n.status}`).join("\n")}>
                      <span className={running ? "text-emerald-300" : "text-zinc-500"}>●</span> {nodeSummary(b.nodes)}
                    </span>
                    <span title={t("builder.instances.versionTitle")}>BuildKit {buildkitVersion(b)}</span>
                    <span title={t("builder.instances.lastActivityTitle")}>{t("builder.instances.activeAgo", { when: formatLastActivity(b.last_activity) })}</span>
                    <span className="flex min-w-0 flex-wrap gap-1">
                      {platforms.length === 0 && <span className="text-zinc-600">{t("builder.instances.noPlatforms")}</span>}
                      {platforms.slice(0, PLATFORM_CHIP_LIMIT).map((p) => (
                        <span key={p} className="border border-zinc-700 bg-zinc-800/70 px-1 font-mono text-[10px] text-zinc-300">
                          {p}
                        </span>
                      ))}
                      {platforms.length > PLATFORM_CHIP_LIMIT && (
                        <span className="text-zinc-500" title={platforms.join(", ")}>
                          +{platforms.length - PLATFORM_CHIP_LIMIT}
                        </span>
                      )}
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <IconAction title={b.current ? t("builder.instances.alreadyCurrent") : t("builder.instances.useAsCurrent")} disabled={b.current || busy !== null} onClick={() => void act(b, "use")}>
                    {isBusy(b, "use") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  </IconAction>
                  {removable && !running && (
                    <IconAction title={t("builder.instances.startTitle")} disabled={busy !== null} onClick={() => void act(b, "bootstrap")}>
                      {isBusy(b, "bootstrap") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    </IconAction>
                  )}
                  {removable && running && (
                    <IconAction title={t("builder.instances.stopTitle")} disabled={busy !== null} onClick={() => void act(b, "stop")}>
                      {isBusy(b, "stop") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                    </IconAction>
                  )}
                  {removable && (
                    <IconAction title={t("builder.instances.removeThisTitle")} danger disabled={busy !== null} onClick={() => void act(b, "rm")}>
                      {isBusy(b, "rm") ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    </IconAction>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {showNew && (
        <NewBuilderDialog creating={creating} onClose={() => !creating && setShowNew(false)} onCreate={(o) => void create(o)} />
      )}
    </section>
  );
};

interface NewBuilderDialogProps {
  creating: boolean;
  onClose: () => void;
  onCreate: (options: CreateBuilderInstance) => void;
}

const DRIVERS = [
  { value: "docker-container", labelKey: "builder.instances.new.driverContainer" },
  { value: "docker", labelKey: "builder.instances.new.driverDocker" },
] as const;

/** Name, driver, platforms, driver options; creating can bootstrap, which takes minutes. */
const NewBuilderDialog: React.FC<NewBuilderDialogProps> = ({ creating, onClose, onCreate }) => {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [driver, setDriver] = useState<string>("docker-container");
  const [platformText, setPlatformText] = useState("");
  const [optsText, setOptsText] = useState("");
  const [useIt, setUseIt] = useState(true);
  const [bootstrap, setBootstrap] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const platforms = useMemo(() => parsePlatforms(platformText), [platformText]);
  const opts = useMemo(() => parseDriverOptions(optsText), [optsText]);

  const submit = () => {
    const nameError = validateBuilderName(name);
    if (nameError) return setFormError(nameError);
    if (platforms.invalid.length) return setFormError(t("builder.instances.new.invalidPlatforms", { platforms: platforms.invalid.join(", ") }));
    if (opts.errors.length) return setFormError(opts.errors[0]);
    setFormError(null);
    onCreate({
      name: name.trim(),
      driver,
      platforms: platforms.platforms,
      driver_opts: opts.opts,
      use_it: useIt,
      bootstrap,
    });
  };

  return (
    <DialogShell
      title={t("builder.instances.new.title")}
      subtitle={t("builder.instances.new.subtitle")}
      icon={<Box className="h-4 w-4" />}
      onClose={onClose}
      footer={
        <>
          <Button size="sm" variant="ghost" className="rounded-none" disabled={creating} onClick={onClose}>
            {t("common.app.cancel")}
          </Button>
          <Button size="sm" variant="primary" className="rounded-none" disabled={creating} onClick={submit}>
            {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            {creating ? (bootstrap ? t("builder.instances.new.starting") : t("builder.instances.new.creating")) : t("builder.instances.new.create")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-xs">
        <label className="block">
          <span className={sectionLabel}>{t("builder.instances.new.name")}</span>
          <input
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("builder.instances.new.namePlaceholder")}
            autoFocus
            disabled={creating}
          />
        </label>

        <label className="block">
          <span className={sectionLabel}>{t("builder.instances.new.driver")}</span>
          <select className={cn(inputClass, "rounded-none")} value={driver} onChange={(e) => setDriver(e.target.value)} disabled={creating}>
            {DRIVERS.map((d) => (
              <option key={d.value} value={d.value}>
                {t(d.labelKey)}
              </option>
            ))}
          </select>
        </label>

        <div className="block">
          <span className={sectionLabel}>{t("builder.instances.new.platforms")}</span>
          <input
            className={inputClass}
            value={platformText}
            onChange={(e) => setPlatformText(e.target.value)}
            placeholder={t("builder.instances.new.platformsPlaceholder")}
            disabled={creating}
          />
          {platforms.platforms.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {platforms.platforms.map((p) => (
                <span key={p} className="border border-zinc-700 bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                  {p}
                </span>
              ))}
            </div>
          )}
        </div>

        <label className="block">
          <span className={sectionLabel}>{t("builder.instances.new.driverOpts")}</span>
          <textarea
            className={cn(inputClass, "h-20 resize-y py-1.5 font-mono")}
            value={optsText}
            onChange={(e) => setOptsText(e.target.value)}
            placeholder={"image=moby/buildkit:latest\nnetwork=host"}
            disabled={creating}
          />
          <span className="mt-1 block text-[11px] text-zinc-500">
            {t("builder.instances.new.driverOptsHintPrefix")}
            <code className="text-zinc-300">image=moby/buildkit:latest</code>
            {t("builder.instances.new.driverOptsHintOr")}
            <code className="text-zinc-300">network=host</code>.
          </span>
        </label>

        <div className="flex flex-col gap-2 border border-zinc-800 bg-zinc-900/40 p-3">
          <label className="flex items-center gap-2 text-zinc-300">
            <input type="checkbox" checked={useIt} onChange={(e) => setUseIt(e.target.checked)} disabled={creating} />
            {t("builder.instances.new.useIt")}
          </label>
          <label className="flex items-center gap-2 text-zinc-300">
            <input type="checkbox" checked={bootstrap} onChange={(e) => setBootstrap(e.target.checked)} disabled={creating} />
            {t("builder.instances.new.bootstrap")}
          </label>
        </div>

        {formError && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-200">{formError}</p>}
      </div>
    </DialogShell>
  );
};
