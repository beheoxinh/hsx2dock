/**
 * Unit tests for the Dockerfile highlighter. Run with:
 * node --test src/lib/dockerfileHighlight.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { highlightDockerfile, tokenizeDockerfileLine } from "./dockerfileHighlight.ts";

const kinds = (line: string) => tokenizeDockerfileLine(line).map((t) => [t.text, t.kind]);

test("segments always concatenate back to the line", () => {
  const samples = [
    "",
    "   ",
    "# comment here",
    "  RUN apt-get install -y \"curl wget\" && rm -rf /var/lib/apt/lists/*",
    "COPY --from=build --chown=app:app /src/app ./app",
    "ENV PATH=${PATH}:/opt/bin $HOME 'single quoted'",
    "FROM node:22-alpine AS deps",
    "RUN echo \"unterminated",
    "\tWORKDIR /app",
  ];
  for (const s of samples) {
    const joined = tokenizeDockerfileLine(s).map((t) => t.text).join("");
    assert.equal(joined, s);
  }
});

test("comment lines are a comment token after the indent", () => {
  assert.deepEqual(kinds("  # hello RUN"), [["  ", "plain"], ["# hello RUN", "comment"]]);
});

test("instruction keywords are case-insensitive, arguments are not keywords", () => {
  const k = kinds("from node:22 as deps");
  assert.deepEqual(k[0], ["from", "keyword"]);
  assert.ok(!k.some(([text, kind]) => kind === "keyword" && text !== "from"));
  assert.deepEqual(kinds("RUN")[0], ["RUN", "keyword"]);
  assert.deepEqual(kinds("FROBNICATE x"), [["FROBNICATE x", "plain"]]);
});

test("flags, strings, variables and numbers are marked", () => {
  const k = kinds("COPY --from=build \"a b\" ${VERSION} $HOME 80");
  assert.ok(k.some(([t, kind]) => t === "--from=build" && kind === "flag"));
  assert.ok(k.some(([t, kind]) => t === "\"a b\"" && kind === "string"));
  assert.ok(k.some(([t, kind]) => t === "${VERSION}" && kind === "variable"));
  assert.ok(k.some(([t, kind]) => t === "$HOME" && kind === "variable"));
  assert.ok(k.some(([t, kind]) => t === "80" && kind === "number"));
});

test("chain operators are operator tokens", () => {
  const k = kinds("RUN a && b || c ; d");
  assert.ok(k.some(([t, kind]) => t === "&&" && kind === "operator"));
  assert.ok(k.some(([t, kind]) => t === "||" && kind === "operator"));
});

test("highlightDockerfile returns one token list per line", () => {
  const lines = highlightDockerfile("FROM a:1\n# c\n\nRUN x");
  assert.equal(lines.length, 4);
  assert.equal(lines[2].length, 0);
  assert.equal(lines[3][0].kind, "keyword");
});
