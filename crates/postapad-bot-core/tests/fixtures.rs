//! Runs the language-neutral corpus of `fixtures/inbox/` against the command parser and the envelope code.

use std::collections::HashMap;
use std::path::PathBuf;

use postapad_bot_core::command::{self, Command};
use postapad_bot_core::envelope::{self, OpenError};
use serde_json::Value;

fn load(name: &str) -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/inbox")
        .join(name);
    serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

#[allow(clippy::option_option)] // absent, null and a string are three different cases of the corpus
fn reply_code(input: &Value) -> Option<Option<&str>> {
    input.get("replyCode").map(Value::as_str)
}

#[test]
fn commands_corpus() {
    let c = load("commands.json");
    let bot = c["botUsername"].as_str().unwrap();
    let cases = c["cases"].as_array().unwrap();
    assert!(cases.len() >= 50);
    for case in cases {
        let id = case["id"].as_str().unwrap();
        let text = case["input"]["text"].as_str().unwrap();
        let got = command::parse(text, reply_code(&case["input"]), bot);
        assert_eq!(got.to_json(), case["expect"], "case {id}");
        if let Some(canon) = case.get("canonical").and_then(Value::as_str) {
            assert_eq!(got.canonical().as_deref(), Some(canon), "canonical of {id}");
            // The canonical line followed by the body names the same target.
            let body = match &got {
                Command::Add { body, .. } | Command::New { body, .. } => body.clone(),
                _ => unreachable!("{id}"),
            };
            let again = command::parse(&format!("{canon}\n{body}"), None, bot);
            assert_eq!(
                again.to_json(),
                case["expect"],
                "canonical round trip of {id}"
            );
        }
    }
}

struct Corpus {
    envelopes: HashMap<String, Vec<u8>>,
    identities: HashMap<String, String>,
    recipients: HashMap<String, String>,
    doc: Value,
}

fn corpus() -> Corpus {
    let doc = load("envelopes.json");
    let mut envelopes = HashMap::new();
    for list in ["sealed", "sealedBadContent", "edited"] {
        for e in doc[list].as_array().unwrap() {
            envelopes.insert(
                e["id"].as_str().unwrap().to_owned(),
                unhex(e["envelopeHex"].as_str().unwrap()),
            );
        }
    }
    for e in doc["synthetic"].as_array().unwrap() {
        let size = usize::try_from(e["size"].as_u64().unwrap()).unwrap();
        envelopes.insert(e["id"].as_str().unwrap().to_owned(), vec![0x50; size]);
    }
    let dev = doc["devices"].as_object().unwrap();
    let identities = dev
        .iter()
        .map(|(k, v)| (k.clone(), v["identity"].as_str().unwrap().to_owned()))
        .collect();
    let recipients = dev
        .iter()
        .map(|(k, v)| (k.clone(), v["recipient"].as_str().unwrap().to_owned()))
        .collect();
    Corpus {
        envelopes,
        identities,
        recipients,
        doc,
    }
}

fn code_of(e: OpenError) -> &'static str {
    e.code()
}

#[test]
fn envelope_open_cases() {
    let c = corpus();
    let cases = c.doc["open"].as_array().unwrap();
    assert!(cases.len() >= 20);
    for case in cases {
        let id = case["id"].as_str().unwrap();
        let bytes = &c.envelopes[case["envelope"].as_str().unwrap()];
        let ident = &c.identities[case["device"].as_str().unwrap()];
        let got = envelope::open(bytes, ident);
        let expect = &case["expect"];
        match (got, expect["status"].as_str().unwrap()) {
            (Ok((mid, plain)), "ok") => {
                assert_eq!(mid, expect["messageId"].as_str().unwrap(), "{id}");
                assert_eq!(
                    String::from_utf8(plain).unwrap(),
                    expect["plain"].as_str().unwrap(),
                    "{id}"
                );
            }
            (Err(e), "error") => assert_eq!(code_of(e), expect["code"].as_str().unwrap(), "{id}"),
            (got, want) => panic!("{id}: got {got:?}, want {want}"),
        }
    }
}

#[test]
fn seal_round_trip() {
    let c = corpus();
    for case in c.doc["sealed"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let message_id = case["messageId"].as_str().unwrap();
        let seal = &case["seal"];
        let names: Vec<&str> = seal["recipients"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let recipients: Vec<String> = names.iter().map(|n| c.recipients[*n].clone()).collect();
        let plain = seal["plain"].as_str().unwrap();
        let sealed = envelope::seal(message_id, plain.as_bytes(), &recipients).unwrap();
        let vector = &c.envelopes[id];
        assert_eq!(
            sealed[..envelope::HEADER_LEN],
            vector[..envelope::HEADER_LEN],
            "header of {id}"
        );
        for name in ["A", "B", "C"] {
            let got = envelope::open(&sealed, &c.identities[name]);
            if names.contains(&name) {
                let (mid, bytes) = got.unwrap_or_else(|e| panic!("{id}/{name}: {e:?}"));
                assert_eq!(mid, message_id);
                assert_eq!(String::from_utf8(bytes).unwrap(), plain, "{id}/{name}");
            } else {
                assert_eq!(got.unwrap_err(), OpenError::WrongKey, "{id}/{name}");
            }
        }
    }
}

#[test]
fn sealing_refuses_bad_keys_and_big_messages() {
    let c = corpus();
    let a = c.recipients["A"].clone();
    assert!(
        envelope::seal(
            "01KCFX3Z8Q7W2N4R6T8V0Y2B4D",
            b"{}",
            &["age1nope".to_owned()]
        )
        .is_err()
    );
    assert!(
        envelope::seal(
            "01KCFX3Z8Q7W2N4R6T8V0Y2B4D",
            &vec![b'x'; envelope::MAX_PLAINTEXT + 1],
            &[a]
        )
        .is_err()
    );
    assert!(!envelope::recipient_is_valid(
        "AGE-SECRET-KEY-1R4Z4AZ8CZQM6PTHPWKZZ07VUVULRYPD49M4E2F59S05MY8KX6RRSFRSFHT"
    ));
    assert!(envelope::recipient_is_valid(&c.recipients["A"]));
}
