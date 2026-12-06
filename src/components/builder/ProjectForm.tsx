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

const KIND_LABEL: Record<BuildProjectKind, string> = { dockerfile: "Dockerfile", bake: "Bake" };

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
    const t = window.setTimeout(() => {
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
      window.clearTimeout(t);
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
    const t = window.setTimeout(() => {
      api
        .builderDockerfileStages(dir, file)
        .then((list) => !cancelled && setStages({ list, error: null }))
        .catch((e) => !cancelled && setStages({ list: [], error: String(e) }));
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [p.context_dir, p.dockerfile, remote, isBake]);

  // Expanded tags, as the build will name the image. Local only.
  const tagsKey = p.tags.map((t) => t.trim()).filter(Boolean).join("\n");
  useEffect(() => {
    const dir = p.context_dir.trim();
    const tags = tagsKey ? tagsKey.split("\n") : [];
    if (!dir || remote || tags.length === 0) {
      setPreview({ tags: [], error: null });
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      api
        .builderExpandTags(dir, p.name.trim(), tags)
        .then((list) => !cancelled && setPreview({ tags: list, error: null }))
        .catch((e) => !cancelled && setPreview({ tags: [], error: String(e) }));
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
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
          <label className={sectionLabel} htmlFor="bp-name">Name</label>
          <input
            id="bp-name"
            className={inputClass}
            value={p.name}
            placeholder="web-api"
            onChange={(e) => patch({ name: e.target.value })}
          />
          {shownErr("name") && <p className={errorText}>{shownErr("name")}</p>}
        </div>
        <div>
          <span className={sectionLabel}>Build kind</span>
          <div className="flex gap-1.5" role="group" aria-label="Build kind">
            {(Object.keys(KIND_LABEL) as BuildProjectKind[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={p.kind === k}
                disabled={k === "bake" && remote}
                title={k === "bake" ? "Build from a docker-bake file (local context only)" : "Build from one Dockerfile"}
                onClick={() => patch({ kind: k })}
                className={cn(
                  "h-8 rounded-none border px-3 text-xs disabled:opacity-40",
                  p.kind === k ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                )}
              >
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <label className={sectionLabel} htmlFor="bp-context">Build context</label>
          {remote && (
            <span className="mb-1.5 inline-flex items-center gap-1 border border-sky-500/40 bg-sky-500/10 px-1.5 text-[10px] text-sky-300" title="Git or URL context: fetched by the build, not read from this disk">
              <Globe className="h-3 w-3" /> Remote
            </span>
          )}
        </div>
        <input
          id="bp-context"
          className={cn(inputClass, "font-mono")}
          value={p.context_dir}
          placeholder="/home/me/projects/web-api or https://github.com/acme/app.git"
          onChange={(e) => patch({ context_dir: e.target.value })}
        />
        {shownErr("context_dir") && <p className={errorText}>{shownErr("context_dir")}</p>}
        {remote && (
          <p className="mt-1 text-[11px] text-zinc-500">
            Remote context: the Dockerfile path is relative to the repository. Watch, local files and the context size are not available.
          </p>
        )}
        {!remote && p.context_dir.trim() && ctx.error && <p className={errorText}>{ctx.error}</p>}
        {!remote && ctx.info && !ctx.info.exists && <p className={errorText}>This folder does not exist.</p>}
        {!remote && ctx.info && ctx.info.exists && !ctx.info.is_dir && <p className={errorText}>This path is not a folder.</p>}
        {!remote && ctx.info && ctx.info.exists && ctx.info.is_dir && dockerfiles.length === 0 && !isBake && (
          <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-300">
            <AlertTriangle className="h-3 w-3" /> No Dockerfile found in this folder.
          </p>
        )}
      </div>

      {isBake ? (
        <BakeSection project={p} error={shownErr("bake")} onChange={patch} />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={sectionLabel} htmlFor="bp-dockerfile">Dockerfile</label>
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
                  aria-label="Dockerfiles found in the context"
                  className={cn(inputClass, "w-auto shrink-0 rounded-none")}
                  value={dockerfiles.includes(p.dockerfile) ? p.dockerfile : ""}
                  onChange={(e) => e.target.value && patch({ dockerfile: e.target.value })}
                >
                  <option value="">Found…</option>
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
            <label className={sectionLabel} htmlFor="bp-target">Target stage</label>
            {remote ? (
              <>
                <input
                  id="bp-target"
                  className={cn(inputClass, "rounded-none font-mono")}
                  value={p.target}
                  placeholder="builder (optional)"
                  onChange={(e) => patch({ target: e.target.value })}
                />
                <p className="mt-1 text-[11px] text-zinc-500">
                  Optional stage name from the remote Dockerfile (FROM … AS name).
                </p>
              </>
            ) : (
              <>
                <select id="bp-target" className={cn(inputClass, "rounded-none")} value={p.target} onChange={(e) => patch({ target: e.target.value })}>
                  <option value="">(last stage)</option>
                  {!targetInList && <option value={p.target}>{p.target} (not found in Dockerfile)</option>}
                  {targetOptions.map((s) => (
                    <option key={`${s.index}-${s.name}`} value={s.name ?? ""}>
                      {s.name} · from {s.base}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-zinc-500">
                  {stages.list.length > 0
                    ? `${stages.list.length} stage${stages.list.length === 1 ? "" : "s"} found`
                    : "Stages appear once the Dockerfile is found."}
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
            Image tags{isBake ? " (optional: bake sets them)" : ""}
          </span>
          <span className="text-[10px] text-zinc-500">
            Tokens:{" "}
            {TAG_TOKENS.map((t) => (
              <button
                key={t}
                type="button"
                title={`Insert {${t}} into the focused tag`}
                onClick={() => insertToken(t)}
                className="mx-0.5 border border-zinc-700 px-1 font-mono text-zinc-300 hover:border-zinc-500 hover:text-white"
              >
                {`{${t}}`}
              </button>
            ))}
          </span>
        </div>
        <div className="space-y-1.5">
          {p.tags.map((tag, i) => (
            <div key={i} className="flex gap-2">
              <input
                aria-label={`Tag ${i + 1}`}
                className={cn(inputClass, "font-mono")}
                value={tag}
                placeholder="myapp:{git-sha}"
                onFocus={() => setLastTag(i)}
                onChange={(e) => setTag(i, e.target.value)}
              />
              <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 rounded-none" title="Remove tag" onClick={() => removeTag(i)}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" className="rounded-none" onClick={() => addTag("")}>
            <Plus className="h-3.5 w-3.5" /> Add tag
          </Button>
          {!remote && suggested && !p.tags.map((t) => t.trim()).includes(suggested) && (
            <Button size="sm" variant="ghost" className="rounded-none font-mono text-[11px]" onClick={() => addTag(suggested)}>
              Use suggested {suggested}
            </Button>
          )}
        </div>
        {shownErr("tags") && <p className={errorText}>{shownErr("tags")}</p>}
        {!remote && (
          <div className="mt-2 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[11px]">
            <span className="text-zinc-500">Preview: </span>
            {!p.context_dir.trim() ? (
              <span className="text-zinc-500">set a context folder to expand the tags</span>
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
          Build without cache
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="h-3.5 w-3.5 accent-blue-500" checked={p.pull} onChange={(e) => patch({ pull: e.target.checked })} />
          Always pull base images
        </label>
      </div>

      {/* Collapsible sections */}
      <div className="space-y-2">
        {!isBake && (
          <FormSection
            title="Build arguments"
            summary={p.build_args.length ? `${p.build_args.length} set` : undefined}
            error={sectionErr("args")}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-zinc-500">Values are stored in the project and shown masked.</span>
              <button
                type="button"
                onClick={() => setShowArgs((v) => !v)}
                className="flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
              >
                {showArgs ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {showArgs ? "Hide values" : "Show values"}
              </button>
            </div>
            <div className="space-y-1.5">
              {p.build_args.map((a, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <input
                    aria-label={`Build argument ${i + 1} name`}
                    className={cn(inputClass, "rounded-none font-mono")}
                    value={a.key}
                    placeholder="NAME"
                    onChange={(e) => setArg(i, { key: e.target.value })}
                  />
                  <input
                    aria-label={`Build argument ${i + 1} value`}
                    className={cn(inputClass, "rounded-none font-mono")}
                    type={showArgs ? "text" : "password"}
                    autoComplete="off"
                    value={a.value}
                    placeholder="value"
                    onChange={(e) => setArg(i, { value: e.target.value })}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 rounded-none"
                    title="Remove build argument"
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
              <Plus className="h-3.5 w-3.5" /> Add argument
            </Button>
            {shownErr("build_args") && <p className={errorText}>{shownErr("build_args")}</p>}
          </FormSection>
        )}

        <FormSection
          title="Platforms"
          summary={p.platforms.length ? p.platforms.join(", ") : "engine default"}
          error={sectionErr("platforms")}
        >
          <PlatformSection platforms={p.platforms} output={p.output} error={shownErr("platforms")} onChange={(platforms) => patch({ platforms })} />
        </FormSection>

        <FormSection title="Builder" summary={p.builder || "current builder"}>
          <BuilderSection builder={p.builder} output={p.output} onChange={(builder) => patch({ builder })} />
        </FormSection>

        {!isBake && (
          <FormSection
            title="Secrets and SSH"
            summary={p.secrets.length || p.ssh ? `${p.secrets.length} secret${p.secrets.length === 1 ? "" : "s"}${p.ssh ? " · ssh" : ""}` : undefined}
            error={sectionErr("secrets")}
          >
            <SecretsSection secrets={p.secrets} ssh={p.ssh} error={shownErr("secrets")} onChange={patch} />
          </FormSection>
        )}

        {!isBake && (
          <FormSection title="Advanced" summary={advancedCount ? `${advancedCount} set` : undefined} error={sectionErr("advanced")}>
            <AdvancedSection project={p} errors={submitted ? errors : {}} onChange={patch} />
          </FormSection>
        )}

        <FormSection
          title="Output and deploy"
          summary={`${p.output}${p.push_after ? " + push" : ""}${p.kind_cluster ? ` · kind ${p.kind_cluster}` : ""}${p.compose_service ? ` · ${p.compose_service}` : ""}`}
          error={sectionErr("output")}
        >
          <OutputSection project={p} errors={submitted ? errors : {}} onChange={patch} />
        </FormSection>

        {!remote && (
          <FormSection
            title="Watch"
            summary={p.watch ? `on · ${p.watch_debounce_ms} ms` : "off"}
            error={sectionErr("watch")}
          >
            <WatchSection project={p} error={shownErr("watch_debounce_ms")} onChange={patch} />
          </FormSection>
        )}
      </div>

      {submitted && hasErrors && <p className={errorText}>Fix the highlighted fields before saving.</p>}

      <div className="flex items-center justify-end gap-2 border-t border-zinc-800 pt-3">
        {onCancel && (
          <Button variant="ghost" size="sm" className="rounded-none" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" variant="primary" size="sm" className="rounded-none" disabled={saving} isLoading={saving}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
};
