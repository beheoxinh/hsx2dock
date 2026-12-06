import React, { useState } from "react";
import { Layers, RefreshCw } from "lucide-react";
import { Button } from "../ui/Button";
import { api } from "../../lib/api";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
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
  const { t } = useTranslation();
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
        label={t("builder.form.bake.files")}
        values={p.bake_files}
        onChange={(bake_files) => onChange({ bake_files })}
        placeholder="docker-bake.hcl"
        addLabel={t("builder.form.bake.addFile")}
        hint={t("builder.form.bake.filesHint")}
        error={error}
      />

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className={sectionLabel}>{t("builder.form.bake.targets")}</span>
          <Button
            size="sm"
            variant="outline"
            className="rounded-none gap-1.5"
            disabled={loading || contextMissing}
            isLoading={loading}
            title={contextMissing ? t("builder.form.bake.setContextFirst") : t("builder.form.bake.readTargetsHint")}
            onClick={() => void loadTargets()}
          >
            <RefreshCw className="h-3.5 w-3.5" /> {t("builder.form.bake.loadTargets")}
          </Button>
        </div>
        {planError && <p className={errorText}>{planError}</p>}
        {plan && plan.targets.length === 0 && <p className="text-[11px] text-amber-300">{t("builder.form.bake.noTargets")}</p>}
        {plan && plan.targets.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {plan.targets.map((bt) => (
              <ChipToggle
                key={bt.name}
                label={bt.name}
                on={p.bake_targets.includes(bt.name)}
                onToggle={() => toggleTarget(bt.name)}
                title={[
                  bt.tags.length ? t("builder.form.bake.tipTags", { tags: bt.tags.join(", ") }) : t("builder.form.bake.tipTagsDefault"),
                  bt.platforms.length ? t("builder.form.bake.tipPlatforms", { platforms: bt.platforms.join(", ") }) : t("builder.form.bake.tipPlatformsDefault"),
                  t("builder.form.bake.tipDockerfile", { dockerfile: bt.dockerfile }),
                ].join("\n")}
              />
            ))}
          </div>
        )}
        {plan && plan.targets.length > 0 && (
          <div className="mt-2 space-y-1 text-[11px] text-zinc-500">
            {plan.targets
              .filter((bt) => p.bake_targets.includes(bt.name))
              .map((bt) => (
                <p key={bt.name} className="font-mono">
                  <Layers className="mr-1 inline h-3 w-3" />
                  {bt.name}: {bt.tags.length ? bt.tags.join(", ") : t("builder.form.bake.tagsFromBake")}
                  {bt.platforms.length ? ` · ${cn(bt.platforms.join(", "))}` : ""}
                </p>
              ))}
            <p>
              {p.bake_targets.length === 0
                ? t("builder.form.bake.defaultGroup", {
                    group: plan.default_targets.length ? ` (${plan.default_targets.join(", ")})` : "",
                  })
                : p.bake_targets.length === 1
                  ? t("builder.form.bake.pickedOne")
                  : t("builder.form.bake.pickedMany", { count: p.bake_targets.length })}
            </p>
          </div>
        )}
        {!plan && !planError && (
          <p className="text-[11px] text-zinc-500">{t("builder.form.bake.pressLoad")}</p>
        )}
      </div>
    </div>
  );
};
