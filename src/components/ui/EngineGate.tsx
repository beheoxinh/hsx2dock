import React, { useState } from "react";
import { Power, Loader2, AlertTriangle, PackageOpen } from "lucide-react";
import { Button } from "./Button";
import { useToast } from "./Toast";
import { api } from "../../lib/api";
import { useTranslation, type TranslationKey } from "../../i18n";
import type { DaemonState } from "../../types";

const RESOURCE_KEYS: Record<string, TranslationKey> = {
  resources: "common.gate.resource.default",
  containers: "common.gate.resource.containers",
  images: "common.gate.resource.images",
  volumes: "common.gate.resource.volumes",
  networks: "common.gate.resource.networks",
  compose: "common.gate.resource.compose",
  "compose projects": "common.gate.resource.compose",
  kubernetes: "common.gate.resource.kubernetes",
  clusters: "common.gate.resource.kubernetes",
  builder: "common.gate.resource.builder",
  gateway: "common.gate.resource.gateway",
};

/**
 * Gate for every page that talks to Docker. Renders its children only while
 * the engine is `Running`; otherwise it replaces the page with a designed
 * "engine is off" panel (start button, spinner, or error) so a stopped engine
 * reads as a feature state instead of a wall of failed fetches.
 */
export const EngineGate: React.FC<{
  state: DaemonState;
  /** Noun shown in the copy, e.g. "containers", "clusters". */
  resource?: string;
  children: React.ReactNode;
}> = ({ state, resource = "resources", children }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [toggling, setToggling] = useState(false);

  if (state === "Running") return <>{children}</>;

  const transient =
    state === "Starting" || state === "Stopping" || state === "Installing";
  const notInstalled = state === "NotInstalled";
  const error = typeof state === "object" ? state.Error : null;

  const start = async () => {
    if (toggling) return;
    try {
      setToggling(true);
      await api.toggleEngine();
    } catch (e) {
      toast.error(t("common.gate.startError"), String(e));
    } finally {
      setToggling(false);
    }
  };

  const title = transient
    ? state === "Installing"
      ? t("common.gate.title.installing")
      : state === "Stopping"
        ? t("common.gate.title.stopping")
        : t("common.gate.title.starting")
    : notInstalled
      ? t("common.gate.title.notInstalled")
      : error
        ? t("common.gate.title.error")
        : t("common.gate.title.stopped");

  const resourceKey = RESOURCE_KEYS[resource.toLowerCase()];
  const localizedResource = resourceKey ? t(resourceKey) : resource;

  const body = transient
    ? t("common.gate.body.transient")
    : notInstalled
      ? t("common.gate.body.notInstalled")
      : t("common.gate.body.stopped", { resource: localizedResource });

  return (
    <div className="h-full flex items-center justify-center p-8">
      <div className="max-w-md w-full rounded-none border border-zinc-800 bg-zinc-900/60 p-8 text-center space-y-4">
        <div
          className={`w-12 h-12 rounded-none border flex items-center justify-center mx-auto ${
            error
              ? "bg-rose-500/10 border-rose-500/30"
              : "bg-amber-500/10 border-amber-500/30"
          }`}
        >
          {transient ? (
            <Loader2 className="w-6 h-6 text-amber-400 animate-spin" />
          ) : error ? (
            <AlertTriangle className="w-6 h-6 text-rose-400" />
          ) : notInstalled ? (
            <PackageOpen className="w-6 h-6 text-amber-400" />
          ) : (
            <Power className="w-6 h-6 text-amber-400" />
          )}
        </div>

        <h3 className="text-base font-semibold text-white">{title}</h3>
        <p className="text-sm text-zinc-400 leading-relaxed">{body}</p>

        {error && (
          <p className="text-xs text-rose-400 font-mono break-all text-left rounded-none bg-rose-500/5 border border-rose-500/20 px-3 py-2">
            {error}
          </p>
        )}

        {!transient && !notInstalled && (
          <Button
            variant="primary"
            onClick={start}
            disabled={toggling}
            className="gap-2 mx-auto"
          >
            {toggling ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Power className="w-4 h-4" />
            )}
            {t("common.gate.startButton")}
          </Button>
        )}
      </div>
    </div>
  );
};
