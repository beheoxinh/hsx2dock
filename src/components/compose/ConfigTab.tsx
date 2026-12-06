import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FileDiff, Loader2, Play, RefreshCw, RotateCcw, Save, XCircle } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { clearEditorDraft, saveEditorDraft, takeEditorDraft } from "../../lib/composeStore";
import { diffCounts, diffLines, withContext } from "../../lib/textDiff";
import { locateComposeError } from "../../lib/yamlLocate";
import { cn } from "../../lib/utils";
import type { ComposeValidation } from "../../types";
import { YamlEditor, type YamlEditorHandle } from "./YamlEditor";
import { useTranslation } from "../../i18n";

/** How often the open file is checked for changes made outside the editor. */
const POLL_MS = 3000;

/**
 * The compose file in an editor: validate with `compose config` (unsaved
 * text goes through stdin), review the diff, save (refused when the file
 * changed on disk meanwhile or does not validate), optionally apply.
 * While visible, the file is polled: clean editors reload silently, dirty
 * ones get a conflict banner.
 */
export const ConfigTab: React.FC<{
  filePath: string;
  busy: boolean;
  onSaved: () => void;
  onApply: () => void;
  onDirtyChange: (dirty: boolean) => void;
  /** False while another drawer tab is shown: the editor stays mounted but must not poll. */
  active?: boolean;
}> = ({ filePath, busy, onSaved, onApply, onDirtyChange, active = true }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [original, setOriginal] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [validation, setValidation] = useState<{ text: string; result: ComposeValidation } | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  // Disk text that replaced the baseline while the editor holds unsaved edits.
  const [diskConflict, setDiskConflict] = useState<string | null>(null);
  const [reloadedNote, setReloadedNote] = useState(false);
  const editorRef = useRef<YamlEditorHandle>(null);
  // Mirrors of the state for the poll loop, which must see the latest text
  // rather than the values from the render that started it.
  const draftRef = useRef("");
  const originalRef = useRef<string | null>(null);
  const diskRef = useRef<string | null>(null);

  const draftKey = `config:${filePath}`;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;

  const applyLoaded = useCallback((text: string) => {
    draftRef.current = text;
    originalRef.current = text;
    diskRef.current = text;
    setOriginal(text);
    setDraft(text);
    setValidation(null);
    setDiskConflict(null);
    clearEditorDraft(draftKeyRef.current);
  }, []);

  const load = useCallback(async () => {
    try {
      const disk = await api.composeReadFile(filePath);
      const saved = takeEditorDraft(draftKey);
      if (saved && saved.draft !== saved.original) {
        draftRef.current = saved.draft;
        originalRef.current = saved.original ?? disk;
        diskRef.current = disk;
        setOriginal(saved.original ?? disk);
        setDraft(saved.draft);
        setValidation(null);
        setDiskConflict(saved.original !== null && disk !== saved.original ? disk : null);
      } else {
        applyLoaded(disk);
      }
      setLoadError(null);
    } catch (e) {
      setLoadError(String(e));
    }
  }, [filePath, draftKey, applyLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  const onEdit = (text: string) => {
    draftRef.current = text;
    setDraft(text);
  };

  // Poll the file while the tab is visible and selected; stop when hidden,
  // deselected or unmounted. (The drawer keeps this editor mounted on other tabs.)
  useEffect(() => {
    let timer: number | null = null;
    let reading = false;
    const tick = async () => {
      if (reading || originalRef.current === null) return;
      reading = true;
      try {
        const disk = await api.composeReadFile(filePath);
        if (disk === diskRef.current) return;
        diskRef.current = disk;
        if (disk === originalRef.current) {
          // Back at the saved text (e.g. restored outside): nothing to resolve.
          setDiskConflict(null);
        } else if (draftRef.current === originalRef.current) {
          applyLoaded(disk);
          setReloadedNote(true);
        } else {
          setDiskConflict(disk);
        }
      } catch {
        // A missing or unreadable file is often a transient state during another
        // program's save; the next tick retries.
      } finally {
        reading = false;
      }
    };
    const stop = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const start = () => {
      if (timer === null) timer = window.setInterval(() => void tick(), POLL_MS);
    };
    const onVisibility = () => {
      if (active && document.visibilityState === "visible") {
        void tick();
        start();
      } else {
        stop();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [filePath, applyLoaded, active]);

  useEffect(() => {
    if (!reloadedNote) return;
    const t = window.setTimeout(() => setReloadedNote(false), 3000);
    return () => window.clearTimeout(t);
  }, [reloadedNote]);

  const dirty = original !== null && draft !== original;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  // Dirty-state unmount guard: warn on page unload, preserve unsaved draft
  // across accidental component unmounts, and clear parent dirty state.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  useEffect(() => {
    return () => {
      if (originalRef.current !== null && draftRef.current !== originalRef.current) {
        saveEditorDraft(draftKeyRef.current, draftRef.current, originalRef.current);
      }
      onDirtyChange(false);
    };
  }, [onDirtyChange]);

  const diff = useMemo(
    () => (showDiff && dirty && original !== null ? diffLines(original, draft) : []),
    [showDiff, dirty, original, draft]
  );
  const counts = useMemo(() => (showDiff && dirty ? diffCounts(diff) : null), [showDiff, dirty, diff]);
  const stale = validation !== null && validation.text !== draft;

  const validate = async (): Promise<ComposeValidation | null> => {
    setChecking(true);
    try {
      const result = await api.composeValidate(filePath, draft);
      setValidation({ text: draft, result });
      return result;
    } catch (e) {
      toast.error(t("compose.config.validationFailedToast"), String(e));
      return null;
    } finally {
      setChecking(false);
    }
  };

  const save = async (apply: boolean) => {
    if (original === null) return;
    const check = validation && !stale ? validation.result : await validate();
    if (!check?.ok) {
      toast.error(t("compose.config.notSavedToast"), t("compose.config.fixValidationFirst"));
      return;
    }
    setSaving(true);
    try {
      await api.composeSaveFile(filePath, draft, original);
      // Our own write is not an external change: record it as the disk state.
      diskRef.current = draft;
      originalRef.current = draft;
      setOriginal(draft);
      setDiskConflict(null);
      setShowDiff(false);
      toast.success(t("compose.config.savedToast"), filePath);
      onSaved();
      if (apply) onApply();
    } catch (e) {
      toast.error(t("compose.config.saveFailedToast"), String(e));
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <div className="space-y-3 p-4">
        <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{loadError}</p>
        <Button size="sm" onClick={() => void load()}>
          <RefreshCw className="h-3.5 w-3.5" /> {t("common.app.retry")}
        </Button>
      </div>
    );
  }
  if (original === null) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-zinc-500">
        <Loader2 className="h-4 w-4 animate-spin" /> {t("compose.config.loading")}
      </div>
    );
  }

  const result = validation?.result;
  const errorLine =
    result && !result.ok && result.error ? locateComposeError(result.error, validation!.text)?.line ?? null : null;

  const goToLine = (line: number) => {
    setShowDiff(false);
    // The editor is hidden rather than unmounted while the diff shows, so it
    // is only visible again after this frame.
    requestAnimationFrame(() => editorRef.current?.goToLine(line));
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button className="rounded-none" size="sm" variant="outline" onClick={() => void validate()} disabled={checking}>
          {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
          {t("compose.config.validate")}
        </Button>
        <Button
          className="rounded-none"
          size="sm"
          variant={showDiff ? "secondary" : "outline"}
          onClick={() => setShowDiff((v) => !v)}
          disabled={!dirty}
          title={t("compose.config.diffTitle")}
        >
          <FileDiff className="h-3.5 w-3.5" />
          {t("compose.config.diff")}
          {counts && (
            <span className="font-mono text-[10px]">
              <span className="text-emerald-400">+{counts.added}</span> <span className="text-rose-400">−{counts.removed}</span>
            </span>
          )}
        </Button>
        <Button
          className="rounded-none"
          size="sm"
          variant="ghost"
          onClick={() => {
            clearEditorDraft(draftKey);
            onEdit(original);
          }}
          disabled={!dirty}
          title={t("compose.config.revertTitle")}
        >
          <RotateCcw className="h-3.5 w-3.5" /> {t("compose.config.revert")}
        </Button>
        <Button
          className="rounded-none"
          size="sm"
          variant="ghost"
          onClick={() => void load()}
          disabled={dirty}
          title={dirty ? t("compose.config.reloadTitleDirty") : t("compose.config.reloadTitle")}
        >
          <RefreshCw className="h-3.5 w-3.5" /> {t("compose.config.reload")}
        </Button>
        <div className="ml-auto flex gap-2">
          <Button className="rounded-none" size="sm" onClick={() => void save(false)} disabled={!dirty || saving}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {t("common.app.save")}
          </Button>
          <Button
            className="rounded-none"
            size="sm"
            variant="primary"
            onClick={() => void save(true)}
            disabled={!dirty || saving || busy}
            title={t("compose.config.saveApplyTitle")}
          >
            <Play className="h-3.5 w-3.5" />
            {t("compose.config.saveApply")}
          </Button>
        </div>
      </div>

      {diskConflict !== null && (
        <div className="flex flex-wrap items-center gap-2 border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="mr-auto">{t("compose.config.conflict")}</span>
          <Button
            className="rounded-none"
            size="sm"
            variant="outline"
            title={t("compose.config.reloadDiscardTitle")}
            onClick={() => {
              applyLoaded(diskConflict);
              setReloadedNote(true);
            }}
          >
            {t("compose.config.reloadDiscard")}
          </Button>
          <Button
            className="rounded-none"
            size="sm"
            variant="outline"
            title={t("compose.config.keepMineTitle")}
            onClick={() => {
              originalRef.current = diskConflict;
              setOriginal(diskConflict);
              setDiskConflict(null);
            }}
          >
            {t("compose.config.keepMine")}
          </Button>
        </div>
      )}

      {result && (
        <div
          className={cn(
            "flex items-start gap-2 border px-3 py-2 text-xs",
            result.ok ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-rose-500/40 bg-rose-500/10 text-rose-200",
            stale && "opacity-60"
          )}
        >
          {result.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 whitespace-pre-wrap break-words font-mono">
            {result.ok
              ? `${t("compose.config.validPrefix", { count: result.model?.services.length ?? 0 })}${
                  result.model?.profiles.length
                    ? t("compose.config.validProfiles", { profiles: result.model.profiles.join(", ") })
                    : ""
                }`
              : result.error}
            {stale && t("compose.config.editedSince")}
          </span>
          {errorLine !== null && (
            <button
              type="button"
              onClick={() => goToLine(errorLine)}
              className="ml-auto shrink-0 border border-rose-500/40 px-2 py-0.5 text-[11px] hover:bg-rose-500/20"
            >
              {t("compose.config.goToLine", { line: errorLine })}
            </button>
          )}
        </div>
      )}

      {showDiff && dirty && (
        <div className="min-h-0 flex-1 overflow-auto border border-zinc-800 bg-zinc-950 font-mono text-[11px] leading-5">
          {withContext(diff, 3).map((l, i) =>
            l === null ? (
              <div key={`gap-${i}`} className="bg-zinc-900/80 px-3 text-zinc-600">
                ⋯
              </div>
            ) : (
              <div
                key={i}
                className={cn(
                  "flex whitespace-pre",
                  l.kind === "add" && "bg-emerald-500/10 text-emerald-200",
                  l.kind === "del" && "bg-rose-500/10 text-rose-200",
                  l.kind === "same" && "text-zinc-400"
                )}
              >
                <span className="w-10 shrink-0 select-none pr-2 text-right text-zinc-600">{l.oldNo ?? ""}</span>
                <span className="w-10 shrink-0 select-none pr-2 text-right text-zinc-600">{l.newNo ?? ""}</span>
                <span className="w-4 shrink-0 select-none">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                <span>{l.text}</span>
              </div>
            )
          )}
        </div>
      )}

      {/* Kept mounted while the diff shows, so undo history and scroll survive. */}
      <div className={cn("relative min-h-0 flex-1 border border-zinc-800 bg-zinc-950", showDiff && dirty && "hidden")}>
        <YamlEditor
          ref={editorRef}
          value={draft}
          onChange={onEdit}
          onSave={() => {
            if (dirty) void save(false);
          }}
          errorLine={errorLine}
          errorMessage={result && !result.ok ? result.error ?? "" : ""}
          ariaLabel={t("compose.config.editorAria")}
        />
      </div>
      <p className="flex flex-wrap items-center gap-x-1 text-[10px] text-zinc-600">
        <span>
          {t("compose.config.footer", {
            path: filePath,
            status: dirty ? t("compose.config.statusUnsaved") : t("compose.config.statusSaved"),
          })}
        </span>
        {reloadedNote && <span className="text-emerald-400">{t("compose.config.reloadedDisk")}</span>}
      </p>
    </div>
  );
};
