import React, { useEffect, useState } from "react";
import { X, FileText, Loader2, HardDrive } from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { api } from "../../lib/api";
import { formatBytes, formatRelativeTime } from "../../lib/utils";
import type { ImageHistoryEntry } from "../../types";
import { useTranslation } from "../../i18n";

interface ImageHistoryModalProps {
  /** Image ref (tag or id) to inspect; null closes the modal. */
  image: string | null;
  onClose: () => void;
}

/** "Step 3/5 : RUN apt-get update && rm -rf /var/lib/apt/lists/*" → trimmed. */
const layerLabel = (entry: ImageHistoryEntry, emptyLabel: string): string => {
  const raw = entry.created_by.trim();
  if (!raw) return emptyLabel;
  // strip the BuildKit "/bin/sh -c" prefix docker prepends
  const cleaned = raw.replace(/^\/bin\/(ba)?sh -c\s*#\(nop\)\s*/i, "").replace(/^\/bin\/(ba)?sh -c\s*/i, "");
  return cleaned || raw;
};

/**
 * Shows a local image's layer history (`docker history`) — the same view
 * Docker Desktop exposes under an image's "History" tab.
 */
export const ImageHistoryModal: React.FC<ImageHistoryModalProps> = ({
  image,
  onClose,
}) => {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<ImageHistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!image) return;
    let disposed = false;
    setLoading(true);
    setError(null);
    setEntries([]);
    api
      .getImageHistory(image)
      .then((rows) => {
        if (!disposed) setEntries(rows);
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [image]);

  return (
    <ModalShell
      open={Boolean(image)}
      onClose={onClose}
      ariaLabel={t("images.history.title")}
      className="w-full max-w-2xl max-h-[80vh] bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl p-6 flex flex-col"
    >
      <div className="flex items-center justify-between mb-4">
        <h3 className="font-semibold text-lg text-white flex items-center gap-2">
          <FileText className="w-4 h-4 text-purple-400" />
          {t("images.history.title")}
        </h3>
        <Button variant="ghost" size="icon" onClick={onClose} title={t("common.app.close")}>
          <X className="w-5 h-5" />
        </Button>
      </div>

      <p className="text-xs text-zinc-500 mb-3 font-mono truncate">{image ?? ""}</p>

      <div className="flex-1 overflow-y-auto -mx-2 select-text">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            {t("images.history.loading")}
          </div>
        ) : error ? (
          <div className="py-10 text-center">
            <p className="text-sm text-rose-400">{t("images.history.error")}</p>
            <p className="text-xs text-zinc-500 mt-1 font-mono break-all px-6">{error}</p>
          </div>
        ) : entries.length === 0 ? (
          <div className="py-10 text-center text-xs text-zinc-500">{t("images.history.empty")}</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-zinc-500 border-b border-zinc-800">
                <th className="py-2 px-2 font-medium">{t("images.history.colLayer")}</th>
                <th className="py-2 px-2 font-medium w-24">{t("images.history.colSize")}</th>
                <th className="py-2 px-2 font-medium w-32">{t("images.history.colCreated")}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => {
                const layerTags = (e.tags ?? []).filter(
                  (t) => t && !t.startsWith("<none>") && !t.endsWith(":<none>")
                );
                const labelText = layerLabel(e, t("images.history.noCommand"));
                return (
                  <tr
                    key={`${e.id}-${i}`}
                    className="border-b border-zinc-900/60 hover:bg-zinc-900/40"
                  >
                    <td className="py-2.5 px-2">
                      <span
                        className="font-mono text-xs text-zinc-200 break-all line-clamp-2"
                        title={labelText}
                      >
                        {labelText}
                      </span>
                      {(layerTags.length > 0 || e.comment) && (
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          {layerTags.map((t) => (
                            <span
                              key={t}
                              className="px-1.5 py-0.5 rounded-none border border-zinc-800 bg-zinc-900 font-mono text-[10px] text-purple-300"
                            >
                              {t}
                            </span>
                          ))}
                          {e.comment && (
                            <span className="text-[11px] text-zinc-500 italic">{e.comment}</span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="flex items-center gap-1 text-xs text-zinc-400 font-mono whitespace-nowrap">
                        {e.size > 0 ? (
                          <>
                            <HardDrive className="w-3 h-3 text-zinc-600" />
                            {formatBytes(e.size)}
                          </>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </span>
                    </td>
                    <td className="py-2.5 px-2 text-xs text-zinc-500 whitespace-nowrap">
                      {formatRelativeTime(e.created)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </ModalShell>
  );
};
