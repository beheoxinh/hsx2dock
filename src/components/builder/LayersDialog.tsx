import React, { useEffect, useMemo, useState } from "react";
import { Layers } from "lucide-react";
import { DialogShell } from "../compose/composeUi";
import { api } from "../../lib/api";
import { formatBytes } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import type { ImageHistoryEntry } from "../../types";
import { formatWhen, shortImageId } from "./builderUi";

/** How many of the biggest layers are highlighted. */
const TOP_LAYERS = 3;

/**
 * Layers of an image, newest first as Docker lists them. Each row shows the
 * instruction that created it with a size bar; the biggest layers are marked.
 */
export const LayersDialog: React.FC<{ image: string; onClose: () => void }> = ({ image, onClose }) => {
  const { t } = useTranslation();
  const [rows, setRows] = useState<ImageHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getImageHistory(image)
      .then((r) => !cancelled && setRows(r))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [image]);

  const view = useMemo(() => {
    if (!rows) return null;
    const total = rows.reduce((n, r) => n + Math.max(0, r.size), 0);
    const max = Math.max(1, ...rows.map((r) => r.size));
    const top = new Set(
      [...rows]
        .map((r, i) => ({ i, size: r.size }))
        .sort((a, b) => b.size - a.size)
        .slice(0, TOP_LAYERS)
        .filter((x) => x.size > 0)
        .map((x) => x.i)
    );
    return { total, max, top };
  }, [rows]);

  return (
    <DialogShell
      title={t("builder.layers.title", { image })}
      subtitle={rows ? t("builder.layers.subtitle", { count: rows.length, total: formatBytes(view?.total ?? 0) }) : t("builder.layers.loading")}
      icon={<Layers className="h-4 w-4" />}
      onClose={onClose}
      className="max-w-4xl"
    >
      {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</p>}
      {rows && view && (
        <div className="overflow-x-auto border border-zinc-800">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="bg-zinc-900/80 text-[10px] uppercase tracking-wider text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">{t("builder.layers.col.createdBy")}</th>
                <th className="w-40 px-3 py-2 font-medium">{t("builder.layers.col.size")}</th>
                <th className="w-32 px-3 py-2 font-medium">{t("builder.layers.col.layer")}</th>
                <th className="w-36 px-3 py-2 font-medium">{t("builder.layers.col.created")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const big = view.top.has(i);
                return (
                  <tr key={`${r.id}-${i}`} className={big ? "bg-amber-500/5" : "border-t border-zinc-800/80"}>
                    <td className="max-w-[360px] px-3 py-2">
                      <div className="flex items-center gap-2">
                        {big && (
                          <span role="img" aria-label={t("builder.layers.largestHint")} title={t("builder.layers.largestHint")} className="inline-flex h-4 w-4 shrink-0 items-center justify-center border border-amber-500/50 bg-amber-500/10 text-amber-300">
                            <Layers className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <span className="truncate font-mono text-[11px] text-zinc-200" title={r.created_by}>
                          {r.created_by || t("builder.layers.noCommand")}
                        </span>
                      </div>
                      {r.comment && <p className="truncate text-[10px] text-zinc-500" title={r.comment}>{r.comment}</p>}
                    </td>
                    <td className="px-3 py-2">
                      <div className="font-mono text-[11px] text-zinc-300">{formatBytes(r.size)}</div>
                      <div className="mt-1 h-1 w-full bg-zinc-800">
                        <div className={big ? "h-full bg-amber-400" : "h-full bg-sky-500/70"} style={{ width: `${Math.max(1, (r.size / view.max) * 100)}%` }} />
                      </div>
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-zinc-400" title={r.id}>{shortImageId(r.id)}</td>
                    <td className="px-3 py-2 text-zinc-400">{formatWhen(r.created * 1000)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </DialogShell>
  );
};
