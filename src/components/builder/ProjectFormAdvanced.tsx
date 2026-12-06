import React from "react";
import { Plus, X } from "lucide-react";
import { Button } from "../ui/Button";
import { inputClass } from "../compose/composeUi";
import { cn } from "../../lib/utils";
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
  const setSecret = (i: number, patch: Partial<BuildSecret>) =>
    onChange({ secrets: secrets.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  return (
    <div className="space-y-3">
      <p className="text-[11px] text-zinc-500">
        Values are never stored. A file secret keeps the path of a file; an env secret keeps the name of a variable. The value is read from
        there when the build starts.
      </p>
      <div className="space-y-1.5">
        {secrets.map((s, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto_2fr_auto] gap-2">
            <input
              aria-label={`Secret ${i + 1} id`}
              className={cn(inputClass, "font-mono")}
              value={s.id}
              placeholder="npmrc"
              onChange={(e) => setSecret(i, { id: e.target.value })}
            />
            <select
              aria-label={`Secret ${i + 1} source`}
              className={cn(inputClass, "w-auto rounded-none")}
              value={s.source}
              onChange={(e) => setSecret(i, { source: e.target.value === "env" ? "env" : "file" })}
            >
              <option value="file">file</option>
              <option value="env">env</option>
            </select>
            <input
              aria-label={`Secret ${i + 1} ${s.source === "file" ? "path" : "variable name"}`}
              className={cn(inputClass, "font-mono")}
              value={s.value}
              placeholder={s.source === "file" ? "/home/me/.npmrc" : "NPM_TOKEN"}
              onChange={(e) => setSecret(i, { value: e.target.value })}
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-none"
              title="Remove secret"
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
        <Plus className="h-3.5 w-3.5" /> Add secret
      </Button>
      {error && <p className={errorText}>{error}</p>}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300" title="Passes the default SSH agent (--ssh default)">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-blue-500"
          checked={ssh}
          onChange={(e) => onChange({ ssh: e.target.checked })}
        />
        Forward the SSH agent into the build
      </label>
    </div>
  );
};

const NETWORKS: { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "default", label: "default network" },
  { value: "host", label: "host" },
  { value: "none", label: "none" },
];

/** Cache presets: each inserts a template spec the user then edits. */
function cachePresets(name: string): { label: string; spec: string; title: string }[] {
  const ref = `${name.trim() || "app"}:buildcache`;
  return [
    { label: "registry", spec: `type=registry,ref=${ref}`, title: "A registry tag holding the cache; edit the ref to your registry" },
    { label: "local dir", spec: "type=local,dest=/path/to/cache", title: "A folder on this host (absolute path)" },
    { label: "inline", spec: "type=inline", title: "Cache metadata inside the image (cache_to only pairs with cache_from)" },
  ];
}

const CachePresetRow: React.FC<{ name: string; onAdd: (spec: string) => void }> = ({ name, onAdd }) => (
  <div className="flex flex-wrap gap-1.5">
    {cachePresets(name).map((c) => (
      <ChipToggle key={c.label} label={`+ ${c.label}`} on={false} title={c.title} onToggle={() => onAdd(c.spec)} />
    ))}
  </div>
);

/** Network, hosts, labels, shared memory, ulimits, cache specs. */
export const AdvancedSection: React.FC<{ project: BuildProject; errors: ProjectErrors; onChange: Patch }> = ({
  project: p,
  errors,
  onChange,
}) => (
  <div className="space-y-4">
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label className={sectionLabel} htmlFor="bp-network">Network</label>
        <select id="bp-network" className={cn(inputClass, "rounded-none")} value={p.network} onChange={(e) => onChange({ network: e.target.value })}>
          {NETWORKS.map((n) => (
            <option key={n.value} value={n.value}>
              {n.label}
            </option>
          ))}
        </select>
        {errors.network && <p className={errorText}>{errors.network}</p>}
      </div>
      <div>
        <label className={sectionLabel} htmlFor="bp-shm">Shared memory (shm size)</label>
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
      label="Extra hosts"
      values={p.add_hosts}
      onChange={(add_hosts) => onChange({ add_hosts })}
      placeholder="db:10.0.0.5 or api:host-gateway"
      addLabel="Add host"
      error={errors.add_hosts}
    />

    <KeyValueList label="Labels" values={p.labels} onChange={(labels) => onChange({ labels })} error={errors.labels} />

    <StringList
      label="Ulimits"
      values={p.ulimits}
      onChange={(ulimits) => onChange({ ulimits })}
      placeholder="nofile=1024:2048"
      addLabel="Add ulimit"
      error={errors.ulimits}
    />

    <div className="space-y-2">
      <StringList
        label="Cache from"
        values={p.cache_from}
        onChange={(cache_from) => onChange({ cache_from })}
        placeholder="type=registry,ref=reg/app:cache"
        addLabel="Add cache source"
        error={errors.cache}
      />
      <CachePresetRow name={p.name} onAdd={(spec) => onChange({ cache_from: [...p.cache_from, spec] })} />
    </div>
    <div className="space-y-2">
      <StringList
        label="Cache to"
        values={p.cache_to}
        onChange={(cache_to) => onChange({ cache_to })}
        placeholder="type=inline"
        addLabel="Add cache target"
      />
      <CachePresetRow name={p.name} onAdd={(spec) => onChange({ cache_to: [...p.cache_to, spec] })} />
    </div>
  </div>
);
