//! Encrypted share bundle corpus runner (the `age` section of `fixtures/share/cases.json`,
//! contract in `fixtures/share/README.md`): the same cases the TypeScript suite runs, on files
//! written by both implementations. Every case runs; the test fails listing every failing case.

use std::fs;
use std::path::PathBuf;

use postapad_core::share::{
    AGE_SCRYPT_WRITE_LOG_N, ShareAgeHeader, ShareAgeKeys, ShareAgeLock, decrypt_share_bundle,
    encrypt_share_bundle, inspect_share_age, is_age_file,
};
use serde_json::{Value, json};

fn base() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/share")
}

fn read(rel: &str) -> Vec<u8> {
    fs::read(base().join(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"))
}

fn cases() -> Value {
    serde_json::from_slice(&read("cases.json")).expect("cases.json is JSON")
}

fn header_json(r: &Result<ShareAgeHeader, postapad_core::share::ShareAgeError>) -> Value {
    match r {
        Ok(ShareAgeHeader::Passphrase { log_n }) => json!({ "kind": "passphrase", "logN": log_n }),
        Ok(ShareAgeHeader::Recipients { stanza_types }) => {
            json!({ "kind": "recipients", "stanzaTypes": stanza_types })
        }
        Err(e) => json!({ "error": e.code.as_str() }),
    }
}

/// An `identities` entry is a name in `ageKeys`, or else the identity string itself.
fn identity(all: &Value, name: &str) -> String {
    all["ageKeys"][name]["identity"]
        .as_str()
        .map_or_else(|| name.to_owned(), str::to_owned)
}

#[test]
fn age_corpus() {
    let all = cases();
    let mut failures = Vec::new();
    for c in all["age"].as_array().expect("age cases") {
        let id = c["id"].as_str().unwrap();
        let data = read(c["file"].as_str().unwrap());
        let header = header_json(&inspect_share_age(&data));
        if header != c["header"] {
            failures.push(format!("{id}: header {header}, want {}", c["header"]));
        }
        if c["header"].get("error").is_none() && !is_age_file(&data) {
            failures.push(format!("{id}: not sniffed as age"));
        }
        let plain = c["plain"].as_str().map(read);
        for (n, t) in c["tries"].as_array().unwrap().iter().enumerate() {
            let identities: Vec<String> = t["identities"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|v| identity(&all, v.as_str().unwrap()))
                        .collect()
                })
                .unwrap_or_default();
            let keys = ShareAgeKeys {
                passphrase: t["passphrase"].as_str(),
                identities: &identities,
            };
            let want = t["expect"].as_str().unwrap();
            match decrypt_share_bundle(&data, keys) {
                Ok(got) if want == "ok" => {
                    if plain.as_deref() != Some(got.as_slice()) {
                        failures.push(format!("{id}/try {n}: plain bytes differ"));
                    }
                }
                Ok(_) => failures.push(format!("{id}/try {n}: opened, want {want}")),
                Err(e) if e.code.as_str() == want => {}
                Err(e) => failures.push(format!("{id}/try {n}: {e}, want {want}")),
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn writer_round_trip_with_corpus_keys() {
    let all = cases();
    let plain = read("good/basic.zip");
    let key = |n: &str, k: &str| all["ageKeys"][n][k].as_str().unwrap().to_owned();
    let p = "주간 회의 비밀번호 2026";
    let sealed = encrypt_share_bundle(
        &plain,
        ShareAgeLock::Passphrase {
            passphrase: p,
            work_factor: AGE_SCRYPT_WRITE_LOG_N,
        },
    )
    .unwrap();
    assert_eq!(
        inspect_share_age(&sealed),
        Ok(ShareAgeHeader::Passphrase {
            log_n: AGE_SCRYPT_WRITE_LOG_N
        })
    );
    let keys = ShareAgeKeys {
        passphrase: Some(p),
        identities: &[],
    };
    assert_eq!(decrypt_share_bundle(&sealed, keys).unwrap(), plain);
    // Randomised: the same input never gives the same bytes.
    let again = encrypt_share_bundle(
        &plain,
        ShareAgeLock::Passphrase {
            passphrase: p,
            work_factor: 10,
        },
    )
    .unwrap();
    assert_ne!(sealed, again);
    for (rcpt, ids) in [
        (vec![key("alice", "recipient")], [key("alice", "identity")]),
        (
            vec![key("carol", "recipient"), key("dave", "recipient")],
            [key("dave", "identity")],
        ),
    ] {
        let sealed = encrypt_share_bundle(&plain, ShareAgeLock::Recipients(&rcpt)).unwrap();
        let keys = ShareAgeKeys {
            passphrase: None,
            identities: &ids,
        };
        assert_eq!(decrypt_share_bundle(&sealed, keys).unwrap(), plain);
    }
    let mixed = [key("alice", "recipient"), key("carol", "recipient")];
    assert_eq!(
        encrypt_share_bundle(&plain, ShareAgeLock::Recipients(&mixed))
            .unwrap_err()
            .code
            .as_str(),
        "invalid-key"
    );
}
