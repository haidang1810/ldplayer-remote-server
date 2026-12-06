// ldplayer-worker: runs Android phones on this server (redroid containers in Docker) and streams
// them through the relay next to it. It connects to the relay's /agent endpoint with WORKER_KEY;
// the relay decides who owns which phone. Installed by deploy/install-worker.sh as a systemd
// service; settings come from the relay's relay.env (see config.rs).
mod config;
mod gpu;
mod hub;
mod ldplayer;
mod manage;
mod pacer;
mod relay;
mod rtc;
mod scrcpy;
mod util;

use std::sync::Arc;
use std::time::Duration;

use config::{Config, Shared};

fn main() {
    let _log_guard = init_logging();
    install_panic_hook();
    let _ = rustls::crypto::ring::default_provider().install_default();
    tracing::info!("ldplayer-worker {} starting", env!("CARGO_PKG_VERSION"));

    let cfg = Config::load();
    if !cfg.is_complete() {
        tracing::error!("WORKER_KEY is not set (deploy/install-worker.sh writes it to relay.env)");
        std::process::exit(2);
    }
    let shared = Shared::new(cfg);

    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().expect("tokio runtime");
    let hub = {
        let shared = shared.clone();
        rt.block_on(async move {
            let jar = scrcpy::extract_server(&util::local_dir()).expect("extract scrcpy-server");
            let ld = Arc::new(ldplayer::LdEnv::new(&shared.config().ldplayer_dir));
            hub::Hub::new(shared, ld, jar)
        })
    };
    rt.spawn(relay::run(shared.clone(), hub.clone()));

    rt.block_on(async {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    });
    tracing::info!("stopping (phones keep running)");
    hub.shutdown();
    // Give stream actors a moment to stop scrcpy sessions (kills adb shells).
    rt.shutdown_timeout(Duration::from_millis(800));
}

/// Daily files in <state>/logs (the relay's admin "log" command reads them) plus stderr (journald).
fn init_logging() -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::{fmt, prelude::*, EnvFilter};
    let dir = util::local_dir().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let filter = EnvFilter::try_from_env("WORKER_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let appender = tracing_appender::rolling::Builder::new()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("agent")
        .filename_suffix("log")
        .max_log_files(7)
        .build(&dir)
        .ok();
    let (file, guard) = match appender {
        Some(appender) => {
            let (writer, guard) = tracing_appender::non_blocking(appender);
            (Some(fmt::layer().with_ansi(false).with_writer(writer)), Some(guard))
        }
        None => (None, None),
    };
    tracing_subscriber::registry()
        .with(filter)
        .with(file)
        .with(fmt::layer().with_ansi(false).without_time().with_writer(std::io::stderr))
        .init();
    guard
}

/// Logs every panic with its location (a panic in one viewer's task ends that task only).
fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        tracing::error!("panic in thread {thread}: {info}");
        default(info);
    }));
}
