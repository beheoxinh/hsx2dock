import React, { useEffect, useState } from "react";
import { Terminal, Power, Save, FileCode2, Check, HardDrive, Palette, FolderEdit, AlertTriangle, ArrowRight, X, DownloadCloud, Monitor, Cpu, Wrench, Boxes, Minimize2, Stethoscope, Globe, Hammer, ShieldCheck } from "lucide-react";
import { Card } from "../components/ui/Card";
import { useToast } from "../components/ui/Toast";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { EndpointsCard } from "../components/settings/EndpointsCard";
import { EngineHealthCard } from "../components/settings/EngineHealthCard";
import { RegistriesCard } from "../components/settings/RegistriesCard";
import { NotificationsCard } from "../components/settings/NotificationsCard";
import { KubernetesCard } from "../components/settings/KubernetesCard";
import { BinaryUpdatePanel } from "../components/settings/BinaryUpdatePanel";
import { onBinaryInstalled, useBinaryUpdates } from "../lib/binaryUpdates";
import { binaryStatus } from "../lib/binaryUpdateModel";
import { useModal } from "../components/ui/ModalContext";
import { api } from "../lib/api";
import { invalidateTerminalSettings } from "../lib/terminalSettings";
import { useTheme, type ThemeMode } from "../lib/theme";
import { useTranslation, type Language, type TranslationKey } from "../i18n";
import type {
  AppConfig,
  CliBridgeStatus,
  CliResolution,
  CliShimStatus,
  CaddyInstallStatus,
  UpdateTarget,
} from "../types";

/** The four configuration domains, in the order the rail presents them. */
type SettingsTab = "general" | "engine" | "tools" | "registry";

/**
 * The tab survives a remount (navigating away and back, an engine restart):
 * an update running in the Engine tab must still be on screen afterwards.
 */
let lastSettingsTab: SettingsTab = "general";

/** Binaries whose update panel lives on each tab, for the rail's dot. */
const TAB_BINARIES: Partial<Record<SettingsTab, UpdateTarget[]>> = {
  engine: ["engine", "kind"],
  tools: ["cli", "compose", "buildx", "trivy", "caddy"],
};

const SETTINGS_TABS: {
  id: SettingsTab;
  labelKey: TranslationKey;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: "general", labelKey: "settings.tabs.general", icon: Monitor },
  { id: "engine", labelKey: "settings.tabs.engine", icon: Cpu },
  { id: "tools", labelKey: "settings.tabs.tools", icon: Wrench },
  { id: "registry", labelKey: "settings.tabs.registry", icon: Boxes },
];

/** One labelled switch row; `disabled` keeps the dependent option visible but
 *  explains why it cannot be changed instead of hiding it outright. */
const ToggleRow: React.FC<{
  title: string;
  desc: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}> = ({ title, desc, on, disabled = false, onToggle }) => (
  <div
    className={`w-full flex items-center justify-between gap-4 py-3 text-left ${
      disabled ? "opacity-50" : ""
    }`}
  >
    <div>
      <span className="block font-medium text-sm text-zinc-200">{title}</span>
      <span className="block text-xs text-zinc-400 mt-0.5">{desc}</span>
    </div>
    <Switch
      label={title}
      hideLabel
      checked={on}
      disabled={disabled}
      onChange={() => onToggle()}
    />
  </div>
);

export const SettingsPage: React.FC<{ refreshKey?: number }> = ({ refreshKey = 0 }) => {
  const toast = useToast();
  const modal = useModal();
  const { mode: themeMode, setTheme } = useTheme();
  const { lang, setLanguage, t } = useTranslation();
  const [tab, setTabState] = useState<SettingsTab>(() => lastSettingsTab);
  const setTab = (next: SettingsTab) => {
    lastSettingsTab = next;
    setTabState(next);
  };
  const binaries = useBinaryUpdates();
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cliStatus, setCliStatus] = useState<CliBridgeStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fontSizeDraft, setFontSizeDraft] = useState("12");
  const [memoryLimitDraft, setMemoryLimitDraft] = useState("0");

  // Modal Migration State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [newPathInput, setNewPathInput] = useState("");
  const [step, setStep] = useState<"input" | "ask_move" | "ask_clear" | "migrating">("input");
  const [pathInspection, setPathInspection] = useState<{
    exists: boolean;
    is_dir: boolean;
    is_empty: boolean;
    current_data_root: string;
    fs_error?: string | null;
  } | null>(null);
  const [shouldMoveData, setShouldMoveData] = useState(false);
  const [, setShouldClearOld] = useState(false);
  const [migrationError, setMigrationError] = useState("");

  const loadSettings = async () => {
    try {
      setLoadingConfig(true);
      setLoadError(null);
      const [cfg, cli] = await Promise.all([
        api.getAppConfig(),
        api.getCliBridgeStatus().catch(() => null),
      ]);
      setConfig(cfg);
      setCliStatus(cli);
      setFontSizeDraft(String(cfg.terminal_font_size ?? 12));
      setMemoryLimitDraft(String(cfg.engine_memory_limit_mb ?? 0));
    } catch (e) {
      console.error(e);
      setLoadError(String(e));
    } finally {
      setLoadingConfig(false);
    }
  };

  // Caddy Gateway state
  const [caddyStatus, setCaddyStatus] = useState<CaddyInstallStatus | null>(null);
  const [togglingCaddy, setTogglingCaddy] = useState(false);
  const [caddyHttpPortDraft, setCaddyHttpPortDraft] = useState("80");
  const [caddyHttpsPortDraft, setCaddyHttpsPortDraft] = useState("443");
  const [savingPorts, setSavingPorts] = useState(false);

  const [cliResolution, setCliResolution] = useState<CliResolution | null>(null);
  const [shimStatus, setShimStatus] = useState<CliShimStatus | null>(null);
  const [shimBusy, setShimBusy] = useState(false);

  const checkDockerCli = async (announce?: boolean) => {
    try {
      const res = await api.checkDockerCli();
      setCliResolution(res.resolution);
      setShimStatus(res.shim);
    } catch (e) {
      if (announce) toast.error(t("settings.cli.checkFailed"), String(e));
      else console.warn("CLI check failed:", e);
    }
  };

  const handleToggleShim = async () => {
    setShimBusy(true);
    try {
      const target = !(shimStatus?.installed ?? false);
      const st = await api.toggleCliShim(target);
      setShimStatus(st);
      toast.success(
        target ? t("settings.cli.shim.installedToast") : t("settings.cli.shim.removedToast"),
        st.path ?? "~/.local/bin/docker"
      );
    } catch (e) {
      toast.error(t("settings.cli.shim.errorToast"), String(e));
    } finally {
      setShimBusy(false);
    }
  };

  const loadCaddyStatus = async () => {
    try {
      const st = await api.getGatewayStatus();
      setCaddyStatus(st);
      setCaddyHttpPortDraft(String(st.http_port));
      setCaddyHttpsPortDraft(String(st.https_port));
    } catch (e) {
      console.error("Failed to load Caddy status:", e);
    }
  };

  const handleToggleCaddy = async () => {
    if (!caddyStatus) return;
    setTogglingCaddy(true);
    try {
      const next = !caddyStatus.running;
      const isRunning = await api.toggleGateway(next);
      setCaddyStatus((prev) => (prev ? { ...prev, running: isRunning } : prev));
      toast.success(
        isRunning ? t("settings.caddy.startedToast") : t("settings.caddy.stoppedToast"),
        isRunning
          ? t("settings.caddy.listening", { http: caddyStatus.http_port, https: caddyStatus.https_port })
          : t("settings.caddy.terminated")
      );
    } catch (e) {
      toast.error(t("settings.caddy.toggleFailed"), String(e));
    } finally {
      setTogglingCaddy(false);
    }
  };

  const handleSavePorts = async () => {
    const httpPort = Number(caddyHttpPortDraft.trim());
    const httpsPort = Number(caddyHttpsPortDraft.trim());
    if (
      !Number.isInteger(httpPort) ||
      httpPort < 1 ||
      httpPort > 65535 ||
      !Number.isInteger(httpsPort) ||
      httpsPort < 1 ||
      httpsPort > 65535
    ) {
      toast.error(t("settings.caddy.invalidPorts"), t("settings.caddy.invalidPortsRange"));
      return;
    }
    if (httpPort === httpsPort) {
      toast.error(t("settings.caddy.invalidPorts"), t("settings.caddy.invalidPortsDistinct"));
      return;
    }
    setSavingPorts(true);
    try {
      await api.setGatewayPorts(httpPort, httpsPort);
      toast.success(t("settings.caddy.portsUpdated"), `HTTP: ${httpPort} · HTTPS: ${httpsPort}`);
      await loadCaddyStatus();
    } catch (e) {
      toast.error(t("settings.caddy.portsUpdateFailed"), String(e));
    } finally {
      setSavingPorts(false);
    }
  };

  useEffect(() => {
    loadSettings();
    checkDockerCli().catch(() => {});
    loadCaddyStatus().catch(() => {});
    // Release checks are not fired here: each update panel checks (cached for
    // 30 min) when its tab is first shown.
    return onBinaryInstalled((target) => {
      if (target === "caddy") void loadCaddyStatus();
      else if (target !== "kind") void checkDockerCli();
    });
  }, []);

  // The engine started/stopped (an engine update does both): refresh what
  // depends on it in place, without remounting or leaving the current tab.
  const firstRefresh = React.useRef(true);
  useEffect(() => {
    if (firstRefresh.current) {
      firstRefresh.current = false;
      return;
    }
    checkDockerCli().catch(() => {});
    loadCaddyStatus().catch(() => {});
  }, [refreshKey]);

  /** Engine updates stop the daemon: say what that means before starting. */
  const confirmEngineUpdate = (version: string | null, installed: boolean) =>
    installed
      ? modal.showConfirm(
          t("settings.engine.update.confirmBody", {
            version: version ?? t("settings.engine.update.latestReleaseFallback"),
          }),
          t("settings.engine.update.confirmTitle"),
          "warning"
        )
      : Promise.resolve(true);

  const handleToggleCliBridge = async (enabled: boolean) => {
    try {
      const res = await api.toggleCliBridge(enabled);
      setCliStatus(res);
      if (config) setConfig({ ...config, cli_bridge_enabled: enabled });
    } catch (e) {
      toast.error(t("settings.cli.bridge.error"), String(e));
    }
  };

  const performMigration = async (clearOldSelection: boolean) => {
    const clean = newPathInput.trim();
    if (!clean) return;
    try {
      setStep("migrating");
      setMigrationError("");
      await api.migrateDataRoot(clean, shouldMoveData, clearOldSelection);
      // Reload updated config
      await loadSettings();
      setIsModalOpen(false);
    } catch (err) {
      setMigrationError(String(err));
      setStep("ask_clear");
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config) return;

    try {
      setSaving(true);
      const parsedFontSize = parseInt(fontSizeDraft.trim(), 10);
      const terminal_font_size = Number.isFinite(parsedFontSize)
        ? Math.min(Math.max(parsedFontSize, 8), 32)
        : 12;
      const parsedMemLimit = Number(memoryLimitDraft.trim() || "0");
      const engine_memory_limit_mb = Number.isFinite(parsedMemLimit)
        ? Math.max(0, Math.floor(parsedMemLimit))
        : 0;
      setFontSizeDraft(String(terminal_font_size));
      setMemoryLimitDraft(String(engine_memory_limit_mb));

      // Only the fields this form owns are sent; the backend merges them into
      // the live config, so cards that saved in the meantime (like CLI bridge
      // or notifications) are not undone.
      const fields: Partial<AppConfig> = {
        cli_mode: config.cli_mode,
        auto_start_daemon: config.auto_start_daemon,
        theme: themeMode,
        language: lang,
        close_to_tray: !!config.close_to_tray,
        auto_start_on_boot: !!config.auto_start_on_boot,
        start_minimized: !!config.start_minimized,
        compose_file: config.compose_file,
        terminal_shell: config.terminal_shell,
        terminal_font_size,
        engine_memory_limit_mb,
        engine_cpu_cores: (config.engine_cpu_cores ?? "").trim(),
      };
      await api.patchAppConfig(fields);
      setConfig({ ...config, ...fields });
      invalidateTerminalSettings();
      setSaved(true);
      await checkDockerCli().catch(() => {});
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      toast.error(t("settings.page.saveError"), String(e));
    } finally {
      setSaving(false);
    }
  };

  if (loadingConfig && !config) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-zinc-500">
        {t("settings.page.loading")}
      </div>
    );
  }

  if (loadError && !config) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-md w-full rounded-none border border-rose-500/30 bg-rose-500/5 p-6 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-white">{t("settings.page.loadError")}</h3>
              <p className="text-xs text-rose-300/90 mt-1 break-words">{loadError}</p>
            </div>
          </div>
          <Button type="button" variant="primary" size="sm" onClick={loadSettings}>
            {t("common.app.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (!config) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <Button type="button" variant="primary" size="sm" onClick={loadSettings}>
          {t("common.app.retry")}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Horizontal tab rail. Stays put while the active panel scrolls
          underneath it. */}
      <div className="shrink-0 px-8 pt-6">
        <div className="max-w-4xl mx-auto">
          <div
            role="tablist"
            aria-label={t("settings.tabs.ariaLabel")}
            className="grid grid-cols-2 gap-1 border-b border-zinc-800 sm:grid-cols-4"
          >
            {SETTINGS_TABS.map(({ id, labelKey, icon: Icon }) => {
              const active = tab === id;
              const kinds = (TAB_BINARIES[id] ?? []).map((t) => binaryStatus(binaries[t]).kind);
              const dot = kinds.includes("updating")
                ? { cls: "bg-sky-400 animate-pulse", hint: t("settings.tabs.updatingHint") }
                : kinds.includes("update")
                  ? { cls: "bg-amber-400", hint: t("settings.tabs.updateAvailableHint") }
                  : null;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`settings-panel-${id}`}
                  onClick={() => setTab(id)}
                  className={`group relative -mb-px flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-none border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                    active
                      ? "border-emerald-500 text-white"
                      : "border-transparent text-zinc-400 hover:bg-zinc-900/40 hover:text-zinc-200"
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      active ? "text-emerald-400" : "text-zinc-500 group-hover:text-zinc-300"
                    }`}
                  />
                  {t(labelKey)}
                  {dot && (
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${dot.cls}`}
                      title={dot.hint}
                      aria-label={dot.hint}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
          <div className="max-w-4xl mx-auto space-y-6">
        {/* General — appearance first, then alerts, then the terminal. */}
        <div
          id="settings-panel-general"
          role="tabpanel"
          aria-label={t("settings.tabs.general")}
          hidden={tab !== "general"}
          className="space-y-6"
        >
          {/* Theme & Language Settings */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <Palette className="w-5 h-5 text-indigo-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.appearance.title")}</h3>
                <p className="text-xs text-zinc-400">{t("settings.appearance.subtitle")}</p>
              </div>
            </div>

            <div className="flex items-center justify-between py-2">
              <div>
                <span className="font-medium text-sm text-zinc-200 block">{t("settings.appearance.theme.label")}</span>
                <span className="text-xs text-zinc-400 block mt-0.5">
                  {t("settings.appearance.theme.desc")}
                </span>
              </div>
              <select
                value={themeMode}
                onChange={(e) => {
                  const val = e.target.value as ThemeMode;
                  setTheme(val);
                  setConfig({ ...config, theme: val });
                }}
                className="h-10 px-3 rounded-none bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500 cursor-pointer"
              >
                <option value="dark">{t("settings.appearance.theme.dark")}</option>
                <option value="light">{t("settings.appearance.theme.light")}</option>
                <option value="system">{t("settings.appearance.theme.system")}</option>
              </select>
            </div>

            <div className="flex items-center justify-between py-2 border-t border-zinc-800/70 pt-4">
              <div>
                <span className="font-medium text-sm text-zinc-200 block">{t("settings.appearance.language.label")}</span>
                <span className="text-xs text-zinc-400 block mt-0.5">
                  {t("settings.appearance.language.desc")}
                </span>
              </div>
              <select
                value={lang}
                aria-label={t("settings.appearance.language.label")}
                onChange={(e) => {
                  const val = e.target.value as Language;
                  setLanguage(val);
                  setConfig({ ...config, language: val });
                  api.patchAppConfig({ language: val }).catch(() => {});
                }}
                className="h-10 px-3 rounded-none bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500 cursor-pointer"
              >
                <option value="en">{t("settings.appearance.language.en")}</option>
                <option value="vi">{t("settings.appearance.language.vi")}</option>
              </select>
            </div>
          </Card>

          <NotificationsCard refreshKey={refreshKey} />

          {/* Interactive Terminal */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <Terminal className="w-5 h-5 text-emerald-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.terminal.title")}</h3>
                <p className="text-xs text-zinc-400">
                  {t("settings.terminal.subtitle")}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-zinc-200 block">
                {t("settings.terminal.shell.label")}
              </label>
              <span className="text-xs text-zinc-400 block -mt-1">
                {t("settings.terminal.shell.descBefore")}
                <code className="text-zinc-300">sh</code>
                {t("settings.terminal.shell.descAfter")}
              </span>
              <input
                list="terminal-shell-presets"
                value={config.terminal_shell || "sh"}
                onChange={(e) => setConfig({ ...config, terminal_shell: e.target.value })}
                placeholder="sh"
                className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 font-mono"
              />
              <datalist id="terminal-shell-presets">
                <option value="sh" />
                <option value="bash" />
                <option value="ash" />
                <option value="zsh" />
                <option value="fish" />
              </datalist>
            </div>

            <div className="flex items-center justify-between py-1">
              <div>
                <span className="font-medium text-sm text-zinc-200 block">
                  {t("settings.terminal.fontSize.label")}
                </span>
                <span className="text-xs text-zinc-400 block mt-0.5">
                  {t("settings.terminal.fontSize.desc")}
                </span>
              </div>
              <input
                type="number"
                min={8}
                max={32}
                value={fontSizeDraft}
                onChange={(e) => setFontSizeDraft(e.target.value)}
                className="w-24 h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 font-mono text-center"
              />
            </div>
          </Card>

          {/* Window behaviour — what the close button does. */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <Minimize2 className="w-5 h-5 text-indigo-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.window.title")}</h3>
                <p className="text-xs text-zinc-400">
                  {t("settings.window.subtitle")}
                </p>
              </div>
            </div>

            <div className="divide-y divide-zinc-800/70">
              <ToggleRow
                title={t("settings.window.closeToTray.title")}
                desc={t("settings.window.closeToTray.desc")}
                on={!!config.close_to_tray}
                onToggle={() =>
                  setConfig({ ...config, close_to_tray: !config.close_to_tray })
                }
              />
              <ToggleRow
                title={t("settings.window.autoStartBoot.title")}
                desc={t("settings.window.autoStartBoot.desc")}
                on={!!config.auto_start_on_boot}
                onToggle={() => {
                  const next = !config.auto_start_on_boot;
                  setConfig({
                    ...config,
                    auto_start_on_boot: next,
                    // The dependent switch cannot survive its parent.
                    start_minimized: next ? config.start_minimized : false,
                  });
                }}
              />
              <ToggleRow
                title={t("settings.window.startMinimized.title")}
                desc={
                  config.auto_start_on_boot
                    ? t("settings.window.startMinimized.descOn")
                    : t("settings.window.startMinimized.descOff")
                }
                on={!!config.start_minimized}
                disabled={!config.auto_start_on_boot}
                onToggle={() =>
                  setConfig({ ...config, start_minimized: !config.start_minimized })
                }
              />
            </div>
          </Card>
        </div>

        {/* Engine — the daemon itself, its storage, and the Kind clusters it hosts. */}
        <div
          id="settings-panel-engine"
          role="tabpanel"
          aria-label={t("settings.tabs.engine")}
          hidden={tab !== "engine"}
          className="space-y-6"
        >
          {/* Engine Update */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <Power className="w-5 h-5 text-amber-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.engine.title")}</h3>
                <p className="text-xs text-zinc-400">
                  {t("settings.engine.subtitle")}
                </p>
              </div>
            </div>

            {/* Endpoints (bundled + remote) — the "which engine" half of this card. */}
            <EndpointsCard refreshKey={refreshKey} />

            {/* Lifecycle: the one engine setting that is not an update. */}
            <div className="flex items-center justify-between py-2">
              <div>
                <span className="font-medium text-sm text-zinc-200 block">
                  {t("settings.engine.autoStart.title")}
                </span>
                <span className="text-xs text-zinc-400 block mt-0.5">
                  {t("settings.engine.autoStart.desc")}
                </span>
              </div>
              <Switch
                label={t("settings.engine.autoStart.title")}
                hideLabel
                checked={!!config.auto_start_daemon}
                onChange={(next) => setConfig({ ...config, auto_start_daemon: next })}
              />
            </div>

            {/* Resource limits */}
            <div className="pt-3 mt-1 border-t border-zinc-800/60">
              <span className="font-medium text-sm text-zinc-200 block">
                {t("settings.engine.resources.title")}
              </span>
              <span className="text-xs text-zinc-400 block mt-0.5">
                {t("settings.engine.resources.desc")}
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                <label className="space-y-1">
                  <span className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {t("settings.engine.resources.memoryLabel")}
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={128}
                    value={memoryLimitDraft}
                    onChange={(e) => setMemoryLimitDraft(e.target.value)}
                    placeholder={t("settings.engine.resources.memoryPlaceholder")}
                    aria-label={t("settings.engine.resources.memoryAria")}
                    className="h-9 w-full rounded-none bg-zinc-900 border border-zinc-800 px-3 text-sm text-white focus:outline-none focus:border-blue-500 transition-colors"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                    {t("settings.engine.resources.cpuLabel")}
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={config.engine_cpu_cores ?? ""}
                    onChange={(e) =>
                      setConfig({ ...config, engine_cpu_cores: e.target.value })
                    }
                    placeholder={t("settings.engine.resources.cpuPlaceholder")}
                    aria-label={t("settings.engine.resources.cpuAria")}
                    className="h-9 w-full rounded-none bg-zinc-900 border border-zinc-800 px-3 text-sm text-white focus:outline-none focus:border-blue-500 transition-colors"
                  />
                </label>
              </div>
            </div>

            <BinaryUpdatePanel
              target="engine"
              name="Docker Engine"
              icon={Power}
              iconClass="text-amber-400"
              autoCheck={tab === "engine"}
              description={
                binaries.engine.info?.updateAvailable &&
                binaries.engine.info.latest !== binaries.engine.info.pinned
                  ? t("settings.engine.update.descUnpinned")
                  : t("settings.engine.update.descDefault")
              }
              impact={t("settings.engine.update.impact")}
              confirm={confirmEngineUpdate}
            />
          </Card>

          {/* Engine Storage Location (Data Root) */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <HardDrive className="w-5 h-5 text-emerald-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.dataRoot.title")}</h3>
                <p className="text-xs text-zinc-400">
                  {t("settings.dataRoot.subtitle")}
                </p>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
                {t("settings.dataRoot.currentLabel")}
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="text"
                  readOnly
                  disabled
                  value={config.data_root || t("settings.dataRoot.defaultValue")}
                  className="flex-1 h-10 px-3.5 rounded-none bg-zinc-950/80 border border-zinc-800 text-sm text-zinc-300 font-mono cursor-not-allowed select-text opacity-90"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setNewPathInput(config.data_root || "");
                    setStep("input");
                    setPathInspection(null);
                    setShouldMoveData(false);
                    setShouldClearOld(false);
                    setMigrationError("");
                    setIsModalOpen(true);
                  }}
                  className="gap-2 h-10 px-4 shrink-0 font-medium"
                >
                  <FolderEdit className="w-4 h-4 text-emerald-400" />
                  <span>{t("settings.dataRoot.changePath")}</span>
                </Button>
              </div>
              <p className="text-xs text-zinc-500 mt-2">
                {t("settings.dataRoot.note")}
              </p>
            </div>
          </Card>

          {/* Engine health & self-repair. Sits after storage because a moved or
              freshly-cleared data root is the condition it exists to recover
              from. */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <Stethoscope className="w-5 h-5 text-cyan-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.diagnostics.title")}</h3>
                <p className="text-xs text-zinc-400">
                  {t("settings.diagnostics.subtitle")}
                </p>
              </div>
            </div>

            <EngineHealthCard refreshKey={refreshKey} />
          </Card>

          <KubernetesCard visible={tab === "engine"} />
        </div>

        {/* Tools — the two command-line surfaces this app owns. */}
        <div
          id="settings-panel-tools"
          role="tabpanel"
          aria-label={t("settings.tabs.tools")}
          hidden={tab !== "tools"}
          className="space-y-6"
        >
          {/* Docker CLI */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <div className="p-2 rounded-none bg-zinc-800/80 border border-zinc-700/50">
                <Terminal className="w-5 h-5 text-emerald-400" />
              </div>
              <div className="flex-1">
                <h3 className="font-semibold text-white">{t("settings.cli.title")}</h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  {t("settings.cli.subtitle")}
                </p>
              </div>
            </div>

            {cliResolution ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`text-xs font-medium px-2 py-0.5 rounded-none border ${
                      cliResolution.source === "system"
                        ? "bg-sky-500/10 text-sky-300 border-sky-500/30"
                        : "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                    }`}
                  >
                    {t("settings.cli.using", {
                      source:
                        cliResolution.source === "system"
                          ? t("settings.cli.sourceSystem")
                          : t("settings.cli.sourceBundled"),
                      version: cliResolution.version ?? "",
                    })}
                  </span>
                  <span className="text-xs text-zinc-400">{cliResolution.reason}</span>
                </div>

                <div className="grid gap-2 text-xs">
                  <div className="flex items-center justify-between gap-3 p-2.5 rounded-none bg-zinc-950 border border-zinc-800">
                    <span className="text-zinc-400">{t("settings.cli.systemLabel")}</span>
                    <span className="font-mono text-zinc-300 truncate">
                      {cliResolution.system_path
                        ? `${cliResolution.system_path} · ${cliResolution.system_version}`
                        : t("settings.cli.notInstalled")}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3 p-2.5 rounded-none bg-zinc-950 border border-zinc-800">
                    <span className="text-zinc-400">{t("settings.cli.bundledLabel")}</span>
                    <span className="font-mono text-zinc-300 truncate">
                      {cliResolution.bundled_version
                        ? `${cliResolution.bundled_path} · ${cliResolution.bundled_version}`
                        : t("settings.cli.noEngine")}
                    </span>
                  </div>
                </div>

                {/* The system docker cannot be replaced without root, so this
                    updates the bundled copy only. */}
              </div>
            ) : (
              <p className="text-xs text-zinc-500">{t("settings.cli.checking")}</p>
            )}

            <div className="space-y-2">
              <label className="text-xs font-medium text-zinc-300">{t("settings.cli.preferenceLabel")}</label>
              <select
                value={config?.cli_mode ?? "auto"}
                onChange={(e) => setConfig((c) => (c ? { ...c, cli_mode: e.target.value } : c))}
                className="w-full px-3 py-2 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white focus:border-blue-500 focus:outline-none"
              >
                <option value="auto">{t("settings.cli.modeAuto")}</option>
                <option value="system">{t("settings.cli.modeSystem")}</option>
                <option value="bundled">{t("settings.cli.modeBundled")}</option>
              </select>
            </div>

            {/* Terminal access: how a shell reaches this engine. The socket
                bridge is the right answer when a docker already exists; the
                shim only when there is none to bridge. */}
            <div className="space-y-3 pt-1">
              <p className="text-xs font-medium text-zinc-400 uppercase tracking-wide">
                {t("settings.cli.terminalAccess")}
              </p>

              <div className="flex items-start justify-between gap-4 p-3 rounded-none bg-zinc-950 border border-zinc-800">
                <div className="flex-1">
                  <p className="text-sm text-zinc-200">{t("settings.cli.bridge.title")}</p>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    {t("settings.cli.bridge.descBefore")}
                    <span className="font-mono">$XDG_RUNTIME_DIR/docker.sock</span>
                    {t("settings.cli.bridge.descMid")}
                    <span className="font-mono">docker</span>
                    {t("settings.cli.bridge.descAfter")}
                  </p>
                </div>
                <Switch
                  label={t("settings.cli.bridge.title")}
                  hideLabel
                  checked={!!config.cli_bridge_enabled}
                  onChange={(next) => void handleToggleCliBridge(next)}
                />
              </div>

              <div className="flex items-center justify-between px-3 py-2 text-xs">
                <span className="text-zinc-400">{t("settings.cli.bridge.statusLabel")}</span>
                <span
                  className={`font-mono font-medium ${
                    !config.cli_bridge_enabled
                      ? "text-zinc-500"
                      : cliStatus?.link_state
                        ? "text-emerald-400"
                        : "text-amber-400"
                  }`}
                >
                  {!config.cli_bridge_enabled
                    ? t("settings.cli.bridge.statusOff")
                    : cliStatus?.link_state
                      ? t("settings.cli.bridge.statusConnected")
                      : t("settings.cli.bridge.statusDisconnected")}
                </span>
              </div>
            </div>

            <div className="flex items-start justify-between gap-4 p-3 rounded-none bg-zinc-950 border border-zinc-800">
              <div className="flex-1">
                <p className="text-sm text-zinc-200">{t("settings.cli.shim.title")}</p>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {t("settings.cli.shim.descBefore")}
                  <span className="font-mono">{shimStatus?.path ?? "~/.local/bin/docker"}</span>
                  {t("settings.cli.shim.descMid")}
                  <span className="font-mono">docker</span>
                  {t("settings.cli.shim.descAfter")}
                </p>
                {shimStatus?.installed && shimStatus.effect === "shadowed" && (
                  <p className="text-xs text-amber-400 mt-1">
                    {t("settings.cli.shim.shadowedBefore")}
                    <span className="font-mono">{shimStatus.shadows}</span>
                    {t("settings.cli.shim.shadowedAfter")}
                  </p>
                )}
                {shimStatus?.installed && shimStatus.stale && (
                  <p className="text-xs text-amber-400/90">
                    {t("settings.cli.shim.staleBefore")}
                    <span className="font-mono">{shimStatus.target}</span>
                    {t("settings.cli.shim.staleAfter")}
                  </p>
                )}
                {shimStatus?.installed && shimStatus.effect === "not_on_path" && (
                  <p className="text-xs text-amber-400 mt-1">
                    {t("settings.cli.shim.notOnPathBefore")}
                    <span className="font-mono">~/.local/bin</span>
                    {t("settings.cli.shim.notOnPathAfter")}
                  </p>
                )}
                {!shimStatus?.installed && shimStatus?.shadows && (
                  <p className="text-xs text-amber-400 mt-1">
                    {t("settings.cli.shim.alreadyHaveBefore")}
                    <span className="font-mono">{shimStatus.shadows}</span>
                    {t("settings.cli.shim.alreadyHaveAfter")}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleToggleShim}
                disabled={shimBusy}
                className={`shrink-0 px-3 py-1.5 rounded-none text-xs font-medium transition-colors border ${
                  shimStatus?.installed
                    ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/20"
                    : "bg-zinc-800 text-zinc-300 border-zinc-700 hover:bg-zinc-700"
                } disabled:opacity-50`}
              >
                {shimBusy
                  ? t("settings.cli.shim.working")
                  : shimStatus?.installed
                    ? t("settings.cli.shim.remove")
                    : t("settings.cli.shim.install")}
              </button>
            </div>

          </Card>

          {/* Bundled command-line binaries: one update panel each. */}
          <Card className="space-y-3">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <div className="p-2 bg-zinc-800/80 border border-zinc-700/50">
                <DownloadCloud className="w-5 h-5 text-sky-400" />
              </div>
              <div className="flex-1">
                <h3 className="font-semibold text-white">{t("settings.tools.title")}</h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  {t("settings.tools.subtitle")}
                </p>
              </div>
            </div>
            <BinaryUpdatePanel
              target="cli"
              name="Docker CLI"
              icon={Terminal}
              iconClass="text-emerald-400"
              autoCheck={tab === "tools"}
              description={cliResolution?.bundled_path ?? undefined}
              blockedReason={
                binaries.cli.info && !binaries.cli.info.installed
                  ? t("settings.tools.cliBlocked")
                  : null
              }
            />
            <BinaryUpdatePanel
              target="compose"
              name="Docker Compose"
              icon={FileCode2}
              iconClass="text-purple-400"
              autoCheck={tab === "tools"}
              description={t("settings.tools.composeDesc")}
            />
            <BinaryUpdatePanel
              target="buildx"
              name="Docker Buildx"
              icon={Hammer}
              iconClass="text-amber-400"
              autoCheck={tab === "tools"}
              description={t("settings.tools.buildxDesc")}
            />
            <BinaryUpdatePanel
              target="trivy"
              name="Trivy"
              icon={ShieldCheck}
              iconClass="text-emerald-400"
              autoCheck={tab === "tools"}
              description={t("settings.tools.trivyDesc")}
            />
          </Card>

          {/* Caddy Gateway Binary & Reverse Proxy */}
          <Card className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-none bg-zinc-800/80 border border-zinc-700/50">
                  <Globe className="w-5 h-5 text-sky-400" />
                </div>
                <div>
                  <h3 className="font-semibold text-white">{t("settings.caddy.title")}</h3>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    {t("settings.caddy.subtitle")}
                  </p>
                </div>
              </div>

              {/* Status & Power toggle */}
              <div className="flex items-center gap-3">
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-none text-xs font-medium border ${
                    caddyStatus?.running
                      ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                      : "bg-zinc-800 text-zinc-400 border-zinc-700"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      caddyStatus?.running ? "bg-emerald-400" : "bg-zinc-500"
                    }`}
                  />
                  {caddyStatus?.running ? t("common.status.running") : t("common.status.stopped")}
                </span>

                <Button
                  type="button"
                  variant={caddyStatus?.running ? "danger" : "primary"}
                  size="sm"
                  disabled={togglingCaddy || !caddyStatus?.installed}
                  onClick={handleToggleCaddy}
                  className="gap-1.5"
                >
                  <Power className="w-3.5 h-3.5" />
                  <span>
                    {togglingCaddy
                      ? t("settings.caddy.switching")
                      : caddyStatus?.running
                        ? t("settings.caddy.stop")
                        : t("settings.caddy.start")}
                  </span>
                </Button>
              </div>
            </div>

            <BinaryUpdatePanel
              target="caddy"
              name="Caddy"
              icon={Globe}
              iconClass="text-sky-400"
              autoCheck={tab === "tools"}
              description={caddyStatus?.path ?? "~/.local/share/hsx2dock/versions/caddy"}
              impact={caddyStatus?.running ? t("settings.caddy.impactRunning") : undefined}
            />

            {/* Port Management */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-zinc-300 block">
                  {t("settings.caddy.httpPort")}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={caddyHttpPortDraft}
                    onChange={(e) => setCaddyHttpPortDraft(e.target.value)}
                    className="w-full h-9 px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white font-mono focus:outline-none focus:border-blue-500"
                  />
                </div>
                <span className="text-[11px] text-zinc-500 block">
                  {t("settings.caddy.httpHint")}
                </span>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-zinc-300 block">
                  {t("settings.caddy.httpsPort")}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={caddyHttpsPortDraft}
                    onChange={(e) => setCaddyHttpsPortDraft(e.target.value)}
                    className="w-full h-9 px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white font-mono focus:outline-none focus:border-blue-500"
                  />
                </div>
                <span className="text-[11px] text-zinc-500 block">
                  {t("settings.caddy.httpsHint")}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <p className="text-xs text-zinc-500">
                {t("settings.caddy.portsNote")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  savingPorts ||
                  (caddyHttpPortDraft.trim() === String(caddyStatus?.http_port ?? 80) &&
                    caddyHttpsPortDraft.trim() === String(caddyStatus?.https_port ?? 443))
                }
                onClick={handleSavePorts}
                className="gap-1.5"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingPorts ? t("common.app.saving") : t("settings.caddy.applyPorts")}</span>
              </Button>
            </div>
          </Card>

          {/* Compose File Path */}
          <Card className="space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-zinc-800">
              <FileCode2 className="w-5 h-5 text-purple-400" />
              <div>
                <h3 className="font-semibold text-white">{t("settings.composeWorkspace.title")}</h3>
                <p className="text-xs text-zinc-400">{t("settings.composeWorkspace.subtitle")}</p>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
                {t("settings.composeWorkspace.label")}
              </label>
              <input
                type="text"
                placeholder={t("settings.composeWorkspace.placeholder")}
                value={config.compose_file}
                onChange={(e) => setConfig({ ...config, compose_file: e.target.value })}
                className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 font-mono"
              />
            </div>
          </Card>
        </div>

        {/* Registry — logins, live status, and the default push target. */}
        <div
          id="settings-panel-registry"
          role="tabpanel"
          aria-label={t("settings.tabs.registry")}
          hidden={tab !== "registry"}
          className="space-y-6"
        >
          <RegistriesCard />
        </div>
          </div>
        </div>

        {/* Sticky action bar — pinned below the scroll region, so Save stays
            reachable no matter how tall the active tab grows. */}
        <div className="shrink-0 border-t border-zinc-800 bg-zinc-950/90 px-8 py-3 backdrop-blur-xl">
          <div className="max-w-4xl mx-auto flex items-center justify-between gap-4">
            <p className="text-xs text-zinc-500">
              {saved
                ? t("settings.page.saveBar.saved")
                : t("settings.page.saveBar.hint")}
            </p>
            <div className="flex items-center gap-3 shrink-0">
              <Button type="submit" variant="primary" isLoading={saving} className="gap-2">
                {saved ? <Check className="w-4 h-4 text-emerald-400" /> : <Save className="w-4 h-4" />}
                <span>{saved ? t("settings.page.saveBar.savedButton") : t("settings.page.saveBar.saveButton")}</span>
              </Button>
            </div>
          </div>
        </div>
      </form>

      {/* Change Data Root Interactive Wizard Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-zinc-900 border border-zinc-800 rounded-none w-full max-w-xl overflow-hidden shadow-2xl flex flex-col">
            {/* Modal Header */}
            <div className="h-14 px-6 border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <HardDrive className="w-5 h-5 text-emerald-400" />
                <h3 className="font-semibold text-white">{t("settings.dataRoot.modal.title")}</h3>
              </div>
              {step !== "migrating" && (
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  aria-label={t("common.app.close")}
                  className="text-zinc-400 hover:text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              )}
            </div>

            {/* Modal Body */}
            <div className="p-6 space-y-5">
              {migrationError && (
                <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-none flex items-center gap-2.5 text-xs text-rose-400">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{migrationError}</span>
                </div>
              )}

              {/* Step 1: Input Path */}
              {step === "input" && (
                <div className="space-y-4">
                  <p className="text-sm text-zinc-300">
                    {t("settings.dataRoot.modal.step1Prompt")}
                  </p>
                  <div>
                    <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
                      {t("settings.dataRoot.modal.newPathLabel")}
                    </label>
                    <input
                      type="text"
                      placeholder={t("settings.dataRoot.modal.newPathPlaceholder")}
                      value={newPathInput}
                      onChange={(e) => setNewPathInput(e.target.value)}
                      className="w-full h-11 px-3.5 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 font-mono"
                    />
                  </div>
                  <div className="text-xs text-zinc-400 bg-zinc-950/60 p-3.5 rounded-none border border-zinc-800/60 flex flex-col gap-1.5">
                    <span className="font-semibold text-zinc-300 block mb-0.5">{t("settings.dataRoot.modal.noteTitle")}</span>
                    <p className="m-0 block leading-relaxed">{t("settings.dataRoot.modal.note1")}</p>
                    <p className="m-0 block leading-relaxed">{t("settings.dataRoot.modal.note2")}</p>
                  </div>
                </div>
              )}

              {/* Step 2: Destination is empty/new -> Ask to move existing data */}
              {step === "ask_move" && (
                <div className="space-y-4">
                  <div className="p-4 bg-blue-500/10 border border-blue-500/20 rounded-none space-y-2">
                    <div className="flex items-center gap-2 font-medium text-sm text-blue-300">
                      <Check className="w-4 h-4 text-blue-400" />
                      <span>{t("settings.dataRoot.modal.emptyTitle")}</span>
                    </div>
                    <p className="text-xs text-zinc-300">
                      {t("settings.dataRoot.modal.targetLocation")}{" "}
                      <span className="font-mono text-white">{newPathInput}</span>
                    </p>
                  </div>

                  <p className="text-sm text-zinc-200">
                    {t("settings.dataRoot.modal.movePromptBefore")}
                    <span className="font-semibold text-emerald-400">
                      {t("settings.dataRoot.modal.movePromptHighlight")}
                    </span>
                    {t("settings.dataRoot.modal.movePromptAfter")}
                  </p>

                  <div className="grid grid-cols-2 gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setShouldMoveData(true);
                        setStep("ask_clear");
                      }}
                      className="p-4 rounded-none border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-left transition-colors group cursor-pointer"
                    >
                      <span className="font-semibold text-sm text-white block group-hover:text-emerald-300">
                        {t("settings.dataRoot.modal.moveYesTitle")}
                      </span>
                      <span className="text-xs text-zinc-400 mt-1 block">
                        {t("settings.dataRoot.modal.moveYesDesc")}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setShouldMoveData(false);
                        setStep("ask_clear");
                      }}
                      className="p-4 rounded-none border border-zinc-800 bg-zinc-950 hover:bg-zinc-800/60 text-left transition-colors group cursor-pointer"
                    >
                      <span className="font-semibold text-sm text-white block group-hover:text-zinc-200">
                        {t("settings.dataRoot.modal.moveNoTitle")}
                      </span>
                      <span className="text-xs text-zinc-400 mt-1 block">
                        {t("settings.dataRoot.modal.moveNoDesc")}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* Step 3: Ask to clear old data root directory */}
              {step === "ask_clear" && (
                <div className="space-y-4">
                  <div className="p-4 bg-amber-500/10 border border-amber-500/20 rounded-none space-y-2">
                    <div className="flex items-center gap-2 font-medium text-sm text-amber-300">
                      <AlertTriangle className="w-4 h-4 text-amber-400" />
                      <span>{t("settings.dataRoot.modal.cleanTitle")}</span>
                    </div>
                    <p className="text-xs text-zinc-300">
                      {t("settings.dataRoot.modal.oldLocation")}{" "}
                      <span className="font-mono text-zinc-200">
                        {pathInspection?.current_data_root || t("settings.dataRoot.modal.defaultRootFallback")}
                      </span>
                    </p>
                  </div>

                  <p className="text-sm text-zinc-200">
                    {t("settings.dataRoot.modal.cleanPromptBefore")}
                    <span className="font-semibold text-amber-400">
                      {t("settings.dataRoot.modal.cleanPromptHighlight")}
                    </span>
                    {t("settings.dataRoot.modal.cleanPromptAfter")}
                  </p>

                  <div className="grid grid-cols-2 gap-3 pt-2">
                    <button
                      type="button"
                      onClick={async () => {
                        setShouldClearOld(true);
                        await performMigration(true);
                      }}
                      className="p-4 rounded-none border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-left transition-colors group cursor-pointer"
                    >
                      <span className="font-semibold text-sm text-white block group-hover:text-rose-300">
                        {t("settings.dataRoot.modal.cleanYesTitle")}
                      </span>
                      <span className="text-xs text-zinc-400 mt-1 block">
                        {t("settings.dataRoot.modal.cleanYesDesc")}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={async () => {
                        setShouldClearOld(false);
                        await performMigration(false);
                      }}
                      className="p-4 rounded-none border border-zinc-800 bg-zinc-950 hover:bg-zinc-800/60 text-left transition-colors group cursor-pointer"
                    >
                      <span className="font-semibold text-sm text-white block group-hover:text-zinc-200">
                        {t("settings.dataRoot.modal.cleanNoTitle")}
                      </span>
                      <span className="text-xs text-zinc-400 mt-1 block">
                        {t("settings.dataRoot.modal.cleanNoDesc")}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* Step 4: Migrating progress spinner */}
              {step === "migrating" && (
                <div className="py-8 flex flex-col items-center justify-center space-y-4">
                  <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
                  <div className="text-center">
                    <p className="font-semibold text-white">{t("settings.dataRoot.modal.migratingTitle")}</p>
                    <p className="text-xs text-zinc-400 mt-1">
                      {t("settings.dataRoot.modal.migratingDesc")}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            {step === "input" && (
              <div className="h-16 px-6 border-t border-zinc-800 flex items-center justify-between bg-zinc-950/40">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setIsModalOpen(false)}
                >
                  {t("common.app.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  onClick={async () => {
                    const clean = newPathInput.trim();
                    if (!clean) {
                      setMigrationError(t("settings.dataRoot.modal.invalidPath"));
                      return;
                    }
                    try {
                      setMigrationError("");
                      const inspection = await api.checkDataRootPath(clean);
                      setPathInspection(inspection);
                      // Refuse up front: a filesystem without d_type cannot
                      // run the engine's snapshotters, so every image pull
                      // would fail with a lease error.
                      if (inspection.fs_error) {
                        setMigrationError(inspection.fs_error);
                        return;
                      }
                      const normalize = (s: string) => s.replace(/\/+$/, "");
                      if (normalize(clean) === normalize(inspection.current_data_root)) {
                        setMigrationError(t("settings.dataRoot.modal.samePath"));
                        return;
                      }
                      if (!inspection.exists || inspection.is_empty) {
                        setStep("ask_move");
                      } else {
                        // Folder already exists and contains files -> ask to clear old or switch directly
                        setShouldMoveData(false);
                        setStep("ask_clear");
                      }
                    } catch (e) {
                      setMigrationError(String(e));
                    }
                  }}
                  className="gap-2"
                >
                  <span>{t("settings.dataRoot.modal.continue")}</span>
                  <ArrowRight className="w-4 h-4" />
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
