/**
 * Dockerfile syntax tokens for the editor overlay. Pure text analysis: every
 * line is split into segments whose texts concatenate back to the line, so the
 * overlay always lines up with the textarea underneath.
 */

export type TokenKind = "plain" | "comment" | "keyword" | "flag" | "string" | "variable" | "number" | "operator";

export interface Token {
  text: string;
  kind: TokenKind;
}

export const DOCKERFILE_KEYWORDS: ReadonlySet<string> = new Set([
  "FROM", "RUN", "CMD", "LABEL", "MAINTAINER", "EXPOSE", "ENV", "ADD", "COPY", "ENTRYPOINT",
  "VOLUME", "USER", "WORKDIR", "ARG", "ONBUILD", "STOPSIGNAL", "HEALTHCHECK", "SHELL",
]);

/** Inline pieces inside instruction arguments, in priority order. */
const INLINE = /"(?:[^"\\]|\\.)*"?|'[^']*'?|\$\{[^}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|--[A-Za-z][\w-]*(?:=[^\s]*)?|&&|\|\||\|\d+|\b\d+\b|\\$|[&|;]/g;

function classify(piece: string): TokenKind {
  if (piece.startsWith('"') || piece.startsWith("'")) return "string";
  if (piece.startsWith("$")) return "variable";
  if (piece.startsWith("--")) return "flag";
  if (piece === "&&" || piece === "||" || piece === "|" || piece === ";" || piece === "&") return "operator";
  if (/^\d+$/.test(piece)) return "number";
  return "plain";
}

/** Splits one Dockerfile line into coloured segments. Concatenated text equals the input. */
export function tokenizeDockerfileLine(line: string): Token[] {
  const trimmed = line.trimStart();
  if (trimmed === "") return line === "" ? [] : [{ text: line, kind: "plain" }];
  const lead = line.slice(0, line.length - trimmed.length);
  if (trimmed.startsWith("#")) return [{ text: lead, kind: "plain" }, { text: trimmed, kind: "comment" }];

  const out: Token[] = [];
  if (lead) out.push({ text: lead, kind: "plain" });
  const word = /^[A-Za-z]+/.exec(trimmed);
  let rest = trimmed;
  if (word && DOCKERFILE_KEYWORDS.has(word[0].toUpperCase())) {
    out.push({ text: word[0], kind: "keyword" });
    rest = trimmed.slice(word[0].length);
  }

  let last = 0;
  for (const m of rest.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: rest.slice(last, at), kind: "plain" });
    out.push({ text: m[0], kind: classify(m[0]) });
    last = at + m[0].length;
  }
  if (last < rest.length) out.push({ text: rest.slice(last), kind: "plain" });
  return out.filter((t) => t.text !== "");
}

/** Tokens for every line of a file (CRLF normalized to LF, split on "\n"). */
export function highlightDockerfile(text: string): Token[][] {
  return text.replace(/\r\n?/g, "\n").split("\n").map(tokenizeDockerfileLine);
}
