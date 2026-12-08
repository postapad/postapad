//! Typed params of every method (section 7). Unknown fields are rejected with `bad-params`.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::base64;
use crate::protocol::{Limits, MAX_CONN, MAX_ID, WireError};
use postapad_vault::api::{
    MAX_AUTHOR_DEVICE_ID_BYTES, MAX_AUTHOR_NAME_BYTES, MAX_REVISION_AUTHORS,
};

fn required_option<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Empty {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ListScope {
    Notes,
    Trash,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListParams {
    #[serde(rename = "in", default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ListScope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IdParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadManyParams {
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateParams {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateItem {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CreateManyParams {
    pub items: Vec<CreateItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct WriteParams {
    pub id: String,
    pub text: String,
    pub expected_rev: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MoveParams {
    pub id: String,
    pub group: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_rev: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IdRevParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_rev: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathParams {
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenameGroupParams {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PutBlobParams {
    pub note_id: String,
    pub name: String,
    /// Standard base64 with padding.
    pub bytes: String,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
}

impl PutBlobParams {
    /// Decodes `bytes`.
    ///
    /// # Errors
    /// `bad-params` when the text is not strict base64.
    pub fn decode(&self) -> Result<Vec<u8>, WireError> {
        base64::decode(&self.bytes).ok_or_else(WireError::bad_params)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BlobRef {
    pub note_id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ListBlobsParams {
    pub note_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_trashed: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ListAllBlobsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_trashed: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NameParams {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct WriteVaultFileParams {
    pub name: String,
    pub text: String,
    /// Required; `null` means create-new.
    #[serde(deserialize_with = "required_option")]
    pub expected_rev: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirParams {
    pub dir: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TrashVaultFileParams {
    pub name: String,
    pub expected_rev: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NoteIdParams {
    pub note_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RevisionRef {
    pub note_id: String,
    pub revision_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SaveReason {
    Auto,
    Manual,
    BeforeAi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthorKind {
    Device,
    External,
    Server,
}

/// One revision author (`RevisionAuthor`); the limits are checked in `Params::check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AuthorParam {
    pub kind: AuthorKind,
    #[serde(deserialize_with = "required_option")]
    pub device_id: Option<String>,
    pub name: String,
}

impl AuthorParam {
    fn is_valid(&self) -> bool {
        self.name.len() <= MAX_AUTHOR_NAME_BYTES
            && self
                .device_id
                .as_ref()
                .is_none_or(|d| !d.is_empty() && d.len() <= MAX_AUTHOR_DEVICE_ID_BYTES)
    }
}

fn authors_ok(a: Option<&Vec<AuthorParam>>) -> bool {
    a.is_none_or(|a| a.len() <= MAX_REVISION_AUTHORS && a.iter().all(AuthorParam::is_valid))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SaveRevisionParams {
    pub note_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SaveReason>,
    /// The retention policy object, passed through to the vault unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention: Option<Value>,
    /// Only sent to a sidecar whose `$hello` lists `revisionAuthors`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authors: Option<Vec<AuthorParam>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RestoreRevisionParams {
    pub note_id: String,
    pub revision_id: String,
    pub expected_rev: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authors: Option<Vec<AuthorParam>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchParams {
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AdoptParams {
    pub path: String,
    pub text: String,
    pub expected_rev: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Accept {
    pub min: u32,
    pub max: u32,
}

/// `ledgerEnable`: continue this device's ledger, or start a new one when `ledgerId` is missing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LedgerEnableParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_id: Option<String>,
}

/// `readLedger`: a ledger of the vault by id, or this session's ledger when `ledgerId` is missing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReadLedgerParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_id: Option<String>,
}

/// `ledgerVerify`: receipt lines the user gave, and an optional note scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LedgerVerifyParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloParams {
    pub client: String,
    pub accept: Accept,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnParams {
    pub conn: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CancelParams {
    pub conn: u32,
    pub id: u64,
}

macro_rules! methods {
    ($($variant:ident($ty:ty) = $name:literal),* $(,)?) => {
        /// Every method with its typed params.
        #[derive(Debug, Clone, PartialEq)]
        pub enum Params { $($variant($ty)),* }

        /// Every method name, in table order (renderer methods, then host methods).
        pub const METHOD_NAMES: &[&str] = &[$($name),*];

        impl Params {
            /// Decodes the params of `method`.
            ///
            /// # Errors
            /// `unknown-method` for an unknown name, `bad-params` for params of the wrong shape or
            /// beyond `limits`. The message never echoes input.
            pub fn parse(method: &str, params: Value, limits: &Limits) -> Result<Self, WireError> {
                let parsed = match method {
                    $($name => serde_json::from_value::<$ty>(params)
                        .map(Self::$variant)
                        .map_err(|_| WireError::bad_params())?,)*
                    _ => return Err(WireError::unknown_method()),
                };
                parsed.check(limits)?;
                Ok(parsed)
            }

            /// The wire name of the method.
            #[must_use]
            pub fn name(&self) -> &'static str {
                match self { $(Self::$variant(_) => $name),* }
            }

            /// The params as JSON again (used by the fixture round trip).
            #[must_use]
            pub fn to_value(&self) -> Value {
                match self {
                    $(Self::$variant(p) => serde_json::to_value(p).unwrap_or(Value::Null)),*
                }
            }
        }
    };
}

methods! {
    List(ListParams) = "list",
    Read(IdParams) = "read",
    ReadMany(ReadManyParams) = "readMany",
    Create(CreateParams) = "create",
    CreateMany(CreateManyParams) = "createMany",
    Write(WriteParams) = "write",
    Move(MoveParams) = "move",
    Trash(IdRevParams) = "trash",
    Restore(IdRevParams) = "restore",
    Purge(IdRevParams) = "purge",
    ListGroups(Empty) = "listGroups",
    CreateGroup(PathParams) = "createGroup",
    RenameGroup(RenameGroupParams) = "renameGroup",
    DeleteGroup(PathParams) = "deleteGroup",
    TrashGroup(PathParams) = "trashGroup",
    PutBlob(PutBlobParams) = "putBlob",
    GetBlob(BlobRef) = "getBlob",
    ListBlobs(ListBlobsParams) = "listBlobs",
    ListAllBlobs(ListAllBlobsParams) = "listAllBlobs",
    TrashBlob(BlobRef) = "trashBlob",
    RestoreBlob(BlobRef) = "restoreBlob",
    ReadVaultFile(NameParams) = "readVaultFile",
    WriteVaultFile(WriteVaultFileParams) = "writeVaultFile",
    ListVaultFiles(DirParams) = "listVaultFiles",
    TrashVaultFile(TrashVaultFileParams) = "trashVaultFile",
    ListRevisions(NoteIdParams) = "listRevisions",
    ReadRevision(RevisionRef) = "readRevision",
    SaveRevision(SaveRevisionParams) = "saveRevision",
    RestoreRevision(RestoreRevisionParams) = "restoreRevision",
    Verify(Empty) = "verify",
    SearchCandidates(SearchParams) = "searchCandidates",
    ListForeign(Empty) = "listForeign",
    ReadForeign(PathParams) = "readForeign",
    AdoptForeign(AdoptParams) = "adoptForeign",
    LedgerStatus(Empty) = "ledgerStatus",
    LedgerEnable(LedgerEnableParams) = "ledgerEnable",
    LedgerDisable(Empty) = "ledgerDisable",
    LedgerBackfill(Empty) = "ledgerBackfill",
    LedgerVerify(LedgerVerifyParams) = "ledgerVerify",
    ReadLedger(ReadLedgerParams) = "readLedger",
    Hello(HelloParams) = "$hello",
    Open(ConnParams) = "$open",
    Close(ConnParams) = "$close",
    Cancel(CancelParams) = "$cancel",
    Ping(Empty) = "$ping",
    Locate(IdParams) = "$locate",
    Resolve(PathParams) = "$resolve",
    Serve(Value) = "$serve",
}

impl Params {
    fn check(&self, limits: &Limits) -> Result<(), WireError> {
        let ok = match self {
            Self::ReadMany(p) => p.ids.len() <= limits.max_read_many,
            Self::CreateMany(p) => p.items.len() <= limits.max_batch_items,
            Self::LedgerVerify(p) => [&p.anchors, &p.note_ids]
                .into_iter()
                .all(|l| l.as_ref().is_none_or(|l| l.len() <= limits.max_read_many)),
            Self::Open(p) | Self::Close(p) => (1..=MAX_CONN).contains(&p.conn),
            Self::Cancel(p) => p.conn <= MAX_CONN && (1..=MAX_ID).contains(&p.id),
            Self::SaveRevision(p) => authors_ok(p.authors.as_ref()),
            Self::RestoreRevision(p) => authors_ok(p.authors.as_ref()),
            // The embedding program checks the fields of `$serve`; here only the shape and `op`.
            Self::Serve(p) => p.is_object() && p["op"].is_string(),
            _ => true,
        };
        if ok {
            Ok(())
        } else {
            Err(WireError::bad_params())
        }
    }

    /// Host methods start with `$` and are valid only on connection 0.
    #[must_use]
    pub fn is_host_method(&self) -> bool {
        self.name().starts_with('$')
    }

    /// Only these three can be cancelled; mutations never can.
    #[must_use]
    pub fn is_cancellable(&self) -> bool {
        matches!(
            self,
            Self::Verify(_) | Self::SearchCandidates(_) | Self::ListForeign(_)
        )
    }

    /// `verify` and `searchCandidates` run on a worker thread, not the writer.
    #[must_use]
    pub fn runs_off_writer(&self) -> bool {
        matches!(self, Self::Verify(_) | Self::SearchCandidates(_))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn parse(m: &str, v: Value) -> Result<Params, WireError> {
        Params::parse(m, v, &Limits::default())
    }

    #[test]
    fn revision_authors_are_checked() {
        let a = json!({"kind": "device", "deviceId": "d", "name": "민지"});
        let ok = parse("saveRevision", json!({"noteId": "A", "authors": [a]})).unwrap();
        assert_eq!(ok.to_value()["authors"], json!([a]));
        assert!(parse("saveRevision", json!({"noteId": "A", "authors": []})).is_ok());
        let external = json!({"kind": "external", "deviceId": null, "name": ""});
        assert!(
            parse(
                "restoreRevision",
                json!({"noteId": "A", "revisionId": "1", "expectedRev": "r", "authors": [external]})
            )
            .is_ok()
        );
        for bad in [
            json!("me"),
            json!([{"kind": "robot", "deviceId": null, "name": ""}]),
            json!([{"kind": "device", "name": ""}]),
            json!([{"kind": "device", "deviceId": "", "name": ""}]),
            json!([{"kind": "device", "deviceId": "d".repeat(129), "name": ""}]),
            json!([{"kind": "device", "deviceId": null, "name": "가".repeat(86)}]),
            json!([{"kind": "device", "deviceId": null, "name": "", "x": 1}]),
            json!(vec![external.clone(); 65]),
        ] {
            assert_eq!(
                parse("saveRevision", json!({"noteId": "A", "authors": bad}))
                    .unwrap_err()
                    .code,
                "bad-params"
            );
        }
        let edge = json!({"kind": "device", "deviceId": "d".repeat(128), "name": "가".repeat(85)});
        assert!(
            parse(
                "saveRevision",
                json!({"noteId": "A", "authors": vec![edge; 64]})
            )
            .is_ok()
        );
    }

    #[test]
    fn unknown_fields_and_wrong_shapes_are_bad_params() {
        assert_eq!(
            parse("read", json!({"id":"A","x":1})).unwrap_err().code,
            "bad-params"
        );
        assert_eq!(parse("read", json!({})).unwrap_err().code, "bad-params");
        assert_eq!(
            parse("read", json!({"id":5})).unwrap_err().code,
            "bad-params"
        );
        assert_eq!(
            parse("listGroups", json!({"a":1})).unwrap_err().code,
            "bad-params"
        );
        assert_eq!(parse("nope", json!({})).unwrap_err().code, "unknown-method");
    }

    #[test]
    fn expected_rev_null_is_required_for_vault_files() {
        assert!(
            parse(
                "writeVaultFile",
                json!({"name":"labels.json","text":"","expectedRev":null})
            )
            .is_ok()
        );
        assert!(parse("writeVaultFile", json!({"name":"labels.json","text":""})).is_err());
    }

    #[test]
    fn error_messages_never_echo_input() {
        let e = parse("read", json!({"id": "secret note text", "extra": 1})).unwrap_err();
        assert!(!e.message.contains("secret"));
    }

    #[test]
    fn limits_apply() {
        let lim = Limits {
            max_read_many: 2,
            ..Limits::default()
        };
        assert!(Params::parse("readMany", json!({"ids":["a","b"]}), &lim).is_ok());
        assert!(Params::parse("readMany", json!({"ids":["a","b","c"]}), &lim).is_err());
        assert!(parse("$open", json!({"conn":0})).is_err());
    }

    #[test]
    fn method_flags() {
        let p = parse("verify", json!({})).unwrap();
        assert!(p.is_cancellable() && p.runs_off_writer());
        let p = parse("listForeign", json!({})).unwrap();
        assert!(p.is_cancellable() && !p.runs_off_writer());
        assert!(
            !parse("write", json!({"id":"A","text":"","expectedRev":"r"}))
                .unwrap()
                .is_cancellable()
        );
        assert!(parse("$ping", json!({})).unwrap().is_host_method());
        assert!(
            parse("$serve", json!({"op": "status"}))
                .unwrap()
                .is_host_method()
        );
        assert_eq!(
            parse("$serve", json!("status")).unwrap_err().code,
            "bad-params"
        );
        assert_eq!(parse("$serve", json!({})).unwrap_err().code, "bad-params");
    }

    #[test]
    fn round_trips_through_json() {
        let v = json!({"id":"A","text":"t","expectedRev":"r"});
        assert_eq!(parse("write", v.clone()).unwrap().to_value(), v);
    }
}
