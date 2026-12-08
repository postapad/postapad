//! Share bundle, version 1 (`docs/SHARE.md`): the Rust twin of `packages/core/src/share/`.
//! Both implementations pass the corpus in `fixtures/share/`, and the writers give identical
//! bytes for identical input.

#[cfg(feature = "age")]
pub mod age;
pub mod bundle;
pub mod import;
pub mod manifest;
pub mod zip;

#[cfg(feature = "age")]
pub use age::{
    AGE_SCRYPT_MAX_LOG_N, AGE_SCRYPT_WRITE_LOG_N, SHARE_PASSPHRASE_MIN_CHARS, ShareAgeError,
    ShareAgeErrorCode, ShareAgeHeader, ShareAgeKeys, ShareAgeLock, decrypt_share_bundle,
    encrypt_share_bundle, inspect_share_age, is_age_file,
};
pub use bundle::{
    SHARE_README_TEXT, ShareAttachmentInput, ShareBundle, ShareBundleInput, ShareItem,
    ShareNoteInput, ShareOpenResult, ShareVaultFileInput, ShareWriteError, build_share_manifest,
    open_share_bundle, sha256_hex, share_bundle_file_name, share_dos_date_time, write_share_bundle,
};
pub use import::{
    ShareAttachmentAction, ShareConflictChoice, ShareImportPlan, ShareList, ShareNoteAction,
    SharePlannedAttachment, SharePlannedNote, ShareRefusedItem, plan_share_import,
};
pub use manifest::{
    SHARE_FORMAT, SHARE_MANIFEST_MAX_BYTES, SHARE_MANIFEST_PATH, SHARE_README_PATH, SHARE_VERSION,
    ShareBundleError, ShareItemVerdict, ShareManifest, parse_share_manifest,
    serialize_share_manifest,
};
pub use zip::{DosDateTime, ZipEntry, ZipError, ZipErrorCode, crc32, read_zip, write_zip};
