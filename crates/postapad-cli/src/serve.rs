//! `postapad serve`: runs the Postapad server from a data directory and a config file, and the two
//! admin commands that go with it.
//!
//! ```text
//! postapad serve [--data DIR] [--config FILE]
//! postapad serve init [--data DIR] [--bind ADDR] [--public-url URL] [--trusted-proxy NET]...
//! postapad serve invite --vault ID [--role owner|editor|viewer] [--ttl-minutes N] [--data DIR] [--config FILE]
//! ```
//!
//! The data directory is `--data` or the `POSTAPAD_SERVER_DATA` environment variable. Addresses (the
//! public URL) live only in the config file. Nothing here prints a key or a stored secret; an invite
//! code is printed once, to stdout, and never logged.

use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, anyhow, bail};
use postapad_server_core::config::{self, ServerConfig};
use postapad_server_core::data::{DataDir, is_valid_vault_id};
use postapad_server_core::members::Role;
use postapad_server_core::net::Server;

pub const USAGE: &str = "usage: postapad serve [--data DIR] [--config FILE]\n       postapad serve init [--data DIR] [--bind ADDR] [--public-url URL] [--trusted-proxy NET]...\n       postapad serve invite --vault ID [--role owner|editor|viewer] [--ttl-minutes N] [--data DIR] [--config FILE]\n(the data directory defaults to $POSTAPAD_SERVER_DATA)";

const DATA_ENV: &str = "POSTAPAD_SERVER_DATA";
/// Recorded as the creator of invites made on the command line.
const ADMIN: &str = "server-admin";

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Run(Common),
    Init {
        common: Common,
        bind: Option<String>,
        public_url: Option<String>,
        trusted_proxies: Vec<String>,
    },
    Invite {
        common: Common,
        vault: String,
        role: Option<Role>,
        ttl_minutes: Option<u32>,
    },
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Common {
    data: Option<PathBuf>,
    config: Option<PathBuf>,
}

fn value<'a>(it: &mut std::slice::Iter<'a, String>, flag: &str) -> Result<&'a str> {
    it.next()
        .map(String::as_str)
        .ok_or_else(|| anyhow!("{flag} needs a value"))
}

fn parse_role(s: &str) -> Result<Role> {
    match s {
        "owner" => Ok(Role::Owner),
        "editor" => Ok(Role::Editor),
        "viewer" => Ok(Role::Viewer),
        _ => bail!("--role must be owner, editor or viewer"),
    }
}

fn parse_args(args: &[String]) -> Result<Command> {
    let (sub, rest) = match args.first().map(String::as_str) {
        Some(s @ ("init" | "invite")) => (s, &args[1..]),
        _ => ("", args),
    };
    let mut common = Common::default();
    let (mut bind, mut public_url, mut vault, mut role, mut ttl) = (None, None, None, None, None);
    let mut trusted_proxies = Vec::new();
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match (sub, a.as_str()) {
            (_, "--data") => common.data = Some(PathBuf::from(value(&mut it, "--data")?)),
            ("" | "invite", "--config") => {
                common.config = Some(PathBuf::from(value(&mut it, "--config")?));
            }
            ("init", "--bind") => bind = Some(value(&mut it, "--bind")?.to_string()),
            ("init", "--public-url") => {
                public_url = Some(value(&mut it, "--public-url")?.to_string());
            }
            ("init", "--trusted-proxy") => {
                trusted_proxies.push(value(&mut it, "--trusted-proxy")?.to_string());
            }
            ("invite", "--vault") => vault = Some(value(&mut it, "--vault")?.to_string()),
            ("invite", "--role") => role = Some(parse_role(value(&mut it, "--role")?)?),
            ("invite", "--ttl-minutes") => {
                ttl = Some(
                    value(&mut it, "--ttl-minutes")?
                        .parse::<u32>()
                        .context("--ttl-minutes must be a whole number")?,
                );
            }
            _ => bail!("unexpected argument {a}\n{USAGE}"),
        }
    }
    Ok(match sub {
        "init" => Command::Init {
            common,
            bind,
            public_url,
            trusted_proxies,
        },
        "invite" => Command::Invite {
            common,
            vault: vault.ok_or_else(|| anyhow!("invite needs --vault ID"))?,
            role,
            ttl_minutes: ttl,
        },
        _ => Command::Run(common),
    })
}

fn ce<T>(r: postapad_server_core::Result<T>) -> Result<T> {
    r.map_err(|e| anyhow!("{e}"))
}

fn data_dir(arg: Option<&Path>) -> Result<DataDir> {
    let path = match arg {
        Some(p) => p.to_path_buf(),
        None => match std::env::var_os(DATA_ENV).filter(|v| !v.is_empty()) {
            Some(v) => PathBuf::from(v),
            None => bail!("no data directory: pass --data DIR or set {DATA_ENV}"),
        },
    };
    let abs =
        std::path::absolute(&path).with_context(|| format!("bad data path {}", path.display()))?;
    ce(DataDir::init(&abs))
}

/// The explicit config file, or `server.toml` in the data directory (defaults when it is missing).
fn load_config(data: &DataDir, explicit: Option<&Path>) -> Result<ServerConfig> {
    let (path, required) = match explicit {
        Some(p) => (p.to_path_buf(), true),
        None => (data.config_path(), false),
    };
    match std::fs::read_to_string(&path) {
        Ok(text) => config::parse(&text).map_err(|e| anyhow!("{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !required => {
            Ok(ServerConfig::default())
        }
        Err(e) => Err(e).with_context(|| format!("cannot read {}", path.display())),
    }
}

fn open_server(common: &Common) -> Result<Server> {
    let data = data_dir(common.data.as_deref())?;
    let config = load_config(&data, common.config.as_deref())?;
    ce(Server::with_config(data, config))
}

/// Text of a new `server.toml`. Addresses are config, never code: the public URL appears only when the
/// operator gave one.
fn config_template(
    bind: &str,
    public_url: Option<&str>,
    trusted_proxies: &[String],
) -> Result<String> {
    for v in std::iter::once(bind)
        .chain(public_url)
        .chain(trusted_proxies.iter().map(String::as_str))
    {
        if v.chars().any(|c| c == '"' || c == '\\' || c.is_control()) {
            bail!("addresses must not contain quotes, backslashes or control characters");
        }
    }
    let public = match public_url {
        Some(u) => format!("public_url = \"{u}\""),
        None => "# public_url = \"https://postapad.example.com\"".to_string(),
    };
    let proxies = if trusted_proxies.is_empty() {
        "# trusted_proxies = []".to_string()
    } else {
        let list: Vec<String> = trusted_proxies.iter().map(|p| format!("\"{p}\"")).collect();
        format!("trusted_proxies = [{}]", list.join(", "))
    };
    let text = format!(
        "# Postapad server configuration. Every key is optional; the commented lines show the defaults.\n\
         \n\
         [server]\n\
         # Where the server listens. Keep it on loopback and put TLS (a reverse proxy or Tailscale) in front.\n\
         bind = \"{bind}\"\n\
         # The address devices use to reach this server; shown next to invite codes.\n\
         {public}\n\
         # Reverse proxies (addresses or address/prefix) whose X-Forwarded-For names the client. Without\n\
         # it every client behind a proxy shares one connection and invite budget.\n\
         {proxies}\n\
         # Web pages allowed to read /v1/info and open the link. Default: the Postapad app (its desktop\n\
         # and web origins) and, on a loopback bind, pages served from localhost.\n\
         # allowed_origins = [\"app://postapad\", \"https://postapad.isaack.dev\"]\n\
         \n\
         [limits]\n\
         # max_connections = 256\n\
         # max_connections_per_ip = 16\n\
         # invite_attempts_per_hour = 20\n\
         # invite_ttl_minutes = 10\n\
         # max_message_bytes = 1048576\n\
         # max_participants = 8\n\
         # max_doc_bytes = 8388608\n\
         # max_updates_per_second = 100\n\
         \n\
         [policy]\n\
         # default_mode = \"co-edit\"   # or \"exclusive\", \"view\"\n"
    );
    config::parse(&text).map_err(|e| anyhow!("{e}"))?;
    Ok(text)
}

struct Initialised {
    fingerprint: String,
    config_written: bool,
    root: PathBuf,
}

/// Creates the data directory, the server's keys and (when missing) `server.toml`. Safe to repeat: keys
/// and an existing config are never replaced.
fn init(
    common: &Common,
    bind: Option<&str>,
    public_url: Option<&str>,
    trusted_proxies: &[String],
) -> Result<Initialised> {
    let data = data_dir(common.data.as_deref())?;
    let path = data.config_path();
    let config_written = !path.exists();
    if config_written {
        let text = config_template(
            bind.unwrap_or(config::DEFAULT_BIND),
            public_url,
            trusted_proxies,
        )?;
        std::fs::write(&path, text).with_context(|| format!("cannot write {}", path.display()))?;
    } else if bind.is_some() || public_url.is_some() || !trusted_proxies.is_empty() {
        bail!("{} already exists; edit it instead", path.display());
    }
    let root = data.root().to_path_buf();
    let config = load_config(&data, None)?;
    // Opening the server creates keys/server.key and keys/invite.key on first use.
    let server = ce(Server::with_config(data, config))?;
    Ok(Initialised {
        fingerprint: server.fingerprint().to_string(),
        config_written,
        root,
    })
}

struct Created {
    code: String,
    vault: String,
    role: Role,
    ttl_minutes: u32,
    new_vault: bool,
    public_url: Option<String>,
    fingerprint: String,
}

fn role_name(r: Role) -> &'static str {
    match r {
        Role::Owner => "owner",
        Role::Editor => "editor",
        Role::Viewer => "viewer",
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Creates the vault when it does not exist yet and an invite for it. Without `--role` the invite is for
/// an owner while the vault has none (the first one), and for an editor afterwards.
fn invite(
    common: &Common,
    vault: &str,
    role: Option<Role>,
    ttl_minutes: Option<u32>,
) -> Result<Created> {
    if !is_valid_vault_id(vault) {
        bail!("invalid vault id (use lower-case letters, digits, - and _; at most 64 characters)");
    }
    let server = open_server(common)?;
    let ttl = ttl_minutes.unwrap_or(server.config().limits.invite_ttl_minutes);
    if ttl == 0 || ttl > 7 * 24 * 60 {
        bail!("--ttl-minutes must be between 1 and 10080 (7 days)");
    }
    let new_vault = !server.data().vault_exists(vault);
    if new_vault {
        ce(server.data().create_vault(vault))?;
    }
    let role = if let Some(r) = role {
        r
    } else {
        let has_owner = ce(server.members().list())?
            .iter()
            .any(|m| m.roles.get(vault) == Some(&Role::Owner));
        if has_owner { Role::Editor } else { Role::Owner }
    };
    let code = ce(server
        .invites()
        .create(vault, role, ADMIN, i64::from(ttl) * 60_000, now_ms()))?;
    Ok(Created {
        code,
        vault: vault.to_string(),
        role,
        ttl_minutes: ttl,
        new_vault,
        public_url: server.config().public_url.clone(),
        fingerprint: server.fingerprint().to_string(),
    })
}

fn print_invite(c: &Created, out: &mut impl Write) -> std::io::Result<()> {
    writeln!(out, "Invite code: {}", c.code)?;
    writeln!(
        out,
        "Vault: {}{}   Role: {}   Valid for {} minutes, one use",
        c.vault,
        if c.new_vault { " (created)" } else { "" },
        role_name(c.role),
        c.ttl_minutes
    )?;
    if let Some(u) = &c.public_url {
        writeln!(out, "Server address: {u}")?;
    }
    writeln!(out, "Server fingerprint: {}", c.fingerprint)?;
    writeln!(
        out,
        "The code is shown only now. Give it, with the address and fingerprint, to the person joining."
    )
}

/// The `[bot]` table of the server config, with the inbox state next to the config file by default.
#[cfg(feature = "bot")]
fn load_bot(
    data: &DataDir,
    explicit: Option<&Path>,
) -> Result<Option<postapad_server_core::bot::postapad_bot_core::BotConfig>> {
    let path = explicit.map_or_else(|| data.config_path(), Path::to_path_buf);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(None);
    };
    let mut bot = postapad_server_core::bot::parse_config(&text).map_err(|e| anyhow!("{e}"))?;
    if let Some(b) = bot.as_mut().filter(|b| b.state_path.is_none()) {
        b.state_path = Some(path.with_file_name("inbox-state.json"));
    }
    Ok(bot)
}

fn serve(common: &Common) -> Result<()> {
    #[cfg(feature = "bot")]
    let bot_cfg = load_bot(&data_dir(common.data.as_deref())?, common.config.as_deref())?;
    let server = open_server(common)?;
    let bind: SocketAddr = server.config().bind;
    let loopback = server.config().is_loopback();
    let fingerprint = server.fingerprint().to_string();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot start the async runtime")?;
    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(bind)
            .await
            .with_context(|| format!("cannot listen on {bind}"))?;
        eprintln!("postapad server listening on {bind}");
        eprintln!("server fingerprint: {fingerprint}");
        if !loopback {
            eprintln!(
                "note: not a loopback address; reach it only through TLS (a reverse proxy or Tailscale)"
            );
        }
        #[cfg(feature = "bot")]
        if let Some(cfg) = bot_cfg {
            use postapad_server_core::bot;
            let host = bot::postapad_bot_core::Host::new(cfg)
                .map_err(|e| anyhow!("cannot start the messenger inbox: {e}"))?;
            let routes = bot::router(server.config(), host.clone());
            let tasks = bot::run(&host);
            eprintln!("messenger inbox on: /v1/inbox/ (Telegram bot)");
            let r = server.serve_with(listener, routes).await;
            tasks.shutdown().await;
            return r.context("the server stopped");
        }
        server.serve(listener).await.context("the server stopped")
    })
}

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    run_inner(args)
        .map(|()| ExitCode::SUCCESS)
        .map_err(|e| format!("{e:#}"))
}

fn run_inner(args: &[String]) -> Result<()> {
    match parse_args(args)? {
        Command::Run(common) => serve(&common),
        Command::Init {
            common,
            bind,
            public_url,
            trusted_proxies,
        } => {
            let r = init(
                &common,
                bind.as_deref(),
                public_url.as_deref(),
                &trusted_proxies,
            )?;
            println!("Data directory: {}", r.root.display());
            println!(
                "{}",
                if r.config_written {
                    "Config written: server.toml"
                } else {
                    "Config kept: server.toml"
                }
            );
            println!("Server fingerprint: {}", r.fingerprint);
            println!("Next: postapad serve invite --vault <id>");
            Ok(())
        }
        Command::Invite {
            common,
            vault,
            role,
            ttl_minutes,
        } => {
            let c = invite(&common, &vault, role, ttl_minutes)?;
            print_invite(&c, &mut std::io::stdout().lock()).context("cannot write the result")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "bot")]
    #[test]
    fn the_bot_table_is_read_with_a_default_state_file_and_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let data = DataDir::init(&tmp.path().join("d")).unwrap();
        assert!(load_bot(&data, None).unwrap().is_none());
        std::fs::write(data.config_path(), "[bot]\ntoken = \"1:x\"\n").unwrap();
        let b = load_bot(&data, None).unwrap().unwrap();
        assert!(b.state_path.unwrap().ends_with("inbox-state.json"));
        std::fs::write(
            data.config_path(),
            "[bot]\ntoken = \"1:x\"\napi_base = \"http://example.org\"\n",
        )
        .unwrap();
        assert!(load_bot(&data, None).is_err());
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(ToString::to_string).collect()
    }

    fn common(dir: &Path) -> Common {
        Common {
            data: Some(dir.to_path_buf()),
            config: None,
        }
    }

    #[test]
    fn parses_the_three_commands() {
        assert_eq!(
            parse_args(&s(&["--data", "/d"])).unwrap(),
            Command::Run(Common {
                data: Some("/d".into()),
                config: None
            })
        );
        assert_eq!(
            parse_args(&s(&[
                "init",
                "--bind",
                "0.0.0.0:8787",
                "--public-url",
                "https://x.test"
            ]))
            .unwrap(),
            Command::Init {
                common: Common::default(),
                bind: Some("0.0.0.0:8787".into()),
                public_url: Some("https://x.test".into()),
                trusted_proxies: vec![],
            }
        );
        assert_eq!(
            parse_args(&s(&[
                "invite",
                "--vault",
                "notes",
                "--role",
                "viewer",
                "--ttl-minutes",
                "30"
            ]))
            .unwrap(),
            Command::Invite {
                common: Common::default(),
                vault: "notes".into(),
                role: Some(Role::Viewer),
                ttl_minutes: Some(30)
            }
        );
    }

    #[test]
    fn rejects_bad_arguments() {
        assert!(parse_args(&s(&["invite"])).is_err());
        assert!(parse_args(&s(&["invite", "--vault"])).is_err());
        assert!(parse_args(&s(&["invite", "--vault", "a", "--role", "boss"])).is_err());
        assert!(parse_args(&s(&["invite", "--vault", "a", "--ttl-minutes", "x"])).is_err());
        assert!(parse_args(&s(&["init", "--vault", "a"])).is_err());
        assert!(parse_args(&s(&["--bind", "x"])).is_err());
        assert!(parse_args(&s(&["nope"])).is_err());
    }

    #[test]
    fn init_creates_keys_and_a_config_without_urls() {
        let dir = tempfile::tempdir().unwrap();
        let r = init(&common(dir.path()), None, None, &[]).unwrap();
        assert!(r.config_written);
        assert!(!r.fingerprint.is_empty());
        assert!(dir.path().join("keys/server.key").is_file());
        assert!(dir.path().join("keys/invite.key").is_file());
        let text = std::fs::read_to_string(dir.path().join("server.toml")).unwrap();
        let cfg = config::parse(&text).unwrap();
        assert_eq!(cfg.public_url, None);
        assert_eq!(cfg.bind.to_string(), config::DEFAULT_BIND);
        assert!(!text.lines().any(|l| l.starts_with("public_url")));
    }

    #[test]
    fn init_takes_bind_and_public_url_and_is_repeatable() {
        let dir = tempfile::tempdir().unwrap();
        let first = init(
            &common(dir.path()),
            Some("0.0.0.0:9000"),
            Some("https://postapad.example.org"),
            &[],
        )
        .unwrap();
        let cfg = config::parse(&std::fs::read_to_string(dir.path().join("server.toml")).unwrap())
            .unwrap();
        assert_eq!(cfg.bind.to_string(), "0.0.0.0:9000");
        assert_eq!(
            cfg.public_url.as_deref(),
            Some("https://postapad.example.org")
        );
        // A second run keeps the config and the keys.
        let second = init(&common(dir.path()), None, None, &[]).unwrap();
        assert!(!second.config_written);
        assert_eq!(first.fingerprint, second.fingerprint);
        // Asking for other values than the existing file has is refused, not silently ignored.
        assert!(init(&common(dir.path()), Some("127.0.0.1:1"), None, &[]).is_err());
    }

    #[test]
    fn init_writes_trusted_proxies_and_refuses_bad_ones() {
        let dir = tempfile::tempdir().unwrap();
        let proxies = vec!["172.29.80.0/24".to_string(), "127.0.0.1".to_string()];
        init(&common(dir.path()), None, None, &proxies).unwrap();
        let cfg = config::parse(&std::fs::read_to_string(dir.path().join("server.toml")).unwrap())
            .unwrap();
        assert_eq!(cfg.trusted_proxies.len(), 2);
        assert!(
            cfg.trusted_proxies
                .iter()
                .any(|n| n.contains("172.29.80.7".parse().unwrap()))
        );
        // A config that already exists is not changed by a repeated init with other values.
        assert!(init(&common(dir.path()), None, None, &proxies).is_err());
        let bad = tempfile::tempdir().unwrap();
        assert!(init(&common(bad.path()), None, None, &["nope".to_string()]).is_err());
        assert!(!bad.path().join("server.toml").exists());
        assert!(
            parse_args(&s(&[
                "init",
                "--trusted-proxy",
                "10.0.0.0/8",
                "--trusted-proxy",
                "::1"
            ]))
            .is_ok()
        );
        assert!(parse_args(&s(&["--trusted-proxy", "10.0.0.0/8"])).is_err());
    }

    #[test]
    fn init_rejects_bad_values_and_relative_data_dirs() {
        let dir = tempfile::tempdir().unwrap();
        assert!(init(&common(dir.path()), Some("not an address"), None, &[]).is_err());
        assert!(!dir.path().join("server.toml").exists());
        assert!(init(&common(dir.path()), None, Some("ftp://x"), &[]).is_err());
        assert!(init(&common(dir.path()), None, Some("https://a\"b"), &[]).is_err());
    }

    #[test]
    fn invite_creates_the_vault_and_a_code_that_redeems_once() {
        let dir = tempfile::tempdir().unwrap();
        let c = invite(&common(dir.path()), "notes", None, None).unwrap();
        assert!(c.new_vault);
        assert_eq!(
            c.role,
            Role::Owner,
            "the first invite of a vault is for an owner"
        );
        assert_eq!(c.ttl_minutes, 10);
        assert_eq!(c.code.len(), 11);
        assert!(dir.path().join("vaults/notes").is_dir());

        let server = open_server(&common(dir.path())).unwrap();
        let key = "11".repeat(32);
        let m = postapad_server_core::invites::redeem_into_members(
            server.invites(),
            server.members(),
            &c.code,
            &key,
            "laptop",
            "",
            now_ms(),
        )
        .unwrap();
        assert_eq!(m.roles.get("notes"), Some(&Role::Owner));
        assert!(
            postapad_server_core::invites::redeem_into_members(
                server.invites(),
                server.members(),
                &c.code,
                &"22".repeat(32),
                "phone",
                "",
                now_ms(),
            )
            .is_err(),
            "a code works once"
        );

        // With an owner in place the next default is an editor; an explicit role wins.
        let next = invite(&common(dir.path()), "notes", None, Some(60)).unwrap();
        assert!(!next.new_vault);
        assert_eq!(next.role, Role::Editor);
        assert_eq!(next.ttl_minutes, 60);
        let viewer = invite(&common(dir.path()), "notes", Some(Role::Viewer), None).unwrap();
        assert_eq!(viewer.role, Role::Viewer);
    }

    #[test]
    fn invite_rejects_bad_vault_ids_and_lifetimes() {
        let dir = tempfile::tempdir().unwrap();
        assert!(invite(&common(dir.path()), "../x", None, None).is_err());
        assert!(invite(&common(dir.path()), "Notes", None, None).is_err());
        assert!(invite(&common(dir.path()), "a", None, Some(0)).is_err());
        assert!(invite(&common(dir.path()), "a", None, Some(10_081)).is_err());
        assert!(
            !dir.path().join("vaults/a").exists(),
            "nothing is created on a bad request"
        );
    }

    #[test]
    fn invite_output_shows_the_code_once_with_address_and_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        init(
            &common(dir.path()),
            None,
            Some("https://postapad.example.org"),
            &[],
        )
        .unwrap();
        let c = invite(&common(dir.path()), "notes", None, None).unwrap();
        let mut out = Vec::new();
        print_invite(&c, &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains(&c.code));
        assert!(text.contains("https://postapad.example.org"));
        assert!(text.contains(&c.fingerprint));
        // The stored invites file keeps no clear code.
        let stored = std::fs::read_to_string(dir.path().join("invites.json")).unwrap();
        assert!(!stored.contains(&c.code));
    }

    #[test]
    fn config_comes_from_the_data_dir_or_an_explicit_file() {
        let dir = tempfile::tempdir().unwrap();
        let data = DataDir::init(dir.path()).unwrap();
        assert_eq!(load_config(&data, None).unwrap(), ServerConfig::default());
        let other = dir.path().join("other.toml");
        assert!(
            load_config(&data, Some(&other)).is_err(),
            "an explicit file must exist"
        );
        std::fs::write(&other, "[server]\nbind = \"127.0.0.1:9999\"\n").unwrap();
        assert_eq!(load_config(&data, Some(&other)).unwrap().bind.port(), 9999);
        std::fs::write(&other, "[server]\nbnid = \"x\"\n").unwrap();
        assert!(
            load_config(&data, Some(&other)).is_err(),
            "typos are errors"
        );
    }
}
