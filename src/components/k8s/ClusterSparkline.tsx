import React, { useMemo } from "react";

const SVG_W = 100;
const SVG_H = 32;

/** A single-series inline sparkline (change over time) drawn as a thin line. */
export const ClusterSparkline: React.FC<{
  data: number[];
  color: string;
  max?: number;
  className?: string;
  /** Tailwind height class; the default suits a full-size chart slot. */
  heightClass?: string;
}> = React.memo(({ data, color, max, className, heightClass = "h-8" }) => {
  const { fillPoints, linePoints } = useMemo(() => {
    if (data.length < 2) {
      return { fillPoints: "", linePoints: "" };
    }
    const hi = Math.max(max ?? 1, ...data, 1);
    const lo = Math.min(...data, 0);
    const span = hi - lo || 1;
    const step = SVG_W / (data.length - 1);
    const pts = data.map((v, i) => {
      const x = i * step;
      const y = SVG_H - ((v - lo) / span) * SVG_H;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    });
    const line = pts.join(" ");
    return {
      fillPoints: `0,${SVG_H} ${line} ${SVG_W},${SVG_H}`,
      linePoints: line,
    };
  }, [data, max]);

  if (data.length < 2) {
    return <div className={`${heightClass} ${className ?? ""}`} aria-hidden="true" />;
  }
  return (
    <svg
      viewBox={`0 0 ${SVG_W} ${SVG_H}`}
      preserveAspectRatio="none"
      className={`${heightClass} w-full ${className ?? ""}`}
      aria-hidden="true"
    >
      <polyline
        points={fillPoints}
        fill={color}
        fillOpacity="0.12"
        stroke="none"
      />
      <polyline
        points={linePoints}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
});
