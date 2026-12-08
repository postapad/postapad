//! Note body: labels, checkboxes, derived title and body edits (docs/FORMAT.md section 6).

pub mod checkboxes;
pub mod date_marks;
pub mod dates;
pub mod edit;
pub mod inline;
pub mod item_ops;
pub mod labels;
pub mod markdown_body;
pub mod punctuation;
pub mod recurrence;
pub mod scan;
pub mod stamps;
pub mod title;

pub use checkboxes::{CheckboxItem, find_checkboxes};
pub use date_marks::{DUE_MARK, DateKind, DateMarkSpan, START_MARK, strip_marks};
pub use dates::{
    DateMark, DatedItem, DatedItemKind, DatedLine, ItemStatus, find_dated_items, find_dated_lines,
    note_dates, set_line_date, set_line_date_changes, set_note_line_date,
};
pub use edit::{
    LabelRename, TextChange, apply_changes, rename_label, rename_label_in, rename_note_label,
    resolve_label, resolve_label_changes, resolve_note_label, toggle_checkbox,
    toggle_checkbox_changes, toggle_note_checkbox, unresolve_label, unresolve_label_changes,
    unresolve_note_label,
};
pub use item_ops::{
    ApplyItemOpsOptions, ApplyItemOpsResult, ApplyStatus, ItemKind, ItemLabelState, ItemOp,
    NOTE_KEY_STRING_MAX, NOTE_KEYS_MAX, NoteItem, NoteKeyValue, PLUGIN_NOTE_KEYS, apply_item_ops,
    body_items, item_fingerprint, note_items, note_key_values, resolve_item_lines,
};
pub use labels::{
    LabelMatch, LabelOccurrence, find_label_matches, find_labels, note_label_set, note_local_labels,
};
pub use markdown_body::markdown_body;
pub use recurrence::{
    RECUR_MARK, RecurUnit, Recurrence, next_due, parse_recurrence, recurrence_in_line,
};
pub use stamps::{STAMP_MARK, StampSpan, is_stamp_time, strip_stamps};
pub use title::{derive_title, display_title, strip_inline_markup};
