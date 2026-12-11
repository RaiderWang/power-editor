//! Heading text parsing and matching. Mirrors the frontend so a link anchor resolves to the
//! same heading in the editor (Rust, whole rope) as in the preview (DOM):
//! - `atx_heading_text`  <-> `atxHeadingText`  (`src/extensions/markdownLinkParse.ts`)
//! - `slugify`           <-> `slugify`         (`src/utils/linkTarget.ts`)
//! - `Wanted::matches`   <-> `headingMatches`  (`src/utils/linkTarget.ts`)

use regex::Regex;
use std::sync::OnceLock;

fn atx_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$").expect("valid ATX regex")
    })
}

fn slug_strip_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // `\p{L}` / `\p{N}` (NOT `\w`, which would keep `_`), exactly like the JS `/u` regex.
    RE.get_or_init(|| Regex::new(r"[^\p{L}\p{N}\s-]").expect("valid slug regex"))
}

fn whitespace_run_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").expect("valid whitespace regex"))
}

/// Text of an ATX heading line (`## Title ##` -> `Title`), `None` when the line is not one.
/// `line` must not contain its line terminator.
pub fn atx_heading_text(line: &str) -> Option<&str> {
    // Fast path: nearly every line of a big file is not a heading, so skip the regex unless the
    // line starts with `#` after at most 3 spaces of indent.
    let indent = line.bytes().take_while(|&b| b == b' ').count();
    if indent > 3 || line.as_bytes().get(indent) != Some(&b'#') {
        return None;
    }
    atx_re()
        .captures(line)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim())
}

/// GitHub-style slug: trim, Unicode-lowercase, drop everything but letters / digits / whitespace /
/// `-`, then every whitespace run becomes a single `-` (existing `-` are NOT merged).
pub fn slugify(text: &str) -> String {
    let lower = text.trim().to_lowercase();
    let stripped = slug_strip_re().replace_all(&lower, "");
    whitespace_run_re().replace_all(&stripped, "-").into_owned()
}

/// The anchor being looked up, with its comparison forms computed once.
pub struct Wanted {
    lower: String,
    slug: String,
}

impl Wanted {
    pub fn new(wanted: &str) -> Self {
        Self {
            lower: wanted.trim().to_lowercase(),
            slug: slugify(wanted),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.lower.is_empty()
    }

    /// Case-insensitive text equality, or equal NON-EMPTY slugs (an empty slug, e.g. an
    /// emoji-only heading, never matches by slug).
    pub fn matches(&self, heading_text: &str) -> bool {
        if heading_text.trim().to_lowercase() == self.lower {
            return true;
        }
        !self.slug.is_empty() && slugify(heading_text) == self.slug
    }
}
