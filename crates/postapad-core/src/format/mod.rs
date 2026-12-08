//! Note file format v1 (docs/FORMAT.md): parse, serialize, metadata edits, file names.

pub mod constants;
pub mod edit;
pub mod filename;
pub mod lines;
pub mod parse;
pub mod ulid;
pub mod yaml;

pub use constants::*;
pub use edit::{
    EditError, EditErrorReason, EditOptions, MetaValue, Patch, UnknownValue, adopt_note,
    create_note_text, format_metadata_value, remove_metadata_key, set_metadata_value,
    update_metadata, update_unknown_keys,
};
pub use filename::{
    FileNameSource, FilenameStrategy, collision_key, created_date, cut_to_bytes, file_name_for,
    id8, resolve_collision, sanitize_title,
};
pub use parse::{
    CodeMode, FrontmatterEntry, FrontmatterSource, FrontmatterState, KnownMetadata, NoteMetadata,
    NoteSource, ParsedNote, ReadOnlyReason, normalize_topics, parse_note, replace_body,
    serialize_note, split_note_source, topic_key,
};
pub use ulid::{UlidGenerator, is_ulid, same_ulid, ulid_time};
