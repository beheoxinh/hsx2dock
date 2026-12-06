import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Eye, EyeOff, FileText, Loader2, Play, Plus, RefreshCw, RotateCcw, Save, Table2, Trash2 } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { clearEditorDraft, saveEditorDraft, takeEditorDraft } from "../../lib/composeStore";
import { duplicateKeys, isSecretKey, isValidEnvKey, parseEnv, serializeEnv, type EnvRow } from "../../lib/dotenv";
import { cn } from "../../lib/utils";
import { inputClass } from "./composeUi";
import { useTranslation } from "../../i18n";

/** How often the open env file is checked for changes made outside the editor. */
const POLL_MS = 3000;

/** A row with an id that survives edits, deletes and inserts. */
type KeyedRow = EnvRow & { uid: number };
let nextUid = 1;
const keyed = (rows: EnvRow[]): KeyedRow[] => rows.map((r) => ({ ...r, uid: nextUid++ }));

/**
 * The project's env file as an editable key/value table (comments and other
 * lines are kept as they are), or as raw text. Secret-looking values are
 * hidden until revealed. Polls every 3s while active to detect external edits.
 */
export const EnvTab: React.FC<{
  filePath: string;
  busy: boolean;
  onSaved: () => void;
  onApply: () => void;
  onDirtyChange: (dirty: boolean) => void;
  /** False while another drawer tab is shown: pauses conflict polling. */
  active?: boolean;
}> = ({ filePath, busy, onSaved, onApply, onDirtyChange, active = true }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [envName, setEnvName] = useState(".env");
  const [nameDraft, setNameDraft] = useState(".env");
  const [path, setPath] = useState("");
  const [original, setOriginal] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const [rows, setRows] = useState<KeyedRow[]>([]);
  const [raw, setRaw] = useState("");
  const [mode, setMode] = useState<"table" | "raw">("table");
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ content: string; exists: boolean } | null>(null);
  const [reloadedNote, setReloadedNote] = useState(false);

  const draftKey = `env:${filePath}|${envName}`;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const originalRef = useRef<string | null>(null);
  const diskRef = useRef<string | null>(null);
  const currentRef = useRef<string>("");
  const dirtyRef = useRef<boolean>(false);

  const applyLoaded = useCallback((content: string, fileExists: boolean, filePathResolved: string) => {
    setPath(filePathResolved);
    setExists(fileExists);
    setOriginal(content);
    originalRef.current = content;
    diskRef.current = content;
    setRows(keyed(parseEnv(content)));
    setRaw(content);
    setRevealed(new Set());
    setDiskConflict(null);
    clearEditorDraft(draftKeyRef.current);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const env = await api.composeReadEnv(filePath, envName);
      const saved = takeEditorDraft(draftKey);
      if (saved && saved.draft !== saved.original) {
        const base = saved.original ?? env.content;
        setPath(env.path);
        setExists(env.exists);
        setOriginal(base);
        originalRef.current = base;
        diskRef.current = env.content;
        setRaw(saved.draft);
        setRows(keyed(parseEnv(saved.draft)));
        setRevealed(new Set());
        setDiskConflict(
          saved.original !== null && env.content !== saved.original
            ? { content: env.content, exists: env.exists }
            : null
        );
      } else {
        applyLoaded(env.content, env.exists, env.path);
      }
      setError(null);
    } catch (e) {
      setOriginal(null);
      originalRef.current = null;
      diskRef.current = null;
      setExists(false);
      setRows([]);
      setRaw("");
      setDiskConflict(null);
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [filePath, envName, draftKey, applyLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll the env file every 3s while active and visible.
  useEffect(() => {
    let timer: number | null = null;
    let reading = false;
    const tick = async () => {
      if (reading || originalRef.current === null) return;
      reading = true;
      try {
        const disk = await api.composeReadEnv(filePath, envName);
        if (disk.content === diskRef.current) return;
        diskRef.current = disk.content;
        if (disk.content === originalRef.current) {
          setDiskConflict(null);
        } else if (!dirtyRef.current) {
          applyLoaded(disk.content, disk.exists, disk.path);
          setReloadedNote(true);
        } else {
          setDiskConflict({ content: disk.content, exists: disk.exists });
        }
      } catch {
        // Transient read failure: retry on next tick.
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
  }, [filePath, envName, active, applyLoaded]);

  useEffect(() => {
    if (!reloadedNote) return;
    const t = window.setTimeout(() => setReloadedNote(false), 3000);
    return () => window.clearTimeout(t);
  }, [reloadedNote]);

  // Normalized baseline for table mode so untouched files with CRLF, spaces
  // around `=`, or missing trailing newlines are not marked dirty on open.
  const tableBaseline = useMemo(
    () => (original === null ? null : serializeEnv(parseEnv(original))),
    [original]
  );
  const tableSerialized = useMemo(() => (mode === "table" ? serializeEnv(rows) : ""), [mode, rows]);

  const dirty =
    original !== null &&
    (mode === "table" ? tableSerialized !== tableBaseline : raw !== original);
  const current = mode === "table" ? (dirty ? tableSerialized : original ?? "") : raw;

  currentRef.current = current;
  dirtyRef.current = dirty;

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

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
      if (dirtyRef.current && originalRef.current !== null) {
        saveEditorDraft(draftKeyRef.current, currentRef.current, originalRef.current);
      }
      onDirtyChange(false);
    };
  }, [onDirtyChange]);

  const dups = useMemo(() => duplicateKeys(rows), [rows]);
  const invalid = rows.some((r) => r.kind === "var" && !isValidEnvKey(r.key));

  const switchMode = (next: "table" | "raw") => {
    if (next === mode) return;
    if (next === "raw") setRaw(dirty ? tableSerialized : original ?? "");
    else setRows(keyed(parseEnv(raw)));
    setMode(next);
  };

  const update = (uid: number, patch: Partial<{ key: string; value: string }>) =>
    setRows((prev) => prev.map((r) => (r.uid === uid && r.kind === "var" ? { ...r, ...patch } : r)));

  const save = async (apply: boolean) => {
    if (original === null) return;
    if (mode === "table" && invalid) {
      toast.error(t("compose.env.notSavedToast"), t("compose.env.invalidKeyDesc"));
      return;
    }
    setSaving(true);
    try {
      await api.composeSaveEnv(filePath, envName, current, exists ? original : null);
      diskRef.current = current;
      originalRef.current = current;
      setOriginal(current);
      setExists(true);
      setDiskConflict(null);
      clearEditorDraft(draftKey);
      toast.success(t("compose.env.savedToast"), path);
      onSaved();
      if (apply) onApply();
    } catch (e) {
      toast.error(t("compose.env.saveFailedToast"), String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <input
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !dirty) setEnvName(nameDraft.trim() || ".env");
            }}
            onBlur={() => {
              if (!dirty) setEnvName(nameDraft.trim() || ".env");
              else setNameDraft(envName);
            }}
            title={dirty ? t("compose.env.fileInputTitleDirty") : t("compose.env.fileInputTitle")}
            disabled={dirty}
            className={cn(inputClass, "w-44 rounded-none font-mono")}
            aria-label={t("compose.env.fileInputAria")}
          />
        </div>
        <div className="flex border border-zinc-700">
          <button
            type="button"
            onClick={() => switchMode("table")}
            className={cn("flex items-center gap-1 rounded-none px-2 py-1 text-xs", mode === "table" ? "bg-zinc-800 text-white" : "text-zinc-400")}
          >
            <Table2 className="h-3.5 w-3.5" /> {t("compose.env.modeTable")}
          </button>
          <button
            type="button"
            onClick={() => switchMode("raw")}
            className={cn("flex items-center gap-1 rounded-none border-l border-zinc-700 px-2 py-1 text-xs", mode === "raw" ? "bg-zinc-800 text-white" : "text-zinc-400")}
          >
            <FileText className="h-3.5 w-3.5" /> {t("compose.env.modeRaw")}
          </button>
        </div>
        <Button
          className="rounded-none"
          size="sm"
          variant="ghost"
          onClick={() => {
            clearEditorDraft(draftKey);
            setRows(keyed(parseEnv(original ?? "")));
            setRevealed(new Set());
            setRaw(original ?? "");
          }}
          disabled={!dirty}
        >
          <RotateCcw className="h-3.5 w-3.5" /> {t("compose.env.revert")}
        </Button>
        <Button className="rounded-none" size="sm" variant="ghost" onClick={() => void load()} disabled={dirty}>
          <RefreshCw className="h-3.5 w-3.5" /> {t("compose.env.reload")}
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
            title={t("compose.env.saveApplyTitle")}
          >
            <Play className="h-3.5 w-3.5" /> {t("compose.env.saveApply")}
          </Button>
        </div>
      </div>

      {diskConflict !== null && (
        <div className="flex flex-wrap items-center gap-2 border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="mr-auto">{t("compose.env.conflict")}</span>
          <Button
            className="rounded-none"
            size="sm"
            variant="outline"
            title={t("compose.env.reloadDiscardTitle")}
            onClick={() => {
              applyLoaded(diskConflict.content, diskConflict.exists, path);
              setReloadedNote(true);
            }}
          >
            {t("compose.env.reloadDiscard")}
          </Button>
          <Button
            className="rounded-none"
            size="sm"
            variant="outline"
            title={t("compose.env.keepMineTitle")}
            onClick={() => {
              originalRef.current = diskConflict.content;
              setOriginal(diskConflict.content);
              setExists(diskConflict.exists);
              setDiskConflict(null);
            }}
          >
            {t("compose.env.keepMine")}
          </Button>
        </div>
      )}

      {error ? (
        <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>
      ) : loading ? (
        <div className="flex items-center gap-2 p-6 text-sm text-zinc-500">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("common.app.loading")}
        </div>
      ) : mode === "raw" ? (
        <textarea
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          spellCheck={false}
          aria-label={t("compose.env.rawAria")}
          placeholder="KEY=value"
          className="min-h-0 flex-1 resize-none rounded-none border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-5 text-zinc-100 outline-none"
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto border border-zinc-800">
          {!exists && rows.length === 0 && (
            <p className="px-3 py-4 text-xs text-zinc-500">
              {t("compose.env.notExist", { name: envName })}
            </p>
          )}
          {rows.map((r) => {
            if (r.kind === "raw") {
              return (
                <div key={r.uid} className="truncate border-b border-zinc-800/60 px-3 py-1 font-mono text-[11px] text-zinc-600" title={r.text}>
                  {r.text || " "}
                </div>
              );
            }
            const secret = isSecretKey(r.key);
            const masked = secret && !revealed.has(r.uid);
            const multiline = r.value.includes("\n");
            return (
              <div key={r.uid} className="flex items-start gap-2 border-b border-zinc-800/60 px-2 py-1">
                <input
                  value={r.key}
                  onChange={(e) => update(r.uid, { key: e.target.value })}
                  aria-label={t("compose.env.varNameAria")}
                  className={cn(
                    inputClass,
                    "h-7 w-56 shrink-0 rounded-none font-mono",
                    (!isValidEnvKey(r.key) || dups.has(r.key)) && "border-amber-500/60"
                  )}
                  title={dups.has(r.key) ? t("compose.env.dupTitle") : undefined}
                />
                <span className="pt-1 text-zinc-600">=</span>
                {multiline && !masked ? (
                  <textarea
                    value={r.value}
                    rows={Math.min(6, r.value.split("\n").length)}
                    onChange={(e) => update(r.uid, { value: e.target.value })}
                    aria-label={t("compose.env.valueOfAria", { key: r.key })}
                    spellCheck={false}
                    className={cn(inputClass, "h-auto min-h-[3.5rem] min-w-0 flex-1 resize-y rounded-none py-1 font-mono leading-4")}
                  />
                ) : (
                  <input
                    value={r.value}
                    type={masked ? "password" : "text"}
                    onChange={(e) => update(r.uid, { value: e.target.value })}
                    aria-label={t("compose.env.valueOfAria", { key: r.key })}
                    className={cn(inputClass, "h-7 min-w-0 flex-1 rounded-none font-mono")}
                  />
                )}
                {secret && (
                  <button
                    type="button"
                    onClick={() =>
                      setRevealed((prev) => {
                        const next = new Set(prev);
                        if (next.has(r.uid)) next.delete(r.uid);
                        else next.add(r.uid);
                        return next;
                      })
                    }
                    title={revealed.has(r.uid) ? t("compose.env.hideValue") : t("compose.env.showValue")}
                    aria-label={revealed.has(r.uid) ? t("compose.env.hideValue") : t("compose.env.showValue")}
                    className="rounded-none p-1 text-zinc-500 hover:text-zinc-200"
                  >
                    {revealed.has(r.uid) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setRows((prev) => prev.filter((x) => x.uid !== r.uid))}
                  title={t("compose.env.removeVar", { key: r.key })}
                  aria-label={t("compose.env.removeVar", { key: r.key })}
                  className="rounded-none p-1 text-zinc-500 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          <div className="p-2">
            <Button
              className="rounded-none"
              size="sm"
              variant="outline"
              onClick={() => setRows((prev) => [...prev, { kind: "var", key: "", value: "", exported: false, uid: nextUid++ }])}
            >
              <Plus className="h-3.5 w-3.5" /> {t("compose.env.addVar")}
            </Button>
          </div>
        </div>
      )}
      <p className="flex flex-wrap items-center gap-x-1 text-[10px] text-zinc-600">
        <span>
          {t("compose.env.footerBefore", { path: path || envName })}
          <code>${"{VAR}"}</code>
          {t("compose.env.footerAfter")}
        </span>
        {reloadedNote && <span className="text-emerald-400">{t("compose.env.reloadedDisk")}</span>}
      </p>
    </div>
  );
};
