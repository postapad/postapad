use crate::Error;
use crate::config::{self, ConfigError};
use crate::data::{DataDir, atomic_write};
use crate::invites::{DEFAULT_TTL_MS, Invites, redeem_into_members};
use crate::members::{Action, Members, Role};
use crate::policy::{Mode, PolicyStore};
use std::sync::Arc;

const KEY_A: &str = "aa00000000000000000000000000000000000000000000000000000000000001";
const KEY_B: &str = "bb00000000000000000000000000000000000000000000000000000000000002";
const NOTE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn setup() -> (tempfile::TempDir, DataDir, Members, Invites) {
    let t = tempfile::tempdir().unwrap();
    let d = DataDir::init(&t.path().canonicalize().unwrap()).unwrap();
    let m = Members::new(d.members_path());
    let i = Invites::new(d.invites_path());
    (t, d, m, i)
}

#[test]
fn role_action_matrix() {
    use Action::*;
    let actions = [Read, Write, Trash, ManagePolicy, ManageMembers, ManageVault];
    // rows: viewer, editor, owner
    let expected = [
        (Role::Viewer, [true, false, false, false, false, false]),
        (Role::Editor, [true, true, true, false, false, false]),
        (Role::Owner, [true, true, true, true, true, true]),
    ];
    for (role, row) in expected {
        for (a, want) in actions.iter().zip(row) {
            assert_eq!(role.allows(*a), want, "{role:?} {a:?}");
        }
    }
}

#[test]
fn authorize_uses_member_roles_per_vault() {
    let (_t, _d, m, _i) = setup();
    m.grant(KEY_A, "Ann", "", "main", Role::Editor, "admin", 1)
        .unwrap();
    assert_eq!(
        m.authorize(KEY_A, "main", Action::Write).unwrap(),
        Role::Editor
    );
    assert!(matches!(
        m.authorize(KEY_A, "main", Action::ManageMembers),
        Err(Error::Denied)
    ));
    assert!(matches!(
        m.authorize(KEY_A, "other", Action::Read),
        Err(Error::Denied)
    ));
    assert!(matches!(
        m.authorize(KEY_B, "main", Action::Read),
        Err(Error::Denied)
    ));
    assert!(matches!(
        m.authorize("zz", "main", Action::Read),
        Err(Error::Denied)
    ));
}

#[test]
fn grant_keeps_higher_role_and_uppercase_keys_match() {
    let (_t, _d, m, _i) = setup();
    m.grant(KEY_A, "Ann", "Ann", "main", Role::Owner, "admin", 1)
        .unwrap();
    m.grant(
        &KEY_A.to_uppercase(),
        "Ann",
        "Ann",
        "main",
        Role::Viewer,
        "x",
        2,
    )
    .unwrap();
    assert_eq!(m.role_of(KEY_A, "main").unwrap(), Some(Role::Owner));
    assert_eq!(m.list().unwrap().len(), 1);
}

#[test]
fn removal_archives_the_member_and_keeps_the_last_owner() {
    let (_t, _d, m, _i) = setup();
    m.grant(KEY_A, "Ann", "", "main", Role::Owner, "admin", 1)
        .unwrap();
    m.grant(KEY_B, "Bob", "", "main", Role::Editor, "Ann", 2)
        .unwrap();
    assert!(matches!(m.remove(KEY_A, "Ann", 3), Err(Error::LastOwner)));
    assert!(matches!(
        m.set_role(KEY_A, "main", Role::Viewer),
        Err(Error::LastOwner)
    ));
    m.remove(KEY_B, "Ann", 4).unwrap();
    assert!(matches!(
        m.authorize(KEY_B, "main", Action::Read),
        Err(Error::Denied)
    ));
    let removed = m.removed().unwrap();
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0].member.name, "Bob");
    assert_eq!(removed[0].removed_at, 4);
}

#[test]
fn role_change_applies_on_the_next_check() {
    let (_t, _d, m, _i) = setup();
    m.grant(KEY_A, "Ann", "", "main", Role::Owner, "admin", 1)
        .unwrap();
    m.grant(KEY_B, "Bob", "", "main", Role::Editor, "Ann", 2)
        .unwrap();
    m.authorize(KEY_B, "main", Action::Write).unwrap();
    m.set_role(KEY_B, "main", Role::Viewer).unwrap();
    assert!(m.authorize(KEY_B, "main", Action::Write).is_err());
}

#[test]
fn invite_redeems_once_and_stores_only_a_hash() {
    let (t, d, m, i) = setup();
    let code = i
        .create("main", Role::Editor, "Ann", DEFAULT_TTL_MS, 1000)
        .unwrap();
    assert_eq!(code.len(), 11);
    let on_disk = std::fs::read_to_string(d.invites_path()).unwrap();
    assert!(!on_disk.contains(&code) && !on_disk.contains(&code.replace('-', "")));
    let member = redeem_into_members(
        &i,
        &m,
        &code.to_lowercase(),
        KEY_A,
        "Ann phone",
        "Ann",
        2000,
    )
    .unwrap();
    assert_eq!(member.roles["main"], Role::Editor);
    let again = redeem_into_members(&i, &m, &code, KEY_B, "Eve", "Eve", 3000);
    assert!(matches!(again, Err(Error::InviteRejected)));
    assert_eq!(m.list().unwrap().len(), 1);
    let inv = &i.list().unwrap()[0];
    assert_eq!(inv.used_at, Some(2000));
    drop(t);
}

#[test]
fn invite_expiry_wrong_code_and_revoke() {
    let (_t, _d, m, i) = setup();
    let code = i.create("main", Role::Viewer, "Ann", 1000, 0).unwrap();
    assert!(matches!(
        i.redeem(&code, KEY_A, 1000),
        Err(Error::InviteRejected)
    ));
    assert!(matches!(
        i.redeem("ZZZZZ-ZZZZZ", KEY_A, 1),
        Err(Error::InviteRejected)
    ));
    assert!(matches!(
        i.redeem("short", KEY_A, 1),
        Err(Error::InviteRejected)
    ));
    i.redeem(&code, KEY_A, 999).unwrap();
    let c2 = i.create("main", Role::Viewer, "Ann", 1000, 0).unwrap();
    let id = i.list().unwrap().last().unwrap().id.clone();
    i.revoke(&id, 5).unwrap();
    assert!(matches!(
        redeem_into_members(&i, &m, &c2, KEY_B, "B", "B", 6),
        Err(Error::InviteRejected)
    ));
    // Bad lifetimes are refused.
    assert!(i.create("main", Role::Viewer, "Ann", 0, 0).is_err());
    assert!(i.create("main", Role::Viewer, "Ann", i64::MAX, 0).is_err());
    assert!(i.create("../x", Role::Viewer, "Ann", 10, 0).is_err());
}

#[test]
fn policy_matrix_modes_and_blocks() {
    let (_t, d, _m, _i) = setup();
    let store = PolicyStore::new(d.policy_path("main").unwrap());
    let p = store.load().unwrap();
    // Default co-edit: editors write, viewers do not.
    p.check(Role::Editor, Action::Write, Some(NOTE), Mode::CoEdit)
        .unwrap();
    assert!(
        p.check(Role::Viewer, Action::Write, Some(NOTE), Mode::CoEdit)
            .is_err()
    );
    p.check(Role::Viewer, Action::Read, Some(NOTE), Mode::View)
        .unwrap();
    // View mode (server default) stops everyone, even owners.
    assert!(
        p.check(Role::Owner, Action::Write, Some(NOTE), Mode::View)
            .is_err()
    );
    // Vault override beats the default.
    store.set_mode(Some(Mode::View)).unwrap();
    let p = store.load().unwrap();
    assert!(
        p.check(Role::Editor, Action::Write, None, Mode::CoEdit)
            .is_err()
    );
    store.set_mode(None).unwrap();
    // Blocks refuse editors but not owners, and do not affect reads or other notes.
    store.block(NOTE, "Ann", 5).unwrap();
    let p = store.load().unwrap();
    assert!(
        p.check(Role::Editor, Action::Write, Some(NOTE), Mode::CoEdit)
            .is_err()
    );
    assert!(
        p.check(Role::Editor, Action::Trash, Some(NOTE), Mode::CoEdit)
            .is_err()
    );
    p.check(Role::Owner, Action::Write, Some(NOTE), Mode::CoEdit)
        .unwrap();
    p.check(Role::Editor, Action::Read, Some(NOTE), Mode::CoEdit)
        .unwrap();
    p.check(
        Role::Editor,
        Action::Write,
        Some("01ARZ3NDEKTSV4RRFFQ69G5FAW"),
        Mode::CoEdit,
    )
    .unwrap();
    store.unblock(NOTE).unwrap();
    store
        .load()
        .unwrap()
        .check(Role::Editor, Action::Write, Some(NOTE), Mode::CoEdit)
        .unwrap();
    assert!(store.block("not-a-ulid", "Ann", 1).is_err());
    assert!(
        p.check(Role::Editor, Action::ManagePolicy, None, Mode::CoEdit)
            .is_err()
    );
}

#[test]
fn vaults_are_created_listed_and_archived_not_deleted() {
    let (_t, d, _m, _i) = setup();
    drop(d.create_vault("main").unwrap());
    drop(d.create_vault("notes-2").unwrap());
    assert!(matches!(
        d.create_vault("main"),
        Err(Error::AlreadyExists(_))
    ));
    assert_eq!(d.list_vaults().unwrap(), ["main", "notes-2"]);
    let marker = d.vault_dir("main").unwrap().join("keep.md");
    std::fs::write(&marker, "# keep").unwrap();
    PolicyStore::new(d.policy_path("main").unwrap())
        .block(NOTE, "Ann", 1)
        .unwrap();
    // The vault must be closed (its lock released) before archiving on Windows.
    let archive = d.archive_vault("main", 42).unwrap();
    assert!(!d.vault_exists("main"));
    assert_eq!(
        std::fs::read_to_string(archive.join("vault/keep.md")).unwrap(),
        "# keep"
    );
    assert!(archive.join("state/policy.json").is_file());
    assert_eq!(d.list_vaults().unwrap(), ["notes-2"]);
    assert!(matches!(
        d.archive_vault("main", 43),
        Err(Error::NotFound(_))
    ));
    // The id can be reused for a fresh vault; the archive stays.
    drop(d.create_vault("main").unwrap());
    assert!(archive.join("vault/keep.md").is_file());
}

#[test]
fn bad_vault_ids_are_refused() {
    let (_t, d, _m, _i) = setup();
    for id in ["", "..", "a/b", "a\\b", "A", "-x", "x.y", &"a".repeat(65)] {
        assert!(d.vault_dir(id).is_err(), "{id:?}");
        assert!(d.create_vault(id).is_err(), "{id:?}");
    }
}

#[test]
fn atomic_write_replaces_and_survives_concurrent_writers() {
    let t = tempfile::tempdir().unwrap();
    let path = Arc::new(t.path().join("f.json"));
    atomic_write(&path, b"old").unwrap();
    let payloads: Vec<String> = (0..8).map(|n| format!("{n}").repeat(50_000)).collect();
    let handles: Vec<_> = payloads
        .iter()
        .map(|p| {
            let (path, p) = (Arc::clone(&path), p.clone());
            std::thread::spawn(move || {
                for _ in 0..20 {
                    atomic_write(&path, p.as_bytes()).unwrap();
                }
            })
        })
        .collect();
    let reader = {
        let path = Arc::clone(&path);
        let payloads = payloads.clone();
        std::thread::spawn(move || {
            for _ in 0..200 {
                if let Ok(s) = std::fs::read_to_string(&*path) {
                    assert!(s == "old" || payloads.contains(&s), "torn read");
                }
            }
        })
    };
    for h in handles {
        h.join().unwrap();
    }
    reader.join().unwrap();
    let last = std::fs::read_to_string(&*path).unwrap();
    assert!(payloads.contains(&last));
    let leftovers = std::fs::read_dir(t.path()).unwrap().count();
    assert_eq!(leftovers, 1, "temporary files left behind");
}

#[test]
fn concurrent_grants_do_not_lose_members() {
    let (_t, _d, m, _i) = setup();
    let m = Arc::new(m);
    let hs: Vec<_> = (0..8u8)
        .map(|n| {
            let m = Arc::clone(&m);
            std::thread::spawn(move || {
                let key = format!("{n:02x}").repeat(32);
                m.grant(&key, "d", "p", "main", Role::Editor, "admin", i64::from(n))
                    .unwrap();
            })
        })
        .collect();
    for h in hs {
        h.join().unwrap();
    }
    assert_eq!(m.list().unwrap().len(), 8);
}

#[test]
fn corrupt_files_are_errors_not_silent_resets() {
    let (_t, d, m, _i) = setup();
    std::fs::write(d.members_path(), "{ not json").unwrap();
    assert!(matches!(m.list(), Err(Error::Format(_))));
    assert!(matches!(
        m.grant(KEY_A, "a", "", "main", Role::Viewer, "x", 1),
        Err(Error::Format(_))
    ));
}

#[test]
fn config_defaults() {
    let c = config::parse("").unwrap();
    assert_eq!(c.bind.to_string(), "127.0.0.1:8787");
    assert!(c.is_loopback());
    assert_eq!(c.default_mode, Mode::CoEdit);
    assert_eq!(c.limits.max_doc_bytes, 8 * 1024 * 1024);
    assert_eq!(c.limits.invite_ttl_minutes, 10);
    assert_eq!(c.relay_url, None);
}

#[test]
fn config_full_file() {
    let c = config::parse(
        r#"
[server]
bind = "0.0.0.0:9000"
public_url = "https://notes.example.org"
[limits]
max_doc_bytes = 1048576
max_participants = 4
[policy]
default_mode = "exclusive"
[relay]
url = "wss://relay.example.org/ws"
"#,
    )
    .unwrap();
    assert!(!c.is_loopback());
    assert_eq!(c.default_mode, Mode::Exclusive);
    assert_eq!(c.limits.max_participants, 4);
    assert_eq!(c.public_url.as_deref(), Some("https://notes.example.org"));
    assert_eq!(c.relay_url.as_deref(), Some("wss://relay.example.org/ws"));
}

#[test]
fn config_errors() {
    let bad = |t: &str| config::parse(t).unwrap_err();
    assert!(matches!(bad("[server\nbind="), ConfigError::Parse(_)));
    assert!(matches!(
        bad("[server]\nbnd = \"x\""),
        ConfigError::Parse(_)
    ));
    assert!(matches!(bad("[surprise]\na = 1"), ConfigError::Parse(_)));
    assert!(matches!(bad("[server]\nbind = 5"), ConfigError::Parse(_)));
    assert!(matches!(
        bad("[policy]\ndefault_mode = \"edit\""),
        ConfigError::Parse(_)
    ));
    assert_eq!(
        bad("[server]\nbind = \"localhost:80\""),
        ConfigError::Invalid("server.bind", "expected host:port with an IP address")
    );
    assert_eq!(
        bad("[server]\nbind = \"127.0.0.1:0\""),
        ConfigError::Invalid("server.bind", "port must not be 0")
    );
    assert!(matches!(
        bad("[server]\npublic_url = \"ftp://x\""),
        ConfigError::Invalid("server.public_url", _)
    ));
    assert!(matches!(
        bad("[server]\npublic_url = \"https://\""),
        ConfigError::Invalid("server.public_url", _)
    ));
    assert!(matches!(
        bad("[relay]\nurl = \"http://r\""),
        ConfigError::Invalid("relay.url", _)
    ));
    assert!(matches!(
        bad("[limits]\nmax_doc_bytes = 1"),
        ConfigError::Invalid("limits.max_doc_bytes", _)
    ));
    assert!(matches!(
        bad("[limits]\nmax_participants = 0"),
        ConfigError::Invalid("limits.max_participants", _)
    ));
    assert!(matches!(
        bad("[limits]\ninvite_ttl_minutes = 99999"),
        ConfigError::Invalid("limits.invite_ttl_minutes", _)
    ));
}
