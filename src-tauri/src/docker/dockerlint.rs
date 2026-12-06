//! A small Dockerfile linter in the spirit of hadolint. Pure text analysis:
//! no shell parsing, so RUN checks look at words and are deliberately
//! conservative (a missed hint beats a false alarm).

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LintIssue {
    /// 1-based line of the instruction.
    pub line: u32,
    pub severity: Severity,
    /// hadolint-style rule code (e.g. `DL3007`).
    pub code: String,
    pub message: String,
}

const INSTRUCTIONS: &[&str] = &[
    "FROM", "RUN", "CMD", "LABEL", "MAINTAINER", "EXPOSE", "ENV", "ADD", "COPY", "ENTRYPOINT",
    "VOLUME", "USER", "WORKDIR", "ARG", "ONBUILD", "STOPSIGNAL", "HEALTHCHECK", "SHELL",
];

/// One logical instruction: continuation lines joined, comments dropped.
struct Instr {
    line: u32,
    keyword: String,
    args: String,
}

/// Finds an unquoted `<<` / `<<-` heredoc marker (not `<<<`).
fn find_heredoc_marker(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\\' => {
                    i += 2;
                    continue;
                }
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'<' if i + 1 < bytes.len() && bytes[i + 1] == b'<' => {
                    if i + 2 < bytes.len() && bytes[i + 2] == b'<' {
                        i += 3;
                        continue;
                    }
                    let after = line[i + 2..].trim_start_matches('-').trim_start();
                    let after = after
                        .strip_prefix('\'')
                        .or_else(|| after.strip_prefix('"'))
                        .unwrap_or(after);
                    let marker: String = after
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .collect();
                    if !marker.is_empty() {
                        return Some(marker);
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn instructions(text: &str) -> Vec<Instr> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut start = 0u32;
    // Heredoc bodies (`RUN <<EOF ... EOF`) are skipped as opaque text.
    let mut heredoc: Option<String> = None;
    for (i, raw) in text.lines().enumerate() {
        let n = i as u32 + 1;
        if let Some(end) = &heredoc {
            if raw.trim() == end {
                heredoc = None;
            }
            continue;
        }
        let t = raw.trim();
        if current.is_empty() && (t.is_empty() || t.starts_with('#')) {
            continue;
        }
        if !current.is_empty() && t.starts_with('#') {
            continue;
        }
        if current.is_empty() {
            start = n;
        }
        if let Some(body) = t.strip_suffix('\\') {
            current.push_str(body.trim_end());
            current.push(' ');
            continue;
        }
        current.push_str(t);
        let full = std::mem::take(&mut current);
        if let Some(marker) = find_heredoc_marker(&full) {
            heredoc = Some(marker);
        }
        let (kw, args) = match full.split_once(char::is_whitespace) {
            Some((k, a)) => (k.to_string(), a.trim().to_string()),
            None => (full.clone(), String::new()),
        };
        out.push(Instr { line: start, keyword: kw.to_ascii_uppercase(), args });
    }
    if !current.trim().is_empty() {
        let full = current.trim().to_string();
        let (kw, args) = full.split_once(char::is_whitespace).unwrap_or((&full, ""));
        out.push(Instr { line: start, keyword: kw.to_ascii_uppercase(), args: args.trim().to_string() });
    }
    out
}

fn issue(v: &mut Vec<LintIssue>, line: u32, severity: Severity, code: &str, message: impl Into<String>) {
    v.push(LintIssue { line, severity, code: code.to_string(), message: message.into() });
}

/// Words of an instruction with leading `--flag[=value]`s removed.
fn without_flags(args: &str) -> (Vec<&str>, Vec<&str>) {
    let mut flags = Vec::new();
    let mut rest = Vec::new();
    for w in args.split_whitespace() {
        if rest.is_empty() && w.starts_with("--") {
            flags.push(w);
        } else {
            rest.push(w);
        }
    }
    (flags, rest)
}

/// `RUN` command split on `&&`, `;` and `||` into word lists.
fn commands(run: &str) -> Vec<Vec<&str>> {
    let mut out = Vec::new();
    let mut cur = Vec::new();
    for w in run.split_whitespace() {
        if matches!(w, "&&" | "||" | ";" | "|") {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        let trimmed = w.trim_end_matches(';');
        cur.push(trimmed);
        if w.ends_with(';') && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn is_json_form(args: &str) -> bool {
    let a = args.trim();
    a.starts_with('[') && a.ends_with(']') && serde_json::from_str::<Vec<String>>(a).is_ok()
}

/// Splits `s` into shell-like words, keeping quoted spans intact.
fn shell_words(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if in_single {
            if c == '\'' {
                in_single = false;
            } else {
                cur.push(c);
            }
        } else if in_double {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            } else if c == '"' {
                in_double = false;
            } else {
                cur.push(c);
            }
        } else {
            match c {
                '\\' => {
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    }
                }
                '\'' => in_single = true,
                '"' => in_double = true,
                c if c.is_whitespace() => {
                    if !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                }
                _ => cur.push(c),
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn is_env_assign(w: &str) -> bool {
    w.split_once('=')
        .is_some_and(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

fn is_apt_yes_flag(w: &str) -> bool {
    matches!(w, "--yes" | "--assume-yes")
        || (w.starts_with('-')
            && !w.starts_with("--")
            && w[1..].contains('y')
            && w[1..].chars().all(|c| c.is_ascii_alphabetic()))
}

/// Lint a Dockerfile. Issues are sorted by line.
pub fn lint(text: &str) -> Vec<LintIssue> {
    let ins = instructions(text);
    let mut v = Vec::new();
    if ins.is_empty() {
        issue(&mut v, 1, Severity::Error, "DL0001", "The Dockerfile has no instructions");
        return v;
    }
    match ins.iter().find(|i| i.keyword != "ARG") {
        Some(first) if first.keyword != "FROM" => issue(
            &mut v,
            first.line,
            Severity::Error,
            "DL0002",
            "The first instruction must be FROM (only ARG may come before it)",
        ),
        None => issue(
            &mut v,
            ins.first().map(|i| i.line).unwrap_or(1),
            Severity::Error,
            "DL0002",
            "The Dockerfile must contain at least one FROM instruction",
        ),
        _ => {}
    }

    let mut stages: Vec<String> = Vec::new();
    let mut stage_index = 0usize;
    let mut workdir_set = false;
    let mut last_user: Option<(u32, String)> = None;
    let mut cmd_count = 0;
    let mut entry_count = 0;
    let mut has_pipefail_shell = false;
    let mut prev_run_line: Option<u32> = None;

    for (idx, i) in ins.iter().enumerate() {
        let kw = i.keyword.as_str();
        if !INSTRUCTIONS.contains(&kw) {
            issue(&mut v, i.line, Severity::Error, "DL0003", format!("Unknown instruction '{}'", i.keyword));
            continue;
        }
        if kw != "RUN" {
            prev_run_line = None;
        }
        match kw {
            "FROM" => {
                if stage_index > 0 {
                    if cmd_count > 1 {
                        issue(&mut v, i.line, Severity::Warning, "DL4003", "The previous stage has more than one CMD; only the last one counts");
                    }
                    if entry_count > 1 {
                        issue(&mut v, i.line, Severity::Warning, "DL4004", "The previous stage has more than one ENTRYPOINT; only the last one counts");
                    }
                }
                stage_index += 1;
                cmd_count = 0;
                entry_count = 0;
                workdir_set = false;
                last_user = None;
                has_pipefail_shell = false;
                let (_, rest) = without_flags(&i.args);
                let Some(image) = rest.first().copied() else {
                    issue(&mut v, i.line, Severity::Error, "DL0004", "FROM needs an image");
                    continue;
                };
                if let Some(name) = rest.get(2).filter(|_| rest.get(1).is_some_and(|k| k.eq_ignore_ascii_case("AS"))) {
                    let n = name.to_lowercase();
                    if stages.contains(&n) {
                        issue(&mut v, i.line, Severity::Error, "DL3024", format!("Stage name '{n}' is used twice"));
                    }
                    stages.push(n);
                } else {
                    stages.push(String::new());
                }
                let lower = image.to_lowercase();
                let is_stage = stages[..stages.len() - 1].iter().any(|s| !s.is_empty() && *s == lower);
                if lower == "scratch" || is_stage || image.contains('$') || image.contains('@') {
                    continue;
                }
                let tail = image.rsplit('/').next().unwrap_or(image);
                match tail.split_once(':') {
                    None => issue(&mut v, i.line, Severity::Warning, "DL3006", format!("Pin the base image version: '{image}' has no tag")),
                    Some((_, "latest")) => issue(&mut v, i.line, Severity::Warning, "DL3007", format!("Avoid ':latest' for '{image}'; pin a version")),
                    _ => {}
                }
            }
            "MAINTAINER" => issue(&mut v, i.line, Severity::Error, "DL4000", "MAINTAINER is deprecated; use LABEL org.opencontainers.image.authors=…"),
            "WORKDIR" => {
                workdir_set = true;
                let p = i.args.trim().trim_matches('"');
                if !p.starts_with('/') && !p.starts_with('$') && !p.is_empty() {
                    issue(&mut v, i.line, Severity::Warning, "DL3000", "Use an absolute WORKDIR path");
                }
            }
            "USER" => last_user = Some((i.line, i.args.trim().to_string())),
            "CMD" | "ENTRYPOINT" => {
                if kw == "CMD" {
                    cmd_count += 1;
                } else {
                    entry_count += 1;
                }
                if !i.args.is_empty() && !is_json_form(&i.args) {
                    issue(&mut v, i.line, Severity::Warning, "DL3025", format!("Use the JSON form for {kw} (e.g. [\"app\", \"--flag\"]) so signals reach the process"));
                }
            }
            "SHELL" => {
                if i.args.contains("pipefail") {
                    has_pipefail_shell = true;
                }
            }
            "ADD" => {
                let (flags, rest) = without_flags(&i.args);
                let _ = flags;
                if rest.len() >= 2 {
                    let srcs = &rest[..rest.len() - 1];
                    let fetched = |s: &str| s.contains("://") || s.starts_with("git@");
                    let archive = |s: &str| {
                        [".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tar.xz", ".txz", ".zip"].iter().any(|e| s.ends_with(e))
                    };
                    if srcs.iter().all(|s| !fetched(s) && !archive(s)) {
                        issue(&mut v, i.line, Severity::Warning, "DL3020", "Use COPY instead of ADD for local files and folders");
                    }
                }
            }
            "COPY" => {
                let (flags, rest) = without_flags(&i.args);
                if let Some(dest) = rest.last().filter(|_| rest.len() >= 2) {
                    let d = dest.trim_matches('"');
                    if !d.starts_with('/') && !d.starts_with('$') && !workdir_set && !is_json_form(&i.args) {
                        issue(&mut v, i.line, Severity::Warning, "DL3045", "COPY to a relative path without a WORKDIR set in this stage");
                    }
                }
                if let Some(from) = flags.iter().find_map(|f| f.strip_prefix("--from=")) {
                    let f = from.to_lowercase();
                    let known = stages[..stages.len().saturating_sub(1)].contains(&f);
                    let index = f.parse::<usize>().ok();
                    if let Some(n) = index {
                        if n + 1 >= stage_index {
                            issue(&mut v, i.line, Severity::Error, "DL3022", format!("COPY --from={n} must refer to an earlier stage"));
                        }
                    } else if !known && !f.contains(':') && !f.contains('/') && stages.last().is_some_and(|s| *s == f) {
                        issue(&mut v, i.line, Severity::Error, "DL3023", "COPY --from cannot refer to its own stage");
                    }
                }
            }
            "ENV" | "ARG" => {
                const SECRETY: &[&str] = &["PASSWORD", "PASSWD", "SECRET", "TOKEN", "API_KEY", "PRIVATE_KEY", "ACCESS_KEY"];
                let words = shell_words(&i.args);
                let keys: Vec<&str> = if kw == "ENV" && !words.first().is_some_and(|w| w.contains('=')) {
                    words.first().map(|w| w.as_str()).into_iter().collect()
                } else {
                    words
                        .iter()
                        .filter_map(|w| w.split('=').next())
                        .filter(|k| !k.is_empty())
                        .collect()
                };
                for raw_name in keys {
                    let name = raw_name.to_uppercase();
                    if SECRETY.iter().any(|s| name.contains(s)) {
                        issue(&mut v, i.line, Severity::Warning, "DL3062", format!("'{name}' looks like a secret; {kw} values stay in the image history — use a build secret (--secret) instead"));
                    }
                }
            }
            "EXPOSE" => {
                for p in i.args.split_whitespace() {
                    let port = p.split('/').next().unwrap_or_default();
                    let ok = port.split('-').all(|n| n.starts_with('$') || n.parse::<u16>().is_ok_and(|x| x > 0));
                    if !ok {
                        issue(&mut v, i.line, Severity::Error, "DL3011", format!("Invalid port '{p}' in EXPOSE"));
                    }
                }
            }
            "RUN" => {
                if let Some(prev) = prev_run_line {
                    issue(&mut v, i.line, Severity::Info, "DL3059", format!("Consecutive RUN instructions (line {prev}); consider joining them to save a layer"));
                }
                prev_run_line = Some(i.line);
                let (_, rest) = without_flags(&i.args);
                let body = rest.join(" ");
                if is_json_form(&body) {
                    continue;
                }
                let cmds = commands(&body);
                if body.contains(" | ") && !has_pipefail_shell && !body.contains("pipefail") {
                    issue(&mut v, i.line, Severity::Warning, "DL4006", "A pipe hides failures of earlier commands; add `set -o pipefail &&` or SHELL [\"/bin/bash\", \"-o\", \"pipefail\", \"-c\"]");
                }
                let mut apt_installs = false;
                for c in &cmds {
                    let mut c: &[&str] = c;
                    while c.first().is_some_and(|w| is_env_assign(w)) {
                        c = &c[1..];
                    }
                    let w0 = c.first().copied().unwrap_or_default();
                    match w0 {
                        "sudo" => issue(&mut v, i.line, Severity::Error, "DL3004", "Do not use sudo; switch with USER instead"),
                        "cd" => issue(&mut v, i.line, Severity::Warning, "DL3003", "Use WORKDIR instead of `cd`"),
                        "apt" => issue(&mut v, i.line, Severity::Warning, "DL3027", "Use apt-get or apt-cache instead of apt in scripts"),
                        _ => {}
                    }
                    // Look past `sudo` (and any env vars after it) for the package-manager checks.
                    let mut c: &[&str] = if w0 == "sudo" { &c[1..] } else { c };
                    while c.first().is_some_and(|w| is_env_assign(w)) {
                        c = &c[1..];
                    }
                    let w0 = c.first().copied().unwrap_or_default();
                    if w0 == "apt-get" && c.contains(&"install") {
                        apt_installs = true;
                        if !c.iter().any(|w| is_apt_yes_flag(w)) {
                            issue(&mut v, i.line, Severity::Warning, "DL3014", "Use `apt-get install -y` so the build cannot stop at a prompt");
                        }
                        if !c.contains(&"--no-install-recommends") {
                            issue(&mut v, i.line, Severity::Info, "DL3015", "Add --no-install-recommends to avoid extra packages");
                        }
                    }
                    if w0 == "apk" && c.contains(&"add") && !c.contains(&"--no-cache") {
                        issue(&mut v, i.line, Severity::Info, "DL3019", "Use `apk add --no-cache` instead of keeping the package index");
                    }
                    if matches!(w0, "pip" | "pip3") && c.contains(&"install") && !c.contains(&"--no-cache-dir") {
                        issue(&mut v, i.line, Severity::Info, "DL3042", "Use `pip install --no-cache-dir` to keep the layer small");
                    }
                }
                if apt_installs && !body.contains("/var/lib/apt/lists") && !i.args.contains("--mount=type=cache") {
                    issue(&mut v, i.line, Severity::Info, "DL3009", "Delete /var/lib/apt/lists/* after installing to keep the layer small");
                }
            }
            _ => {}
        }
        let _ = idx;
    }
    if cmd_count > 1 {
        let line = ins.iter().rev().find(|i| i.keyword == "CMD").map(|i| i.line).unwrap_or(1);
        issue(&mut v, line, Severity::Warning, "DL4003", "More than one CMD in the last stage; only the last one counts");
    }
    if entry_count > 1 {
        let line = ins.iter().rev().find(|i| i.keyword == "ENTRYPOINT").map(|i| i.line).unwrap_or(1);
        issue(&mut v, line, Severity::Warning, "DL4004", "More than one ENTRYPOINT in the last stage; only the last one counts");
    }
    if let Some((line, user)) = last_user {
        let u = user.split(':').next().unwrap_or_default();
        if u == "root" || u == "0" {
            issue(&mut v, line, Severity::Warning, "DL3002", "The final USER is root; switch to an unprivileged user");
        }
    }
    v.sort_by_key(|i| i.line);
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codes(text: &str) -> Vec<String> {
        lint(text).into_iter().map(|i| i.code).collect()
    }

    #[test]
    fn clean_dockerfile_has_no_issues() {
        let df = "# syntax=docker/dockerfile:1\nFROM golang:1.23 AS build\nWORKDIR /src\nCOPY . .\nRUN go build -o /app\n\nFROM gcr.io/distroless/static:nonroot\nCOPY --from=build /app /app\nUSER nonroot\nENTRYPOINT [\"/app\"]\n";
        assert!(lint(df).is_empty(), "{:?}", lint(df));
    }

    #[test]
    fn common_mistakes_are_reported() {
        let df = "FROM ubuntu\nMAINTAINER me\nRUN apt-get update\nRUN sudo apt-get install curl\nRUN cd /x && make\nADD . /app\nCOPY a.txt rel/\nENV DB_PASSWORD=x\nEXPOSE 99999\nCMD node server.js\nUSER root\n";
        let c = codes(df);
        for want in ["DL3006", "DL4000", "DL3059", "DL3004", "DL3014", "DL3015", "DL3009", "DL3003", "DL3020", "DL3045", "DL3062", "DL3011", "DL3025", "DL3002"] {
            assert!(c.contains(&want.to_string()), "missing {want} in {c:?}");
        }
    }

    #[test]
    fn structure_errors() {
        assert_eq!(codes(""), vec!["DL0001"]);
        assert!(codes("RUN echo hi\nFROM x:1\n").contains(&"DL0002".to_string()));
        assert!(codes("ARG V=1\nFROM alpine:${V}\n").is_empty());
        assert!(codes("FROM a:1\nFROBNICATE\n").contains(&"DL0003".to_string()));
        assert!(codes("FROM a:1 AS x\nFROM b:1 AS X\n").contains(&"DL3024".to_string()));
        assert!(codes("FROM a:latest\n").contains(&"DL3007".to_string()));
        assert!(codes("FROM a:1\nRUN curl x | sh\n").contains(&"DL4006".to_string()));
        assert!(!codes("FROM a:1\nSHELL [\"/bin/bash\", \"-o\", \"pipefail\", \"-c\"]\nRUN curl x | sh\n").contains(&"DL4006".to_string()));
    }

    #[test]
    fn continuations_and_heredocs_keep_lines() {
        let df = "FROM a:1\nRUN <<EOF\ncd /tmp\nsudo x\nEOF\nRUN apt-get install -y \\\n  --no-install-recommends curl \\\n  && rm -rf /var/lib/apt/lists/*\n";
        let issues = lint(df);
        assert!(issues.iter().all(|i| i.code != "DL3004" && i.code != "DL3003"), "{issues:?}");
        assert!(issues.iter().all(|i| i.code != "DL3014" && i.code != "DL3009"), "{issues:?}");
        assert_eq!(issues.iter().find(|i| i.code == "DL3059").map(|i| i.line), Some(6));
    }
}
