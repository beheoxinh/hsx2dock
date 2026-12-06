import { useModal } from "../components/ui/ModalContext";
import { useToast } from "../components/ui/Toast";
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../i18n";
import { motion, AnimatePresence } from "framer-motion";
import { Network, Plus, Trash2, Search, X } from "lucide-react";
import { Card } from "../components/ui/Card";
import { SkeletonList } from "../components/ui/Skeleton";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { api } from "../lib/api";
import { truncateId } from "../lib/utils";
import type { NetworkItem, DaemonState } from "../types";
import { EngineGate } from "../components/ui/EngineGate";
import { useProgressiveList } from "../hooks/useProgressiveList";
import { useListSort } from "../hooks/useListSort";
import { SortControl } from "../components/ui/SortControl";
import { sortItems } from "../lib/listSort";

const NETWORK_SORT_KEYS = ["name", "driver", "subnet"] as const;
const NETWORK_SORT_GETTERS = {
  name: (n: NetworkItem) => n.name,
  driver: (n: NetworkItem) => n.driver,
  subnet: (n: NetworkItem) => n.subnet,
};

interface NetworksPageProps {
  refreshKey?: number;
  /** Engine state — the page renders an EngineGate panel unless Running. */
  daemonState?: DaemonState;
}

export const NetworksPage: React.FC<NetworksPageProps> = ({
  refreshKey,
  daemonState = "Running",
}) => {
  const { t } = useTranslation();
  const modal = useModal();
  const toast = useToast();
  const networkSortOptions = useMemo(
    () => [
      { key: "name" as const, label: t("networks.sort.name") },
      { key: "driver" as const, label: t("networks.sort.driver") },
      { key: "subnet" as const, label: t("networks.sort.subnet") },
    ],
    [t]
  );
  const [networks, setNetworks] = useState<NetworkItem[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState("");
  const [driver, setDriver] = useState("bridge");
  const [subnet, setSubnet] = useState("");
  const [gateway, setGateway] = useState("");
  const [internal, setInternal] = useState(false);
  const [attachable, setAttachable] = useState(true);
  const [creating, setCreating] = useState(false);

  const loadNetworks = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const list = await api.listNetworks();
      setNetworks(list);
    } catch (e) {
      const msg = String(e);
      setLoadError(msg);
      toast.error(t("networks.loadError.toastTitle"), msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadNetworks();
  }, [refreshKey]);

  const resetForm = () => {
    setName("");
    setDriver("bridge");
    setSubnet("");
    setGateway("");
    setInternal(false);
    setAttachable(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (gateway.trim() && !subnet.trim()) {
      toast.error(
        t("networks.validation.title"),
        t("networks.validation.subnetRequired")
      );
      return;
    }

    try {
      setCreating(true);
      await api.createNetwork(
        name.trim(),
        driver,
        subnet.trim() || undefined,
        gateway.trim() || undefined,
        internal,
        attachable
      );
      setModalOpen(false);
      resetForm();
      await loadNetworks();
    } catch (err) {
      toast.error(t("networks.create.failedTitle"), String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRemove = async (id: string, netName: string) => {
    const confirmed = await modal.showConfirm(
      t("networks.remove.confirmBody", { name: netName }),
      t("networks.remove.confirmTitle"),
      "danger"
    );
    if (!confirmed) return;
    try {
      await api.removeNetwork(id);
      await loadNetworks();
    } catch (err) {
      toast.error(t("networks.remove.failedTitle"), String(err));
    }
  };

  const handlePrune = async () => {
    const confirmed = await modal.showConfirm(
      t("networks.prune.confirmBody"),
      t("networks.prune.confirmTitle"),
      "warning"
    );
    if (!confirmed) return;
    try {
      const pruned = await api.pruneNetworks();
      toast.success(t("networks.prune.doneTitle"), t("networks.prune.doneBody", { count: pruned }));
      await loadNetworks();
    } catch (err) {
      toast.error(t("networks.prune.errorTitle"), String(err));
    }
  };

  // Kind networks and protected cluster topologies are managed via the Kubernetes tab.
  // Hide them from the user's networks list.
  const [sort, setSort] = useListSort("networks", NETWORK_SORT_KEYS, { key: "name", dir: "asc" });
  const filteredNetworks = sortItems(
    networks.filter(
      (n) =>
        !n.protected &&
        n.name !== "kind" &&
        n.name.toLowerCase().includes(search.toLowerCase())
    ),
    NETWORK_SORT_GETTERS,
    sort,
    (n) => n.name
  );

  // Engine off → designed feature panel instead of fetch errors.
  const progressive = useProgressiveList(filteredNetworks, `${search}|${sort.key}|${sort.dir}`);

  if (daemonState !== "Running") {
    return (
      <EngineGate state={daemonState} resource="networks">
        {null}
      </EngineGate>
    );
  }

  return (
    <div className="p-8 space-y-6 max-w-7xl mx-auto h-full flex flex-col">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">{t("networks.title")}</h2>
          <p className="text-sm text-zinc-400 mt-1">
            {t("networks.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative w-64">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              placeholder={t("networks.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-9 pl-9 pr-4 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-blue-500"
            />
          </div>

          <SortControl value={sort} options={networkSortOptions} onChange={setSort} label={t("networks.sort.label")} />

          <Button variant="outline" size="sm" onClick={handlePrune} className="gap-2">
            <Trash2 className="w-4 h-4 text-rose-400" />
            <span>{t("networks.prune.button")}</span>
          </Button>

          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              resetForm();
              setModalOpen(true);
            }}
            className="gap-2"
          >
            <Plus className="w-4 h-4" />
            <span>{t("networks.create.button")}</span>
          </Button>
        </div>
      </div>

      {/* Networks List */}
      <div className="flex-1 overflow-y-auto space-y-3 pb-8">
        {loading && networks.length === 0 && <SkeletonList rows={4} actions={3} />}
        {loadError && (
          <div className="p-4 border border-rose-500/30 bg-rose-500/10 rounded-none flex items-center justify-between gap-3 text-xs text-rose-300">
            <span className="truncate">{t("networks.loadError.inline", { error: loadError })}</span>
            <Button variant="outline" size="sm" onClick={loadNetworks} className="shrink-0">
              {t("common.app.retry")}
            </Button>
          </div>
        )}
        <AnimatePresence>
          {progressive.visible.map((net) => {
            const isDefault = ["bridge", "host", "none"].includes(net.name);

            return (
              <motion.div
                key={net.id}
                layout={progressive.animate}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.98 }}
              >
                <Card className="rounded-none flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 hover:border-zinc-700/80 transition-all">
                  <div className="flex items-start gap-4">
                    <div className="w-10 h-10 rounded-none bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400 shrink-0">
                      <Network className="w-5 h-5" />
                    </div>

                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-white tracking-tight text-sm">
                          {net.name}
                        </span>
                        <span className="px-2 py-0.5 rounded-none text-[11px] bg-zinc-800 text-zinc-400 font-mono">
                          {net.driver}
                        </span>
                        {net.protected && (
                          <span className="px-1.5 py-0.5 rounded-none text-[10px] bg-sky-500/10 text-sky-300 border border-sky-500/30">
                            {t("networks.badge.kind")}
                          </span>
                        )}
                        {isDefault && (
                          <span className="px-1.5 py-0.5 rounded-none text-[10px] bg-zinc-800/80 text-zinc-500">
                            {t("networks.badge.system")}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-zinc-400 mt-1 font-mono">
                        <span>{truncateId(net.id)}</span>
                        {net.subnet && (
                          <>
                            <span>•</span>
                            <span>{t("networks.subnetPrefix", { subnet: net.subnet })}</span>
                          </>
                        )}
                        {net.gateway && (
                          <>
                            <span>•</span>
                            <span>{t("networks.gatewayPrefix", { gateway: net.gateway })}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {!isDefault && !net.protected && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => handleRemove(net.id, net.name)}
                      title={t("networks.actions.removeTooltip")}
                      className="text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  )}
                </Card>
              </motion.div>
            );
          })}
        </AnimatePresence>
        {progressive.hasMore && <div ref={progressive.sentinelRef} className="h-8" aria-hidden="true" />}

        {!loading && !loadError && filteredNetworks.length === 0 && (
          <div className="py-16 text-center text-zinc-400">
            <Network className="w-10 h-10 mx-auto text-zinc-400 mb-3" />
            <p className="font-medium text-white">{t("networks.empty.title")}</p>
          </div>
        )}
      </div>

      {/* Create Modal */}
      <ModalShell
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        busy={creating}
        ariaLabel={t("networks.createModal.title")}
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-lg text-white">{t("networks.createModal.title")}</h3>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setModalOpen(false)}
            disabled={creating}
            title={t("common.app.close")}
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("networks.createModal.nameLabel")}
            </label>
            <input
              type="text"
              placeholder={t("networks.createModal.namePlaceholder")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("networks.createModal.driverLabel")}
            </label>
            <select
              value={driver}
              onChange={(e) => setDriver(e.target.value)}
              className="w-full h-10 px-3 rounded-none bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-blue-500 cursor-pointer"
            >
              <option value="bridge" className="bg-zinc-900 text-white">{t("networks.createModal.driverBridge")}</option>
              <option value="macvlan" className="bg-zinc-900 text-white">{t("networks.createModal.driverMacvlan")}</option>
              <option value="ipvlan" className="bg-zinc-900 text-white">{t("networks.createModal.driverIpvlan")}</option>
              <option value="overlay" className="bg-zinc-900 text-white">{t("networks.createModal.driverOverlay")}</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("networks.createModal.subnetLabel")}
            </label>
            <input
              type="text"
              placeholder={t("networks.createModal.subnetPlaceholder")}
              value={subnet}
              onChange={(e) => setSubnet(e.target.value)}
              className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-1.5">
              {t("networks.createModal.gatewayLabel")}
            </label>
            <input
              type="text"
              placeholder={t("networks.createModal.gatewayPlaceholder")}
              value={gateway}
              onChange={(e) => setGateway(e.target.value)}
              className="w-full h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
            {gateway.trim() && !subnet.trim() && (
              <p className="text-[11px] text-amber-400 mt-1">
                {t("networks.createModal.gatewayHint")}
              </p>
            )}
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={internal}
                onChange={(e) => setInternal(e.target.checked)}
                className="rounded-none border-zinc-700 bg-zinc-900"
              />
              <span>{t("networks.createModal.internal")}</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={attachable}
                onChange={(e) => setAttachable(e.target.checked)}
                className="rounded-none border-zinc-700 bg-zinc-900"
              />
              <span>{t("networks.createModal.attachable")}</span>
            </label>
          </div>

          <div className="pt-2 flex justify-end gap-3">
            <Button type="button" variant="ghost" onClick={() => setModalOpen(false)} disabled={creating}>
              {t("common.app.cancel")}
            </Button>
            <Button type="submit" variant="primary" isLoading={creating}>
              {t("common.app.create")}
            </Button>
          </div>
        </form>
      </ModalShell>
    </div>
  );
};
