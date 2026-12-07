# LDPlayer Remote: server (relay)

Phần chạy trên **VPS**: phục vụ trang web điều khiển, quản lý tài khoản và API key, và nối trình duyệt với
PC chạy LDPlayer. PC chạy [ldplayer-remote-client](https://github.com/haidang1810/ldplayer-remote-client)
(agent) **tự kết nối ra** server này, nên PC không cần mở port.

```
[Trình duyệt]──https──▶[nginx + certbot]──▶[relay 127.0.0.1:8090]◀──wss──[PC: agent]──adb──▶[LDPlayer]
```

Với mỗi người xem, agent mở thêm một kết nối "channel" riêng tới server, rồi server nối hai đầu với nhau.
Có cơ chế backpressure: người xem chậm thì server ngừng đọc từ agent, và agent tự bỏ frame.

## Cài đặt

Yêu cầu: VPS Debian/Ubuntu đã có **Node.js 22.5+**, **nginx**, **certbot**, git, và một tên miền trỏ A record về VPS.
Chạy bằng root:

```bash
curl -fsSLo install.sh https://raw.githubusercontent.com/haidang1810/ldplayer-remote-server/main/deploy/install.sh
bash install.sh ldlink.example.com          # thêm port làm tham số thứ 2 nếu 8090 đã bị dùng
```

Script sẽ:
- clone repo vào `/opt/ldplayer-remote-server` và chạy dưới user `ldremote`;
- hỏi mật khẩu web ở lần cài đầu;
- tạo dịch vụ systemd `ldplayer-relay` (chỉ nghe ở `127.0.0.1`);
- tạo site nginx (`deploy/nginx.conf`, có hỗ trợ WebSocket) và xin chứng chỉ HTTPS bằng `certbot --nginx`.

Script cũng cài **coturn** (TURN server) để WebRTC vẫn chạy khi điện thoại và PC không nối thẳng được (thường gặp với 4G).

Script **không** đụng tới firewall. Bạn tự mở:
- `80/tcp`, `443/tcp` cho nginx;
- `3478/tcp`, `3478/udp` và `49160-49300/udp` cho TURN.

Port của relay (8090) không cần mở.

Cập nhật code: chạy `ldplayer-relay-deploy`. Lệnh này giữ nguyên mật khẩu, domain và port; sao lưu `relay.env` vào `/var/backups/ldplayer-relay/`; tự quay về bản cũ nếu bản mới không khởi động được. Thêm `--force` để cài lại kể cả khi code không đổi.
Xem log: `journalctl -u ldplayer-relay -f`

## Tài khoản

- Lần cài đầu, script hỏi tên và mật khẩu admin. Admin **chỉ** tạo được từ shell (`ldplayer-relay-admin admin <tên>`), không ai tự lên admin qua web được. Người khác tự đăng ký trên trang web, tài khoản ở trạng thái **chờ duyệt** cho tới khi admin bấm *Duyệt* trong trang **Tài khoản** (biểu tượng người ở góc trên).
- Mỗi người tạo **API key** trong trang Tài khoản rồi nhập vào agent trên PC. Một key dùng được cho nhiều PC: mỗi PC gửi kèm mã máy riêng nên hiện thành từng máy. Mỗi người chỉ thấy PC của mình.
- Xoá key → các PC dùng key đó bị ngắt ngay. Khoá hoặc xoá tài khoản → mọi phiên đăng nhập và PC của người đó bị ngắt.
- Dữ liệu nằm trong SQLite `/var/lib/ldplayer-relay/relay.db` (ngoài thư mục code, redeploy không đụng tới).
- Từ shell trên VPS:
  - `ldplayer-relay-admin users`: liệt kê tài khoản
  - `ldplayer-relay-admin admin <tên>`: tạo admin, hoặc nâng một tài khoản lên admin và đặt lại mật khẩu
  - `ldplayer-relay-admin password <tên>`: đặt lại mật khẩu

**Nâng cấp từ bản một mật khẩu:** lần đầu chạy bản mới, mật khẩu cũ (`PASSWORD_HASH`) thành tài khoản **`admin`**, đăng nhập bằng tên `admin` + mật khẩu cũ. `AGENT_KEY` cũ vẫn dùng được và gắn vào tài khoản admin, nên PC đang chạy không cần sửa gì ngay. Key cũ này không thu hồi được trên web: khi PC đã chuyển sang API key mới, xoá dòng `AGENT_KEY=` trong `relay.env` rồi `systemctl restart ldplayer-relay`. Nên đổi luôn mật khẩu `admin` trên web.

## Quản lý máy ảo từ web

Trên trang **Điện thoại**, mỗi máy có nút bật/tắt và menu (⋯): khởi động lại, đổi tên, nhân bản, cài APK, xem ứng dụng đã cài (mở / dừng / gỡ), xoá máy. Nút **Tạo máy mới** tạo máy trắng hoặc nhân bản từ máy có sẵn trên PC đã chọn. Ảnh thu nhỏ của máy đang chạy được làm mới mỗi 10 giây.

Server không tự chạy lệnh: nó chuyển lệnh xuống agent của PC đó (`{type:"cmd", action, …}`), agent dùng `ldconsole.exe` / `adb.exe` của LDPlayer và trả kết quả. Máy mới tạo được agent bật sẵn *ADB debugging*, vì không có ADB thì web không xem và điều khiển được.

**Cài APK:** trình duyệt tải file lên server (lưu tạm ở `uploads/` cạnh file database) → agent tải về qua WebSocket `/agent/file` → nếu máy đang tắt thì bật và chờ khởi động → `adb install -r`. Server xoá file ngay khi agent tải xong (hoặc khi lỗi, hoặc sau 1 giờ, hoặc khi khởi động lại). Trang web theo dõi tiến trình qua `GET /api/jobs/:id`. Chỉ nhận file `.apk` (chưa hỗ trợ `.xapk` / `.apks`).

API (cần đăng nhập, `:m` là id PC, `:i` là số thứ tự máy LDPlayer):

| | |
|---|---|
| `POST /api/machines/:m/instances` | `{action:"create", name}` hoặc `{action:"copy", from, name}` |
| `POST …/instances/:i/launch` · `quit` · `reboot` | bật / tắt / khởi động lại |
| `PATCH …/instances/:i` `{name}` · `DELETE …/instances/:i` | đổi tên · xoá (tắt trước nếu đang chạy) |
| `GET …/instances/:i/screenshot` | ảnh JPEG nhỏ |
| `POST …/instances/:i/apk` (body là file, header `X-File-Name`) | trả `{job}` |
| `GET …/instances/:i/apps` · `POST …/apps/:pkg/launch` · `stop` · `DELETE …/apps/:pkg` | ứng dụng đã cài |

Cần agent Rust bản mới; agent cũ không trả lời các lệnh này (web báo "PC không phản hồi").

Script cũng gọi được các API trên bằng API key thay cho đăng nhập: header `Authorization: Bearer ldr_…` (chỉ API máy ảo; API tài khoản / admin vẫn cần đăng nhập). Ví dụ cài APK từ file trên máy:

```bash
curl -H "Authorization: Bearer ldr_…" -H "X-File-Name: game.apk" --data-binary @game.apk https://DOMAIN/api/machines/1/instances/0/apk
```

## Điện thoại trên máy chủ (cho thuê, không cần PC)

Ngoài máy ảo LDPlayer trên PC của khách, server có thể tự chạy điện thoại Android bằng [redroid](https://github.com/remote-android/redroid-doc) trong Docker. Không cần GPU: Android vẽ bằng CPU (SwiftShader). Trên web chúng hiện như một nơi tạo máy tên **Máy chủ**: mọi tài khoản đang hoạt động bấm *Tạo máy mới → Tạo trên: Máy chủ*, mỗi người chỉ thấy và điều khiển điện thoại mình tạo; admin thấy tất cả.

```
[Trình duyệt]──https──▶[nginx]──▶[relay 127.0.0.1:8090]◀──ws (localhost, WORKER_KEY)──[ldplayer-worker]──adb──▶[redroid trong Docker]
```

Cài (sau `install.sh`, bằng root). Cần Docker và driver binder trong kernel (Ubuntu: `linux-modules-extra-$(uname -r)`; VPS OpenVZ/LXC không được):

```bash
bash /opt/ldplayer-remote-server/deploy/install-worker.sh
```

Script cài `adb`, nạp `binder_linux` (và cho nó tự nạp khi khởi động lại), tải `scrcpy-server` v4.1 (kiểm SHA-256), build `ldplayer-worker` bằng image Docker `rust` (không cài Rust lên máy), thêm `WORKER_KEY` vào `relay.env`, tạo dịch vụ systemd `ldplayer-worker` và tải image redroid. Sau đó `ldplayer-relay-deploy` tự build lại worker khi thư mục `worker/` đổi. Log: `journalctl -u ldplayer-worker -f`.

Mỗi điện thoại N là container `ldr-phone-N` (adb ở `127.0.0.1:(5555 + 2N)`, không mở ra ngoài) với dữ liệu ở `/var/lib/ldplayer-worker/phones/N`. Tắt máy là xoá container, dữ liệu vẫn còn; xoá máy là xoá cả dữ liệu. Relay ghi ai sở hữu máy nào trong bảng `server_phones` của database.

Cấu hình trong `relay.env` (đổi xong: `systemctl restart ldplayer-relay ldplayer-worker`):

| Biến | Mặc định | |
|---|---|---|
| `SERVER_PHONES_MAX` | `6` | tổng số điện thoại trên máy chủ |
| `SERVER_PHONES_PER_USER` | `2` | mỗi tài khoản tạo tối đa (admin không giới hạn) |
| `SERVER_PHONES_RUNNING_MAX` | `3` | số máy chạy cùng lúc (bật thêm bị từ chối) |
| `REDROID_IMAGE` | `redroid/redroid:11.0.0-latest` | Android 11 vẽ thẳng bằng SwiftShader, tốn ít CPU hơn bản 12 trở lên khoảng 45 %; máy ARM thêm `_64only` |
| `REDROID_WIDTH` / `REDROID_HEIGHT` / `REDROID_DPI` / `REDROID_FPS` | `540` / `960` / `240` / `30` | áp dụng khi bật máy |
| `REDROID_CPUS` / `REDROID_MEMORY` | trống | giới hạn Docker cho mỗi máy, vd `4` / `3g` |
| `PHONE_BIT_RATE` / `PHONE_MAX_FPS` | `3000000` / `30` | chất lượng luồng hình |

Tham khảo (VPS 12 nhân không GPU, một game 2D, 540×960, 30 fps, đang có người xem): mỗi máy khoảng 3–4 nhân CPU và 1 GB RAM. Đặt `SERVER_PHONES_RUNNING_MAX` theo số nhân của server.

**Bảo mật:** redroid bắt buộc chạy container `--privileged`, và Android bản userdebug có `su`: ai có shell tự do vào máy là có thể lên root trên chính server. Vì vậy với điện thoại trên máy chủ:
- **Admin** (đăng nhập web, hoặc API key của tài khoản admin, ví dụ AI agent qua MCP) dùng được mọi công cụ như trên PC LDPlayer: `adb`, `shell`, `push_file` / `pull_file`, `agent_log`. Giữ kỹ API key của admin: lộ key là lộ quyền root trên server.
- **Người dùng thường** được xem, điều khiển, bật/tắt, đổi tên, nhân bản, xoá, cài APK, quản lý ứng dụng, cộng thêm: `logcat` và `shell` với một lệnh mỗi lần trong `input`, `am`, `pm`, `wm`, `getprop`, `dumpsys`, `uiautomator`, `settings`, `screencap`, `monkey`, `cmd <package|activity|window|…>`, `cat` / `ls` trong `/sdcard`; không được dùng cú pháp shell (`;` `|` `&&` `$` dấu nháy…), relay tách lệnh thành từng từ để adb tự đặt trong nháy. `push_file` / `pull_file` chỉ trong `/sdcard`. Không có `ldconsole`, `agent_log`.

Khoá tài khoản không tắt máy của họ; xoá tài khoản thì xoá luôn điện thoại của họ trên máy chủ.

## MCP cho AI agent

`POST https://DOMAIN/mcp` là MCP server (Streamable HTTP, JSON-RPC), xác thực bằng API key của tài khoản. AI agent (Claude Code, Claude Desktop, Cursor, …) điều khiển mọi PC và máy LDPlayer của tài khoản đó. Thêm vào Claude Code:

```bash
claude mcp add --transport http ldplayer https://DOMAIN/mcp --header "Authorization: Bearer ldr_…"
```

| Công cụ | Việc |
|---|---|
| `list_devices` | các PC (id, online) và máy LDPlayer trên mỗi PC (index, đang chạy, serial adb) |
| `adb` | chạy lệnh adb bất kỳ trên một máy: `["shell","pm","list","packages"]`, `["logcat","-d"]`, `["exec-out","screencap","-p"]` (`binary`), `["reboot"]`, … |
| `shell` | một dòng lệnh shell Android (pipe, `&&`); `input tap/swipe/text/keyevent`, `am start`, `uiautomator dump`, … |
| `screenshot` | ảnh màn hình JPEG (cạnh dài tối đa `max_size`, mặc định 1280) |
| `install_apk` | cài APK từ URL http(s) công khai: server tải về rồi đi như cài APK từ web (tự bật máy, bật ADB) |
| `job_status` | tiến trình cài APK |
| `push_file` / `pull_file` | ghi / đọc file trên máy Android (tối đa 8 MB, text hoặc base64) |
| `list_apps` · `app` | ứng dụng đã cài; mở / dừng / gỡ |
| `instance` · `create_instance` | bật, tắt, khởi động lại, đổi tên, xoá; tạo mới / nhân bản |
| `agent_log` | đọc log của agent trên PC (dòng cuối, lọc theo chữ, chọn ngày) để chẩn đoán lỗi stream / điều khiển |
| `ldconsole` | lệnh `ldconsole.exe` bất kỳ (`modify --resolution`, `setprop`, `globalsetting`, …) |

Giới hạn có chủ đích (agent từ chối):
- Các lệnh adb đụng tới file hoặc adb server **trên PC**: `push`, `pull`, `sync`, `install*`, `sideload`, `backup`, `restore`, `connect`, `disconnect`, `pair`, `forward`, `reverse`, `kill-server`, `start-server`, và tuỳ chọn toàn cục (`-s`, `-H`, `-P`). Nếu cho phép thì AI có thể đọc hoặc ghi file bất kỳ trên PC; file đi qua `push_file` / `pull_file` / `install_apk`.
- Các lệnh `ldconsole` dùng đường dẫn trên PC: `backup`, `restore`, `pull`, `push`, `installapp`, `--file…`.
- `install_apk` chỉ tải URL trỏ ra Internet: không tải từ localhost, mạng LAN hay địa chỉ metadata của cloud, kể cả khi bị chuyển hướng.

Lệnh dài (`logcat` không `-d`, `top`) bị dừng khi hết `timeout_seconds` (tối đa 600) và trả phần đã in. Mỗi lần gọi công cụ được ghi vào log relay (`mcp <user>: <tool> …`).

**Lưu ý bảo mật:** ai có API key là điều khiển được toàn bộ máy ảo của tài khoản, kể cả quyền root nếu máy bật root. Nên tạo một key riêng cho AI (trang **Tài khoản → API key**) để thu hồi được mà không ảnh hưởng các PC.

## Cấu hình (`relay.env`)

| Biến | Ý nghĩa |
|---|---|
| `DB_PATH` | file SQLite, mặc định `$STATE_DIRECTORY/relay.db` hoặc `data/relay.db` |
| `ALLOW_REGISTER` | `0` để tắt đăng ký (mặc định `1`) |
| `PORT` / `HOST` | mặc định `8090` / `127.0.0.1` |
| `TRUST_PROXY` | `1` khi chạy sau nginx (lấy IP thật từ `X-Forwarded-For`) |
| `TURN_SECRET` / `TURN_HOST` / `TURN_PORT` | coturn, script tự đặt |
| `APK_MAX_MB` | dung lượng APK tối đa (mặc định `2048`; nginx cho phép tới 2 GB, `client_max_body_size`) |
| `PASSWORD_HASH` / `AGENT_KEY` | chỉ còn để tương thích bản cũ (xem trên) |

Chạy thử trên máy: `npm install`, `npm run admin -- admin <tên>` để tạo admin, rồi `npm start` và mở http://127.0.0.1:8090.

## Bảo mật

- Phiên đăng nhập lưu trong database (cookie ngẫu nhiên `HttpOnly`, `Secure`, `SameSite=Strict`, 30 ngày); đổi mật khẩu thì các trình duyệt khác bị đăng xuất.
- Mật khẩu băm bằng scrypt; API key chỉ lưu SHA-256.
- Mỗi IP đăng nhập sai tối đa 8 lần trong 15 phút (đếm trước khi băm mật khẩu, nên gửi song song cũng không vượt được); mỗi IP đăng ký tối đa 5 lần/giờ. Không có giới hạn chung toàn server, để người lạ không khoá được mọi người.
- TURN: mỗi người dùng có tên đăng nhập TURN riêng (`<hạn>:u<id>`), hạn mức coturn tính theo từng người.
- WebSocket kiểm tra Origin. Trang không cho nhúng vào iframe.
- Băng thông: toàn bộ video đi qua VPS (8 Mbps ≈ 3.6 GB/giờ).
