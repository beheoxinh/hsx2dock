import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import {
  X,
  FileText,
  Search,
  Copy,
  Check,
  RefreshCw,
  Pause,
  Play,
  Filter,
  Layers,
  ArrowDown,
} from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { t as translateGlobal, useTranslation } from "../../i18n";
import type { ContainerItem } from "../../types";
import { mergeLogChunk, nextSince, parseDockerTime, type LogBuffer } from "../../lib/logMerge";

interface GroupLogsModalProps {
  isOpen: boolean;
  onClose: () => void;
  groupName: string;
  containers: ContainerItem[];
  /** Render inline (filling the parent) instead of as a modal overlay. */
  embedded?: boolean;
}

interface LogLine {
  id: string;
  containerId: string;
  containerName: string;
  color: string;
  timestamp: string; // parsed ISO timestamp or raw line timestamp
  rawTime?: number;
  message: string;
}

/** One member's log call may not hang the whole pass past this. */
const LOG_FETCH_TIMEOUT_MS = 15_000;
/** Newest lines kept on screen; the DOM and the parse stay bounded. */
const MAX_RENDERED_LINES = 1000;
/** Lines kept per member between refreshes; the live view grows up to this. */
const MAX_BUFFERED_LINES = 1000;
/** Upper bound for one incremental read (a burst between two refreshes). */
const INCREMENTAL_TAIL = "1000";
/** Bounded FIFO capacity for parsed log lines so the cache never clears wholesale. */
const MAX_PARSED_LINE_CACHE = 4000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(translateGlobal("containers.groupLogs.timedOut", { seconds: ms / 1000 }))),
      ms
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Deterministic distinct badge colors for container tags & log line prefixes
const TAG_COLORS = [
  {
    bg: "bg-sky-500/15",
    text: "text-sky-300",
    border: "border-sky-500/30",
    badge: "bg-sky-500 text-slate-950 font-bold",
    hex: "#38bdf8",
  },
  {
    bg: "bg-emerald-500/15",
    text: "text-emerald-300",
    border: "border-emerald-500/30",
    badge: "bg-emerald-500 text-slate-950 font-bold",
    hex: "#34d399",
  },
  {
    bg: "bg-violet-500/15",
    text: "text-violet-300",
    border: "border-violet-500/30",
    badge: "bg-violet-500 text-slate-950 font-bold",
    hex: "#a78bfa",
  },
  {
    bg: "bg-amber-500/15",
    text: "text-amber-300",
    border: "border-amber-500/30",
    badge: "bg-amber-500 text-slate-950 font-bold",
    hex: "#fbbf24",
  },
  {
    bg: "bg-rose-500/15",
    text: "text-rose-300",
    border: "border-rose-500/30",
    badge: "bg-rose-500 text-slate-950 font-bold",
    hex: "#fb7185",
  },
  {
    bg: "bg-teal-500/15",
    text: "text-teal-300",
    border: "border-teal-500/30",
    badge: "bg-teal-500 text-slate-950 font-bold",
    hex: "#2dd4bf",
  },
  {
    bg: "bg-fuchsia-500/15",
    text: "text-fuchsia-300",
    border: "border-fuchsia-500/30",
    badge: "bg-fuchsia-500 text-slate-950 font-bold",
    hex: "#e879f9",
  },
  {
    bg: "bg-indigo-500/15",
    text: "text-indigo-300",
    border: "border-indigo-500/30",
    badge: "bg-indigo-500 text-slate-950 font-bold",
    hex: "#818cf8",
  },
  {
    bg: "bg-orange-500/15",
    text: "text-orange-300",
    border: "border-orange-500/30",
    badge: "bg-orange-500 text-slate-950 font-bold",
    hex: "#fb923c",
  },
];

export const GroupLogsModal: React.FC<GroupLogsModalProps> = ({
  isOpen,
  onClose,
  groupName,
  containers,
  embedded = false,
}) => {
  const toast = useToast();
  const { t, lang } = useTranslation();
  // Filter chips: selected container IDs. Empty Set = "All"
  const [selectedContainerIds, setSelectedContainerIds] = useState<Set<string>>(new Set());
  const [tail, setTail] = useState<string>("100");
  const [searchTerm, setSearchTerm] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [logsByContainer, setLogsByContainer] = useState<Record<string, LogBuffer>>({});
  const [errorsByContainer, setErrorsByContainer] = useState<Record<string, string>>({});
  // Mirror of the buffers for the fetch pass, which must read the newest
  // `since` without re-creating its callback on every merge.
  const buffersRef = useRef<Record<string, LogBuffer>>({});
  // Bumped on every reset; a pass that started before it is discarded.
  const generationRef = useRef(0);
  const [autoScroll, setAutoScroll] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const parsedLineCacheRef = useRef<
    Map<string, { timestamp: string; rawTime?: number; message: string }>
  >(new Map());
  const containersRef = useRef(containers);
  containersRef.current = containers;
  const lineSeqRef = useRef(0);
  const lineKeysRef = useRef<Record<string, number[]>>({});

  // Stable membership key independent of member ordering or unrelated status ticks.
  const memberKey = useMemo(
    () => [...containers].map((c) => c.id).sort().join(","),
    [containers]
  );

  // Map each container to a fixed color palette
  const containerColors = useMemo(() => {
    const map: Record<string, (typeof TAG_COLORS)[number]> = {};
    containersRef.current.forEach((c, idx) => {
      map[c.id] = TAG_COLORS[idx % TAG_COLORS.length];
    });
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberKey]);

  // Fetch logs for all containers in the group. One pass at a time: with many
  // members a pass can outlast the 4s refresh, and overlapping passes would
  // race each other's results. Each call has a deadline, so one hung member
  // cannot keep the pass (and the inflight flag) open forever.
  //
  // The first pass reads the last `tail` lines; later passes ask each member
  // only for lines since the newest second already shown, so a refresh moves
  // a few new lines instead of re-reading and re-parsing the whole tail.
  const fetchInflight = useRef(false);
  const fetchAllLogs = useCallback(async () => {
    const activeContainers = containersRef.current;
    if (activeContainers.length === 0 || fetchInflight.current) return;
    fetchInflight.current = true;
    try {
      setLoading(true);
      const generation = generationRef.current;
      const before = buffersRef.current;
      const results = await Promise.allSettled(
        activeContainers.map((c) => {
          const since = nextSince(before[c.id]);
          return withTimeout(
            since === undefined
              ? api.getContainerLogs(c.id, tail, true)
              : api.getContainerLogs(c.id, INCREMENTAL_TAIL, true, since),
            LOG_FETCH_TIMEOUT_MS
          );
        })
      );
      if (generation !== generationRef.current) return;
      const current = buffersRef.current;
      const prevKeysMap = lineKeysRef.current;
      const next: Record<string, LogBuffer> = {};
      const nextKeysMap: Record<string, number[]> = {};
      const errors: Record<string, string> = {};
      let changed = Object.keys(current).length !== activeContainers.length;
      results.forEach((res, idx) => {
        const c = activeContainers[idx];
        const prev = current[c.id];
        if (res.status === "fulfilled") {
          // An incremental read that hit its cap may have skipped lines
          // between the previous view and this chunk: say so in the stream.
          let chunk = res.value;
          if (prev && chunk.split("\n").filter((l) => l.trim()).length >= Number(INCREMENTAL_TAIL)) {
            chunk = `${translateGlobal("containers.groupLogs.skippedLines", { count: INCREMENTAL_TAIL })}\n${chunk}`;
          }
          const nextBuf = mergeLogChunk(prev, chunk, MAX_BUFFERED_LINES);
          next[c.id] = nextBuf;
          if (nextBuf === prev && prevKeysMap[c.id]?.length === nextBuf.lines.length) {
            nextKeysMap[c.id] = prevKeysMap[c.id];
          } else {
            const prevKeys = prevKeysMap[c.id];
            let nextKeys: number[];
            if (!prev || !prevKeys || prevKeys.length !== prev.lines.length) {
              nextKeys = nextBuf.lines.map(() => ++lineSeqRef.current);
            } else {
              const minDrop = Math.max(0, prev.lines.length - nextBuf.lines.length);
              let drop = prev.lines.length;
              for (let d = minDrop; d <= prev.lines.length; d++) {
                const overlap = prev.lines.length - d;
                let match = true;
                for (let i = 0; i < overlap; i++) {
                  if (prev.lines[d + i] !== nextBuf.lines[i]) {
                    match = false;
                    break;
                  }
                }
                if (match) {
                  drop = d;
                  break;
                }
              }
              const keptCount = prev.lines.length - drop;
              nextKeys = prevKeys.slice(drop);
              for (let i = keptCount; i < nextBuf.lines.length; i++) {
                nextKeys.push(++lineSeqRef.current);
              }
            }
            nextKeysMap[c.id] = nextKeys;
          }
        } else {
          // Keep what is on screen; the error shows only for a member that
          // never loaded.
          if (prev) {
            next[c.id] = prev;
            if (prevKeysMap[c.id]) nextKeysMap[c.id] = prevKeysMap[c.id];
          }
          errors[c.id] = String(res.reason);
        }
        if (next[c.id] !== prev) changed = true;
      });
      // Unchanged buffers keep the old object so the parsed/aggregated view
      // is not rebuilt every 4s for nothing.
      if (changed && (Object.keys(next).length > 0 || Object.keys(current).length > 0)) {
        lineKeysRef.current = nextKeysMap;
        buffersRef.current = next;
        setLogsByContainer(next);
      }
      setErrorsByContainer((prev) => {
        const keys = Object.keys(errors);
        const same =
          keys.length === Object.keys(prev).length &&
          keys.every((k) => prev[k] === errors[k]);
        return same ? prev : errors;
      });
    } catch (err) {
      console.error("Failed to load group logs", err);
    } finally {
      fetchInflight.current = false;
      setLoading(false);
    }
  }, [memberKey, tail]);

  // A new tail size or a different member set starts from a fresh tail.
  useEffect(() => {
    generationRef.current += 1;
    buffersRef.current = {};
    lineKeysRef.current = {};
    setLogsByContainer({});
    setErrorsByContainer({});
  }, [memberKey, tail]);

  // A reset that landed while a pass was in flight was skipped by that
  // pass's guard; fetch again once it is done so the view refills.
  useEffect(() => {
    if (
      isOpen &&
      !loading &&
      Object.keys(logsByContainer).length === 0 &&
      Object.keys(errorsByContainer).length === 0
    ) {
      void fetchAllLogs();
    }
  }, [isOpen, loading, logsByContainer, errorsByContainer, fetchAllLogs]);

  // Initial fetch and auto-refresh timer
  useEffect(() => {
    if (!isOpen) return;
    fetchAllLogs();
  }, [isOpen, fetchAllLogs]);

  useEffect(() => {
    if (!isOpen || !autoRefresh) return;
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchAllLogs();
    }, 4000);
    return () => clearInterval(interval);
  }, [isOpen, autoRefresh, fetchAllLogs]);

  // Parse and aggregate logs from each container
  const aggregatedLines = useMemo(() => {
    const lines: LogLine[] = [];

    containers.forEach((c) => {
      // If user selected specific tags and this container is not selected, skip
      if (selectedContainerIds.size > 0 && !selectedContainerIds.has(c.id)) {
        return;
      }

      const buffer = logsByContainer[c.id];
      const error = errorsByContainer[c.id];
      const rawLines = buffer
        ? buffer.lines
        : error
        ? [t("containers.groupLogs.errorLine", { error })]
        : null;
      if (!rawLines) return;

      const cName = c.name.replace(/^\//, "");
      const color = containerColors[c.id]?.hex || "#94a3b8";

      const cache = parsedLineCacheRef.current;
      const lineKeys = buffer ? lineKeysRef.current[c.id] : undefined;

      rawLines.forEach((line, idx) => {
        if (!line.trim()) return;

        let parsed = cache.get(line);
        if (!parsed) {
          // Docker timestamp format: 2026-03-29T10:15:30.123456789Z message
          let timestamp = "";
          let message = line;
          let rawTime: number | undefined;

          const spaceIdx = line.indexOf(" ");
          if (spaceIdx > 19 && /^\d{4}/.test(line.slice(0, 4))) {
            const possibleDate = line.slice(0, spaceIdx);
            const t = parseDockerTime(possibleDate);
            if (!isNaN(t)) {
              rawTime = t;
              // Format nice time string: HH:mm:ss.SSS
              const d = new Date(t);
              timestamp =
                d.toTimeString().split(" ")[0] +
                "." +
                String(d.getMilliseconds()).padStart(3, "0");
              message = line.slice(spaceIdx + 1);
            }
          }
          parsed = { timestamp, rawTime, message };
          if (cache.size >= MAX_PARSED_LINE_CACHE) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
          }
          cache.set(line, parsed);
        }

        const seq = buffer ? (lineKeys?.[idx] ?? ++lineSeqRef.current) : "err";
        lines.push({
          id: `${c.id}-${seq}`,
          containerId: c.id,
          containerName: cName,
          color,
          timestamp: parsed.timestamp,
          rawTime: parsed.rawTime,
          message: parsed.message,
        });
      });
    });

    // Strict weak order: timestamped lines ascending, untimestamped lines after.
    lines.sort((a, b) => {
      if (a.rawTime !== undefined && b.rawTime !== undefined) {
        return a.rawTime - b.rawTime;
      }
      if (a.rawTime !== undefined) return -1;
      if (b.rawTime !== undefined) return 1;
      return 0;
    });

    return lines;
  }, [containers, logsByContainer, errorsByContainer, selectedContainerIds, containerColors, lang]);

  // Filter lines by search term
  const filteredLines = useMemo(() => {
    if (!searchTerm.trim()) return aggregatedLines;
    const q = searchTerm.toLowerCase();
    return aggregatedLines.filter(
      (l) =>
        l.message.toLowerCase().includes(q) ||
        l.containerName.toLowerCase().includes(q) ||
        l.timestamp.toLowerCase().includes(q)
    );
  }, [aggregatedLines, searchTerm]);

  // Auto-scroll to bottom when new logs arrive
  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [filteredLines, autoScroll]);

  const handleLogScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (!atBottom && autoScroll) {
      setAutoScroll(false);
    } else if (atBottom && !autoScroll) {
      setAutoScroll(true);
    }
  };

  // Toggle filter tags
  const toggleContainerTag = (id: string) => {
    setSelectedContainerIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const selectAll = () => {
    setSelectedContainerIds(new Set());
  };

  const handleCopy = async () => {
    const text = filteredLines
      .map(
        (l) =>
          `[${l.containerName}] ${l.timestamp ? `${l.timestamp} ` : ""}${l.message}`
      )
      .join("\n");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success(t("containers.groupLogs.copiedToast"));
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.error(t("containers.details.logsCopyFailed"), String(err));
    }
  };

  if (!isOpen) return null;

  const isAllSelected = selectedContainerIds.size === 0;
  const visibleLines =
    filteredLines.length > MAX_RENDERED_LINES
      ? filteredLines.slice(-MAX_RENDERED_LINES)
      : filteredLines;

  const panel = (
      <div
        className="h-full min-h-0 flex flex-col bg-zinc-950 overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-zinc-800/80 bg-zinc-900/95 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400 shrink-0">
              <Layers className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-white truncate tracking-tight">
                  {groupName}
                </h2>
                <span className="px-2 py-0.5 rounded-none text-[11px] font-medium bg-zinc-800 text-zinc-300 border border-zinc-700/50">
                  {containers.length === 1
                    ? t("containers.groupLogs.countOne")
                    : t("containers.groupLogs.countMany", { count: containers.length })}
                </span>
              </div>
              <p className="text-xs text-zinc-400 truncate">
                {t("containers.groupLogs.subtitle")}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Auto refresh button */}
            <Button
              variant={autoRefresh ? "secondary" : "outline"}
              size="sm"
              onClick={() => setAutoRefresh(!autoRefresh)}
              className="text-xs h-8 gap-1.5"
              title={
                autoRefresh
                  ? t("containers.groupLogs.pauseAutoRefresh")
                  : t("containers.groupLogs.resumeAutoRefresh")
              }
            >
              {autoRefresh ? (
                <>
                  <Pause className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300 font-medium">{t("containers.groupLogs.live")}</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 text-zinc-400" />
                  <span>{t("containers.groupLogs.paused")}</span>
                </>
              )}
            </Button>

            {/* Reload button */}
            <Button
              variant="outline"
              size="sm"
              onClick={() => fetchAllLogs()}
              disabled={loading}
              className="text-xs h-8 gap-1.5"
              title={t("containers.groupLogs.refreshTitle")}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-indigo-400" : ""}`} />
              <span className="hidden sm:inline">{t("common.app.refresh")}</span>
            </Button>

            {/* Copy button */}
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopy}
              className="text-xs h-8 gap-1.5"
              title={t("containers.groupLogs.copyTitle")}
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300">{t("common.app.copied")}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{t("common.app.copy")}</span>
                </>
              )}
            </Button>

            {/* Close button */}
            {!embedded && <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors ml-1 cursor-pointer"
              aria-label={t("containers.groupLogs.closeAria")}
            >
              <X className="w-5 h-5" />
            </button>}
          </div>
        </div>

        {/* Toolbar & Filter Chips */}
        <div className="px-6 py-3 border-b border-zinc-800/60 bg-zinc-900/30 flex flex-col gap-2.5 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Search Input */}
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" />
              <input
                type="text"
                placeholder={t("containers.groupLogs.searchPlaceholder")}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full bg-zinc-950/80 border border-zinc-800 rounded-lg pl-8.5 pr-8 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {/* Tail lines selector & Auto-scroll toggle */}
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5 text-xs text-zinc-400">
                <span className="text-zinc-500">{t("containers.groupLogs.linesLabel")}</span>
                <select
                  value={tail}
                  onChange={(e) => setTail(e.target.value)}
                  className="bg-zinc-900 border border-zinc-800 text-zinc-200 rounded-lg px-2 py-1 text-xs focus:outline-none focus:border-indigo-500"
                >
                  <option value="100">100</option>
                  <option value="200">200</option>
                  <option value="300">300</option>
                  <option value="500">500</option>
                </select>
              </div>

              <button
                type="button"
                onClick={() => {
                  const next = !autoScroll;
                  setAutoScroll(next);
                  if (next && scrollRef.current) {
                    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
                  }
                }}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                  autoScroll
                    ? "bg-indigo-500/15 border-indigo-500/30 text-indigo-300"
                    : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                }`}
                title={t("containers.groupLogs.autoScrollTitle")}
              >
                <ArrowDown className="w-3 h-3" />
                <span>{t("containers.groupLogs.autoScroll")}</span>
              </button>
            </div>
          </div>

          {/* Container Tag Chips Bar */}
          <div className="flex items-center gap-2 overflow-x-auto py-1 scrollbar-thin">
            <div className="flex items-center gap-1 text-xs text-zinc-500 font-medium mr-1 shrink-0">
              <Filter className="w-3 h-3" />
              <span>{t("containers.groupLogs.filterLabel")}</span>
            </div>

            {/* "All" Tag Chip */}
            <button
              type="button"
              onClick={selectAll}
              className={`px-3 py-1 rounded-lg text-xs font-semibold shrink-0 transition-all border cursor-pointer ${
                isAllSelected
                  ? "bg-indigo-600 text-white border-indigo-500 shadow-sm shadow-indigo-500/30"
                  : "bg-zinc-900/90 text-zinc-400 border-zinc-800 hover:text-zinc-200 hover:border-zinc-700"
              }`}
            >
              {t("containers.groupLogs.allContainers", { count: containers.length })}
            </button>

            {/* Individual Container Tags */}
            {containers.map((c) => {
              const isSelected = selectedContainerIds.has(c.id);
              const palette = containerColors[c.id] || TAG_COLORS[0];
              const cName = c.name.replace(/^\//, "");
              const isRunning = c.state === "running";

              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => toggleContainerTag(c.id)}
                  className={`group px-2.5 py-1 rounded-lg text-xs font-medium shrink-0 flex items-center gap-2 border transition-all cursor-pointer ${
                    isSelected
                      ? `${palette.bg} ${palette.text} ${palette.border} ring-1 ring-inset ${palette.border}`
                      : "bg-zinc-900/80 text-zinc-400 border-zinc-800 hover:text-zinc-200 hover:border-zinc-700"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isRunning ? "bg-emerald-400" : "bg-zinc-500"
                    }`}
                  />
                  <span className="font-mono text-[11px] truncate max-w-[140px]">
                    {cName}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Log Viewer Content */}
        <div
          ref={scrollRef}
          onScroll={handleLogScroll}
          className="flex-1 overflow-y-auto bg-zinc-950 p-4 font-mono text-xs leading-relaxed select-text"
        >
          {visibleLines.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-zinc-500 gap-2">
              <FileText className="w-8 h-8 opacity-40" />
              <p className="text-sm">
                {loading
                  ? t("containers.groupLogs.loading")
                  : searchTerm
                  ? t("containers.groupLogs.noMatch")
                  : t("containers.groupLogs.empty")}
              </p>
            </div>
          ) : (
            <div className="space-y-1">
              {visibleLines.map((line) => (
                <div
                  key={line.id}
                  className="flex items-start gap-2.5 hover:bg-zinc-900/50 px-2 py-0.5 rounded transition-colors group"
                >
                  {/* Container badge */}
                  <span
                    className="shrink-0 px-2 py-0.2 rounded text-[10px] font-semibold tracking-wide border cursor-default select-none transition-opacity"
                    style={{
                      color: line.color,
                      borderColor: `${line.color}40`,
                      backgroundColor: `${line.color}15`,
                    }}
                    title={t("containers.groupLogs.containerTitle", { name: line.containerName })}
                  >
                    {line.containerName}
                  </span>

                  {/* Timestamp if available */}
                  {line.timestamp && (
                    <span className="shrink-0 text-zinc-500 text-[11px] select-none font-mono">
                      {line.timestamp}
                    </span>
                  )}

                  {/* Log message */}
                  <span className="text-zinc-200 break-all whitespace-pre-wrap flex-1">
                    {line.message}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer info bar */}
        <div className="px-6 py-2.5 border-t border-zinc-800/80 bg-zinc-950 flex items-center justify-between text-[11px] text-zinc-400 shrink-0">
          <div>
            {t("containers.groupLogs.showingPrefix")}{" "}
            <span className="font-semibold text-zinc-200">{visibleLines.length}</span>
            {filteredLines.length > visibleLines.length && (
              <span>{" "}{t("containers.groupLogs.showingOfTotal", { total: filteredLines.length })}</span>
            )}{" "}
            {t("containers.groupLogs.showingLinesSuffix")}
            {selectedContainerIds.size > 0 && (
              <span>
                {" "}
                {t("containers.groupLogs.acrossPrefix")}{" "}
                <span className="font-semibold text-zinc-200">{selectedContainerIds.size}</span>{" "}
                {t("containers.groupLogs.filteredContainers")}
              </span>
            )}
          </div>
          {!embedded && (
            <div className="flex items-center gap-3">
              <span>{t("containers.groupLogs.pressEsc")}</span>
            </div>
          )}
        </div>
      </div>
  );
  if (embedded) return panel;
  return (
    <ModalShell
      open={isOpen}
      onClose={onClose}
      ariaLabel={t("containers.groupLogs.ariaLabel", { name: groupName })}
      className="w-full max-w-6xl h-[88vh] flex flex-col bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl overflow-hidden"
    >
      {panel}
    </ModalShell>
  );
};
