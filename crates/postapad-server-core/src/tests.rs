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
    let i = Invites::open(&d).unwrap();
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
    let inv = &i.list("main").unwrap()[0];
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
    let id = i.list("main").unwrap().last().unwrap().id.clone();
    i.revoke(&id, "main", 5).unwrap();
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
    // View mode (server default): only owners write.
    p.check(Role::Owner, Action::Write, Some(NOTE), Mode::View)
        .unwrap();
    assert!(
        p.check(Role::Editor, Action::Write, Some(NOTE), Mode::View)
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
    assert_eq!(c.limits.max_participants, 8);
    assert_eq!(c.limits.max_connections, 256);
    assert_eq!(c.limits.max_connections_per_ip, 16);
    assert_eq!(c.limits.max_updates_per_second, 100);
    assert_eq!(c.limits.invite_attempts_per_hour, 20);
    assert_eq!(c.relay_url, None);
    assert!(c.trusted_proxies.is_empty());
}

#[test]
fn trusted_proxies_parse_and_match() {
    let c = config::parse(
        "[server]\ntrusted_proxies = [\"127.0.0.1\", \"172.16.0.0/12\", \"fd00::/8\", \"::1\"]",
    )
    .unwrap();
    let has = |ip: &str| {
        let ip: std::net::IpAddr = ip.parse().unwrap();
        c.trusted_proxies.iter().any(|n| n.contains(ip))
    };
    assert!(has("127.0.0.1"));
    assert!(has("::ffff:127.0.0.1"));
    assert!(!has("127.0.0.2"));
    assert!(has("172.20.1.2"));
    assert!(!has("172.32.0.1"));
    assert!(has("fd12:3456::1"));
    assert!(has("::1"));
    assert!(!has("2001:db8::1"));
    for bad in [
        "localhost",
        "10.0.0.0/33",
        "::/129",
        "10.0.0.0/",
        "10.0.0.0/-1",
    ] {
        assert_eq!(
            config::parse(&format!("[server]\ntrusted_proxies = [\"{bad}\"]")).unwrap_err(),
            ConfigError::Invalid(
                "server.trusted_proxies",
                "expected an IP address or address/prefix"
            ),
            "{bad}"
        );
    }
    assert!(
        config::IpNet::parse("0.0.0.0/0")
            .unwrap()
            .contains("8.8.8.8".parse().unwrap())
    );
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
        bad("[limits]\nmax_connections_per_ip = 0"),
        ConfigError::Invalid("limits.max_connections_per_ip", _)
    ));
    assert!(matches!(
        bad("[limits]\nmax_updates_per_second = 0"),
        ConfigError::Invalid("limits.max_updates_per_second", _)
    ));
    assert!(matches!(
        bad("[limits]\ninvite_ttl_minutes = 99999"),
        ConfigError::Invalid("limits.invite_ttl_minutes", _)
    ));
}

#[test]
fn hmac_matches_rfc_4231() {
    // RFC 4231 test case 2.
    let mac = crate::hmac_sha256(b"Jefe", b"what do ya want for nothing?");
    assert_eq!(
        crate::hex(&mac),
        "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    );
    // Test case 6: a key longer than the block is hashed first.
    let mac = crate::hmac_sha256(
        &[0xaa; 131],
        b"Test Using Larger Than Block-Size Key - Hash Key First",
    );
    assert_eq!(
        crate::hex(&mac),
        "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
    );
}

#[test]
fn invites_are_keyed_with_a_server_secret_and_listed_without_it() {
    let (_t, d, _m, i) = setup();
    let code = i
        .create("main", Role::Editor, "Ann", DEFAULT_TTL_MS, 1)
        .unwrap();
    let key = d.secret_key(crate::invites::INVITE_KEY_NAME).unwrap();
    assert_eq!(key, d.secret_key("invite").unwrap(), "the key is stable");
    let on_disk: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(d.invites_path()).unwrap()).unwrap();
    let stored = &on_disk["invites"][0];
    let salt = crate::invites::unhex_for_tests(stored["salt"].as_str().unwrap()).unwrap();
    let mut msg = salt.clone();
    msg.extend_from_slice(code.replace('-', "").as_bytes());
    // Not a plain hash: without the key file the code cannot be checked offline.
    assert_ne!(
        stored["mac"].as_str().unwrap(),
        crate::hex(&postapad_vault::sha256::sha256(&msg))
    );
    assert_eq!(
        stored["mac"].as_str().unwrap(),
        crate::hex(&crate::hmac_sha256(&key, &msg))
    );
    // Another server key does not accept the code.
    let other = Invites::new(d.invites_path(), [9; 32]);
    assert!(matches!(
        other.redeem(&code, KEY_A, 2),
        Err(Error::InviteRejected)
    ));
    // The owner's view carries no secret.
    let view = serde_json::to_string(&i.list("main").unwrap()).unwrap();
    assert!(!view.contains("salt") && !view.contains("mac") && !view.contains(&salt_hex(&salt)));
}

fn salt_hex(b: &[u8]) -> String {
    crate::hex(b)
}

#[test]
fn invite_list_and_revoke_stay_inside_one_vault() {
    let (_t, _d, m, i) = setup();
    let code = i.create("other", Role::Editor, "Ann", 1000, 0).unwrap();
    i.create("main", Role::Viewer, "Ann", 1000, 0).unwrap();
    assert_eq!(i.list("main").unwrap().len(), 1);
    let other_id = i.list("other").unwrap()[0].id.clone();
    assert!(matches!(
        i.revoke(&other_id, "main", 1),
        Err(Error::NotFound(_))
    ));
    // Still redeemable: the revoke from the wrong vault changed nothing.
    redeem_into_members(&i, &m, &code, KEY_A, "A", "A", 2).unwrap();
}

#[test]
fn a_bad_profile_does_not_use_up_the_invite() {
    let (_t, _d, m, i) = setup();
    let code = i.create("main", Role::Editor, "Ann", 1000, 0).unwrap();
    let long = "x".repeat(101);
    assert!(matches!(
        redeem_into_members(&i, &m, &code, KEY_A, &long, "A", 1),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        redeem_into_members(&i, &m, &code, KEY_A, "A", &long, 1),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        redeem_into_members(&i, &m, &code, "not-a-key", "A", "A", 1),
        Err(Error::Invalid(_))
    ));
    assert_eq!(i.list("main").unwrap()[0].used_at, None);
    redeem_into_members(&i, &m, &code, KEY_A, "A", "A", 2).unwrap();
}

#[test]
fn corrupt_invite_salt_is_a_format_error_not_a_panic() {
    assert!(matches!(
        crate::invites::unhex_for_tests("é"),
        Err(Error::Format(_))
    ));
    assert!(matches!(
        crate::invites::unhex_for_tests("abc"),
        Err(Error::Format(_))
    ));
    assert_eq!(crate::invites::unhex_for_tests("0aFf").unwrap(), [10, 255]);
}

#[test]
fn removal_from_one_vault_keeps_the_others() {
    let (_t, _d, m, _i) = setup();
    m.grant(KEY_A, "Ann", "", "main", Role::Owner, "admin", 1)
        .unwrap();
    m.grant(KEY_A, "Ann", "", "other", Role::Owner, "admin", 1)
        .unwrap();
    m.grant(KEY_B, "Bob", "", "main", Role::Editor, "Ann", 2)
        .unwrap();
    m.grant(KEY_B, "Bob", "", "other", Role::Editor, "Ann", 2)
        .unwrap();
    assert!(matches!(
        m.remove_from_vault(KEY_A, "main", "Ann", 3),
        Err(Error::LastOwner)
    ));
    m.remove_from_vault(KEY_B, "main", "Ann", 3).unwrap();
    assert_eq!(m.role_of(KEY_B, "main").unwrap(), None);
    assert_eq!(m.role_of(KEY_B, "other").unwrap(), Some(Role::Editor));
    assert!(m.removed().unwrap().is_empty());
    assert!(matches!(
        m.remove_from_vault(KEY_B, "main", "Ann", 4),
        Err(Error::NotFound(_))
    ));
    // The last vault gone: the record is archived.
    m.remove_from_vault(KEY_B, "other", "Ann", 5).unwrap();
    assert_eq!(m.removed().unwrap().len(), 1);
    let ann = m.get(KEY_A).unwrap().unwrap();
    assert_eq!(
        m.find_device(&ann.device_id).unwrap().unwrap().noise_pub,
        KEY_A
    );
}

#[test]
fn blocks_match_lower_case_note_ids() {
    let (_t, d, _m, _i) = setup();
    let store = PolicyStore::new(d.policy_path("main").unwrap());
    store.block(&NOTE.to_lowercase(), "Ann", 1).unwrap();
    let p = store.load().unwrap();
    assert!(p.blocks.contains_key(NOTE));
    for id in [NOTE.to_string(), NOTE.to_lowercase()] {
        assert!(
            p.check(Role::Editor, Action::Write, Some(&id), Mode::CoEdit)
                .is_err()
        );
    }
    store.unblock(&NOTE.to_lowercase()).unwrap();
    assert!(store.load().unwrap().blocks.is_empty());
}

#[test]
fn windows_device_names_are_not_vault_ids() {
    for id in ["con", "nul", "aux", "prn", "com1", "lpt9"] {
        assert!(!crate::data::is_valid_vault_id(id), "{id}");
    }
    assert!(crate::data::is_valid_vault_id("console"));
    assert!(crate::data::is_valid_vault_id("com10"));
}

#[test]
fn a_second_process_cannot_reopen_a_used_invite() {
    // Two `Invites` on one file stand for the running server and `serve invite`: each has its own
    // in-process mutex, so only the file lock keeps their read-modify-write cycles apart.
    let t = tempfile::tempdir().unwrap();
    let d = DataDir::init(&t.path().canonicalize().unwrap()).unwrap();
    let server = Arc::new(Invites::open(&d).unwrap());
    let cli = Arc::new(Invites::open(&d).unwrap());
    let code = server
        .create("main", Role::Editor, "Ann", DEFAULT_TTL_MS, 1000)
        .unwrap();
    let creator = {
        let cli = cli.clone();
        std::thread::spawn(move || {
            for n in 0..40 {
                cli.create("main", Role::Viewer, "admin", DEFAULT_TTL_MS, 1000 + n)
                    .unwrap();
            }
        })
    };
    let redeemer = {
        let server = server.clone();
        std::thread::spawn(move || server.redeem(&code, KEY_A, 2000).unwrap())
    };
    creator.join().unwrap();
    let used = redeemer.join().unwrap();
    // Every invite made next to the redemption is there, and the redeemed one is still used.
    let list = server.list("main").unwrap();
    assert_eq!(list.len(), 41);
    let mine = list.iter().find(|i| i.id == used.id).unwrap();
    assert_eq!(mine.used_at, Some(2000));
    assert_eq!(list.iter().filter(|i| i.used_at.is_some()).count(), 1);
}

#[test]
fn members_changes_from_two_handles_are_not_lost() {
    let t = tempfile::tempdir().unwrap();
    let d = DataDir::init(&t.path().canonicalize().unwrap()).unwrap();
    let a = Arc::new(Members::new(d.members_path()));
    let b = Arc::new(Members::new(d.members_path()));
    let mk = |m: Arc<Members>, tag: u8| {
        std::thread::spawn(move || {
            for n in 0..20u8 {
                let key = format!("{tag:02x}{n:02x}{}", "0".repeat(60));
                m.grant(&key, "dev", "", "main", Role::Viewer, "admin", 1)
                    .unwrap();
            }
        })
    };
    let (ta, tb) = (mk(a.clone(), 1), mk(b.clone(), 2));
    ta.join().unwrap();
    tb.join().unwrap();
    assert_eq!(a.list().unwrap().len(), 40);
}

#[test]
fn invites_of_a_removed_creator_can_be_revoked_and_open_invites_are_capped() {
    let (_t, _d, _m, i) = setup();
    let code = i
        .create("main", Role::Owner, "dev-1", DEFAULT_TTL_MS, 0)
        .unwrap();
    let other = i
        .create("main", Role::Editor, "dev-2", DEFAULT_TTL_MS, 0)
        .unwrap();
    i.revoke_created_by("main", "dev-1", 10).unwrap();
    assert!(matches!(
        i.redeem(&code, KEY_A, 20),
        Err(Error::InviteRejected)
    ));
    assert!(i.redeem(&other, KEY_B, 20).is_ok());
    for n in 0..crate::invites::MAX_OPEN_INVITES {
        i.create(
            "big",
            Role::Viewer,
            "dev-3",
            DEFAULT_TTL_MS,
            i64::try_from(n).unwrap(),
        )
        .unwrap();
    }
    assert!(matches!(
        i.create("big", Role::Viewer, "dev-3", DEFAULT_TTL_MS, 1000),
        Err(Error::Invalid(_))
    ));
    // Another vault has its own budget.
    assert!(
        i.create("main", Role::Viewer, "dev-3", DEFAULT_TTL_MS, 1000)
            .is_ok()
    );
}

#[test]
fn allowed_origins_default_to_the_app_and_loopback_pages_only_on_loopback() {
    let c = config::parse("").unwrap();
    assert!(c.allowed_origins.is_none());
    for ok in [
        "app://postapad",
        "https://postapad.isaack.dev",
        "HTTPS://Postapad.Isaack.Dev",
        "https://postapad.github.io",
        "http://localhost:4173",
        "http://127.0.0.1:5173",
        "http://localhost",
        "http://[::1]:8080",
    ] {
        assert!(c.origin_allowed(ok), "{ok}");
    }
    for no in [
        "https://evil.example",
        "https://postapad.isaack.dev.evil.example",
        "http://postapad.isaack.dev",
        "http://localhost.evil.example",
        "http://localhost:80x",
        "http://127.0.0.1:",
        "null",
        "",
    ] {
        assert!(!c.origin_allowed(no), "{no}");
    }
    // Listening beyond loopback: no development origins.
    let open = config::parse("[server]\nbind = \"0.0.0.0:8787\"").unwrap();
    assert!(!open.origin_allowed("http://localhost:4173"));
    assert!(open.origin_allowed("app://postapad"));
}

#[test]
fn an_explicit_origin_list_replaces_the_defaults() {
    let c = config::parse(
        "[server]\nallowed_origins = [\"https://notes.example.com\", \"HTTP://localhost:9000\"]",
    )
    .unwrap();
    assert!(c.origin_allowed("https://notes.example.com"));
    assert!(c.origin_allowed("http://localhost:9000"));
    assert!(!c.origin_allowed("http://localhost:9001"));
    assert!(!c.origin_allowed("app://postapad"));
    let any = config::parse("[server]\nallowed_origins = [\"*\"]").unwrap();
    assert!(any.origin_allowed("https://anything.example"));
    let none = config::parse("[server]\nallowed_origins = []").unwrap();
    assert!(!none.origin_allowed("app://postapad"));
    for bad in [
        "example.com",
        "https://example.com/path",
        "https://",
        "https://a b",
        "",
    ] {
        assert_eq!(
            config::parse(&format!("[server]\nallowed_origins = [\"{bad}\"]")).unwrap_err(),
            ConfigError::Invalid(
                "server.allowed_origins",
                "expected origins like https://example.com (no path), or \"*\""
            ),
            "{bad}"
        );
    }
}
