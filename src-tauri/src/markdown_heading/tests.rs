use super::matching::{atx_heading_text, slugify};
use super::locate_heading_line;
use ropey::Rope;

fn find(text: &str, wanted: &str) -> Option<usize> {
    locate_heading_line(&Rope::from_str(text), wanted, true)
}

#[test]
fn atx_heading_text_parsing() {
    assert_eq!(atx_heading_text("# Title"), Some("Title"));
    assert_eq!(atx_heading_text("   ### Title ###  "), Some("Title"));
    assert_eq!(atx_heading_text("    # four spaces"), None);
    assert_eq!(atx_heading_text("#NoSpace"), None);
    assert_eq!(atx_heading_text("####### seven"), None);
    assert_eq!(atx_heading_text("plain"), None);
}

#[test]
fn slugify_matches_frontend() {
    assert_eq!(slugify("Hello World"), "hello-world");
    assert_eq!(slugify("  Foo - Bar  "), "foo---bar");
    assert_eq!(slugify("snake_case name"), "snakecase-name"); // `_` is stripped, like JS
    assert_eq!(slugify("中文 标题"), "中文-标题");
    assert_eq!(slugify("What's new?"), "whats-new");
    assert_eq!(slugify("🎉"), "");
}

#[test]
fn matches_by_text_and_slug() {
    let doc = "intro\n\n# Intro\n\n## Hello, World!\n\n## 中文 标题\n";
    assert_eq!(find(doc, "intro"), Some(2));
    assert_eq!(find(doc, "Hello World"), Some(4)); // slug
    assert_eq!(find(doc, "hello-world"), Some(4));
    assert_eq!(find(doc, "中文-标题"), Some(6));
    assert_eq!(find(doc, "missing"), None);
    assert_eq!(find(doc, ""), None);
}

#[test]
fn empty_slug_never_matches_by_slug() {
    assert_eq!(find("# 🎉\n# ✨\n", "✨"), Some(1)); // text equality
    assert_eq!(find("# 🎉\n", "✨"), None);
}

#[test]
fn trailing_hashes_and_first_match() {
    let doc = "## Same ##\n\n## Same\n";
    assert_eq!(find(doc, "Same"), Some(0));
}

#[test]
fn underscore_and_dash_slugs() {
    assert_eq!(find("# snake_case\n", "snakecase"), Some(0));
    assert_eq!(find("# Foo - Bar\n", "foo---bar"), Some(0));
}

#[test]
fn leading_horizontal_rule_is_not_frontmatter() {
    // No closing fence at all.
    assert_eq!(find("---\n# Heading\ntext\n", "Heading"), Some(1));
    // `---` / heading / `---`: comment-only block is not frontmatter.
    assert_eq!(find("---\n# Real\n---\nbody\n", "Real"), Some(1));
    // List item first line is not a YAML key.
    assert_eq!(find("---\n- item\n---\n# After\n", "After"), Some(3));
}

#[test]
fn real_frontmatter_is_skipped() {
    let doc = "---\ntitle: Doc\n# yaml comment\n---\n# Body\n";
    assert_eq!(find(doc, "yaml comment"), None);
    assert_eq!(find(doc, "Body"), Some(4));
    // Closed by `...`, with a comment before the first key.
    assert_eq!(find("---\n# c\nk: v\n...\n# B\n", "B"), Some(4));
    // Empty frontmatter.
    assert_eq!(find("---\n---\n# B\n", "B"), Some(2));
}

#[test]
fn bom_and_crlf() {
    let doc = "\u{FEFF}---\r\ntitle: x\r\n# c\r\n---\r\n# Body\r\n";
    assert_eq!(find(doc, "c"), None);
    assert_eq!(find(doc, "Body"), Some(4));
    assert_eq!(find("a\r\n# Win\r\n", "Win"), Some(1));
}

#[test]
fn bom_without_frontmatter_does_not_hide_first_line_heading() {
    assert_eq!(find("\u{FEFF}# Title\n# Other\n", "Title"), Some(0));
    // ... nor a fence opened on line 0.
    assert_eq!(find("\u{FEFF}```\n# in code\n```\n# Out\n", "in code"), None);
    assert_eq!(find("\u{FEFF}```\n# in code\n```\n# Out\n", "Out"), Some(3));
}

#[test]
fn atx_fast_path_keeps_indent_rules() {
    assert_eq!(atx_heading_text("   # three"), Some("three"));
    assert_eq!(atx_heading_text("    # four"), None);
    assert_eq!(atx_heading_text(""), None);
    assert_eq!(atx_heading_text("   "), None);
    assert_eq!(atx_heading_text("text # not heading"), None);
}

#[test]
fn fenced_code_is_skipped() {
    let doc = "```sh\n# comment\n```\n# Real\n";
    assert_eq!(find(doc, "comment"), None);
    assert_eq!(find(doc, "Real"), Some(3));
}

#[test]
fn nested_fence_needs_equal_or_longer_close() {
    let doc = "````markdown\n```\n# inner\n```\n# still inside\n````\n# Out\n";
    assert_eq!(find(doc, "inner"), None);
    assert_eq!(find(doc, "still inside"), None);
    assert_eq!(find(doc, "Out"), Some(6));
}

#[test]
fn tilde_and_backtick_fences_do_not_close_each_other() {
    let doc = "~~~\n```\n# a\n~~~\n# Out\n";
    assert_eq!(find(doc, "a"), None);
    assert_eq!(find(doc, "Out"), Some(4));

    let doc = "```\n~~~\n# a\n```\n# Out\n";
    assert_eq!(find(doc, "a"), None);
    assert_eq!(find(doc, "Out"), Some(4));
}

#[test]
fn closing_fence_must_not_have_trailing_text() {
    let doc = "```\n``` not a close\n# hidden\n```\n# Out\n";
    assert_eq!(find(doc, "hidden"), None);
    assert_eq!(find(doc, "Out"), Some(4));
}

#[test]
fn last_line_ignored_while_loading() {
    let rope = Rope::from_str("# Intro");
    assert_eq!(locate_heading_line(&rope, "Intro", false), None);
    assert_eq!(locate_heading_line(&rope, "Intro", true), Some(0));

    let rope = Rope::from_str("# Intro\n# Intro");
    assert_eq!(locate_heading_line(&rope, "Intro", false), Some(0));
}

#[test]
fn empty_document() {
    assert_eq!(find("", "x"), None);
}
