import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { tokenizeDockerfileLine, type Token, type TokenKind } from "../../lib/dockerfileHighlight";
import type { LintSeverity } from "../../types";
import { cn } from "../../lib/utils";
import { useTranslation } from "../../i18n";

/** Pixel height of one editor line; the gutter, the highlight and the textarea share it. */
export const EDITOR_LINE_PX = 20;

const TOKEN_CLASS: Record<TokenKind, string> = {
  plain: "text-zinc-200",
  comment: "italic text-zinc-500",
  keyword: "font-semibold text-sky-300",
  flag: "text-amber-300",
  string: "text-emerald-300",
  variable: "text-fuchsia-300",
  number: "text-orange-300",
  operator: "text-zinc-400",
};

const MARK_CLASS: Record<LintSeverity, string> = {
  error: "bg-rose-400",
  warning: "bg-amber-400",
  info: "bg-sky-400",
};

/** Bounded LRU cache for per-line Dockerfile tokenization so edits only tokenize changed lines. */
const LINE_TOKEN_CACHE_MAX = 1000;
const lineTokenCache = new Map<string, Token[]>();

function tokenizeLineCached(line: string): Token[] {
  const hit = lineTokenCache.get(line);
  if (hit !== undefined) {
    lineTokenCache.delete(line);
    lineTokenCache.set(line, hit);
    return hit;
  }
  const tokens = tokenizeDockerfileLine(line);
  if (lineTokenCache.size >= LINE_TOKEN_CACHE_MAX) {
    const oldest = lineTokenCache.keys().next().value;
    if (oldest !== undefined) lineTokenCache.delete(oldest);
  }
  lineTokenCache.set(line, tokens);
  return tokens;
}

const HighlightedLine = React.memo<{ tokens: Token[] }>(({ tokens }) => (
  <div className="h-5">
    {tokens.map((tok, j) => (
      <span key={j} className={TOKEN_CLASS[tok.kind]}>
        {tok.text}
      </span>
    ))}
  </div>
));

export interface EditorMarker {
  line: number;
  severity: LintSeverity;
}

/** Asks the editor to select a line. A new nonce is needed to jump to the same line again. */
export interface JumpRequest {
  line: number;
  nonce: number;
}

/** 1-based line number and length of each line, in document order. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/**
 * Textarea over a highlighted copy of the same text, with line numbers. The
 * textarea is transparent and sits exactly over the highlight, so the caret
 * and selection stay native. Tab inserts two spaces; Ctrl+S calls onSave.
 */
export const DockerfileEditor: React.FC<{
  value: string;
  onChange: (next: string) => void;
  language: "dockerfile" | "plain";
  ariaLabel: string;
  markers?: EditorMarker[];
  jump?: JumpRequest | null;
  onSave?: () => void;
  height?: string;
}> = ({ value, onChange, language, ariaLabel, markers = [], jump = null, onSave, height = "h-[360px]" }) => {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);

  const normalizedValue = useMemo(() => value.replace(/\r\n?/g, "\n"), [value]);
  const lines = useMemo(() => normalizedValue.split("\n"), [normalizedValue]);
  const tokens = useMemo(
    () => (language === "dockerfile" ? lines.map(tokenizeLineCached) : null),
    [lines, language]
  );
  const markAt = useMemo(() => {
    const m = new Map<number, LintSeverity>();
    for (const x of markers) {
      const cur = m.get(x.line);
      if (!cur || rank(x.severity) > rank(cur)) m.set(x.line, x.severity);
    }
    return m;
  }, [markers]);

  // Keep the caret where Tab left it after the value changed.
  useLayoutEffect(() => {
    if (pendingCaret.current === null || !taRef.current) return;
    taRef.current.selectionStart = taRef.current.selectionEnd = pendingCaret.current;
    pendingCaret.current = null;
  }, [normalizedValue]);

  // Select a requested line and bring it into view.
  useEffect(() => {
    if (!jump || !taRef.current || !scrollRef.current) return;
    const ta = taRef.current;
    const starts = lineStarts(ta.value);
    const idx = Math.min(Math.max(jump.line, 1), starts.length) - 1;
    const start = starts[idx];
    const end = idx + 1 < starts.length ? starts[idx + 1] - 1 : ta.value.length;
    ta.focus();
    ta.setSelectionRange(start, end);
    scrollRef.current.scrollTop = Math.max(0, idx * EDITOR_LINE_PX - 80);
  }, [jump]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      onSave?.();
      return;
    }
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      const ta = e.currentTarget;
      const s = ta.selectionStart;
      const en = ta.selectionEnd;
      pendingCaret.current = s + 2;
      onChange(normalizedValue.slice(0, s) + "  " + normalizedValue.slice(en));
    }
  };

  return (
    <div
      ref={scrollRef}
      onClick={(e) => {
        if (e.target !== taRef.current) taRef.current?.focus();
      }}
      className={cn("flex cursor-text overflow-auto border border-zinc-800 bg-zinc-950 font-mono text-xs leading-5 rounded-none", height)}
    >
      <div className="sticky left-0 z-10 w-12 shrink-0 select-none border-r border-zinc-800 bg-zinc-900 text-right text-zinc-600">
        {lines.map((_, i) => {
          const mark = markAt.get(i + 1);
          const markTitle = mark
            ? t("builder.editor.markerTitle", { severity: t(`builder.files.lint.${mark}`), line: i + 1 })
            : undefined;
          return (
            <div key={i} className="relative h-5 pr-2" title={markTitle}>
              {mark && <span className={cn("absolute left-1 top-1.5 h-1.5 w-1.5", MARK_CLASS[mark])} aria-hidden />}
              {i + 1}
            </div>
          );
        })}
      </div>
      <div className="relative min-h-full w-max min-w-full">
        <div aria-hidden className="pointer-events-none whitespace-pre px-2">
          {tokens
            ? tokens.map((lineTokens, i) => <HighlightedLine key={i} tokens={lineTokens} />)
            : lines.map((line, i) => (
                <div key={i} className="h-5">
                  <span className="text-zinc-200">{line}</span>
                </div>
              ))}
        </div>
        <textarea
          ref={taRef}
          aria-label={ariaLabel}
          value={normalizedValue}
          spellCheck={false}
          wrap="off"
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          className="absolute inset-0 m-0 h-full w-full resize-none overflow-hidden whitespace-pre border-0 bg-transparent px-2 font-mono text-xs leading-5 text-transparent caret-zinc-200 outline-none selection:bg-indigo-500/30"
          style={{ tabSize: 2 }}
        />
      </div>
    </div>
  );
};

function rank(s: LintSeverity): number {
  return s === "error" ? 3 : s === "warning" ? 2 : 1;
}
