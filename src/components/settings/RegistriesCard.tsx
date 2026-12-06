import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Pencil,
  Plug,
  Plus,
  ShieldAlert,
  Star,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { useModal } from "../ui/ModalContext";
import { api } from "../../lib/api";
import type { RegistryInput, RegistryStatus, RegistryTestResult } from "../../types";
import { useTranslation, type TranslationKey } from "../../i18n";

/** One-click presets for the registries people actually use. */
const PRESETS: { labelKey?: TranslationKey; label?: string; host: string; hintKey?: TranslationKey }[] = [
  { label: "Docker Hub", host: "docker.io" },
  { label: "GitHub ghcr", host: "ghcr.io" },
  { label: "GitLab.com", host: "registry.gitlab.com" },
  { labelKey: "settings.registries.preset.gitlabSelfHosted", host: "registry.example.com", hintKey: "settings.registries.preset.gitlabHint" },
  { label: "Quay", host: "quay.io" },
  { label: "Harbor", host: "harbor.example.com", hintKey: "settings.registries.preset.harborHint" },
];

interface DraftState {
  id: string | null;
  name: string;
  host: string;
  username: string;
  /** Empty on edit = keep the stored secret. */
  password: string;
  insecure: boolean;
  allowHttp: boolean;
  origHost?: string;
  origUsername?: string;
  origInsecure?: boolean;
  origAllowHttp?: boolean;
}

const normalizeHost = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");

const EMPTY_DRAFT: DraftState = {
  id: null,
  name: "",
  host: "",
  username: "",
  password: "",
  insecure: false,
  allowHttp: false,
};

/**
 * Registry login manager. Any host that speaks the Docker Registry v2 API
 * works — Docker Hub, ghcr.io, GitLab, a personal Harbor, or a community
 * registry. Saved logins are attached automatically to pull/push operations
 * whose image reference points at that host.
 */
export const RegistriesCard: React.FC = () => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const [registries, setRegistries] = useState<RegistryStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<RegistryTestResult | null>(null);
  /** Id of the login whose default toggle is in flight, so its star can spin. */
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restartNotice, setRestartNotice] = useState<string | null>(null);

  const load = async () => {
    try {
      setRegistries(await api.listRegistries());
    } catch (e) {
      toast.error(t("settings.registries.listError"), String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openNew = (presetHost?: string, presetLabel?: string) => {
    setDraft({
      ...EMPTY_DRAFT,
      host: presetHost ?? "",
      name: presetLabel ?? "",
    });
    setTested(null);
  };

  const openEdit = (reg: RegistryStatus) => {
    setDraft({
      id: reg.id,
      name: reg.name,
      host: reg.host,
      username: reg.username,
      password: "",
      insecure: reg.insecure,
      allowHttp: reg.allow_http,
      origHost: reg.host,
      origUsername: reg.username,
      origInsecure: reg.insecure,
      origAllowHttp: reg.allow_http,
    });
    setTested(null);
  };

  const credentialsUnchanged = Boolean(
    draft?.id &&
      draft.password === "" &&
      normalizeHost(draft.host) === normalizeHost(draft.origHost ?? "") &&
      draft.username.trim() === (draft.origUsername ?? "").trim()
  );
  const canSave = Boolean(tested?.ok || credentialsUnchanged);

  const payload = (d: DraftState): RegistryInput => ({
    id: d.id,
    name: d.name.trim(),
    host: d.host.trim(),
    username: d.username.trim(),
    password: d.password,
    insecure: d.insecure,
    allow_http: d.allowHttp,
  });

  const validateDraft = (): string | null => {
    if (!draft) return t("settings.registries.validation.noDraft");
    if (!draft.host.trim()) return t("settings.registries.validation.hostRequired");
    if (!draft.username.trim()) return t("settings.registries.validation.usernameRequired");
    if (!draft.password.trim() && !draft.id)
      return t("settings.registries.validation.passwordRequired");
    return null;
  };

  const handleTest = async () => {
    if (!draft) return;
    const problem = validateDraft();
    if (problem) {
      toast.error(problem);
      return;
    }
    try {
      setTesting(true);
      setTested(null);
      const res = await api.testRegistryAuth(payload(draft));
      setTested(res);
      if (res.ok) {
        toast.success(t("settings.registries.testVerified"), res.message);
      } else {
        toast.error(t("settings.registries.testRefused"), res.message);
      }
    } catch (e) {
      setTested({ ok: false, message: String(e), latency_ms: 0 });
      toast.error(t("settings.registries.testFailed"), String(e));
    } finally {
      setTesting(false);
    }
  };

  const maybeNotifyEngineRestart = async (reason: string) => {
    try {
      const [engineState, endpoint] = await Promise.all([
        api.getEngineStatus(),
        api.getActiveEndpoint(),
      ]);
      const isLocal = !endpoint || endpoint.kind === "local";
      if (isLocal && engineState === "Running") {
        setRestartNotice(reason);
        toast.info(t("settings.registries.restartNeeded"), reason);
      }
    } catch {
      /* non-fatal */
    }
  };

  const handleSave = async () => {
    if (!draft) return;
    const problem = validateDraft();
    if (problem) {
      toast.error(problem);
      return;
    }
    if (!canSave) {
      toast.error(t("settings.registries.testFirstTitle"), t("settings.registries.testFirstDesc"));
      return;
    }
    try {
      const insecureChanged = draft.id
        ? draft.insecure !== Boolean(draft.origInsecure) ||
          draft.allowHttp !== Boolean(draft.origAllowHttp) ||
          ((draft.insecure || draft.allowHttp) &&
            normalizeHost(draft.host) !== normalizeHost(draft.origHost ?? ""))
        : draft.insecure || draft.allowHttp;
      await api.saveRegistryAuth(payload(draft));
      toast.success(t("settings.registries.savedToast"), draft.host.trim());
      setDraft(null);
      setTested(null);
      await load();
      if (insecureChanged) {
        await maybeNotifyEngineRestart(t("settings.registries.restartInsecureAdd"));
      }
    } catch (e) {
      toast.error(t("settings.registries.saveError"), String(e));
    }
  };

  const handleRemove = async (reg: RegistryStatus) => {
    const ok = await modal.showConfirm(
      t("settings.registries.removeConfirmBody", { host: reg.host, username: reg.username }),
      t("settings.registries.removeConfirmTitle"),
      "danger"
    );
    if (!ok) return;
    try {
      await api.removeRegistryAuth(reg.id);
      toast.success(t("settings.registries.removedToast"), reg.host);
      await load();
      if (reg.insecure || reg.allow_http) {
        await maybeNotifyEngineRestart(
          t("settings.registries.restartInsecureRemove", { host: reg.host })
        );
      }
    } catch (e) {
      toast.error(t("settings.registries.removeError"), String(e));
    }
  };

  const handleMakeDefault = async (reg: RegistryStatus) => {
    if (reg.is_default) return;
    setBusyId(reg.id);
    try {
      await api.setDefaultRegistry(reg.id);
      toast.success(
        t("settings.registries.defaultSetToast"),
        t("settings.registries.defaultSetDesc", { host: reg.host })
      );
      await load();
    } catch (e) {
      toast.error(t("settings.registries.defaultError"), String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="space-y-4 rounded-none">
      {restartNotice && (
        <div className="flex items-start justify-between gap-3 border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 rounded-none">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>{restartNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setRestartNotice(null)}
            aria-label={t("settings.registries.dismissNoticeAria")}
            className="text-amber-300 hover:text-white shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
            <KeyRound className="w-4 h-4 text-amber-400" />
            {t("settings.registries.title")}
          </h3>
          <p className="text-xs text-zinc-500 mt-1">
            {t("settings.registries.subtitle")}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => openNew()} className="shrink-0 whitespace-nowrap">
          <Plus className="w-4 h-4" />
          {t("settings.registries.addButton")}
        </Button>
      </div>

      {/* Preset quick-add chips */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-zinc-600">{t("settings.registries.quickAdd")}</span>
        {PRESETS.map((p) => {
          const label = p.labelKey ? t(p.labelKey) : (p.label ?? p.host);
          return (
            <button
              key={p.host + label}
              type="button"
              onClick={() => openNew(p.host, label)}
              title={p.hintKey ? t(p.hintKey) : undefined}
              className="rounded-none border border-zinc-800 bg-zinc-900/50 px-2 py-0.5 text-[11px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors"
            >
              {label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-3 text-xs text-zinc-500">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          {t("settings.registries.loading")}
        </div>
      ) : registries.length === 0 && !draft ? (
        <p className="text-xs text-zinc-600 py-2">
          {t("settings.registries.empty")}
        </p>
      ) : (
        <div className="space-y-2">
          {registries.map((reg) => (
            <div
              key={reg.id}
              className="flex items-center justify-between gap-3 rounded-none border border-zinc-800 bg-zinc-900/40 px-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-none bg-zinc-900/70 text-amber-400">
                  <KeyRound className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm text-zinc-100">{reg.name}</span>
                    {reg.is_default && (
                      <span className="flex shrink-0 items-center gap-1 rounded-none border border-emerald-500/30 bg-emerald-500/5 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-emerald-400">
                        <Star className="h-3 w-3" />
                        {t("settings.registries.badgeDefault")}
                      </span>
                    )}
                    {reg.insecure && (
                      <span className="flex shrink-0 items-center gap-1 rounded-none border border-amber-500/30 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-amber-400">
                        <ShieldAlert className="h-3 w-3" />
                        {t("settings.registries.badgeInsecure")}
                      </span>
                    )}
                    {reg.allow_http && (
                      <span className="flex shrink-0 items-center gap-1 rounded-none border border-rose-500/30 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-rose-400">
                        <ShieldAlert className="h-3 w-3" />
                        {t("settings.registries.badgeHttp")}
                      </span>
                    )}
                  </div>
                  <div className="truncate font-mono text-[11px] text-zinc-500">
                    {reg.host} · {reg.username}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleMakeDefault(reg)}
                  disabled={reg.is_default || busyId === reg.id}
                  title={
                    reg.is_default
                      ? t("settings.registries.alreadyDefaultTitle")
                      : t("settings.registries.makeDefaultTitle")
                  }
                  className={
                    reg.is_default
                      ? "text-emerald-400"
                      : "text-zinc-500 hover:text-emerald-400"
                  }
                >
                  <Star className={`w-3.5 h-3.5 ${reg.is_default ? "fill-current" : ""}`} />
                </Button>
                {reg.has_password ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 text-zinc-600" />
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => openEdit(reg)}
                  title={t("common.app.edit")}
                  className="text-zinc-500 hover:text-zinc-100"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleRemove(reg)}
                  title={t("common.app.remove")}
                  className="text-zinc-500 hover:text-rose-400"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {draft && (
        <div className="space-y-3 rounded-none border border-zinc-800 bg-zinc-900/30 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-400">{t("settings.registries.form.nameLabel")}</label>
              <input
                type="text"
                autoFocus
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="GitHub ghcr"
                className="h-9 w-full rounded-none border border-zinc-800 bg-zinc-900/60 px-2.5 text-sm text-white outline-none focus:border-zinc-700 placeholder:text-zinc-600"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-400">{t("settings.registries.form.hostLabel")}</label>
              <input
                type="text"
                list="registry-host-presets"
                value={draft.host}
                onChange={(e) => {
                  setDraft({ ...draft, host: e.target.value });
                  setTested(null);
                }}
                placeholder="ghcr.io"
                className="h-9 w-full rounded-none border border-zinc-800 bg-zinc-900/60 px-2.5 font-mono text-xs text-white outline-none focus:border-zinc-700 placeholder:text-zinc-600"
              />
              <datalist id="registry-host-presets">
                {PRESETS.map((p) => (
                  <option key={p.host} value={p.host} />
                ))}
                <option value="registry.example.com" />
              </datalist>
              <p className="text-[11px] text-zinc-600">
                {t("settings.registries.form.hostHintBefore")}
                <span className="font-mono">harbor.host:8443</span>
                {t("settings.registries.form.hostHintAfter")}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-400">{t("settings.registries.form.usernameLabel")}</label>
              <input
                type="text"
                value={draft.username}
                onChange={(e) => {
                  setDraft({ ...draft, username: e.target.value });
                  setTested(null);
                }}
                placeholder={t("settings.registries.form.usernamePlaceholder")}
                className="h-9 w-full rounded-none border border-zinc-800 bg-zinc-900/60 px-2.5 text-sm text-white outline-none focus:border-zinc-700 placeholder:text-zinc-600"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-400">
                {t("settings.registries.form.passwordLabel")}
              </label>
              <input
                type="password"
                value={draft.password}
                onChange={(e) => {
                  setDraft({ ...draft, password: e.target.value });
                  setTested(null);
                }}
                placeholder={
                  draft.id
                    ? t("settings.registries.form.passwordPlaceholderEdit")
                    : t("settings.registries.form.passwordPlaceholderNew")
                }
                className="h-9 w-full rounded-none border border-zinc-800 bg-zinc-900/60 px-2.5 text-sm text-white outline-none focus:border-zinc-700 placeholder:text-zinc-600"
              />
              <p className="text-[11px] text-zinc-600">
                {t("settings.registries.form.passwordHint")}
              </p>
            </div>
          </div>

          <label className="flex items-start gap-2 text-xs text-zinc-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={draft.insecure}
              onChange={(e) => {
                setDraft({ ...draft, insecure: e.target.checked });
                setTested(null);
              }}
              className="mt-0.5 rounded-none border-zinc-700 bg-zinc-900"
            />
            <span>
              {t("settings.registries.form.insecureLabel")}
              <span className="block text-zinc-600">
                {t("settings.registries.form.insecureDesc")}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 text-xs text-zinc-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={draft.allowHttp}
              onChange={(e) => {
                setDraft({ ...draft, allowHttp: e.target.checked });
                setTested(null);
              }}
              className="mt-0.5 rounded-none border-zinc-700 bg-zinc-900"
            />
            <span>
              {t("settings.registries.form.allowHttpLabel")}
              <span className="block text-zinc-600">
                {t("settings.registries.form.allowHttpDesc")}
              </span>
            </span>
          </label>

          {(draft.insecure || draft.allowHttp) && (
            <div className="rounded-none border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>
                {t("settings.registries.form.insecureWarningBefore")}
                <code className="font-mono">--insecure-registry</code>
                {t("settings.registries.form.insecureWarningAfter")}
              </span>
            </div>
          )}

          {tested && (
            <div
              className={`rounded-none border px-3 py-2 text-xs ${
                tested.ok
                  ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-400"
                  : "border-rose-500/30 bg-rose-500/5 text-rose-400"
              }`}
            >
              {tested.message}
              {tested.latency_ms > 0 && (
                <span className="opacity-70"> · {tested.latency_ms}ms</span>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(null);
                setTested(null);
              }}
            >
              {t("common.app.cancel")}
            </Button>
            <Button variant="secondary" size="sm" onClick={handleTest} disabled={testing}>
              {testing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Plug className="w-3.5 h-3.5" />
              )}
              {t("settings.registries.form.test")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleSave}
              disabled={!canSave}
              title={
                canSave
                  ? t("settings.registries.form.saveTitleReady")
                  : t("settings.registries.form.saveTitleTestFirst")
              }
            >
              {t("common.app.save")}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
};
