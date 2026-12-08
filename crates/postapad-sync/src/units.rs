//! UTF-16 position rules shared by every replica (SYNC rule: no edit boundary may fall inside a
//! surrogate pair or between the `\r` and `\n` of a CRLF break).
//!
//! Positions in this crate are UTF-16 code units, the unit of Yjs and of the web editor.

/// Whether `u` is the first half of a surrogate pair.
#[must_use]
pub fn is_high_surrogate(u: u16) -> bool {
    (0xD800..=0xDBFF).contains(&u)
}

/// Whether `u` is the second half of a surrogate pair.
#[must_use]
pub fn is_low_surrogate(u: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&u)
}

/// Length of `text` in UTF-16 code units.
#[must_use]
pub fn utf16_len(text: &str) -> u32 {
    u32::try_from(text.encode_utf16().count()).unwrap_or(u32::MAX)
}

/// Why a UTF-16 position is not a valid edit boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundaryError {
    /// The position is past the end of the text.
    OutOfRange,
    /// The position is between the two halves of a surrogate pair.
    SplitsSurrogatePair,
    /// The position is between the `\r` and the `\n` of a CRLF break.
    SplitsLineBreak,
}

impl BoundaryError {
    /// The error as a stable kebab-case code.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            BoundaryError::OutOfRange => "out-of-range",
            BoundaryError::SplitsSurrogatePair => "splits-surrogate-pair",
            BoundaryError::SplitsLineBreak => "splits-line-break",
        }
    }
}

/// Checks that `index` (UTF-16 units) is a valid edit boundary in `units`.
///
/// # Errors
/// The rule the position breaks.
pub fn check_boundary(units: &[u16], index: usize) -> Result<(), BoundaryError> {
    if index > units.len() {
        return Err(BoundaryError::OutOfRange);
    }
    if index == 0 || index == units.len() {
        return Ok(());
    }
    let (before, after) = (units[index - 1], units[index]);
    if is_high_surrogate(before) && is_low_surrogate(after) {
        return Err(BoundaryError::SplitsSurrogatePair);
    }
    if before == u16::from(b'\r') && after == u16::from(b'\n') {
        return Err(BoundaryError::SplitsLineBreak);
    }
    Ok(())
}

/// The closest valid edit boundary at or before `index` (clamped to the text length).
#[must_use]
pub fn snap_back(units: &[u16], index: usize) -> usize {
    let mut i = index.min(units.len());
    while i > 0 && check_boundary(units, i).is_err() {
        i -= 1;
    }
    i
}

/// The closest valid edit boundary at or after `index` (clamped to the text length).
#[must_use]
pub fn snap_forward(units: &[u16], index: usize) -> usize {
    let mut i = index.min(units.len());
    while i < units.len() && check_boundary(units, i).is_err() {
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn boundaries() {
        let t = u("a😀\r\nb");
        assert_eq!(check_boundary(&t, 1), Ok(()));
        assert_eq!(
            check_boundary(&t, 2),
            Err(BoundaryError::SplitsSurrogatePair)
        );
        assert_eq!(check_boundary(&t, 3), Ok(()));
        assert_eq!(check_boundary(&t, 4), Err(BoundaryError::SplitsLineBreak));
        assert_eq!(check_boundary(&t, 7), Err(BoundaryError::OutOfRange));
        assert_eq!(snap_back(&t, 2), 1);
        assert_eq!(snap_forward(&t, 4), 5);
    }
}
