import { useEffect, useRef } from "react";

/**
 * Runs `callback` every `ms` while the window is visible, and once more as soon
 * as it becomes visible again so a figure that kept counting (elapsed time) or
 * went stale (a poll) catches up at once. A window hidden to the tray fires
 * nothing, so a 1s elapsed-time tick no longer re-renders its component 3600
 * times an hour for nobody to see. `ms === null` turns the timer off.
 */
export function useVisibleInterval(callback: () => void, ms: number | null): void {
  const saved = useRef(callback);
  saved.current = callback;

  useEffect(() => {
    if (ms === null) return;
    const tick = () => {
      if (typeof document === "undefined" || !document.hidden) saved.current();
    };
    const id = window.setInterval(tick, ms);
    const onVisible = () => {
      if (!document.hidden) saved.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ms]);
}
