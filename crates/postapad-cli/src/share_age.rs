//! `postapad share encrypt|decrypt`, and the key options that `share open` and `share verify`
//! take for an encrypted bundle (`docs/SHARE.md`, "Encrypted bundles").
//!
//! Passphrases and identities are read from files (`-` is standard input), never from the
//! command line, where other users of the machine could see them.

use std::io::Read;
use std::process::ExitCode;

use postapad_core::share::{
    AGE_SCRYPT_WRITE_LOG_N, ShareAgeError, ShareAgeHeader, ShareAgeKeys, ShareAgeLock,
    decrypt_share_bundle, encrypt_share_bundle, inspect_share_age, sha256_hex,
};
use serde_json::{Value, json};

pub const USAGE: &str = "       postapad share encrypt <bundle.zip> -o <out.zip.age> (--passphrase-file <file|-> [--work-factor <n>] | -r <recipient>... | -R <recipients file>...)
       postapad share decrypt [--json] [-o <out.zip>] (--passphrase-file <file|-> | -i <identity file>...) <bundle.zip.age>
       open and verify take --passphrase-file and -i for an encrypted bundle too";

/// Exit code when the whole file is refused (the same as `share open`).
const REFUSED: u8 = 3;

/// Key options of `decrypt`, `open` and `verify`.
#[derive(Default)]
pub struct KeyArgs {
    passphrase_file: Option<String>,
    identity_files: Vec<String>,
}

/// Keys read from the files the options name.
pub struct LoadedKeys {
    passphrase: Option<String>,
    identities: Vec<String>,
}

impl LoadedKeys {
    pub fn keys(&self) -> ShareAgeKeys<'_> {
        ShareAgeKeys {
            passphrase: self.passphrase.as_deref(),
            identities: &self.identities,
        }
    }
}

impl KeyArgs {
    /// Takes `arg` (and its value from `it`) when it is a key option; `Ok(false)` otherwise.
    pub fn take<'a>(
        &mut self,
        arg: &str,
        it: &mut impl Iterator<Item = &'a String>,
    ) -> Result<bool, String> {
        let mut value = |name: &str| {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg {
            "--passphrase-file" => self.passphrase_file = Some(value(arg)?),
            "-i" | "--identity" => self.identity_files.push(value(arg)?),
            _ => return Ok(false),
        }
        Ok(true)
    }

    pub fn load(&self) -> Result<LoadedKeys, String> {
        let passphrase = self
            .passphrase_file
            .as_deref()
            .map(read_passphrase)
            .transpose()?;
        let mut identities = Vec::new();
        for f in &self.identity_files {
            identities.extend(key_lines(&read_text(f)?));
        }
        Ok(LoadedKeys {
            passphrase,
            identities,
        })
    }
}

fn read_text(path: &str) -> Result<String, String> {
    let bytes = if path == "-" {
        let mut b = Vec::new();
        std::io::stdin()
            .read_to_end(&mut b)
            .map_err(|e| format!("cannot read standard input: {e}"))?;
        b
    } else {
        std::fs::read(path).map_err(|e| format!("cannot read {path}: {e}"))?
    };
    String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8 text"))
}

/// The passphrase is the file's text without one final line ending; it is used byte for byte
/// (no Unicode normalization, as `age -p` does).
fn read_passphrase(path: &str) -> Result<String, String> {
    let text = read_text(path)?;
    let p = text
        .strip_suffix("\r\n")
        .or_else(|| text.strip_suffix('\n'))
        .unwrap_or(&text);
    if p.contains(['\n', '\r']) {
        return Err(format!("{path}: a passphrase file holds one line"));
    }
    Ok(p.to_owned())
}

/// Keys in an identity or recipients file: one per line; blank lines and `#` comments skipped.
fn key_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_owned)
        .collect()
}

pub fn header_json(h: &ShareAgeHeader) -> Value {
    match h {
        ShareAgeHeader::Passphrase { log_n } => json!({ "kind": "passphrase", "logN": log_n }),
        ShareAgeHeader::Recipients { stanza_types } => {
            json!({ "kind": "recipients", "stanzaTypes": stanza_types })
        }
    }
}

pub fn refused_json(e: &ShareAgeError) -> Value {
    json!({ "status": "invalid", "encrypted": true, "error": e.code.as_str(), "message": e.message })
}

pub fn encrypt(args: &[String]) -> Result<ExitCode, String> {
    let mut input = None;
    let mut out = None;
    let mut passphrase_file = None;
    let mut work_factor = AGE_SCRYPT_WRITE_LOG_N;
    let mut recipients = Vec::new();
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        let mut value = |name: &str| {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg.as_str() {
            "-o" | "--out" => out = Some(value("-o")?),
            "--passphrase-file" => passphrase_file = Some(value(arg)?),
            "--work-factor" => {
                work_factor = value(arg)?
                    .parse()
                    .map_err(|_| "--work-factor needs a number from 1 to 20".to_string())?;
            }
            "-r" | "--recipient" => recipients.push(value(arg)?),
            "-R" | "--recipients-file" => recipients.extend(key_lines(&read_text(&value(arg)?)?)),
            s if !s.starts_with('-') && input.is_none() => input = Some(s.to_owned()),
            s => return Err(format!("unexpected argument {s}\n{USAGE}")),
        }
    }
    let (Some(input), Some(out)) = (input, out) else {
        return Err(USAGE.trim_start().into());
    };
    let passphrase = passphrase_file
        .as_deref()
        .map(read_passphrase)
        .transpose()?;
    let lock = match (&passphrase, recipients.is_empty()) {
        (Some(p), true) => ShareAgeLock::Passphrase {
            passphrase: p,
            work_factor,
        },
        (None, false) => ShareAgeLock::Recipients(&recipients),
        _ => {
            return Err(format!(
                "give either --passphrase-file or recipients (-r, -R), not both\n{USAGE}"
            ));
        }
    };
    let plain = std::fs::read(&input).map_err(|e| format!("cannot read {input}: {e}"))?;
    let sealed = encrypt_share_bundle(&plain, lock).map_err(|e| e.to_string())?;
    std::fs::write(&out, &sealed).map_err(|e| format!("cannot write {out}: {e}"))?;
    eprintln!("wrote {out} ({} bytes)", sealed.len());
    Ok(ExitCode::SUCCESS)
}

pub fn decrypt(args: &[String]) -> Result<ExitCode, String> {
    let mut json_out = false;
    let mut out = None;
    let mut keys = KeyArgs::default();
    let mut file = None;
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        if keys.take(arg, &mut it)? {
            continue;
        }
        match arg.as_str() {
            "--json" => json_out = true,
            "-o" | "--out" => out = Some(it.next().ok_or("-o needs a path")?.clone()),
            s if !s.starts_with('-') && file.is_none() => file = Some(s.to_owned()),
            s => return Err(format!("unexpected argument {s}\n{USAGE}")),
        }
    }
    let file = file.ok_or_else(|| USAGE.trim_start().to_string())?;
    let loaded = keys.load()?;
    let bytes = std::fs::read(&file).map_err(|e| format!("cannot read {file}: {e}"))?;
    let header = inspect_share_age(&bytes);
    match decrypt_share_bundle(&bytes, loaded.keys()) {
        Ok(plain) => {
            if let Some(o) = &out {
                std::fs::write(o, &plain).map_err(|e| format!("cannot write {o}: {e}"))?;
            }
            if json_out {
                let h = header.as_ref().map(header_json).unwrap_or(Value::Null);
                println!(
                    "{}",
                    json!({ "status": "ok", "header": h, "size": plain.len(), "sha256": sha256_hex(&plain) })
                );
            } else {
                println!("decrypted: {} bytes", plain.len());
            }
            Ok(ExitCode::SUCCESS)
        }
        Err(e) => {
            if json_out {
                let mut v = refused_json(&e);
                if let Ok(h) = &header {
                    v["header"] = header_json(h);
                }
                println!("{v}");
            } else {
                println!("refused ({}): {}", e.code.as_str(), e.message);
            }
            Ok(ExitCode::from(REFUSED))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_files() {
        assert_eq!(
            key_lines("# created: x\n\n  AGE-SECRET-KEY-1ABC \r\nage1xyz\n"),
            ["AGE-SECRET-KEY-1ABC", "age1xyz"]
        );
    }

    #[test]
    fn key_args() {
        let args: Vec<String> = ["--passphrase-file", "p.txt", "-i", "a.txt", "--json"]
            .iter()
            .map(ToString::to_string)
            .collect();
        let mut k = KeyArgs::default();
        let mut it = args.iter();
        let mut rest = Vec::new();
        while let Some(a) = it.next() {
            if !k.take(a, &mut it).unwrap() {
                rest.push(a.clone());
            }
        }
        assert_eq!(k.passphrase_file.as_deref(), Some("p.txt"));
        assert_eq!(k.identity_files, ["a.txt"]);
        assert_eq!(rest, ["--json"]);
    }
}
