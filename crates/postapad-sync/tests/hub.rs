//! The Rust hub (docs/SYNC.md sections 5 to 7 and 10), mirroring `packages/sync/test/hub.test.ts`
//! and the document checks of `packages/sync/src/sync.test.ts`.

mod common;

use common::{
    NOTE_ID, join, open, options, subscribe_frame, sync_frames, type_text, update_frame, y_frame,
};
use postapad_sync::doc::{NoteDoc, ORIGIN_LOCAL, ORIGIN_REMOTE, check_guest_update};
use postapad_sync::frames::AwarenessEntry;
use postapad_sync::frames::{
    SyncFrame, SyncMessageType, decode_awareness_update, encode_awareness_update,
    split_awareness_frame,
};
use postapad_sync::hub::{
    ConflictOutcome, ExternalOutcome, HubError, HubLimits, Identity, NoteHub, Outgoing, PeerId,
    ResumeOutcome, RevisionAuthor, RevisionAuthorKind, Target,
};
use postapad_sync::policy::{Access, Mode, PolicyMessage, PolicyPerson, Role};
use postapad_sync::yrs::{Text, WriteTxn};
use serde_json::{Value, json};

const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nline1\nline2\nline3\n";

fn code(out: &postapad_sync::hub::HubOutput) -> Option<&'static str> {
    out.refused.map(postapad_sync::hub::RefusalReason::code)
}

fn with_limits(limits: HubLimits) -> NoteHub {
    NoteHub::open(FILE, &common::info(), &options(limits)).expect("open")
}

/// A guest replica with client id `client` that has the hub's state.
fn replica(hub: &NoteHub, client: u64) -> NoteDoc {
    let d = NoteDoc::new(Some(client));
    d.apply_update(&hub.encode_state(), ORIGIN_REMOTE).unwrap();
    d
}

#[test]
fn subscribe_answers_subscribed_step1_and_policy() {
    let mut hub = open(FILE);
    hub.connect(
        2,
        Identity {
            device_id: "d2".into(),
            name: "Two".into(),
        },
        Role::Editor,
    );
    let out = hub.handle_frame(2, &subscribe_frame(""));
    let frames = sync_frames(&out.send);
    assert!(matches!(
        &frames[0],
        SyncFrame::Subscribed { lineage, access: Access::Edit, epoch: 1, .. } if lineage == common::LINEAGE
    ));
    assert!(matches!(
        &frames[1],
        SyncFrame::Y {
            kind: SyncMessageType::Step1,
            ..
        }
    ));
    let policy = out.send.iter().find_map(|o| match o {
        Outgoing::Policy {
            to,
            message: PolicyMessage::State(state),
        } => Some((*to, state.clone())),
        _ => None,
    });
    let (to, state) = policy.expect("policy state");
    assert_eq!(to, Target::Peer(2));
    assert_eq!(
        (state.mode, state.blocked, state.access, state.editor),
        (Mode::CoEdit, false, Access::Edit, None)
    );
}

#[test]
fn step1_is_answered_with_the_missing_state() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    let empty = NoteDoc::new(None).state_vector();
    let out = hub.handle_frame(
        2,
        &y_frame(
            SyncMessageType::Step1,
            postapad_sync::yrs::updates::encoder::Encode::encode_v1(&empty),
        ),
    );
    let SyncFrame::Y { kind, payload, .. } = &sync_frames(&out.send)[0] else {
        panic!("expected a y frame");
    };
    assert_eq!(*kind, SyncMessageType::Step2);
    let fresh = NoteDoc::new(Some(9));
    fresh.apply_update(payload, ORIGIN_REMOTE).unwrap();
    assert_eq!(fresh.materialize(), FILE);
}

#[test]
fn hostile_counts_and_strings_are_refused_without_reaching_yrs() {
    // An editor: a viewer's updates are refused for the role before anything reads them.
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    // A state vector that claims 2^32 - 1 entries: yrs would reserve memory for all of them.
    let out = hub.handle_frame(
        2,
        &y_frame(SyncMessageType::Step1, vec![0xff, 0xff, 0xff, 0xff, 0x0f]),
    );
    assert_eq!(code(&out), Some("malformed"));
    // An update whose delete set claims 2^32 - 1 ranges, and one with a string that is not UTF-8.
    for bad in [
        vec![0, 1, 7, 0xff, 0xff, 0xff, 0xff, 0x0f],
        vec![
            1, 1, 7, 0, 4, 1, 4, b'b', b'o', b'd', b'y', 2, 0xe0, 0x80, 0,
        ],
    ] {
        let out = hub.handle_frame(2, &update_frame(bad));
        assert_eq!(code(&out), Some("malformed"));
    }
    // The hub still answers.
    let empty = NoteDoc::new(None).state_vector();
    let out = hub.handle_frame(
        2,
        &y_frame(
            SyncMessageType::Step1,
            postapad_sync::yrs::updates::encoder::Encode::encode_v1(&empty),
        ),
    );
    assert!(out.refused.is_none());
}

#[test]
fn empty_structs_and_out_of_range_ids_are_refused_before_yrs_does_arithmetic_on_them() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    for (target, bad) in [
        // Found by fuzzing: a GC struct of length 0 at clock 0 (yrs computes its last clock as
        // clock + length - 1).
        (SyncMessageType::Update, vec![1, 1, 0, 0, 0, 0, 0]),
        // A skip and a string item of length 0.
        (SyncMessageType::Update, vec![1, 1, 0, 0, 10, 0, 0]),
        (
            SyncMessageType::Update,
            vec![1, 1, 7, 0, 4, 1, 4, b'b', b'o', b'd', b'y', 0, 0],
        ),
        // A deleted range whose end is past the 32-bit clock.
        (
            SyncMessageType::Update,
            vec![0, 1, 7, 1, 0xff, 0xff, 0xff, 0xff, 0x0f, 5],
        ),
        // Client 2^53 in a struct, an origin, the delete set and a state vector.
        (
            SyncMessageType::Update,
            vec![
                1, 1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0, 0, 1, 0,
            ],
        ),
        (
            SyncMessageType::Update,
            vec![
                1, 1, 7, 0, 0x84, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0, 1, b'a', 0,
            ],
        ),
        (
            SyncMessageType::Update,
            vec![
                0, 1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 1, 0, 1,
            ],
        ),
        (
            SyncMessageType::Step1,
            vec![1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0],
        ),
    ] {
        let out = hub.handle_frame(2, &y_frame(target, bad.clone()));
        assert_eq!(code(&out), Some("malformed"), "{bad:02x?}");
    }
    assert_eq!(hub.text(), FILE);
}

#[test]
fn updates_found_by_fuzzing_that_yrs_cannot_integrate_are_refused() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    for bad in [
        // An item of client 1 at clock 4 whose parent is its own unit at clock 124 (yrs indexes
        // past its block list).
        "01 01 01 04 01 24 01 fc 00 bc 01 00",
        // Client 2 written twice at clock 0 (yrs integrates both, Yjs the last).
        "02 01 02 00 c3 01 05 01 04 01 3e 01 02 00 84 01 08 04 f0 9f 98 80 00",
        // A struct ending at clock 2^31 (yrs subtracts clocks as i32) and one at 2^32.
        "01 01 07 ff ff ff ff 07 00 01 00",
        "01 01 07 80 80 80 80 10 00 01 00",
        // An Any integer of 11 bytes (yrs shifts past 64 bits) and one of 2^53.
        "01 01 07 00 08 01 04 6d 65 74 61 01 7d 80 80 80 80 80 80 80 80 80 80 00 00",
        "01 01 07 00 08 01 04 6d 65 74 61 01 7d 80 80 80 80 80 80 80 20 00",
        // A nested array holding "😀" (yrs loops forever reading it).
        "01 02 07 00 87 01 02 00 04 00 07 00 04 f0 9f 98 80 00",
        // JSON items, which Yjs and yrs read differently: once one was applied, yrs could not read
        // the hub's state back (a string cut inside a UTF-8 sequence) or divided by zero walking
        // the body.
        "01 01 07 00 02 01 04 62 6f 64 79 00 01 31 00",
        "02 02 03 00 26 01 02 66 6d 04 62 6f 64 79 04 f0 9f 98 80 02 7b 7d 42 01 07 01 01 62 01          0a 01 02 00 08 01 02 66 6d 01 7c 00 00 80 3f 01 01 00",
        "01 03 02 00 02 01 02 66 6d 00 04 62 6f 64 79 04 01 04 62 6f 64 79 02 0d 0a 02 01 04 6d          65 74 61 01 04 f0 9f 98 80 01 0a 00",
    ] {
        let out = hub.handle_frame(2, &update_frame(common::from_hex(bad)));
        assert_eq!(code(&out), Some("malformed"), "{bad}");
    }
    assert_eq!(hub.text(), FILE);
}

#[test]
fn countable_content_other_than_text_in_the_body_is_refused() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    for bad in [
        // Any and binary items in the body: they take positions in the text, yet the text's
        // string and diff skip them.
        "01 01 07 00 08 01 04 62 6f 64 79 01 7d 01 00",
        "01 01 07 00 03 01 04 62 6f 64 79 01 ff 00",
    ] {
        let out = hub.handle_frame(2, &update_frame(common::from_hex(bad)));
        assert_eq!(code(&out), Some("invalid-content"), "{bad}");
    }
    assert_eq!(hub.text(), FILE);
}

#[test]
fn an_item_the_hub_holds_in_part_may_not_be_cut_inside_a_surrogate_pair() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let u = type_text(&a, 0, "A");
    assert_eq!(code(&hub.handle_frame(2, &update_frame(u.clone()))), None);
    // The same id with "😀" (2 units): the hub knows its first unit, so both libraries would cut
    // the pair there.
    assert_eq!(u[u.len() - 3..], [1, b'A', 0]);
    let mut pair = u[..u.len() - 3].to_vec();
    pair.extend_from_slice(&[4, 0xf0, 0x9f, 0x98, 0x80, 0]);
    let out = hub.handle_frame(2, &update_frame(pair));
    assert_eq!(code(&out), Some("split-character"));
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));
}

#[test]
fn viewer_reads_and_may_send_an_empty_step2() {
    let mut hub = open(FILE);
    let viewer = join(&mut hub, 2, Role::Viewer);
    assert_eq!(hub.policy_state_of(2).access, Access::Read);
    let empty = NoteDoc::new(Some(5)).encode_diff_v1(&viewer.state_vector());
    let out = hub.handle_frame(2, &y_frame(SyncMessageType::Step2, empty));
    assert_eq!(code(&out), None);
    let out = hub.handle_frame(2, &update_frame(type_text(&viewer, 0, "x")));
    assert_eq!(code(&out), Some("role-viewer"));
    assert_eq!(hub.text(), FILE);
}

#[test]
fn refuses_before_subscribe_other_notes_and_junk() {
    let mut hub = open(FILE);
    hub.connect(2, common::guest_identity(2), Role::Editor);
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(vec![0, 0]))),
        Some("unknown-note")
    );
    let other = postapad_sync::frames::encode_frame(&SyncFrame::Subscribe {
        note_id: "other".into(),
        lineage: String::new(),
        epoch: 0,
    });
    assert_eq!(code(&hub.handle_frame(2, &other)), Some("unknown-note"));
    assert_eq!(code(&hub.handle_frame(2, &[42])), Some("malformed"));
    assert_eq!(
        code(&hub.handle_frame(99, &subscribe_frame(""))),
        Some("unknown-note")
    );
}

#[test]
fn refuses_a_participant_beyond_the_limit() {
    let mut hub = with_limits(HubLimits {
        max_participants: 1,
        ..HubLimits::default()
    });
    join(&mut hub, 2, Role::Editor);
    hub.connect(3, common::guest_identity(3), Role::Editor);
    assert_eq!(
        code(&hub.handle_frame(3, &subscribe_frame(""))),
        Some("full")
    );
}

#[test]
fn a_guest_with_another_lineage_is_told_where_it_stands() {
    let mut hub = open(FILE);
    hub.connect(2, common::guest_identity(2), Role::Editor);
    let out = hub.handle_frame(2, &subscribe_frame("01JF00000000000000000000ZZ"));
    let frames = sync_frames(&out.send);
    assert_eq!(frames.len(), 1);
    assert!(matches!(
        &frames[0],
        SyncFrame::LineageChanged { lineage, epoch: 1, .. } if lineage == common::LINEAGE
    ));
    assert_eq!(hub.subscriber_count(), 0);
}

#[test]
fn guest_update_is_applied_forwarded_stamped_and_written_once() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Editor);
    let out = hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    assert_eq!(code(&out), None);
    assert!(out.changed && out.state_changed);
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));
    assert!(matches!(
        out.send[0],
        Outgoing::Sync {
            to: Target::Except(2),
            ..
        }
    ));
    assert_eq!(
        hub.doc().read_authors().get(&102),
        Some(&common::guest_identity(2))
    );
    let w = hub.take_write().expect("pending write");
    assert_eq!(w.text, hub.text());
    assert_eq!(w.base, FILE);
    assert_eq!(
        w.authors,
        vec![RevisionAuthor {
            kind: RevisionAuthorKind::Device,
            device_id: Some("device-2".into()),
            name: "Guest 2".into(),
        }]
    );
    assert_eq!(hub.take_write(), None);
    hub.written(&w);
    assert_eq!(hub.take_write(), None);
}

#[test]
fn a_resent_update_is_ignored() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let u = type_text(&a, 0, "A");
    hub.handle_frame(2, &update_frame(u.clone()));
    let again = hub.handle_frame(2, &update_frame(u));
    assert_eq!(code(&again), None);
    assert!(again.send.is_empty());
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));
}

#[test]
fn client_ids_belong_to_one_connection_and_never_to_the_hub() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let thief = replica(&hub, 102);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    join(&mut hub, 3, Role::Editor);
    thief.insert_body(0, "xx", ORIGIN_LOCAL).unwrap();
    thief.insert_body(0, "yy", ORIGIN_LOCAL).unwrap();
    let out = hub.handle_frame(
        3,
        &update_frame(thief.encode_diff_v1(&hub.doc().state_vector())),
    );
    assert_eq!(code(&out), Some("client-id-taken"));
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));

    let forged = replica(&hub, 1);
    forged.insert_body(0, "x", ORIGIN_LOCAL).unwrap();
    let out = hub.handle_frame(
        3,
        &update_frame(forged.encode_diff_v1(&hub.doc().state_vector())),
    );
    assert_eq!(code(&out), Some("client-id-taken"));
}

#[test]
fn a_reconnecting_guest_keeps_its_client_id_and_others_may_not_take_it() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    hub.disconnect(2);
    hub.connect(5, common::guest_identity(2), Role::Editor);
    hub.handle_frame(5, &subscribe_frame(""));
    assert_eq!(
        code(&hub.handle_frame(5, &update_frame(type_text(&a, 0, "B")))),
        None
    );
    // Another device may not take the stamped id over.
    hub.connect(6, common::guest_identity(9), Role::Editor);
    hub.handle_frame(6, &subscribe_frame(""));
    hub.disconnect(5);
    let thief = replica(&hub, 102);
    thief.insert_body(0, "x", ORIGIN_LOCAL).unwrap();
    thief.insert_body(0, "y", ORIGIN_LOCAL).unwrap();
    let out = hub.handle_frame(
        6,
        &update_frame(thief.encode_diff_v1(&hub.doc().state_vector())),
    );
    assert_eq!(code(&out), Some("client-id-taken"));
}

#[test]
fn size_and_rate_limits() {
    let mut hub = with_limits(HubLimits {
        max_update_bytes: 64,
        max_updates_per_window: Some(1),
        ..HubLimits::default()
    });
    let a = join(&mut hub, 2, Role::Editor);
    let big = "x".repeat(200);
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&a, 0, &big)))),
        Some("too-large")
    );
    let b = join(&mut hub, 3, Role::Editor);
    assert_eq!(
        code(&hub.handle_frame(3, &update_frame(type_text(&b, 0, "1")))),
        None
    );
    assert_eq!(
        code(&hub.handle_frame(3, &update_frame(type_text(&b, 0, "2")))),
        Some("rate-limited")
    );
    hub.end_rate_window();
    // The refused change is sent again with the next one.
    b.insert_body(0, "3", ORIGIN_LOCAL).unwrap();
    let both = b.encode_diff_v1(&hub.doc().state_vector());
    assert_eq!(code(&hub.handle_frame(3, &update_frame(both))), None);
    assert!(hub.text().contains("32"));
}

#[test]
fn a_gap_asks_for_a_resync_and_changes_nothing() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    type_text(&a, 0, "lost");
    let second = type_text(&a, 0, "late");
    let out = hub.handle_frame(2, &update_frame(second));
    assert_eq!(code(&out), Some("incomplete"));
    let kinds: Vec<&str> = sync_frames(&out.send)
        .iter()
        .map(|f| match f {
            SyncFrame::Refused { .. } => "refused",
            SyncFrame::Y { .. } => "y",
            _ => "other",
        })
        .collect();
    assert_eq!(kinds, ["refused", "y"]);
    assert_eq!(hub.text(), FILE);
}

#[test]
fn block_and_view_let_only_the_owner_edit() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let owner = join(&mut hub, 3, Role::Owner);
    let out = hub.set_blocked(true);
    let access: Vec<Access> = out
        .send
        .iter()
        .filter_map(|o| match o {
            Outgoing::Policy {
                message: PolicyMessage::State(state),
                ..
            } => Some(state.access),
            _ => None,
        })
        .collect();
    assert_eq!(access, [Access::Read, Access::Edit]);
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&a, 0, "x")))),
        Some("policy-blocked")
    );
    assert_eq!(
        code(&hub.handle_frame(3, &update_frame(type_text(&owner, 0, "y")))),
        None
    );
    hub.set_blocked(false);
    hub.set_mode(Mode::View);
    a.apply_update(&hub.encode_state(), ORIGIN_REMOTE).unwrap();
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&a, 0, "z")))),
        Some("policy-view")
    );
}

#[test]
fn exclusive_mode_has_one_editor_handed_over_and_promoted() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let b = join(&mut hub, 3, Role::Editor);
    let owner = join(&mut hub, 4, Role::Owner);
    hub.set_mode(Mode::Exclusive);
    // The owner is picked first, and in exclusive mode only the editor writes.
    assert_eq!(hub.current_editor(), Some(4));
    hub.takeover_request(2, "r");
    hub.takeover_answer(4, "r", true);
    assert_eq!(hub.current_editor(), Some(2));
    let state = hub.policy_state_of(3);
    assert_eq!(
        (state.access, state.editor.as_deref()),
        (Access::Read, Some("device-2"))
    );
    assert_eq!(
        code(&hub.handle_frame(4, &update_frame(type_text(&owner, 0, "o")))),
        Some("policy-exclusive")
    );
    assert_eq!(
        code(&hub.handle_frame(3, &update_frame(type_text(&b, 0, "x")))),
        Some("policy-exclusive")
    );
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&a, 0, "y")))),
        None
    );
    // The editor leaves: the owner is promoted and everyone gets a new state.
    let out = hub.disconnect(2);
    assert_eq!(hub.current_editor(), Some(4));
    assert!(
        out.send
            .iter()
            .any(|o| matches!(o, Outgoing::Policy { .. }))
    );
    hub.disconnect(4);
    assert_eq!(hub.current_editor(), Some(3));
    hub.set_mode(Mode::CoEdit);
    assert_eq!(hub.current_editor(), None);
}

fn awareness(client: u64, clock: u64, state: &Value) -> Vec<u8> {
    encode_awareness_update(&[AwarenessEntry {
        client,
        clock,
        json: state.to_string(),
    }])
}

#[test]
fn awareness_user_is_the_authenticated_identity() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Editor);
    let out = hub.handle_awareness(
        2,
        &awareness(
            102,
            1,
            &json!({"user": {"name": "Mallory", "deviceId": "x", "color": "#d33"}, "cursor": null}),
        ),
    );
    assert_eq!(code(&out), None);
    let Outgoing::Awareness { to, frame } = &out.send[0] else {
        panic!("expected awareness");
    };
    assert_eq!(*to, Target::Except(2));
    let (note, update) = split_awareness_frame(frame).unwrap();
    assert_eq!(note, NOTE_ID);
    let entries = decode_awareness_update(update).unwrap();
    let state: Value = serde_json::from_str(&entries[0].json).unwrap();
    assert_eq!(
        state,
        json!({"user": {"deviceId": "device-2", "name": "Guest 2", "color": "#d33"}, "cursor": null})
    );
    assert_eq!(
        code(&hub.handle_awareness(3, &awareness(102, 2, &json!({"user": {}})))),
        Some("client-id-taken")
    );
    assert_eq!(
        code(&hub.handle_awareness(3, &awareness(1, 1, &json!({"user": {}})))),
        Some("client-id-taken")
    );
    let out = hub.disconnect(2);
    let Outgoing::Awareness { frame, .. } = &out.send[0] else {
        panic!("expected awareness");
    };
    let entries = decode_awareness_update(split_awareness_frame(frame).unwrap().1).unwrap();
    assert_eq!((entries[0].client, entries[0].json.as_str()), (102, "null"));
}

#[test]
fn host_edits_go_to_everyone_with_the_host_as_author() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    let out = hub.local_edit(|d, txn| d.body_ref().insert(txn, 0, "H"));
    assert!(out.changed);
    assert!(out.send.iter().all(|o| matches!(
        o,
        Outgoing::Sync {
            to: Target::All,
            ..
        }
    )));
    assert_eq!(hub.doc().read_authors().get(&1), Some(&common::host()));
    assert_eq!(
        hub.take_write().unwrap().authors,
        vec![RevisionAuthor {
            kind: RevisionAuthorKind::Device,
            device_id: Some("host".into()),
            name: "Host".into(),
        }]
    );
}

#[test]
fn external_change_never_overwrites_an_unwritten_change() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let external = FILE.replace("line3", "line3 external");
    assert_eq!(hub.external_change(&external), ExternalOutcome::FlushFirst);
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));
    let w = hub.take_write().unwrap();
    assert_eq!(hub.external_change(&external), ExternalOutcome::FlushFirst);
    hub.written(&w);
    assert_eq!(hub.external_change(&w.text), ExternalOutcome::Unchanged);
    let next = w.text.replace("line3", "line3 external");
    assert!(matches!(
        hub.external_change(&next),
        ExternalOutcome::Rebased(_)
    ));
    assert_eq!(hub.text(), next);
    assert_eq!(hub.take_write(), None);
}

#[test]
fn external_change_reaches_the_guests_or_needs_a_new_lineage() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    let external = FILE.replace("line2", "line2 changed");
    let ExternalOutcome::Rebased(out) = hub.external_change(&external) else {
        panic!("expected a rebase");
    };
    assert!(!out.send.is_empty());
    for f in sync_frames(&out.send) {
        if let SyncFrame::Y { payload, .. } = f {
            a.apply_update(&payload, ORIGIN_REMOTE).unwrap();
        }
    }
    assert_eq!(a.materialize(), external);
    assert_eq!(hub.external_change(&external), ExternalOutcome::Unchanged);
    assert_eq!(
        hub.external_change(&format!("\u{feff}{external}")),
        ExternalOutcome::NewLineage
    );
    assert_eq!(hub.text(), external);
}

#[test]
fn write_conflicts_merge_by_lines_or_keep_both_texts() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let w = hub.take_write().unwrap();
    let external = FILE.replace("line3", "line3 external");
    assert!(matches!(
        hub.resolve_write_conflict(&w, &external),
        ConflictOutcome::Merged(_)
    ));
    assert_eq!(hub.text(), external.replace("line1", "Aline1"));
    let again = hub.take_write().unwrap();
    assert_eq!(again.text, hub.text());
    assert_eq!(again.base, external);

    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let w = hub.take_write().unwrap();
    let external = FILE.replace("line1", "line1 external");
    assert_eq!(
        hub.resolve_write_conflict(&w, &external),
        ConflictOutcome::Conflict {
            external: external.clone()
        }
    );
    assert_eq!(hub.text(), FILE.replace("line1", "Aline1"));
    assert!(hub.take_write().is_some());
}

#[test]
fn new_lineage_tells_subscribers_and_stale_guests() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    let out = hub
        .start_new_lineage(FILE, "01JF00000000000000000000B2")
        .unwrap();
    let frames = sync_frames(&out.send);
    assert!(matches!(
        &frames[..],
        [SyncFrame::LineageChanged { lineage, epoch: 2, .. }] if lineage == "01JF00000000000000000000B2"
    ));
    assert_eq!(hub.lineage().epoch, 2);
    assert_eq!(hub.subscriber_count(), 0);
    let stale = hub.handle_frame(2, &subscribe_frame(common::LINEAGE));
    let SyncFrame::LineageChanged { state_vector, .. } = &sync_frames(&stale.send)[0] else {
        panic!("expected lineage-changed");
    };
    assert!(state_vector.len() > 1);
    let fresh = hub.handle_frame(2, &subscribe_frame(""));
    assert!(matches!(
        sync_frames(&fresh.send)[0],
        SyncFrame::Subscribed { epoch: 2, .. }
    ));

    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let text = hub.text().to_string();
    assert_eq!(
        hub.start_new_lineage(&text, "01JF00000000000000000000B2"),
        Err(HubError::Unwritten)
    );
    assert!(!open(FILE).compact_if_idle("01JF00000000000000000000B2"));
}

#[test]
fn hub_state_round_trips_through_persistence() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let w = hub.take_write().unwrap();
    hub.written(&w);
    let state = hub.encode_state();
    let mut again = NoteHub::from_state(&state, &w.text, &options(HubLimits::default())).unwrap();
    assert_eq!(again.lineage(), hub.lineage());
    assert_eq!(again.external_change(&w.text), ExternalOutcome::Unchanged);
    assert_eq!(again.text(), w.text);
}

// ---- document checks ----

#[test]
fn explicit_crlf_split_is_refused_but_a_concurrent_one_is_not() {
    let file = "---\r\nid: 01JF0000000000000000000001\r\n---\r\na\r";
    let hub = NoteDoc::create_lineage(file, &common::info(), Some(1)).unwrap();
    let a = replica_of(&hub, 2);
    let b = replica_of(&hub, 3);
    let ua = a.insert_body(2, "\n", ORIGIN_LOCAL).unwrap().unwrap();
    assert_eq!(check_guest_update(&hub, &ua), Ok(()));
    hub.apply_update(&ua, ORIGIN_REMOTE).unwrap();
    let ub = b.insert_body(2, "x", ORIGIN_LOCAL).unwrap().unwrap();
    assert_eq!(check_guest_update(&hub, &ub), Ok(()));
    // A replica that has the CRLF may not type between its halves.
    let c = replica_of(&hub, 4);
    assert!(c.insert_body(2, "x", ORIGIN_LOCAL).is_err());
}

fn replica_of(hub: &NoteDoc, client: u64) -> NoteDoc {
    let d = NoteDoc::new(Some(client));
    d.apply_update(&hub.encode_state_v1(), ORIGIN_REMOTE)
        .unwrap();
    d
}

#[test]
fn checks_refuse_formatting_other_roots_and_gaps() {
    let hub = NoteDoc::create_lineage(FILE, &common::info(), Some(1)).unwrap();
    let g = replica_of(&hub, 2);
    let sv = g.state_vector();
    let _ = g.transact(ORIGIN_LOCAL, |d, txn| {
        let attrs = std::collections::HashMap::from([(
            std::sync::Arc::<str>::from("bold"),
            postapad_sync::yrs::Any::Bool(true),
        )]);
        d.body_ref().format(txn, 0, 2, attrs);
    });
    assert_eq!(
        check_guest_update(&hub, &g.encode_diff_v1(&sv))
            .map_err(postapad_sync::doc::UpdateRefusal::code),
        Err("invalid-content")
    );

    let h = replica_of(&hub, 3);
    let sv = h.state_vector();
    let _ = h.transact(ORIGIN_LOCAL, |d, txn| {
        let other = txn.get_or_insert_map("other");
        postapad_sync::yrs::Map::insert(&other, txn, "k", "v");
        let _ = d;
    });
    assert_eq!(
        check_guest_update(&hub, &h.encode_diff_v1(&sv))
            .map_err(postapad_sync::doc::UpdateRefusal::code),
        Err("hub-only")
    );

    let k = replica_of(&hub, 4);
    let first_sv = k.state_vector();
    k.insert_body(0, "a", ORIGIN_LOCAL).unwrap();
    let first = k.encode_diff_v1(&first_sv);
    let sv = k.state_vector();
    k.insert_body(1, "b", ORIGIN_LOCAL).unwrap();
    let second = k.encode_diff_v1(&sv);
    assert_eq!(
        check_guest_update(&hub, &second).map_err(postapad_sync::doc::UpdateRefusal::code),
        Err("incomplete")
    );
    assert_eq!(check_guest_update(&hub, &first), Ok(()));
    assert_eq!(
        check_guest_update(&hub, &[0xff, 0xff, 0xff, 0x01, 0x02])
            .map_err(postapad_sync::doc::UpdateRefusal::code),
        Err("malformed")
    );
}

/// xorshift (deterministic, no dependency).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    /// A value in `0..n`.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    /// True with probability `percent` / 100.
    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

const PIECES: [&str; 10] = [
    "한",
    "글자",
    "😀",
    "\u{1F469}\u{200D}\u{1F4BB}",
    "\r\n",
    "\n",
    "\r",
    "x\r\ny",
    "é",
    "- [ ] ",
];

/// A UTF-16 index that never falls inside a surrogate pair or between CR and LF.
fn safe_index(units: &[u16], at: usize) -> u32 {
    let mut i = at.min(units.len());
    while i > 0 && i < units.len() {
        let prev = units[i - 1];
        let cur = units[i];
        if (0xD800..=0xDBFF).contains(&prev) || (prev == 13 && cur == 10) {
            i -= 1;
        } else {
            break;
        }
    }
    i as u32
}

#[test]
fn seeded_convergence_through_the_checks() {
    let file = "---\r\nid: 01JF0000000000000000000001\r\ntitle: 제목\r\nx-custom: keep\r\n---\r\n한 줄 😀\r\n둘\rlast";
    for seed in 1..=40u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let hub = NoteDoc::create_lineage(file, &common::info(), Some(1)).unwrap();
        let guests: Vec<NoteDoc> = (2..=4).map(|c| replica_of(&hub, c)).collect();
        for _ in 0..12 {
            for g in &guests {
                let units = g.body_units();
                if rng.chance(70) || units.is_empty() {
                    let at = safe_index(&units, rng.below(units.len() + 1));
                    let piece = PIECES[rng.below(PIECES.len())];
                    g.insert_body(at, piece, ORIGIN_LOCAL).unwrap();
                } else {
                    let from = safe_index(&units, rng.below(units.len() + 1));
                    let to = safe_index(&units, from as usize + rng.below(6));
                    if to > from {
                        g.delete_body(from, to - from, ORIGIN_LOCAL).unwrap();
                    }
                }
                if rng.chance(50) {
                    let u = g.encode_diff_v1(&hub.state_vector());
                    assert_eq!(check_guest_update(&hub, &u), Ok(()), "seed {seed}");
                    hub.apply_update(&u, ORIGIN_REMOTE).unwrap();
                }
            }
            if rng.chance(30) {
                let g = &guests[rng.below(guests.len())];
                g.apply_update(&hub.encode_diff_v1(&g.state_vector()), ORIGIN_REMOTE)
                    .unwrap();
            }
        }
        for g in &guests {
            hub.apply_update(&g.encode_diff_v1(&hub.state_vector()), ORIGIN_REMOTE)
                .unwrap();
        }
        for g in &guests {
            g.apply_update(&hub.encode_diff_v1(&g.state_vector()), ORIGIN_REMOTE)
                .unwrap();
        }
        let text = hub.materialize();
        for g in &guests {
            assert_eq!(g.materialize(), text, "seed {seed}");
        }
        assert_eq!(
            hub.materialized_prefix(),
            postapad_sync::materialize::split_prefix(file).0
        );
    }
}

#[test]
fn a_live_role_change_applies_to_the_next_message_and_moves_the_editor() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Editor);
    assert_eq!(hub.subscribers(), [2, 3]);
    hub.set_mode(Mode::Exclusive);
    assert_eq!(hub.current_editor(), Some(2));
    let out = hub.set_role(2, Role::Viewer);
    assert_eq!(hub.current_editor(), Some(3));
    assert_eq!(
        out.send
            .iter()
            .filter(|o| matches!(o, Outgoing::Policy { .. }))
            .count(),
        2
    );
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&a, 0, "x")))),
        Some("role-viewer")
    );
    hub.set_mode(Mode::CoEdit);
    hub.set_role(2, Role::Editor);
    // The refused "x" was never applied, so the next edit comes from a replica without it.
    let fresh = replica(&hub, 202);
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(type_text(&fresh, 0, "y")))),
        None
    );
}

/// The policy messages of an output as (recipient, message), in send order.
fn policy_messages(out: &postapad_sync::hub::HubOutput) -> Vec<(PeerId, PolicyMessage)> {
    out.send
        .iter()
        .filter_map(|o| match o {
            Outgoing::Policy {
                to: Target::Peer(p),
                message,
            } => Some((*p, message.clone())),
            _ => None,
        })
        .collect()
}

fn result(request_id: &str, granted: bool) -> PolicyMessage {
    PolicyMessage::TakeoverResult {
        note_id: NOTE_ID.into(),
        request_id: request_id.into(),
        granted,
    }
}

fn ask(request_id: &str, peer: PeerId) -> PolicyMessage {
    PolicyMessage::TakeoverAsk {
        note_id: NOTE_ID.into(),
        request_id: request_id.into(),
        from: PolicyPerson {
            device_id: format!("device-{peer}"),
            name: format!("Guest {peer}"),
        },
    }
}

fn error(reason: &str) -> PolicyMessage {
    error_for(NOTE_ID, reason)
}

fn error_for(note_id: &str, reason: &str) -> PolicyMessage {
    PolicyMessage::Error {
        note_id: Some(note_id.into()),
        request: "takeover-request".into(),
        reason: reason.into(),
    }
}

fn withdrawn(request_id: &str) -> PolicyMessage {
    PolicyMessage::TakeoverWithdrawn {
        note_id: NOTE_ID.into(),
        request_id: request_id.into(),
    }
}

/// Only the `state` recipients of an output, in order.
fn state_recipients(msgs: &[(PeerId, PolicyMessage)]) -> Vec<PeerId> {
    msgs.iter()
        .filter(|(_, m)| matches!(m, PolicyMessage::State(_)))
        .map(|(p, _)| *p)
        .collect()
}

#[test]
fn takeover_asks_the_holder_who_decides() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Owner);
    let a = join(&mut hub, 3, Role::Editor);
    join(&mut hub, 4, Role::Editor);
    hub.set_mode(Mode::Exclusive);
    assert_eq!(hub.current_editor(), Some(2));

    // Asked, not granted: the holder keeps the note until it answers.
    let out = hub.takeover_request(3, "r1");
    assert_eq!(policy_messages(&out), [(2, ask("r1", 3))]);
    assert_eq!(hub.current_editor(), Some(2));
    // A re-sent request changes nothing.
    assert!(hub.takeover_request(3, "r1").send.is_empty());

    // Answers from anyone but the asked holder are ignored: no silent steal.
    assert!(hub.takeover_answer(3, "r1", true).send.is_empty());
    assert!(hub.takeover_answer(4, "r1", true).send.is_empty());
    assert!(hub.takeover_answer(2, "nope", true).send.is_empty());
    assert_eq!(hub.current_editor(), Some(2));

    // A decline is reported to the requester only.
    let out = hub.takeover_answer(2, "r1", false);
    assert_eq!(policy_messages(&out), [(3, result("r1", false))]);
    assert_eq!(hub.current_editor(), Some(2));

    // Accept: the result, then the effective state to everyone.
    hub.takeover_request(3, "r2");
    let out = hub.takeover_answer(2, "r2", true);
    let msgs = policy_messages(&out);
    assert_eq!(msgs[0], (3, result("r2", true)));
    assert_eq!(state_recipients(&msgs), [2, 3, 4]);
    assert_eq!(hub.current_editor(), Some(3));
    assert_eq!(hub.policy_state_of(4).editor.as_deref(), Some("device-3"));
    assert_eq!(
        code(&hub.handle_frame(3, &update_frame(type_text(&a, 0, "x")))),
        None
    );
    assert!(hub.open_takeovers().is_empty());
}

#[test]
fn a_newer_request_replaces_the_older_per_device() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Owner);
    join(&mut hub, 3, Role::Editor);
    hub.set_mode(Mode::Exclusive);
    hub.takeover_request(3, "r1");
    let out = hub.takeover_request(3, "r2");
    assert_eq!(
        policy_messages(&out),
        [
            (3, result("r1", false)),
            (2, withdrawn("r1")),
            (2, ask("r2", 3))
        ]
    );
    assert_eq!(hub.open_takeovers(), [(3, "r2".to_string())]);
    // The holder's answer to the replaced request no longer counts.
    assert!(hub.takeover_answer(2, "r1", true).send.is_empty());
    assert_eq!(hub.current_editor(), Some(2));

    // A second connection of the same device replaces it too.
    hub.connect(5, common::guest_identity(3), Role::Editor);
    hub.handle_frame(5, &subscribe_frame(""));
    let out = hub.takeover_request(5, "r3");
    assert_eq!(
        policy_messages(&out),
        [
            (3, result("r2", false)),
            (2, withdrawn("r2")),
            (2, ask("r3", 3))
        ]
    );
    assert_eq!(hub.open_takeovers(), [(5, "r3".to_string())]);
}

#[test]
fn takeover_requests_that_cannot_be_asked() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Owner);
    join(&mut hub, 3, Role::Editor);
    join(&mut hub, 4, Role::Viewer);
    hub.connect(5, common::guest_identity(5), Role::Editor);
    assert_eq!(
        policy_messages(&hub.takeover_request(3, "r")),
        [(3, error("not-exclusive"))]
    );
    hub.set_mode(Mode::Exclusive);
    assert_eq!(
        policy_messages(&hub.takeover_request(4, "r")),
        [(4, error("role-viewer"))]
    );
    assert_eq!(
        policy_messages(&hub.takeover_request(5, "r")),
        [(5, error("unknown-note"))]
    );
    // The holder asking for its own note is simply granted.
    let msgs = policy_messages(&hub.takeover_request(2, "r"));
    assert_eq!(msgs[0], (2, result("r", true)));
    assert_eq!(state_recipients(&msgs), [2, 3, 4]);
    // Another note's request is answered by the dispatcher; other messages are not the hub's.
    let other = PolicyMessage::TakeoverRequest {
        note_id: "01JF0000000000000000000009".into(),
        request_id: "r".into(),
    };
    let out = hub.handle_policy(3, &other).expect("handled");
    assert_eq!(
        policy_messages(&out),
        [(3, error_for("01JF0000000000000000000009", "unknown-note"))]
    );
    assert!(
        hub.handle_policy(2, &PolicyMessage::SetMode { mode: Mode::View })
            .is_none()
    );
    let req = PolicyMessage::TakeoverRequest {
        note_id: NOTE_ID.into(),
        request_id: "q".into(),
    };
    let out = hub.handle_policy(3, &req).expect("handled");
    assert_eq!(policy_messages(&out), [(2, ask("q", 3))]);
}

#[test]
fn cancel_leave_and_mode_change_end_requests() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Owner);
    join(&mut hub, 3, Role::Editor);
    join(&mut hub, 4, Role::Editor);
    hub.set_mode(Mode::Exclusive);

    // Cancelled: the holder is told; its later accept changes nothing.
    hub.takeover_request(3, "r1");
    assert_eq!(
        policy_messages(&hub.takeover_cancel(3, "r1")),
        [(2, withdrawn("r1"))]
    );
    assert!(hub.takeover_cancel(3, "r1").send.is_empty());
    assert!(hub.takeover_answer(2, "r1", true).send.is_empty());
    assert_eq!(hub.current_editor(), Some(2));

    // The requester leaves: its request goes, unanswered; the holder is told.
    hub.takeover_request(4, "r2");
    let out = hub.disconnect(4);
    assert_eq!(policy_messages(&out), [(2, withdrawn("r2"))]);
    assert!(hub.open_takeovers().is_empty());

    // The holder leaves: the next editor is picked; a request it made is granted.
    hub.takeover_request(3, "r3");
    let msgs = policy_messages(&hub.disconnect(2));
    assert_eq!(hub.current_editor(), Some(3));
    assert_eq!(state_recipients(&msgs), [3]);
    assert_eq!(msgs.last(), Some(&(3, result("r3", true))));

    // The mode leaves exclusive: every open request is answered "not granted".
    join(&mut hub, 6, Role::Editor);
    hub.takeover_request(6, "r4");
    let msgs = policy_messages(&hub.set_mode(Mode::CoEdit));
    assert_eq!(state_recipients(&msgs), [3, 6]);
    assert_eq!(
        msgs[msgs.len() - 2..],
        [(6, result("r4", false)), (3, withdrawn("r4"))]
    );
    assert!(hub.open_takeovers().is_empty());
}

#[test]
fn a_new_holder_is_asked_and_a_demoted_requester_is_answered() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Editor);
    join(&mut hub, 4, Role::Editor);
    hub.set_mode(Mode::Exclusive);
    assert_eq!(hub.current_editor(), Some(2));
    hub.takeover_request(3, "a");
    hub.takeover_request(4, "b");
    // The holder hands over to 3: 4's request is put to the new holder.
    let msgs = policy_messages(&hub.takeover_answer(2, "a", true));
    assert_eq!(msgs.first(), Some(&(3, result("a", true))));
    assert_eq!(
        msgs[msgs.len() - 2..],
        [(2, withdrawn("b")), (3, ask("b", 4))]
    );
    // Only the new holder's answer counts now.
    assert!(hub.takeover_answer(2, "b", true).send.is_empty());
    // The requester becomes a viewer: answered "not granted".
    let msgs = policy_messages(&hub.set_role(4, Role::Viewer));
    assert_eq!(
        msgs[msgs.len() - 2..],
        [(4, result("b", false)), (3, withdrawn("b"))]
    );
    assert!(hub.open_takeovers().is_empty());
}

#[test]
fn a_new_lineage_ends_open_requests() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Owner);
    join(&mut hub, 3, Role::Editor);
    hub.set_mode(Mode::Exclusive);
    hub.takeover_request(3, "r");
    let out = hub
        .start_new_lineage(FILE, "01JF00000000000000000000B2")
        .expect("new lineage");
    assert_eq!(
        policy_messages(&out),
        [(3, result("r", false)), (2, withdrawn("r"))]
    );
    assert!(hub.open_takeovers().is_empty());
}

#[test]
fn a_viewer_update_is_refused_unread_and_counted() {
    let mut hub = with_limits(HubLimits {
        max_updates_per_window: Some(3),
        ..HubLimits::default()
    });
    let viewer = join(&mut hub, 2, Role::Viewer);
    // Junk from a viewer is refused for its role, not as malformed: nothing decoded it.
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(vec![0xff, 0xff, 0xff]))),
        Some("role-viewer")
    );
    // A step 2 that adds nothing is accepted and ignored; one with content is refused.
    let nothing = viewer.encode_diff_v1(&hub.doc().state_vector());
    let out = hub.handle_frame(2, &y_frame(SyncMessageType::Step2, nothing));
    assert_eq!(code(&out), None);
    assert!(out.send.is_empty());
    let content = type_text(&viewer, 0, "z");
    assert_eq!(
        code(&hub.handle_frame(2, &y_frame(SyncMessageType::Step2, content.clone()))),
        Some("role-viewer")
    );
    assert_eq!(hub.text(), FILE);
    // All three counted: the fourth frame in the window is over the rate.
    assert_eq!(
        code(&hub.handle_frame(2, &update_frame(content.clone()))),
        Some("rate-limited")
    );
    hub.end_rate_window();
    hub.set_role(2, Role::Editor);
    assert_eq!(code(&hub.handle_frame(2, &update_frame(content))), None);
    assert_eq!(hub.text(), FILE.replace("line1", "zline1"));
}

#[test]
fn a_viewer_step2_with_known_deletions_adds_nothing() {
    let mut hub = open(FILE);
    let owner = join(&mut hub, 3, Role::Owner);
    let before = owner.state_vector();
    owner.delete_body(0, 6, ORIGIN_LOCAL).unwrap();
    let del = owner.encode_diff_v1(&before);
    assert_eq!(code(&hub.handle_frame(3, &update_frame(del))), None);
    let viewer = join(&mut hub, 2, Role::Viewer);
    // The viewer's answer carries its whole delete set, which the hub already has.
    let answer = viewer.encode_diff_v1(&hub.doc().state_vector());
    let out = hub.handle_frame(2, &y_frame(SyncMessageType::Step2, answer));
    assert_eq!(code(&out), None);
    // A deletion the hub does not have is refused.
    let sv = viewer.state_vector();
    viewer.delete_body(0, 1, ORIGIN_LOCAL).unwrap();
    let forged = viewer.encode_diff_v1(&sv);
    assert_eq!(
        code(&hub.handle_frame(2, &y_frame(SyncMessageType::Step2, forged))),
        Some("role-viewer")
    );
    assert_eq!(hub.text(), FILE.replace("line1\n", ""));
}

#[test]
fn step_1_counts_in_the_request_window_and_awareness_does_not() {
    let mut hub = with_limits(HubLimits {
        max_requests_per_window: Some(2),
        ..HubLimits::default()
    });
    join(&mut hub, 2, Role::Editor);
    let step1 = || y_frame(SyncMessageType::Step1, vec![0]);
    assert_eq!(code(&hub.handle_frame(2, &step1())), None);
    for clock in 1..=10 {
        assert_eq!(
            code(&hub.handle_awareness(2, &awareness(102, clock, &json!({"user": {}})))),
            None
        );
    }
    assert_eq!(code(&hub.handle_frame(2, &step1())), None);
    assert_eq!(code(&hub.handle_frame(2, &step1())), Some("rate-limited"));
    hub.end_rate_window();
    assert_eq!(code(&hub.handle_frame(2, &step1())), None);
}

#[test]
fn awareness_over_its_window_limit_is_dropped_without_a_refusal() {
    let mut hub = with_limits(HubLimits {
        max_awareness_per_window: Some(2),
        ..HubLimits::default()
    });
    join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Editor);
    let state = json!({"user": {}});
    assert_eq!(
        hub.handle_awareness(2, &awareness(102, 1, &state))
            .send
            .len(),
        1
    );
    assert_eq!(
        hub.handle_awareness(2, &awareness(102, 2, &state))
            .send
            .len(),
        1
    );
    let over = hub.handle_awareness(2, &awareness(102, 3, &state));
    assert_eq!(code(&over), None);
    assert!(over.send.is_empty());
    hub.end_rate_window();
    assert_eq!(
        hub.handle_awareness(2, &awareness(102, 4, &state))
            .send
            .len(),
        1
    );
}

#[test]
fn a_connection_holds_at_most_two_awareness_states() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    for client in [102, 103] {
        let out = hub.handle_awareness(2, &awareness(client, 1, &json!({"user": {}})));
        assert_eq!(code(&out), None);
    }
    assert_eq!(
        code(&hub.handle_awareness(2, &awareness(104, 1, &json!({"user": {}})))),
        Some("too-large")
    );
    // An id it already holds can still be updated or cleared.
    assert_eq!(
        code(&hub.handle_awareness(2, &awareness(102, 2, &json!({"user": {}})))),
        None
    );
}

#[test]
fn a_block_takes_the_editor_turn_from_a_non_owner() {
    let mut hub = open(FILE);
    join(&mut hub, 2, Role::Editor);
    join(&mut hub, 3, Role::Owner);
    hub.set_mode(Mode::Exclusive);
    // The owner is picked first, so hand the turn to the editor.
    hub.takeover_request(2, "r");
    hub.takeover_answer(3, "r", true);
    assert_eq!(hub.current_editor(), Some(2));
    hub.set_blocked(true);
    assert_eq!(hub.current_editor(), Some(3));
}

#[test]
fn a_reopened_hub_writes_the_changes_the_file_never_got() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let typed = hub.text().to_string();
    assert!(hub.unwritten());
    // The state was saved while the file still held `FILE`; then the host went away.
    let state = hub.encode_state();
    let saved_disk = hub.disk_text().to_string();
    assert_eq!(saved_disk, FILE);

    let mut again = NoteHub::from_state(&state, FILE, &options(HubLimits::default())).unwrap();
    assert!(!again.unwritten(), "a fresh hub does not know yet");
    assert_eq!(again.resume(&saved_disk, FILE), ResumeOutcome::Pending);
    assert!(again.unwritten());
    let w = again.take_write().unwrap();
    assert_eq!((w.text.as_str(), w.base.as_str()), (typed.as_str(), FILE));
}

#[test]
fn a_reopened_hub_merges_with_an_outside_edit_or_hands_back_its_text() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let typed = hub.text().to_string();
    let state = hub.encode_state();

    let outside = FILE.replace("line3", "line3 outside");
    let mut merged = NoteHub::from_state(&state, &outside, &options(HubLimits::default())).unwrap();
    assert!(matches!(
        merged.resume(FILE, &outside),
        ResumeOutcome::Merged(_)
    ));
    assert_eq!(
        merged.text(),
        FILE.replace("line1", "Aline1")
            .replace("line3", "line3 outside")
    );
    assert!(merged.unwritten());

    let overlap = FILE.replace("line1", "other1");
    let mut kept = NoteHub::from_state(&state, &overlap, &options(HubLimits::default())).unwrap();
    assert_eq!(
        kept.resume(FILE, &overlap),
        ResumeOutcome::Conflict {
            local: typed.clone()
        }
    );
    assert_eq!(kept.text(), typed, "nothing changed until the copy is kept");
}

#[test]
fn a_held_hub_remembers_the_old_disk_text_so_the_overlap_is_found_again() {
    let mut hub = open(FILE);
    let a = join(&mut hub, 2, Role::Editor);
    hub.handle_frame(2, &update_frame(type_text(&a, 0, "A")));
    let w = hub.take_write().unwrap();
    let external = FILE.replace("line1", "other1");
    let ConflictOutcome::Conflict { external: got } = hub.resolve_write_conflict(&w, &external)
    else {
        panic!("expected an overlap");
    };
    assert_eq!(got, external);
    assert_eq!(hub.disk_text(), external);
    // The copy of the other text failed: the hub must not write over it.
    hub.hold_unwritten(&w.base);
    assert!(hub.unwritten());
    assert_eq!(hub.disk_text(), FILE);
    let state = hub.encode_state();
    let mut again = NoteHub::from_state(&state, &external, &options(HubLimits::default())).unwrap();
    assert!(matches!(
        again.resume(hub.disk_text(), &external),
        ResumeOutcome::Conflict { .. }
    ));
}
