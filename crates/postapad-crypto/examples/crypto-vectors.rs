//! Writes the generated vectors to `fixtures/crypto/`:
//! `cargo run -p postapad-crypto --example crypto-vectors`. The cargo test
//! `generated_vectors_are_current` fails when the committed files are stale.

#[path = "../tests/support/vectors.rs"]
#[allow(dead_code)]
mod vectors;

use std::path::Path;

fn main() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/crypto");
    std::fs::create_dir_all(&dir).expect("create fixtures/crypto");
    for (name, text) in vectors::generate() {
        std::fs::write(dir.join(name), text).expect("write vector file");
        println!("wrote fixtures/crypto/{name}");
    }
}
