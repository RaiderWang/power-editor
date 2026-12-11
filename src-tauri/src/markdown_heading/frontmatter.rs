//! YAML frontmatter detection, aligned with `src/preview/frontmatter.ts` so headings inside the
//! block (`# comment`) are skipped exactly when the preview treats the block as frontmatter.

use regex::Regex;
use ropey::Rope;
use std::borrow::Cow;
use std::sync::OnceLock;

/// Only this many characters at the head are scanned (same bound as the preview).
const SCAN_LIMIT_CHARS: usize = 64 * 1024;

fn yaml_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // JS: /^(?!-\s)(?:[^\s:#][^:]*|["'][^"']*["']):(?:\s|$)/ — the `(?!-\s)` lookahead is done
    // by hand in `is_yaml_key_line` (the `regex` crate has no lookaround).
    RE.get_or_init(|| {
        Regex::new(r#"^(?:[^\s:#][^:]*|["'][^"']*["']):(?:\s|$)"#).expect("valid YAML key regex")
    })
}

fn is_yaml_key_line(line: &str) -> bool {
    let mut chars = line.chars();
    if chars.next() == Some('-') && chars.next().is_some_and(char::is_whitespace) {
        return false; // list item
    }
    yaml_key_re().is_match(line)
}

/// A line's text without its terminator (also strips the other breaks ropey recognises).
pub fn line_text(line: ropey::RopeSlice<'_>) -> Cow<'_, str> {
    match Cow::from(line) {
        Cow::Borrowed(s) => Cow::Borrowed(trim_terminator(s)),
        Cow::Owned(mut s) => {
            let keep = trim_terminator(&s).len();
            s.truncate(keep);
            Cow::Owned(s)
        }
    }
}

fn trim_terminator(s: &str) -> &str {
    s.trim_end_matches(['\n', '\r', '\u{0B}', '\u{0C}', '\u{85}', '\u{2028}', '\u{2029}'])
}

fn is_fence_line(text: &str, marker: &str) -> bool {
    text.strip_prefix(marker)
        .is_some_and(|rest| rest.trim_matches([' ', '\t']).is_empty())
}

/// Index of the line that closes a frontmatter block opening at line 0, or `None` when the
/// document does not start with valid frontmatter. Only lines `< line_limit` are considered.
pub fn frontmatter_close_line(rope: &Rope, line_limit: usize) -> Option<usize> {
    if line_limit < 2 {
        return None;
    }
    let first_cow = line_text(rope.line(0));
    let first: &str = &first_cow;
    let first = first.strip_prefix('\u{FEFF}').unwrap_or(first);
    if !is_fence_line(first, "---") {
        return None;
    }

    let total_chars = rope.len_chars();
    let mut consumed = rope.line(0).len_chars();
    let mut first_content: Option<String> = None;
    let mut has_content = false;

    for i in 1..line_limit {
        let slice = rope.line(i);
        let text = line_text(slice);
        consumed += slice.len_chars();
        if consumed > SCAN_LIMIT_CHARS {
            return None; // unterminated within the scan window
        }
        if is_fence_line(&text, "---") || is_fence_line(&text, "...") {
            // A close that ends exactly at the truncation point may be a cut-off artefact.
            if total_chars > SCAN_LIMIT_CHARS && consumed == SCAN_LIMIT_CHARS {
                return None;
            }
            if !has_content {
                return Some(i); // empty frontmatter (`---\n---`, or only blank lines)
            }
            return match first_content {
                Some(line) if is_yaml_key_line(&line) => Some(i),
                // Comment-only (`---\n# Heading\n---`) or non-key first line: not frontmatter.
                _ => None,
            };
        }
        if !text.trim().is_empty() {
            has_content = true;
            if first_content.is_none() && !text.trim_start().starts_with('#') {
                first_content = Some(text.into_owned());
            }
        }
    }
    None
}
