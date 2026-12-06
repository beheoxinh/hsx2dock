import React from "react";
import { Plus, X } from "lucide-react";
import { Button } from "../ui/Button";
import { inputClass } from "../compose/composeUi";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { ProjectErrors } from "../../lib/builderProject";
import type { BuildProject, BuildSecret } from "../../types";
import { ChipToggle, KeyValueList, StringList, errorText } from "./ProjectFormSections";
import { sectionLabel } from "./builderUi";

type Patch = (patch: Partial<BuildProject>) => void;

/** Build secrets. Only a file path or an env variable name is stored, never the value. */
export const SecretsSection: React.FC<{ secrets: BuildSecret[]; ssh: boolean; error?: string; onChange: Patch }> = ({
  secrets,
  ssh,
  error,
  onChange,
}) => {
  const { t } = useTranslation();
  const setSecret = (i: number, patch: Partial<BuildSecret>) =>
    onChange({ secrets: secrets.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  return (
    <div className="space-y-3">
      <p className="text-[11px] text-zinc-500">
        {t("builder.form.secrets.note")}
      </p>
      <div className="space-y-1.5">
        {secrets.map((s, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto_2fr_auto] gap-2">
            <input
              aria-label={t("builder.form.secrets.idAria", { index: i + 1 })}
              className={cn(inputClass, "font-mono")}
              value={s.id}
              placeholder="npmrc"
              onChange={(e) => setSecret(i, { id: e.target.value })}
            />
            <select
              aria-label={t("builder.form.secrets.sourceAria", { index: i + 1 })}
              className={cn(inputClass, "w-auto rounded-none")}
              value={s.source}
              onChange={(e) => setSecret(i, { source: e.target.value === "env" ? "env" : "file" })}
            >
              <option value="file">{t("builder.form.secrets.sourceFile")}</option>
              <option value="env">{t("builder.form.secrets.sourceEnv")}</option>
            </select>
            <input
              aria-label={t(s.source === "file" ? "builder.form.secrets.pathAria" : "builder.form.secrets.varAria", { index: i + 1 })}
              className={cn(inputClass, "font-mono")}
              value={s.value}
              placeholder={s.source === "file" ? "/home/me/.npmrc" : "NPM_TOKEN"}
              onChange={(e) => setSecret(i, { value: e.target.value })}
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-none"
              title={t("builder.form.secrets.removeTitle")}
              onClick={() => onChange({ secrets: secrets.filter((_, j) => j !== i) })}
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
        onClick={() => onChange({ secrets: [...secrets, { id: "", source: "file", value: "" }] })}
      >
        <Plus className="h-3.5 w-3.5" /> {t("builder.form.secrets.add")}
      </Button>
      {error && <p className={errorText}>{error}</p>}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300" title={t("builder.form.secrets.sshTitle")}>
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-blue-500"
          checked={ssh}
          onChange={(e) => onChange({ ssh: e.target.checked })}
        />
        {t("builder.form.secrets.sshLabel")}
      </label>
    </div>
  );
};

const NETWORK_OPTIONS = [
  { value: "", labelKey: "builder.form.adv.networkDefault" },
  { value: "default", labelKey: "builder.form.adv.networkDefaultNet" },
  { value: "host", labelKey: "builder.form.adv.networkHost" },
  { value: "none", labelKey: "builder.form.adv.networkNone" },
] as const;

const CachePresetRow: React.FC<{ name: string; onAdd: (spec: string) => void }> = ({ name, onAdd }) => {
  const { t } = useTranslation();
  const ref = `${name.trim() || "app"}:buildcache`;
  const presets = [
    { label: t("builder.form.adv.preset.registry"), spec: `type=registry,ref=${ref}`, title: t("builder.form.adv.preset.registryTitle") },
    { label: t("builder.form.adv.preset.localDir"), spec: "type=local,dest=/path/to/cache", title: t("builder.form.adv.preset.localDirTitle") },
    { label: t("builder.form.adv.preset.inline"), spec: "type=inline", title: t("builder.form.adv.preset.inlineTitle") },
  ];
  return (
    <div className="flex flex-wrap gap-1.5">
      {presets.map((c) => (
        <ChipToggle key={c.spec} label={`+ ${c.label}`} on={false} title={c.title} onToggle={() => onAdd(c.spec)} />
      ))}
    </div>
  );
};

/** Network, hosts, labels, shared memory, ulimits, cache specs. */
export const AdvancedSection: React.FC<{ project: BuildProject; errors: ProjectErrors; onChange: Patch }> = ({
  project: p,
  errors,
  onChange,
}) => {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={sectionLabel} htmlFor="bp-network">{t("builder.form.adv.network")}</label>
          <select id="bp-network" className={cn(inputClass, "rounded-none")} value={p.network} onChange={(e) => onChange({ network: e.target.value })}>
            {NETWORK_OPTIONS.map((n) => (
              <option key={n.value} value={n.value}>
                {t(n.labelKey)}
              </option>
            ))}
          </select>
          {errors.network && <p className={errorText}>{errors.network}</p>}
        </div>
        <div>
          <label className={sectionLabel} htmlFor="bp-shm">{t("builder.form.adv.shm")}</label>
          <input
            id="bp-shm"
            className={cn(inputClass, "font-mono")}
            value={p.shm_size}
            placeholder="256m"
            onChange={(e) => onChange({ shm_size: e.target.value })}
          />
          {errors.shm_size && <p className={errorText}>{errors.shm_size}</p>}
        </div>
      </div>

      <StringList
        label={t("builder.form.adv.extraHosts")}
        values={p.add_hosts}
        onChange={(add_hosts) => onChange({ add_hosts })}
        placeholder={t("builder.form.adv.extraHostsPlaceholder")}
        addLabel={t("builder.form.adv.addHost")}
        error={errors.add_hosts}
      />

      <KeyValueList label={t("builder.form.adv.labels")} values={p.labels} onChange={(labels) => onChange({ labels })} error={errors.labels} />

      <StringList
        label={t("builder.form.adv.ulimits")}
        values={p.ulimits}
        onChange={(ulimits) => onChange({ ulimits })}
        placeholder="nofile=1024:2048"
        addLabel={t("builder.form.adv.addUlimit")}
        error={errors.ulimits}
      />

      <div className="space-y-2">
        <StringList
          label={t("builder.form.adv.cacheFrom")}
          values={p.cache_from}
          onChange={(cache_from) => onChange({ cache_from })}
          placeholder="type=registry,ref=reg/app:cache"
          addLabel={t("builder.form.adv.addCacheFrom")}
          error={errors.cache}
        />
        <CachePresetRow name={p.name} onAdd={(spec) => onChange({ cache_from: [...p.cache_from, spec] })} />
      </div>
      <div className="space-y-2">
        <StringList
          label={t("builder.form.adv.cacheTo")}
          values={p.cache_to}
          onChange={(cache_to) => onChange({ cache_to })}
          placeholder="type=inline"
          addLabel={t("builder.form.adv.addCacheTo")}
        />
        <CachePresetRow name={p.name} onAdd={(spec) => onChange({ cache_to: [...p.cache_to, spec] })} />
      </div>
    </div>
  );
};
