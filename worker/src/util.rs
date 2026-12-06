use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Wall-clock milliseconds since the Unix epoch (what browsers get from `performance.timeOrigin + now()`).
pub fn epoch_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Monotonic milliseconds since the process started.
pub fn mono_ms() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

/// Windows needs CREATE_NO_WINDOW on child processes; nothing to do here.
pub fn no_window(_cmd: &mut tokio::process::Command) {}

/// encodeURIComponent equivalent.
pub fn uri_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Logs and the extracted scrcpy-server (systemd StateDirectory; WORKER_STATE_DIR overrides).
pub fn local_dir() -> PathBuf {
    std::env::var_os("WORKER_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/var/lib/ldplayer-worker"))
}
