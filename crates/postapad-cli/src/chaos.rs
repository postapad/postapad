//! `postapad chaos-proxy`: seeded WebSocket fault-injection proxy for resume e2e tests.

use std::io::Write;
use std::process::ExitCode;

use postapad_chaos::{Profile, Proxy, ProxyConfig, Upstream};

pub const USAGE: &str = "       postapad chaos-proxy --listen <host:port> --upstream <ws://host[:port][/prefix]> [--seed N] [--profile <clean|standard|flaky> | --config <file.json>] [--log-messages]";

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    let (mut listen, mut upstream, mut seed) = (None, None, 1u64);
    let (mut profile, mut config, mut log_messages) = (None, None, false);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut value = |what: &str| it.next().cloned().ok_or(format!("{a} needs {what}"));
        match a.as_str() {
            "--listen" => listen = Some(value("an address")?),
            "--upstream" => upstream = Some(value("a ws:// URL")?),
            "--seed" => {
                seed = value("a number")?
                    .parse()
                    .map_err(|_| "--seed must be an unsigned integer")?;
            }
            "--profile" => profile = Some(value("a name")?),
            "--config" => config = Some(value("a file")?),
            "--log-messages" => log_messages = true,
            _ => return Err(format!("unexpected argument {a}\n{USAGE}")),
        }
    }
    let listen = listen.ok_or(format!("missing --listen\n{USAGE}"))?;
    let upstream = Upstream::parse(&upstream.ok_or(format!("missing --upstream\n{USAGE}"))?)?;
    let profile = match (profile, config) {
        (Some(_), Some(_)) => return Err("use --profile or --config, not both".into()),
        (None, Some(path)) => Profile::from_json(
            &std::fs::read_to_string(&path).map_err(|e| format!("cannot read {path}: {e}"))?,
        )?,
        (name, None) => {
            let name = name.unwrap_or_else(|| "standard".into());
            Profile::named(&name)
                .ok_or_else(|| format!("unknown profile {name} (clean, standard, flaky)"))?
        }
    };
    let name = profile.name.clone();
    let proxy = Proxy::bind(ProxyConfig {
        listen,
        upstream,
        seed,
        profile,
        log_messages,
    })
    .map_err(|e| format!("cannot listen: {e}"))?;
    let addr = proxy.local_addr().map_err(|e| e.to_string())?;
    // One machine-readable line so a test runner can learn the port; flushed before serving.
    println!("chaos-proxy listening on {addr} profile={name} seed={seed}");
    let _ = std::io::stdout().flush();
    proxy.serve().map_err(|e| e.to_string())?;
    Ok(ExitCode::SUCCESS)
}
