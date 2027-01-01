//! The text format `apply_patch` takes, parsed and applied in memory.
//!
//! One patch changes several files at once:
//!
//! ```text
//! *** Begin Patch
//! *** Add File: notes/new.txt
//! +first line
//! *** Update File: src/a.rs
//! *** Move to: src/b.rs
//! @@ fn main
//!  context line
//! -old line
//! +new line
//! *** Delete File: old.txt
//! *** End Patch
//! ```
//!
//! Nothing here touches the disk. [`parse`] turns text into [`Hunk`]s,
//! [`Hunk::touched`] names every path a hunk reaches (the permission gate asks
//! about each one before anything runs), and [`apply_update`] computes the new
//! text of one file so the caller can check every file before writing any.

const BEGIN: &str = "*** Begin Patch";
const END: &str = "*** End Patch";
const ADD: &str = "*** Add File: ";
const DELETE: &str = "*** Delete File: ";
const UPDATE: &str = "*** Update File: ";
const MOVE: &str = "*** Move to: ";
const END_OF_FILE: &str = "*** End of File";

/// One `@@` section of an update: the lines it expects (`old`), the lines that
/// replace them (`new`), and the optional header text that narrows where the
/// section starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    pub header: Option<String>,
    pub old: Vec<String>,
    pub new: Vec<String>,
    /// Marked `*** End of File`: the section is anchored at the end.
    pub at_end: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hunk {
    Add { path: String, content: String },
    Delete { path: String },
    Update { path: String, move_to: Option<String>, chunks: Vec<Chunk> },
}

/// How a touched path is changed. The gate treats an update like `edit`
/// and everything else like `write`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Touch {
    Add,
    Update,
    Delete,
    MoveFrom,
    MoveTo,
}

impl Hunk {
    /// Every path this hunk reaches, with what happens to it.
    pub fn touched(&self) -> Vec<(&str, Touch)> {
        match self {
            Hunk::Add { path, .. } => vec![(path, Touch::Add)],
            Hunk::Delete { path } => vec![(path, Touch::Delete)],
            Hunk::Update { path, move_to: None, .. } => vec![(path, Touch::Update)],
            Hunk::Update { path, move_to: Some(to), .. } => {
                vec![(path, Touch::MoveFrom), (to, Touch::MoveTo)]
            }
        }
    }
}

/// Every path a patch reaches, in order.
pub fn touched(hunks: &[Hunk]) -> Vec<(&str, Touch)> {
    hunks.iter().flat_map(Hunk::touched).collect()
}

/// Parse a patch. Strict about structure (one clear error naming the line),
/// forgiving about what models get wrong most: a missing `*** End Patch`, a
/// blank line inside a section standing for an empty context line, and a
/// patch wrapped in a code fence or a heredoc.
pub fn parse(text: &str) -> Result<Vec<Hunk>, String> {
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    while i < lines.len() && lines[i].trim() != BEGIN {
        // A fence or a `apply_patch <<'EOF'` line before the marker is noise.
        if !lines[i].trim().is_empty() && !is_wrapper(lines[i]) {
            return Err(format!(
                "patch must start with `{BEGIN}` (found `{}`)",
                clip(lines[i])
            ));
        }
        i += 1;
    }
    if i == lines.len() {
        return Err(format!("patch must start with `{BEGIN}` and end with `{END}`"));
    }
    i += 1;
    let mut hunks = Vec::new();
    while i < lines.len() {
        let line = lines[i];
        if line.trim() == END || line.trim().starts_with("```") || line.trim() == "EOF" {
            break;
        }
        if let Some(path) = line.strip_prefix(ADD) {
            let path = clean_path(path)?;
            i += 1;
            let mut content = String::new();
            while i < lines.len() && !is_marker(lines[i]) {
                match lines[i].strip_prefix('+') {
                    Some(rest) => {
                        content.push_str(rest);
                        content.push('\n');
                    }
                    None => {
                        return Err(format!(
                            "Add File {path}: every line must start with `+` (line {}: `{}`)",
                            i + 1,
                            clip(lines[i])
                        ))
                    }
                }
                i += 1;
            }
            hunks.push(Hunk::Add { path, content });
        } else if let Some(path) = line.strip_prefix(DELETE) {
            hunks.push(Hunk::Delete { path: clean_path(path)? });
            i += 1;
        } else if let Some(path) = line.strip_prefix(UPDATE) {
            let path = clean_path(path)?;
            i += 1;
            let mut move_to = None;
            if i < lines.len() {
                if let Some(to) = lines[i].strip_prefix(MOVE) {
                    move_to = Some(clean_path(to)?);
                    i += 1;
                }
            }
            let (chunks, next) = parse_chunks(&lines, i, &path)?;
            i = next;
            if chunks.is_empty() && move_to.is_none() {
                return Err(format!("Update File {path}: no changes (expected `@@` sections)"));
            }
            hunks.push(Hunk::Update { path, move_to, chunks });
        } else if line.trim().is_empty() {
            i += 1;
        } else {
            return Err(format!(
                "line {}: expected `*** Add File:`, `*** Update File:`, `*** Delete File:` or `{END}`, found `{}`",
                i + 1,
                clip(line)
            ));
        }
    }
    if hunks.is_empty() {
        return Err("patch changes no files".to_string());
    }
    Ok(hunks)
}

fn parse_chunks(lines: &[&str], mut i: usize, path: &str) -> Result<(Vec<Chunk>, usize), String> {
    let mut chunks: Vec<Chunk> = Vec::new();
    let mut current: Option<Chunk> = None;
    while i < lines.len() && !is_marker(lines[i]) {
        let line = lines[i];
        if let Some(header) = line.strip_prefix("@@") {
            if let Some(done) = current.take() {
                chunks.push(done);
            }
            let header = header.trim();
            current = Some(Chunk {
                header: (!header.is_empty() && !is_range_header(header)).then(|| header.to_string()),
                old: Vec::new(),
                new: Vec::new(),
                at_end: false,
            });
        } else if line.trim() == END_OF_FILE {
            if let Some(c) = current.as_mut() {
                c.at_end = true;
            }
        } else {
            // A section without its own `@@` is allowed for the first one.
            let c = current.get_or_insert(Chunk {
                header: None,
                old: Vec::new(),
                new: Vec::new(),
                at_end: false,
            });
            match line.chars().next() {
                Some(' ') => {
                    c.old.push(line[1..].to_string());
                    c.new.push(line[1..].to_string());
                }
                Some('-') => c.old.push(line[1..].to_string()),
                Some('+') => c.new.push(line[1..].to_string()),
                // A blank line is an empty context line.
                None => {
                    c.old.push(String::new());
                    c.new.push(String::new());
                }
                Some(_) => {
                    return Err(format!(
                        "Update File {path}: line {} must start with ` `, `-`, `+` or `@@` (found `{}`)",
                        i + 1,
                        clip(line)
                    ))
                }
            }
        }
        i += 1;
    }
    if let Some(done) = current.take() {
        chunks.push(done);
    }
    // A trailing blank line before the next marker is padding, not content.
    for c in chunks.iter_mut() {
        while c.old.last().is_some_and(String::is_empty)
            && c.new.last().is_some_and(String::is_empty)
            && c.old.len() > 1
        {
            c.old.pop();
            c.new.pop();
        }
    }
    Ok((chunks, i))
}

/// `-2,2 +2,2 @@`, the line-number header of a unified diff. It names no text
/// to find, and models write it from habit, so it is read as no header.
fn is_range_header(header: &str) -> bool {
    let inner = header.trim_end_matches("@@").trim();
    !inner.is_empty()
        && inner
            .split_whitespace()
            .all(|part| part.trim_start_matches(['-', '+']).split(',').all(|n| n.parse::<u32>().is_ok()))
}

fn is_marker(line: &str) -> bool {
    line.starts_with("*** ") && (line.starts_with(ADD) || line.starts_with(DELETE)
        || line.starts_with(UPDATE) || line.trim() == END
        || line.trim().starts_with("```"))
}

fn is_wrapper(line: &str) -> bool {
    let t = line.trim();
    t.starts_with("```") || t.starts_with("apply_patch") || t.starts_with("cat ")
}

fn clean_path(raw: &str) -> Result<String, String> {
    let p = raw.trim();
    if p.is_empty() {
        return Err("a file header names no path".to_string());
    }
    Ok(p.to_string())
}

fn clip(line: &str) -> String {
    line.chars().take(60).collect()
}

/// The new text of `original` with every chunk applied in order. Each chunk is
/// found at or after where the previous one ended, so two edits to the same
/// text land in the order written; failing that, in the one other place of the
/// file that has its lines and no chunk has touched, since a model does not
/// always go through a file from the top. A chunk that only inserts has no lines to
/// be found by, and stays where its header says. Matching is exact first, then ignoring
/// trailing whitespace, then ignoring indentation. A file's line endings and
/// final newline are kept.
pub fn apply_update(original: &str, chunks: &[Chunk], shown: &str) -> Result<String, String> {
    let crlf = original.contains("\r\n");
    let had_final_newline = original.is_empty() || original.ends_with('\n');
    let mut lines: Vec<String> = original
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
        .collect();
    if original.ends_with('\n') || original.is_empty() {
        lines.pop();
    }
    let on_disk = lines.clone();
    let mut cursor = 0usize;
    // Where the lines of the chunks before are now: first line and how many.
    let mut done: Vec<(usize, usize)> = Vec::new();
    // Once a chunk stood further up than the one before it, "after that one" says
    // nothing any more of where the next belongs.
    let mut in_order = true;
    for (n, chunk) in chunks.iter().enumerate() {
        // Where the lines under the first such header begin.
        let mut under = 0;
        let after_header = match &chunk.header {
            None => Some(cursor),
            Some(header) => {
                let is_it = |l: &String| l.trim() == header.trim();
                let after = lines[cursor..].iter().position(is_it).map(|at| cursor + at + 1);
                let places = lines.iter().filter(|l| is_it(l)).count();
                let missing = match chunk.old.is_empty() {
                    // Out of order, one of two headers is as likely as the other.
                    true => after.is_none() || (!in_order && places > 1),
                    // Further up it is for the lines of the chunk to say where it goes.
                    false => places == 0,
                };
                if missing && after.is_some() {
                    return Err(format!(
                        "{shown}: section {} header `{}` stands in {places} places. Put the sections in the order of the file, or give this one a line around the place",
                        n + 1,
                        clip(header)
                    ));
                }
                if missing {
                    return Err(format!(
                        "{shown}: section {} header `{}` not found after line {cursor}",
                        n + 1,
                        clip(header)
                    ));
                }
                under = lines.iter().position(is_it).map_or(0, |at| at + 1);
                after
            }
        };
        if chunk.old.is_empty() {
            // Pure insertion: after the header line, else at the end.
            let at = after_header.filter(|_| chunk.header.is_some()).unwrap_or(lines.len());
            put(&mut lines, &mut done, at, 0, &chunk.new);
            cursor = at + chunk.new.len();
            continue;
        }
        let next = after_header.filter(|_| in_order).and_then(|from| match chunk.at_end {
            true => find_from_end(&lines, &chunk.old, from),
            false => find(&lines, &chunk.old, from),
        });
        let Some(at) = next.or_else(|| find_only(&lines, &chunk.old, under, &done)) else {
            let show = |l: &[String]| l.iter().take(SHOWN_LINES).map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n");
            let advice = match closest(&on_disk, &chunk.old) {
                _ if find(&on_disk, &chunk.old, 0).is_some() => "The file has these lines, but in more than one place, above the header or the section before, or another section has changed them. Add lines around them that only that place has.".to_string(),
                Some(at) => format!(
                    "The closest the file has, from line {} on:\n{}\nRebuild the section from these lines, or read the file again.",
                    at + 1,
                    show(&on_disk[at..(at + chunk.old.len()).min(on_disk.len())])
                ),
                None => "Read the file again and rebuild the patch from its current text.".to_string(),
            };
            return Err(format!(
                "{shown}: section {} does not match the file. Expected these lines at or after line {}:\n{}\n{advice}",
                n + 1,
                after_header.unwrap_or(cursor) + 1,
                show(&chunk.old)
            ));
        };
        let len = chunk.old.len();
        put(&mut lines, &mut done, at, len, &chunk.new);
        if at >= cursor {
            cursor = at + chunk.new.len();
        } else {
            in_order = false;
            cursor = cursor.max(at + len) + chunk.new.len() - len;
        }
    }
    let eol = if crlf { "\r\n" } else { "\n" };
    let mut out = lines.join(eol);
    if !lines.is_empty() && had_final_newline {
        out.push_str(eol);
    }
    Ok(out)
}

/// How many lines of a section a message shows.
const SHOWN_LINES: usize = 12;

/// Put `new` in the place of `len` lines at `at`, and keep account of where the lines
/// of each chunk are.
fn put(lines: &mut Vec<String>, done: &mut Vec<(usize, usize)>, at: usize, len: usize, new: &[String]) {
    lines.splice(at..at + len, new.iter().cloned());
    for (start, _) in done.iter_mut().filter(|(start, _)| *start >= at + len) {
        *start = *start + new.len() - len;
    }
    done.push((at, new.len()));
}

/// The one place from line `under` on that has the lines of `old` and that no chunk has
/// touched. Lines found twice are found nowhere: either may be meant.
fn find_only(lines: &[String], old: &[String], under: usize, done: &[(usize, usize)]) -> Option<usize> {
    for mode in 0..3 {
        let mut from = under;
        let mut places = Vec::new();
        while let Some(at) = scan(lines, old, from, mode, false) {
            places.push(at);
            from = at + 1;
        }
        places.retain(|at| done.iter().all(|(start, len)| at + old.len() <= *start || start + len <= *at));
        match places[..] {
            [] => {}
            [at] => return Some(at),
            _ => return None,
        }
    }
    None
}

/// Where the file comes closest to `old`, as `edit` tells it too.
fn closest(lines: &[String], old: &[String]) -> Option<usize> {
    use super::fuzzy_edit::{resolve, MatchError};
    let text = lines.join("\n");
    match resolve(&text, &old.join("\n"), "") {
        Ok(found) => Some(text[..found.range.start].matches('\n').count()),
        Err(MatchError::NotFound { closest }) => closest.map(|(line, ..)| line - 1),
        Err(_) => None,
    }
}

fn find(lines: &[String], old: &[String], from: usize) -> Option<usize> {
    for mode in 0..3 {
        if let Some(at) = scan(lines, old, from, mode, false) {
            return Some(at);
        }
    }
    None
}

fn find_from_end(lines: &[String], old: &[String], from: usize) -> Option<usize> {
    for mode in 0..3 {
        if let Some(at) = scan(lines, old, from, mode, true) {
            return Some(at);
        }
    }
    None
}

fn scan(lines: &[String], old: &[String], from: usize, mode: u8, last: bool) -> Option<usize> {
    if old.len() > lines.len() || from > lines.len() - old.len() {
        return None;
    }
    let same = |a: &str, b: &str| match mode {
        0 => a == b,
        1 => a.trim_end() == b.trim_end(),
        _ => a.trim() == b.trim(),
    };
    let hit = |at: usize| old.iter().enumerate().all(|(k, o)| same(&lines[at + k], o));
    let range = from..=lines.len() - old.len();
    if last {
        range.rev().find(|at| hit(*at))
    } else {
        range.into_iter().find(|at| hit(*at))
    }
}

/// The added text of a patch as a `+++`/`+` diff, one file after another, for
/// the credential scan and the permission prompt. Removals are shown as `-`
/// lines so a person sees what goes.
pub fn render_diff(hunks: &[Hunk]) -> String {
    let mut out = String::new();
    for h in hunks {
        match h {
            Hunk::Add { path, content } => {
                out.push_str(&format!("+++ {path} (new file)\n"));
                for l in content.lines() {
                    out.push_str(&format!("+{l}\n"));
                }
            }
            Hunk::Delete { path } => out.push_str(&format!("--- {path} (deleted)\n")),
            Hunk::Update { path, move_to, chunks } => {
                match move_to {
                    Some(to) => out.push_str(&format!("+++ {to} (moved from {path})\n")),
                    None => out.push_str(&format!("+++ {path}\n")),
                }
                for c in chunks {
                    for l in &c.old {
                        if !c.new.contains(l) {
                            out.push_str(&format!("-{l}\n"));
                        }
                    }
                    for l in &c.new {
                        if !c.old.contains(l) {
                            out.push_str(&format!("+{l}\n"));
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(body: &str) -> String {
        format!("*** Begin Patch\n{body}*** End Patch\n")
    }

    #[test]
    fn parses_every_hunk_kind() {
        let p = patch(
            "*** Add File: a.txt\n+one\n+two\n\
             *** Update File: b.rs\n*** Move to: c.rs\n@@ fn main\n ctx\n-old\n+new\n\
             *** Delete File: d.txt\n",
        );
        let hunks = parse(&p).unwrap();
        assert_eq!(hunks.len(), 3);
        assert_eq!(hunks[0], Hunk::Add { path: "a.txt".into(), content: "one\ntwo\n".into() });
        match &hunks[1] {
            Hunk::Update { path, move_to, chunks } => {
                assert_eq!(path, "b.rs");
                assert_eq!(move_to.as_deref(), Some("c.rs"));
                assert_eq!(chunks[0].header.as_deref(), Some("fn main"));
                assert_eq!(chunks[0].old, ["ctx", "old"]);
                assert_eq!(chunks[0].new, ["ctx", "new"]);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(hunks[2], Hunk::Delete { path: "d.txt".into() });
        let paths: Vec<_> = touched(&hunks).iter().map(|(p, _)| *p).collect();
        assert_eq!(paths, ["a.txt", "b.rs", "c.rs", "d.txt"]);
    }

    #[test]
    fn refuses_malformed_patches_with_the_line() {
        assert!(parse("nothing here").unwrap_err().contains("must start"));
        assert!(parse(&patch("")).unwrap_err().contains("no files"));
        let bad_add = parse(&patch("*** Add File: a\nno plus\n")).unwrap_err();
        assert!(bad_add.contains("must start with `+`"), "{bad_add}");
        let bad_upd = parse(&patch("*** Update File: a\n@@\n?what\n")).unwrap_err();
        assert!(bad_upd.contains("must start with"), "{bad_upd}");
        let junk = parse(&patch("*** Rename File: a\n")).unwrap_err();
        assert!(junk.contains("expected"), "{junk}");
    }

    #[test]
    fn tolerates_a_fence_and_a_missing_end_marker() {
        let p = "```\n*** Begin Patch\n*** Delete File: x\n```\n";
        assert_eq!(parse(p).unwrap(), vec![Hunk::Delete { path: "x".into() }]);
        let ok = "*** Begin Patch\n*** Delete File: x\n";
        assert_eq!(parse(ok).unwrap(), vec![Hunk::Delete { path: "x".into() }]);
    }

    fn chunks(body: &str) -> Vec<Chunk> {
        match parse(&patch(&format!("*** Update File: f\n{body}"))).unwrap().remove(0) {
            Hunk::Update { chunks, .. } => chunks,
            _ => unreachable!(),
        }
    }

    #[test]
    fn applies_in_order_and_keeps_crlf_and_final_newline() {
        let c = chunks("@@\n a\n-b\n+B\n@@\n-d\n+D\n+E\n");
        let out = apply_update("a\r\nb\r\nc\r\nd\r\n", &c, "f").unwrap();
        assert_eq!(out, "a\r\nB\r\nc\r\nD\r\nE\r\n");
        let no_nl = apply_update("a\nb", &chunks("@@\n a\n-b\n+x\n"), "f").unwrap();
        assert_eq!(no_nl, "a\nx");
    }

    #[test]
    fn header_narrows_the_match_and_insertion_goes_after_it() {
        let c = chunks("@@ fn two\n-    x\n+    y\n");
        let src = "fn one\n    x\n}\nfn two\n    x\n}\n";
        let out = apply_update(src, &c, "f").unwrap();
        assert_eq!(out, "fn one\n    x\n}\nfn two\n    y\n}\n");
        let ins = chunks("@@ fn one\n+// hi\n");
        assert_eq!(apply_update("fn one\nbody\n", &ins, "f").unwrap(), "fn one\n// hi\nbody\n");
    }

    #[test]
    fn a_unified_diff_range_header_is_not_a_header() {
        let c = chunks("@@ -2,2 +2,2 @@\n-b\n+B\n");
        assert_eq!(c[0].header, None);
        assert_eq!(apply_update("a\nb\n", &c, "f").unwrap(), "a\nB\n");
        assert!(!is_range_header("fn main"));
    }

    #[test]
    fn matches_loosely_when_whitespace_differs() {
        let c = chunks("@@\n-  keep  \n+kept\n");
        assert_eq!(apply_update("x\nkeep\n", &c, "f").unwrap(), "x\nkept\n");
    }

    #[test]
    fn sections_may_come_in_any_order_where_there_is_only_one_place_for_them() {
        let src = "one\ntwo\nthree\nfour\nfive\n";
        let any = chunks("@@\n-four\n+FOUR\n+4\n@@\n-one\n+ONE\n@@\n-five\n+FIVE\n@@\n two\n-three\n+THREE\n");
        assert_eq!(apply_update(src, &any, "f").unwrap(), "ONE\ntwo\nTHREE\nFOUR\n4\nFIVE\n");
        // Under a header further up as well.
        let header = chunks("@@\n-four\n+FOUR\n@@ one\n-two\n+TWO\n");
        assert_eq!(apply_update(src, &header, "f").unwrap(), "one\nTWO\nthree\nFOUR\nfive\n");
        // All of a file taken out, line by line.
        let gone = chunks("@@\n-two\n@@\n-one\n@@\n-five\n@@\n-three\n-four\n");
        assert_eq!(apply_update(src, &gone, "f").unwrap(), "");
        for (src, patch) in [
            // Two places for it.
            ("x\nx\nend\n", "@@\n-end\n+END\n@@\n-x\n+y\n"),
            // The text another section has just put there.
            ("end\n", "@@\n-end\n+new\n@@\n-new\n+newer\n"),
            // After a step back the next `x` is as likely the one or the other.
            ("a\nx\nb\nx\n", "@@\n-b\n+B\n@@\n-a\n+A\n@@\n-x\n+X\n"),
            // An insertion stays where its header is, and that is not behind it.
            ("fn main() {\n}\n", "@@ fn main() {\n+let a = 1;\n@@ fn main() {\n+let b = a;\n"),
            ("h\nx\n", "@@ h\n x\n+y\n@@ h\n x\n+y\n"),
            ("a\nh\nb\nh\n", "@@\n-b\n+B\n@@\n-a\n+A\n@@ h\n+n\n"),
            // It says under which header, and there the line is not.
            ("fn a() {\nx();\n}\nfn b() {\ny();\n}\n", "@@ fn b() {\n-x();\n+z();\n"),
        ] {
            assert!(apply_update(src, &chunks(patch), "f").is_err(), "{patch}");
        }
        let err = apply_update("a\nh\nb\nh\n", &chunks("@@\n-b\n+B\n@@\n-a\n+A\n@@ h\n+n\n"), "f").unwrap_err();
        assert!(err.contains("header `h` stands in 2 places"), "{err}");
        // And it does not show the very lines it has just said are not there.
        let err = apply_update("h\nx\n", &chunks("@@ h\n x\n+y\n@@ h\n x\n+y\n"), "f").unwrap_err();
        assert!(err.contains("another section has changed them") && !err.contains("closest"), "{err}");
    }

    /// "Read the file again" cost a step each time, where the lines were at hand.
    #[test]
    fn a_section_that_does_not_match_is_shown_what_the_file_has() {
        let src = "fn a() {}\n\nfn keep_alive(&self, id: &str, on: bool) {\n    let p = self.preset(id);\n}\n";
        let err = apply_update(src, &chunks("@@\n-fn keep_alive(&self, id: str) {\n     let p = self.preset(id);\n"), "f").unwrap_err();
        assert!(err.contains("from line 3 on:\n  fn keep_alive(&self, id: &str, on: bool) {\n      let p = self.preset(id);\n"), "{err}");
        // As it is on disk: nothing of a patch that fails is written.
        let err = apply_update("one\ntwo words\n", &chunks("@@\n-one\n+1\n+1b\n@@\n-two wordz here\n+2\n"), "f").unwrap_err();
        assert!(err.contains("from line 2 on:\n  two words\n"), "{err}");
    }

    #[test]
    fn a_section_that_does_not_match_is_an_error_naming_it() {
        let err = apply_update("a\nb\n", &chunks("@@\n-zzz\n+y\n"), "f").unwrap_err();
        assert!(err.contains("section 1 does not match"), "{err}");
        let hdr = apply_update("a\n", &chunks("@@ nope\n-a\n+b\n"), "f").unwrap_err();
        assert!(hdr.contains("header `nope` not found"), "{hdr}");
    }

    #[test]
    fn render_diff_lists_added_lines_per_file() {
        let h = parse(&patch("*** Add File: n.txt\n+key\n*** Update File: u\n@@\n-a\n+b\n")).unwrap();
        let d = render_diff(&h);
        assert!(d.contains("+++ n.txt") && d.contains("+key") && d.contains("+++ u") && d.contains("-a") && d.contains("+b"), "{d}");
    }
}
