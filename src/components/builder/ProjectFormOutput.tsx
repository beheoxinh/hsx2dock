import React, { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { inputClass } from "../compose/composeUi";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { ProjectErrors } from "../../lib/builderProject";
import type { BuildOutput, BuildProject, ComposeProjectInfo, KindCluster } from "../../types";
import { errorText } from "./ProjectFormSections";
import { sectionLabel } from "./builderUi";

type Patch = (patch: Partial<BuildProject>) => void;

const OUTPUT_LABEL_KEY: Record<BuildOutput, "builder.form.output.load" | "builder.form.output.push" | "builder.form.output.oci" | "builder.form.output.tar"> = {
  load: "builder.form.output.load",
  push: "builder.form.output.push",
  oci: "builder.form.output.oci",
  tar: "builder.form.output.tar",
};

/** Kind cluster picker: loads the clusters when the section opens. */
const KindTarget: React.FC<{ value: string; onChange: (cluster: string) => void }> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const [clusters, setClusters] = useState<KindCluster[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .listKindClusters()
      .then((l) => !cancelled && setClusters(l))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <div>
      <label className={sectionLabel} htmlFor="bp-kind">{t("builder.form.output.kindLabel")}</label>
      <select id="bp-kind" className={cn(inputClass, "rounded-none")} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("common.app.none")}</option>
        {value && !(clusters ?? []).some((c) => c.name === value) && <option value={value}>{t("builder.form.output.kindNotFound", { cluster: value })}</option>}
        {(clusters ?? []).map((c) => (
          <option key={c.name} value={c.name}>
            {c.name}
            {c.running ? "" : t("builder.post.stoppedSuffix")}
          </option>
        ))}
      </select>
      {error && <p className={errorText}>{error}</p>}
      <p className="mt-1 text-[11px] text-zinc-500">{t("builder.form.output.kindHint")}</p>
    </div>
  );
};

/** Compose target: pick a project file, then one of its services. */
const ComposeTarget: React.FC<{
  file: string;
  service: string;
  onChange: (file: string, service: string) => void;
}> = ({ file, service, onChange }) => {
  const { t } = useTranslation();
  const [projects, setProjects] = useState<ComposeProjectInfo[] | null>(null);
  const [services, setServices] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listComposeProjects()
      .then((l) => !cancelled && setProjects(l.filter((x) => x.path)))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!file) {
      setServices(null);
      return;
    }
    let cancelled = false;
    api
      .composeValidate(file)
      .then((v) => {
        if (cancelled) return;
        setServices(v.model ? v.model.services.map((s) => s.name) : []);
        if (!v.ok && v.error) setError(v.error);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [file]);

  const known = !file || (projects ?? []).some((x) => x.path === file);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label className={sectionLabel} htmlFor="bp-compose-file">{t("builder.post.composeFile")}</label>
        <select
          id="bp-compose-file"
          className={cn(inputClass, "rounded-none")}
          value={file}
          onChange={(e) => onChange(e.target.value, "")}
        >
          <option value="">{t("common.app.none")}</option>
          {file && !known && <option value={file}>{t("builder.form.output.composeNotListed", { file })}</option>}
          {(projects ?? []).map((x) => (
            <option key={x.path} value={x.path}>
              {x.name} · {x.path}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className={sectionLabel} htmlFor="bp-compose-service">{t("builder.post.service")}</label>
        <select
          id="bp-compose-service"
          className={cn(inputClass, "rounded-none")}
          value={service}
          disabled={!file}
          onChange={(e) => onChange(file, e.target.value)}
        >
          <option value="">{t("builder.post.chooseService")}</option>
          {service && !(services ?? []).includes(service) && <option value={service}>{t("builder.form.output.serviceNotFound", { service })}</option>}
          {(services ?? []).map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
      {error && <p className={cn(errorText, "sm:col-span-2")}>{error}</p>}
      <p className="text-[11px] text-zinc-500 sm:col-span-2">
        {t("builder.form.output.composeHintPrefix")}
        <code>image:</code>
        {t("builder.form.output.composeHintSuffix")}
      </p>
    </div>
  );
};

export const OutputSection: React.FC<{
  project: BuildProject;
  errors: ProjectErrors;
  onChange: Patch;
}> = ({ project: p, errors, onChange }) => {
  const { t } = useTranslation();
  const outputs: BuildOutput[] = p.kind === "bake" ? ["load", "push"] : ["load", "push", "oci", "tar"];
  const load = p.output === "load";
  const fileOutput = p.output === "oci" || p.output === "tar";
  const hasTags = p.tags.some((tag) => tag.trim() !== "");
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={sectionLabel} htmlFor="bp-output">{t("builder.form.output.label")}</label>
          <select
            id="bp-output"
            className={cn(inputClass, "rounded-none")}
            value={p.output}
            onChange={(e) => {
              const nextOutput = e.target.value as BuildOutput;
              onChange({
                output: nextOutput,
                ...(nextOutput !== "load" ? { push_after: false, kind_cluster: "" } : {}),
                ...(nextOutput !== "oci" && nextOutput !== "tar" ? { output_dest: "" } : {}),
              });
            }}
          >
            {outputs.map((o) => (
              <option key={o} value={o}>
                {t(OUTPUT_LABEL_KEY[o])}
              </option>
            ))}
          </select>
          {errors.output && <p className={errorText}>{errors.output}</p>}
        </div>
        {fileOutput && (
          <div>
            <label className={sectionLabel} htmlFor="bp-output-dest">{t("builder.form.output.filePath")}</label>
            <input
              id="bp-output-dest"
              className={cn(inputClass, "rounded-none font-mono")}
              value={p.output_dest}
              placeholder="/home/me/exports/app.tar"
              onChange={(e) => onChange({ output_dest: e.target.value })}
            />
            {errors.output_dest && <p className={errorText}>{errors.output_dest}</p>}
          </div>
        )}
      </div>

      {load && (
        <label
          className={cn("flex items-center gap-2 text-xs", hasTags ? "cursor-pointer text-zinc-300" : "cursor-not-allowed text-zinc-500")}
          title={hasTags ? t("builder.form.output.pushAfterHint") : t("builder.form.output.pushAfterNoTagsHint")}
        >
          <input
            type="checkbox"
            className="h-3.5 w-3.5 accent-blue-500"
            checked={p.push_after}
            disabled={!hasTags && !p.push_after}
            onChange={(e) => onChange({ push_after: e.target.checked })}
          />
          {t("builder.form.output.pushAfter")}
          {!hasTags && <span className="text-[11px] text-zinc-500">{t("builder.form.output.needsTag")}</span>}
        </label>
      )}
      {errors.push_after && <p className={errorText}>{errors.push_after}</p>}

      {load && <KindTarget value={p.kind_cluster} onChange={(kind_cluster) => onChange({ kind_cluster })} />}
      {errors.kind_cluster && <p className={errorText}>{errors.kind_cluster}</p>}

      <div>
        <span className={sectionLabel}>{t("builder.form.output.updateCompose")}</span>
        <ComposeTarget
          file={p.compose_file}
          service={p.compose_service}
          onChange={(compose_file, compose_service) => onChange({ compose_file, compose_service })}
        />
        {errors.compose && <p className={errorText}>{errors.compose}</p>}
      </div>
    </div>
  );
};

export const WatchSection: React.FC<{ project: BuildProject; error?: string; onChange: Patch }> = ({ project: p, error, onChange }) => {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-blue-500"
          checked={p.watch}
          onChange={(e) => onChange({ watch: e.target.checked })}
        />
        {t("builder.form.watch.label")}
      </label>
      <p className="text-[11px] text-zinc-500">
        {t("builder.form.watch.hint")}
      </p>
      <div className="w-48">
        <label className={sectionLabel} htmlFor="bp-debounce">{t("builder.form.watch.debounce")}</label>
        <input
          id="bp-debounce"
          type="number"
          min={300}
          max={60000}
          step={100}
          className={cn(inputClass, "font-mono")}
          value={p.watch_debounce_ms}
          disabled={!p.watch}
          onChange={(e) => onChange({ watch_debounce_ms: Number(e.target.value) })}
        />
      </div>
      {error && <p className={errorText}>{error}</p>}
    </div>
  );
};
