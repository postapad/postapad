//! Line framing (section 3): one JSON value per line, bounded by a maximum frame size.

use std::io::{self, BufRead};

/// How many leading bytes of an oversize line are kept for id recovery.
const HEAD_BYTES: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// A complete line without its `\n` (a trailing `\r` is already removed). Never empty.
    Line(Vec<u8>),
    /// A line over the limit. Its bytes were discarded up to the next `\n`; `head` is the start.
    Oversize { head: Vec<u8> },
}

/// Reads frames from a byte stream without ever buffering more than `max_frame` bytes of one line.
pub struct FrameReader<R> {
    reader: R,
    max_frame: usize,
}

impl<R: BufRead> FrameReader<R> {
    /// `max_frame` counts the terminating newline, as the protocol does.
    pub fn new(reader: R, max_frame: usize) -> Self {
        Self { reader, max_frame }
    }

    /// The next frame, or `None` at end of input. Empty lines are skipped. A last line without a
    /// newline is returned like any other.
    ///
    /// # Errors
    /// Read errors of the underlying stream.
    pub fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        loop {
            let mut line = Vec::new();
            let mut oversize = false;
            let mut saw_any = false;
            loop {
                let chunk = match self.reader.fill_buf() {
                    Ok(c) => c,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                };
                if chunk.is_empty() {
                    break;
                }
                saw_any = true;
                let (take, found) = match chunk.iter().position(|&b| b == b'\n') {
                    Some(i) => (i, true),
                    None => (chunk.len(), false),
                };
                if !oversize {
                    // The frame is `line + take bytes + \n`; it must fit in `max_frame`.
                    if line.len() + take + 1 > self.max_frame {
                        oversize = true;
                        line.truncate(HEAD_BYTES);
                        let room = HEAD_BYTES.saturating_sub(line.len());
                        line.extend_from_slice(&chunk[..take.min(room)]);
                    } else {
                        line.extend_from_slice(&chunk[..take]);
                    }
                }
                self.reader.consume(take + usize::from(found));
                if found {
                    break;
                }
            }
            if !saw_any {
                return Ok(None);
            }
            if oversize {
                return Ok(Some(Frame::Oversize { head: line }));
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if !line.is_empty() {
                return Ok(Some(Frame::Line(line)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufReader, Cursor, Read};

    use super::*;

    fn frames(input: &[u8], max: usize) -> Vec<Frame> {
        let mut r = FrameReader::new(Cursor::new(input.to_vec()), max);
        let mut out = Vec::new();
        while let Some(f) = r.next_frame().unwrap() {
            out.push(f);
        }
        out
    }

    fn line(s: &str) -> Frame {
        Frame::Line(s.as_bytes().to_vec())
    }

    #[test]
    fn splits_lines_and_skips_blank_ones() {
        assert_eq!(
            frames(b"a\nb\r\n\n\r\nc\n", 100),
            vec![line("a"), line("b"), line("c")]
        );
    }

    #[test]
    fn last_line_without_newline_is_returned() {
        assert_eq!(
            frames(b"a\n{\"id\":1", 100),
            vec![line("a"), line("{\"id\":1")]
        );
        assert!(frames(b"", 100).is_empty());
        assert!(frames(b"\n\n", 100).is_empty());
    }

    #[test]
    fn exact_limit_fits_and_one_more_does_not() {
        // 9 bytes + newline = 10
        assert_eq!(frames(b"123456789\n", 10), vec![line("123456789")]);
        let f = frames(b"{\"id\":7,xxxx\nok\n", 10);
        assert_eq!(f.len(), 2);
        assert_eq!(
            f[0],
            Frame::Oversize {
                head: b"{\"id\":7,xxxx".to_vec()
            }
        );
        assert_eq!(f[1], line("ok"));
    }

    #[test]
    fn oversize_without_newline_at_end_of_input() {
        let f = frames(&[b'a'; 500], 10);
        assert_eq!(
            f,
            vec![Frame::Oversize {
                head: vec![b'a'; HEAD_BYTES]
            }]
        );
    }

    /// Delivers one byte per read, so lines straddle every buffer boundary.
    struct Dribble(Cursor<Vec<u8>>);
    impl Read for Dribble {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = 1.min(buf.len());
            self.0.read(&mut buf[..n])
        }
    }

    #[test]
    fn partial_reads_assemble_lines() {
        let data = b"{\"id\":1}\n12345678901234567890\n{\"id\":2}\n".to_vec();
        let mut r = FrameReader::new(BufReader::with_capacity(1, Dribble(Cursor::new(data))), 16);
        assert_eq!(r.next_frame().unwrap(), Some(line("{\"id\":1}")));
        assert!(matches!(
            r.next_frame().unwrap(),
            Some(Frame::Oversize { .. })
        ));
        assert_eq!(r.next_frame().unwrap(), Some(line("{\"id\":2}")));
        assert_eq!(r.next_frame().unwrap(), None);
    }

    #[test]
    fn multibyte_text_is_not_split_by_the_reader() {
        let f = frames("{\"t\":\"한글\"}\n".as_bytes(), 100);
        assert_eq!(f, vec![line("{\"t\":\"한글\"}")]);
    }
}
