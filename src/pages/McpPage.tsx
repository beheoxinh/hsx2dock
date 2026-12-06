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

  // Grouped by the first word of the tool name: engine_*, container_*, …
  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const matched = tools.filter(
      (t) =>
        !q ||
        t.name.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
    );
    const byPrefix = new Map<string, McpToolInfo[]>();
    for (const t of matched) {
      const key = t.name.split("_")[0];
      const bucket = byPrefix.get(key) ?? [];
      bucket.push(t);
      byPrefix.set(key, bucket);
    }
    return [...byPrefix.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
    );
  }, [tools, filter]);

  const stdioPath = status?.stdioPath || "hsx2dock-mcp";
  const shellQuote = (value: string) =>
    /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)
      ? value
      : `'${value.replace(/'/g, `'\\''`)}'`;
  const quotedStdioPath = shellQuote(stdioPath);
  const effectivePort = status?.port ?? 45123;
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
        hsx2dock: {
          type: "http",
          url: httpUrl,
          headers: {
            Authorization: `Bearer ${token ?? "<token>"}`,
          },
        },
      },
    },
    null,
    2
  );

  const skillPrompt = `You have the Hsx2Dock MCP server connected. It is the control
plane for the rootless Docker engine on this machine: containers, images,
volumes, networks, compose projects, kind/Kubernetes clusters, the engine's own
lifecycle and self-repair, remote endpoints, registry logins, storage and app
config.

Operating rules:
1. Start with engine_get_status. If the engine is stopped, engine_start first;
   if something is wrong, run engine_diagnose before guessing.
2. Read before you write. Every list/get/inspect tool is read-only and cheap.
   Never guess an id, name, or port — fetch it.
3. Tools marked engine_only are refused while a remote endpoint is active. That
   is deliberate: they act on the bundled engine's socket, compose CLI, or local
   kind clusters. Call endpoint_list and endpoint_set_active to switch back
   before retrying.
4. Destructive tools (remove_*, prune_*, *_delete*, container_run, group_save,
   compose_up, compose_service_action, builder_export_sbom, helm_install,
   helm_rollback, helm_repo_remove, etc.) require confirm: true and cannot be
   undone. Confirm the exact target with a read first, and state what you are
   about to change or remove.
5. Long operations (image_pull, image_push, image_build, compose_up,
   cluster_create, storage_migrate_data_root) run synchronously and return once
   complete (builder_start queues immediately unless wait: true). Follow up with
   the matching *_list or builder_logs tool to verify the resulting state.
6. An error message is the engine's own wording. Report it as-is rather than
   paraphrasing it into something more or less severe.
7. Prefer the narrowest tool that answers the question. container_logs with a
   small tail beats container_inspect for log checks, and cluster_summary beats
   polling every Kubernetes resource individually.

Read hsx2dock://guide for the full tool reference, and use the built-in prompts
(diagnose-engine, container-health, cluster-audit, plan-environment) when the
user's request matches one of those jobs.`;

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
              {t("mcp.transports.httpDescAfter")}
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
              <span className="font-mono text-zinc-300">confirm: true</span>.
            </p>
          </div>
        </div>
      </Section>

      {/* ---------- Token ---------- */}
      <Section
        icon={KeyRound}
        title={t("mcp.token.title")}
        subtitle={t("mcp.token.subtitle")}
      >
        <div className="space-y-3">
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
              {t("mcp.setup.step3Note")}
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
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t("mcp.catalogue.filterPlaceholder")}
          aria-label={t("mcp.catalogue.filterAria")}
          className="w-full rounded-none border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-blue-500/50"
        />

        <div className="space-y-4">
          {(showAllTools ? groups : groups.slice(0, 6)).map(([prefix, items]) => (
            <div key={prefix} className="space-y-1.5">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                {prefix} · {items.length}
              </h4>
              <div className="rounded-none border border-zinc-800/80 divide-y divide-zinc-800/60 overflow-hidden">
                {items.map((tool) => (
                  <div key={tool.name} className="px-3 py-2 hover:bg-zinc-900/40">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[12px] text-zinc-100">{tool.name}</span>
                      <AccessBadge access={tool.access} />
                      {tool.engineOnly && (
                        <span className="px-1.5 py-0.5 rounded-none border border-fuchsia-500/30 bg-fuchsia-500/15 text-fuchsia-300 text-[10px] font-semibold uppercase">
                          {t("mcp.catalogue.localEngineOnly")}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-400 mt-1">{tool.description}</p>
                  </div>
                ))}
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
