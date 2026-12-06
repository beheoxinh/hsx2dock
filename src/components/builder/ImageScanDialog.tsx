import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileDown, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { DialogShell, IconBadge, inputClass } from "../compose/composeUi";
import { api, events, openExternalUrl } from "../../lib/api";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";
import {
  NO_VULN_FILTER,
  SEVERITIES,
  appendScanLine,
  filterVulnerabilities,
  isFixable,
  isTrivyMissing,
  sortVulnerabilities,
  type Severity,
  type VulnFilter,
} from "../../lib/builderTools";
import type { ScanReport } from "../../types";
import { formatWhen, sectionLabel } from "./builderUi";

export interface ImageScanDialogProps {
  /** Image reference (tag) or id to scan. */
  image: string;
  onClose: () => void;
}

/** Log lines kept from the Trivy stream. */
const LOG_LINES = 50;
/** Table rows drawn before "show all". */
const ROW_PAGE = 200;

const SEVERITY_TONE: Record<string, string> = {
  critical: "border-rose-500/60 bg-rose-600/20 text-rose-200",
  high: "border-orange-500/50 bg-orange-500/15 text-orange-200",
  medium: "border-amber-500/40 bg-amber-500/10 text-amber-200",
  low: "border-sky-500/30 bg-sky-500/10 text-sky-200",
  unknown: "border-zinc-600 bg-zinc-800 text-zinc-300",
};

const SBOM_FORMATS = [
  { value: "cyclonedx", labelKey: "builder.scan.sbom.cyclonedx" },
  { value: "spdx-json", labelKey: "builder.scan.sbom.spdx" },
] as const;

/**
 * Trivy scan of one image: the saved report (loaded on open, cheap), a button
 * to run a fresh scan with its progress log, a filterable findings table and
 * SBOM export. A scan is started only by the user; nothing polls.
 */
export const ImageScanDialog: React.FC<ImageScanDialogProps> = ({ image, onClose }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [report, setReport] = useState<ScanReport | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [trivyMissing, setTrivyMissing] = useState(false);
  const [filter, setFilter] = useState<VulnFilter>(NO_VULN_FILTER);
  const [limit, setLimit] = useState(ROW_PAGE);
  const [sbomFormat, setSbomFormat] = useState<"cyclonedx" | "spdx-json">("cyclonedx");
  const [sbomDest, setSbomDest] = useState("");
  const [exporting, setExporting] = useState(false);

  // Saved report on open; the live Trivy lines of this image while a scan runs.
  useEffect(() => {
    let alive = true;
    api
      .builderLastScan(image)
      .then((r) => alive && setReport(r))
      .catch((e) => alive && setError(String(e)))
      .finally(() => alive && setLoaded(true));
    let unlisten: (() => void) | null = null;
    let disposed = false;
    events
      .onBuilderScanProgress((p) => {
        if (p.image === image) setLog((prev) => appendScanLine(prev, p.line, LOG_LINES));
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      alive = false;
      disposed = true;
      unlisten?.();
    };
  }, [image]);

  const runScan = async () => {
    setScanning(true);
    setError(null);
    setTrivyMissing(false);
    setLog([]);
    try {
      const r = await api.builderScanImage(image);
      setReport(r);
      setLimit(ROW_PAGE);
      toast.success(t("builder.scan.finished"), t("builder.scan.findingsCount", { count: r.vulnerabilities.length }));
    } catch (e) {
      const msg = String(e);
      if (isTrivyMissing(msg)) setTrivyMissing(true);
      else setError(msg);
    } finally {
      setScanning(false);
    }
  };

  const exportSbom = async () => {
    const dest = sbomDest.trim();
    if (!dest.startsWith("/")) {
      toast.error(t("builder.scan.sbom.absErrorTitle"), t("builder.scan.sbom.absErrorBody"));
      return;
    }
    setExporting(true);
    try {
      const written = await api.builderExportSbom(image, sbomFormat, dest);
      toast.success(t("builder.scan.sbom.exported"), written);
    } catch (e) {
      toast.error(t("builder.scan.sbom.exportFailed"), String(e));
    } finally {
      setExporting(false);
    }
  };

  const sorted = useMemo(() => (report ? sortVulnerabilities(report.vulnerabilities) : []), [report]);
  const visible = useMemo(() => filterVulnerabilities(sorted, filter), [sorted, filter]);
  const shown = visible.slice(0, limit);

  const severityLabel = (raw: string) => {
    const key = raw.trim().toLowerCase() as Severity;
    return SEVERITIES.includes(key) ? t(`builder.scan.severity.${key}`) : raw.toLowerCase();
  };

  return (
    <DialogShell
      title={t("builder.scan.title")}
      subtitle={image}
      icon={<ShieldAlert className="h-4 w-4" />}
      onClose={onClose}
      className="max-w-5xl max-h-[90vh]"
      footer={
        <Button size="sm" variant="ghost" className="rounded-none" onClick={onClose}>
          {t("common.app.close")}
        </Button>
      }
    >
      <div className="space-y-4 text-xs">
        {/* Scan action */}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" className="rounded-none" disabled={scanning} onClick={() => void runScan()}>
            {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            {scanning ? t("builder.scan.scanning") : report ? t("builder.scan.scanAgain") : t("builder.scan.scanImage")}
          </Button>
          {report && (
            <span className="text-zinc-500">
              {t("builder.scan.lastScan", { when: formatWhen(report.scanned_at) })}
              {report.os ? ` · ${report.os}` : ""}
            </span>
          )}
          {!loaded && <span className="text-zinc-500">{t("builder.scan.loadingReport")}</span>}
        </div>

        {trivyMissing && (
          <p className="flex items-start gap-2 border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {t("builder.scan.trivyMissingPrefix")}
              <strong>{t("builder.scan.trivyMissingPath")}</strong>
              {t("builder.scan.trivyMissingSuffix")}
            </span>
          </p>
        )}
        {error && <p className="border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-200 break-words">{error}</p>}

        {/* Progress log: only while a scan runs or its output is still at hand */}
        {(scanning || log.length > 0) && (
          <div>
            <span className={sectionLabel}>{t("builder.scan.trivyOutput")}</span>
            <div className="max-h-36 overflow-y-auto border border-zinc-800 bg-black/40 p-2 font-mono text-[11px] text-zinc-400">
              {log.length === 0 ? (
                <div className="text-zinc-500">{t("builder.scan.waitingTrivy")}</div>
              ) : (
                log.map((line, i) => (
                  <div key={i} className="whitespace-pre-wrap break-all">
                    {line}
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {report && (
          <>
            {/* Totals */}
            <div className="grid grid-cols-2 gap-px border border-zinc-800 bg-zinc-800 sm:grid-cols-4 lg:grid-cols-7">
              {SEVERITIES.map((s) => (
                <div key={s} className="bg-zinc-950 px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">{severityLabel(s)}</div>
                  <div className={cn("mt-0.5 inline-flex min-w-[2.5rem] justify-center border px-1.5 py-0.5 font-mono text-sm", SEVERITY_TONE[s])}>
                    {report.counts[s]}
                  </div>
                </div>
              ))}
              <div className="bg-zinc-950 px-3 py-2">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.scan.fixable")}</div>
                <div className="mt-0.5 font-mono text-sm text-emerald-300">{report.fixable}</div>
              </div>
              <div className="bg-zinc-950 px-3 py-2">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500">{t("builder.scan.findings")}</div>
                <div className="mt-0.5 font-mono text-sm text-zinc-200">{report.vulnerabilities.length}</div>
              </div>
            </div>
            {report.truncated && (
              <p className="text-[11px] text-amber-300">{t("builder.scan.truncated")}</p>
            )}

            {/* Filters */}
            <div className="flex flex-wrap items-center gap-2">
              <div role="group" aria-label={t("builder.scan.filterSeverityAria")} className="flex flex-wrap gap-1">
                <button
                  type="button"
                  aria-pressed={filter.severity === null}
                  onClick={() => setFilter({ ...filter, severity: null })}
                  className={cn(
                    "border px-2 py-1 rounded-none",
                    filter.severity === null ? "border-indigo-500 text-white" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                  )}
                >
                  {t("builder.scan.all")}
                </button>
                {SEVERITIES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={filter.severity === s}
                    onClick={() => setFilter({ ...filter, severity: filter.severity === s ? null : s })}
                    className={cn(
                      "border px-2 py-1 rounded-none uppercase tracking-wide",
                      filter.severity === s ? SEVERITY_TONE[s] : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                    )}
                  >
                    {severityLabel(s)} {report.counts[s]}
                  </button>
                ))}
              </div>
              <input
                type="search"
                value={filter.text}
                onChange={(e) => setFilter({ ...filter, text: e.target.value })}
                placeholder={t("builder.scan.filterPlaceholder")}
                aria-label={t("builder.scan.filterAria")}
                className={cn(inputClass, "max-w-xs flex-1")}
              />
              <button
                type="button"
                aria-pressed={filter.fixableOnly}
                onClick={() => setFilter({ ...filter, fixableOnly: !filter.fixableOnly })}
                className={cn(
                  "border px-2 py-1 rounded-none",
                  filter.fixableOnly ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-200" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"
                )}
              >
                {t("builder.scan.fixableOnly")}
              </button>
              <span className="ml-auto text-zinc-500">
                {t("builder.scan.visibleOfTotal", { visible: visible.length, total: sorted.length })}
              </span>
            </div>

            {/* Findings: one full-width row each */}
            {shown.length === 0 ? (
              <p className="border border-dashed border-zinc-800 py-8 text-center text-zinc-500">
                {report.vulnerabilities.length === 0 ? t("builder.scan.noVulns") : t("builder.scan.noMatches")}
              </p>
            ) : (
              <div className="border border-zinc-800">
                <div className="hidden grid-cols-[6.5rem_9rem_1fr_1fr_2fr_1fr] gap-3 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-[10px] uppercase tracking-wider text-zinc-500 md:grid">
                  <span>{t("builder.scan.col.severity")}</span>
                  <span>{t("builder.scan.col.cve")}</span>
                  <span>{t("builder.scan.col.package")}</span>
                  <span>{t("builder.scan.col.version")}</span>
                  <span>{t("builder.scan.col.title")}</span>
                  <span>{t("builder.scan.col.target")}</span>
                </div>
                <ul className="max-h-[38vh] divide-y divide-zinc-800 overflow-y-auto">
                  {shown.map((v) => {
                    const sevLabel = severityLabel(v.severity);
                    const noFix = t("builder.scan.noFix");
                    return (
                      <li
                        key={`${v.id}|${v.package}|${v.installed}|${v.target}`}
                        className="grid grid-cols-1 gap-1 px-3 py-2 md:grid-cols-[6.5rem_9rem_1fr_1fr_2fr_1fr] md:items-center md:gap-3"
                      >
                        <span>
                          <span
                            title={t("builder.scan.severityTitle", { severity: sevLabel })}
                            className={cn(
                              "inline-block border px-1.5 py-0.5 text-[10px] font-semibold uppercase rounded-none",
                              SEVERITY_TONE[v.severity.toLowerCase()] ?? SEVERITY_TONE.unknown
                            )}
                          >
                            {sevLabel}
                          </span>
                        </span>
                        <span className="min-w-0 truncate font-mono text-zinc-200">
                          {/^https?:\/\//i.test(v.url) ? (
                            <button
                              type="button"
                              onClick={() => void openExternalUrl(v.url)}
                              title={t("builder.scan.openUrlTitle", { url: v.url })}
                              className="text-sky-300 hover:underline"
                            >
                              {v.id}
                            </button>
                          ) : (
                            v.id
                          )}
                        </span>
                        <span className="min-w-0 truncate font-mono text-zinc-300" title={v.package}>
                          {v.package}
                        </span>
                        <span className="min-w-0 truncate font-mono text-zinc-400" title={`${v.installed} → ${v.fixed || noFix}`}>
                          {v.installed}
                          <span className="text-zinc-600"> → </span>
                          <span className={isFixable(v) ? "text-emerald-300" : "text-zinc-600"}>{v.fixed || noFix}</span>
                        </span>
                        <span className="min-w-0 truncate text-zinc-300" title={v.title}>
                          {v.title || "—"}
                        </span>
                        <span className="min-w-0 truncate font-mono text-[11px] text-zinc-500" title={v.target}>
                          {v.target}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {visible.length > shown.length && (
              <div className="text-center">
                <Button size="sm" variant="outline" className="rounded-none" onClick={() => setLimit((n) => n + ROW_PAGE)}>
                  {t("builder.scan.showMore", { left: visible.length - shown.length })}
                </Button>
              </div>
            )}
          </>
        )}

        {/* SBOM export */}
        <div className="border border-zinc-800 bg-zinc-900/40 p-3">
          <div className="mb-2 flex items-center gap-2">
            <IconBadge hint={t("builder.scan.sbom.hint")} tone="info">
              <FileDown className="h-3.5 w-3.5" />
            </IconBadge>
            <span className="text-sm font-medium text-zinc-200">{t("builder.scan.sbom.title")}</span>
            <span className="text-zinc-500">{t("builder.scan.sbom.absNote")}</span>
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-[14rem_1fr_auto] md:items-center">
            <select
              aria-label={t("builder.scan.sbom.formatAria")}
              value={sbomFormat}
              onChange={(e) => setSbomFormat(e.target.value as "cyclonedx" | "spdx-json")}
              className={cn(inputClass, "w-full rounded-none")}
            >
              {SBOM_FORMATS.map((f) => (
                <option key={f.value} value={f.value}>
                  {t(f.labelKey)}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={sbomDest}
              onChange={(e) => setSbomDest(e.target.value)}
              placeholder={t("builder.scan.sbom.destPlaceholder")}
              aria-label={t("builder.scan.sbom.destAria")}
              className={cn(inputClass, "font-mono")}
            />
            <Button
              size="sm"
              variant="outline"
              className="rounded-none"
              disabled={exporting || !sbomDest.trim()}
              onClick={() => void exportSbom()}
            >
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileDown className="h-3.5 w-3.5" />}
              {t("builder.scan.sbom.export")}
            </Button>
          </div>
        </div>
      </div>
    </DialogShell>
  );
};
