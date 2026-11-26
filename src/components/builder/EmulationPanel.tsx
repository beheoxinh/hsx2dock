import React, { useCallback, useEffect, useState } from "react";
import { Copy, Loader2, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useToast } from "../ui/Toast";
import { IconAction, IconBadge } from "../compose/composeUi";
import { api } from "../../lib/api";
import { BINFMT_COMMANDS, emulatorLabel, needsEmulationSetup } from "../../lib/builderTools";
import type { BinfmtStatus } from "../../types";
import { sectionLabel } from "./builderUi";

const COMMANDS: { label: string; text: string }[] = [
  { label: "Rootful Docker: register every handler", text: BINFMT_COMMANDS.rootfulDocker },
  { label: "Fedora / Nobara: distro package", text: BINFMT_COMMANDS.fedora },
  { label: "Debian / Ubuntu: distro package", text: BINFMT_COMMANDS.debian },
];

/**
 * Which platforms this host can build: native plus any QEMU binfmt handlers.
 * Read on open and on the refresh button only. The commands are copy-only:
 * they need root, so the app never runs them.
 */
export const EmulationPanel: React.FC = () => {
  const toast = useToast();
  const [status, setStatus] = useState<BinfmtStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await api.builderBinfmtStatus());
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const copy = (text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => toast.success("Command copied", "Run it in a root terminal yourself"))
      .catch((e) => toast.error("Could not copy", String(e)));
  };

  const setupNeeded = status ? needsEmulationSetup(status.emulators) : false;

  return (
    <section className="space-y-3 border border-zinc-800 bg-zinc-900/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <IconBadge hint={setupNeeded ? "No emulators enabled" : "Emulation ready"} tone={setupNeeded ? "warning" : "success"}>
          {setupNeeded ? <ShieldAlert className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
        </IconBadge>
        <h3 className="text-sm font-semibold text-white">Cross-platform builds</h3>
        <div className="ml-auto">
          <IconAction title="Check emulators again" onClick={() => void refresh()} disabled={loading}>
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </IconAction>
        </div>
      </div>

      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 break-words">{error}</p>}

      {status && (
        <>
          <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
            <div className="border border-zinc-800 bg-zinc-950/60 px-3 py-2">
              <div className={sectionLabel}>Native platform</div>
              <span className="font-mono text-zinc-200">{status.native || "—"}</span>
            </div>
            <div className="border border-zinc-800 bg-zinc-950/60 px-3 py-2">
              <div className={sectionLabel}>Buildable platforms</div>
              <span className="flex flex-wrap gap-1">
                {status.platforms.length === 0 && <span className="text-zinc-500">none reported</span>}
                {status.platforms.map((p) => (
                  <span key={p} className="border border-zinc-700 bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    {p}
                  </span>
                ))}
              </span>
            </div>
          </div>

          {status.emulators.length > 0 && (
            <ul className="divide-y divide-zinc-800 border border-zinc-800 text-xs">
              {status.emulators.map((e) => (
                <li key={e.name} className="grid grid-cols-[6rem_1fr_auto] items-center gap-3 px-3 py-2">
                  <span className="font-mono text-zinc-200">{e.name}</span>
                  <span className="min-w-0 truncate font-mono text-[11px] text-zinc-500" title={e.interpreter}>
                    {e.platform ? `${e.platform} · ` : ""}
                    {e.interpreter || "—"}
                  </span>
                  <span
                    className={
                      e.enabled
                        ? "border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-emerald-300"
                        : "border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-zinc-400"
                    }
                  >
                    {emulatorLabel(e)}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {setupNeeded && (
            <div className="space-y-3 border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-zinc-300">
              <p>
                Building for other architectures (for example arm64 on an amd64 host) runs RUN steps through QEMU. That needs
                binfmt handlers registered on the host, which only root can do. This app does not run these commands; copy one
                and run it in a root terminal.
              </p>
              <ul className="space-y-2">
                {COMMANDS.map((c) => (
                  <li key={c.text} className="grid grid-cols-1 gap-1 md:grid-cols-[14rem_1fr_auto] md:items-center md:gap-3">
                    <span className="text-[11px] text-zinc-400">{c.label}</span>
                    <code className="min-w-0 truncate border border-zinc-800 bg-black/40 px-2 py-1 font-mono text-[11px] text-zinc-200" title={c.text}>
                      {c.text}
                    </code>
                    <IconAction title="Copy command" onClick={() => copy(c.text)}>
                      <Copy className="h-3.5 w-3.5" />
                    </IconAction>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
};
