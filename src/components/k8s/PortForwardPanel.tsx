import React, { useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, Square } from "lucide-react";
import { Button } from "../ui/Button";
import { Skeleton } from "../ui/Skeleton";
import { StatusBadge } from "../ui/StatusBadge";
import { useToast } from "../ui/Toast";
import { useModal, type ModalChoice } from "../ui/ModalContext";
import { api, openExternalUrl } from "../../lib/api";
import type { PortForwardInfo } from "../../types";
import { forwardStatusTone } from "../../lib/portForward";
import { useTranslation, type TranslationKey } from "../../i18n";

const POLL_MS = 5000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const FORWARD_STATUS_KEYS: Record<string, TranslationKey> = {
  active: "kubernetes.portForward.status.active",
  reconnecting: "kubernetes.portForward.status.reconnecting",
  starting: "kubernetes.portForward.status.starting",
  error: "kubernetes.portForward.status.error",
  stopped: "kubernetes.portForward.status.stopped",
};

/** Lists the port-forwards of one cluster, with copy, open and stop actions. */
export const PortForwardPanel: React.FC<{ cluster: string; refreshKey?: number; active?: boolean }> = ({
  cluster,
  refreshKey,
  active = true,
}) => {
  const { t } = useTranslation();
  const toast = useToast();
  const modal = useModal();
  const [items, setItems] = useState<PortForwardInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  // One list request at a time. A refresh requested while one is in flight
  // runs again once it settles, so an action's result is never skipped.
  const inFlight = useRef(false);
  const rerun = useRef(false);
  const lastLoadedAt = useRef(0);
  const skippedWhileHidden = useRef(false);
  const activeCluster = useRef(cluster);
  useEffect(() => {
    activeCluster.current = cluster;
  }, [cluster]);

  const load = useCallback(async () => {
    if (inFlight.current) {
      rerun.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        rerun.current = false;
        const target = cluster;
        try {
          const list = await api.listPortForwards(target);
          lastLoadedAt.current = Date.now();
          skippedWhileHidden.current = false;
          if (activeCluster.current === target) {
            setItems(list);
            setError(null);
          }
        } catch (e) {
          if (activeCluster.current === target) setError(errorText(e));
        }
      } while (rerun.current);
    } finally {
      inFlight.current = false;
    }
  }, [cluster]);

  // First load for this cluster, then poll while active and visible.
  useEffect(() => {
    setItems(null);
    setError(null);
    lastLoadedAt.current = 0;
    skippedWhileHidden.current = false;
    if (!active) return;

    if (document.visibilityState === "hidden") {
      skippedWhileHidden.current = true;
    } else {
      void load();
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") {
        skippedWhileHidden.current = true;
        return;
      }
      void load();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (skippedWhileHidden.current || Date.now() - lastLoadedAt.current >= POLL_MS) {
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, active]);

  const prevRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === prevRefreshKey.current) return;
    prevRefreshKey.current = refreshKey;
    if (active && refreshKey) void load();
  }, [refreshKey, load, active]);

  const copyUrl = async (info: PortForwardInfo) => {
    try {
      await navigator.clipboard.writeText(info.url);
      toast.success(t("kubernetes.portForward.panel.urlCopied"), info.url);
    } catch (e) {
      toast.error(t("kubernetes.page.copyFailed"), errorText(e));
    }
  };

  const openUrl = async (info: PortForwardInfo) => {
    try {
      await openExternalUrl(info.url);
    } catch (e) {
      toast.error(t("kubernetes.portForward.panel.openFailed"), errorText(e));
    }
  };

  const stop = async (info: PortForwardInfo) => {
    const target = `${info.kind}/${info.namespace}/${info.name}:${info.remotePort}`;
    const choices: ModalChoice[] = [
      {
        value: "stop",
        label: t("kubernetes.portForward.panel.stopChoiceStop"),
        hint: info.autoStart
          ? t("kubernetes.portForward.panel.stopHintAuto")
          : t("kubernetes.portForward.panel.stopHintOnce"),
      },
    ];
    if (info.autoStart) {
      choices.push({
        value: "forget",
        label: t("kubernetes.portForward.panel.stopChoiceForget"),
        variant: "danger",
        hint: t("kubernetes.portForward.panel.forgetHint"),
      });
    }
    const choice = await modal.showChoice(
      t("kubernetes.portForward.panel.stopConfirmMsg", { target }),
      choices,
      t("kubernetes.portForward.panel.stopConfirmTitle"),
      "warning"
    );
    if (choice !== "stop" && choice !== "forget") return;

    setStoppingId(info.id);
    try {
      await api.stopPortForward(info.id, choice === "forget");
      toast.info(
        choice === "forget"
          ? t("kubernetes.portForward.panel.stoppedForgottenToast")
          : t("kubernetes.portForward.panel.stoppedToast")
      );
    } catch (e) {
      toast.error(t("kubernetes.portForward.panel.stopFailed"), errorText(e));
    } finally {
      setStoppingId(null);
      await load();
    }
  };

  const loading = items === null && error === null;

  return (
    <section className="space-y-3" aria-label={t("kubernetes.portForward.panel.title")}>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-white">{t("kubernetes.portForward.panel.title")}</h3>
        {items && (
          <span className="text-xs text-zinc-500">
            {items.length === 1
              ? t("kubernetes.portForward.panel.countOne")
              : t("kubernetes.portForward.panel.countMany", { count: items.length })}
          </span>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-none border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300 break-words"
        >
          {error}
        </div>
      )}

      {loading && (
        <div className="rounded-none border border-zinc-800 bg-zinc-900/60 divide-y divide-zinc-800" aria-hidden="true">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton className="h-5 w-20 rounded-none" />
              <div className="min-w-0 flex-1 space-y-2">
                <Skeleton className="h-3 w-2/5 rounded-none" />
                <Skeleton className="h-2.5 w-3/5 rounded-none" />
              </div>
            </div>
          ))}
        </div>
      )}

      {items && items.length === 0 && (
        <div className="rounded-none border border-zinc-800 bg-zinc-900/60 px-4 py-6 text-center text-sm text-zinc-500">
          {t("kubernetes.portForward.panel.empty")}
        </div>
      )}

      {items && items.length > 0 && (
        <ul className="rounded-none border border-zinc-800 bg-zinc-900/60 divide-y divide-zinc-800">
          {items.map((info) => {
            const target = `${info.kind}/${info.namespace}/${info.name}:${info.remotePort}`;
            const statusKey = FORWARD_STATUS_KEYS[info.status];
            return (
              <li key={info.id} className="flex items-center gap-3 px-4 py-3 min-w-0">
                <StatusBadge
                  status={info.status}
                  label={statusKey ? t(statusKey) : info.status}
                  tone={forwardStatusTone(info.status)}
                  className="rounded-none shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-sm text-white truncate" title={target}>
                      {target}
                    </span>
                    {info.autoStart && (
                      <span className="shrink-0 rounded-none border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-400">
                        {t("kubernetes.portForward.panel.autoStartBadge")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-3 min-w-0 text-xs text-zinc-500">
                    <a
                      href={info.url}
                      onClick={(e) => {
                        e.preventDefault();
                        void openUrl(info);
                      }}
                      className="font-mono text-zinc-400 hover:text-white truncate"
                      title={info.url}
                    >
                      {info.url}
                    </a>
                    <span className="shrink-0">
                      {info.restarts === 1
                        ? t("kubernetes.portForward.panel.restartOne")
                        : t("kubernetes.portForward.panel.restartMany", { count: info.restarts })}
                    </span>
                  </div>
                  {info.message && (
                    <p
                      className={`text-xs truncate mt-0.5 ${
                        info.status === "error" ? "text-rose-400" : "text-zinc-500"
                      }`}
                      title={info.message}
                    >
                      {info.message}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="rounded-none"
                    title={t("kubernetes.portForward.panel.copyUrl")}
                    aria-label={t("kubernetes.portForward.panel.copyUrl")}
                    onClick={() => void copyUrl(info)}
                  >
                    <Copy className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="rounded-none"
                    title={t("kubernetes.portForward.panel.openBrowser")}
                    aria-label={t("kubernetes.portForward.panel.openBrowser")}
                    onClick={() => void openUrl(info)}
                  >
                    <ExternalLink className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="rounded-none hover:text-rose-400"
                    title={t("kubernetes.portForward.panel.stopTitle")}
                    aria-label={t("kubernetes.portForward.panel.stopTitle")}
                    disabled={stoppingId === info.id}
                    onClick={() => void stop(info)}
                  >
                    <Square className="w-4 h-4" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
