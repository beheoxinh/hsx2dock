import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Info, LayoutTemplate, RotateCcw, Save, XCircle } from "lucide-react";
import { Button } from "../ui/Button";
import { useModal } from "../ui/ModalContext";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { DOCKERIGNORE_CHIPS, addDockerignoreLine, getDockerfileTemplates } from "../../lib/dockerfileTemplates";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { BuildProject, LintIssue, LintSeverity } from "../../types";
import { DockerfileEditor, type JumpRequest } from "./DockerfileEditor";
import { ContextSizePanel } from "./ContextSizePanel";
import { ChipToggle } from "./ProjectFormSections";

/** Quiet time after the last keystroke before the linter runs. */
const LINT_DEBOUNCE_MS = 400;
const DOCKERIGNORE = ".dockerignore";

type FileKey = "dockerfile" | "dockerignore";

interface EditFile {
  path: string;
  /** Text as read from disk (or last saved); sent back as `original` on save. */
  original: string;
  draft: string;
  exists: boolean;
  loaded: boolean;
  saving: boolean;
  error: string | null;
}

const emptyFile = (path: string): EditFile => ({
  path,
  original: "",
  draft: "",
  exists: false,
  loaded: false,
  saving: false,
  error: null,
});

const SEVERITY_ICON: Record<LintSeverity, { icon: React.ReactNode; tone: string }> = {
  error: { icon: <XCircle className="h-3.5 w-3.5" />, tone: "border-rose-500/40 text-rose-300 bg-rose-500/10" },
  warning: { icon: <AlertTriangle className="h-3.5 w-3.5" />, tone: "border-amber-500/40 text-amber-300 bg-amber-500/10" },
  info: { icon: <Info className="h-3.5 w-3.5" />, tone: "border-sky-500/40 text-sky-300 bg-sky-500/10" },
};

/** Lint results, one row per issue. A click jumps the editor to the line. */
const LintPanel: React.FC<{ issues: LintIssue[]; error: string | null; onJump: (line: number) => void }> = ({ issues, error, onJump }) => {
  const { t } = useTranslation();
  if (error) return <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{t("builder.files.lint.failed", { error })}</p>;
  if (issues.length === 0) {
    return <p className="border border-zinc-800 px-3 py-2 text-xs text-emerald-300">{t("builder.files.lint.none")}</p>;
  }
  return (
    <ul className="max-h-56 divide-y divide-zinc-800 overflow-y-auto border border-zinc-800">
      {issues.map((i, n) => {
        const s = SEVERITY_ICON[i.severity];
        const sevLabel = t(`builder.files.lint.${i.severity}`);
        return (
          <li key={`${i.line}-${i.code}-${n}`}>
            <button
              type="button"
              onClick={() => onJump(i.line)}
              className="flex w-full items-center gap-3 px-3 py-1.5 text-left text-xs hover:bg-zinc-800/50"
            >
              <span
                role="img"
                aria-label={sevLabel}
                title={`${sevLabel}: ${i.message}`}
                className={cn("inline-flex h-5 w-5 shrink-0 items-center justify-center border", s.tone)}
              >
                {s.icon}
              </span>
              <span className="w-16 shrink-0 font-mono text-[11px] text-zinc-400" title={i.code}>
                {i.code}
              </span>
              <span className="w-14 shrink-0 font-mono text-[11px] text-zinc-500">{t("builder.files.lint.line", { line: i.line })}</span>
              <span className="min-w-0 flex-1 truncate text-zinc-200" title={i.message}>
                {i.message}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
};

/**
 * Local context files: the Dockerfile (with lint and templates) and the
 * .dockerignore, plus the context size panel. Saves go through the conflict
 * check: the backend refuses when the file changed on disk meanwhile.
 */
export const FilesTab: React.FC<{ project: BuildProject; onDirtyChange?: (dirty: boolean) => void }> = ({
  project,
  onDirtyChange,
}) => {
  const modal = useModal();
  const toast = useToast();
  const { t } = useTranslation();
  const contextDir = project.context_dir.trim();
  const dockerfilePath = project.dockerfile.trim() || "Dockerfile";

  const [sub, setSub] = useState<FileKey>("dockerfile");
  const [files, setFiles] = useState<Record<FileKey, EditFile>>(() => ({
    dockerfile: emptyFile(dockerfilePath),
    dockerignore: emptyFile(DOCKERIGNORE),
  }));
  const [lint, setLint] = useState<{ issues: LintIssue[]; error: string | null }>({ issues: [], error: null });
  const [jump, setJump] = useState<JumpRequest | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);

  const anyDirty =
    files.dockerfile.draft !== files.dockerfile.original ||
    files.dockerignore.draft !== files.dockerignore.original;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => onDirtyChange?.(false);
  }, [anyDirty, onDirtyChange]);

  useEffect(() => {
    if (!templatesOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setTemplatesOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [templatesOpen]);

  const load = useCallback(
    async (key: FileKey, path: string) => {
      try {
        const f = await api.builderReadFile(contextDir, path);
        setFiles((prev) => ({
          ...prev,
          [key]: { path, original: f.content, draft: f.content, exists: f.exists, loaded: true, saving: false, error: null },
        }));
      } catch (e) {
        setFiles((prev) => ({ ...prev, [key]: { ...prev[key], path, loaded: true, error: String(e) } }));
      }
    },
    [contextDir]
  );

  // Read both files when the folder or the Dockerfile path changes.
  useEffect(() => {
    void load("dockerfile", dockerfilePath);
    void load("dockerignore", DOCKERIGNORE);
  }, [load, dockerfilePath]);

  const setDraft = (key: FileKey, draft: string) => setFiles((prev) => ({ ...prev, [key]: { ...prev[key], draft } }));

  // Lint the Dockerfile text, debounced, once it has been read.
  const lintDraft = files.dockerfile.draft;
  const lintReady = files.dockerfile.loaded;
  useEffect(() => {
    if (!lintReady) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .builderLintDockerfile(lintDraft)
        .then((issues) => !cancelled && setLint({ issues, error: null }))
        .catch((e) => !cancelled && setLint({ issues: [], error: String(e) }));
    }, LINT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [lintDraft, lintReady]);

  const save = async (key: FileKey) => {
    const f = files[key];
    if (f.saving || f.draft === f.original) return;
    setFiles((prev) => ({ ...prev, [key]: { ...prev[key], saving: true, error: null } }));
    try {
      await api.builderWriteFile(contextDir, f.path, f.draft, f.original);
      setFiles((prev) => ({ ...prev, [key]: { ...prev[key], original: f.draft, exists: true, saving: false } }));
      toast.success(t("common.app.saved"), f.path);
    } catch (e) {
      setFiles((prev) => ({ ...prev, [key]: { ...prev[key], saving: false, error: String(e) } }));
      toast.error(t("builder.files.saveFailed"), String(e));
    }
  };

  const reload = async (key: FileKey) => {
    const f = files[key];
    if (f.draft !== f.original) {
      const ok = await modal.showConfirm(t("builder.files.reloadBody", { path: f.path }), t("builder.files.reloadTitle"), "warning");
      if (!ok) return;
    }
    await load(key, f.path);
  };

  const applyTemplate = async (key: FileKey, text: string, label: string) => {
    const current = files[key].draft;
    if (current.trim() !== "" && current !== text) {
      const name = key === "dockerfile" ? "Dockerfile" : ".dockerignore";
      const ok = await modal.showConfirm(
        t("builder.files.templateBody", { name, label }),
        t("builder.files.templateTitle"),
        "warning"
      );
      if (!ok) return;
    }
    setDraft(key, text);
    setSub(key);
    setTemplatesOpen(false);
  };

  const f = files[sub];
  const dirty = f.draft !== f.original;
  const errors = lint.issues.filter((i) => i.severity === "error").length;
  const warnings = lint.issues.filter((i) => i.severity === "warning").length;
  const markers = lint.issues.map((i) => ({ line: i.line, severity: i.severity }));
  const templates = getDockerfileTemplates();

  const jumpTo = (line: number) => setJump((prev) => ({ line, nonce: (prev?.nonce ?? 0) + 1 }));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" className="flex gap-0 border-b border-zinc-800">
          {(["dockerfile", "dockerignore"] as FileKey[]).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={sub === key}
              onClick={() => setSub(key)}
              className={cn(
                "flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs",
                sub === key ? "border-indigo-500 text-white" : "border-transparent text-zinc-400 hover:text-zinc-200"
              )}
            >
              {key === "dockerfile" ? "Dockerfile" : ".dockerignore"}
              {key === "dockerfile" && files.dockerfile.loaded && (errors > 0 || warnings > 0) && (
                <span className="font-mono text-[10px] text-zinc-500">
                  {errors > 0 && <span className="text-rose-300">{errors}E </span>}
                  {warnings > 0 && <span className="text-amber-300">{warnings}W</span>}
                </span>
              )}
              {files[key].draft !== files[key].original && <span className="text-amber-300" title={t("builder.files.unsavedDot")}>●</span>}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={() => setTemplatesOpen((v) => !v)} aria-expanded={templatesOpen}>
              <LayoutTemplate className="h-3.5 w-3.5" /> {t("builder.files.templates")}
            </Button>
            {templatesOpen && (
              <div className="absolute right-0 z-30 mt-1 max-h-96 w-[min(460px,90vw)] overflow-y-auto border border-zinc-800 bg-zinc-950 shadow-2xl">
                {templates.map((tpl) => (
                  <div key={tpl.id} className="border-b border-zinc-800/80 px-3 py-2 last:border-b-0">
                    <p className="text-xs font-medium text-zinc-200">{tpl.label}</p>
                    <p className="text-[11px] text-zinc-500">{tpl.description}</p>
                    <div className="mt-1.5 flex gap-1.5">
                      <Button size="sm" variant="outline" className="rounded-none" onClick={() => void applyTemplate("dockerfile", tpl.dockerfile, tpl.label)}>
                        {t("builder.files.useAsDockerfile")}
                      </Button>
                      <Button size="sm" variant="ghost" className="rounded-none" onClick={() => void applyTemplate("dockerignore", tpl.dockerignore, tpl.label)}>
                        {t("builder.files.useAsDockerignore")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={() => void reload(sub)} title={t("builder.files.reloadHint")}>
            <RotateCcw className="h-3.5 w-3.5" /> {t("builder.files.reload")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            className="rounded-none gap-1.5"
            disabled={!dirty || f.saving}
            isLoading={f.saving}
            title={t("builder.files.saveHint")}
            onClick={() => void save(sub)}
          >
            <Save className="h-3.5 w-3.5" /> {t("common.app.save")}
          </Button>
        </div>
      </div>

      {f.error && (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          <span className="min-w-0 break-words">{f.error}</span>
          <span className="text-[11px] text-rose-300/80">{t("builder.files.conflictHint")}</span>
        </div>
      )}
      {f.loaded && !f.exists && (
        <p className="flex items-center gap-1.5 text-[11px] text-amber-300">
          <AlertTriangle className="h-3 w-3" />
          {sub === "dockerfile" ? t("builder.files.missingDockerfile", { path: f.path }) : t("builder.files.missingDockerignore")}
        </p>
      )}
      {dirty && <p className="text-[11px] text-amber-300">{t("builder.files.unsavedNotice")}</p>}

      {sub === "dockerignore" && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-zinc-500">{t("builder.files.addChip")}</span>
          {DOCKERIGNORE_CHIPS.map((c) => {
            const present = f.draft.split("\n").map((l) => l.trim()).includes(c);
            return (
              <ChipToggle
                key={c}
                label={c}
                on={present}
                title={present ? t("builder.files.chipAlready") : t("builder.files.chipAppend", { pattern: c })}
                onToggle={() => !present && setDraft("dockerignore", addDockerignoreLine(f.draft, c))}
              />
            );
          })}
        </div>
      )}

      <DockerfileEditor
        ariaLabel={sub === "dockerfile" ? t("builder.files.editorAria.dockerfile") : t("builder.files.editorAria.dockerignore")}
        value={f.draft}
        language={sub === "dockerfile" ? "dockerfile" : "plain"}
        onChange={(draft) => setDraft(sub, draft)}
        onSave={() => void save(sub)}
        markers={sub === "dockerfile" ? markers : []}
        jump={sub === "dockerfile" ? jump : null}
      />

      {sub === "dockerfile" && <LintPanel issues={lint.issues} error={lint.error} onJump={jumpTo} />}

      <ContextSizePanel contextDir={contextDir} dockerfile={dockerfilePath} />
    </div>
  );
};
