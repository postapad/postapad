//! Path confinement (protocol section 12): input rules for every vault-relative string, and safe
//! resolution below the vault root. No input string is ever passed to the OS as a path; paths are
//! built from validated segments and each existing component is checked not to be a link.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use postapad_core::format::WINDOWS_RESERVED_NAMES;

use crate::api::{Detail, ErrorCode, VResult, VaultError};

pub const MAX_SEGMENT_BYTES: usize = 255;
pub const MAX_PATH_BYTES: usize = 1024;

pub(crate) fn invalid(message: &'static str) -> VaultError {
    VaultError::new(ErrorCode::InvalidInput, message)
}

/// Maps an I/O error to a vault error (protocol section 8). Messages never contain paths.
pub(crate) fn map_io(e: &io::Error) -> VaultError {
    use io::ErrorKind as K;
    match e.kind() {
        K::NotFound => VaultError::new(ErrorCode::NotFound, "No such file or folder."),
        K::AlreadyExists => {
            VaultError::new(ErrorCode::AlreadyExists, "The name is already in use.")
        }
        K::StorageFull => VaultError::new(ErrorCode::QuotaExceeded, "The disk is full.")
            .with_detail(Detail::DiskFull),
        K::PermissionDenied => {
            // On Windows a sharing violation (another program holds the file) surfaces as
            // access denied or error 32/33.
            if cfg!(windows) && matches!(e.raw_os_error(), Some(32 | 33)) {
                VaultError::new(
                    ErrorCode::Unavailable,
                    "The file is in use by another program.",
                )
                .with_detail(Detail::Locked)
            } else {
                VaultError::new(ErrorCode::ReadOnly, "Permission denied.")
                    .with_detail(Detail::Permission)
            }
        }
        _ => {
            if cfg!(windows) && matches!(e.raw_os_error(), Some(32 | 33)) {
                VaultError::new(
                    ErrorCode::Unavailable,
                    "The file is in use by another program.",
                )
                .with_detail(Detail::Locked)
            } else {
                VaultError::new(ErrorCode::Unavailable, "Storage is not reachable.")
                    .with_detail(Detail::Io)
            }
        }
    }
}

fn is_control(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// Rules 1-4 and 6 for any vault-relative input. `""` is allowed only with `allow_empty` (the
/// vault root). Returns the segments.
pub fn split_relative(path: &str, allow_empty: bool) -> VResult<Vec<&str>> {
    if path.is_empty() {
        return if allow_empty {
            Ok(Vec::new())
        } else {
            Err(invalid("The path is empty."))
        };
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(invalid("The path is too long.").with_detail(Detail::PathTooLong));
    }
    if path.chars().any(|c| c == '\\' || c == ':' || is_control(c)) {
        return Err(invalid("The path has a forbidden character."));
    }
    if path.starts_with('/') || path.ends_with('/') {
        return Err(invalid(
            "The path must be relative with no trailing separator.",
        ));
    }
    let segments: Vec<&str> = path.split('/').collect();
    for s in &segments {
        if s.is_empty() || *s == "." || *s == ".." {
            return Err(invalid("The path has an empty or relative segment."));
        }
        if s.len() > MAX_SEGMENT_BYTES {
            return Err(invalid("A name is too long.").with_detail(Detail::NameTooLong));
        }
    }
    Ok(segments)
}

fn is_windows_device(seg: &str) -> bool {
    let stem = seg.split('.').next().unwrap_or(seg);
    WINDOWS_RESERVED_NAMES
        .iter()
        .any(|r| r.eq_ignore_ascii_case(stem))
}

/// Group segment rules of STORAGE.md (rule 5).
fn check_group_segment(seg: &str, is_root_segment: bool) -> VResult<()> {
    let first = seg.chars().next();
    let last = seg.chars().next_back();
    if first == Some('.')
        || first.is_some_and(char::is_whitespace)
        || last.is_some_and(char::is_whitespace)
        || last == Some('.')
        || seg.chars().any(|c| "<>:\"/\\|?*".contains(c))
        || is_windows_device(seg)
        || (is_root_segment && seg.eq_ignore_ascii_case("attachments"))
    {
        return Err(invalid("Not a valid group name."));
    }
    Ok(())
}

/// A group path: `""` is the vault root.
pub fn validate_group(path: &str) -> VResult<Vec<&str>> {
    let segs = split_relative(path, true)?;
    for (i, s) in segs.iter().enumerate() {
        check_group_segment(s, i == 0)?;
    }
    Ok(segs)
}

/// A group path that must name a real group (not the root).
pub fn validate_group_nonempty(path: &str) -> VResult<Vec<&str>> {
    if path.is_empty() {
        return Err(invalid("The vault root is not a group."));
    }
    validate_group(path)
}

/// True when every segment of an existing folder path passes the group rules (used by the scan
/// to tell `invalid-location` files).
#[must_use]
pub fn group_is_valid(group: &str) -> bool {
    validate_group(group).is_ok()
}

/// One file name (attachment or similar): a single valid segment.
pub fn validate_file_name(name: &str) -> VResult<()> {
    let segs = split_relative(name, false)?;
    if segs.len() != 1 {
        return Err(invalid("Not a file name."));
    }
    check_group_segment(segs[0], false)
}

/// Resolves validated segments below `root`, refusing links. Every existing component is checked
/// with `symlink_metadata`: it must be a real directory (the last one may also be a file). A
/// component that does not exist ends the checks; the rest is joined as given.
pub(crate) fn safe_path(root: &Path, segs: &[&str]) -> VResult<PathBuf> {
    let mut cur = root.to_path_buf();
    for (i, seg) in segs.iter().enumerate() {
        cur.push(seg);
        match fs::symlink_metadata(&cur) {
            Ok(md) => {
                if md.file_type().is_symlink() {
                    return Err(invalid("A link is not allowed inside a vault."));
                }
                if i + 1 < segs.len() && !md.is_dir() {
                    return Err(invalid("Not a folder."));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                for rest in &segs[i + 1..] {
                    cur.push(rest);
                }
                return Ok(cur);
            }
            Err(e) => return Err(map_io(&e)),
        }
    }
    Ok(cur)
}

/// Like `safe_path` for folders that are created one level at a time when missing.
pub(crate) fn ensure_dir_chain(root: &Path, segs: &[&str]) -> VResult<PathBuf> {
    let mut cur = root.to_path_buf();
    for seg in segs {
        cur.push(seg);
        match fs::symlink_metadata(&cur) {
            Ok(md) => {
                if md.file_type().is_symlink() {
                    return Err(invalid("A link is not allowed inside a vault."));
                }
                if !md.is_dir() {
                    return Err(invalid("Not a folder."));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => match fs::create_dir(&cur) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(map_io(&e)),
            },
            Err(e) => return Err(map_io(&e)),
        }
    }
    Ok(cur)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_the_full_input_list() {
        let bad = [
            "../x",
            "a/../../x",
            "a/./b",
            "/etc",
            "\\\\server\\share\\x",
            "\\\\?\\C:\\x",
            "C:\\x",
            "C:x",
            "c:/x",
            "a\\b",
            "a:b",
            "a/b:stream",
            "a\0b",
            "a\u{1}b",
            "a\u{85}b",
            "con",
            "CON.txt",
            "nul.md",
            "LPT9",
            "a.",
            "a ",
            " a",
            ".hidden",
            "attachments",
            "ATTACHMENTS/x",
            "a//b",
            "a/",
            "x/.hidden",
            "a|b",
            "a?b",
        ];
        for b in bad {
            assert!(validate_group_nonempty(b).is_err(), "accepted {b:?}");
        }
        assert!(validate_group_nonempty("").is_err());
        let long_segment = "a".repeat(256);
        assert!(validate_group(&long_segment).is_err());
        let long_path = vec!["abcdefghij"; 103].join("/");
        assert!(long_path.len() > MAX_PATH_BYTES);
        let err = validate_group(&long_path).unwrap_err();
        assert_eq!(err.detail, Some(Detail::PathTooLong));
    }

    #[test]
    fn accepts_literal_and_deep_names() {
        assert_eq!(validate_group("").unwrap(), Vec::<&str>::new());
        assert_eq!(validate_group("%2e%2e").unwrap(), vec!["%2e%2e"]);
        assert!(validate_group("work/attachments").is_ok());
        assert!(validate_group("업무/회의록").is_ok());
        assert!(validate_group(&"가".repeat(85)).is_ok());
        assert!(validate_group(&"가".repeat(86)).is_err());
    }
}
