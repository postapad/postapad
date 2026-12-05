//! Note body: labels, checkboxes, derived title and body edits (docs/FORMAT.md section 6).

pub mod checkboxes;
pub mod edit;
pub mod inline;
pub mod labels;
pub mod markdown_body;
pub mod scan;
pub mod stamps;
pub mod title;

pub use checkboxes::{CheckboxItem, find_checkboxes};
pub use edit::{
    LabelRename, TextChange, apply_changes, rename_label, rename_note_label, resolve_label,
    resolve_label_changes, resolve_note_label, toggle_checkbox, toggle_checkbox_changes,
    toggle_note_checkbox, unresolve_label, unresolve_label_changes, unresolve_note_label,
};
pub use labels::{LabelMatch, LabelOccurrence, find_label_matches, find_labels};
pub use markdown_body::markdown_body;
pub use stamps::{STAMP_MARK, StampSpan, is_stamp_time, strip_stamps};
pub use title::{derive_title, display_title, strip_inline_markup};
