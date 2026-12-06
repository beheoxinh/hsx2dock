import React, { useState, useEffect, useMemo, useRef } from "react";
import { primeContainerStore, setGatewayRoutes } from "../lib/containerStore";
import { joinArgs, splitArgs } from "../lib/shellArgs";
import { portSpecHasEphemeral } from "../lib/portExposure";
import {
  X,
  Plus,
  Trash2,
  Box,
  ArrowRight,
  RotateCw,
  ChevronDown,
  ChevronUp,
  Globe,
  ShieldCheck,
  AlertTriangle,
} from "lucide-react";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { useModal } from "../components/ui/ModalContext";
import { useToast } from "../components/ui/Toast";
import { api } from "../lib/api";
import { useTranslation } from "../i18n";
import type {
  RunConfig,
  PortMapping,
  EnvVar,
  VolumeMount,
  ContainerDetails,
  GatewayRoute,
} from "../types";

export interface EditContainerTarget {
  id: string;
  details: ContainerDetails;
}

interface RunContainerWizardProps {
  isOpen: boolean;
  editTarget?: EditContainerTarget | null;
  /** Image to prefill for a new container (e.g. the Builder's "Run" button). */
  initialImage?: string;
  onClose: () => void;
  onSuccess: (newId?: string) => void;
}

/** A container name suggested by an image ref: `reg:5000/team/app:1.2` → `app`. Image ids give none. */
function containerNameFor(image: string): string {
  const ref = image.trim();
  if (!ref || ref.startsWith("sha256:")) return "";
  const last = ref.split("@")[0].split("/").pop() ?? "";
  return last.split(":")[0].toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
}

/** Returns the first valid published TCP host port (`1..65535`), or null. */
function firstValidTcpHostPort(ports: PortMapping[]): string | null {
  for (const p of ports) {
    if ((p.container_port ?? "").trim() === "") continue;
    const proto = (p.protocol ?? "tcp").trim().toLowerCase() || "tcp";
    if (proto !== "tcp") continue;
    const hp = (p.host_port ?? "").trim();
    if (!/^\d+$/.test(hp)) continue;
    const n = Number.parseInt(hp, 10);
    if (n >= 1 && n <= 65535) return String(n);
  }
  return null;
}

function normalizeGatewayPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export const RunContainerWizard: React.FC<RunContainerWizardProps> = ({
  isOpen,
  editTarget = null,
  initialImage = "",
  onClose,
  onSuccess,
}) => {
  const toast = useToast();
  const modal = useModal();
  const { t } = useTranslation();
  const isEdit = !!editTarget;

  // Hot fields (always visible)
  const [image, setImage] = useState("");
  const [name, setName] = useState("");
  const [restartPolicy, setRestartPolicy] = useState("unless-stopped");
  const [memoryMb, setMemoryMb] = useState("");
  const [cpus, setCpus] = useState("");

  // Recreate fields (advanced in edit mode)
  const [ports, setPorts] = useState<PortMapping[]>([
    { host_ip: "127.0.0.1", host_port: "8080", container_port: "80" },
  ]);
  const [envVars, setEnvVars] = useState<EnvVar[]>([]);
  const [volumes, setVolumes] = useState<VolumeMount[]>([]);
  const [command, setCommand] = useState("");
  const [network, setNetwork] = useState("");

  // Gateway routing options
  const [enableGateway, setEnableGateway] = useState(false);
  const [gatewaySubdomain, setGatewaySubdomain] = useState("");
  const [gatewaySuffix, setGatewaySuffix] = useState(".localhost");
  const [gatewayCustomSuffix, setGatewayCustomSuffix] = useState("");
  const [gatewayPath, setGatewayPath] = useState("");
  const [gatewayStripPrefix, setGatewayStripPrefix] = useState(false);

  // Construct full domain based on subdomain and selected suffix
  const effectiveGatewayDomain = useMemo(() => {
    const sub = gatewaySubdomain.trim().replace(/^\.+|\.+$/g, "");
    if (!sub) return "";
    if (gatewaySuffix === "custom") {
      const cust = gatewayCustomSuffix.trim();
      if (!cust) return sub;
      return `${sub}${cust.startsWith(".") ? cust : `.${cust}`}`;
    }
    return `${sub}${gatewaySuffix}`;
  }, [gatewaySubdomain, gatewaySuffix, gatewayCustomSuffix]);
  // UI state
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loading, setLoading] = useState(false);
  const [confirmingRecreate, setConfirmingRecreate] = useState(false);
  const [isLocalEngine, setIsLocalEngine] = useState(true);
  const initialGatewayRouteRef = useRef<GatewayRoute | null>(null);

  // Determine if advanced/recreate-required parameters have changed compared to original inspect details
  const hasAdvancedChanged = useMemo(() => {
    if (!isEdit || !editTarget) return false;
    const d = editTarget.details;

    // Image check
    if (image.trim() !== (d.image || "").trim()) return true;

    // Command check
    const origCmd = d.command_vec ? d.command_vec : [];
    const curCmd = command.trim() ? splitArgs(command.trim()) : [];
    if (curCmd.length !== origCmd.length || curCmd.some((a, i) => a !== origCmd[i])) return true;

    // Network check
    const origNet = (d.network || "").trim();
    if (network.trim() !== origNet) return true;

    // Ports check
    const curPorts = ports
      .filter((p) => p.container_port.trim() !== "")
      .map((p) => `${p.host_ip ?? ""}:${p.host_port || ""}:${p.container_port}/${p.protocol || "tcp"}`)
      .sort();
    const origPorts = (d.port_mappings || [])
      .filter((p) => (p.container_port || "").trim() !== "")
      .map((p) => `${p.host_ip ?? ""}:${p.host_port || ""}:${p.container_port}/${p.protocol || "tcp"}`)
      .sort();
    if (curPorts.length !== origPorts.length || curPorts.some((val, i) => val !== origPorts[i])) {
      return true;
    }

    // Env vars check
    const curEnv = envVars
      .filter((e) => e.key.trim() !== "")
      .map((e) => `${e.key}=${e.value}`)
      .sort();
    const origEnvRaw = d.env_pairs && d.env_pairs.length > 0
      ? d.env_pairs.map((e) => `${e.key}=${e.value}`)
      : (d.env || []).map((line) => line);
    const origEnv = origEnvRaw.sort();
    if (curEnv.length !== origEnv.length || curEnv.some((val, i) => val !== origEnv[i])) {
      return true;
    }

    // Volumes check
    const curVols = volumes
      .filter((v) => v.source.trim() !== "" && v.target.trim() !== "")
      .map((v) => `${v.kind || "bind"}:${v.source}:${v.target}:${!!v.read_only}`)
      .sort();
    const origVols = (d.volume_mounts || [])
      .filter((v) => (v.source || "").trim() !== "" && (v.target || "").trim() !== "")
      .map((v) => `${v.kind || "bind"}:${v.source}:${v.target}:${!!v.read_only}`)
      .sort();
    if (curVols.length !== origVols.length || curVols.some((val, i) => val !== origVols[i])) {
      return true;
    }

    return false;
  }, [isEdit, editTarget, image, command, network, ports, envVars, volumes]);

  // Sync state when dialog opens or editTarget changes
  useEffect(() => {
    if (!isOpen) return;

    let alive = true;
    api
      .getActiveEndpoint()
      .then((ep) => {
        if (alive) setIsLocalEngine(!ep || ep.kind === "local" || ep.id === "local");
      })
      .catch(() => {
        if (alive) setIsLocalEngine(true);
      });

    if (editTarget) {
      const d = editTarget.details;
      setImage(d.image || "");
      setName(d.name.replace(/^\//, "") || "");
      setRestartPolicy(
        d.restart_policy || d.limits?.restart_policy || "unless-stopped"
      );
      setMemoryMb(d.limits?.memory_mb || d.resources?.memory_mb || "");
      setCpus(d.limits?.cpus || d.resources?.cpus || "");

      // Ports from inspect
      if (d.port_mappings && d.port_mappings.length > 0) {
        setPorts(
          d.port_mappings.map((p) => ({
            // Empty means "all interfaces"; turning it into 127.0.0.1 made
            // a LAN-reachable service localhost-only after any edit.
            host_ip: p.host_ip ?? "",
            host_port: p.host_port || "",
            container_port: p.container_port || "",
            protocol: p.protocol || "tcp",
          }))
        );
      } else {
        setPorts([]);
      }

      // ENV pairs from inspect
      if (d.env_pairs && d.env_pairs.length > 0) {
        setEnvVars(d.env_pairs.map((e) => ({ key: e.key, value: e.value })));
      } else if (d.env && d.env.length > 0) {
        setEnvVars(
          d.env.map((line) => {
            const idx = line.indexOf("=");
            return idx !== -1
              ? { key: line.slice(0, idx), value: line.slice(idx + 1) }
              : { key: line, value: "" };
          })
        );
      } else {
        setEnvVars([]);
      }

      // Volume mounts
      if (d.volume_mounts && d.volume_mounts.length > 0) {
        setVolumes(
          d.volume_mounts.map((v) => ({
            kind: v.kind || "bind",
            source: v.source || "",
            target: v.target || "",
            read_only: !!v.read_only,
          }))
        );
      } else {
        setVolumes([]);
      }

      // Command & Network
      // `command_vec` is the container's CMD. `command` is Path+Args, i.e.
      // the entrypoint too — sent back as CMD it ran the entrypoint twice.
      setCommand(d.command_vec ? joinArgs(d.command_vec) : "");
      setNetwork(d.network || "");

      // Load existing gateway route if container has one
      initialGatewayRouteRef.current = null;
      const cName = d.name.replace(/^\//, "");
      api.listGatewayRoutes().then((routes) => {
        if (!alive) return;
        const found = routes.find((r) => r.container_name === cName) ?? null;
        initialGatewayRouteRef.current = found;
        if (found) {
          setEnableGateway(true);
          const dom = found.domain;
          if (dom.endsWith(".localhost")) {
            setGatewaySuffix(".localhost");
            setGatewaySubdomain(dom.replace(/\.localhost$/, ""));
          } else if (dom.endsWith(".local")) {
            setGatewaySuffix(".local");
            setGatewaySubdomain(dom.replace(/\.local$/, ""));
          } else if (dom.endsWith(".internal")) {
            setGatewaySuffix(".internal");
            setGatewaySubdomain(dom.replace(/\.internal$/, ""));
          } else if (dom.endsWith(".dev")) {
            setGatewaySuffix(".dev");
            setGatewaySubdomain(dom.replace(/\.dev$/, ""));
          } else {
            setGatewaySuffix("custom");
            setGatewaySubdomain(dom);
            setGatewayCustomSuffix("");
          }
          setGatewayPath(found.path || "");
          setGatewayStripPrefix(!!found.strip_prefix);
        } else {
          setEnableGateway(false);
          setGatewaySubdomain(cName.toLowerCase().replace(/[^a-z0-9-]/g, "-"));
          setGatewaySuffix(".localhost");
          setGatewayCustomSuffix("");
          setGatewayPath("");
          setGatewayStripPrefix(false);
        }
      }).catch((err) => {
        if (alive) toast.error(t("containers.wizard.loadRoutesFailed"), String(err));
      });

      // Default collapsed when opened
      setShowAdvanced(false);
    } else {
      // New container defaults
      initialGatewayRouteRef.current = null;
      setImage(initialImage);
      setName(containerNameFor(initialImage));
      setRestartPolicy("unless-stopped");
      setPorts([
        { host_ip: "127.0.0.1", host_port: "8080", container_port: "80" },
      ]);
      setEnvVars([]);
      setVolumes([]);
      setCommand("");
      setNetwork("");
      setMemoryMb("");
      setCpus("");
      setEnableGateway(false);
      setGatewaySubdomain("");
      setGatewaySuffix(".localhost");
      setGatewayCustomSuffix("");
      setGatewayPath("");
      setGatewayStripPrefix(false);
      setShowAdvanced(false);
    }
    return () => {
      alive = false;
    };
  }, [isOpen, editTarget, initialImage]);

  const validGatewayTcpPort = useMemo(
    () => firstValidTcpHostPort(ports),
    [ports]
  );

  const portWarnings = useMemo(() => {
    if (!isLocalEngine) return { hasEmptyHostPort: false, hasEphemeralHostPort: false };
    let hasEmptyHostPort = false;
    let hasEphemeralHostPort = false;
    for (const p of ports) {
      if ((p.container_port ?? "").trim() === "") continue;
      const hp = (p.host_port ?? "").trim();
      if (hp === "") hasEmptyHostPort = true;
      else if (portSpecHasEphemeral(hp)) hasEphemeralHostPort = true;
    }
    return { hasEmptyHostPort, hasEphemeralHostPort };
  }, [isLocalEngine, ports]);

  if (!isOpen) return null;

  const handleAddPort = () => {
    setPorts([
      ...ports,
      { host_ip: "127.0.0.1", container_port: "", host_port: "" },
    ]);
  };

  const handleRemovePort = (index: number) => {
    setPorts(ports.filter((_, i) => i !== index));
  };

  const handleAddEnv = () => {
    setEnvVars([...envVars, { key: "", value: "" }]);
  };

  const handleRemoveEnv = (index: number) => {
    setEnvVars(envVars.filter((_, i) => i !== index));
  };

  const handleAddVolume = () => {
    setVolumes([
      ...volumes,
      { kind: "bind", source: "", target: "", read_only: false },
    ]);
  };

  const handleRemoveVolume = (index: number) => {
    setVolumes(volumes.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!image.trim()) {
      toast.error(t("containers.wizard.validationError"), t("containers.wizard.imageRequired"));
      return;
    }

    const activePorts = ports.filter((p) => p.container_port.trim() !== "");
    const gatewayPort = firstValidTcpHostPort(activePorts);
    const cleanDomain = effectiveGatewayDomain.toLowerCase();
    const normGatewayPath = normalizeGatewayPath(gatewayPath);

    if (enableGateway) {
      if (!cleanDomain) {
        toast.error(
          t("containers.wizard.validationError"),
          t("containers.wizard.domainRequired")
        );
        return;
      }
      if (!gatewayPort) {
        toast.error(
          t("containers.wizard.validationError"),
          t("containers.wizard.gatewayPortRequired")
        );
        return;
      }
    }

    const finalContainerName = (
      name.trim() || (isEdit && editTarget ? editTarget.details.name : "")
    ).replace(/^\//, "");

    if (isEdit && editTarget && hasAdvancedChanged) {
      setConfirmingRecreate(true);
      try {
        const confirmed = await modal.showConfirm(
          t("containers.wizard.recreateConfirmBody", {
            name: finalContainerName || editTarget.id.slice(0, 12),
          }),
          t("containers.wizard.recreateConfirmTitle"),
          "warning"
        );
        if (!confirmed) return;
      } finally {
        setConfirmingRecreate(false);
      }
    }

    let renamedInPlace = false;
    try {
      setLoading(true);

      // Shell-style split: `nginx -g "daemon off;"` is three arguments.
      const parsedCommand = command.trim() ? splitArgs(command.trim()) : undefined;
      const retriesFromDetails =
        editTarget?.details.restart_max_retries ||
        editTarget?.details.limits?.restart_max_retries ||
        "";

      const config: RunConfig = {
        image: image.trim(),
        name: name.trim() || undefined,
        restart_policy: restartPolicy,
        restart_max_retries:
          isEdit && restartPolicy === "on-failure" && retriesFromDetails
            ? retriesFromDetails
            : undefined,
        command: parsedCommand,
        network: network.trim() || undefined,
        ports: activePorts,
        env: envVars.filter((e) => e.key.trim() !== ""),
        volumes: volumes.filter(
          (v) => v.source.trim() !== "" && v.target.trim() !== ""
        ),
        resources: {
          memory_mb: memoryMb.trim() || undefined,
          cpus: cpus.trim() || undefined,
        },
        ...(isEdit && editTarget
          ? {
              privileged: !!editTarget.details.privileged,
              tty: !!editTarget.details.tty,
              stdin_open: !!editTarget.details.stdin_open,
              auto_remove: !!editTarget.details.auto_remove,
              read_only_rootfs: !!editTarget.details.read_only_rootfs,
            }
          : {}),
      };

      if (isEdit && editTarget) {
        let activeContainerId = editTarget.id;
        const origName = editTarget.details.name.replace(/^\//, "");

        if (hasAdvancedChanged) {
          // Advanced parameters changed -> Recreate the container
          activeContainerId = await api.recreateContainer(editTarget.id, config);
          void primeContainerStore(true);
          toast.success(
            t("containers.wizard.recreatedTitle"),
            t("containers.wizard.recreatedDesc", { name: name.trim() || origName })
          );
        } else {
          // Only hot configurations changed -> In-place update without recreation
          if (name.trim() && name.trim() !== origName) {
            await api.renameContainer(editTarget.id, name.trim());
            renamedInPlace = true;
          }

          // Update resources & restart policy
          await api.updateContainerResources(editTarget.id, {
            memory_mb: memoryMb.trim() || undefined,
            cpus: cpus.trim() || undefined,
            restart_policy: restartPolicy,
            restart_max_retries:
              restartPolicy === "on-failure" && retriesFromDetails
                ? retriesFromDetails
                : undefined,
          });

          void primeContainerStore(true);
          toast.success(
            t("containers.wizard.savedTitle"),
            t("containers.wizard.savedDesc", { name: name.trim() || origName })
          );
        }

        // Sync gateway route only when changed
        const initialRoute = initialGatewayRouteRef.current;
        const newTarget = gatewayPort ? `127.0.0.1:${gatewayPort}` : "";
        const gatewayUnchanged =
          (!initialRoute && !enableGateway) ||
          (!!initialRoute &&
            enableGateway &&
            initialRoute.domain === cleanDomain &&
            initialRoute.target === newTarget &&
            (initialRoute.path || null) === normGatewayPath &&
            !!initialRoute.strip_prefix === gatewayStripPrefix &&
            (initialRoute.container_name ?? "") === finalContainerName);

        if (!gatewayUnchanged) {
          try {
            const routes = await api.listGatewayRoutes();
            let updated: GatewayRoute[];

            if (!enableGateway) {
              // Only remove the route this wizard loaded; preserve any other multi-path routes.
              updated = initialRoute
                ? routes.filter((r) => r.id !== initialRoute.id)
                : routes;
            } else if (initialRoute) {
              // Update matched route by id and keep any sibling multi-path routes.
              const foundIdx = routes.findIndex((r) => r.id === initialRoute.id);
              const nextRoute: GatewayRoute = {
                ...initialRoute,
                domain: cleanDomain,
                target: newTarget,
                path: normGatewayPath,
                strip_prefix: gatewayStripPrefix,
                container_name: finalContainerName,
                enabled: true,
              };
              updated = routes
                .filter(
                  (r) =>
                    r.id === initialRoute.id ||
                    !(r.domain === cleanDomain && (r.path || null) === normGatewayPath)
                )
                .map((r) => {
                  if (r.id === initialRoute.id) return nextRoute;
                  if (
                    origName &&
                    r.container_name === origName &&
                    finalContainerName !== origName
                  ) {
                    return { ...r, container_name: finalContainerName };
                  }
                  return r;
                });
              if (foundIdx === -1) {
                updated.push(nextRoute);
              }
            } else {
              const routeId = `route-${Date.now()}`;
              updated = routes.filter(
                (r) => !(r.domain === cleanDomain && (r.path || null) === normGatewayPath)
              );
              updated.push({
                id: routeId,
                domain: cleanDomain,
                target: newTarget,
                path: normGatewayPath,
                strip_prefix: gatewayStripPrefix,
                container_name: finalContainerName,
                group_name: null,
                enabled: true,
                auto_detected: true,
              });
            }

            await api.saveGatewayRoutes(updated);
            setGatewayRoutes(updated);
          } catch (gErr) {
            toast.error(t("containers.wizard.routeUpdateFailed"), String(gErr));
          }
        }

        onSuccess(activeContainerId);
      } else {
        // Run fresh container
        const newId = await api.runContainer(config);
        const effectiveName = finalContainerName || newId.slice(0, 12);
        toast.success(
          t("containers.wizard.launchedTitle"),
          t("containers.wizard.launchedDesc", { name: effectiveName })
        );

        // Sync gateway route if configured
        if (enableGateway && cleanDomain && gatewayPort) {
          try {
            const routes = await api.listGatewayRoutes();
            const routeId = `route-${Date.now()}`;
            const target = `127.0.0.1:${gatewayPort}`;
            const updated = routes.filter(
              (r) => !(r.domain === cleanDomain && (r.path || null) === normGatewayPath)
            );
            updated.push({
              id: routeId,
              domain: cleanDomain,
              target,
              path: normGatewayPath,
              strip_prefix: gatewayStripPrefix,
              container_name: effectiveName,
              group_name: null,
              enabled: true,
              auto_detected: true,
            });
            await api.saveGatewayRoutes(updated);
            setGatewayRoutes(updated);
          } catch (gErr) {
            toast.error(t("containers.wizard.routeCreateFailed"), String(gErr));
          }
        }

        onSuccess(newId);
      }
      onClose();
    } catch (err) {
      if (renamedInPlace) {
        void primeContainerStore(true);
      }
      toast.error(
        isEdit ? t("containers.wizard.recreateFailed") : t("containers.wizard.runFailed"),
        String(err)
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalShell
      open={isOpen}
      onClose={onClose}
      busy={loading || confirmingRecreate}
      zIndexClass="z-[60]"
      ariaLabel={isEdit ? t("containers.wizard.editAria") : t("containers.wizard.runAria")}
      className="w-full max-w-2xl bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
    >
      {/* Header */}
      <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3">
          <div
            className={`w-8 h-8 rounded-none flex items-center justify-center border ${
              isEdit
                ? "bg-amber-600/20 text-amber-400 border-amber-500/30"
                : "bg-blue-600/20 text-blue-400 border-blue-500/30"
            }`}
          >
            {isEdit ? (
              <RotateCw className="w-4 h-4" />
            ) : (
              <Box className="w-4 h-4" />
            )}
          </div>
          <div>
            <h3 className="font-semibold text-white">
              {isEdit
                ? t("containers.wizard.editTitle", {
                    name: editTarget.details.name.replace(/^\//, ""),
                  })
                : t("containers.wizard.runTitle")}
            </h3>
            {isEdit && (
              <p className="text-[11px] text-zinc-400">
                {t("containers.wizard.editSubtitle")}
              </p>
            )}
          </div>
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} disabled={loading} title={t("common.app.close")}>
          <X className="w-5 h-5" />
        </Button>
      </div>

          {/* Form */}
          <form
            onSubmit={handleSubmit}
            className="flex-1 overflow-y-auto p-6 space-y-6"
          >
            {/* Section 1: Standard & Resource Settings */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-zinc-300 uppercase tracking-wider flex items-center gap-2">
                  <span>{t("containers.wizard.generalResources")}</span>
                </h4>
              </div>

              {/* Image & Name */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                    {t("containers.wizard.dockerImageLabel")}
                  </label>
                  <input
                    type="text"
                    placeholder={t("containers.wizard.dockerImagePlaceholder")}
                    value={image}
                    onChange={(e) => setImage(e.target.value)}
                    required
                    className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 transition-colors"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                    {t("containers.wizard.containerNameLabel")}
                  </label>
                  <input
                    type="text"
                    placeholder={t("containers.wizard.containerNamePlaceholder")}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500 transition-colors"
                  />
                </div>
              </div>

              {/* Resource Limits & Restart Policy */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                    {t("containers.wizard.restartPolicyLabel")}
                  </label>
                  <select
                    value={restartPolicy}
                    onChange={(e) => setRestartPolicy(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white dark:text-white dark:bg-zinc-900 focus:outline-none focus:border-blue-500 cursor-pointer [&>option]:bg-zinc-900 [&>option]:text-white"
                  >
                    <option value="unless-stopped" className="bg-zinc-900 text-white">
                      {t("containers.wizard.restart.unlessStopped")}
                    </option>
                    <option value="always" className="bg-zinc-900 text-white">
                      {t("containers.wizard.restart.always")}
                    </option>
                    <option value="on-failure" className="bg-zinc-900 text-white">
                      {t("containers.wizard.restart.onFailure")}
                    </option>
                    <option value="no" className="bg-zinc-900 text-white">
                      {t("containers.wizard.restart.no")}
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                    {t("containers.wizard.memoryLimitLabel")}
                  </label>
                  <input
                    type="number"
                    placeholder={t("containers.wizard.memoryLimitPlaceholder")}
                    value={memoryMb}
                    onChange={(e) => setMemoryMb(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                    {t("containers.wizard.cpuLimitLabel")}
                  </label>
                  <input
                    type="text"
                    placeholder={t("containers.wizard.cpuLimitPlaceholder")}
                    value={cpus}
                    onChange={(e) => setCpus(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              {/* HTTPS Gateway Virtual Domain (Always accessible, no recreate required) */}
              <div className="p-4 rounded-xl border border-violet-500/30 bg-violet-500/5 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableGateway}
                      onChange={(e) => {
                        setEnableGateway(e.target.checked);
                        if (e.target.checked && !gatewaySubdomain) {
                          const safe = (name || "app").toLowerCase().replace(/[^a-z0-9-]/g, "-");
                          setGatewaySubdomain(safe);
                        }
                      }}
                      className="rounded border-zinc-700 text-violet-600 focus:ring-violet-500 w-4 h-4"
                    />
                    <span className="text-xs font-semibold text-violet-300 uppercase tracking-wider flex items-center gap-1.5">
                      <Globe className="w-3.5 h-3.5 text-violet-400" />
                      {t("containers.wizard.gatewayRouteTitle")}
                    </span>
                  </label>
                  <span className="text-[10px] font-mono text-violet-400 bg-violet-500/10 border border-violet-500/20 px-2 py-0.5 rounded">
                    {t("containers.wizard.caddyNative")}
                  </span>
                </div>

                {enableGateway && (
                  <div className="space-y-3 pt-2 border-t border-violet-500/20">
                    <div className="space-y-1.5">
                      <label className="text-[11px] font-medium text-zinc-300 block">
                        {t("containers.wizard.virtualDomainLabel")}
                      </label>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 relative">
                          <input
                            type="text"
                            value={gatewaySubdomain}
                            onChange={(e) => setGatewaySubdomain(e.target.value)}
                            placeholder={t("containers.wizard.subdomainPlaceholder")}
                            className="w-full h-8 px-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs text-white font-mono focus:border-violet-500 focus:outline-none"
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          {[".localhost", ".local", ".internal", ".dev"].map((suff) => (
                            <button
                              key={suff}
                              type="button"
                              onClick={() => setGatewaySuffix(suff)}
                              className={`px-2 py-1 rounded text-xs font-mono transition-colors border ${
                                gatewaySuffix === suff
                                  ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                                  : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                              }`}
                            >
                              {suff}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => setGatewaySuffix("custom")}
                            className={`px-2 py-1 rounded text-xs font-mono transition-colors border ${
                              gatewaySuffix === "custom"
                                ? "bg-violet-600/25 border-violet-500/60 text-violet-300 font-semibold"
                                : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                            }`}
                          >
                            {t("containers.wizard.suffixCustom")}
                          </button>
                        </div>
                      </div>

                      {gatewaySuffix === "custom" && (
                        <div className="flex items-center gap-2 pt-1">
                          <span className="text-[11px] text-zinc-400">
                            {t("containers.wizard.customSuffixLabel")}
                          </span>
                          <input
                            type="text"
                            placeholder={t("containers.wizard.customSuffixPlaceholder")}
                            value={gatewayCustomSuffix}
                            onChange={(e) => setGatewayCustomSuffix(e.target.value)}
                            className="flex-1 h-7 px-2 rounded bg-zinc-900 border border-zinc-700 text-xs text-white font-mono focus:border-violet-500 focus:outline-none"
                          />
                        </div>
                      )}

                      <p className="text-[10px] text-zinc-500">
                        {gatewaySuffix === ".localhost"
                          ? t("containers.wizard.localhostHint")
                          : t("containers.wizard.customDomainHint")}
                      </p>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="text-[11px] font-medium text-zinc-300 block mb-1">
                          {t("containers.wizard.pathPrefixLabel")}
                        </label>
                        <input
                          type="text"
                          value={gatewayPath}
                          onChange={(e) => setGatewayPath(e.target.value)}
                          placeholder="/api"
                          className="w-full h-8 px-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-xs text-white font-mono focus:border-violet-500 focus:outline-none"
                        />
                      </div>

                      <div className="flex flex-col justify-end">
                        <label className="flex items-center gap-2 p-1.5 rounded-lg bg-zinc-900/60 border border-zinc-800 cursor-pointer text-xs text-zinc-300 h-8">
                          <input
                            type="checkbox"
                            checked={gatewayStripPrefix}
                            onChange={(e) => setGatewayStripPrefix(e.target.checked)}
                            className="rounded border-zinc-700 text-violet-600 focus:ring-violet-500 w-3.5 h-3.5"
                          />
                          <span className="text-[11px]">{t("containers.wizard.stripPrefixLabel")}</span>
                        </label>
                      </div>
                    </div>

                    {effectiveGatewayDomain && validGatewayTcpPort && (
                      <div className="p-2 rounded bg-violet-500/10 border border-violet-500/20 flex items-center justify-between text-[11px] font-mono text-violet-300">
                        <span>https://{effectiveGatewayDomain}{normalizeGatewayPath(gatewayPath) || ""} &rarr; 127.0.0.1:{validGatewayTcpPort}</span>
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      </div>
                    )}
                    {!validGatewayTcpPort && (
                      <div className="p-2 rounded bg-amber-500/10 border border-amber-500/30 flex items-center gap-2 text-[11px] text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{t("containers.wizard.gatewayPortWarning")}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Section 2: Recreate Parameters (Ports, ENV, Volumes, Network, Command) */}
            <div className="pt-4 border-t border-zinc-800/80 space-y-4">
              <div
                className="flex items-center justify-between cursor-pointer select-none"
                onClick={() => setShowAdvanced(!showAdvanced)}
              >
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-semibold text-amber-300 uppercase tracking-wider flex items-center gap-2">
                    <span>
                      {isEdit
                        ? t("containers.wizard.advancedEditTitle")
                        : t("containers.wizard.advancedTitle")}
                    </span>
                  </h4>
                  {isEdit && (
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded-none bg-amber-500/10 text-amber-400 border border-amber-500/20">
                      {t("containers.wizard.recreateBadge")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="text-zinc-400 hover:text-white p-1 rounded-md"
                >
                  {showAdvanced ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </button>
              </div>

              {showAdvanced && (
                <div className="space-y-6 pt-2">
                  {/* Informational note for edit & recreate */}
                  {isEdit && (
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      {t("containers.wizard.advancedEditHint")}
                    </p>
                  )}

                  {/* Port Forwarding */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                        {t("containers.wizard.portForwardingLabel")}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleAddPort}
                        className="text-xs text-blue-400 gap-1 h-7"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        {t("containers.wizard.addPort")}
                      </Button>
                    </div>

                    <div className="space-y-2">
                      {ports.map((p, idx) => (
                        <div key={idx} className="flex items-center gap-3">
                          <input
                            type="text"
                            placeholder={t("containers.wizard.hostIpPlaceholder")}
                            title={t("containers.wizard.hostIpTitle")}
                            aria-label={t("containers.wizard.hostIpAria")}
                            value={p.host_ip ?? ""}
                            onChange={(e) => {
                              const copy = [...ports];
                              copy[idx].host_ip = e.target.value;
                              setPorts(copy);
                            }}
                            className="w-28 shrink-0 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                          />
                          <input
                            type="text"
                            placeholder={t("containers.wizard.hostPortPlaceholder")}
                            value={p.host_port}
                            onChange={(e) => {
                              const copy = [...ports];
                              copy[idx].host_port = e.target.value;
                              setPorts(copy);
                            }}
                            className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                          />
                          <ArrowRight className="w-4 h-4 text-zinc-600 shrink-0" />
                          <input
                            type="text"
                            placeholder={t("containers.wizard.containerPortPlaceholder")}
                            value={p.container_port}
                            onChange={(e) => {
                              const copy = [...ports];
                              copy[idx].container_port = e.target.value;
                              setPorts(copy);
                            }}
                            className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => handleRemovePort(idx)}
                            title={t("containers.wizard.removePortTitle")}
                            className="text-zinc-500 hover:text-rose-400 h-9 w-9 shrink-0"
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      ))}
                      {ports.length === 0 && (
                        <span className="text-xs text-zinc-600 block italic">
                          {t("containers.wizard.noPortsExposed")}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] leading-relaxed text-zinc-500 mt-2">
                      <span className="font-mono">127.0.0.1</span>{" "}
                      {t("containers.wizard.portBindHintStart")}{" "}
                      <span className="font-mono">0.0.0.0</span>{" "}
                      {t("containers.wizard.portBindHintEnd")}
                    </p>
                    {portWarnings.hasEmptyHostPort && (
                      <p className="mt-2 flex items-start gap-1.5 text-[11px] text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{t("containers.wizard.emptyHostPortWarning")}</span>
                      </p>
                    )}
                    {portWarnings.hasEphemeralHostPort && (
                      <p className="mt-1.5 flex items-start gap-1.5 text-[11px] text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{t("containers.wizard.ephemeralHostPortWarning")}</span>
                      </p>
                    )}
                  </div>



                  {/* Environment Variables */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                        {t("containers.wizard.envVarsLabel")}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleAddEnv}
                        className="text-xs text-blue-400 gap-1 h-7"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        {t("containers.wizard.addEnv")}
                      </Button>
                    </div>

                    <div className="space-y-2">
                      {envVars.map((env, idx) => (
                        <div key={idx} className="flex items-center gap-3">
                          <input
                            type="text"
                            placeholder={t("containers.wizard.envKeyPlaceholder")}
                            value={env.key}
                            onChange={(e) => {
                              const copy = [...envVars];
                              copy[idx].key = e.target.value;
                              setEnvVars(copy);
                            }}
                            className="flex-1 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                          />
                          <span className="text-zinc-600">=</span>
                          <input
                            type="text"
                            placeholder={t("containers.wizard.envValuePlaceholder")}
                            value={env.value}
                            onChange={(e) => {
                              const copy = [...envVars];
                              copy[idx].value = e.target.value;
                              setEnvVars(copy);
                            }}
                            className="flex-1 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => handleRemoveEnv(idx)}
                            title={t("containers.wizard.removeEnvTitle")}
                            className="text-zinc-500 hover:text-rose-400 h-9 w-9 shrink-0"
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      ))}
                      {envVars.length === 0 && (
                        <span className="text-xs text-zinc-600 block italic">
                          {t("containers.wizard.noEnvVars")}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Volume Mounts */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
                        {t("containers.wizard.volumeMountsLabel")}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleAddVolume}
                        className="text-xs text-blue-400 gap-1 h-7"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        {t("containers.wizard.addMount")}
                      </Button>
                    </div>

                    <div className="space-y-2">
                      {volumes.map((vol, idx) => (
                        <div key={idx} className="flex items-center gap-3">
                          <select
                            value={vol.kind}
                            onChange={(e) => {
                              const copy = [...volumes];
                              copy[idx].kind = e.target.value as "bind" | "volume";
                              setVolumes(copy);
                            }}
                            className="w-24 shrink-0 h-9 px-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                          >
                            <option value="bind">{t("containers.wizard.mountTypeBind")}</option>
                            <option value="volume">{t("containers.wizard.mountTypeVolume")}</option>
                          </select>
                          <input
                            type="text"
                            placeholder={t("containers.wizard.mountSourcePlaceholder")}
                            value={vol.source}
                            onChange={(e) => {
                              const copy = [...volumes];
                              copy[idx].source = e.target.value;
                              setVolumes(copy);
                            }}
                            className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                          />
                          <ArrowRight className="w-4 h-4 text-zinc-600 shrink-0" />
                          <input
                            type="text"
                            placeholder={t("containers.wizard.mountTargetPlaceholder")}
                            value={vol.target}
                            onChange={(e) => {
                              const copy = [...volumes];
                              copy[idx].target = e.target.value;
                              setVolumes(copy);
                            }}
                            className="flex-1 min-w-0 h-9 px-3 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                          />
                          <label
                            className="flex items-center gap-1.5 text-xs text-zinc-400 cursor-pointer"
                            title={t("containers.wizard.readOnlyTitle")}
                          >
                            <input
                              type="checkbox"
                              checked={vol.read_only}
                              onChange={(e) => {
                                const copy = [...volumes];
                                copy[idx].read_only = e.target.checked;
                                setVolumes(copy);
                              }}
                              className="rounded border-zinc-700 bg-zinc-900 text-blue-500 focus:ring-0"
                            />
                            <span className="text-[11px]">{t("containers.wizard.readOnlyShort")}</span>
                          </label>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => handleRemoveVolume(idx)}
                            title={t("containers.wizard.removeMountTitle")}
                            className="text-zinc-500 hover:text-rose-400 h-9 w-9 shrink-0"
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      ))}
                      {volumes.length === 0 && (
                        <span className="text-xs text-zinc-600 block italic">
                          {t("containers.wizard.noVolumesMounted")}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Command & Network */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                        {t("containers.wizard.commandOverrideLabel")}
                      </label>
                      <input
                        type="text"
                        placeholder={t("containers.wizard.commandOverridePlaceholder")}
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
                        {t("containers.wizard.networkLabel")}
                      </label>
                      <input
                        type="text"
                        placeholder={t("containers.wizard.networkPlaceholder")}
                        value={network}
                        onChange={(e) => setNetwork(e.target.value)}
                        className="w-full h-10 px-3 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Footer Buttons */}
            <div className="pt-4 border-t border-zinc-800 flex items-center justify-end gap-3">
              <Button type="button" variant="ghost" onClick={onClose}>
                {t("common.app.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                isLoading={loading}
                className={
                  isEdit
                    ? hasAdvancedChanged
                      ? "bg-amber-600 hover:bg-amber-500 text-white"
                      : "bg-blue-600 hover:bg-blue-500 text-white"
                    : ""
                }
              >
                {isEdit
                  ? hasAdvancedChanged
                    ? t("containers.wizard.submitRecreate")
                    : t("containers.wizard.submitSave")
                  : t("containers.wizard.submitRun")}
              </Button>
            </div>
          </form>
    </ModalShell>
  );
};
