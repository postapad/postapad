//! The lib0 primitives the `sync` and `awareness` frames use (docs/SYNC.md 10.2): `varUint`
//! (unsigned LEB128), `varString` (`varUint` UTF-8 byte length + bytes) and `varUint8Array`
//! (`varUint` length + bytes).

/// Appends lib0-encoded values.
#[derive(Debug, Default)]
pub struct Writer(Vec<u8>);

impl Writer {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn var_uint(&mut self, mut n: u64) {
        while n >= 0x80 {
            self.0.push((n as u8 & 0x7f) | 0x80);
            n >>= 7;
        }
        self.0.push(n as u8);
    }

    pub fn var_bytes(&mut self, bytes: &[u8]) {
        self.var_uint(bytes.len() as u64);
        self.0.extend_from_slice(bytes);
    }

    pub fn var_string(&mut self, s: &str) {
        self.var_bytes(s.as_bytes());
    }

    pub fn raw(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }

    #[must_use]
    pub fn finish(self) -> Vec<u8> {
        self.0
    }
}

/// Reads lib0-encoded values; every read returns `None` on truncated or invalid input.
#[derive(Debug)]
pub struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

/// Largest integer lib0 reads exactly (JavaScript numbers): 2^53 - 1.
const MAX_SAFE: u64 = (1 << 53) - 1;

impl<'a> Reader<'a> {
    #[must_use]
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    pub fn var_uint(&mut self) -> Option<u64> {
        let mut n: u64 = 0;
        let mut shift = 0u32;
        loop {
            let b = *self.bytes.get(self.pos)?;
            self.pos += 1;
            if shift > 49 {
                return None;
            }
            n |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return (n <= MAX_SAFE).then_some(n);
            }
            shift += 7;
        }
    }

    pub fn var_bytes(&mut self) -> Option<&'a [u8]> {
        let len = usize::try_from(self.var_uint()?).ok()?;
        let end = self.pos.checked_add(len)?;
        let out = self.bytes.get(self.pos..end)?;
        self.pos = end;
        Some(out)
    }

    /// A `varString`; invalid UTF-8 is an error (lib0 decodes strictly).
    pub fn var_string(&mut self) -> Option<&'a str> {
        std::str::from_utf8(self.var_bytes()?).ok()
    }

    /// The bytes not read yet.
    #[must_use]
    pub fn rest(&self) -> &'a [u8] {
        &self.bytes[self.pos..]
    }

    #[must_use]
    pub fn has_content(&self) -> bool {
        self.pos < self.bytes.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn var_uint_round_trip() {
        for n in [0u64, 1, 127, 128, 300, 1 << 32, MAX_SAFE] {
            let mut w = Writer::new();
            w.var_uint(n);
            let bytes = w.finish();
            let mut r = Reader::new(&bytes);
            assert_eq!(r.var_uint(), Some(n));
            assert!(!r.has_content());
        }
        let mut w = Writer::new();
        w.var_uint(300);
        assert_eq!(w.finish(), [0xac, 0x02]);
    }

    #[test]
    fn truncated_input_is_none() {
        assert_eq!(Reader::new(&[0x80]).var_uint(), None);
        assert_eq!(Reader::new(&[0x05, b'a']).var_string(), None);
        assert_eq!(Reader::new(&[0x01, 0xff]).var_string(), None);
    }
}
