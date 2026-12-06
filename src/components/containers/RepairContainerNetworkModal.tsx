import React, { useState, useEffect, useMemo } from "react";
import { AlertTriangle, Wrench, RefreshCw, Network } from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { useTranslation } from "../../i18n";
import type { ContainerItem, NetworkItem } from "../../types";

interface RepairContainerNetworkModalProps {
  isOpen: boolean;
  container: ContainerItem | null;
  onClose: () => void;
  onSuccess: () => void;
}

export const RepairContainerNetworkModal: React.FC<RepairContainerNetworkModalProps> = ({
  isOpen,
  container,
  onClose,
  onSuccess,
}) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [availableNetworks, setAvailableNetworks] = useState<NetworkItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [repairError, setRepairError] = useState<string | null>(null);
  const [selectedOption, setSelectedOption] = useState<"recreate" | "switch">("recreate");
  const [targetNetwork, setTargetNetwork] = useState("");

  const brokenNets = useMemo(() => {
    if (!container) return [];
    if (container.broken_networks && container.broken_networks.length > 0) {
      return container.broken_networks;
    }
    if (container.networks && container.networks.length > 0) {
      return [container.networks[0]];
    }
    return ["bridge"];
  }, [container]);

  useEffect(() => {
    if (!isOpen || !container) return;
    let cancelled = false;

    setSelectedOption("recreate");
    setTargetNetwork("");
    setLoadError(null);
    setRepairError(null);
    setAvailableNetworks([]);

    api
      .listNetworks()
      .then((nets) => {
        if (cancelled) return;
        setAvailableNetworks(nets);
        const validNets = nets.filter((n) => n.name !== "none" && n.name !== "host");
        const defaultChoice = validNets.find((n) => n.name === "bridge") || validNets[0];
        if (defaultChoice) {
          setTargetNetwork(defaultChoice.name);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = String(err);
        setLoadError(msg);
        toast.error(t("containers.repairNetwork.loadErrorToast"), msg);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, container, toast]);

  if (!isOpen || !container) return null;

  const containerName = container.name.replace(/^\//, "");
  const brokenSummary = brokenNets.join(", ");

  const handleRepair = async () => {
    const isRecreate = selectedOption === "recreate";
    if (!isRecreate && !targetNetwork.trim()) {
      const msg = t("containers.repairNetwork.selectTargetError");
      setRepairError(msg);
      toast.error(t("containers.repairNetwork.validationError"), msg);
      return;
    }

    setRepairError(null);
    setLoading(true);
    try {
      const failures: string[] = [];
      let repairedCount = 0;

      for (const brokenNet of brokenNets) {
        const finalTargetNet = isRecreate ? brokenNet : targetNetwork.trim();
        try {
          await api.repairContainerNetwork(
            container.id,
            brokenNet,
            finalTargetNet,
            isRecreate
          );
          repairedCount += 1;
        } catch (err) {
          failures.push(`${brokenNet}: ${String(err)}`);
        }
      }

      if (failures.length > 0) {
        const msg = failures.join("; ");
        setRepairError(msg);
        toast.error(
          repairedCount > 0
            ? t("containers.repairNetwork.partialError")
            : t("containers.repairNetwork.failedError"),
          msg
        );
        if (repairedCount > 0) {
          onSuccess();
        }
        return;
      }

      toast.success(
        t("containers.repairNetwork.successTitle"),
        isRecreate
          ? t("containers.repairNetwork.reconnectedDesc", {
              name: containerName,
              networks: brokenSummary,
            })
          : t("containers.repairNetwork.switchedDesc", {
              name: containerName,
              network: targetNetwork,
            })
      );
      onSuccess();
      onClose();
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalShell
      open={isOpen}
      onClose={onClose}
      busy={loading}
      ariaLabel={t("containers.repairNetwork.ariaLabel", { name: containerName })}
      className="w-full max-w-md rounded-none bg-zinc-900 border border-zinc-800 p-6 shadow-2xl space-y-5 text-white"
    >
      {/* Header */}
      <div className="flex items-start gap-3">
        <div className="p-2.5 rounded-none bg-amber-500/10 border border-amber-500/20 text-amber-400 shrink-0">
          <AlertTriangle className="w-5 h-5" />
        </div>
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-white">
            {t("containers.repairNetwork.title")}
          </h3>
          <p className="text-xs text-zinc-400">
            {t("containers.repairNetwork.descPrefix")}{" "}
            <span className="text-zinc-200 font-medium font-mono">{containerName}</span>{" "}
            {brokenNets.length > 1
              ? t("containers.repairNetwork.missingMany")
              : t("containers.repairNetwork.missingOne")}{" "}
            <span className="text-amber-300 font-mono font-medium">"{brokenSummary}"</span>{" "}
            {t("containers.repairNetwork.descSuffix")}
          </p>
        </div>
      </div>

      {loadError && (
        <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 break-words">
          {t("containers.repairNetwork.couldNotList", { error: loadError })}
        </div>
      )}

      {repairError && (
        <div className="p-2.5 rounded-none border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 break-words">
          {repairError}
        </div>
      )}

      {/* Options */}
      <div className="space-y-3">
        {/* Option 1: Recreate / Reattach to same network name(s) */}
        <label
          className={`flex items-start gap-3 p-3.5 rounded-none border cursor-pointer transition-all ${
            selectedOption === "recreate"
              ? "bg-indigo-500/10 border-indigo-500/50 text-white"
              : "bg-zinc-950/40 border-zinc-800 text-zinc-400 hover:border-zinc-700"
          }`}
        >
          <input
            type="radio"
            name="repair_option"
            value="recreate"
            checked={selectedOption === "recreate"}
            onChange={() => setSelectedOption("recreate")}
            className="mt-1 accent-indigo-500"
          />
          <div className="space-y-1 text-xs">
            <div className="font-semibold text-zinc-200 flex items-center gap-1.5">
              <RefreshCw className="w-3.5 h-3.5 text-indigo-400" />
              <span>
                {brokenNets.length > 1
                  ? t("containers.repairNetwork.restoreMany")
                  : t("containers.repairNetwork.restoreOne", { network: brokenNets[0] })}
              </span>
            </div>
            <p className="text-zinc-400 text-[11px] leading-relaxed">
              {t("containers.repairNetwork.restoreDescBefore")}{" "}
              <code className="text-indigo-300">{brokenSummary}</code>{" "}
              {t("containers.repairNetwork.restoreDescAfter")}
            </p>
          </div>
        </label>

        {/* Option 2: Switch to another existing network */}
        <label
          className={`flex items-start gap-3 p-3.5 rounded-none border cursor-pointer transition-all ${
            selectedOption === "switch"
              ? "bg-indigo-500/10 border-indigo-500/50 text-white"
              : "bg-zinc-950/40 border-zinc-800 text-zinc-400 hover:border-zinc-700"
          }`}
        >
          <input
            type="radio"
            name="repair_option"
            value="switch"
            checked={selectedOption === "switch"}
            onChange={() => setSelectedOption("switch")}
            className="mt-1 accent-indigo-500"
          />
          <div className="space-y-2 text-xs flex-1">
            <div className="font-semibold text-zinc-200 flex items-center gap-1.5">
              <Network className="w-3.5 h-3.5 text-emerald-400" />
              <span>{t("containers.repairNetwork.switchTitle")}</span>
            </div>
            <p className="text-zinc-400 text-[11px] leading-relaxed">
              {t("containers.repairNetwork.switchDesc")}
            </p>

            {selectedOption === "switch" && (
              <div className="pt-1">
                <select
                  value={targetNetwork}
                  onChange={(e) => setTargetNetwork(e.target.value)}
                  className="w-full bg-zinc-900 border border-zinc-700 rounded-none px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                >
                  {availableNetworks
                    .filter((n) => n.name !== "none")
                    .map((n) => (
                      <option key={n.id} value={n.name}>
                        {n.name} ({n.driver})
                      </option>
                    ))}
                </select>
              </div>
            )}
          </div>
        </label>
      </div>

      {/* Action Buttons */}
      <div className="flex items-center justify-end gap-2.5 pt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          disabled={loading}
        >
          {t("common.app.cancel")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={handleRepair}
          disabled={loading}
          className="gap-1.5 bg-amber-600 hover:bg-amber-500 text-white border-none shadow-lg shadow-amber-950/40"
        >
          {loading ? (
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Wrench className="w-3.5 h-3.5" />
          )}
          <span>{t("containers.repairNetwork.submit")}</span>
        </Button>
      </div>
    </ModalShell>
  );
};
