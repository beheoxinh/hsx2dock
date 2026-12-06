import React, { useCallback, useEffect, useState } from "react";
import { Copy, Info, Loader2, RefreshCw, X } from "lucide-react";
import { Button } from "../ui/Button";
import { IconAction, inputClass } from "../compose/composeUi";
import { api } from "../../lib/api";
import { COMMON_PLATFORMS, platformState, type PlatformState } from "../../lib/builderProject";
import { cn } from "../../lib/utils";
import type { BinfmtStatus, BuildOutput, BuilderInstance } from "../../types";
import { ChipToggle, errorText } from "./ProjectFormSections";
import { sectionLabel } from "./builderUi";

export const QEMU_COMMAND = "sudo docker run --privileged --rm tonistiigi/binfmt --install all";

const STATE_TONE: Record<PlatformState, string> = {
  native: "border-emerald-500/50",
  emulated: "border-sky-500/50",
  missing: "border-amber-500/50",
  unknown: "",
};

const STATE_HINT: Record<PlatformState, string> = {
  native: "Runs natively on this host",
  emulated: "Runs through a registered QEMU emulator",
  missing: "No emulator registered: a RUN step for this platform will fail until QEMU is set up",
  unknown: "Host emulation status not known yet",
};

/** Copies text to the clipboard; a refusal is ignored, the text stays selectable. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export const PlatformSection: React.FC<{
  platforms: string[];
  output: BuildOutput;
  error?: string;
  onChange: (platforms: string[]) => void;
}> = ({ platforms, output, error, onChange }) => {
  const [binfmt, setBinfmt] = useState<BinfmtStatus | null>(null);
  const [binfmtLoading, setBinfmtLoading] = useState(false);
  const [binfmtError, setBinfmtError] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  const [copied, setCopied] = useState(false);

  const refreshBinfmt = useCallback(async () => {
    setBinfmtLoading(true);
    try {
      const next = await api.builderBinfmtStatus();
      setBinfmt(next);
      setBinfmtError(null);
    } catch (e) {
      setBinfmt(null);
      setBinfmtError(String(e));
    } finally {
      setBinfmtLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshBinfmt();
  }, [refreshBinfmt]);

  const toggle = (p: string) =>
    onChange(platforms.includes(p) ? platforms.filter((x) => x !== p) : [...platforms, p]);
  const extras = platforms.filter((p) => !(COMMON_PLATFORMS as readonly string[]).includes(p));
  const anyNonNative = platforms.some((p) => platformState(p, binfmt) === "missing");

  const addCustom = () => {
    const v = custom.trim();
    if (!v) return;
    if (!platforms.includes(v)) onChange([...platforms, v]);
    setCustom("");
  };

  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className={cn(sectionLabel, "mb-0")}>Platforms</span>
          <IconAction
            title="Refresh host emulator status"
            disabled={binfmtLoading}
            onClick={() => void refreshBinfmt()}
            className="h-6 w-6"
          >
            {binfmtLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
          </IconAction>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {COMMON_PLATFORMS.map((p) => {
            const state = platformState(p, binfmt);
            return (
              <ChipToggle
                key={p}
                label={p}
                on={platforms.includes(p)}
                onToggle={() => toggle(p)}
                title={STATE_HINT[state]}
                tone={STATE_TONE[state]}
              />
            );
          })}
          {extras.map((p) => (
            <span key={p} className="inline-flex items-center gap-1 border border-indigo-500/60 bg-indigo-500/15 px-2 py-1 font-mono text-[11px] text-indigo-200">
              {p}
              <button type="button" aria-label={`Remove ${p}`} title="Remove platform" onClick={() => toggle(p)}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          <input
            aria-label="Custom platform"
            className={cn(inputClass, "font-mono")}
            value={custom}
            placeholder="linux/riscv64/v1 or windows/amd64"
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCustom();
              }
            }}
          />
          <Button size="sm" variant="outline" className="rounded-none" onClick={addCustom} disabled={!custom.trim()}>
            Add
          </Button>
        </div>
        {error && <p className={errorText}>{error}</p>}
        <p className="mt-1 text-[11px] text-zinc-500">
          Empty means the engine default platform. Each chip shows whether this host runs it natively, through QEMU, or not at all.
        </p>
      </div>

      {platforms.length > 1 && output === "load" && (
        <p className="flex items-start gap-1.5 text-[11px] text-amber-300">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          Loading several platforms into the image store needs a docker-container builder (see Builder below).
        </p>
      )}

      {binfmtError && <p className="text-[11px] text-zinc-500">Could not read emulator status: {binfmtError}</p>}

      {(anyNonNative || (binfmt && binfmt.emulators.length === 0 && platforms.length > 0)) && (
        <div className="space-y-2 border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-100">
          <p>
            Cross-platform RUN steps need QEMU binfmt handlers registered on the host. On a rootful engine run this once as root,
            or install the distribution&apos;s qemu-user-static package:
          </p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200" title={QEMU_COMMAND}>
              {QEMU_COMMAND}
            </code>
            <Button
              size="sm"
              variant="outline"
              className="rounded-none"
              title="Copy the command (it is not run for you)"
              onClick={async () => {
                if (await copyText(QEMU_COMMAND)) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }
              }}
            >
              <Copy className="h-3.5 w-3.5" /> {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};

/** Builder instance picker. Loads the instances when the section opens. */
export const BuilderSection: React.FC<{ builder: string; output: BuildOutput; onChange: (builder: string) => void }> = ({
  builder,
  output,
  onChange,
}) => {
  const [list, setList] = useState<BuilderInstance[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .builderInstances()
      .then((l) => !cancelled && setList(l))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  const known = builder === "" || (list ?? []).some((b) => b.name === builder);
  return (
    <div>
      <label className={sectionLabel} htmlFor="bp-builder">Builder instance</label>
      <select id="bp-builder" className={cn(inputClass, "rounded-none")} value={builder} onChange={(e) => onChange(e.target.value)}>
        <option value="">Current builder</option>
        {!known && <option value={builder}>{builder} (not found)</option>}
        {(list ?? []).map((b) => (
          <option key={b.name} value={b.name}>
            {b.name} · {b.driver}
            {b.current ? " (current)" : ""}
          </option>
        ))}
      </select>
      {list === null && !error && (
        <p className="mt-1 text-[11px] text-zinc-500">Reading builder instances…</p>
      )}
      {error && <p className={errorText}>{error}</p>}
      <p className="mt-1 text-[11px] text-zinc-500">
        {output === "load"
          ? "Multi-platform --load needs a docker-container builder; the docker driver builds one platform only."
          : "The instance that runs this build. Empty uses whatever buildx currently selects."}
      </p>
    </div>
  );
};
