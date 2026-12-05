//! `postapad` command line tool. Only `--version` exists so far.
#![forbid(unsafe_code)]

/// Text printed for `postapad --version`.
fn version_line() -> String {
    format!("postapad {}", env!("CARGO_PKG_VERSION"))
}

fn main() {
    let arg = std::env::args().nth(1);
    match arg.as_deref() {
        Some("--version" | "-V") => println!("{}", version_line()),
        _ => {
            eprintln!("usage: postapad --version");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_line_has_name_and_version() {
        assert!(version_line().starts_with("postapad "));
    }
}
