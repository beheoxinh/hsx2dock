import React, { useState } from "react";
import { AlertTriangle, Ruler } from "lucide-react";
import { Button } from "../ui/Button";
import { api } from "../../lib/api";
import { formatBytes } from "../../lib/utils";
import type { ContextSize, SizedPath } from "../../types";
import { sectionLabel } from "./builderUi";

/** Above this many bytes the context is worth a warning. */
export const CONTEXT_WARN_BYTES = 100 * 1024 * 1024;

/** One labelled bar, scaled to the largest row in its list. */
const BarRows: React.FC<{ rows: SizedPath[]; title: string }> = ({ rows, title }) => {
  const max = Math.max(1, ...rows.map((r) => r.size));
  return (
    <div>
      <p className={sectionLabel}>{title}</p>
      <div className="space-y-1">
        {rows.length === 0 && <p className="text-[11px] text-zinc-600">Nothing included.</p>}
        {rows.map((r) => (
          <div key={r.path} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5">
            <span className="truncate font-mono text-[11px] text-zinc-300" title={r.path}>
              {r.path}
            </span>
            <span className="font-mono text-[11px] text-zinc-400">{formatBytes(r.size)}</span>
            <div className="col-span-2 h-1 w-full bg-zinc-800">
              <div className="h-full bg-sky-500/80" style={{ width: `${Math.max(2, (r.size / max) * 100)}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

/**
 * Measures what the build would send as context. The walk is expensive, so it
 * only runs when the user presses the button; the result stays until the next press.
 */
export const ContextSizePanel: React.FC<{ contextDir: string; dockerfile: string }> = ({ contextDir, dockerfile }) => {
  const [data, setData] = useState<ContextSize | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const measure = async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.builderContextSize(contextDir, dockerfile));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-3 border border-zinc-800 p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-xs font-medium text-zinc-200">Context size</p>
          <p className="text-[11px] text-zinc-500">Walks the folder once when you press Measure. Nothing runs in the background.</p>
        </div>
        <Button size="sm" variant="outline" className="rounded-none gap-1.5" isLoading={loading} disabled={loading} onClick={() => void measure()}>
          <Ruler className="h-3.5 w-3.5" /> {data ? "Measure again" : "Measure context"}
        </Button>
      </div>

      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 divide-zinc-800 border border-zinc-800 sm:grid-cols-4 sm:divide-x">
            <div className="px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-zinc-500">Total</p>
              <p className="font-mono text-xs text-zinc-200">{formatBytes(data.total_bytes)}</p>
            </div>
            <div className="px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-zinc-500">Files</p>
              <p className="font-mono text-xs text-zinc-200">{data.file_count.toLocaleString()}</p>
            </div>
            <div className="px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-zinc-500">Ignored</p>
              <p className="font-mono text-xs text-zinc-200">{data.ignored_count.toLocaleString()}</p>
            </div>
            <div className="px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-zinc-500">.dockerignore</p>
              <p className="font-mono text-xs text-zinc-200">{data.has_dockerignore ? "present" : "missing"}</p>
            </div>
          </div>

          {!data.has_dockerignore && (
            <p className="flex items-center gap-1.5 text-xs text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" /> No .dockerignore: the whole folder, including .git and dependencies, is sent to the daemon.
            </p>
          )}
          {data.total_bytes > CONTEXT_WARN_BYTES && (
            <p className="flex items-center gap-1.5 text-xs text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" /> The context is over 100 MB. Exclude build outputs and dependencies in .dockerignore.
            </p>
          )}
          {data.truncated && (
            <p className="text-[11px] text-amber-300">
              Walk stopped at 200,000 entries; totals and lists only reflect what was scanned so far.
            </p>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <BarRows rows={data.top_level} title="Top-level folders" />
            <BarRows rows={data.largest} title="Largest files" />
          </div>
        </>
      )}
    </div>
  );
};
