//! Structural scan of an incoming v1 update before the hub applies anything (docs/SYNC.md 5.4).
//!
//! The scan decodes the update with yrs' public v1 decoder (ids, origins, content) without
//! integrating it, and answers what the hub needs before and besides a probe copy:
//!
//! - which client ids bring new structs (identity binding, 5.3);
//! - how many U+FFFD the update's own strings contain (the `split-character` count rule);
//! - whether an item is placed explicitly inside a surrogate pair or between the `\r` and `\n` of
//!   a CRLF break, or a deletion boundary falls inside a surrogate pair (`split-character`).
//!
//! The explicit check is what keeps yrs safe: yrs cannot represent the halves of a split pair (it
//! keeps the whole pair on one side of the split), so a split update is refused before any doc
//! integrates it. Only explicit references count: an insert whose neighbours were concurrently
//! split by others is accepted. Every referenced id is resolved in the update itself or, by its
//! UTF-16 index, in the hub document's live `body`: the body is walked once per scan, on the
//! first such id, and each id after that is a binary search.
//!
//! The scan is also the hub's input check for yrs' decoder, which trusts its input in ways a hub
//! cannot afford: it reserves memory for a count before reading the items, decodes nested values
//! recursively, takes strings as UTF-8 without checking, wraps numbers past their type, asserts
//! that client ids fit 53 bits and does clock arithmetic in `u32` and `i32` without checking. So
//! before yrs decodes any part of a guest's bytes, the scan checks that every count fits the bytes
//! that are left, every string is UTF-8 and `Any` values nest at most [`ANY_DEPTH_MAX`] deep, and
//! refuses item kinds a note never uses (nested types, subdocuments, JSON, moves), empty
//! structs, a client with two entries, an item naming a later unit of its own client, client ids
//! and integers past 53 bits, struct clocks past 31 bits and other numbers past 32 bits.
//! [`check_state_vector`] does the same for a step 1 state vector.

use std::collections::{HashMap, HashSet};
use std::fmt;

use yrs::block::{
    BLOCK_GC_REF_NUMBER, BLOCK_ITEM_ANY_REF_NUMBER, BLOCK_ITEM_BINARY_REF_NUMBER,
    BLOCK_ITEM_DELETED_REF_NUMBER, BLOCK_ITEM_DOC_REF_NUMBER, BLOCK_ITEM_EMBED_REF_NUMBER,
    BLOCK_ITEM_FORMAT_REF_NUMBER, BLOCK_ITEM_JSON_REF_NUMBER, BLOCK_ITEM_STRING_REF_NUMBER,
    BLOCK_ITEM_TYPE_REF_NUMBER, BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB,
    HAS_RIGHT_ORIGIN, ItemContent,
};
use yrs::encoding::read::{Cursor, Read};
use yrs::types::text::YChange;
use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
use yrs::{Any, ClientID, ID, IdSet, OffsetKind, Out, Snapshot, StateVector, Text, Transact};

use crate::doc::{NoteDoc, ORIGIN_REMOTE};
use crate::units::{is_high_surrogate, is_low_surrogate};

/// The bytes do not decode as a v1 update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Malformed(pub String);

impl fmt::Display for Malformed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "malformed update: {}", self.0)
    }
}

impl std::error::Error for Malformed {}

/// Which explicit split an update makes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Split {
    SurrogatePair,
    LineBreak,
}

struct ParsedItem {
    clock: u32,
    len: u32,
    /// UTF-16 units of string content.
    units: Option<Vec<u16>>,
    origin: Option<ID>,
    right_origin: Option<ID>,
}

/// A decoded update: structs per client in encoding order, and the delete set.
pub struct UpdateScan {
    clients: Vec<(u64, Vec<ParsedItem>)>,
    /// Client id to its entry in `clients`, so an id resolves without scanning every item.
    index: HashMap<u64, usize>,
    delete_set: IdSet,
}

fn malformed(e: impl fmt::Display) -> Malformed {
    Malformed(e.to_string())
}

/// Deepest nesting of `Any` arrays and maps an update may carry (yrs decodes them recursively).
pub const ANY_DEPTH_MAX: usize = 64;

/// Most structs (clients and items together) one update may carry. A real update merges runs of
/// typing into single items, so a note's edits stay far below this; an update over it is refused
/// as malformed before anything else is read, so no later step works over an unbounded list.
pub const ITEMS_PER_UPDATE_MAX: usize = 65_536;

/// Most delete ranges one update may carry (the same bound, for the same reason).
pub const DELETE_RANGES_MAX: usize = 65_536;

/// Largest JavaScript safe integer: the largest client id (yrs keeps 53 bits of one and asserts the
/// rest are zero) and `Any` integer Yjs reads.
const SAFE_INTEGER_MAX: u64 = (1 << 53) - 1;

/// Largest clock a struct may end at: yrs takes the distance between a client's state and a
/// struct's clock as an `i32`. No client makes 2^31 changes to one note.
const CLOCK_MAX: u32 = i32::MAX as u32;

/// A client id read from a guest's bytes, refused past [`SAFE_INTEGER_MAX`].
fn client_id(n: u64) -> Result<ClientID, Malformed> {
    if n > SAFE_INTEGER_MAX {
        return Err(malformed("client id over 53 bits"));
    }
    Ok(ClientID::new(n))
}

/// A number read through yrs' decoder. yrs wraps a number past its type silently (and Yjs does
/// not), so the number is first read by [`Check`], which saturates.
fn var64(d: &mut DecoderV1<'_>) -> Result<u64, Malformed> {
    let n = Check::new(d.read_to_end().map_err(malformed)?).var()?;
    d.read_var::<u64>().map_err(malformed)?;
    Ok(n)
}

/// A 32-bit number read through yrs' decoder (as [`var64`]), refused past 32 bits.
fn var32(d: &mut DecoderV1<'_>) -> Result<u32, Malformed> {
    u32::try_from(var64(d)?).map_err(|_| malformed("number over 32 bits"))
}

/// An id (client and clock) that the item `own` names as its origin, right origin or parent, read
/// through yrs' decoder, its client checked before yrs makes a [`ClientID`] of it. An item can only
/// name units of its own client that came before it: Yjs and yrs take such a reference as already
/// integrated without checking, and yrs indexes past its block list when it is not.
fn read_id(d: &mut DecoderV1<'_>, own: ID) -> Result<ID, Malformed> {
    let client = client_id(var64(d)?)?;
    let id = ID::new(client, var32(d)?);
    if id.client == own.client && id.clock >= own.clock {
        return Err(malformed("an item names a later unit of its own client"));
    }
    Ok(id)
}

/// A bounds-checked reader of the lib0 v1 encoding, used only to check bytes before yrs decodes
/// them. Every read either consumes at least one byte or fails, so a loop over a count read from
/// the input ends when the input does.
struct Check<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Check<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Check { bytes, pos: 0 }
    }

    fn left(&self) -> usize {
        self.bytes.len() - self.pos
    }

    fn byte(&mut self) -> Result<u8, Malformed> {
        let b = *self
            .bytes
            .get(self.pos)
            .ok_or_else(|| malformed("unexpected end"))?;
        self.pos += 1;
        Ok(b)
    }

    /// An unsigned (or, for skipping, signed) LEB128 number. Too large values saturate: every
    /// caller compares a count with the bytes left, so a saturated count is refused.
    fn var(&mut self) -> Result<u64, Malformed> {
        let mut n: u64 = 0;
        let mut shift = 0u32;
        loop {
            let b = self.byte()?;
            let part = u64::from(b & 0x7f);
            if part != 0 {
                n = if shift >= 64 || part.leading_zeros() < shift {
                    u64::MAX
                } else {
                    n | (part << shift)
                };
            }
            if b & 0x80 == 0 {
                return Ok(n);
            }
            shift = shift.saturating_add(7);
        }
    }

    /// An `Any` integer (a signed LEB128 number, the sign in the first byte): at most 10 bytes
    /// (yrs shifts past 64 bits on the 11th) and a safe integer, as Yjs reads it.
    fn integer(&mut self) -> Result<(), Malformed> {
        let mut b = self.byte()?;
        let mut n = u64::from(b & 0x3f);
        let mut shift = 6u32;
        let mut bytes = 1;
        while b & 0x80 != 0 {
            b = self.byte()?;
            bytes += 1;
            if bytes > 10 {
                return Err(malformed("integer too long"));
            }
            let part = u64::from(b & 0x7f);
            n = if part.leading_zeros() < shift {
                u64::MAX
            } else {
                n | (part << shift)
            };
            shift += 7;
        }
        if n > SAFE_INTEGER_MAX {
            return Err(malformed("integer over 53 bits"));
        }
        Ok(())
    }

    /// A number of at most 32 bits (yrs wraps a larger one).
    fn u32(&mut self) -> Result<u64, Malformed> {
        let n = self.var()?;
        if n > u64::from(u32::MAX) {
            return Err(malformed("number over 32 bits"));
        }
        Ok(n)
    }

    /// A client id, at most [`SAFE_INTEGER_MAX`].
    fn client(&mut self) -> Result<(), Malformed> {
        client_id(self.var()?).map(|_| ())
    }

    /// A count of items that each take at least `min_bytes` bytes: refused when the rest cannot
    /// hold that many.
    fn count(&mut self, min_bytes: usize) -> Result<u64, Malformed> {
        let n = self.var()?;
        let fits = (self.left() / min_bytes.max(1)) as u64;
        if n > fits {
            return Err(malformed("count over the input size"));
        }
        Ok(n)
    }

    fn skip(&mut self, n: u64) -> Result<(), Malformed> {
        let n = usize::try_from(n).map_err(|_| malformed("unexpected end"))?;
        if n > self.left() {
            return Err(malformed("unexpected end"));
        }
        self.pos += n;
        Ok(())
    }

    /// A `varUint8Array`.
    fn buf(&mut self) -> Result<&'a [u8], Malformed> {
        let n = self.var()?;
        let start = self.pos;
        self.skip(n)?;
        Ok(&self.bytes[start..self.pos])
    }

    /// A `varString`, which must be UTF-8 (yrs does not check).
    fn string(&mut self) -> Result<(), Malformed> {
        self.string_units().map(|_| ())
    }

    /// A `varString` (as [`Check::string`]), and its length in UTF-16 units.
    fn string_units(&mut self) -> Result<u64, Malformed> {
        let s = std::str::from_utf8(self.buf()?).map_err(|_| malformed("string is not UTF-8"))?;
        Ok(s.encode_utf16().count() as u64)
    }

    /// One lib0 `Any` value, nested at most [`ANY_DEPTH_MAX`] deep.
    fn any(&mut self, depth: usize) -> Result<(), Malformed> {
        if depth >= ANY_DEPTH_MAX {
            return Err(malformed("values nested too deeply"));
        }
        match self.byte()? {
            // undefined, null, true, false
            127 | 126 | 121 | 120 => Ok(()),
            125 => self.integer(),
            // float32
            124 => self.skip(4),
            // float64, bigint
            123 | 122 => self.skip(8),
            119 => self.string(),
            // map: key and value take at least one byte each
            118 => {
                for _ in 0..self.count(2)? {
                    self.string()?;
                    self.any(depth + 1)?;
                }
                Ok(())
            }
            // array
            117 => {
                for _ in 0..self.count(1)? {
                    self.any(depth + 1)?;
                }
                Ok(())
            }
            // buffer
            116 => self.buf().map(|_| ()),
            _ => Err(malformed("unknown value type")),
        }
    }

    /// The content of one item (`info` is the item's info byte), read the way yrs'
    /// `ItemContent::decode` reads it. Returns its length in clock units (UTF-16 for strings).
    fn content(&mut self, info: u8) -> Result<u64, Malformed> {
        match info & 0b1111 {
            BLOCK_ITEM_DELETED_REF_NUMBER => self.u32(),
            BLOCK_ITEM_BINARY_REF_NUMBER => self.buf().map(|_| 1),
            BLOCK_ITEM_STRING_REF_NUMBER => self.string_units(),
            BLOCK_ITEM_EMBED_REF_NUMBER => self.string().map(|()| 1),
            BLOCK_ITEM_FORMAT_REF_NUMBER => {
                self.string()?;
                self.string().map(|()| 1)
            }
            // Nested types and subdocuments: a note is root types only (and yrs loops forever
            // reading an array that holds a string of a surrogate pair). JSON, a legacy kind no
            // note uses: Yjs reads `count` strings of it and yrs `count + 1`.
            BLOCK_ITEM_TYPE_REF_NUMBER | BLOCK_ITEM_DOC_REF_NUMBER | BLOCK_ITEM_JSON_REF_NUMBER => {
                Err(malformed("unsupported content"))
            }
            BLOCK_ITEM_ANY_REF_NUMBER => {
                let n = self.count(1)?;
                for _ in 0..n {
                    self.any(0)?;
                }
                Ok(n)
            }
            // Moves (a yrs-only kind that Yjs cannot read either) and unknown kinds.
            _ => Err(malformed("unsupported content")),
        }
    }

    /// The delete set at the end of an update.
    fn delete_set(&mut self) -> Result<(), Malformed> {
        let mut ranges = 0usize;
        // A client entry is at least a client id and a range count.
        let clients = self.count(2)?;
        if clients > DELETE_RANGES_MAX as u64 {
            return Err(malformed("too many delete ranges"));
        }
        for _ in 0..clients {
            self.client()?;
            // A range is a clock and a length.
            let n = self.count(2)?;
            ranges = ranges.saturating_add(usize::try_from(n).unwrap_or(usize::MAX));
            if ranges > DELETE_RANGES_MAX {
                return Err(malformed("too many delete ranges"));
            }
            for _ in 0..n {
                // yrs adds the length to the clock in 32 bits.
                let clock = self.var()?;
                if clock.saturating_add(self.var()?) > u64::from(u32::MAX) {
                    return Err(malformed("clock overflow"));
                }
            }
        }
        Ok(())
    }
}

/// Checks a v1 state vector (a step 1 payload) before yrs decodes it: yrs reserves room for the
/// entry count it reads first, so a count the bytes cannot hold is refused here.
///
/// # Errors
/// `Malformed` when the count does not fit the bytes or an entry is cut off.
pub fn check_state_vector(state_vector: &[u8]) -> Result<(), Malformed> {
    let mut c = Check::new(state_vector);
    // An entry is a client id and a clock.
    for _ in 0..c.count(2)? {
        c.client()?;
        c.u32()?;
    }
    Ok(())
}

/// The struct counts of a v1 update (the hub's own encoded state), per client, by one rule that
/// does not depend on how a CRDT library happened to split and merge its blocks (docs/SYNC.md
/// 5.4; the hub's ref work budget). Yjs and yrs agree on every unit of a document (its origin,
/// right origin and kind) but not always on where block boundaries fall, so the rule counts the
/// runs of units that a fully merged layout would hold: a unit continues the run of the unit
/// before it (same client, previous clock) when both are GC, or both are items of the same
/// mergeable content (deleted, JSON, string, `Any`) and the unit's origin is that unit, its right
/// origin is the same, and no other item names that unit as its origin. Twin of the TypeScript
/// `structCounts`.
///
/// # Errors
/// `Malformed` when the bytes do not read as a v1 update.
pub fn struct_counts(update: &[u8]) -> Result<HashMap<u64, u64>, Malformed> {
    // Every unit some item names as its origin, with how many items name it.
    let mut named: HashMap<u64, Vec<u64>> = HashMap::new();
    each_struct(update, |_, _, s| {
        if let Some((client, clock)) = s.origin {
            named.entry(client).or_default().push(clock);
        }
    })?;
    let named: HashMap<u64, Vec<(u64, u64)>> = named
        .into_iter()
        .map(|(client, mut clocks)| {
            clocks.sort_unstable();
            let mut counted: Vec<(u64, u64)> = Vec::new();
            for clock in clocks {
                match counted.last_mut() {
                    Some(last) if last.0 == clock => last.1 += 1,
                    _ => counted.push((clock, 1)),
                }
            }
            (client, counted)
        })
        .collect();
    let none = Vec::new();
    let named_in = |client: u64| named.get(&client).unwrap_or(&none);
    let mut out: HashMap<u64, u64> = HashMap::new();
    let mut prev: Option<StructHead> = None;
    each_struct(update, |client, first, s| {
        let named = named_in(client);
        let continues = !first
            && prev.is_some_and(|p| {
                p.clock + p.len == s.clock
                    && match (p.kind, s.kind) {
                        (StructKind::Gc, StructKind::Gc) => true,
                        (StructKind::Item(a), StructKind::Item(b)) => {
                            let at = s.clock.wrapping_sub(1);
                            let i = named.partition_point(|e| e.0 < at);
                            let only_s = named.get(i).is_some_and(|e| e.0 == at && e.1 == 1);
                            a == b
                                && MERGEABLE.contains(&a)
                                && s.origin == Some((client, at))
                                && s.right_origin == p.right_origin
                                && only_s
                        }
                        _ => false,
                    }
            });
        let mut runs = u64::from(!continues);
        if let StructKind::Item(_) = s.kind {
            // A unit inside the struct that another item names as its origin ends a run.
            let last = s.clock + s.len.saturating_sub(1);
            runs += (named.partition_point(|e| e.0 < last)
                - named.partition_point(|e| e.0 < s.clock)) as u64;
        }
        *out.entry(client).or_insert(0) += runs;
        prev = Some(s);
    })?;
    Ok(out)
}

/// Content kinds whose adjacent items Yjs and yrs merge into one.
const MERGEABLE: [u8; 4] = [
    BLOCK_ITEM_DELETED_REF_NUMBER,
    BLOCK_ITEM_JSON_REF_NUMBER,
    BLOCK_ITEM_STRING_REF_NUMBER,
    BLOCK_ITEM_ANY_REF_NUMBER,
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum StructKind {
    Gc,
    Skip,
    /// An item, by its content ref.
    Item(u8),
}

/// One struct of a v1 update: its first clock, length, kind, origin and right origin.
#[derive(Clone, Copy)]
struct StructHead {
    clock: u64,
    len: u64,
    kind: StructKind,
    origin: Option<(u64, u64)>,
    right_origin: Option<(u64, u64)>,
}

/// Calls `f(client, first, head)` for every struct of a v1 update, in order (`first`: the first
/// struct of its client entry), without decoding content.
fn each_struct(update: &[u8], mut f: impl FnMut(u64, bool, StructHead)) -> Result<(), Malformed> {
    let mut c = Check::new(update);
    // A client entry is at least a struct count, a client id and a clock.
    for _ in 0..c.count(3)? {
        let n = c.count(1)?;
        let client = c.var()?;
        let mut clock = c.var()?;
        for i in 0..n {
            let info = c.byte()?;
            let mut head = StructHead {
                clock,
                len: 0,
                kind: StructKind::Item(info & 0b1111),
                origin: None,
                right_origin: None,
            };
            if info == BLOCK_GC_REF_NUMBER || info == BLOCK_SKIP_REF_NUMBER {
                head.kind = if info == BLOCK_GC_REF_NUMBER {
                    StructKind::Gc
                } else {
                    StructKind::Skip
                };
                head.len = c.var()?;
            } else {
                if info & HAS_ORIGIN != 0 {
                    head.origin = Some((c.var()?, c.var()?));
                }
                if info & HAS_RIGHT_ORIGIN != 0 {
                    head.right_origin = Some((c.var()?, c.var()?));
                }
                if info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0 {
                    if c.var()? == 1 {
                        c.string()?;
                    } else {
                        c.var()?;
                        c.var()?;
                    }
                    if info & HAS_PARENT_SUB != 0 {
                        c.string()?;
                    }
                }
                head.len = c.content(info)?;
            }
            clock = clock.saturating_add(head.len);
            f(client, i == 0, head);
        }
    }
    Ok(())
}

/// Bytes the v1 decoder has not read yet must start with a count no larger than they can hold.
fn check_count(d: &mut DecoderV1<'_>, count: u64, min_bytes: usize) -> Result<(), Malformed> {
    let left = d.read_to_end().map_err(malformed)?.len();
    if count > (left / min_bytes.max(1)) as u64 {
        return Err(malformed("count over the input size"));
    }
    Ok(())
}

/// A `varString` read through yrs' decoder, checked to be UTF-8.
fn checked_string(d: &mut DecoderV1<'_>) -> Result<(), Malformed> {
    let b = d.read_buf().map_err(malformed)?;
    std::str::from_utf8(b).map_err(|_| malformed("string is not UTF-8"))?;
    Ok(())
}

/// Decodes `update` without applying it.
///
/// # Errors
/// `Malformed` when the bytes do not decode as a v1 update.
pub fn scan_update(update: &[u8]) -> Result<UpdateScan, Malformed> {
    let mut d = DecoderV1::new(Cursor::new(update));
    let clients = var32(&mut d)?;
    // A client entry is at least a struct count, a client id and a clock.
    check_count(&mut d, u64::from(clients), 3)?;
    let mut items_left = ITEMS_PER_UPDATE_MAX;
    if clients as usize > items_left {
        return Err(malformed("too many items"));
    }
    items_left -= clients as usize;
    let mut out: Vec<(u64, Vec<ParsedItem>)> = Vec::new();
    for _ in 0..clients {
        let count = var32(&mut d)?;
        items_left = items_left
            .checked_sub(count as usize)
            .ok_or_else(|| malformed("too many items"))?;
        let client = client_id(var64(&mut d)?)?;
        let mut clock = var32(&mut d)?;
        // A struct is at least its info byte.
        check_count(&mut d, u64::from(count), 1)?;
        let mut list = Vec::new();
        for _ in 0..count {
            let info = d.read_info().map_err(malformed)?;
            let (len, units, origin, right_origin) = match info {
                BLOCK_SKIP_REF_NUMBER | BLOCK_GC_REF_NUMBER => (var32(&mut d)?, None, None, None),
                info => {
                    let own = ID::new(client, clock);
                    let origin = if info & HAS_ORIGIN != 0 {
                        Some(read_id(&mut d, own)?)
                    } else {
                        None
                    };
                    let right_origin = if info & HAS_RIGHT_ORIGIN != 0 {
                        Some(read_id(&mut d, own)?)
                    } else {
                        None
                    };
                    if info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN) == 0 {
                        // yrs and Yjs read a parent name when this is 1 and an id otherwise.
                        if var32(&mut d)? == 1 {
                            checked_string(&mut d)?;
                        } else {
                            read_id(&mut d, own)?;
                        }
                        if info & HAS_PARENT_SUB != 0 {
                            checked_string(&mut d)?;
                        }
                    }
                    // yrs decodes the content only after it passed the same walk here.
                    Check::new(d.read_to_end().map_err(malformed)?).content(info)?;
                    let content = ItemContent::decode(&mut d, info).map_err(malformed)?;
                    let units = match &content {
                        ItemContent::String(s) => Some(s.as_str().encode_utf16().collect()),
                        _ => None,
                    };
                    let len = content.len(OffsetKind::Utf16);
                    (len, units, origin, right_origin)
                }
            };
            // Yjs and yrs never write an empty struct, and yrs computes the last clock of one as
            // `clock + len - 1` (an empty GC at clock 0 overflows when it is integrated).
            if len == 0 {
                return Err(malformed("empty struct"));
            }
            list.push(ParsedItem {
                clock,
                len,
                units,
                origin,
                right_origin,
            });
            clock = clock
                .checked_add(len)
                .filter(|end| *end <= CLOCK_MAX)
                .ok_or_else(|| malformed("clock overflow"))?;
        }
        out.push((client.get(), list));
    }
    Check::new(d.read_to_end().map_err(malformed)?).delete_set()?;
    let delete_set = IdSet::decode(&mut d).map_err(malformed)?;
    // Yjs and yrs write each client once. Read twice, Yjs keeps the last entry and yrs both, in
    // order, so the two would integrate different content.
    let mut index = HashMap::new();
    for (i, (client, _)) in out.iter().enumerate() {
        if index.insert(*client, i).is_some() {
            return Err(malformed("a client has two entries"));
        }
    }
    Ok(UpdateScan {
        clients: out,
        index,
        delete_set,
    })
}

/// Where a referenced id sits.
#[derive(Clone, Copy)]
enum Unit {
    /// A live body unit of the hub at this index.
    Hub(usize, u16),
    /// A unit of a string item of the update itself: (client, item index, offset, unit).
    Own(u64, usize, u32, u16),
    /// Unknown, deleted, or not a body unit: no rule applies.
    None,
}

impl Unit {
    fn value(self) -> Option<u16> {
        match self {
            Unit::Hub(_, u) | Unit::Own(_, _, _, u) => Some(u),
            Unit::None => None,
        }
    }
}

fn adjacent(a: Unit, b: Unit) -> bool {
    match (a, b) {
        (Unit::Hub(i, _), Unit::Hub(j, _)) => j == i + 1,
        (Unit::Own(c1, i1, o1, _), Unit::Own(c2, i2, o2, _)) => {
            c1 == c2 && i1 == i2 && o2 == o1 + 1
        }
        _ => false,
    }
}

impl UpdateScan {
    /// The item of this update that holds `id`: its index in the client's list and the item. The
    /// lists are in clock order, so this is a binary search.
    fn own_item(&self, id: &ID) -> Option<(usize, &ParsedItem)> {
        let list = &self.clients[*self.index.get(&id.client.get())?].1;
        let i = list
            .partition_point(|it| it.clock <= id.clock)
            .checked_sub(1)?;
        let it = &list[i];
        (id.clock - it.clock < it.len).then_some((i, it))
    }

    /// Distinct ids the update names that are not items of the update itself (origins, right
    /// origins and the ends of deleted ranges), counted per client. The hub resolves each in its
    /// document by a binary search, and yrs may split the block an id falls in, which copies that
    /// client's block list; so the hub budgets these counts against the struct counts of the
    /// clients they name. Linear in the update. Twin of the TypeScript `hubRefs`.
    #[must_use]
    pub fn hub_refs(&self) -> HashMap<u64, usize> {
        let mut seen: HashSet<(u64, u32)> = HashSet::new();
        let mut out: HashMap<u64, usize> = HashMap::new();
        let mut note = |id: &ID| {
            if self.own_item(id).is_none() && seen.insert((id.client.get(), id.clock)) {
                *out.entry(id.client.get()).or_insert(0) += 1;
            }
        };
        for (_, list) in &self.clients {
            for it in list {
                it.origin
                    .iter()
                    .chain(it.right_origin.iter())
                    .for_each(&mut note);
            }
        }
        for (client, range) in self.delete_set.iter() {
            for span in range {
                if span.start < span.end {
                    note(&ID::new(*client, span.start));
                    note(&ID::new(*client, span.end - 1));
                }
            }
        }
        out
    }

    /// The number of distinct ids the update names outside itself ([`Self::hub_refs`], all
    /// clients).
    #[must_use]
    pub fn hub_ref_count(&self) -> usize {
        self.hub_refs().values().sum()
    }

    /// Client ids whose structs reach past the hub's state vector (`hub`): the ids this update
    /// writes with for the first time.
    #[must_use]
    pub fn new_clients(&self, hub: &StateVector) -> Vec<u64> {
        self.clients
            .iter()
            .filter(|(client, list)| {
                let known = hub.get(&ClientID::new(*client));
                list.iter()
                    .any(|it| it.clock.saturating_add(it.len) > known)
            })
            .map(|(client, _)| *client)
            .collect()
    }

    /// Whether applying the update would change nothing in `doc`: no struct reaches past the doc's
    /// state vector and every deletion is already deleted there (an answer to the hub's step 1
    /// from a guest that has nothing of its own). The doc's delete set is read only when the
    /// update deletes something; the doc is never copied.
    #[must_use]
    pub fn adds_nothing(&self, doc: &NoteDoc) -> bool {
        if !self.new_clients(&doc.state_vector()).is_empty() {
            return false;
        }
        if self
            .delete_set
            .iter()
            .all(|(_, r)| r.iter().all(std::ops::Range::is_empty))
        {
            return true;
        }
        let deleted = doc.snapshot().delete_set;
        self.delete_set
            .iter()
            .all(|(client, range)| match deleted.get(client) {
                Some(have) => range.subset_of(have),
                None => range.iter().all(std::ops::Range::is_empty),
            })
    }

    /// Number of U+FFFD in the strings the update inserts.
    #[must_use]
    pub fn inserted_replacement_chars(&self) -> usize {
        self.clients
            .iter()
            .flat_map(|(_, list)| list.iter())
            .filter_map(|it| it.units.as_ref())
            .map(|u| u.iter().filter(|&&c| c == 0xFFFD).count())
            .sum()
    }

    /// Resolves `id` in the update itself (binary search over the client's items, which are in
    /// clock order) or in the hub document (`hub`).
    fn unit_at(&self, hub: &mut HubLookup<'_>, id: &ID) -> Result<Unit, Malformed> {
        let client = id.client.get();
        if let Some((i, it)) = self.own_item(id) {
            let off = id.clock - it.clock;
            return Ok(match &it.units {
                Some(u) => u
                    .get(off as usize)
                    .map_or(Unit::None, |unit| Unit::Own(client, i, off, *unit)),
                None => Unit::None,
            });
        }
        hub.unit_at(id)
    }

    /// The first explicit split the update makes against the hub document `doc` (before applying
    /// it): an item whose origin is a high surrogate or whose right origin is a low surrogate, an
    /// item placed between an adjacent `\r` and `\n`, a deletion that starts on a low or ends on a
    /// high surrogate, or a string item the hub already holds in part whose rest starts on a low
    /// surrogate (both libraries cut such an item where the hub's clock ends: Yjs replaces the
    /// halves with U+FFFD, and yrs keeps the pair whole, so its block list no longer adds up).
    ///
    /// # Errors
    /// `Malformed` when the update names an id outside itself and the hub's body cannot be
    /// indexed (it holds content other than text, which the guest checks never let in): the hub
    /// refuses such an update rather than resolving each id with a walk of its own.
    pub fn explicit_split(&self, doc: &NoteDoc) -> Result<Option<Split>, Malformed> {
        let state = doc.state_vector();
        for (client, list) in &self.clients {
            let known = state.get(&ClientID::new(*client));
            for it in list {
                if let Some(units) = &it.units
                    && it.clock < known
                    && known < it.clock + it.len
                    && units
                        .get((known - it.clock) as usize)
                        .copied()
                        .is_some_and(is_low_surrogate)
                {
                    return Ok(Some(Split::SurrogatePair));
                }
            }
        }
        let mut hub = HubLookup::new(doc);
        let cr = u16::from(b'\r');
        let lf = u16::from(b'\n');
        let mut line_break = false;
        for (_, list) in &self.clients {
            for it in list {
                let left = match it.origin {
                    Some(id) => self.unit_at(&mut hub, &id)?,
                    None => Unit::None,
                };
                let right = match it.right_origin {
                    Some(id) => self.unit_at(&mut hub, &id)?,
                    None => Unit::None,
                };
                if left.value().is_some_and(is_high_surrogate)
                    || right.value().is_some_and(is_low_surrogate)
                {
                    return Ok(Some(Split::SurrogatePair));
                }
                if left.value() == Some(cr) && right.value() == Some(lf) && adjacent(left, right) {
                    line_break = true;
                }
            }
        }
        for (client, range) in self.delete_set.iter() {
            for span in range {
                if span.start >= span.end {
                    continue;
                }
                let first = self.unit_at(&mut hub, &ID::new(*client, span.start))?;
                let last = self.unit_at(&mut hub, &ID::new(*client, span.end - 1))?;
                if first.value().is_some_and(is_low_surrogate)
                    || last.value().is_some_and(is_high_surrogate)
                {
                    return Ok(Some(Split::SurrogatePair));
                }
            }
        }
        Ok(line_break.then_some(Split::LineBreak))
    }
}

/// Where the live string items of the hub's body start: for each client, `(clock, len, index)`
/// in clock order.
type BodyIndex = HashMap<u64, Vec<(u32, u32, usize)>>;

/// Resolves ids in the hub document's body. The body is walked once, on the first lookup, to
/// find where each live item starts; after that an id costs a binary search. Answers are
/// memoized by id.
struct HubLookup<'a> {
    doc: &'a NoteDoc,
    /// The body's UTF-16 units and, when the walk accounted for all of them, the index.
    body: Option<(Vec<u16>, Option<BodyIndex>)>,
    memo: HashMap<(u64, u32), Unit>,
}

impl<'a> HubLookup<'a> {
    fn new(doc: &'a NoteDoc) -> Self {
        HubLookup {
            doc,
            body: None,
            memo: HashMap::new(),
        }
    }

    fn unit_at(&mut self, id: &ID) -> Result<Unit, Malformed> {
        let key = (id.client.get(), id.clock);
        if let Some(found) = self.memo.get(&key) {
            return Ok(*found);
        }
        let found = self.find(id)?;
        self.memo.insert(key, found);
        Ok(found)
    }

    /// The live body unit `id` names, or `Unit::None` when it is unknown, deleted, not countable
    /// or not in the body: what a sticky index at `id` resolves to when the offsets after and
    /// before it differ by one. `Malformed` when the body has no index: resolving each id by a
    /// sticky index walk instead has no bound on its work.
    fn find(&mut self, id: &ID) -> Result<Unit, Malformed> {
        let doc = self.doc;
        let (units, index) = self.body.get_or_insert_with(|| {
            let units = doc.body_units();
            let index = body_index(doc, units.len());
            (units, index)
        });
        let Some(index) = index else {
            return Err(malformed("the body cannot be indexed"));
        };
        let Some(list) = index.get(&id.client.get()) else {
            return Ok(Unit::None);
        };
        let Some(i) = list.partition_point(|e| e.0 <= id.clock).checked_sub(1) else {
            return Ok(Unit::None);
        };
        let (clock, len, start) = list[i];
        if id.clock - clock >= len {
            return Ok(Unit::None);
        }
        let at = start + (id.clock - clock) as usize;
        Ok(units.get(at).map_or(Unit::None, |u| Unit::Hub(at, *u)))
    }
}

/// One walk over the body: the start index of every live item. `None` when the walk does not
/// account for every unit of the body (content other than strings); lookups then refuse the
/// update.
///
/// The walk is yrs' diff between the current snapshot and an empty one, which yields every live
/// item with its id. Taking it splits the document by the snapshot, which only reads blocks at
/// each client's end clock; yrs 0.26 cannot look up that clock for a client whose clock is 1, or
/// 2 in two blocks (`find_pivot` divides by zero or indexes past the list). When the document
/// has such a client, the walk runs on a copy in which each one is extended by a GC range past
/// that clock (GC ranges are never part of the body).
fn body_index(doc: &NoteDoc, units: usize) -> Option<BodyIndex> {
    let small: Vec<(u64, u32)> = doc
        .state_vector()
        .iter()
        .filter(|(_, clock)| **clock <= 2)
        .map(|(client, clock)| (client.get(), *clock))
        .collect();
    let padded;
    let target = if small.is_empty() {
        doc
    } else {
        padded = NoteDoc::from_state(&doc.encode_state_v1(), None, ORIGIN_REMOTE).ok()?;
        padded
            .apply_update(&gc_padding(&small), ORIGIN_REMOTE)
            .ok()?;
        &padded
    };
    let hi = target.snapshot();
    // Nothing is visible in an empty snapshot, so every live item comes with its id.
    let lo = Snapshot::new(StateVector::default(), IdSet::new());
    let chunks = {
        let mut txn = target.doc().transact_mut();
        target
            .body_ref()
            .diff_range(&mut txn, Some(&hi), Some(&lo), YChange::identity)
    };
    let mut index: BodyIndex = HashMap::new();
    let mut at = 0usize;
    for d in chunks {
        let (Out::Any(Any::String(s)), Some(change)) = (&d.insert, &d.ychange) else {
            return None;
        };
        let len = s.encode_utf16().count();
        index.entry(change.id.client.get()).or_default().push((
            change.id.clock,
            u32::try_from(len).ok()?,
            at,
        ));
        at += len;
    }
    if at != units {
        return None;
    }
    for list in index.values_mut() {
        list.sort_unstable_by_key(|e| e.0);
    }
    Some(index)
}

/// A v1 update that gives each `(client, clock)` a GC range of 3 at that clock.
fn gc_padding(clients: &[(u64, u32)]) -> Vec<u8> {
    fn var(mut n: u64, out: &mut Vec<u8>) {
        while n > 0x7f {
            out.push((n & 0x7f) as u8 | 0x80);
            n >>= 7;
        }
        out.push(n as u8);
    }
    let mut u = Vec::new();
    var(clients.len() as u64, &mut u);
    for (client, clock) in clients {
        var(1, &mut u);
        var(*client, &mut u);
        var(u64::from(*clock), &mut u);
        u.push(BLOCK_GC_REF_NUMBER);
        var(3, &mut u);
    }
    // An empty delete set.
    u.push(0);
    u
}

/// Resolves one id by its sticky index offsets (a walk over the body): the reference the body
/// index is tested against.
#[cfg(test)]
fn walk_unit(doc: &NoteDoc, units: &[u16], id: &ID) -> Unit {
    use yrs::branch::BranchPtr;
    use yrs::{Assoc, StickyIndex};
    let body = BranchPtr::from(AsRef::<yrs::branch::Branch>::as_ref(doc.body_ref()));
    let txn = doc.doc().transact();
    let at = StickyIndex::from_id(*id, Assoc::After).get_offset(&txn);
    let before = StickyIndex::from_id(*id, Assoc::Before).get_offset(&txn);
    match (at, before) {
        (Some(a), Some(b)) if a.branch == body && b.index == a.index + 1 => {
            let idx = a.index as usize;
            units.get(idx).map_or(Unit::None, |u| Unit::Hub(idx, *u))
        }
        _ => Unit::None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::updates::encoder::Encode;

    /// A v1 update with one item of `content_ref` under the root type `parent` (client 7, clock 0)
    /// and an empty delete set.
    fn item_update(content_ref: u8, parent: &[u8], content: &[u8]) -> Vec<u8> {
        let mut u = vec![1, 1, 7, 0, content_ref, 1, parent.len() as u8];
        u.extend_from_slice(parent);
        u.extend_from_slice(content);
        u.push(0);
        u
    }

    #[test]
    fn well_formed_items_still_scan() {
        let string = item_update(BLOCK_ITEM_STRING_REF_NUMBER, b"body", &[2, b'h', b'i']);
        assert!(scan_update(&string).is_ok());
        let any = item_update(
            BLOCK_ITEM_ANY_REF_NUMBER,
            b"meta",
            &[2, 119, 1, b'x', 117, 2, 125, 5, 126],
        );
        assert!(scan_update(&any).is_ok());
        let doc = NoteDoc::new(Some(9));
        assert!(check_state_vector(&doc.state_vector().encode_v1()).is_ok());
    }

    #[test]
    fn counts_larger_than_the_input_are_refused_before_yrs_reserves_memory() {
        // A state vector claiming 2^32 - 1 entries.
        assert!(check_state_vector(&[0xff, 0xff, 0xff, 0xff, 0x0f]).is_err());
        assert!(check_state_vector(&[2, 1, 1]).is_err());
        // A delete set with one client claiming 2^32 - 1 ranges.
        assert!(scan_update(&[0, 1, 7, 0xff, 0xff, 0xff, 0xff, 0x0f]).is_err());
        // An update claiming 2^32 - 1 clients, or structs.
        assert!(scan_update(&[0xff, 0xff, 0xff, 0xff, 0x0f, 0]).is_err());
        assert!(scan_update(&[1, 0xff, 0xff, 0xff, 0xff, 0x0f, 7, 0, 0]).is_err());
        // An `Any` array and map of 2^32 - 1 values inside one item.
        for tag in [117, 118] {
            let u = item_update(
                BLOCK_ITEM_ANY_REF_NUMBER,
                b"meta",
                &[1, tag, 0xff, 0xff, 0xff, 0xff, 0x0f],
            );
            assert!(scan_update(&u).is_err(), "{tag}");
        }
        // And 2^64-ish counts saturate instead of wrapping.
        let huge = [0xff; 12];
        let mut u = vec![1, 1, 7, 0, BLOCK_ITEM_ANY_REF_NUMBER, 1, 4];
        u.extend_from_slice(b"meta");
        u.extend_from_slice(&[1, 117]);
        u.extend_from_slice(&huge);
        u.push(0x01);
        assert!(scan_update(&u).is_err());
    }

    #[test]
    fn strings_must_be_utf8_everywhere_yrs_reads_one() {
        let bad = [0xe0, 0x80];
        let mut content = vec![2];
        content.extend_from_slice(&bad);
        assert!(
            scan_update(&item_update(
                BLOCK_ITEM_STRING_REF_NUMBER,
                b"body",
                &content
            ))
            .is_err()
        );
        assert!(scan_update(&item_update(BLOCK_ITEM_EMBED_REF_NUMBER, b"body", &content)).is_err());
        assert!(scan_update(&item_update(BLOCK_ITEM_STRING_REF_NUMBER, &bad, &[1, b'a'])).is_err());
        let mut any = vec![1, 119, 2];
        any.extend_from_slice(&bad);
        assert!(scan_update(&item_update(BLOCK_ITEM_ANY_REF_NUMBER, b"meta", &any)).is_err());
        let mut key = vec![1, 118, 1, 2];
        key.extend_from_slice(&bad);
        key.push(126);
        assert!(scan_update(&item_update(BLOCK_ITEM_ANY_REF_NUMBER, b"meta", &key)).is_err());
    }

    #[test]
    fn deep_nesting_and_unsupported_kinds_are_refused() {
        let mut deep = vec![1];
        for _ in 0..=ANY_DEPTH_MAX {
            deep.extend_from_slice(&[117, 1]);
        }
        deep.push(126);
        assert!(scan_update(&item_update(BLOCK_ITEM_ANY_REF_NUMBER, b"meta", &deep)).is_err());
        let mut ok = vec![1];
        for _ in 0..ANY_DEPTH_MAX - 1 {
            ok.extend_from_slice(&[117, 1]);
        }
        ok.push(126);
        assert!(scan_update(&item_update(BLOCK_ITEM_ANY_REF_NUMBER, b"meta", &ok)).is_ok());
        // A move (ref 11) and a weak link type (type ref 7).
        assert!(scan_update(&item_update(11, b"body", &[0, 7, 0])).is_err());
        assert!(scan_update(&item_update(BLOCK_ITEM_TYPE_REF_NUMBER, b"meta", &[7])).is_err());
    }

    fn var(mut n: u32, out: &mut Vec<u8>) {
        loop {
            let b = (n & 0x7f) as u8;
            n >>= 7;
            if n == 0 {
                out.push(b);
                return;
            }
            out.push(b | 0x80);
        }
    }

    /// One client with `count` structs: `gc` garbage-collected structs, or string items that each
    /// name the one before as their origin.
    fn many_items(count: u32, gc: bool) -> Vec<u8> {
        let mut u = vec![1];
        var(count, &mut u);
        u.extend_from_slice(&[7, 0]);
        for i in 0..count {
            if gc {
                u.extend_from_slice(&[0, 1]);
            } else if i == 0 {
                u.extend_from_slice(&[BLOCK_ITEM_STRING_REF_NUMBER, 1, 4]);
                u.extend_from_slice(b"body");
                u.extend_from_slice(&[1, b'a']);
            } else {
                u.push(BLOCK_ITEM_STRING_REF_NUMBER | HAS_ORIGIN);
                u.push(7);
                var(i - 1, &mut u);
                u.extend_from_slice(&[1, b'a']);
            }
        }
        u.push(0);
        u
    }

    #[test]
    fn an_update_over_the_item_cap_is_refused_and_one_at_the_cap_is_read() {
        let cap = u32::try_from(ITEMS_PER_UPDATE_MAX).unwrap();
        assert!(scan_update(&many_items(cap - 1, true)).is_ok());
        assert!(scan_update(&many_items(cap, true)).is_err());
    }

    #[test]
    fn a_large_update_resolves_every_origin_without_scanning_the_item_list() {
        // 40,000 items each placed after the one before: every origin is an own-item lookup.
        let doc = NoteDoc::new(Some(9));
        let scan = scan_update(&many_items(40_000, false)).expect("scans");
        assert_eq!(scan.explicit_split(&doc), Ok(None));
    }

    /// One client with `count` items that each name a different id of another client as origin.
    fn hub_refs(count: u32) -> Vec<u8> {
        let mut u = vec![1];
        var(count, &mut u);
        u.extend_from_slice(&[7, 0]);
        for i in 0..count {
            u.extend_from_slice(&[BLOCK_ITEM_STRING_REF_NUMBER | HAS_ORIGIN, 9]);
            var(i, &mut u);
            u.extend_from_slice(&[1, b'a']);
        }
        u.push(0);
        u
    }

    #[test]
    fn ids_outside_the_update_are_counted_without_scanning_the_item_list() {
        assert_eq!(scan_update(&hub_refs(5000)).unwrap().hub_ref_count(), 5000);
        // Ids of the update's own items never count, however many there are.
        let own = scan_update(&many_items(20_000, false)).expect("scans");
        assert_eq!(own.hub_ref_count(), 0);
    }

    /// Every id of a document with small clients (clock 1, and clock 2 in two blocks, which yrs
    /// cannot look up at their end clock), deletions and a CRLF resolves through the body index
    /// exactly as through a sticky index walk.
    #[test]
    fn the_body_index_resolves_every_id_as_a_walk_does() {
        use crate::doc::ORIGIN_LOCAL;
        let hub = NoteDoc::new(Some(1));
        hub.insert_body(
            0,
            "hello
world 😀 end",
            ORIGIN_LOCAL,
        )
        .expect("insert");
        let sync = |from: &NoteDoc, to: &NoteDoc| {
            to.apply_update(&from.encode_diff_v1(&to.state_vector()), ORIGIN_REMOTE)
                .expect("sync");
        };
        let one = NoteDoc::new(Some(2));
        sync(&hub, &one);
        one.insert_body(3, "X", ORIGIN_LOCAL).expect("insert");
        let two = NoteDoc::new(Some(3));
        sync(&hub, &two);
        two.insert_body(0, "y", ORIGIN_LOCAL).expect("insert");
        two.insert_body(9, "z", ORIGIN_LOCAL).expect("insert");
        sync(&one, &hub);
        sync(&two, &hub);
        hub.delete_body(1, 2, ORIGIN_LOCAL).expect("delete");
        hub.insert_body(4, "abc", ORIGIN_LOCAL).expect("insert");
        hub.delete_body(5, 1, ORIGIN_LOCAL).expect("delete");

        let units = hub.body_units();
        assert!(
            body_index(&hub, units.len()).is_some(),
            "the index covers the body"
        );
        let mut lookup = HubLookup::new(&hub);
        let mut live = 0;
        for (client, clock) in hub.state_vector().iter() {
            for k in 0..*clock + 2 {
                let id = ID::new(*client, k);
                let a = lookup.find(&id).expect("the body is indexed");
                let b = walk_unit(&hub, &units, &id);
                let key = |u: Unit| match u {
                    Unit::Hub(i, v) => Some((i, v)),
                    _ => None,
                };
                assert_eq!(key(a), key(b), "{id}");
                live += usize::from(key(a).is_some());
            }
        }
        assert_eq!(live, units.len());
    }

    /// A hub body that cannot be indexed (content other than text, which the guest checks never
    /// let in) is not resolved by a walk per id, which has no bound on its work: an update that
    /// names a body id is refused as malformed.
    #[test]
    fn an_update_naming_an_unindexable_body_is_refused() {
        use crate::doc::{ORIGIN_LOCAL, UpdateRefusal, check_guest_update};
        let hub = NoteDoc::new(Some(1));
        hub.insert_body(0, "hello", ORIGIN_LOCAL).expect("insert");
        {
            let mut txn = hub.doc().transact_mut();
            hub.body_ref().insert_embed(&mut txn, 2, Any::Bool(true));
        }
        assert!(body_index(&hub, hub.body_units().len()).is_none());
        // Client 7 types "x" after the body's first unit (client 1, clock 0).
        let update = [
            1,
            1,
            7,
            0,
            BLOCK_ITEM_STRING_REF_NUMBER | HAS_ORIGIN,
            1,
            0,
            1,
            b'x',
            0,
        ];
        let scan = scan_update(&update).expect("scans");
        assert!(scan.explicit_split(&hub).is_err());
        assert_eq!(
            check_guest_update(&hub, &update),
            Err(UpdateRefusal::Malformed)
        );
        // An update that names nothing outside itself never looks at the body.
        let own = scan_update(&many_items(3, false)).expect("scans");
        assert_eq!(own.explicit_split(&hub), Ok(None));
    }

    /// The same document in Yjs' layout (client 101's "ab" in one block) and in yrs' layout ("a"
    /// and "b" apart, after client 102's "z" split them) has the same struct counts: "b" does not
    /// continue "a" because "z" also names "a" as its origin.
    #[test]
    fn struct_counts_do_not_depend_on_the_block_layout() {
        let bytes = |hex: &str| -> Vec<u8> {
            (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex"))
                .collect()
        };
        let yjs = bytes("02016600846500017a026500040104626f6479026162446500015100");
        let yrs = bytes("02016600846500017a036500040104626f647901618465000162446500015100");
        let want = HashMap::from([(101, 3), (102, 1)]);
        assert_eq!(struct_counts(&yjs).expect("reads"), want);
        assert_eq!(struct_counts(&yrs).expect("reads"), want);
    }
}
