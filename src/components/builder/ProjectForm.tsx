import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Eye, EyeOff, Globe, Plus, X } from "lucide-react";
import { Button } from "../ui/Button";
import { inputClass } from "../compose/composeUi";
import { api } from "../../lib/api";
import {
  TAG_TOKENS,
  isRemoteContext,
  normalizeProject,
  validateProject,
  withProjectDefaults,
  type ProjectErrorKey,
  type ProjectErrors,
} from "../../lib/builderProject";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { BuildContextInfo, BuildProject, BuildProjectKind, DockerfileStage } from "../../types";
import { BakeSection } from "./ProjectFormBake";
import { AdvancedSection, SecretsSection } from "./ProjectFormAdvanced";
import { BuilderSection, PlatformSection } from "./ProjectFormPlatform";
import { OutputSection, WatchSection } from "./ProjectFormOutput";
import { FormSection, errorText } from "./ProjectFormSections";
import { sectionLabel } from "./builderUi";

/** Quiet time after the last keystroke before a backend check runs. */
const DEBOUNCE_MS = 400;

const basename = (dir: string): string => dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";

const KIND_LABEL_KEY: Record<BuildProjectKind, "builder.form.kind.dockerfile" | "builder.form.kind.bake"> = {
  dockerfile: "builder.form.kind.dockerfile",
  bake: "builder.form.kind.bake",
};

/** Keys of each section, so a section can show that it holds an error. */
const SECTION_KEYS: Record<string, ProjectErrorKey[]> = {
  args: ["build_args"],
  platforms: ["platforms"],
  secrets: ["secrets"],
  advanced: ["network", "add_hosts", "labels", "shm_size", "ulimits", "cache"],
  output: ["output", "output_dest", "push_after", "kind_cluster", "compose"],
  watch: ["watch", "watch_debounce_ms"],
};

const hasAny = (errors: ProjectErrors, keys: ProjectErrorKey[]) => keys.some((k) => errors[k]);

interface ProjectFormProps {
  initial: BuildProject;
  saving?: boolean;
  submitLabel: string;
  onSubmit: (project: BuildProject) => void | Promise<void>;
  onCancel?: () => void;
}

/**
 * Create or edit a build project. Basics stay open; the rest sits in
 * collapsible sections. Local contexts are checked on disk (debounced), Git or
 * URL contexts are only validated for form rules. Pickers load on section open.
 */
export const ProjectForm: React.FC<ProjectFormProps> = ({ initial, saving = false, submitLabel, onSubmit, onCancel }) => {
  const { t } = useTranslation();
  const [p, setP] = useState<BuildProject>(() => withProjectDefaults(initial));
  const [submitted, setSubmitted] = useState(false);
  const [showArgs, setShowArgs] = useState(false);
  const [lastTag, setLastTag] = useState(0);
  const [ctx, setCtx] = useState<{ info: BuildContextInfo | null; error: string | null }>({ info: null, error: null });
  const [stages, setStages] = useState<{ list: DockerfileStage[]; error: string | null }>({ list: [], error: null });
  const [preview, setPreview] = useState<{ tags: string[]; error: string | null }>({ tags: [], error: null });

  const remote = isRemoteContext(p.context_dir);
  const isBake = p.kind === "bake";
  const errors: ProjectErrors = useMemo(() => validateProject(p), [p]);
  const hasErrors = Object.keys(errors).length > 0;

  // Context folder: does it exist, which Dockerfiles it holds. Local only.
  useEffect(() => {
    const dir = p.context_dir.trim();
    if (!dir || remote) {
      setCtx({ info: null, error: null });
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .validateBuildContext(dir)
        .then((info) => {
          if (cancelled) return;
          setCtx({ info, error: null });
          // A fresh folder names the project after itself, unless the user already did.
          if (info.exists && info.is_dir) {
            setP((prev) => (prev.name.trim() ? prev : { ...prev, name: basename(dir) }));
          }
        })
        .catch((e) => {
          if (!cancelled) setCtx({ info: null, error: String(e) });
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [p.context_dir, remote]);

  // Stages of the Dockerfile, for the target list. Local Dockerfile projects only.
  useEffect(() => {
    const dir = p.context_dir.trim();
    const file = p.dockerfile.trim();
    if (!dir || !file || remote || isBake) {
      setStages({ list: [], error: null });
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .builderDockerfileStages(dir, file)
        .then((list) => !cancelled && setStages({ list, error: null }))
        .catch((e) => !cancelled && setStages({ list: [], error: String(e) }));
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [p.context_dir, p.dockerfile, remote, isBake]);

  // Expanded tags, as the build will name the image. Local only.
  const tagsKey = p.tags.map((tag) => tag.trim()).filter(Boolean).join("\n");
  useEffect(() => {
    const dir = p.context_dir.trim();
    const tags = tagsKey ? tagsKey.split("\n") : [];
    if (!dir || remote || tags.length === 0) {
      setPreview({ tags: [], error: null });
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .builderExpandTags(dir, p.name.trim(), tags)
        .then((list) => !cancelled && setPreview({ tags: list, error: null }))
        .catch((e) => !cancelled && setPreview({ tags: [], error: String(e) }));
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [p.context_dir, tagsKey, p.name, remote]);

  const dockerfiles = ctx.info?.dockerfiles ?? [];
  const suggested = ctx.info?.suggested_tag ?? "";

  const applyPatch = (prev: BuildProject, next: Partial<BuildProject>): BuildProject => {
    const merged = { ...prev, ...next };
    if (merged.output !== "load") {
      merged.push_after = false;
      merged.kind_cluster = "";
    }
    if (merged.output !== "oci" && merged.output !== "tar") {
      merged.output_dest = "";
    }
    if (isRemoteContext(merged.context_dir)) {
      merged.watch = false;
      if (merged.kind === "bake") merged.kind = "dockerfile";
    }
    if (merged.kind === "bake" && (merged.output === "oci" || merged.output === "tar")) {
      merged.output = "load";
      merged.output_dest = "";
    }
    if (merged.tags.every((t) => !t.trim())) {
      merged.push_after = false;
      merged.kind_cluster = "";
    }
    return merged;
  };

  const patch = (next: Partial<BuildProject>) => setP((prev) => applyPatch(prev, next));

  const setTag = (i: number, value: string) =>
    setP((prev) => applyPatch(prev, { tags: prev.tags.map((t, j) => (j === i ? value : t)) }));

  const addTag = (value = "") =>
    setP((prev) => {
      if (value && prev.tags.map((t) => t.trim()).includes(value)) return prev;
      return applyPatch(prev, { tags: [...prev.tags, value] });
    });

  const removeTag = (i: number) =>
    setP((prev) => applyPatch(prev, { tags: prev.tags.length > 1 ? prev.tags.filter((_, j) => j !== i) : [""] }));

  /** Appends a template token to the tag field last focused (or the first one). */
  const insertToken = (token: string) => {
    setP((prev) => {
      const i = Math.min(lastTag, prev.tags.length - 1);
      return applyPatch(prev, { tags: prev.tags.map((t, j) => (j === i ? `${t}{${token}}` : t)) });
    });
  };

  const setArg = (i: number, next: Partial<{ key: string; value: string }>) =>
    setP((prev) => ({ ...prev, build_args: prev.build_args.map((a, j) => (j === i ? { ...a, ...next } : a)) }));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (hasErrors || saving) return;
    void onSubmit(normalizeProject(p));
  };

  const shownErr = (key: ProjectErrorKey) => (submitted ? errors[key] : undefined);
  const sectionErr = (name: string) => (submitted && hasAny(errors, SECTION_KEYS[name]) ? "error" : undefined);
  const targetOptions = stages.list.filter((s) => s.name);
  const targetInList = p.target === "" || targetOptions.some((s) => s.name === p.target);
  const advancedCount = [
    p.network,
    p.add_hosts.length,
    p.labels.length,
    p.shm_size,
    p.ulimits.length,
    p.cache_from.length + p.cache_to.length,
  ].filter((v) => (typeof v === "number" ? v > 0 : Boolean(v))).length;

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {/* Basics */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={sectionLabel} htmlFor="bp-name">{t("builder.form.name")}</label>
          <input
            id="bp-name"
            className={inputClass}
            value={p.name}
            placeholder={t("builder.form.namePlaceholder")}
            onChange={(e) => patch({ name: e.target.value })}
          />
          {shownErr("name") && <p className={errorText}>{shownErr("name")}</p>}
        </div>
        <div>
          <span className={sectionLabel}>{t("builder.form.buildKind")}</span>
          <div className="flex gap-1.5" role="group" aria-label={t("builder.form.buildKind")}>
            {(Object.keys(KIND_LABEL_KEY) as BuildProjectKind[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={p.kind === k}
                disabled={k === "bake" && remote}
                title={k === "bake" ? t("builder.form.kind.bakeHint") : t("builder.form.kind.dockerfileHint")}
                onClick={() => patch({ kind: k })}
                className={cn(
                  "h-8 rounded-none border px-3 text-xs disabled:opacity-40",
                  p.kind === k ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                )}
              >
                {t(KIND_LABEL_KEY[k])}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <label className={sectionLabel} htmlFor="bp-context">{t("builder.form.buildContext")}</label>
          {remote && (
            <span className="mb-1.5 inline-flex items-center gap-1 border border-sky-500/40 bg-sky-500/10 px-1.5 text-[10px] text-sky-300" title={t("builder.form.remoteHint")}>
              <Globe className="h-3 w-3" /> {t("builder.form.remoteBadge")}
            </span>
          )}
        </div>
        <input
          id="bp-context"
          className={cn(inputClass, "font-mono")}
          value={p.context_dir}
          placeholder={t("builder.form.contextPlaceholder")}
          onChange={(e) => patch({ context_dir: e.target.value })}
        />
        {shownErr("context_dir") && <p className={errorText}>{shownErr("context_dir")}</p>}
        {remote && (
          <p className="mt-1 text-[11px] text-zinc-500">
            {t("builder.form.remoteNote")}
          </p>
        )}
        {!remote && p.context_dir.trim() && ctx.error && <p className={errorText}>{ctx.error}</p>}
        {!remote && ctx.info && !ctx.info.exists && <p className={errorText}>{t("builder.form.folderMissing")}</p>}
        {!remote && ctx.info && ctx.info.exists && !ctx.info.is_dir && <p className={errorText}>{t("builder.form.notAFolder")}</p>}
        {!remote && ctx.info && ctx.info.exists && ctx.info.is_dir && dockerfiles.length === 0 && !isBake && (
          <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-300">
            <AlertTriangle className="h-3 w-3" /> {t("builder.form.noDockerfileFound")}
          </p>
        )}
      </div>

      {isBake ? (
        <BakeSection project={p} error={shownErr("bake")} onChange={patch} />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={sectionLabel} htmlFor="bp-dockerfile">{t("builder.form.dockerfile")}</label>
            <div className="flex gap-2">
              <input
                id="bp-dockerfile"
                className={cn(inputClass, "font-mono")}
                value={p.dockerfile}
                placeholder="Dockerfile"
                onChange={(e) => patch({ dockerfile: e.target.value })}
              />
              {!remote && dockerfiles.length > 0 && (
                <select
                  aria-label={t("builder.form.dockerfilesFoundAria")}
                  className={cn(inputClass, "w-auto shrink-0 rounded-none")}
                  value={dockerfiles.includes(p.dockerfile) ? p.dockerfile : ""}
                  onChange={(e) => e.target.value && patch({ dockerfile: e.target.value })}
                >
                  <option value="">{t("builder.form.foundSelect")}</option>
                  {dockerfiles.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {shownErr("dockerfile") && <p className={errorText}>{shownErr("dockerfile")}</p>}
            {stages.error && <p className="mt-1 text-[11px] text-zinc-500">{stages.error}</p>}
          </div>
          <div>
            <label className={sectionLabel} htmlFor="bp-target">{t("builder.form.targetStage")}</label>
            {remote ? (
              <>
                <input
                  id="bp-target"
                  className={cn(inputClass, "rounded-none font-mono")}
                  value={p.target}
                  placeholder={t("builder.form.targetPlaceholder")}
                  onChange={(e) => patch({ target: e.target.value })}
                />
                <p className="mt-1 text-[11px] text-zinc-500">
                  {t("builder.form.targetRemoteHint")}
                </p>
              </>
            ) : (
              <>
                <select id="bp-target" className={cn(inputClass, "rounded-none")} value={p.target} onChange={(e) => patch({ target: e.target.value })}>
                  <option value="">{t("builder.form.lastStage")}</option>
                  {!targetInList && <option value={p.target}>{t("builder.form.targetNotFound", { target: p.target })}</option>}
                  {targetOptions.map((s) => (
                    <option key={`${s.index}-${s.name}`} value={s.name ?? ""}>
                      {t("builder.form.targetOption", { name: s.name ?? "", base: s.base })}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-zinc-500">
                  {stages.list.length > 0
                    ? stages.list.length === 1
                      ? t("builder.form.stagesFoundOne")
                      : t("builder.form.stagesFoundMany", { count: stages.list.length })
                    : t("builder.form.stagesHint")}
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {/* Tags */}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className={sectionLabel}>
            {t("builder.form.imageTags")}
            {isBake ? t("builder.form.imageTagsBakeNote") : ""}
          </span>
          <span className="text-[10px] text-zinc-500">
            {t("builder.form.tokensLabel")}{" "}
            {TAG_TOKENS.map((tok) => (
              <button
                key={tok}
                type="button"
                title={t("builder.form.insertTokenTitle", { token: tok })}
                onClick={() => insertToken(tok)}
                className="mx-0.5 border border-zinc-700 px-1 font-mono text-zinc-300 hover:border-zinc-500 hover:text-white"
              >
                {`{${tok}}`}
              </button>
            ))}
          </span>
        </div>
        <div className="space-y-1.5">
          {p.tags.map((tag, i) => (
            <div key={i} className="flex gap-2">
              <input
                aria-label={t("builder.form.tagAria", { index: i + 1 })}
                className={cn(inputClass, "font-mono")}
                value={tag}
                placeholder="myapp:{git-sha}"
                onFocus={() => setLastTag(i)}
                onChange={(e) => setTag(i, e.target.value)}
              />
              <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 rounded-none" title={t("builder.form.removeTagTitle")} onClick={() => removeTag(i)}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" className="rounded-none" onClick={() => addTag("")}>
            <Plus className="h-3.5 w-3.5" /> {t("builder.form.addTag")}
          </Button>
          {!remote && suggested && !p.tags.map((tag) => tag.trim()).includes(suggested) && (
            <Button size="sm" variant="ghost" className="rounded-none font-mono text-[11px]" onClick={() => addTag(suggested)}>
              {t("builder.form.useSuggested", { tag: suggested })}
            </Button>
          )}
        </div>
        {shownErr("tags") && <p className={errorText}>{shownErr("tags")}</p>}
        {!remote && (
          <div className="mt-2 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[11px]">
            <span className="text-zinc-500">{t("builder.form.preview")}</span>
            {!p.context_dir.trim() ? (
              <span className="text-zinc-500">{t("builder.form.previewNoContext")}</span>
            ) : preview.error ? (
              <span className="text-rose-300">{preview.error}</span>
            ) : preview.tags.length === 0 ? (
              <span className="text-zinc-500">—</span>
            ) : (
              <span className="font-mono text-zinc-200">{preview.tags.join(", ")}</span>
            )}
          </div>
        )}
      </div>

      {/* Build options */}
      <div className="flex flex-wrap gap-5 text-xs text-zinc-300">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="h-3.5 w-3.5 accent-blue-500" checked={p.no_cache} onChange={(e) => patch({ no_cache: e.target.checked })} />
          {t("builder.form.noCache")}
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="h-3.5 w-3.5 accent-blue-500" checked={p.pull} onChange={(e) => patch({ pull: e.target.checked })} />
          {t("builder.form.pull")}
        </label>
      </div>

      {/* Collapsible sections */}
      <div className="space-y-2">
        {!isBake && (
          <FormSection
            title={t("builder.form.section.args")}
            summary={p.build_args.length ? t("builder.form.section.setCount", { count: p.build_args.length }) : undefined}
            error={sectionErr("args")}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-zinc-500">{t("builder.form.args.maskedNote")}</span>
              <button
                type="button"
                onClick={() => setShowArgs((v) => !v)}
                className="flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
              >
                {showArgs ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {showArgs ? t("builder.form.args.hideValues") : t("builder.form.args.showValues")}
              </button>
            </div>
            <div className="space-y-1.5">
              {p.build_args.map((a, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <input
                    aria-label={t("builder.form.args.nameAria", { index: i + 1 })}
                    className={cn(inputClass, "rounded-none font-mono")}
                    value={a.key}
                    placeholder={t("builder.form.args.namePlaceholder")}
                    onChange={(e) => setArg(i, { key: e.target.value })}
                  />
                  <input
                    aria-label={t("builder.form.args.valueAria", { index: i + 1 })}
                    className={cn(inputClass, "rounded-none font-mono")}
                    type={showArgs ? "text" : "password"}
                    autoComplete="off"
                    value={a.value}
                    placeholder={t("builder.form.args.valuePlaceholder")}
                    onChange={(e) => setArg(i, { value: e.target.value })}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 rounded-none"
                    title={t("builder.form.args.removeTitle")}
                    onClick={() => setP((prev) => ({ ...prev, build_args: prev.build_args.filter((_, j) => j !== i) }))}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
            <Button
              size="sm"
              variant="outline"
              className="rounded-none"
              onClick={() => setP((prev) => ({ ...prev, build_args: [...prev.build_args, { key: "", value: "" }] }))}
            >
              <Plus className="h-3.5 w-3.5" /> {t("builder.form.args.add")}
            </Button>
            {shownErr("build_args") && <p className={errorText}>{shownErr("build_args")}</p>}
          </FormSection>
        )}

        <FormSection
          title={t("builder.form.section.platforms")}
          summary={p.platforms.length ? p.platforms.join(", ") : t("builder.form.section.engineDefault")}
          error={sectionErr("platforms")}
        >
          <PlatformSection platforms={p.platforms} output={p.output} error={shownErr("platforms")} onChange={(platforms) => patch({ platforms })} />
        </FormSection>

        <FormSection title={t("builder.form.section.builder")} summary={p.builder || t("builder.form.section.currentBuilder")}>
          <BuilderSection builder={p.builder} output={p.output} onChange={(builder) => patch({ builder })} />
        </FormSection>

        {!isBake && (
          <FormSection
            title={t("builder.form.section.secrets")}
            summary={
              p.secrets.length || p.ssh
                ? `${p.secrets.length === 1 ? t("builder.form.section.secretOne") : t("builder.form.section.secretMany", { count: p.secrets.length })}${p.ssh ? " · ssh" : ""}`
                : undefined
            }
            error={sectionErr("secrets")}
          >
            <SecretsSection secrets={p.secrets} ssh={p.ssh} error={shownErr("secrets")} onChange={patch} />
          </FormSection>
        )}

        {!isBake && (
          <FormSection title={t("builder.form.section.advanced")} summary={advancedCount ? t("builder.form.section.setCount", { count: advancedCount }) : undefined} error={sectionErr("advanced")}>
            <AdvancedSection project={p} errors={submitted ? errors : {}} onChange={patch} />
          </FormSection>
        )}

        <FormSection
          title={t("builder.form.section.output")}
          summary={`${p.output}${p.push_after ? " + push" : ""}${p.kind_cluster ? ` · kind ${p.kind_cluster}` : ""}${p.compose_service ? ` · ${p.compose_service}` : ""}`}
          error={sectionErr("output")}
        >
          <OutputSection project={p} errors={submitted ? errors : {}} onChange={patch} />
        </FormSection>

        {!remote && (
          <FormSection
            title={t("builder.form.section.watch")}
            summary={p.watch ? t("builder.form.section.watchOn", { ms: p.watch_debounce_ms }) : t("builder.form.section.watchOff")}
            error={sectionErr("watch")}
          >
            <WatchSection project={p} error={shownErr("watch_debounce_ms")} onChange={patch} />
          </FormSection>
        )}
      </div>

      {submitted && hasErrors && <p className={errorText}>{t("builder.form.fixBeforeSaving")}</p>}

      <div className="flex items-center justify-end gap-2 border-t border-zinc-800 pt-3">
        {onCancel && (
          <Button variant="ghost" size="sm" className="rounded-none" onClick={onCancel}>
            {t("common.app.cancel")}
          </Button>
        )}
        <Button type="submit" variant="primary" size="sm" className="rounded-none" disabled={saving} isLoading={saving}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
};
