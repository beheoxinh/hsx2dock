import React, { useMemo, useState } from "react";
import { CheckCircle2, FileCode2, GitCompare, Rocket, X } from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import {
  QUICK_DEPLOY_DEFAULTS,
  buildQuickDeploy,
  classifyDiff,
  diffStats,
  validateQuickDeploy,
} from "../../lib/k8sManifest";
import type { DiffLineKind, QuickDeployInput, QuickServiceType } from "../../lib/k8sManifest";
import { useTranslation } from "../../i18n";

/** Same limit the backend enforces on `kubectl apply` input. */
const MAX_BYTES = 90 * 1024;
const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).length;

const INPUT =
  "h-8 w-full rounded-none border border-zinc-800 bg-zinc-950 px-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500 disabled:opacity-50";

const DIFF_LINE: Record<DiffLineKind, string> = {
  add: "bg-emerald-500/10 text-emerald-300",
  del: "bg-rose-500/10 text-rose-300",
  hunk: "bg-cyan-500/5 text-cyan-300",
  header: "font-semibold text-zinc-400",
  meta: "text-zinc-500",
  context: "text-zinc-500",
};

type Tab = "yaml" | "quick";

interface DiffResult {
  /** The YAML that was diffed; a different current text makes the diff stale. */
  source: string;
  text: string;
  changed: boolean;
}

/** Parses a number input; an empty field becomes NaN so validation flags it. */
const parseNum = (s: string): number => (s.trim() === "" ? NaN : Number(s));
const numText = (n: number): string => (Number.isNaN(n) ? "" : String(n));

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      {children}
    </label>
  );
}

/**
 * Apply raw YAML to a cluster (with a server-side dry-run diff first), or
 * generate a Deployment (+ Service) from a small form. Nothing is applied
 * without the user pressing Apply or Deploy.
 */
export function YamlApplyModal({
  cluster,
  initialYaml = "",
  initialTab = "yaml",
  title,
  onClose,
  onApplied,
}: {
  cluster: string;
  initialYaml?: string;
  initialTab?: "yaml" | "quick";
  title?: string;
  onClose: () => void;
  onApplied?: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [yaml, setYaml] = useState(initialYaml);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [busy, setBusy] = useState<"diff" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);
  const [form, setForm] = useState<QuickDeployInput>(QUICK_DEPLOY_DEFAULTS);

  const bytes = byteLength(yaml);
  const overLimit = bytes > MAX_BYTES;
  const diffStale = diff !== null && diff.source !== yaml;
  const diffLines = useMemo(() => (diff ? classifyDiff(diff.text) : []), [diff]);
  const stats = useMemo(() => (diff ? diffStats(diff.text) : null), [diff]);
  const formErrors = useMemo(() => validateQuickDeploy(form), [form]);
  const preview = useMemo(() => buildQuickDeploy(form), [form]);

  const setField = <K extends keyof QuickDeployInput>(key: K, value: QuickDeployInput[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const runDiff = async () => {
    if (busy) return;
    if (!yaml.trim()) return setError(t("kubernetes.yamlModal.emptyDiff"));
    if (overLimit) return setError(t("kubernetes.yamlModal.overLimit"));
    const source = yaml;
    setBusy("diff");
    setError(null);
    try {
      const r = await api.diffClusterYaml(cluster, source);
      setDiff({ source, text: r.diff, changed: r.changed });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const runApply = async (text: string) => {
    if (busy) return;
    if (!text.trim()) return setError(t("kubernetes.yamlModal.emptyApply"));
    if (byteLength(text) > MAX_BYTES) return setError(t("kubernetes.yamlModal.overLimit"));
    setBusy("apply");
    setError(null);
    try {
      const out = await api.applyClusterYaml(cluster, text);
      setOutput(out.trim() || t("kubernetes.yamlModal.appliedStatus"));
      setDiff(null);
      toast.success(t("kubernetes.yamlModal.appliedToast"), out.trim().split("\n")[0] || undefined);
      onApplied?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  // Tab inserts two spaces instead of moving focus out of the editor.
  const onEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab" || e.shiftKey) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    setYaml(yaml.slice(0, start) + "  " + yaml.slice(end));
    requestAnimationFrame(() => {
      el.selectionStart = el.selectionEnd = start + 2;
    });
  };

  const openQuickInEditor = () => {
    setYaml(preview);
    setDiff(null);
    setError(null);
    setTab("yaml");
  };

  const tabButton = (id: Tab, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      disabled={busy !== null}
      onClick={() => setTab(id)}
      className={`px-3 py-2 text-xs font-medium rounded-none transition-colors disabled:opacity-50 ${
        tab === id
          ? "text-white border-b-2 border-indigo-400 bg-zinc-800/40"
          : "text-zinc-400 hover:text-zinc-200"
      }`}
    >
      {label}
    </button>
  );

  const modalTitle = title ?? t("kubernetes.yamlModal.defaultTitle");

  return (
    <ModalShell
      open
      onClose={onClose}
      busy={busy !== null}
      ariaLabel={modalTitle}
      className="flex h-[85vh] w-[min(1000px,94vw)] flex-col rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-white">{modalTitle}</p>
          <p className="text-[11px] text-zinc-500">
            {t("kubernetes.yamlModal.subtitleBefore")} <span className="font-mono">{cluster}</span>{" "}
            {t("kubernetes.yamlModal.subtitleAfter")}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          title={t("common.app.close")}
          aria-label={t("common.app.close")}
          disabled={busy !== null}
          onClick={onClose}
          className="h-7 w-7 rounded-none text-zinc-400"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div role="tablist" className="flex items-center gap-1 border-b border-zinc-800/60 px-4 pt-2">
        {tabButton("yaml", t("kubernetes.yamlModal.tabYaml"))}
        {tabButton("quick", t("kubernetes.yamlModal.tabQuick"))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
        {tab === "yaml" ? (
          <>
            <textarea
              value={yaml}
              onChange={(e) => setYaml(e.target.value)}
              onKeyDown={onEditorKeyDown}
              spellCheck={false}
              disabled={busy !== null}
              aria-label={t("kubernetes.yamlModal.editorAria")}
              placeholder="apiVersion: v1&#10;kind: ConfigMap&#10;…"
              className="min-h-[220px] flex-1 w-full resize-none rounded-none border border-zinc-800 bg-zinc-950 p-3 font-mono text-[12px] leading-relaxed text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            />
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`text-[11px] font-mono tabular-nums ${
                  overLimit ? "text-rose-400" : "text-zinc-500"
                }`}
              >
                {t("kubernetes.yamlModal.sizeRatio", { kb: (bytes / 1024).toFixed(1) })}
              </span>
              <div className="ml-auto flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-none"
                  isLoading={busy === "diff"}
                  disabled={busy !== null || !yaml.trim() || overLimit}
                  onClick={runDiff}
                >
                  <GitCompare className="h-3.5 w-3.5" />
                  {t("kubernetes.yamlModal.diffBtn")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-none"
                  isLoading={busy === "apply"}
                  disabled={busy !== null || !yaml.trim() || overLimit}
                  onClick={() => runApply(yaml)}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {t("kubernetes.yamlModal.applyBtn")}
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
            <div className="space-y-3">
              <Field label={t("kubernetes.yamlModal.quick.name")}>
                <input
                  className={INPUT}
                  value={form.name}
                  disabled={busy !== null}
                  placeholder="my-app"
                  onChange={(e) => setField("name", e.target.value)}
                />
              </Field>
              <Field label={t("kubernetes.yamlModal.quick.image")}>
                <input
                  className={INPUT}
                  value={form.image}
                  disabled={busy !== null}
                  placeholder="nginx:1.27"
                  onChange={(e) => setField("image", e.target.value)}
                />
              </Field>
              <p className="text-[11px] leading-relaxed text-amber-300/80">
                {t("kubernetes.yamlModal.quick.imageHintBefore")}{" "}
                <span className="font-mono">kind load docker-image &lt;image&gt; --name {cluster}</span>
                {t("kubernetes.yamlModal.quick.imageHintAfter")}
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label={t("kubernetes.yamlModal.quick.namespace")}>
                  <input
                    className={INPUT}
                    value={form.namespace}
                    disabled={busy !== null}
                    onChange={(e) => setField("namespace", e.target.value)}
                  />
                </Field>
                <Field label={t("kubernetes.yamlModal.quick.replicas")}>
                  <input
                    className={INPUT}
                    type="number"
                    min={0}
                    max={50}
                    disabled={busy !== null}
                    value={numText(form.replicas)}
                    onChange={(e) => setField("replicas", parseNum(e.target.value))}
                  />
                </Field>
                <Field label={t("kubernetes.yamlModal.quick.containerPort")}>
                  <input
                    className={INPUT}
                    type="number"
                    min={0}
                    max={65535}
                    disabled={busy !== null}
                    value={numText(form.containerPort)}
                    onChange={(e) => setField("containerPort", parseNum(e.target.value))}
                  />
                </Field>
                <Field label={t("kubernetes.yamlModal.quick.service")}>
                  <select
                    className={INPUT}
                    value={form.serviceType}
                    disabled={busy !== null}
                    onChange={(e) => setField("serviceType", e.target.value as QuickServiceType)}
                  >
                    <option value="none">{t("kubernetes.yamlModal.quick.serviceNone")}</option>
                    <option value="ClusterIP">ClusterIP</option>
                    <option value="NodePort">NodePort</option>
                  </select>
                </Field>
              </div>
              {form.serviceType === "NodePort" && (
                <Field label={t("kubernetes.yamlModal.quick.nodePortLabel")}>
                  <input
                    className={INPUT}
                    type="number"
                    disabled={busy !== null}
                    value={numText(form.nodePort)}
                    onChange={(e) => setField("nodePort", parseNum(e.target.value))}
                  />
                </Field>
              )}
              <Field label={t("kubernetes.yamlModal.quick.envLabel")}>
                <textarea
                  className="w-full resize-none rounded-none border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                  rows={4}
                  spellCheck={false}
                  disabled={busy !== null}
                  value={form.env}
                  placeholder={"LOG_LEVEL=info\nMODE=prod"}
                  onChange={(e) => setField("env", e.target.value)}
                />
              </Field>
              {formErrors.length > 0 && (
                <ul className="space-y-0.5 rounded-none border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
                  {formErrors.map((msg) => (
                    <li key={msg}>• {msg}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex min-h-0 flex-col gap-2">
              <span className="text-[10px] uppercase tracking-wider text-zinc-500">
                {t("kubernetes.yamlModal.quick.generatedYaml")}
              </span>
              <pre className="min-h-[200px] flex-1 overflow-auto rounded-none border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-300 select-text">
                {preview}
              </pre>
              <div className="flex items-center justify-end gap-2">
                <Button variant="outline" size="sm" className="rounded-none" disabled={busy !== null} onClick={openQuickInEditor}>
                  <FileCode2 className="h-3.5 w-3.5" />
                  {t("kubernetes.yamlModal.quick.openInEditor")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-none"
                  isLoading={busy === "apply"}
                  disabled={busy !== null || formErrors.length > 0}
                  onClick={() => runApply(preview)}
                >
                  <Rocket className="h-3.5 w-3.5" />
                  {t("kubernetes.yamlModal.quick.deploy")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="whitespace-pre-wrap break-words rounded-none border border-rose-500/30 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-300"
          >
            {error}
          </div>
        )}

        {diff && (
          <div className="rounded-none border border-zinc-800 bg-zinc-950/60">
            <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-3 py-2 text-[11px]">
              <span className="font-semibold text-zinc-300">{t("kubernetes.yamlModal.diffTitle")}</span>
              {stats && (
                <span className="font-mono">
                  <span className="text-emerald-400">+{stats.added}</span>{" "}
                  <span className="text-rose-400">-{stats.removed}</span>
                </span>
              )}
              {diffStale && (
                <span className="rounded-none border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-amber-300">
                  {t("kubernetes.yamlModal.diffStale")}
                </span>
              )}
            </div>
            {!diff.changed || diff.text.trim() === "" ? (
              <p className="px-3 py-3 text-xs text-zinc-500">
                {t("kubernetes.yamlModal.diffNoChanges")}
              </p>
            ) : (
              <pre className="max-h-72 overflow-auto py-2 font-mono text-[11px] leading-relaxed select-text">
                {diffLines.map((l, i) => (
                  <div key={i} className={`whitespace-pre px-3 ${DIFF_LINE[l.kind]}`}>
                    {l.text || " "}
                  </div>
                ))}
              </pre>
            )}
          </div>
        )}

        {output && (
          <div className="rounded-none border border-emerald-500/30 bg-emerald-500/5">
            <div className="border-b border-emerald-500/20 px-3 py-2 text-[11px] font-semibold text-emerald-300">
              {t("kubernetes.yamlModal.kubectlOutput")}
            </div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-[11px] text-zinc-300 select-text">
              {output}
            </pre>
          </div>
        )}
      </div>
    </ModalShell>
  );
}
