import React, { useState } from "react";
import { Layers, RefreshCw } from "lucide-react";
import { Button } from "../ui/Button";
import { api } from "../../lib/api";
import { cn } from "../../lib/utils";
import type { BakePlan, BuildProject } from "../../types";
import { ChipToggle, StringList, errorText } from "./ProjectFormSections";
import { sectionLabel } from "./builderUi";

/**
 * Bake files and target picking. Targets come from `builder_bake_plan` when
 * the user asks for them (one request per click). Each chip toggles a target.
 */
export const BakeSection: React.FC<{
  project: BuildProject;
  error?: string;
  onChange: (patch: Partial<BuildProject>) => void;
}> = ({ project: p, error, onChange }) => {
  const [plan, setPlan] = useState<BakePlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  const loadTargets = async () => {
    setLoading(true);
    setPlanError(null);
    try {
      setPlan(await api.builderBakePlan(p.context_dir.trim(), p.bake_files.map((f) => f.trim()).filter(Boolean)));
    } catch (e) {
      setPlanError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const toggleTarget = (name: string) =>
    onChange({
      bake_targets: p.bake_targets.includes(name) ? p.bake_targets.filter((t) => t !== name) : [...p.bake_targets, name],
    });

  const contextMissing = !p.context_dir.trim();

  return (
    <div className="space-y-3">
      <StringList
        label="Bake files"
        values={p.bake_files}
        onChange={(bake_files) => onChange({ bake_files })}
        placeholder="docker-bake.hcl"
        addLabel="Add bake file"
        hint="Relative to the context folder. Empty uses buildx's default bake files (docker-bake.hcl, compose.yaml…)."
        error={error}
      />

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className={sectionLabel}>Targets</span>
          <Button
            size="sm"
            variant="outline"
            className="rounded-none gap-1.5"
            disabled={loading || contextMissing}
            isLoading={loading}
            title={contextMissing ? "Set the context folder first" : "Read the targets from the bake files"}
            onClick={() => void loadTargets()}
          >
            <RefreshCw className="h-3.5 w-3.5" /> Load targets
          </Button>
        </div>
        {planError && <p className={errorText}>{planError}</p>}
        {plan && plan.targets.length === 0 && <p className="text-[11px] text-amber-300">The bake files define no targets.</p>}
        {plan && plan.targets.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {plan.targets.map((t) => (
              <ChipToggle
                key={t.name}
                label={t.name}
                on={p.bake_targets.includes(t.name)}
                onToggle={() => toggleTarget(t.name)}
                title={[
                  t.tags.length ? `tags: ${t.tags.join(", ")}` : "tags: from the bake file",
                  t.platforms.length ? `platforms: ${t.platforms.join(", ")}` : "platforms: engine default",
                  `dockerfile: ${t.dockerfile}`,
                ].join("\n")}
              />
            ))}
          </div>
        )}
        {plan && plan.targets.length > 0 && (
          <div className="mt-2 space-y-1 text-[11px] text-zinc-500">
            {plan.targets
              .filter((t) => p.bake_targets.includes(t.name))
              .map((t) => (
                <p key={t.name} className="font-mono">
                  <Layers className="mr-1 inline h-3 w-3" />
                  {t.name}: {t.tags.length ? t.tags.join(", ") : "tags from the bake file"}
                  {t.platforms.length ? ` · ${cn(t.platforms.join(", "))}` : ""}
                </p>
              ))}
            <p>
              {p.bake_targets.length === 0
                ? `No target picked: bake builds the default group${plan.default_targets.length ? ` (${plan.default_targets.join(", ")})` : ""}.`
                : `${p.bake_targets.length} target${p.bake_targets.length === 1 ? "" : "s"} picked.`}
            </p>
          </div>
        )}
        {!plan && !planError && (
          <p className="text-[11px] text-zinc-500">Press Load targets to list the targets the bake files define.</p>
        )}
      </div>
    </div>
  );
};
