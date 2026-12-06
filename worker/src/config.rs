// Worker settings, all from the environment (systemd loads the relay's relay.env, so PORT and
// WORKER_KEY are shared with the relay). Nothing is written back.
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

#[derive(Clone, Debug)]
pub struct Config {
    /// The relay on this machine (http://127.0.0.1:<PORT>).
    pub relay_url: String,
    /// WORKER_KEY: lets the worker in as the server's own phone host (not a user's API key).
    pub api_key: String,
    pub name: String,
    pub machine_id: String,
    /// Unused here (LDPlayer folder on Windows); kept so shared code compiles unchanged.
    pub ldplayer_dir: String,
    /// scrcpy video: longest side (0 = native), bit rate, fps cap.
    pub max_size: u32,
    pub bit_rate: u32,
    pub max_fps: u32,
    /// WebSocket viewers: drop frames once this many bytes are waiting to be sent.
    pub max_buffered_kb: u32,
    /// Always "scrcpy" (no window to capture on a server).
    pub video_source: String,
    pub gpu_max_bit_rate: u32,
    /// Where phones keep their data, the image they run and the display every phone starts with.
    pub redroid_dir: String,
    pub redroid_image: String,
    pub redroid_width: u32,
    pub redroid_height: u32,
    pub redroid_dpi: u32,
    pub redroid_fps: u32,
    /// Optional docker limits per phone, e.g. "4" and "3g" (empty = none).
    pub redroid_cpus: String,
    pub redroid_memory: String,
}

fn env_str(name: &str, default: &str) -> String {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
}

fn env_u32(name: &str, default: u32) -> u32 {
    std::env::var(name).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(default)
}

impl Config {
    pub fn load() -> Self {
        let port = env_str("PORT", "8090");
        Self {
            relay_url: env_str("RELAY_URL", &format!("http://127.0.0.1:{port}")),
            api_key: env_str("WORKER_KEY", ""),
            name: "server".into(),
            machine_id: "server-worker".into(),
            ldplayer_dir: String::new(),
            max_size: env_u32("PHONE_MAX_SIZE", 0),
            bit_rate: env_u32("PHONE_BIT_RATE", 3_000_000),
            max_fps: env_u32("PHONE_MAX_FPS", 30),
            max_buffered_kb: 256,
            video_source: "scrcpy".into(),
            gpu_max_bit_rate: 20_000_000,
            redroid_dir: env_str("REDROID_DIR", "/var/lib/ldplayer-worker/phones"),
            // Android 11 draws with SwiftShader directly: about 45 % less CPU than 12+ (ANGLE).
            redroid_image: env_str("REDROID_IMAGE", "redroid/redroid:11.0.0-latest"),
            redroid_width: env_u32("REDROID_WIDTH", 540),
            redroid_height: env_u32("REDROID_HEIGHT", 960),
            redroid_dpi: env_u32("REDROID_DPI", 240),
            redroid_fps: env_u32("REDROID_FPS", 30),
            redroid_cpus: env_str("REDROID_CPUS", ""),
            redroid_memory: env_str("REDROID_MEMORY", ""),
        }
    }

    pub fn is_complete(&self) -> bool {
        !self.relay_url.trim().is_empty() && !self.api_key.trim().is_empty()
    }

    /// ws://host for the relay's WebSocket endpoints.
    pub fn ws_base(&self) -> String {
        let url = self.relay_url.trim().trim_end_matches('/');
        if let Some(rest) = url.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = url.strip_prefix("http://") {
            format!("ws://{rest}")
        } else if url.starts_with("ws://") || url.starts_with("wss://") {
            url.to_string()
        } else {
            format!("ws://{url}")
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    NeedsKey,
    Connecting,
    Connected,
    BadKey,
    Offline(String),
}

/// State shared by the relay connection and the stream actors.
pub struct Shared {
    pub config: Mutex<Config>,
    pub status: Mutex<Status>,
    /// Wakes the relay loop to reconnect (unused: settings come from the environment).
    pub reconnect: Notify,
    pub viewers: std::sync::atomic::AtomicUsize,
}

impl Shared {
    pub fn new(config: Config) -> Arc<Self> {
        Arc::new(Self {
            config: Mutex::new(config),
            status: Mutex::new(Status::Connecting),
            reconnect: Notify::new(),
            viewers: Default::default(),
        })
    }

    pub fn config(&self) -> Config {
        self.config.lock().unwrap().clone()
    }

    pub fn set_status(&self, s: Status) {
        *self.status.lock().unwrap() = s;
    }
}
