//! What a guest sends on the `sync` and `awareness` channels: frame and awareness decoding, the
//! update scan and the state vector check, and a live hub fed the bytes as a subscribed editor
//! (step 1, update and raw frame). None of it may panic or abort.
#![no_main]
#![forbid(unsafe_code)]

use libfuzzer_sys::fuzz_target;
use postapad_sync::doc::LineageInfo;
use postapad_sync::frames::{
    SyncFrame, SyncMessageType, decode_awareness_update, decode_frame, encode_frame,
    split_awareness_frame,
};
use postapad_sync::guard::{check_state_vector, scan_update};
use postapad_sync::hub::{HubLimits, HubOptions, Identity, NoteHub};
use postapad_sync::policy::Role;

const NOTE: &str = "01JF0000000000000000000001";
const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nline1\nline2\n";

fn y(kind: SyncMessageType, payload: &[u8]) -> Vec<u8> {
    encode_frame(&SyncFrame::Y {
        note_id: NOTE.into(),
        kind,
        payload: payload.to_vec(),
    })
}

fuzz_target!(|data: &[u8]| {
    let _ = decode_frame(data);
    let _ = decode_awareness_update(data);
    if let Some((_, update)) = split_awareness_frame(data) {
        let _ = decode_awareness_update(update);
    }
    let _ = check_state_vector(data);
    let _ = scan_update(data);

    let info = LineageInfo {
        note_id: NOTE.into(),
        lineage: "01JF00000000000000000000A1".into(),
        epoch: 1,
    };
    let options = HubOptions {
        host: Identity {
            device_id: "host".into(),
            name: "Host".into(),
        },
        client_id: Some(1),
        limits: HubLimits::default(),
    };
    let Ok(mut hub) = NoteHub::open(FILE, &info, &options) else {
        return;
    };
    let guest = Identity {
        device_id: "guest".into(),
        name: "Guest".into(),
    };
    hub.connect(2, guest, Role::Editor);
    let _ = hub.handle_frame(
        2,
        &encode_frame(&SyncFrame::Subscribe {
            note_id: NOTE.into(),
            lineage: String::new(),
            epoch: 0,
        }),
    );
    let _ = hub.handle_frame(2, &y(SyncMessageType::Step1, data));
    let _ = hub.handle_frame(2, &y(SyncMessageType::Update, data));
    let _ = hub.handle_frame(2, data);
    let _ = hub.handle_awareness(2, data);
    let _ = hub.take_write();
});
