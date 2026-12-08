//! Adapter from the vault API to the protocol: typed params in, JSON results and events out.

use std::sync::{Arc, Mutex};

use postapad_vault::api::{
    self, CreateItem, Events, ListScope, ReconcileScope, RetentionPolicy, SaveReason, Vault,
    VaultError, VaultFileRecord, VaultSnapshot,
};
use postapad_vault::watch::Batch;
use serde_json::{Value, json};

use crate::base64;
use crate::engine::{CallCtx, CancelFlag, Engine, FrameSink, HelloInfo, Snapshot};
use crate::params::{self, Params};
use crate::protocol::{
    HelloVault, Limits, OutFrame, VaultState, WatcherState, WireError, WireEvent,
};

/// Runs protocol requests against a [`Vault`]. Lives on the writer thread.
pub struct VaultEngine<V: Vault + Send> {
    vault: V,
}

impl<V: Vault + Send> VaultEngine<V> {
    pub fn new(vault: V) -> Self {
        Self { vault }
    }

    /// Runs one request outside the serve loop (remote access over a network session, which
    /// orders its own calls). Returns the result and the storage events the request caused, in
    /// order, each with the connection that caused it (`0` for a change it only noticed).
    /// Progress frames are dropped; `verify` and `searchCandidates` are not served here.
    pub fn call_direct(
        &mut self,
        conn: u32,
        params: Params,
    ) -> (Result<Value, WireError>, Vec<(u32, WireEvent)>) {
        let sink = Arc::new(Collector::default());
        let mut ctx = CallCtx::new(0, conn, CancelFlag::default(), sink.clone());
        let result = self.call(&mut ctx, params);
        ctx.flush();
        let frames = std::mem::take(
            &mut *sink
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        let events = frames
            .into_iter()
            .filter_map(|f| match f {
                OutFrame::Evt { cause, event } => Some((cause, event)),
                _ => None,
            })
            .collect();
        (result, events)
    }
}

/// Collects the frames of one direct call.
#[derive(Default)]
struct Collector(Mutex<Vec<OutFrame>>);

impl FrameSink for Collector {
    fn send(&self, frame: OutFrame) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(frame);
    }
}

fn wire_error(e: &VaultError) -> WireError {
    WireError {
        code: e.code.as_str().to_string(),
        message: e.message.to_string(),
        current_rev: e.current_rev.clone(),
        detail: e.detail.map(|d| d.as_str().to_string()),
    }
}

fn wire_event(e: &api::WireEvent) -> Option<WireEvent> {
    serde_json::from_value(e.to_json()).ok()
}

/// Moves the collected events into the request context, in order.
fn flush_events(ev: &mut Events, ctx: &mut CallCtx) {
    for (cause, event) in ev.drain() {
        if let Some(e) = wire_event(&event) {
            ctx.event_from(cause, e);
        }
    }
}

fn retention(v: Option<&Value>) -> Result<Option<RetentionPolicy>, WireError> {
    let Some(v) = v else { return Ok(None) };
    let field = |k: &str| {
        v.get(k)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(WireError::bad_params)
    };
    if v.as_object().is_none_or(|o| o.len() != 3) {
        return Err(WireError::bad_params());
    }
    Ok(Some(RetentionPolicy {
        keep_all_days: field("keepAllDays")?,
        daily_days: field("dailyDays")?,
        cap: field("cap")?,
    }))
}

fn reason(r: Option<params::SaveReason>) -> SaveReason {
    match r {
        Some(params::SaveReason::Manual) => SaveReason::Manual,
        Some(params::SaveReason::BeforeAi) => SaveReason::BeforeAi,
        _ => SaveReason::Auto,
    }
}

fn authors(list: Option<&Vec<params::AuthorParam>>) -> Vec<api::RevisionAuthor> {
    list.map_or_else(Vec::new, |l| {
        l.iter()
            .map(|a| api::RevisionAuthor {
                kind: match a.kind {
                    params::AuthorKind::Device => api::AuthorKind::Device,
                    params::AuthorKind::External => api::AuthorKind::External,
                    params::AuthorKind::Server => api::AuthorKind::Server,
                },
                device_id: a.device_id.clone(),
                name: a.name.clone(),
            })
            .collect()
    })
}

fn summaries(list: &[api::NoteSummary]) -> Value {
    Value::Array(list.iter().map(api::NoteSummary::to_json).collect())
}

struct VaultSnap(Mutex<Box<dyn VaultSnapshot>>);

impl Snapshot for VaultSnap {
    fn call(&self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError> {
        let cancel = ctx.cancel_flag();
        let snap = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match params {
            Params::Verify(_) => {
                let report = snap
                    .verify(&cancel, &mut |h, t| ctx.progress(h, t))
                    .map_err(|e| wire_error(&e))?;
                Ok(report.to_json())
            }
            Params::SearchCandidates(p) => {
                let ids = snap
                    .search_candidates(&p.text, &cancel)
                    .map_err(|e| wire_error(&e))?;
                Ok(json!({"ids": ids}))
            }
            _ => Err(WireError::internal()),
        }
    }
}

impl<V: Vault + Send> Engine for VaultEngine<V> {
    fn hello_info(&self) -> HelloInfo {
        let info = self.vault.info();
        let status = (
            if info.read_only {
                VaultState::ReadOnly
            } else {
                VaultState::Ok
            },
            if info.capabilities.external_changes {
                WatcherState::Ok
            } else {
                WatcherState::Off
            },
        );
        HelloInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            vault: HelloVault {
                id: info.id.clone(),
                name: info.name.clone(),
                read_only: info.read_only,
            },
            capabilities: info.capabilities.to_json(),
            limits: serde_json::from_value(info.limits.to_json())
                .unwrap_or_else(|_| Limits::default()),
            status,
        }
    }

    fn snapshot(&self) -> Arc<dyn Snapshot> {
        Arc::new(VaultSnap(Mutex::new(self.vault.snapshot())))
    }

    fn call(&mut self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError> {
        let mut ev = Events::new(ctx.conn());
        let result = self.run(ctx, &mut ev, params);
        flush_events(&mut ev, ctx);
        result
    }

    fn reconcile(&mut self, ctx: &mut CallCtx, batch: Batch) {
        let (scope, reset, degraded) = match batch {
            Batch::Paths(p) => (ReconcileScope::Paths(p), false, false),
            Batch::Overflow => (ReconcileScope::Full, true, false),
            Batch::Degraded => (ReconcileScope::Full, true, true),
            Batch::Poll => (ReconcileScope::Full, false, false),
        };
        let mut ev = Events::new(0);
        let failed = self.vault.reconcile(&mut ev, scope).is_err();
        flush_events(&mut ev, ctx);
        if reset || failed {
            ctx.event_from(0, WireEvent::Reset);
        }
        if degraded {
            ctx.status(self.hello_info().status.0, WatcherState::Degraded);
        }
    }
}

impl<V: Vault + Send> VaultEngine<V> {
    fn run(
        &mut self,
        ctx: &mut CallCtx,
        ev: &mut Events,
        params: Params,
    ) -> Result<Value, WireError> {
        let v = &mut self.vault;
        let map = |e: VaultError| wire_error(&e);
        Ok(match params {
            Params::List(p) => {
                let scope = if p.scope == Some(params::ListScope::Trash) {
                    ListScope::Trash
                } else {
                    ListScope::Notes
                };
                summaries(&v.list(scope).map_err(map)?)
            }
            Params::Read(p) => v.read(&p.id).map_err(map)?.to_json(),
            Params::ReadMany(p) => Value::Array(
                v.read_many(&p.ids)
                    .map_err(map)?
                    .iter()
                    .map(|r| r.as_ref().map_or(Value::Null, api::NoteRecord::to_json))
                    .collect(),
            ),
            Params::Create(p) => v
                .create(ev, &p.text, p.group.as_deref().unwrap_or(""))
                .map_err(map)?
                .to_json(),
            Params::CreateMany(p) => {
                let items: Vec<CreateItem> = p
                    .items
                    .into_iter()
                    .map(|i| CreateItem {
                        text: i.text,
                        group: i.group.unwrap_or_default(),
                    })
                    .collect();
                let chunk =
                    usize::try_from(p.chunk_size.unwrap_or(100).clamp(1, 1000)).unwrap_or(100);
                let results = v
                    .create_many(ev, &items, chunk, &mut |handled, total, ev| {
                        flush_events(ev, ctx);
                        ctx.progress(handled as u64, total as u64);
                    })
                    .map_err(map)?;
                Value::Array(
                    results
                        .iter()
                        .map(|r| match r {
                            Ok(n) => json!({"ok": true, "note": n.to_json()}),
                            Err(e) => json!({"ok": false, "error": wire_error(e)}),
                        })
                        .collect(),
                )
            }
            Params::Write(p) => v
                .write(ev, &p.id, &p.text, &p.expected_rev)
                .map_err(map)?
                .to_json(),
            Params::Move(p) => v
                .move_note(ev, &p.id, &p.group, p.expected_rev.as_ref())
                .map_err(map)?
                .to_json(),
            Params::Trash(p) => v
                .trash(ev, &p.id, p.expected_rev.as_ref())
                .map_err(map)?
                .to_json(),
            Params::Restore(p) => v
                .restore(ev, &p.id, p.expected_rev.as_ref())
                .map_err(map)?
                .to_json(),
            Params::Purge(p) => {
                v.purge(ev, &p.id, p.expected_rev.as_ref()).map_err(map)?;
                Value::Null
            }
            Params::ListGroups(_) => json!(v.list_groups().map_err(map)?),
            Params::CreateGroup(p) => {
                v.create_group(ev, &p.path).map_err(map)?;
                Value::Null
            }
            Params::RenameGroup(p) => {
                v.rename_group(ev, &p.from, &p.to).map_err(map)?;
                Value::Null
            }
            Params::DeleteGroup(p) => {
                v.delete_group(ev, &p.path).map_err(map)?;
                Value::Null
            }
            Params::TrashGroup(p) => v.trash_group(ev, &p.path).map_err(map)?.to_json(),
            Params::PutBlob(p) => {
                let bytes = p.decode()?;
                v.put_blob(
                    ev,
                    &p.note_id,
                    &p.name,
                    &bytes,
                    p.media_type.as_deref().unwrap_or(""),
                )
                .map_err(map)?
                .to_json()
            }
            Params::GetBlob(p) => {
                json!({"bytes": base64::encode(&v.get_blob(&p.note_id, &p.name).map_err(map)?)})
            }
            Params::ListBlobs(p) => Value::Array(
                v.list_blobs(&p.note_id, p.include_trashed.unwrap_or(false))
                    .map_err(map)?
                    .iter()
                    .map(api::BlobInfo::to_json)
                    .collect(),
            ),
            Params::ListAllBlobs(p) => Value::Array(
                v.list_all_blobs(p.include_trashed.unwrap_or(false))
                    .map_err(map)?
                    .iter()
                    .map(|(note_id, info)| {
                        let mut j = info.to_json();
                        j["noteId"] = Value::String(note_id.clone());
                        j
                    })
                    .collect(),
            ),
            Params::TrashBlob(p) => v
                .trash_blob(ev, &p.note_id, &p.name)
                .map_err(map)?
                .to_json(),
            Params::RestoreBlob(p) => v
                .restore_blob(ev, &p.note_id, &p.name)
                .map_err(map)?
                .to_json(),
            Params::ReadVaultFile(p) => v.read_vault_file(&p.name).map_err(map)?.to_json(),
            Params::WriteVaultFile(p) => v
                .write_vault_file(ev, &p.name, &p.text, p.expected_rev.as_ref())
                .map_err(map)?
                .to_json(),
            Params::ListVaultFiles(p) => Value::Array(
                v.list_vault_files(&p.dir)
                    .map_err(map)?
                    .iter()
                    .map(VaultFileRecord::to_json)
                    .collect(),
            ),
            Params::TrashVaultFile(p) => v
                .trash_vault_file(ev, &p.name, &p.expected_rev)
                .map_err(map)?
                .to_json(),
            Params::ListRevisions(p) => v.list_revisions(&p.note_id).map_err(map)?.to_json(),
            Params::ReadRevision(p) => v
                .read_revision(&p.note_id, &p.revision_id)
                .map_err(map)?
                .to_json(),
            Params::SaveRevision(p) => {
                let policy = retention(p.retention.as_ref())?;
                v.save_revision(
                    ev,
                    &p.note_id,
                    reason(p.reason),
                    policy.as_ref(),
                    &authors(p.authors.as_ref()),
                )
                .map_err(map)?
                .to_json()
            }
            Params::RestoreRevision(p) => {
                let policy = retention(p.retention.as_ref())?;
                v.restore_revision(
                    ev,
                    &p.note_id,
                    &p.revision_id,
                    &p.expected_rev,
                    policy.as_ref(),
                    &authors(p.authors.as_ref()),
                )
                .map_err(map)?
                .to_json()
            }
            Params::ListForeign(_) => {
                let list = v.list_foreign(&ctx.cancel_flag()).map_err(map)?;
                Value::Array(list.iter().map(api::ForeignFile::to_json).collect())
            }
            Params::ReadForeign(p) => v.read_foreign(&p.path).map_err(map)?.to_json(),
            Params::AdoptForeign(p) => v
                .adopt_foreign(ev, &p.path, &p.text, &p.expected_rev)
                .map_err(map)?
                .to_json(),
            Params::Locate(p) => {
                let (path, trashed) = v.locate(&p.id).map_err(map)?;
                json!({"path": path, "trashed": trashed})
            }
            Params::Resolve(p) => json!({"id": v.resolve(&p.path).map_err(map)?}),
            Params::LedgerStatus(_) => v
                .ledger_status()
                .map_err(map)?
                .map_or(Value::Null, |s| s.to_json()),
            Params::LedgerEnable(p) => v
                .ledger_enable(p.ledger_id.as_deref())
                .map_err(map)?
                .to_json(),
            Params::LedgerDisable(_) => {
                v.ledger_disable().map_err(map)?;
                Value::Null
            }
            Params::LedgerBackfill(_) => v.ledger_backfill().map_err(map)?.to_json(),
            Params::LedgerVerify(p) => v
                .ledger_verify(&p.anchors.unwrap_or_default(), p.note_ids)
                .map_err(map)?
                .to_json(),
            Params::ReadLedger(p) => v
                .ledger_read(p.ledger_id.as_deref())
                .map_err(map)?
                .to_json(),
            // Handled by the reader or off the writer thread; never routed here.
            Params::Verify(_)
            | Params::SearchCandidates(_)
            | Params::Hello(_)
            | Params::Open(_)
            | Params::Close(_)
            | Params::Cancel(_)
            | Params::Ping(_)
            | Params::Serve(_) => return Err(WireError::internal()),
        })
    }
}
