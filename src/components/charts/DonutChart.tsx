import React, { useEffect, useRef, useState } from "react";
import { formatBytes } from "../../lib/utils";
import { useTranslation } from "../../i18n";

interface Segment {
  label: string;
  value: number;
  color: string;
}

interface DonutChartProps {
  segments: Segment[];
  total: number;
  centerLabel?: string;
}

const STROKE_W = 12;

const DonutChartImpl: React.FC<DonutChartProps> = ({
  segments,
  total,
  centerLabel,
}) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(120);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        const s = Math.max(STROKE_W + 4, Math.min(w, h, 150));
        setSize((prev) => (prev === s ? prev : s));
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const r = (size - STROKE_W) / 2;
  const C = 2 * Math.PI * r;
  let acc = 0;

  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const filtered = segments
    .map((s) => ({
      ...s,
      value: Number.isFinite(s.value) && s.value > 0 ? s.value : 0,
    }))
    .filter((s) => s.value > 0);
  const hasData = filtered.length > 0 && safeTotal > 0;

  return (
    <div ref={ref} className="flex h-full min-h-0 items-center gap-3">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <g transform={`rotate(-90 ${size / 2} ${size / 2})`}>
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            stroke="rgba(39,39,42,0.9)"
            strokeWidth={STROKE_W}
            fill="none"
          />
          {hasData &&
            filtered.map((s, i) => {
              const fraction = Math.min(1, Math.max(0, s.value / safeTotal));
              const len = fraction * C;
              const dash = `${len} ${Math.max(0, C - len)}`;
              const el = (
                <circle
                  key={i}
                  cx={size / 2}
                  cy={size / 2}
                  r={r}
                  stroke={s.color}
                  strokeWidth={STROKE_W}
                  fill="none"
                  strokeDasharray={dash}
                  strokeDashoffset={-acc}
                  strokeLinecap="round"
                />
              );
              acc += len;
              return el;
            })}
        </g>
        <text
          x={size / 2}
          y={size / 2 - (centerLabel ? 6 : 0)}
          dominantBaseline="middle"
          textAnchor="middle"
          fontSize={centerLabel ? "13" : "15"}
          className="fill-zinc-100 font-semibold tabular-nums"
        >
          {hasData ? formatBytes(safeTotal) : "0 B"}
        </text>
        {centerLabel && (
          <text
            x={size / 2}
            y={size / 2 + 12}
            dominantBaseline="middle"
            textAnchor="middle"
            fontSize="9"
            className="fill-zinc-500 uppercase tracking-wider"
          >
            {centerLabel}
          </text>
        )}
      </svg>
      <div className="flex-1 space-y-1.5">
        {hasData ? (
          filtered.map((s) => {
            const pct = Math.min(100, Math.max(0, Math.round((s.value / safeTotal) * 100)));
            return (
              <div key={s.label} className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-2">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: s.color }} />
                  <span className="text-zinc-400">{s.label}</span>
                </div>
                <span className="tabular-nums text-zinc-200">
                  {pct}% / {formatBytes(s.value)}
                </span>
              </div>
            );
          })
        ) : (
          <div className="text-xs text-zinc-600">{t("dashboard.charts.noData")}</div>
        )}
      </div>
    </div>
  );
};

/** Props change only with the disk figures, not with every CPU sample the page re-renders for. */
export const DonutChart = React.memo(DonutChartImpl);
