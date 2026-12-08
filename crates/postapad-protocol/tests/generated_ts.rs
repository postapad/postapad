//! Drift check: the committed TypeScript in `packages/protocol/src/gen/` must equal what the Rust
//! types render. Set `POSTAPAD_PROTOCOL_GEN=write` (or run `npm run protocol:gen`) to rewrite it.

use std::fs;
use std::path::{Path, PathBuf};

fn gen_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/src/gen")
}

#[test]
fn generated_typescript_is_fresh() {
    let write = std::env::var("POSTAPAD_PROTOCOL_GEN").as_deref() == Ok("write");
    let dir = gen_dir();
    let files = postapad_protocol::typescript::render();
    let mut stale = Vec::new();
    for (name, contents) in &files {
        let path = dir.join(name);
        if write {
            fs::create_dir_all(&dir).unwrap();
            fs::write(&path, contents).unwrap();
        } else if fs::read_to_string(&path).ok().as_deref() != Some(contents.as_str()) {
            stale.push(*name);
        }
    }
    // No stray files: everything in gen/ is generated.
    let mut present: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    present.sort();
    let mut expected: Vec<String> = files.iter().map(|(n, _)| (*n).to_string()).collect();
    expected.sort();
    assert_eq!(
        present, expected,
        "packages/protocol/src/gen/ holds files the generator does not write"
    );
    assert!(
        stale.is_empty(),
        "generated TypeScript is stale: {stale:?}. Run `npm run protocol:gen` and commit the result."
    );
}
