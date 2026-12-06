import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { useTerminalFontSize } from "../../lib/terminalSettings";

interface TerminalViewerProps {
  logs: string;
}

const MIN_OVERLAP_CHARS = 64;
const PROBE_CHARS = 256;
const MAX_PROBE_ATTEMPTS = 16;

function regionEquals(
  a: string,
  aStart: number,
  b: string,
  bStart: number,
  len: number
): boolean {
  if (len <= 0) return true;
  if (
    a.charCodeAt(aStart) !== b.charCodeAt(bStart) ||
    a.charCodeAt(aStart + len - 1) !== b.charCodeAt(bStart + len - 1) ||
    a.charCodeAt(aStart + (len >> 1)) !== b.charCodeAt(bStart + (len >> 1))
  ) {
    return false;
  }
  for (let i = 1; i < len - 1; i++) {
    if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) {
      return false;
    }
  }
  return true;
}

function findTailWithAnchor(prev: string, next: string, anchorLen: number): string | null {
  const anchor = prev.slice(prev.length - anchorLen);
  let pos = next.lastIndexOf(anchor);
  let attempts = 0;

  while (pos >= 0 && attempts < MAX_PROBE_ATTEMPTS) {
    attempts += 1;
    const overlapLen = pos + anchorLen;
    if (overlapLen >= MIN_OVERLAP_CHARS && overlapLen <= prev.length) {
      const prevStart = prev.length - overlapLen;
      if (regionEquals(prev, prevStart, next, 0, pos)) {
        return next.slice(overlapLen);
      }
    }
    if (pos === 0) break;
    pos = next.lastIndexOf(anchor, pos - 1);
  }

  return null;
}

/**
 * Computes the un-written tail of `next` relative to `prev`.
 * Handles normal monotonic appends as well as sliding-window buffers where old
 * lines are evicted from the front at the 5,000-line cap, returning `null`
 * only when the buffer was replaced or cleared so a full reset is needed.
 */
function findIncrementalTail(prev: string, next: string): string | null {
  if (!prev) return null;
  if (next === prev) return "";
  if (next.startsWith(prev)) return next.slice(prev.length);

  if (next.length < MIN_OVERLAP_CHARS || prev.length < MIN_OVERLAP_CHARS) {
    return null;
  }

  const maxAnchor = Math.min(PROBE_CHARS, prev.length, next.length);
  const tail = findTailWithAnchor(prev, next, maxAnchor);
  if (tail !== null) return tail;

  if (maxAnchor > MIN_OVERLAP_CHARS) {
    return findTailWithAnchor(prev, next, MIN_OVERLAP_CHARS);
  }

  return null;
}

export const TerminalViewer: React.FC<TerminalViewerProps> = ({ logs }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const fontSize = useTerminalFontSize();
  // What the terminal currently shows. Streaming logs only ever grow (or evict
  // from the front at 5,000 lines), so only the new tail is appended.
  const writtenRef = useRef("");

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: false,
      disableStdin: true,
      fontSize,
      fontFamily: "'JetBrains Mono', 'Fira Code', Menlo, Consolas, monospace",
      theme: {
        background: "#09090b",
        foreground: "#f4f4f5",
        cursor: "#3b82f6",
        black: "#18181b",
        red: "#f43f5e",
        green: "#10b981",
        yellow: "#f59e0b",
        blue: "#3b82f6",
        magenta: "#d946ef",
        cyan: "#06b6d4",
        white: "#f4f4f5",
        brightBlack: "#71717a",
        brightRed: "#fb7185",
        brightGreen: "#34d399",
        brightYellow: "#fbbf24",
        brightBlue: "#60a5fa",
        brightMagenta: "#e879f9",
        brightCyan: "#22d3ee",
        brightWhite: "#ffffff",
      },
      convertEol: true,
      scrollback: 5000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);

    const safeFit = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fitAddon.fit();
      } catch {
        // ignore resize error on unmounted
      }
    };
    safeFit();

    // Support keyboard copy (Ctrl+C / Ctrl+Shift+C / Cmd+C) when text is selected
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && term.hasSelection()) {
        const text = term.getSelection();
        if (text) {
          navigator.clipboard.writeText(text).catch(() => {});
        }
        return false;
      }
      return true;
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    // A fresh terminal is empty, whatever an earlier instance had written.
    writtenRef.current = "";

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(safeFit) : null;
    ro?.observe(el);
    window.addEventListener("resize", safeFit);

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", safeFit);
      termRef.current = null;
      fitAddonRef.current = null;
      term.dispose();
    };
    // fontSize updates are applied dynamically in the effect below without recreating the terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== fontSize) {
      term.options.fontSize = fontSize;
      const el = containerRef.current;
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitAddonRef.current?.fit();
        } catch {
          // ignore fit error
        }
      }
    }
  }, [fontSize]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const prev = writtenRef.current;
    if (prev === logs) return;

    const tail = findIncrementalTail(prev, logs);
    if (tail !== null) {
      if (tail) term.write(tail);
    } else {
      // Replaced, cleared, or initial load: reset and write full buffer.
      term.reset();
      if (logs) term.write(logs);
      const el = containerRef.current;
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitAddonRef.current?.fit();
        } catch {
          // ignore fit error
        }
      }
    }
    writtenRef.current = logs;
  }, [logs]);

  return <div ref={containerRef} className="h-full w-full overflow-hidden" />;
};
