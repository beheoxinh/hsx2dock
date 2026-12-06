import React, { useId, useState } from "react";
import { Loader2, X } from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import type { PortForwardInfo } from "../../types";
import { parseLocalPort, parseRemotePort } from "../../lib/portForward";
import { useTranslation } from "../../i18n";

interface PortForwardDialogProps {
  cluster: string;
  namespace: string;
  kind: "svc" | "pod" | "deployment";
  name: string;
  remotePort: number;
  onClose: () => void;
  onStarted?: (info: PortForwardInfo) => void;
}

const FIELD_CLASS =
  "h-9 w-full px-3 rounded-none bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-blue-500 disabled:opacity-60";

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Starts a port-forward to a service, pod or deployment and closes on success. */
export const PortForwardDialog: React.FC<PortForwardDialogProps> = ({
  cluster,
  namespace,
  kind,
  name,
  remotePort,
  onClose,
  onStarted,
}) => {
  const { t } = useTranslation();
  const toast = useToast();
  const remoteId = useId();
  const localId = useId();
  const autoId = useId();

  const [remote, setRemote] = useState(String(remotePort));
  const [local, setLocal] = useState("");
  const [autoStart, setAutoStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remoteParse = parseRemotePort(remote);
  const localParse = parseLocalPort(local);
  const valid = remoteParse.ok && localParse.ok;

  const start = async () => {
    if (!remoteParse.ok || !localParse.ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      const info = await api.startPortForward({
        cluster,
        namespace,
        kind,
        name,
        remotePort: remoteParse.port,
        localPort: localParse.port,
        autoStart,
      });
      toast.success(t("kubernetes.portForward.dialog.activeToast"), info.url);
      onStarted?.(info);
      onClose();
    } catch (e) {
      // Keep the dialog open so the user can fix the ports and retry.
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <ModalShell
      open
      onClose={onClose}
      busy={busy}
      ariaLabel={t("kubernetes.portForward.dialog.title")}
      className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800">
          <div className="min-w-0">
            <span id={`${remoteId}-title`} className="block text-sm font-semibold text-white">
              {t("kubernetes.portForward.dialog.title")}
            </span>
            <p className="text-[11px] text-zinc-500 mt-0.5 truncate">
              {kind}/{namespace}/{name}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label={t("kubernetes.portForward.dialog.closeAria")}
            title={t("common.app.close")}
            className="rounded-none text-zinc-400 hover:text-white outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div className="grid grid-cols-2 divide-x divide-zinc-800 border border-zinc-800 rounded-none">
            <div className="px-3 py-2 space-y-1.5">
              <label htmlFor={remoteId} className="block text-xs font-medium text-zinc-400">
                {t("kubernetes.portForward.dialog.remotePort")}
              </label>
              <input
                id={remoteId}
                type="text"
                inputMode="numeric"
                value={remote}
                disabled={busy}
                onChange={(e) => setRemote(e.target.value)}
                aria-invalid={!remoteParse.ok}
                className={FIELD_CLASS}
              />
              {!remoteParse.ok && (
                <p className="text-[11px] text-rose-400">{remoteParse.error}</p>
              )}
            </div>
            <div className="px-3 py-2 space-y-1.5">
              <label htmlFor={localId} className="block text-xs font-medium text-zinc-400">
                {t("kubernetes.portForward.dialog.localPort")}{" "}
                <span className="text-zinc-600 font-normal">{t("kubernetes.portForward.dialog.localAutoHint")}</span>
              </label>
              <input
                id={localId}
                type="text"
                inputMode="numeric"
                placeholder={t("kubernetes.portForward.dialog.localAutoPlaceholder")}
                value={local}
                disabled={busy}
                onChange={(e) => setLocal(e.target.value)}
                aria-invalid={!localParse.ok}
                className={FIELD_CLASS}
              />
              {!localParse.ok && <p className="text-[11px] text-rose-400">{localParse.error}</p>}
            </div>
          </div>

          <label
            htmlFor={autoId}
            className="flex items-start gap-3 border border-zinc-800 rounded-none px-3 py-2.5 cursor-pointer"
          >
            <input
              id={autoId}
              type="checkbox"
              checked={autoStart}
              disabled={busy}
              onChange={(e) => setAutoStart(e.target.checked)}
              className="mt-0.5 rounded-none border-zinc-700 w-4 h-4"
            />
            <span className="text-sm text-zinc-200">
              {t("kubernetes.portForward.dialog.autoStart")}
              <span className="block text-[11px] text-zinc-500">
                {t("kubernetes.portForward.dialog.autoStartDesc")}
              </span>
            </span>
          </label>

          {busy && (
            <p className="text-[11px] text-sky-400">
              {t("kubernetes.portForward.dialog.firstStartHint")}
            </p>
          )}

          {error && (
            <div
              role="alert"
              className="border border-rose-500/30 bg-rose-500/10 rounded-none px-3 py-2 text-xs text-rose-300 whitespace-pre-wrap break-words"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-zinc-800">
          <Button
            variant="ghost"
            size="sm"
            className="rounded-none"
            onClick={onClose}
            disabled={busy}
          >
            {t("common.app.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            className="rounded-none gap-2"
            disabled={!valid || busy}
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {t("kubernetes.portForward.dialog.start")}
          </Button>
        </div>
      </form>
    </ModalShell>
  );
};
