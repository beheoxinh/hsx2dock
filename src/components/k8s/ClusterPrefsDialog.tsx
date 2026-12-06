import React, { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useTranslation } from "../../i18n";
import {
  CLUSTER_COLOR_PALETTE,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  normalizeColor,
  normalizeTags,
} from "../../lib/k8sClusterList";

/** Editable copy of one cluster's prefs while the dialog is open. */
export interface ClusterPrefsDraft {
  name: string;
  autoStart: boolean;
  nodeCpuM: number;
  nodeMemoryMb: number;
  /** `#rrggbb`, or "" for the default accent. */
  color: string;
  tags: string[];
}

interface ClusterPrefsDialogProps {
  draft: ClusterPrefsDraft;
  /** Every tag already used by any cluster, offered as suggestions. */
  knownTags: string[];
  saving: boolean;
  onChange: (next: ClusterPrefsDraft) => void;
  onSave: () => void;
  onClose: () => void;
}

/** Cluster settings: colour, tags, auto-start and per-node caps. */
export const ClusterPrefsDialog: React.FC<ClusterPrefsDialogProps> = ({
  draft,
  knownTags,
  saving,
  onChange,
  onSave,
  onClose,
}) => {
  const { t } = useTranslation();
  const [tagText, setTagText] = useState("");
  const [cpuDraft, setCpuDraft] = useState(() => String(draft.nodeCpuM / 1000));
  const [memDraft, setMemDraft] = useState(() => String(draft.nodeMemoryMb));
  useEffect(() => {
    setCpuDraft(String(draft.nodeCpuM / 1000));
    setMemDraft(String(draft.nodeMemoryMb));
    // Re-sync text drafts only when switching which cluster is being edited.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.name]);
  const tagsFull = draft.tags.length >= MAX_TAGS;
  const suggestions = knownTags.filter((t) => !draft.tags.includes(t));
  const color = normalizeColor(draft.color);

  const addTag = (raw: string) => {
    onChange({ ...draft, tags: normalizeTags([...draft.tags, raw]) });
    setTagText("");
  };

  const onTagInput = (value: string) => {
    if (!value.includes(",")) {
      setTagText(value);
      return;
    }
    // Pasted or typed "a,b": every comma-separated part before the last one
    // becomes a tag; the remainder stays in the input.
    const parts = value.split(",");
    const rest = parts.pop() ?? "";
    onChange({ ...draft, tags: normalizeTags([...draft.tags, ...parts]) });
    setTagText(rest);
  };

  const onTagKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      if (tagText.trim() && !tagsFull) addTag(tagText);
    } else if (e.key === "Backspace" && tagText === "" && draft.tags.length > 0) {
      onChange({ ...draft, tags: draft.tags.slice(0, -1) });
    }
  };

  return (
    <ModalShell
      open
      onClose={onClose}
      busy={saving}
      ariaLabel={t("kubernetes.prefs.title", { name: draft.name })}
      className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
    >
      <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800">
        <div>
          <span id="cluster-prefs-title" className="text-sm font-semibold text-white">
            {t("kubernetes.prefs.title", { name: draft.name })}
          </span>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            {t("kubernetes.prefs.subtitle")}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          aria-label={t("kubernetes.prefs.closeAria")}
          title={t("common.app.close")}
          className="text-zinc-400 hover:text-white outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-none disabled:opacity-50"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="px-5 py-4 space-y-5">
        <fieldset>
          <legend className="block text-xs font-medium text-zinc-400 mb-2">{t("kubernetes.prefs.colour")}</legend>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label={t("kubernetes.prefs.noColourAria")}
              aria-pressed={color === ""}
              title={t("kubernetes.prefs.defaultAccentTitle")}
              onClick={() => onChange({ ...draft, color: "" })}
              className={`w-6 h-6 rounded-none border bg-zinc-950 flex items-center justify-center text-zinc-500 outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                color === "" ? "border-white ring-2 ring-white/30" : "border-zinc-700"
              }`}
            >
              <span className="block w-3.5 h-px bg-zinc-500 rotate-45" aria-hidden="true" />
            </button>
            {CLUSTER_COLOR_PALETTE.map((hex) => (
              <button
                key={hex}
                type="button"
                aria-label={t("kubernetes.prefs.colourAria", { hex })}
                aria-pressed={color === hex}
                title={hex}
                onClick={() => onChange({ ...draft, color: hex })}
                style={{ backgroundColor: hex }}
                className={`w-6 h-6 rounded-none outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                  color === hex ? "ring-2 ring-white ring-offset-2 ring-offset-zinc-900" : ""
                }`}
              />
            ))}
          </div>
        </fieldset>

        <div>
          <label htmlFor="cluster-tag-input" className="block text-xs font-medium text-zinc-400 mb-2">
            {t("kubernetes.prefs.tags")}{" "}
            <span className="text-zinc-600 font-normal">
              {t("kubernetes.prefs.tagsKeyHint")}
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-1.5 min-h-9 px-2 py-1.5 rounded-none bg-zinc-950 border border-zinc-800 focus-within:border-blue-500">
            {draft.tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-none bg-zinc-800 border border-zinc-700/60 text-[11px] text-zinc-200"
              >
                {tag}
                <button
                  type="button"
                  aria-label={t("kubernetes.prefs.removeTagAria", { tag })}
                  title={t("kubernetes.prefs.removeTagTitle", { tag })}
                  disabled={saving}
                  onClick={() =>
                    onChange({ ...draft, tags: draft.tags.filter((x) => x !== tag) })
                  }
                  className="p-0.5 rounded-none text-zinc-500 hover:text-white outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
            <input
              id="cluster-tag-input"
              type="text"
              list="cluster-tag-suggestions"
              value={tagText}
              maxLength={MAX_TAG_LENGTH + 1}
              onChange={(e) => onTagInput(e.target.value)}
              onKeyDown={onTagKeyDown}
              onBlur={() => {
                if (tagText.trim() && !tagsFull) addTag(tagText);
              }}
              disabled={saving || tagsFull}
              placeholder={tagsFull ? t("kubernetes.prefs.tagsFullPlaceholder", { max: MAX_TAGS }) : t("kubernetes.prefs.addTagPlaceholder")}
              className="flex-1 min-w-[6rem] h-7 bg-transparent text-sm text-white placeholder-zinc-600 focus:outline-none disabled:opacity-60"
            />
            <datalist id="cluster-tag-suggestions">
              {suggestions.map((tag) => (
                <option key={tag} value={tag} />
              ))}
            </datalist>
          </div>
          <p className="text-[11px] text-zinc-600 mt-1">
            {t("kubernetes.prefs.tagsLimitHint", { max: MAX_TAGS, len: MAX_TAG_LENGTH })}
          </p>
        </div>

        <label className="flex items-center justify-between gap-3 text-sm text-zinc-200">
          <span>
            {t("kubernetes.prefs.autoStart")}
            <span className="block text-[11px] text-zinc-500">
              {t("kubernetes.prefs.autoStartHint")}
            </span>
          </span>
          <input
            type="checkbox"
            checked={draft.autoStart}
            disabled={saving}
            onChange={(e) => onChange({ ...draft, autoStart: e.target.checked })}
            className="rounded-none border-zinc-700 w-4 h-4"
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="cluster-cpu-cap" className="block text-xs text-zinc-400 mb-1">
              {t("kubernetes.prefs.cpuCap")}
            </label>
            <input
              id="cluster-cpu-cap"
              type="text"
              inputMode="decimal"
              disabled={saving}
              value={cpuDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setCpuDraft(raw);
                if (raw.trim() === "") {
                  onChange({ ...draft, nodeCpuM: 0 });
                  return;
                }
                const parsed = Number(raw);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  onChange({ ...draft, nodeCpuM: Math.round(parsed * 1000) });
                }
              }}
              onBlur={() => {
                const parsed = Number(cpuDraft);
                const safe = cpuDraft.trim() === "" || !Number.isFinite(parsed) || parsed < 0 ? 0 : parsed;
                const m = Math.round(safe * 1000);
                setCpuDraft(String(m / 1000));
                onChange({ ...draft, nodeCpuM: m });
              }}
              className="h-9 w-full px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            />
          </div>
          <div>
            <label htmlFor="cluster-mem-cap" className="block text-xs text-zinc-400 mb-1">
              {t("kubernetes.prefs.memCap")}
            </label>
            <input
              id="cluster-mem-cap"
              type="text"
              inputMode="numeric"
              disabled={saving}
              value={memDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setMemDraft(raw);
                if (raw.trim() === "") {
                  onChange({ ...draft, nodeMemoryMb: 0 });
                  return;
                }
                const parsed = Number(raw);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  onChange({ ...draft, nodeMemoryMb: Math.round(parsed) });
                }
              }}
              onBlur={() => {
                const parsed = Number(memDraft);
                const safe = memDraft.trim() === "" || !Number.isFinite(parsed) || parsed < 0 ? 0 : Math.round(parsed);
                setMemDraft(String(safe));
                onChange({ ...draft, nodeMemoryMb: safe });
              }}
              className="h-9 w-full px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            />
          </div>
        </div>
        <p className="text-[11px] text-zinc-600">
          {t("kubernetes.prefs.capsFootHint")}
        </p>
      </div>

      <div className="flex justify-end gap-2 px-5 py-4 border-t border-zinc-800">
        <Button variant="ghost" size="sm" className="rounded-none" onClick={onClose} disabled={saving}>
          {t("common.app.cancel")}
        </Button>
        <Button variant="primary" size="sm" onClick={onSave} disabled={saving} className="gap-2 rounded-none">
          {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {t("common.app.save")}
        </Button>
      </div>
    </ModalShell>
  );
};
