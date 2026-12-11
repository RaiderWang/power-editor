//! Finds the line of a Markdown heading inside a buffer's Rope.
//!
//! Used for cross-file anchors (`[[note#Heading]]`, `[x](a.md#Heading)`): the target editor only
//! holds a window of the file, so the lookup runs on the full Rope and the frontend then jumps
//! with the regular sliding window.
//!
//! Only ATX headings are recognised. YAML frontmatter and fenced code blocks are skipped so a
//! `# comment` inside them is never mistaken for a heading. Heading text matching mirrors the
//! preview (`headingMatches` / `slugify` in `src/utils/linkTarget.ts`).

mod frontmatter;
mod matching;
#[cfg(test)]
mod tests;

use crate::AppState;
use frontmatter::{frontmatter_close_line, line_text};
use matching::{atx_heading_text, Wanted};
use ropey::Rope;
use tauri::State;

/// Opening fence of a fenced code block: up to 3 spaces of indent, then 3+ backticks or tildes.
/// A backtick fence's info string must not contain a backtick.
fn fence_open(text: &str) -> Option<(char, usize)> {
    let trimmed = text.trim_start_matches(' ');
    if text.len() - trimmed.len() > 3 {
        return None;
    }
    let ch = trimmed.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = trimmed.chars().take_while(|&c| c == ch).count();
    if len < 3 {
        return None;
    }
    if ch == '`' && trimmed[len..].contains('`') {
        return None;
    }
    Some((ch, len))
}

/// Closing fence: same character, at least as long as the opening one, nothing but whitespace
/// after it.
fn fence_closes(text: &str, (ch, open_len): (char, usize)) -> bool {
    let trimmed = text.trim_start_matches(' ');
    if text.len() - trimmed.len() > 3 {
        return false;
    }
    let len = trimmed.chars().take_while(|&c| c == ch).count();
    len >= open_len && trimmed[len..].trim().is_empty()
}

/// 0-based line of the first heading matching `wanted`, or `None`.
///
/// While the file is still loading (`!fully_loaded`) the Rope's last line may be cut mid-line
/// (`# Intro` of `# Introduction`), so it is ignored.
pub fn locate_heading_line(rope: &Rope, wanted: &str, fully_loaded: bool) -> Option<usize> {
    let wanted = Wanted::new(wanted);
    if wanted.is_empty() {
        return None;
    }

    let total = rope.len_lines();
    let end = if fully_loaded { total } else { total.saturating_sub(1) };
    if end == 0 {
        return None;
    }

    let start = frontmatter_close_line(rope, end).map_or(0, |close| close + 1);
    let mut fence: Option<(char, usize)> = None;

    for (offset, slice) in rope.lines_at(start).enumerate() {
        let line_idx = start + offset;
        if line_idx >= end {
            break;
        }
        let text = line_text(slice);
        // A BOM on line 0 (only frontmatter detection strips it otherwise) must not hide a
        // heading or a fence there.
        let text: &str = if line_idx == 0 {
            text.strip_prefix('\u{FEFF}').unwrap_or(&text)
        } else {
            &text
        };

        if let Some(open) = fence {
            if fence_closes(&text, open) {
                fence = None;
            }
            continue;
        }
        if let Some(open) = fence_open(&text) {
            fence = Some(open);
            continue;
        }
        if let Some(title) = atx_heading_text(&text) {
            if wanted.matches(title) {
                return Some(line_idx);
            }
        }
    }
    None
}

/// Tauri command: line of the heading `heading` in the buffer, `None` when absent.
///
/// The Rope is cloned in O(1) under the registry lock and scanned outside it on a blocking
/// worker, so a huge file does not freeze the UI. Works on a still-loading buffer (scans what is
/// loaded so far); the caller decides whether to retry after loading completes.
#[tauri::command]
pub async fn find_heading_line(
    state: State<'_, AppState>,
    buffer_id: u64,
    heading: String,
) -> Result<Option<usize>, String> {
    let (rope, fully_loaded) = {
        let buffers = state.registry.buffers.lock().unwrap();
        let buf = buffers.get(&buffer_id).ok_or("Buffer not found")?;
        (buf.rope.clone(), buf.is_fully_loaded)
    };
    tokio::task::spawn_blocking(move || locate_heading_line(&rope, &heading, fully_loaded))
        .await
        .map_err(|e| e.to_string())
}
