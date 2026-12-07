import React, { useEffect, useMemo, useState } from "react";
import {
  Bot,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  Plug,
  BookOpen,
  MessageSquareText,
  ShieldAlert,
  Terminal,
  Globe,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { useToast } from "../components/ui/Toast";
import { api } from "../lib/api";
import type { McpPromptInfo, McpResourceInfo, McpStatus, McpToolInfo } from "../types";
import { useTranslation } from "../i18n";

/** One copy-to-clipboard block: a command line or a config file body. */
const CopyBlock: React.FC<{
  label: string;
  body: string;
  language?: string;
  onCopied?: () => void;
}> = ({ label, body, onCopied }) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      onCopied?.();
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be refused; the text is selectable either way.
    }
  };

  return (
    <div className="rounded-none border border-zinc-800/80 bg-zinc-950/70 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-zinc-800/70">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          {label}
        </span>
        <Button
          variant="ghost"
          size="sm"
          onClick={copy}
          aria-label={t("mcp.copyAria", { label })}
          className="text-xs"
        >
          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? t("common.app.copied") : t("common.app.copy")}
        </Button>
      </div>
      <pre className="p-3 text-[12px] leading-relaxed text-zinc-300 overflow-x-auto whitespace-pre-wrap break-words font-mono max-h-96">
        {body}
      </pre>
    </div>
  );
};

const AccessBadge: React.FC<{ access: string }> = ({ access }) => {
  const { t } = useTranslation();
  const styles: Record<string, string> = {
    read: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    write: "bg-amber-500/15 text-amber-400 border-amber-500/30",
    destructive: "bg-rose-500/15 text-rose-400 border-rose-500/30",
  };
  const label =
    access === "read"
      ? t("mcp.access.read")
      : access === "write"
      ? t("mcp.access.write")
      : access === "destructive"
      ? t("mcp.access.destructive")
      : access;
  return (
    <span
      className={`px-1.5 py-0.5 rounded-none border text-[10px] font-semibold uppercase tracking-wide ${
        styles[access] ?? styles.write
      }`}
    >
      {label}
    </span>
  );
};

/** Section heading used between the page's blocks. */
const Section: React.FC<{
  icon: React.ElementType;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}> = ({ icon: Icon, title, subtitle, children }) => (
  <Card className="space-y-4">
    <div className="flex items-start gap-3">
      <div className="w-9 h-9 shrink-0 rounded-none bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
        <Icon className="w-4 h-4" />
      </div>
      <div className="min-w-0">
        <h3 className="text-base font-semibold text-white">{title}</h3>
        {subtitle && <p className="text-sm text-zinc-400 mt-0.5">{subtitle}</p>}
      </div>
    </div>
    {children}
  </Card>
);

export const McpPage: React.FC = () => {
  const { t } = useTranslation();
  const { success: toastSuccess, error: toastError } = useToast();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [resources, setResources] = useState<McpResourceInfo[]>([]);
  const [prompts, setPrompts] = useState<McpPromptInfo[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [portInput, setPortInput] = useState("45123");
  const [bindError, setBindError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [accessFilter, setAccessFilter] = useState<"all" | "read" | "write" | "destructive">("all");
  const [expandedTool, setExpandedTool] = useState<string | null>(null);
  const [showAllTools, setShowAllTools] = useState(false);

  const load = async () => {
    try {
      const [s, t, r, p] = await Promise.all([
        api.mcpStatus(),
        api.mcpCatalogue(),
        api.mcpResources(),
        api.mcpPrompts(),
      ]);
      setStatus(s);
      setPortInput(String(s.port));
      if (s.running) {
        setBindError(null);
      }
      setTools(t);
      setResources(r);
      setPrompts(p);
    } catch (e) {
      toastError(t("mcp.toast.statusError"), String(e));
    }
  };

  // Load once: `load` closes over the toast helpers, which are stable per
  // provider render but not referentially equal, so depending on it would
  // re-fetch on every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    load();
  }, []);

  const toggleEnabled = async (next: boolean) => {
    try {
      setBusy(true);
      setBindError(null);
      const s = await api.mcpSetEnabled(next);
      setStatus(s);
      setPortInput(String(s.port));
      toastSuccess(
        next ? t("mcp.toast.enabledTitle") : t("mcp.toast.disabledTitle"),
        next ? s.url : t("mcp.toast.disabledBody")
      );
    } catch (e) {
      const msg = String(e);
      setBindError(msg);
      toastError(t("mcp.toast.toggleError"), msg);
      try {
        const s = await api.mcpStatus();
        setStatus(s);
        setPortInput(String(s.port));
      } catch {
        // Keep the existing status if refresh also fails.
      }
    } finally {
      setBusy(false);
    }
  };

  const savePort = async () => {
    const trimmed = portInput.trim();
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      toastError(t("mcp.toast.invalidPortTitle"), t("mcp.toast.invalidPortBody"));
      return;
    }
    try {
      setBusy(true);
      setBindError(null);
      const s = await api.mcpSetEnabled(!!status?.enabled, parsed);
      setStatus(s);
      setPortInput(String(s.port));
      toastSuccess(
        t("mcp.toast.portUpdatedTitle"),
        s.running ? t("mcp.toast.portListening", { url: s.url }) : t("mcp.toast.portSavedStopped", { port: s.port })
      );
    } catch (e) {
      const msg = String(e);
      setBindError(msg);
      toastError(t("mcp.toast.portBindError"), msg);
      try {
        const s = await api.mcpStatus();
        setStatus(s);
        setPortInput(String(s.port));
      } catch {
        // Keep the existing status if refresh also fails.
      }
    } finally {
      setBusy(false);
    }
  };

  const toggleReadOnly = async (next: boolean) => {
    try {
      setBusy(true);
      const s = await api.mcpSetReadOnly(next);
      setStatus(s);
      toastSuccess(
        next ? t("mcp.toast.readOnlyOnTitle") : t("mcp.toast.readOnlyOffTitle"),
        next
          ? t("mcp.toast.readOnlyOnBody")
          : t("mcp.toast.readOnlyOffBody")
      );
    } catch (e) {
      toastError(t("mcp.toast.readOnlyError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleAuthEnabled = async (next: boolean) => {
    try {
      setBusy(true);
      const s = await api.mcpSetAuthEnabled(next);
      setStatus(s);
      toastSuccess(
        next ? t("mcp.toast.authOnTitle") : t("mcp.toast.authOffTitle"),
        next ? t("mcp.toast.authOnBody") : t("mcp.toast.authOffBody")
      );
    } catch (e) {
      toastError(t("mcp.toast.authError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async () => {
    try {
      setBusy(true);
      const s = await api.mcpRotateToken();
      setStatus(s);
      setToken(null);
      toastSuccess(t("mcp.toast.rotateTitle"), t("mcp.toast.rotateBody"));
    } catch (e) {
      toastError(t("mcp.toast.rotateError"), String(e));
    } finally {
      setBusy(false);
    }
  };

  const revealToken = async () => {
    try {
      setToken(await api.mcpToken());
    } catch (e) {
      toastError(t("mcp.toast.tokenReadError"), String(e));
    }
  };

  // Grouped by canonical domain in fixed order.
  const groups = useMemo(() => {
    const DOMAIN_ORDER = [
      "engine",
      "endpoint",
      "registry",
      "container",
      "image",
      "volume",
      "network",
      "compose",
      "builder",
      "gateway",
      "cluster",
      "helm",
    ];
    const q = filter.trim().toLowerCase();
    const matched = tools.filter((t) => {
      if (accessFilter !== "all" && t.access !== accessFilter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.domain.toLowerCase().includes(q) ||
        t.actions.some((a) => a.toLowerCase().includes(q))
      );
    });
    const byDomain = new Map<string, McpToolInfo[]>();
    for (const t of matched) {
      const key = t.domain || t.name.split("_")[0];
      const bucket = byDomain.get(key) ?? [];
      bucket.push(t);
      byDomain.set(key, bucket);
    }
    return [...byDomain.entries()].sort((a, b) => {
      const ia = DOMAIN_ORDER.indexOf(a[0]);
      const ib = DOMAIN_ORDER.indexOf(b[0]);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a[0].localeCompare(b[0]);
    });
  }, [tools, filter, accessFilter]);

  const stdioPath = status?.stdioPath || "hsx2dock-mcp";
  const shellQuote = (value: string) =>
    /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)
      ? value
      : `'${value.replace(/'/g, `'\\''`)}'`;
  const quotedStdioPath = shellQuote(stdioPath);
  const effectivePort = status?.port ?? 45123;
  const authEnabled = status?.authEnabled ?? true;
  const httpUrl = status?.url || `http://127.0.0.1:${effectivePort}/mcp`;

  const claudeCodeSnippet = `${t("mcp.setup.claudeCodeComment")}
claude mcp add hsx2dock -- ${quotedStdioPath}`;

  const desktopSnippet = JSON.stringify(
    {
      mcpServers: {
        hsx2dock: {
          command: stdioPath,
        },
      },
    },
    null,
    2
  );

  const httpSnippet = JSON.stringify(
    {
      mcpServers: {
        hsx2dock: authEnabled
          ? {
              type: "http",
              url: httpUrl,
              headers: {
                Authorization: `Bearer ${token ?? "<token>"}`,
              },
            }
          : {
              type: "http",
              url: httpUrl,
            },
      },
    },
    null,
    2
  );

  const skillPrompt = status?.skillPrompt ?? "";

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-8 space-y-6 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">{t("mcp.title")}</h2>
          <p className="text-sm text-zinc-400 mt-1">
            {t("mcp.subtitle", {
              tools: status?.toolCount ?? 0,
              resources: status?.resourceCount ?? 0,
              prompts: status?.promptCount ?? 0,
            })}
          </p>
        </div>
        <Button variant="ghost" size="icon" onClick={load} title={t("mcp.reloadTitle")} aria-label={t("mcp.reloadAria")}>
          <RefreshCw className="w-4 h-4" />
        </Button>
      </div>

      {/* ---------- Live status ---------- */}
      <Section
        icon={Plug}
        title={t("mcp.transports.title")}
        subtitle={t("mcp.transports.subtitle")}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-none border border-zinc-800/80 bg-zinc-950/50 p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-emerald-400" />
              <span className="font-medium text-white text-sm">{t("mcp.transports.stdioTitle")}</span>
              <span className="px-1.5 py-0.5 rounded-none border border-emerald-500/30 bg-emerald-500/15 text-emerald-400 text-[10px] font-semibold uppercase">
                {t("mcp.transports.recommended")}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              {t("mcp.transports.stdioDesc")}
            </p>
            <CopyBlock label={t("mcp.transports.binaryLabel")} body={`$ ${quotedStdioPath}`} />
          </div>

          <div className="rounded-none border border-zinc-800/80 bg-zinc-950/50 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-blue-400" />
                <span className="font-medium text-white text-sm">{t("mcp.transports.httpTitle")}</span>
                <span
                  className={`px-1.5 py-0.5 rounded-none border text-[10px] font-semibold uppercase ${
                    status?.running
                      ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-400"
                      : "border-zinc-700 bg-zinc-800/60 text-zinc-400"
                  }`}
                >
                  {status?.running ? t("mcp.transports.statusRunning") : t("mcp.transports.statusStopped")}
                </span>
              </div>
              <Switch
                checked={!!status?.enabled}
                disabled={busy}
                onChange={toggleEnabled}
                label={t("mcp.transports.enableHttpLabel")}
              />
            </div>
            <p className="text-xs text-zinc-400">
              {t("mcp.transports.httpDescBefore")}{" "}
              <span className="font-mono text-zinc-300">127.0.0.1:{status?.port ?? 45123}</span>{" "}
              {authEnabled ? t("mcp.transports.httpDescAfter") : t("mcp.transports.httpDescAfterNoAuth")}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs text-zinc-400" htmlFor="mcp-port-input">
                {t("mcp.transports.portLabel")}
              </label>
              <input
                id="mcp-port-input"
                type="number"
                min={1}
                max={65535}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                disabled={busy}
                aria-label={t("mcp.transports.portAria")}
                className="w-28 rounded-none border border-zinc-800 bg-zinc-950/70 px-2.5 py-1.5 text-xs font-mono text-zinc-200 focus:outline-none focus:border-blue-500/50"
              />
              <Button
                variant="secondary"
                size="sm"
                onClick={savePort}
                disabled={busy || portInput.trim() === String(status?.port ?? 45123)}
              >
                {t("mcp.transports.savePort")}
              </Button>
            </div>
            {(bindError || (status?.enabled && !status?.running)) && (
              <div className="rounded-none border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {bindError
                  ? t("mcp.transports.bindError", { error: bindError })
                  : t("mcp.transports.notListeningError", { port: status?.port ?? 45123 })}
              </div>
            )}
            {status?.running && <CopyBlock label={t("mcp.transports.endpointLabel")} body={status.url} />}
          </div>

          <div className="rounded-none border border-zinc-800/80 bg-zinc-950/50 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-white text-sm">{t("mcp.transports.readOnlyTitle")}</span>
              <Switch
                checked={!!status?.readOnly}
                disabled={busy}
                onChange={toggleReadOnly}
                label={t("mcp.transports.readOnlyLabel")}
              />
            </div>
            <p className="text-xs text-zinc-400">
              {t("mcp.transports.readOnlyDescBefore")}{" "}
              <span className="font-mono text-zinc-300">confirm: true</span>
              {status ? ` (${t("mcp.catalogue.readOnlyCount", { count: status.readToolCount })})` : ""}
              .
            </p>
          </div>

          <div className="rounded-none border border-zinc-800/80 bg-zinc-950/50 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-medium text-white text-sm">{t("mcp.transports.authTitle")}</span>
                {!authEnabled && (
                  <span className="px-1.5 py-0.5 rounded-none border border-amber-500/30 bg-amber-500/15 text-amber-300 text-[10px] font-semibold uppercase">
                    {t("mcp.token.disabledBadge")}
                  </span>
                )}
              </div>
              <Switch
                checked={authEnabled}
                disabled={busy}
                onChange={toggleAuthEnabled}
                label={t("mcp.transports.authLabel")}
              />
            </div>
            <p className="text-xs text-zinc-400">
              {authEnabled
                ? t("mcp.transports.authDescOn")
                : t("mcp.transports.authDescOff", { port: effectivePort })}
            </p>
          </div>
        </div>
      </Section>

      {/* ---------- Token ---------- */}
      <Section
        icon={KeyRound}
        title={t("mcp.token.title")}
        subtitle={authEnabled ? t("mcp.token.subtitle") : t("mcp.token.subtitleNoAuth")}
      >
        <div className="space-y-3">
          {!authEnabled && (
            <div className="rounded-none border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              {t("mcp.token.disabledNote")}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={revealToken} disabled={busy}>
              <KeyRound className="w-3.5 h-3.5" />
              {token ? t("mcp.token.shown") : t("mcp.token.reveal")}
            </Button>
            <Button variant="outline" size="sm" onClick={rotate} disabled={busy}>
              <RefreshCw className="w-3.5 h-3.5" />
              {t("mcp.token.rotate")}
            </Button>
            <span className="text-xs text-zinc-500">
              {t("mcp.token.storedAtBefore")}{" "}
              <span className="font-mono">{status?.tokenPath || "~/.config/hsx2dock/mcp.json"}</span>{" "}
              {t("mcp.token.storedAtAfter")}
            </span>
          </div>
          {token && <CopyBlock label={t("mcp.token.bearerLabel")} body={token} />}
          <p className="text-xs text-zinc-500">
            {t("mcp.token.rotateNote")}
          </p>
        </div>
      </Section>

      {/* ---------- Setup ---------- */}
      <Section
        icon={BookOpen}
        title={t("mcp.setup.title")}
        subtitle={t("mcp.setup.subtitle")}
      >
        <div className="space-y-4">
          <div className="space-y-2">
            <h4 className="text-sm font-semibold text-zinc-200">{t("mcp.setup.step1")}</h4>
            <CopyBlock label={t("mcp.setup.shellCommand")} body={claudeCodeSnippet} />
          </div>
          <div className="space-y-2">
            <h4 className="text-sm font-semibold text-zinc-200">
              {t("mcp.setup.step2")}
            </h4>
            <CopyBlock label={t("mcp.setup.mcpServersConfig")} body={desktopSnippet} />
          </div>
          <div className="space-y-2">
            <h4 className="text-sm font-semibold text-zinc-200">
              {t("mcp.setup.step3")}
            </h4>
            <p className="text-xs text-zinc-500">
              {authEnabled ? t("mcp.setup.step3Note") : t("mcp.setup.step3NoteNoAuth")}
            </p>
            <CopyBlock label={t("mcp.setup.httpConfig")} body={httpSnippet} />
          </div>
        </div>
      </Section>

      {/* ---------- Skill prompt ---------- */}
      <Section
        icon={MessageSquareText}
        title={t("mcp.instructions.title")}
        subtitle={t("mcp.instructions.subtitle")}
      >
        <CopyBlock
          label={t("mcp.instructions.skillPromptLabel")}
          body={skillPrompt}
          onCopied={() => toastSuccess(t("mcp.toast.promptCopiedTitle"), t("mcp.toast.promptCopiedBody"))}
        />
        <p className="text-xs text-zinc-500">
          {t("mcp.instructions.noteBefore")}{" "}
          <span className="font-mono text-zinc-400">hsx2dock://guide</span>
          {t("mcp.instructions.noteAfter") !== "." ? ` ${t("mcp.instructions.noteAfter")}` : t("mcp.instructions.noteAfter")}
        </p>
      </Section>

      {/* ---------- Safety ---------- */}
      <Section
        icon={ShieldAlert}
        title={t("mcp.safety.title")}
        subtitle={t("mcp.safety.subtitle")}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          {[
            {
              access: "read",
              detail: t("mcp.safety.read"),
            },
            {
              access: "write",
              detail: t("mcp.safety.write"),
            },
            {
              access: "destructive",
              detail: t("mcp.safety.destructive"),
            },
          ].map((r) => (
            <div
              key={r.access}
              className="rounded-none border border-zinc-800/80 bg-zinc-950/50 p-3 space-y-2"
            >
              <AccessBadge access={r.access} />
              <p className="text-xs text-zinc-400">{r.detail}</p>
            </div>
          ))}
        </div>
        <p className="text-xs text-zinc-500">
          {t("mcp.safety.remoteNote")}
        </p>
        <p className="text-xs text-zinc-500">
          {t("mcp.safety.stdioNote")}
        </p>
      </Section>

      {/* ---------- Tool catalogue ---------- */}
      <Section
        icon={Bot}
        title={t("mcp.catalogue.title", { count: tools.length })}
        subtitle={t("mcp.catalogue.subtitle")}
      >
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("mcp.catalogue.filterPlaceholder")}
            aria-label={t("mcp.catalogue.filterAria")}
            className="flex-1 rounded-none border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-blue-500/50"
          />
          <div className="flex items-center gap-1 shrink-0">
            {(["all", "read", "write", "destructive"] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setAccessFilter(lvl)}
                className={`px-2.5 py-2 text-[11px] font-medium rounded-none border transition-colors ${
                  accessFilter === lvl
                    ? "border-blue-500/60 bg-blue-500/15 text-blue-200"
                    : "border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {t(
                  lvl === "all"
                    ? "mcp.catalogue.filterAll"
                    : lvl === "read"
                      ? "mcp.catalogue.filterRead"
                      : lvl === "write"
                        ? "mcp.catalogue.filterWrite"
                        : "mcp.catalogue.filterDestructive"
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-4">
          {(showAllTools ? groups : groups.slice(0, 6)).map(([domain, items]) => (
            <div key={domain} className="space-y-1.5">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                {(() => {
                  const domainKeys = {
                    engine: "mcp.domain.engine",
                    endpoint: "mcp.domain.endpoint",
                    registry: "mcp.domain.registry",
                    container: "mcp.domain.container",
                    image: "mcp.domain.image",
                    volume: "mcp.domain.volume",
                    network: "mcp.domain.network",
                    compose: "mcp.domain.compose",
                    builder: "mcp.domain.builder",
                    gateway: "mcp.domain.gateway",
                    cluster: "mcp.domain.cluster",
                    helm: "mcp.domain.helm",
                  } as const;
                  const key = domainKeys[domain as keyof typeof domainKeys];
                  return key ? t(key) : domain;
                })()}{" "}
                · {items.length}
              </h4>
              <div className="rounded-none border border-zinc-800/80 divide-y divide-zinc-800/60 overflow-hidden">
                {items.map((tool) => {
                  const isExpanded = expandedTool === tool.name;
                  const schemaProps =
                    (tool.inputSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined)
                      ?.properties ?? {};
                  const schemaRequired = new Set<string>(
                    (tool.inputSchema as { required?: string[] } | undefined)?.required ?? []
                  );
                  const paramEntries = Object.entries(schemaProps);
                  return (
                    <div key={tool.name} className="hover:bg-zinc-900/40">
                      <button
                        type="button"
                        onClick={() => setExpandedTool(isExpanded ? null : tool.name)}
                        className="w-full text-left px-3 py-2 cursor-pointer"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          {isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                          )}
                          <span className="font-mono text-[12px] text-zinc-100">{tool.name}</span>
                          <AccessBadge access={tool.access} />
                          {tool.engineOnly && (
                            <span className="px-1.5 py-0.5 rounded-none border border-fuchsia-500/30 bg-fuchsia-500/15 text-fuchsia-300 text-[10px] font-semibold uppercase">
                              {t("mcp.catalogue.localEngineOnly")}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-zinc-400 mt-1 pl-5">{tool.description}</p>
                        {tool.actions.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1 mt-1.5 pl-5">
                            <span className="text-[10px] uppercase tracking-wider text-zinc-500 mr-1">
                              {t("mcp.catalogue.actionsLabel")}:
                            </span>
                            {tool.actions.map((act) => (
                              <span
                                key={act}
                                className="px-1.5 py-0.5 font-mono text-[10px] bg-zinc-900 border border-zinc-800 text-zinc-300"
                              >
                                {act}
                              </span>
                            ))}
                          </div>
                        )}
                      </button>

                      {isExpanded && (
                        <div className="px-8 pb-3 pt-1 border-t border-zinc-800/50 bg-zinc-950/50 space-y-2">
                          <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                            {t("mcp.catalogue.paramsLabel")}
                          </div>
                          {paramEntries.length === 0 ? (
                            <p className="text-xs text-zinc-500 italic">{t("mcp.catalogue.noParams")}</p>
                          ) : (
                            <div className="space-y-1.5">
                              {paramEntries.map(([pName, pSpec]) => {
                                const pType = Array.isArray(pSpec.type)
                                  ? (pSpec.type as string[]).join(" | ")
                                  : String(pSpec.type ?? "any");
                                const pEnum = Array.isArray(pSpec.enum)
                                  ? (pSpec.enum as string[]).join(" | ")
                                  : null;
                                const pDesc = typeof pSpec.description === "string" ? pSpec.description : "";
                                const isReq = schemaRequired.has(pName);
                                return (
                                  <div key={pName} className="text-xs flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-2">
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <span className="font-mono text-zinc-200">{pName}</span>
                                      <span className="font-mono text-[10px] text-zinc-500">
                                        ({pEnum ?? pType})
                                      </span>
                                      {isReq && (
                                        <span className="px-1 py-0.2 text-[9px] uppercase bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                          {t("mcp.catalogue.requiredBadge")}
                                        </span>
                                      )}
                                    </div>
                                    {pDesc && <span className="text-zinc-400">{pDesc}</span>}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {groups.length > 6 && (
          <Button variant="ghost" size="sm" onClick={() => setShowAllTools((v) => !v)}>
            {showAllTools ? t("mcp.catalogue.showFewer") : t("mcp.catalogue.showAll", { count: groups.length })}
          </Button>
        )}
      </Section>

      {/* ---------- Resources and prompts ---------- */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Section
          icon={BookOpen}
          title={t("mcp.resources.title", { count: resources.length })}
          subtitle={t("mcp.resources.subtitle")}
        >
          <div className="rounded-none border border-zinc-800/80 divide-y divide-zinc-800/60 overflow-hidden">
            {resources.map((r) => (
              <div key={r.uri} className="px-3 py-2 hover:bg-zinc-900/40">
                <span className="font-mono text-[12px] text-zinc-100 break-all">{r.uri}</span>
                <p className="text-xs text-zinc-400 mt-1">{r.description}</p>
              </div>
            ))}
          </div>
        </Section>

        <Section
          icon={MessageSquareText}
          title={t("mcp.prompts.title", { count: prompts.length })}
          subtitle={t("mcp.prompts.subtitle")}
        >
          <div className="rounded-none border border-zinc-800/80 divide-y divide-zinc-800/60 overflow-hidden">
            {prompts.map((p) => (
              <div key={p.name} className="px-3 py-2 hover:bg-zinc-900/40">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[12px] text-zinc-100">{p.name}</span>
                  {p.arguments.map((a) => (
                    <span
                      key={a.name}
                      title={a.description}
                      className="px-1.5 py-0.5 rounded-none border border-zinc-700 bg-zinc-800/60 text-zinc-400 text-[10px] font-mono"
                    >
                      {a.name}
                      {a.required ? "" : "?"}
                    </span>
                  ))}
                </div>
                <p className="text-xs text-zinc-400 mt-1">{p.description}</p>
              </div>
            ))}
          </div>
        </Section>
      </div>

        <p className="text-xs text-zinc-600 pb-4">
          {t("mcp.footer.summary", {
            server: status ? `${status.serverName} v${status.serverVersion}` : "hsx2dock",
            count: tools.length,
          })}
        </p>
      </div>
    </div>
  );
};
