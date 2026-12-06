#!/usr/bin/env bash
# Phones on this server: builds and installs ldplayer-worker, which runs Android (redroid) in Docker
# next to the relay. Any active user can then create phones on "Máy chủ" from the web page, within
# SERVER_PHONES_MAX / SERVER_PHONES_PER_USER / SERVER_PHONES_RUNNING_MAX (relay.env).
#
#   First install (as root, after deploy/install.sh):
#     bash /opt/ldplayer-remote-server/deploy/install-worker.sh
#   Later, ldplayer-relay-deploy rebuilds the worker by itself when worker/ changed.
#   Add --force to rebuild anyway.
#
# Needs: Docker, and a kernel with the binder driver (Ubuntu: linux-modules-extra-$(uname -r);
# OpenVZ / LXC VPSes cannot load it). No GPU needed: phones draw with SwiftShader on the CPU.
# The Rust build runs in the official rust Docker image, so no toolchain is installed on the host.
set -euo pipefail

APP_DIR=/opt/ldplayer-remote-server
ENV_FILE=$APP_DIR/relay.env
SERVICE=ldplayer-worker
RELAY_SERVICE=ldplayer-relay
BIN=/usr/local/bin/ldplayer-worker
CACHE_DIR=/var/cache/ldplayer-worker
STATE_DIR=/var/lib/ldplayer-worker
RUST_IMAGE=rust:1-bookworm
# Pinned: the worker speaks this exact scrcpy protocol version.
SCRCPY_VERSION=4.1
SCRCPY_SHA256=deacb991ed2509715160ffdc7907e47b4160eb30d1566217e9047fd5b8850cae

fail() { echo "LỖI: $*" >&2; exit 1; }
step() { echo "==> $*"; }

env_get() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 || true; }
env_set() {
  if grep -q "^$1=" "$ENV_FILE"; then sed -i "s#^$1=.*#$1=$2#" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi
}

check_requirements() {
  [ "$(id -u)" = 0 ] || fail "hãy chạy bằng root."
  [ -f "$ENV_FILE" ] || fail "chưa cài relay: chạy deploy/install.sh trước."
  command -v docker >/dev/null || fail "chưa có Docker (https://docs.docker.com/engine/install/)."
  docker info >/dev/null 2>&1 || fail "Docker không chạy (systemctl start docker)."
  local virt
  virt="$(systemd-detect-virt 2>/dev/null || true)"
  case "$virt" in openvz|lxc|lxc-libvirt) fail "VPS kiểu $virt không nạp được driver binder, cần VPS KVM hoặc máy thật." ;; esac
}

install_packages() {
  if ! command -v adb >/dev/null; then
    step "Cài adb"
    DEBIAN_FRONTEND=noninteractive apt-get install -y adb >/dev/null
  fi
  if ! modprobe -n binder_linux 2>/dev/null; then
    step "Cài module kernel cho binder"
    DEBIAN_FRONTEND=noninteractive apt-get install -y "linux-modules-extra-$(uname -r)" >/dev/null || true
  fi
  modprobe binder_linux devices=binder,hwbinder,vndbinder \
    || fail "không nạp được binder_linux (kernel $(uname -r)). Thử: apt install linux-modules-extra-$(uname -r), hoặc dùng kernel generic."
  # Load it again after a reboot.
  echo binder_linux > /etc/modules-load.d/ldplayer-worker.conf
  echo "options binder_linux devices=binder,hwbinder,vndbinder" > /etc/modprobe.d/ldplayer-worker.conf
}

fetch_scrcpy() {
  local target="$APP_DIR/vendor/scrcpy-server-v$SCRCPY_VERSION"
  if [ -f "$target" ] && echo "$SCRCPY_SHA256  $target" | sha256sum -c - >/dev/null 2>&1; then return 0; fi
  step "Tải scrcpy-server v$SCRCPY_VERSION"
  install -d "$APP_DIR/vendor"
  curl -fsSL -o "$target.tmp" "https://github.com/Genymobile/scrcpy/releases/download/v$SCRCPY_VERSION/scrcpy-server-v$SCRCPY_VERSION"
  echo "$SCRCPY_SHA256  $target.tmp" | sha256sum -c - >/dev/null || { rm -f "$target.tmp"; fail "scrcpy-server tải về sai SHA-256."; }
  mv "$target.tmp" "$target"
}

# Builds when the worker source (git tree of worker/) differs from the installed binary's.
build_worker() {
  local tree built=""
  tree="$(git -C "$APP_DIR" rev-parse HEAD:worker)"
  [ -f "$STATE_DIR/built-tree" ] && built="$(cat "$STATE_DIR/built-tree")"
  if [ "$FORCE" = 0 ] && [ -x "$BIN" ] && [ "$tree" = "$built" ]; then
    echo "worker đã là bản mới nhất (${tree:0:7})."
    return 1
  fi
  step "Build ldplayer-worker (Rust, trong Docker; lần đầu mất vài phút)"
  install -d "$CACHE_DIR" "$STATE_DIR"
  docker run --rm \
    -v "$APP_DIR:/src:ro" -v "$CACHE_DIR:/cache" \
    -e CARGO_HOME=/cache/cargo -e CARGO_TARGET_DIR=/cache/target \
    -w /src/worker "$RUST_IMAGE" cargo build --release --locked
  install -m 755 "$CACHE_DIR/target/release/ldplayer-worker" "$BIN"
  echo "$tree" > "$STATE_DIR/built-tree"
  return 0
}

ensure_env() {
  if [ -z "$(env_get WORKER_KEY)" ]; then
    env_set WORKER_KEY "$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
    RELAY_RESTART=1
  fi
}

pull_image() {
  local image
  image="$(env_get REDROID_IMAGE)"
  image="${image:-redroid/redroid:11.0.0-latest}"
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    step "Tải image $image"
    docker pull -q "$image" >/dev/null
  fi
}

install_service() {
  install -m 644 "$APP_DIR/deploy/$SERVICE.service" "/etc/systemd/system/$SERVICE.service"
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null
  systemctl restart "$SERVICE"
}

main() {
  FORCE=0
  local from_deploy=0
  for a in "$@"; do
    case "$a" in
      --force) FORCE=1 ;;
      --from-deploy) from_deploy=1 ;;
    esac
  done
  RELAY_RESTART=0
  check_requirements
  install_packages
  fetch_scrcpy
  ensure_env
  local rebuilt=0
  build_worker && rebuilt=1
  pull_image
  if [ "$RELAY_RESTART" = 1 ]; then
    step "Khởi động lại relay (WORKER_KEY mới)"
    systemctl restart "$RELAY_SERVICE"
  fi
  if [ "$rebuilt" = 1 ] || [ "$RELAY_RESTART" = 1 ] || ! systemctl is-active --quiet "$SERVICE" \
    || ! cmp -s "$APP_DIR/deploy/$SERVICE.service" "/etc/systemd/system/$SERVICE.service"; then
    step "Dịch vụ $SERVICE"
    install_service
  fi

  local i ok=0
  for i in $(seq 1 20); do
    if journalctl -u "$SERVICE" --since "-2min" --no-pager 2>/dev/null | grep -q "connected to relay"; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" = 1 ] || { [ "$from_deploy" = 1 ] && systemctl is-active --quiet "$SERVICE"; }; then
    echo "Worker đã nối vào relay. Trên web: Điện thoại → Tạo máy mới → Tạo trên: Máy chủ."
  else
    journalctl -u "$SERVICE" -n 20 --no-pager || true
    fail "worker chưa nối được vào relay (log ở trên)."
  fi
  echo "Giới hạn (relay.env, đổi xong: systemctl restart $RELAY_SERVICE): SERVER_PHONES_MAX=$(env_get SERVER_PHONES_MAX) SERVER_PHONES_PER_USER=$(env_get SERVER_PHONES_PER_USER) SERVER_PHONES_RUNNING_MAX=$(env_get SERVER_PHONES_RUNNING_MAX) (trống = 6 / 2 / 3)"
}

main "$@"
exit 0
