//! Vault files (`.postapad/`): the label definitions file (docs/FORMAT.md 5.4).

pub mod json;
pub mod labels_file;

pub use labels_file::{
    LABEL_SLOT_COUNT, LABELS_FILE_NAME, LABELS_FILE_PATH, LABELS_FILE_VERSION, LabelsFileEntry,
    LabelsFileError, LabelsFileLabel, LabelsFileParse, LabelsFileStatus, LabelsFileWriteError,
    ResolvedLabel, create_labels_file, label_name_problem, parse_labels_file, resolve_labels,
    write_labels_file,
};
