import React, { useState } from "react";
import { ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import { Button } from "../ui/Button";
import { inputClass } from "../compose/composeUi";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import { sectionLabel } from "./builderUi";

export const errorText = "mt-1 text-[11px] text-rose-300";

/**
 * Collapsible block of the project form. Children mount only while open, so
 * pickers that call the backend load when the section is opened, not earlier.
 */
export const FormSection: React.FC<{
  title: string;
  summary?: string;
  error?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}> = ({ title, summary, error, defaultOpen = false, children }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={cn("border", error ? "border-rose-500/40" : "border-zinc-800")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800/40"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5 text-zinc-500" /> : <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />}
        <span className="text-xs font-medium text-zinc-200">{title}</span>
        {error && <span className="text-[11px] text-rose-300">{t("builder.form.section.needsAttention")}</span>}
        {summary && <span className="ml-auto truncate pl-2 font-mono text-[11px] text-zinc-500">{summary}</span>}
      </button>
      {open && <div className="space-y-3 border-t border-zinc-800 px-3 py-3">{children}</div>}
    </section>
  );
};

/** Square toggle chip. `aria-pressed` carries the state; `title` the hint. */
export const ChipToggle: React.FC<{
  label: string;
  on: boolean;
  onToggle: () => void;
  title?: string;
  tone?: string;
}> = ({ label, on, onToggle, title, tone }) => (
  <button
    type="button"
    aria-pressed={on}
    title={title}
    onClick={onToggle}
    className={cn(
      "border px-2 py-1 font-mono text-[11px] transition-colors",
      on ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-200" : "border-zinc-700 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200",
      tone
    )}
  >
    {label}
  </button>
);

/** Ordered list of free-text entries with add and remove. */
export const StringList: React.FC<{
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  addLabel?: string;
  hint?: string;
  error?: string;
}> = ({ label, values, onChange, placeholder, addLabel, hint, error }) => {
  const { t } = useTranslation();
  return (
    <div>
      <span className={sectionLabel}>{label}</span>
      <div className="space-y-1.5">
        {values.map((v, i) => (
          <div key={i} className="flex gap-2">
            <input
              aria-label={`${label} ${i + 1}`}
              className={cn(inputClass, "font-mono")}
              value={v}
              placeholder={placeholder}
              onChange={(e) => onChange(values.map((x, j) => (j === i ? e.target.value : x)))}
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 rounded-none"
              title={t("builder.form.section.removeEntry", { label: label.toLowerCase() })}
              onClick={() => onChange(values.filter((_, j) => j !== i))}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>
      <Button size="sm" variant="outline" className="mt-1.5 rounded-none" onClick={() => onChange([...values, ""])}>
        <Plus className="h-3.5 w-3.5" /> {addLabel ?? t("common.app.add")}
      </Button>
      {hint && <p className="mt-1 text-[11px] text-zinc-500">{hint}</p>}
      {error && <p className={errorText}>{error}</p>}
    </div>
  );
};

/** Ordered key/value entries (labels). */
export const KeyValueList: React.FC<{
  label: string;
  values: { key: string; value: string }[];
  onChange: (next: { key: string; value: string }[]) => void;
  error?: string;
}> = ({ label, values, onChange, error }) => {
  const { t } = useTranslation();
  return (
    <div>
      <span className={sectionLabel}>{label}</span>
      <div className="space-y-1.5">
        {values.map((kv, i) => (
          <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
            <input
              aria-label={t("builder.form.section.kvKeyAria", { label, index: i + 1 })}
              className={cn(inputClass, "font-mono")}
              value={kv.key}
              placeholder={t("builder.form.section.kvKeyPlaceholder")}
              onChange={(e) => onChange(values.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
            />
            <input
              aria-label={t("builder.form.section.kvValueAria", { label, index: i + 1 })}
              className={cn(inputClass, "font-mono")}
              value={kv.value}
              placeholder={t("builder.form.section.kvValuePlaceholder")}
              onChange={(e) => onChange(values.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-none"
              title={t("builder.form.section.removeEntry", { label: label.toLowerCase() })}
              onClick={() => onChange(values.filter((_, j) => j !== i))}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>
      <Button size="sm" variant="outline" className="mt-1.5 rounded-none" onClick={() => onChange([...values, { key: "", value: "" }])}>
        <Plus className="h-3.5 w-3.5" /> {t("common.app.add")}
      </Button>
      {error && <p className={errorText}>{error}</p>}
    </div>
  );
};
