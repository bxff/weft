mod client;
mod geometry;
#[cfg(any(
    test,
    all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64"))
))]
mod idle;
mod process;
mod relay;

#[cfg(any(
    test,
    all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64"))
))]
mod capture;
#[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
mod device;
#[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
mod input;

use anyhow::Result;
use std::time::Duration;

fn main() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("start async runtime");
    let result = runtime.block_on(run(&std::env::args().skip(1).collect::<Vec<_>>()));
    // SSH ProxyCommand can finish while a background stdin reader is still blocked.
    runtime.shutdown_background();
    if let Err(error) = result {
        eprintln!("weft-tablet: {error:#}");
        std::process::exit(1);
    }
}

async fn run(args: &[String]) -> Result<()> {
    let (options, args) = client::Options::parse(args)?;
    let Some((command, args)) = args.split_first() else {
        print!("{}", client::HELP);
        return Ok(());
    };
    match command.as_str() {
        "help" => print!("{}", client::HELP),
        "version" => println!("{}", env!("CARGO_PKG_VERSION")),
        "reverse-client" | "reverse-listen" | "reverse-dial" => {
            relay::run(command, args).await?;
        }
        "capture"
        | "input"
        | "device-check"
        | "read-orientation"
        | "read-display-state"
        | "request-sleep"
        | "request-wake"
        | "native-export"
        | "watch-idle"
        | "hold-awake"
        | "hold-kernel-awake"
        | "release-kernel-awake"
        | "kernel-power-log" => {
            #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
            device::run(command, args).await?;
            #[cfg(not(all(
                target_os = "linux",
                any(target_arch = "arm", target_arch = "aarch64")
            )))]
            anyhow::bail!("this command requires a supported Linux ARM tablet");
        }
        _ => client::run(options, command, args).await?,
    }
    Ok(())
}

fn valid_destination(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with(['-', '@'])
        && !value.ends_with('@')
        && value.bytes().filter(|&b| b == b'@').count() <= 1
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.:@".contains(&b))
}

fn document_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn lease_id(value: &str) -> bool {
    value.strip_prefix("weft-tablet-").is_some_and(|id| {
        id.len() == 24
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn awake_duration(value: &str) -> Result<Duration> {
    let duration = humantime::parse_duration(value)?;
    anyhow::ensure!(
        (Duration::from_secs(1)..=Duration::from_secs(86_400)).contains(&duration),
        "use a wake-lock duration between 1s and 24h"
    );
    Ok(duration)
}
