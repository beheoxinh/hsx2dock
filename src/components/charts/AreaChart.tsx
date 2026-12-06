import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../i18n";

export interface ChartSeries {
  name: string;
  color: string;
  data: number[];
}

interface AreaChartProps {
  series: ChartSeries[];
  formatValue?: (v: number) => string;
  /** Fixed upper bound (e.g. 100 for percentages). Omitted = auto from data. */
  yMax?: number;
  emptyHint?: string;
  /** Shown bottom-right of the plot, e.g. "last 3 min". */
  timeHint?: string;
}

/** Width reserved for the y-axis labels, and the gap next to them. */
const AXIS_W = 44;
const GAP = 8;
const PAD = 4;

/**
 * Fills whatever box its parent gives it — both axes are measured, so the
 * chart shrinks with the window instead of forcing the page to scroll.
 */
export const AreaChart: React.FC<AreaChartProps> = React.memo(({
  series,
  formatValue,
  yMax,
  emptyHint,
  timeHint,
}) => {
  const { t } = useTranslation();
  const resolvedEmptyHint = emptyHint ?? t("dashboard.charts.noSamplesYet");
  const wrapRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 480, h: 150 });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const plotW = Math.max(40, box.w - AXIS_W - GAP);
  const plotH = Math.max(40, box.h);
  const defsId = React.useId();

  const safeSeries = useMemo(
    () =>
      series.map((s) => ({
        ...s,
        data: s.data.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)),
      })),
    [series]
  );

  const fmt = formatValue ?? ((v: number) => (Number.isFinite(v) ? v.toFixed(1) : "0.0"));
  const pointCount = Math.max(0, ...safeSeries.map((s) => s.data.length));
  const hasData = pointCount >= 2;

  const max = useMemo(() => {
    if (yMax !== undefined && Number.isFinite(yMax) && yMax > 0) return yMax;
    const m = Math.max(0, ...safeSeries.flatMap((s) => s.data));
    return Number.isFinite(m) && m > 0 ? m * 1.15 : 1;
  }, [safeSeries, yMax]);

  const innerW = Math.max(1, plotW - PAD * 2);
  const innerH = Math.max(1, plotH - PAD * 2);
  const xFor = (i: number) =>
    PAD + (pointCount <= 1 ? innerW : (i / (pointCount - 1)) * innerW);
  const yFor = (v: number) => {
    const safeV = Number.isFinite(v) ? Math.max(0, v) : 0;
    const ratio = max <= 0 ? 0 : Math.min(1, Math.max(0, safeV / max));
    return Math.max(0, PAD + innerH - ratio * innerH);
  };

  const seriesPaths = useMemo(() => {
    if (!hasData) return [];
    const bottomY = PAD + innerH;
    const denom = Math.max(1, pointCount - 1);
    return safeSeries.map((s) => {
      if (s.data.length === 0) {
        return { name: s.name, color: s.color, line: "", area: "" };
      }
      let line = "";
      let firstX = PAD;
      let lastX = PAD;
      for (let i = 0; i < s.data.length; i++) {
        const x = PAD + (pointCount <= 1 ? innerW : (i / denom) * innerW);
        const raw = s.data[i];
        const safeV = Number.isFinite(raw) ? Math.max(0, raw) : 0;
        const ratio = max <= 0 ? 0 : Math.min(1, Math.max(0, safeV / max));
        const y = Math.max(0, PAD + innerH - ratio * innerH);
        if (i === 0) {
          firstX = x;
          line = `M${x},${y}`;
        } else {
          line += ` L${x},${y}`;
        }
        lastX = x;
      }
      const area = `${line} L${lastX},${bottomY} L${firstX},${bottomY} Z`;
      return { name: s.name, color: s.color, line, area };
    });
  }, [hasData, safeSeries, pointCount, innerW, innerH, max]);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!hasData) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const t = (e.clientX - rect.left - PAD) / Math.max(1, innerW);
    setHoverIdx(Math.min(pointCount - 1, Math.max(0, Math.round(t * (pointCount - 1)))));
  };

  const hoverValues =
    hoverIdx === null
      ? []
      : safeSeries
          .filter((s) => s.data.length)
          .map((s) => ({
            name: s.name,
            color: s.color,
            value: s.data[Math.min(hoverIdx, s.data.length - 1)] ?? 0,
          }));

  return (
    <div ref={wrapRef} className="flex h-full w-full gap-2">
      <div
        className="flex shrink-0 flex-col justify-between py-[2px] text-right text-[10px] leading-none text-zinc-500"
        style={{ width: AXIS_W }}
      >
        <span>{fmt(max)}</span>
        <span>{fmt(max / 2)}</span>
        <span>0</span>
      </div>

      <div className="relative min-w-0 flex-1">
        <svg
          width={plotW}
          height={plotH}
          viewBox={`0 0 ${plotW} ${plotH}`}
          onMouseMove={onMove}
          onMouseLeave={() => setHoverIdx(null)}
          className="block cursor-crosshair"
        >
          <defs>
            {safeSeries.map((s, si) => (
              <linearGradient key={si} id={`${defsId}-${si}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity="0.40" />
                <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
              </linearGradient>
            ))}
          </defs>

          {[0, 0.25, 0.5, 0.75, 1].map((g) => {
            const y = PAD + innerH * (1 - g);
            return (
              <line
                key={g}
                x1={PAD}
                x2={plotW - PAD}
                y1={y}
                y2={y}
                stroke="rgba(63,63,70,0.55)"
                strokeWidth={1}
                strokeDasharray={g === 0 ? undefined : "3 4"}
              />
            );
          })}

          {hasData &&
            seriesPaths.map((p, si) =>
              p.line ? (
                <g key={p.name}>
                  <path d={p.area} fill={`url(#${defsId}-${si})`} />
                  <path
                    d={p.line}
                    fill="none"
                    stroke={p.color}
                    strokeWidth={1.75}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                </g>
              ) : null
            )}

          {hoverIdx !== null && hasData && (
            <>
              <line
                x1={xFor(hoverIdx)}
                x2={xFor(hoverIdx)}
                y1={PAD}
                y2={PAD + innerH}
                stroke="rgba(161,161,170,0.6)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              {safeSeries.map((s) =>
                s.data.length ? (
                  <circle
                    key={s.name}
                    cx={xFor(hoverIdx)}
                    cy={yFor(s.data[Math.min(hoverIdx, s.data.length - 1)] ?? 0)}
                    r={3}
                    fill={s.color}
                    stroke="#09090b"
                    strokeWidth={1.5}
                  />
                ) : null
              )}
            </>
          )}
        </svg>

        {!hasData && (
          <div className="absolute inset-0 flex items-center justify-center text-center text-[11px] text-zinc-600">
            {resolvedEmptyHint}
          </div>
        )}

        {hoverIdx !== null && hasData && (
          <div className="pointer-events-none absolute right-1 top-1 z-10 rounded-none border border-zinc-700/70 bg-zinc-950/95 px-2.5 py-1.5 text-xs shadow-xl">
            <div className="mb-1 text-[10px] uppercase tracking-wider text-zinc-500">
              {pointCount - 1 - hoverIdx === 0
                ? t("dashboard.charts.now")
                : t("dashboard.charts.samplesAgo", { count: pointCount - 1 - hoverIdx })}
            </div>
            {hoverValues.map((v) => (
              <div key={v.name} className="flex items-center gap-2">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: v.color }}
                />
                <span className="text-zinc-400">{v.name}</span>
                <span className="ml-auto font-medium tabular-nums text-zinc-100">
                  {fmt(v.value)}
                </span>
              </div>
            ))}
          </div>
        )}

        {timeHint && hoverIdx === null && hasData && (
          <div className="pointer-events-none absolute bottom-0 right-1 text-[10px] text-zinc-600">
            {timeHint}
          </div>
        )}
      </div>
    </div>
  );
});
