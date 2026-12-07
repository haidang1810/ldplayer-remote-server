// MCP server (Streamable HTTP, stateless JSON responses) at POST /mcp, so AI agents can drive the
// user's PCs: list devices, run any adb / ldconsole command, screenshots, files, APKs, apps and
// LDPlayer instances. Authenticated with one of the user's API keys (Authorization: Bearer ldr_…);
// everything runs through the same agent commands as the web page.
import { readJsonBody, sendJson } from './auth.js';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const BODY_LIMIT = 16 << 20; // push_file carries up to 8 MB as base64
const FILE_MAX_BYTES = 8 << 20;

const machineProp = {
  type: ['integer', 'string'],
  description: 'PC: its numeric id from list_devices (or its exact name).',
};
const targetProps = {
  machine: machineProp,
  index: { type: 'integer', minimum: 0, description: 'LDPlayer instance index on that PC (from list_devices).' },
  serial: { type: 'string', description: 'adb serial instead of index, for adb devices that are not LDPlayer instances.' },
};
const timeoutProp = (def, max) => ({ type: 'integer', minimum: 1, maximum: max, description: `Seconds before the command is killed (default ${def}, max ${max}).` });

const TOOLS = [
  {
    name: 'list_devices',
    description: 'Lists the user\'s PCs (machine id, name, online) and on each one the LDPlayer instances (index, name, running, adb serial) plus other adb devices. Call this first.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'adb',
    description:
      'Runs any adb command on one device of a PC, e.g. args ["shell","pm","list","packages"], ["logcat","-d","-t","200"], ["exec-out","screencap","-p"] (binary), ["reboot"], ["uninstall","pkg"], ["shell","input","tap","500","300"]. ' +
      'The device is chosen with index (LDPlayer instance) or serial; omit both only for global commands like ["devices"]. ' +
      'Refused: global options (-s/-H/-P…) and commands touching files on the PC or the adb server: push, pull, sync, install*, sideload, backup, restore, connect, disconnect, pair, forward, reverse, kill-server, start-server. ' +
      'Use push_file / pull_file / install_apk instead. Long-running commands (logcat without -d, top) are killed at the timeout and return what they printed.',
    inputSchema: {
      type: 'object',
      properties: {
        ...targetProps,
        args: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'adb arguments after the device selection, one array element per argument.' },
        timeout_seconds: timeoutProp(30, 600),
        binary: { type: 'boolean', description: 'Return stdout as base64 (up to 8 MB) instead of text.' },
      },
      required: ['machine', 'args'],
    },
  },
  {
    name: 'shell',
    description:
      'Runs a shell command line on the device (adb shell "<command>", as the shell user; prefix with su -c "…" for root when the instance has root enabled). Pipes, &&, quotes work. ' +
      'Useful: input tap X Y, input swipe X1 Y1 X2 Y2 MS, input text "abc", input keyevent KEYCODE_HOME|KEYCODE_BACK, am start -n pkg/activity, am force-stop pkg, ' +
      'pm list packages -3, dumpsys window | grep mCurrentFocus, wm size, getprop, uiautomator dump /sdcard/ui.xml && cat /sdcard/ui.xml. ' +
      'On the server-hosted phones (machine 0) an account that is not admin may run one tool per call, without shell syntax (; | && $ quotes): ' +
      'input, am, pm, wm, getprop, dumpsys, uiautomator, settings, logcat, screencap, monkey, cmd <package|activity|window|…>, cat / ls under /sdcard.',
    inputSchema: {
      type: 'object',
      properties: { ...targetProps, command: { type: 'string', description: 'Shell command line.' }, timeout_seconds: timeoutProp(30, 600) },
      required: ['machine', 'command'],
    },
  },
  {
    name: 'screenshot',
    description: 'Takes a screenshot of the device and returns it as a JPEG image. Screen coordinates for input tap are in the device\'s full resolution (see the returned size note).',
    inputSchema: {
      type: 'object',
      properties: { ...targetProps, max_size: { type: 'integer', minimum: 160, maximum: 2560, description: 'Longest side of the image in pixels (default 1280).' } },
      required: ['machine'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'install_apk',
    description:
      'Installs an APK from a public http(s) URL on an LDPlayer instance: the relay downloads it, the PC fetches it, starts the instance if it is off (and enables ADB), then runs adb install -r. ' +
      'Waits up to wait_seconds for the result; if still running, returns a job id for job_status.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: machineProp,
        index: targetProps.index,
        url: { type: 'string', description: 'Direct download URL of the .apk.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 900, description: 'How long to wait for completion (default 300).' },
      },
      required: ['machine', 'index', 'url'],
    },
  },
  {
    name: 'job_status',
    description: 'State of an install_apk job: uploading, downloading, installing, done or error.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'push_file',
    description: 'Writes a file to the device (up to 8 MB). Give the content as text or as base64. On the server-hosted phones a non-admin account may only use /sdcard.',
    inputSchema: {
      type: 'object',
      properties: {
        ...targetProps,
        remote_path: { type: 'string', description: 'Destination path on the device, e.g. /sdcard/Download/a.txt.' },
        text: { type: 'string', description: 'File content as UTF-8 text.' },
        base64: { type: 'string', description: 'File content as base64 (binary files).' },
      },
      required: ['machine', 'remote_path'],
    },
  },
  {
    name: 'pull_file',
    description: 'Reads a file from the device (up to 8 MB). Returns text, or base64 when as_base64 is true or the file is not valid UTF-8.',
    inputSchema: {
      type: 'object',
      properties: { ...targetProps, remote_path: { type: 'string' }, as_base64: { type: 'boolean' } },
      required: ['machine', 'remote_path'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_apps',
    description: 'Lists third-party packages installed on an LDPlayer instance.',
    inputSchema: { type: 'object', properties: { machine: machineProp, index: targetProps.index }, required: ['machine', 'index'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'app',
    description: 'Launches (its launcher activity), force-stops or uninstalls an app on an LDPlayer instance.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: machineProp,
        index: targetProps.index,
        package: { type: 'string', description: 'Package name, e.g. com.example.game.' },
        action: { type: 'string', enum: ['launch', 'stop', 'uninstall'] },
      },
      required: ['machine', 'index', 'package', 'action'],
    },
  },
  {
    name: 'instance',
    description: 'Controls an LDPlayer instance: launch (starts it, enabling ADB), quit, reboot, rename (needs name) or delete (stops it first; cannot be undone).',
    inputSchema: {
      type: 'object',
      properties: {
        machine: machineProp,
        index: targetProps.index,
        action: { type: 'string', enum: ['launch', 'quit', 'reboot', 'rename', 'delete'] },
        name: { type: 'string', description: 'New name for rename.' },
      },
      required: ['machine', 'index', 'action'],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'create_instance',
    description: 'Creates a new LDPlayer instance, or copies an existing one when copy_from is given. ADB is enabled on it. A big copy may still be running when this returns (pending: true).',
    inputSchema: {
      type: 'object',
      properties: { machine: machineProp, name: { type: 'string' }, copy_from: { type: 'integer', minimum: 0, description: 'Index of the instance to copy.' } },
      required: ['machine', 'name'],
    },
  },
  {
    name: 'agent_log',
    description:
      'Reads the log of the agent (ldremote.exe) on a PC, to diagnose streaming or control problems: the last `lines` lines of today\'s file (or of `file`, one of the daily files listed in the reply), optionally only lines containing `grep` (case-insensitive). ' +
      'Useful filters: "gpu" (capture/encoder, fallback to scrcpy), "webrtc" / "rtc-fallback" (transport), "viewer" (freezes, per-minute summary with fps/mbps/loss/rtt), "bit rate", "scrcpy", "error", "popups".',
    inputSchema: {
      type: 'object',
      properties: {
        machine: machineProp,
        lines: { type: 'integer', minimum: 1, maximum: 5000, description: 'How many lines from the end (default 200).' },
        grep: { type: 'string', description: 'Keep only lines containing this text.' },
        file: { type: 'string', description: 'A daily log file name, e.g. agent.2026-12-03.log (default: newest).' },
      },
      required: ['machine'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ldconsole',
    description:
      'Runs LDPlayer\'s ldconsole.exe on the PC with the given args, e.g. ["list2"], ["modify","--index","1","--resolution","1080,1920,320"], ["globalsetting","--fps","60"], ["setprop","--index","1","--key","k","--value","v"]. ' +
      'Commands that take paths on the PC (backup, restore, pull, push, installapp, --file…) are refused.',
    inputSchema: {
      type: 'object',
      properties: { machine: machineProp, args: { type: 'array', items: { type: 'string' }, minItems: 1 }, timeout_seconds: timeoutProp(60, 600) },
      required: ['machine', 'args'],
    },
  },
];

class ToolError extends Error {}

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

function target(a) {
  const t = {};
  if (Number.isInteger(a.index)) t.index = a.index;
  else if (typeof a.serial === 'string' && a.serial) t.serial = a.serial;
  return t;
}

function requireTarget(a) {
  const t = target(a);
  if (t.index === undefined && t.serial === undefined) throw new ToolError('Cần index (máy LDPlayer) hoặc serial.');
  return t;
}

function requireIndex(a) {
  if (!Number.isInteger(a.index) || a.index < 0) throw new ToolError('Cần index của máy LDPlayer.');
  return a.index;
}

/** One tool call. `api` is provided by index.js (agents, jobs, devices). */
async function callTool(name, a, user, api) {
  const machine = () => api.resolveMachine(user, a.machine);
  const cmd = async (msg, timeoutMs) => api.command(user, machine(), msg, timeoutMs);
  const timeout = (def, max) => Math.min(max, Math.max(1, Number.isInteger(a.timeout_seconds) ? a.timeout_seconds : def));

  switch (name) {
    case 'list_devices':
      return text(await api.devices(user));

    case 'adb': {
      if (!Array.isArray(a.args) || !a.args.length || !a.args.every((x) => typeof x === 'string')) throw new ToolError('args phải là mảng chuỗi.');
      const t = timeout(30, 600);
      const r = await cmd({ action: 'adb', ...target(a), args: a.args, timeout: t, binary: !!a.binary }, (t + 15) * 1000);
      return adbResult(r);
    }

    case 'shell': {
      if (typeof a.command !== 'string' || !a.command.trim()) throw new ToolError('Thiếu command.');
      const t = timeout(30, 600);
      const r = await cmd({ action: 'adb', ...requireTarget(a), args: ['shell', a.command], timeout: t }, (t + 15) * 1000);
      return adbResult(r);
    }

    case 'screenshot': {
      const size = Number.isInteger(a.max_size) ? a.max_size : 1280;
      const r = await cmd({ action: 'screenshot', ...requireTarget(a), size }, 20000);
      return { content: [{ type: 'image', data: String(r.data ?? ''), mimeType: r.mime || 'image/jpeg' }, { type: 'text', text: `Ảnh thu nhỏ (cạnh dài ≤ ${size}px). Toạ độ input tap tính theo độ phân giải thật của máy (shell: wm size).` }] };
    }

    case 'install_apk': {
      const index = requireIndex(a);
      if (typeof a.url !== 'string') throw new ToolError('Thiếu url.');
      const job = await api.installFromUrl(user, machine(), index, a.url);
      const wait = Math.min(900, Math.max(0, Number.isInteger(a.wait_seconds) ? a.wait_seconds : 300)) * 1000;
      const started = Date.now();
      let status = api.jobStatus(user, job);
      while (status && !['done', 'error'].includes(status.state) && Date.now() - started < wait) {
        await new Promise((r) => setTimeout(r, 1000));
        status = api.jobStatus(user, job);
      }
      const result = { job, ...status };
      if (status?.state === 'error') return { ...text(result), isError: true };
      return text(result);
    }

    case 'job_status': {
      const status = api.jobStatus(user, String(a.job ?? ''));
      if (!status) throw new ToolError('Không tìm thấy tác vụ (đã hết hạn sau 1 giờ hoặc sai id).');
      return text(status);
    }

    case 'push_file': {
      if (typeof a.remote_path !== 'string' || !a.remote_path) throw new ToolError('Thiếu remote_path.');
      let data;
      if (typeof a.base64 === 'string') data = a.base64.replace(/\s+/g, '');
      else if (typeof a.text === 'string') data = Buffer.from(a.text, 'utf8').toString('base64');
      else throw new ToolError('Cần text hoặc base64.');
      if (Buffer.byteLength(data, 'base64') > FILE_MAX_BYTES) throw new ToolError('File quá lớn (tối đa 8 MB).');
      const r = await cmd({ action: 'push', ...requireTarget(a), remote: a.remote_path, data }, 320000);
      return text({ ok: true, bytes: r.bytes, path: a.remote_path });
    }

    case 'pull_file': {
      if (typeof a.remote_path !== 'string' || !a.remote_path) throw new ToolError('Thiếu remote_path.');
      const r = await cmd({ action: 'pull', ...requireTarget(a), remote: a.remote_path }, 140000);
      const buf = Buffer.from(String(r.data ?? ''), 'base64');
      const asText = !a.as_base64 && isUtf8(buf);
      return text(asText ? buf.toString('utf8') : { bytes: buf.length, base64: buf.toString('base64') });
    }

    case 'list_apps': {
      const r = await cmd({ action: 'apps', index: requireIndex(a) }, 20000);
      return text((r.apps ?? []).map((x) => x.package));
    }

    case 'app': {
      const index = requireIndex(a);
      if (typeof a.package !== 'string' || !api.PACKAGE_RE.test(a.package)) throw new ToolError('Tên gói không hợp lệ.');
      const action = { launch: 'app-launch', stop: 'app-stop', uninstall: 'app-uninstall' }[a.action];
      if (!action) throw new ToolError('action phải là launch, stop hoặc uninstall.');
      await cmd({ action, index, package: a.package }, 60000);
      return text({ ok: true });
    }

    case 'instance': {
      const index = requireIndex(a);
      if (['launch', 'quit', 'reboot'].includes(a.action)) await cmd({ action: a.action, index }, 60000);
      else if (a.action === 'rename') {
        const name = api.cleanName(a.name, 40);
        if (!name) throw new ToolError('Thiếu name.');
        await cmd({ action: 'rename', index, name }, 30000);
      } else if (a.action === 'delete') await cmd({ action: 'remove', index }, 90000);
      else throw new ToolError('action không hợp lệ.');
      return text({ ok: true });
    }

    case 'create_instance': {
      const name = api.cleanName(a.name, 40);
      if (!name) throw new ToolError('Thiếu name.');
      const msg = Number.isInteger(a.copy_from) ? { action: 'copy', name, from: a.copy_from } : { action: 'create', name };
      const r = await cmd(msg, 60000);
      return text({ ok: true, index: r.index ?? null, pending: !!r.pending });
    }

    case 'agent_log': {
      const msg = { action: 'log' };
      if (Number.isInteger(a.lines)) msg.lines = a.lines;
      if (typeof a.grep === 'string') msg.grep = a.grep;
      if (typeof a.file === 'string') msg.file = a.file;
      const r = await cmd(msg, 20000);
      const head = `${r.file} (${r.matching_lines} dòng khớp${r.truncated ? ', chỉ hiện phần cuối' : ''}; các file: ${(r.files ?? []).join(', ')})`;
      return text(`${head}\n\n${r.text || '(trống)'}`);
    }

    case 'ldconsole': {
      if (!Array.isArray(a.args) || !a.args.length || !a.args.every((x) => typeof x === 'string')) throw new ToolError('args phải là mảng chuỗi.');
      const t = timeout(60, 600);
      const r = await cmd({ action: 'ldconsole', args: a.args, timeout: t }, (t + 15) * 1000);
      return text(r.stdout ?? '');
    }

    default:
      throw new ToolError(`Không có công cụ "${name}".`);
  }
}

function isUtf8(buf) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function adbResult(r) {
  const parts = [];
  if (r.stdout_base64 !== undefined) parts.push(`stdout (base64, ${Buffer.byteLength(r.stdout_base64, 'base64')} bytes):\n${r.stdout_base64}`);
  else if (r.stdout) parts.push(r.stdout.replace(/\s+$/, ''));
  if (r.stderr?.trim()) parts.push(`[stderr]\n${r.stderr.trim()}`);
  const notes = [];
  if (r.exit_code !== 0 && r.exit_code !== undefined) notes.push(`exit code ${r.exit_code ?? 'none'}`);
  if (r.timed_out) notes.push('killed at timeout');
  if (r.truncated) notes.push('output truncated');
  if (notes.length) parts.push(`[${notes.join(', ')}]`);
  return { content: [{ type: 'text', text: parts.join('\n\n') || '(no output)' }], isError: !r.timed_out && r.exit_code !== 0 };
}

async function handleMessage(msg, user, api) {
  const isRequest = msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null;
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
  if (!isRequest) return null; // notifications (initialized, cancelled, …)

  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ldplayer-remote', version: api.version },
        instructions:
          'Controls LDPlayer Android emulators on the user\'s Windows PCs. Start with list_devices; pick a machine id and an instance index. ' +
          'Use screenshot to see the screen and shell ("input tap X Y", "input text", "input keyevent") to act; su -c gives root on instances with root enabled.',
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      const started = Date.now();
      try {
        const result = await callTool(name, args, user, api);
        console.log(`mcp ${user.username}: ${name} ${summary(args)} (${Date.now() - started} ms)`);
        return reply(result);
      } catch (err) {
        console.log(`mcp ${user.username}: ${name} ${summary(args)} failed: ${err.message}`);
        return reply({ content: [{ type: 'text', text: err.message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

function summary(a) {
  const parts = [];
  for (const k of ['machine', 'index', 'serial', 'action', 'package', 'remote_path']) if (a[k] !== undefined) parts.push(`${k}=${a[k]}`);
  if (Array.isArray(a.args)) parts.push(`args=${JSON.stringify(a.args).slice(0, 120)}`);
  if (typeof a.command === 'string') parts.push(`command=${JSON.stringify(a.command.slice(0, 120))}`);
  return parts.join(' ');
}

/** POST /mcp (JSON-RPC message or batch). GET (server-sent stream) is not offered. */
export async function handleMcp(req, res, user, api) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
  let body;
  try {
    body = await readJsonBody(req, BODY_LIMIT);
  } catch {
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map((m) => handleMessage(m, user, api)))).filter(Boolean);
  if (!replies.length) {
    res.writeHead(202);
    return res.end();
  }
  return sendJson(res, 200, batch ? replies : replies[0]);
}

export { ToolError };
