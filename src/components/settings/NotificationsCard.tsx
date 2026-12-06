import React, { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import { Card } from "../ui/Card";
import { Switch } from "../ui/Switch";
import { api } from "../../lib/api";
import { useToast } from "../ui/Toast";
import type { ComposeAlertPrefs, ComposeProjectInfo, K8sAlertPrefs, KindCluster, NotificationPrefs } from "../../types";
import { useTranslation, type TranslationKey } from "../../i18n";

/** Matches the Rust `NotificationPrefs::default()` — all notifications on. */
const DEFAULTS: NotificationPrefs = {
  build_done: true,
  transfer_done: true,
  engine_state: true,
  kind_events: true,
  tray_hidden: true,
};

const ROWS: { key: keyof NotificationPrefs; labelKey: TranslationKey; descKey: TranslationKey }[] = [
  {
    key: "build_done",
    labelKey: "settings.notifications.row.buildDone.label",
    descKey: "settings.notifications.row.buildDone.desc",
  },
  {
    key: "transfer_done",
    labelKey: "settings.notifications.row.transferDone.label",
    descKey: "settings.notifications.row.transferDone.desc",
  },
  {
    key: "engine_state",
    labelKey: "settings.notifications.row.engineState.label",
    descKey: "settings.notifications.row.engineState.desc",
  },
  {
    key: "kind_events",
    labelKey: "settings.notifications.row.kindEvents.label",
    descKey: "settings.notifications.row.kindEvents.desc",
  },
  {
    key: "tray_hidden",
    labelKey: "settings.notifications.row.trayHidden.label",
    descKey: "settings.notifications.row.trayHidden.desc",
  },
];

/** Used when the config has no `k8s_alerts` yet (matches the backend defaults). */
const K8S_DEFAULTS: K8sAlertPrefs = {
  enabled: true,
  crash_loop: true,
  image_pull: true,
  oom: true,
  restart_spike: true,
  node_not_ready: true,
  api_down: true,
  pvc_pending: true,
  muted_clusters: [],
};

/** Used when the config has no `compose_alerts` yet (matches the backend defaults). */
const COMPOSE_DEFAULTS: ComposeAlertPrefs = { enabled: true, muted_projects: [] };

const K8S_ROWS: {
  key: keyof Omit<K8sAlertPrefs, "enabled" | "muted_clusters">;
  labelKey: TranslationKey;
  descKey: TranslationKey;
}[] = [
  { key: "crash_loop", labelKey: "settings.notifications.k8s.crashLoop.label", descKey: "settings.notifications.k8s.crashLoop.desc" },
  { key: "image_pull", labelKey: "settings.notifications.k8s.imagePull.label", descKey: "settings.notifications.k8s.imagePull.desc" },
  { key: "oom", labelKey: "settings.notifications.k8s.oom.label", descKey: "settings.notifications.k8s.oom.desc" },
  { key: "restart_spike", labelKey: "settings.notifications.k8s.restartSpike.label", descKey: "settings.notifications.k8s.restartSpike.desc" },
  { key: "node_not_ready", labelKey: "settings.notifications.k8s.nodeNotReady.label", descKey: "settings.notifications.k8s.nodeNotReady.desc" },
  { key: "api_down", labelKey: "settings.notifications.k8s.apiDown.label", descKey: "settings.notifications.k8s.apiDown.desc" },
  { key: "pvc_pending", labelKey: "settings.notifications.k8s.pvcPending.label", descKey: "settings.notifications.k8s.pvcPending.desc" },
];

/**
 * Desktop-notification preferences. Each toggle saves immediately (the tray
 * menu reads the same config, so the two stay in sync), and saving always
 * re-reads the config first so it can never clobber the Settings page form.
 */
export const NotificationsCard: React.FC<{ refreshKey?: number }> = ({ refreshKey = 0 }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [busy, setBusy] = useState(false);
  const [clusters, setClusters] = useState<KindCluster[]>([]);
  const [addName, setAddName] = useState("");
  const [projects, setProjects] = useState<ComposeProjectInfo[]>([]);
  const [addProject, setAddProject] = useState("");

  useEffect(() => {
    api
      .getAppConfig()
      .then((cfg) => setPrefs({ ...DEFAULTS, ...(cfg.notifications ?? {}) }))
      .catch(() => setPrefs(DEFAULTS));
    api
      .listKindClusters()
      .then(setClusters)
      .catch(() => setClusters([]));
    api
      .listComposeProjects()
      .then(setProjects)
      .catch(() => setProjects([]));
  }, [refreshKey]);

  /** Reads the latest config from disk before patching so tray changes are preserved. */
  const patchNotifications = async (
    merge: (live: NotificationPrefs) => NotificationPrefs
  ): Promise<NotificationPrefs> => {
    const cfg = await api.getAppConfig();
    const live: NotificationPrefs = { ...DEFAULTS, ...(cfg.notifications ?? {}) };
    const next = merge(live);
    await api.patchAppConfig({ notifications: next });
    return next;
  };

  const toggle = async (key: keyof NotificationPrefs, nextVal: boolean) => {
    if (!prefs || busy) return;
    setPrefs({ ...prefs, [key]: nextVal });
    try {
      setBusy(true);
      const updated = await patchNotifications((live) => ({ ...live, [key]: nextVal }));
      setPrefs(updated);
      const row = ROWS.find((r) => r.key === key);
      toast.success(
        nextVal ? t("settings.notifications.enabledToast") : t("settings.notifications.mutedToast"),
        row ? t(row.labelKey) : ""
      );
    } catch (e) {
      setPrefs((prev) => (prev ? { ...prev, [key]: !nextVal } : prev));
      toast.error(t("settings.notifications.saveError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const k8s: K8sAlertPrefs = { ...K8S_DEFAULTS, ...(prefs?.k8s_alerts ?? {}) };
  const mutable = prefs !== null;

  /** Saves the whole alert block; rolls back only that block on failure. */
  const saveK8s = async (next: K8sAlertPrefs, okTitle: string) => {
    if (!prefs || busy) return;
    const prevK8s = k8s;
    setPrefs({ ...prefs, k8s_alerts: next });
    try {
      setBusy(true);
      const updated = await patchNotifications((live) => ({ ...live, k8s_alerts: next }));
      setPrefs(updated);
      toast.success(okTitle);
    } catch (e) {
      setPrefs((cur) => (cur ? { ...cur, k8s_alerts: prevK8s } : cur));
      toast.error(t("settings.notifications.k8s.saveError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const addMuted = async () => {
    const name = addName;
    if (!name || k8s.muted_clusters.includes(name)) return;
    setAddName("");
    await saveK8s(
      { ...k8s, muted_clusters: [...k8s.muted_clusters, name] },
      t("settings.notifications.mutedForToast", { name })
    );
  };

  const removeMuted = (name: string) =>
    saveK8s(
      { ...k8s, muted_clusters: k8s.muted_clusters.filter((n) => n !== name) },
      t("settings.notifications.unmutedForToast", { name })
    );

  const compose: ComposeAlertPrefs = { ...COMPOSE_DEFAULTS, ...(prefs?.compose_alerts ?? {}) };

  /** Saves the Compose alert block; rolls back only that block on failure. */
  const saveCompose = async (next: ComposeAlertPrefs, okTitle: string) => {
    if (!prefs || busy) return;
    const prevCompose = compose;
    setPrefs({ ...prefs, compose_alerts: next });
    try {
      setBusy(true);
      const updated = await patchNotifications((live) => ({ ...live, compose_alerts: next }));
      setPrefs(updated);
      toast.success(okTitle);
    } catch (e) {
      setPrefs((cur) => (cur ? { ...cur, compose_alerts: prevCompose } : cur));
      toast.error(t("settings.notifications.compose.saveError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const projectNames = [...new Set(projects.map((p) => p.name).filter(Boolean))].sort();
  const unmutedProjects = projectNames.filter((n) => !compose.muted_projects.includes(n));

  const unmutedClusters = clusters.filter((c) => !k8s.muted_clusters.includes(c.name));

  return (
    <Card className="space-y-4">
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-none bg-blue-500/10 border border-blue-500/30 flex items-center justify-center shrink-0">
          <Bell className="w-4 h-4 text-blue-400" />
        </div>
        <div>
          <h3 className="font-semibold text-white">{t("settings.notifications.title")}</h3>
          <p className="text-xs text-zinc-400 mt-1">
            {t("settings.notifications.subtitle")}
          </p>
        </div>
      </div>

      <div className="space-y-1">
        {ROWS.map((row) => {
          const on = prefs ? !!prefs[row.key] : !!DEFAULTS[row.key];
          const label = t(row.labelKey);
          return (
            <div
              key={row.key}
              className="w-full flex items-center justify-between gap-4 px-3 py-2.5 rounded-none hover:bg-zinc-900/60 transition-colors"
            >
              <div className="min-w-0">
                <span className="block text-sm text-white">{label}</span>
                <span className="block text-xs text-zinc-500 mt-0.5">{t(row.descKey)}</span>
              </div>
              <Switch
                label={label}
                hideLabel
                checked={on}
                disabled={!mutable || busy}
                onChange={(next) => void toggle(row.key, next)}
              />
            </div>
          );
        })}
      </div>

      <div className="space-y-3 border-t border-zinc-800 pt-4">
        <div>
          <h4 className="font-semibold text-white">{t("settings.notifications.k8s.title")}</h4>
          <p className="mt-1 text-xs text-zinc-400">
            {t("settings.notifications.k8s.subtitle")}
          </p>
        </div>

        <div className="divide-y divide-zinc-800 rounded-none border border-zinc-800">
          <div className="px-3 py-2.5">
            <Switch
              label={t("settings.notifications.k8s.title")}
              checked={k8s.enabled}
              disabled={!mutable || busy}
              onChange={(next) =>
                saveK8s(
                  { ...k8s, enabled: next },
                  next ? t("settings.notifications.k8s.enabledToast") : t("settings.notifications.k8s.offToast")
                )
              }
            />
            <p className="mt-0.5 text-xs text-zinc-500">{t("settings.notifications.k8s.masterDesc")}</p>
          </div>
          {K8S_ROWS.map((row) => {
            const label = t(row.labelKey);
            return (
              <div key={row.key} className="px-3 py-2.5">
                <Switch
                  label={label}
                  checked={k8s[row.key]}
                  disabled={!mutable || busy || !k8s.enabled}
                  onChange={(next) =>
                    saveK8s(
                      { ...k8s, [row.key]: next },
                      next
                        ? t("settings.notifications.k8s.rowEnabledToast", { label })
                        : t("settings.notifications.k8s.rowMutedToast", { label })
                    )
                  }
                />
                <p className="mt-0.5 text-xs text-zinc-500">{t(row.descKey)}</p>
              </div>
            );
          })}
        </div>

        <div className="space-y-2 rounded-none border border-zinc-800 p-3">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
            {t("settings.notifications.k8s.mutedTitle")}
          </h5>
          <p className="text-xs text-zinc-500">{t("settings.notifications.k8s.mutedDesc")}</p>
          {k8s.muted_clusters.length === 0 ? (
            <p className="text-xs text-zinc-500">{t("settings.notifications.k8s.mutedEmpty")}</p>
          ) : (
            <ul className="divide-y divide-zinc-800 rounded-none border border-zinc-800">
              {k8s.muted_clusters.map((name) => (
                <li key={name} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="truncate font-mono text-sm text-zinc-200">{name}</span>
                  <button
                    type="button"
                    disabled={!mutable || busy}
                    onClick={() => removeMuted(name)}
                    className="rounded-none px-2 py-1 text-xs text-rose-300 hover:bg-rose-500/10 disabled:opacity-40"
                  >
                    {t("common.app.remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-2">
            <select
              aria-label={t("settings.notifications.k8s.selectAria")}
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              disabled={!mutable || busy || unmutedClusters.length === 0}
              className="h-9 min-w-0 flex-1 rounded-none border border-zinc-800 bg-zinc-950 px-3 text-sm text-white focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              <option value="">
                {unmutedClusters.length === 0
                  ? t("settings.notifications.k8s.noneToMute")
                  : t("settings.notifications.k8s.chooseCluster")}
              </option>
              {unmutedClusters.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!mutable || busy || !addName}
              onClick={() => void addMuted()}
              className="h-9 rounded-none border border-zinc-700 bg-zinc-800 px-4 text-sm text-zinc-100 hover:bg-zinc-700 disabled:opacity-40"
            >
              {t("common.app.add")}
            </button>
          </div>
        </div>
      </div>

      <div className="space-y-3 border-t border-zinc-800 pt-4">
        <div>
          <h4 className="font-semibold text-white">{t("settings.notifications.compose.title")}</h4>
          <p className="mt-1 text-xs text-zinc-400">
            {t("settings.notifications.compose.subtitle")}
          </p>
        </div>
        <div className="rounded-none border border-zinc-800 px-3 py-2.5">
          <Switch
            label={t("settings.notifications.compose.title")}
            checked={compose.enabled}
            disabled={!mutable || busy}
            onChange={(next) =>
              saveCompose(
                { ...compose, enabled: next },
                next ? t("settings.notifications.compose.enabledToast") : t("settings.notifications.compose.offToast")
              )
            }
          />
        </div>
        <div className="space-y-2 rounded-none border border-zinc-800 p-3">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
            {t("settings.notifications.compose.mutedTitle")}
          </h5>
          {compose.muted_projects.length === 0 ? (
            <p className="text-xs text-zinc-500">{t("settings.notifications.compose.mutedEmpty")}</p>
          ) : (
            <ul className="divide-y divide-zinc-800 rounded-none border border-zinc-800">
              {compose.muted_projects.map((name) => (
                <li key={name} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="truncate font-mono text-sm text-zinc-200">{name}</span>
                  <button
                    type="button"
                    disabled={!mutable || busy}
                    onClick={() =>
                      void saveCompose(
                        { ...compose, muted_projects: compose.muted_projects.filter((n) => n !== name) },
                        t("settings.notifications.unmutedForToast", { name })
                      )
                    }
                    className="rounded-none px-2 py-1 text-xs text-rose-300 hover:bg-rose-500/10 disabled:opacity-40"
                  >
                    {t("common.app.remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-2">
            <select
              aria-label={t("settings.notifications.compose.selectAria")}
              value={addProject}
              onChange={(e) => setAddProject(e.target.value)}
              disabled={!mutable || busy || unmutedProjects.length === 0}
              className="h-9 min-w-0 flex-1 rounded-none border border-zinc-800 bg-zinc-950 px-3 text-sm text-white focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              <option value="">
                {unmutedProjects.length === 0
                  ? t("settings.notifications.compose.noneToMute")
                  : t("settings.notifications.compose.chooseProject")}
              </option>
              {unmutedProjects.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!mutable || busy || !addProject}
              onClick={() => {
                const name = addProject;
                setAddProject("");
                void saveCompose(
                  { ...compose, muted_projects: [...compose.muted_projects, name] },
                  t("settings.notifications.mutedForToast", { name })
                );
              }}
              className="h-9 rounded-none border border-zinc-700 bg-zinc-800 px-4 text-sm text-zinc-100 hover:bg-zinc-700 disabled:opacity-40"
            >
              {t("common.app.add")}
            </button>
          </div>
        </div>
      </div>

      {!prefs && (
        <p className="text-xs text-zinc-500">{t("settings.notifications.loading")}</p>
      )}
    </Card>
  );
};
