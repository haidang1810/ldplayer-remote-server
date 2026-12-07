// Relay (runs on a VPS): serves the web UI to logged-in users. Each user's PCs (agents) keep an
// outbound control connection authenticated with one of that user's API keys; for each viewer the
// agent dials back a dedicated channel socket, and the relay pipes viewer ⇄ channel byte-for-byte.
import { createServer } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Auth, hashPassword, readJsonBody, safeEqual, sendJson, validateCredentials, verifyPasswordHash } from './auth.js';
import { DB_PATH, Store } from './db.js';
import { downloadToFile } from './download.js';
import { handleMcp, ToolError } from './mcp.js';
import { serveStatic } from './static.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;
// Uploaded APKs live here only until the agent has installed them.
const UPLOAD_DIR = join(dirname(DB_PATH), 'uploads');

const config = {
  port: Number(process.env.PORT ?? 8090),
  host: process.env.HOST ?? '127.0.0.1',
  trustProxy: (process.env.TRUST_PROXY ?? '1') === '1',
  allowRegister: (process.env.ALLOW_REGISTER ?? '1') === '1',
  // Before accounts existed: one web password and one agent key. Both keep working after an upgrade.
  legacyPasswordHash: process.env.PASSWORD_HASH,
  legacyAgentKey: process.env.AGENT_KEY,
  // coturn with use-auth-secret: we mint short-lived TURN credentials for each viewer.
  turnSecret: process.env.TURN_SECRET,
  turnHost: process.env.TURN_HOST ?? process.env.DOMAIN,
  turnPort: Number(process.env.TURN_PORT ?? 3478),
  apkMaxBytes: Number(process.env.APK_MAX_MB ?? 2048) * 1024 * 1024,
  // Phones hosted on this server (redroid worker, deploy/install-worker.sh). The worker connects to
  // /agent with WORKER_KEY; any active user may create phones there within these limits.
  workerKey: process.env.WORKER_KEY,
  serverPhonesMax: Number(process.env.SERVER_PHONES_MAX ?? 6),
  serverPhonesPerUser: Number(process.env.SERVER_PHONES_PER_USER ?? 2),
  serverPhonesRunningMax: Number(process.env.SERVER_PHONES_RUNNING_MAX ?? 3),
};

const store = new Store();
console.log(`database: ${DB_PATH}`);

// Upgrade from the single-password version: the old password becomes the "admin" account.
if (store.countUsers() === 0 && config.legacyPasswordHash) {
  store.createUser({ username: 'admin', passwordHash: config.legacyPasswordHash, role: 'admin', status: 'active' });
  console.log('created account "admin" from the old PASSWORD_HASH (log in with the old password)');
}
if (!store.firstAdmin()) {
  console.warn('no active admin yet: create one with `ldplayer-relay-admin admin <name>` (or `npm run admin -- admin <name>`)');
}
if (config.legacyAgentKey) {
  console.warn('AGENT_KEY in relay.env still lets agents in as the first admin and cannot be revoked from the web page; ' +
    'remove it once your PCs use API keys');
}

const auth = new Auth({ store, trustProxy: config.trustProxy, allowRegister: config.allowRegister });

const CHANNEL_TIMEOUT_MS = 10000;
const TURN_CREDENTIAL_TTL_S = 12 * 3600;

/**
 * ICE servers for one viewer's WebRTC session, in both formats (browser RTCPeerConnection and the
 * agent's node-datachannel). TURN uses coturn's REST-style credentials: username = expiry:label,
 * password = base64(HMAC-SHA1(secret, username)).
 */
function iceServers(userId) {
  if (!config.turnSecret || !config.turnHost) {
    return {
      agent: ['stun:stun.l.google.com:19302'],
      browser: [{ urls: 'stun:stun.l.google.com:19302' }],
    };
  }
  const { turnHost: host, turnPort: port } = config;
  const username = `${Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_S}:u${userId}`;
  const password = createHmac('sha1', config.turnSecret).update(username).digest('base64');
  return {
    agent: [`stun:${host}:${port}`, { hostname: host, port, username, password, relayType: 'TurnUdp' }],
    browser: [
      { urls: `stun:${host}:${port}` },
      { urls: [`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`], username, credential: password },
    ],
  };
}
const AGENT_REQUEST_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 5000;
const PIPE_HIGH_WATER = 256 * 1024;

// ---------------------------------------------------------------- agents

class AgentConn {
  constructor({ machineId, keyId, userId }, ws, ip) {
    this.machineId = machineId; // database id, used in web URLs
    this.userId = userId;
    this.keyId = keyId;
    this.ws = ws;
    this.ip = ip;
    this.pending = new Map(); // reqId → { resolve, reject, timer }
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'job') return jobUpdate(this, msg);
      const req = this.pending.get(msg.reqId);
      if (req) {
        this.pending.delete(msg.reqId);
        clearTimeout(req.timer);
        req.resolve(msg);
      }
    });
    ws.on('close', () => {
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(new Error('agent disconnected'));
      }
      this.pending.clear();
    });
  }

  send(msg) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  request(msg, timeoutMs = AGENT_REQUEST_TIMEOUT_MS) {
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('agent request timed out'));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      this.send({ ...msg, reqId });
    });
  }
}

const agents = new Map(); // machine database id → AgentConn
// The redroid worker on this server: machine id 0 in URLs and device ids, shared by every user
// (each phone belongs to the user who created it, see server_phones).
const SERVER_MACHINE = 0;
const SERVER_NAME = 'Máy chủ';
let serverWorker = null;
const channels = new Map(); // channel id → { viewer, agent, timer }
const viewers = new Set(); // { ws, userId }

const agentLabel = (agent) => `#${agent.machineId} (user ${agent.userId})`;

function registerAgent(owner, machine, ws, ip) {
  agents.get(machine.id)?.ws.close(4000, 'replaced by a new connection');
  const agent = new AgentConn({ machineId: machine.id, keyId: owner.key_id, userId: owner.user_id }, ws, ip);
  agents.set(machine.id, agent);
  if (owner.key_id) store.touchApiKey(owner.key_id);
  console.log(`agent ${agentLabel(agent)} "${machine.name}" of "${owner.username}" connected from ${ip}`);
  ws.on('close', () => {
    for (const job of jobs.values()) {
      if (job.agent === agent && !job.finished) finishJob(job, 'error', 'PC mất kết nối với server');
    }
    if (agents.get(machine.id) === agent) agents.delete(machine.id);
    store.touchMachine(machine.id);
    console.log(`agent ${agentLabel(agent)} disconnected`);
  });
}

function registerWorker(ws, ip) {
  serverWorker?.ws.close(4000, 'replaced by a new connection');
  const worker = new AgentConn({ machineId: SERVER_MACHINE, keyId: null, userId: null }, ws, ip);
  serverWorker = worker;
  console.log(`server worker connected from ${ip}`);
  ws.on('close', () => {
    for (const job of jobs.values()) {
      if (job.agent === worker && !job.finished) finishJob(job, 'error', 'máy chủ mất kết nối');
    }
    if (serverWorker === worker) serverWorker = null;
    console.log('server worker disconnected');
  });
}

/** Worker instance index behind an adb serial (127.0.0.1:5555+2N or emulator-5554+2N), or null. */
function indexForSerial(serial) {
  let m = /^127\.0\.0\.1:(\d+)$/.exec(serial ?? '');
  if (m && Number(m[1]) >= 5555 && Number(m[1]) % 2 === 1) return (Number(m[1]) - 5555) / 2;
  m = /^emulator-(\d+)$/.exec(serial ?? '');
  if (m && Number(m[1]) >= 5554 && Number(m[1]) % 2 === 0) return (Number(m[1]) - 5554) / 2;
  return null;
}

/** May this user see and control server phone #idx? (owner, or any admin) */
function ownsServerPhone(user, idx) {
  return Number.isInteger(idx) && (user.role === 'admin' || store.serverPhoneOwner(idx) === user.id);
}

/** The worker's instances (each { index, name, running, id, adb }), or [] when offline. */
async function workerDevices() {
  if (!serverWorker) return [];
  try {
    const { devices } = await serverWorker.request({ type: 'devices' });
    return (devices ?? []).filter((d) => Number.isInteger(d.index));
  } catch (err) {
    console.warn(`server worker: ${err.message}`);
    return [];
  }
}

/** Server phones this user may use, in the web's device format. */
async function serverDevices(user) {
  return (await workerDevices())
    .filter((d) => ownsServerPhone(user, d.index))
    .map((d) => ({ ...d, id: d.id ? `${SERVER_MACHINE}/${d.id}` : null, agent: SERVER_NAME, machine: SERVER_MACHINE, server: true }));
}

/** What the web shows about this server's phones (null when no worker is configured). */
function serverInfo(user) {
  if (!config.workerKey) return null;
  return {
    online: !!serverWorker,
    name: SERVER_NAME,
    mine: store.countServerPhones(user.id),
    perUser: config.serverPhonesPerUser,
    total: store.countServerPhones(),
    max: config.serverPhonesMax,
    runningMax: config.serverPhonesRunningMax,
  };
}

// Commands a regular user may send to server phones. The containers are privileged and Android's
// userdebug build has su, so a free shell there is root on the host: regular users get adb only
// through checkServerAdb (a few Android tools, no shell syntax) and files only under /sdcard.
// Admins (web session or their API key, e.g. an AI agent on MCP) may send anything.
const SERVER_USER_ACTIONS = new Set(['create', 'copy', 'launch', 'quit', 'reboot', 'rename', 'remove', 'screenshot', 'apps', 'app-launch', 'app-stop', 'app-uninstall', 'adb', 'push', 'pull']);

/** Android tools a regular user may run on a server phone through adb shell. */
const SERVER_SHELL_TOOLS = new Set(['input', 'am', 'pm', 'wm', 'getprop', 'dumpsys', 'uiautomator', 'settings', 'logcat', 'cat', 'ls', 'screencap', 'monkey', 'cmd']);
/** Anything the device shell would interpret: chaining, pipes, redirects, substitution, quotes, globs. */
const SHELL_SYNTAX = /[;&|`$<>(){}\\\n'"*?~!#]/;
/** `cmd` services that cannot reach outside Android. */
const SERVER_CMD_SERVICES = new Set(['package', 'activity', 'window', 'statusbar', 'input', 'notification', 'wifi', 'connectivity', 'display', 'uimode', 'appops', 'power']);

function sdcardPath(p) {
  return typeof p === 'string' && /^\/(sdcard|storage\/emulated\/0)(\/|$)/.test(p) && !p.split('/').includes('..') && !SHELL_SYNTAX.test(p);
}

/**
 * Regular users' adb on server phones: `logcat`, or `shell <tool> args…` with a tool from
 * SERVER_SHELL_TOOLS and no shell syntax. Rewrites the args so adb quotes every word (a single
 * command string would be parsed by the device shell). Throws CommandError when refused.
 */
function checkServerAdb(cmd) {
  const args = Array.isArray(cmd.args) ? cmd.args.map(String) : [];
  const refuse = (why) => {
    throw new CommandError(403, `Trên điện thoại của máy chủ, tài khoản thường chỉ chạy được logcat và shell ${[...SERVER_SHELL_TOOLS].join(' / ')}, không dùng ; | $ > hay dấu nháy (${why}).`);
  };
  if (args[0] === 'logcat') {
    if (args.some((a) => SHELL_SYNTAX.test(a))) refuse('ký tự đặc biệt trong logcat');
    return;
  }
  if (args[0] !== 'shell' || args.length < 2) refuse(`adb ${args[0] ?? ''} không được phép`);
  // ["shell", "input tap 1 2"] (the MCP shell tool) or ["shell", "input", "tap", "1", "2"].
  const words = args.length === 2 ? args[1].trim().split(/\s+/) : args.slice(1);
  if (!words.length || words.some((w) => w === '' || SHELL_SYNTAX.test(w))) refuse('có ký tự đặc biệt của shell');
  const tool = words[0];
  if (!SERVER_SHELL_TOOLS.has(tool)) refuse(`"${tool}" không được phép`);
  if ((tool === 'cat' || tool === 'ls') && !words.slice(1).filter((w) => !w.startsWith('-')).every(sdcardPath)) refuse('chỉ đọc trong /sdcard');
  if (tool === 'cmd' && !SERVER_CMD_SERVICES.has(words[1])) refuse(`cmd ${words[1] ?? ''} không được phép`);
  cmd.args = ['shell', ...words];
}

/**
 * Checks a command for the server worker and fills in what the relay decides (the index of a new
 * phone). Returns a function to call with the outcome (true = the worker did it).
 */
async function prepareServerCommand(user, cmd) {
  if (!serverWorker) throw new CommandError(409, 'Máy chủ đang offline.');
  const admin = user.role === 'admin';
  if (!admin && !SERVER_USER_ACTIONS.has(cmd.action)) throw new CommandError(403, 'Lệnh này không dùng được trên điện thoại của máy chủ.');
  if (!admin && cmd.action === 'adb') checkServerAdb(cmd);
  if (!admin && (cmd.action === 'push' || cmd.action === 'pull') && !sdcardPath(cmd.remote)) {
    throw new CommandError(403, 'Trên điện thoại của máy chủ chỉ đọc/ghi file trong /sdcard.');
  }
  if (cmd.action === 'create' || cmd.action === 'copy') {
    if (cmd.action === 'copy' && !ownsServerPhone(user, cmd.from)) throw new CommandError(404, 'Không có máy nguồn này.');
    if (store.countServerPhones() >= config.serverPhonesMax) throw new CommandError(409, `Máy chủ đã đủ ${config.serverPhonesMax} điện thoại.`);
    if (!admin && store.countServerPhones(user.id) >= config.serverPhonesPerUser) {
      throw new CommandError(409, `Mỗi tài khoản tạo tối đa ${config.serverPhonesPerUser} điện thoại trên máy chủ.`);
    }
    const idx = store.reserveServerPhone(user.id);
    cmd.index = idx;
    return (ok) => !ok && store.removeServerPhone(idx);
  }
  const idx = Number.isInteger(cmd.index) ? cmd.index : indexForSerial(cmd.serial);
  if (idx === null || idx === undefined) {
    if (admin) return () => {};
    throw new CommandError(400, 'Cần chọn một điện thoại.');
  }
  if (!ownsServerPhone(user, idx)) throw new CommandError(404, 'Không có điện thoại này.');
  if (cmd.action === 'launch') {
    const devices = await workerDevices();
    const running = devices.filter((d) => d.running && d.index !== idx).length;
    if (!devices.find((d) => d.index === idx)?.running && running >= config.serverPhonesRunningMax) {
      throw new CommandError(409, `Máy chủ đang chạy tối đa ${config.serverPhonesRunningMax} điện thoại, hãy tắt bớt máy khác.`);
    }
  }
  if (cmd.action === 'remove') return (ok) => ok && store.removeServerPhone(idx);
  return () => {};
}

/** Deletes a user's server phones from the worker (account deleted). */
function removeServerPhonesOf(userId) {
  for (const idx of store.serverPhonesOf(userId)) {
    serverWorker?.request({ type: 'cmd', action: 'remove', index: idx }, 90000).catch(() => {});
  }
}

/** Drops live connections that lost their right to exist (key revoked, user disabled, …). */
function kickAgents(predicate, reason) {
  for (const agent of agents.values()) if (predicate(agent)) agent.ws.close(4001, reason);
}

function kickViewers(userId, reason) {
  for (const v of viewers) if (v.userId === userId) v.ws.close(4001, reason);
}

async function listDevices(user) {
  const userId = user.id;
  const names = new Map(store.listMachines(userId).map((m) => [m.id, m.name]));
  const mine = [...agents.values()].filter((a) => a.userId === userId);
  const results = await Promise.all(
    mine.map(async (agent) => {
      const name = names.get(agent.machineId) ?? '?';
      try {
        const { devices } = await agent.request({ type: 'devices' });
        return devices.map((d) => ({ ...d, id: d.id ? `${agent.machineId}/${d.id}` : null, agent: name, machine: agent.machineId }));
      } catch (err) {
        console.warn(`agent ${agentLabel(agent)}: ${err.message}`);
        return [];
      }
    }),
  );
  const server = config.workerKey ? await serverDevices(user) : [];
  return { devices: [...results.flat(), ...server], agents: mine.map((a) => names.get(a.machineId) ?? '?'), server: serverInfo(user) };
}

// ---------------------------------------------------------------- commands and APK jobs

/** The user's online agent for a machine id, or null. */
function userAgent(user, machineId) {
  // Per-phone access to the server worker is checked command by command (prepareServerCommand).
  if (machineId === SERVER_MACHINE) return serverWorker;
  const agent = agents.get(machineId);
  return agent?.userId === user.id ? agent : null;
}

class CommandError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Runs one command on a PC (`{ type: 'cmd', action, ... }` → reply); throws CommandError. */
async function runAgentCommand(user, machineId, cmd, timeoutMs = 30000) {
  cmd = { ...cmd };
  const settle = machineId === SERVER_MACHINE ? await prepareServerCommand(user, cmd) : () => {};
  const agent = userAgent(user, machineId);
  if (!agent) throw new CommandError(409, 'PC đang offline.');
  let reply;
  try {
    reply = await agent.request({ type: 'cmd', ...cmd }, timeoutMs);
  } catch (err) {
    // Timed out: the worker may still finish (a long copy); keep a reserved phone in that case.
    const timedOut = err.message === 'agent request timed out';
    settle(timedOut && (cmd.action === 'create' || cmd.action === 'copy'));
    throw new CommandError(504, timedOut ? 'PC không phản hồi (quá thời gian, hoặc agent cũ: hãy cập nhật ldremote.exe).' : 'PC mất kết nối.');
  }
  settle(!reply.error);
  if (reply.error) throw new CommandError(400, reply.error);
  return reply;
}

/** HTTP form of runAgentCommand: sends the error response itself and returns null on failure. */
async function agentCommand(res, user, machineId, cmd, timeoutMs = 30000) {
  try {
    return await runAgentCommand(user, machineId, cmd, timeoutMs);
  } catch (err) {
    if (!(err instanceof CommandError)) throw err;
    sendJson(res, err.status, { error: err.message });
    return null;
  }
}

const JOB_TTL_MS = 3600 * 1000;
const jobs = new Map(); // job id → { id, userId, agent, file, state, progress, message, finished, updatedAt }

function finishJob(job, state, message = '') {
  Object.assign(job, { state, message, finished: true, progress: state === 'done' ? 1 : job.progress, updatedAt: Date.now() });
  // The file is only needed until the agent has it; free the disk right away.
  rm(job.file, { force: true }).catch(() => {});
}

/** Progress reported by an agent: `{ type: 'job', job, state, progress?, message? }`. */
function jobUpdate(agent, msg) {
  const job = jobs.get(msg.job);
  if (!job || job.agent !== agent || job.finished) return;
  const message = String(msg.message ?? '').slice(0, 300);
  if (msg.state === 'done' || msg.state === 'error') {
    console.log(`job ${job.id.slice(0, 8)} ${msg.state}${message ? `: ${message}` : ''}`);
    return finishJob(job, msg.state, message);
  }
  if (!['downloading', 'installing'].includes(msg.state)) return;
  Object.assign(job, {
    state: msg.state,
    progress: typeof msg.progress === 'number' ? Math.max(0, Math.min(1, msg.progress)) : null,
    message,
    updatedAt: Date.now(),
  });
  // A downloaded file is no longer needed.
  if (msg.state === 'installing') rm(job.file, { force: true }).catch(() => {});
}

setInterval(() => {
  for (const job of jobs.values()) {
    if (Date.now() - job.updatedAt < JOB_TTL_MS) continue;
    if (!job.finished) finishJob(job, 'error', 'quá thời gian');
    jobs.delete(job.id);
  }
}, 60e3).unref();

/** POST …/instances/:index/apk: stores the upload, then asks the agent to fetch and install it. */
async function handleApkUpload(req, res, user, machineId, index) {
  if (machineId === SERVER_MACHINE && !ownsServerPhone(user, index)) return sendJson(res, 404, { error: 'Không có điện thoại này.' });
  const agent = userAgent(user, machineId);
  if (!agent) return sendJson(res, 409, { error: 'PC đang offline.' });
  const size = Number(req.headers['content-length']);
  if (!size) return sendJson(res, 411, { error: 'Thiếu kích thước file.' });
  if (size > config.apkMaxBytes) return sendJson(res, 413, { error: `File quá lớn (tối đa ${Math.round(config.apkMaxBytes / 1048576)} MB).` });
  const name = apkName(req.headers['x-file-name']);
  const job = newJob(user, agent);
  const { id, file } = job;
  try {
    await mkdir(UPLOAD_DIR, { recursive: true });
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > size) req.destroy(new Error('body larger than Content-Length'));
    });
    await pipeline(req, createWriteStream(file));
    if (received !== size) throw new Error('incomplete upload');
  } catch (err) {
    finishJob(job, 'error', 'tải lên bị gián đoạn');
    console.warn(`apk upload failed: ${err.message}`);
    if (!res.headersSent) sendJson(res, 400, { error: 'Tải lên bị gián đoạn.' });
    return;
  }
  if (agent.ws.readyState !== agent.ws.OPEN) {
    finishJob(job, 'error', 'PC mất kết nối với server');
    return sendJson(res, 409, { error: 'PC đang offline.' });
  }
  dispatchApkJob(job, index, name, size);
  return sendJson(res, 200, { job: id });
}

function apkName(raw) {
  let name = cleanName(raw, 120) || 'app.apk';
  if (!/\.(apk|apks|xapk)$/i.test(name)) name += '.apk';
  return name;
}

function newJob(user, agent) {
  const id = randomUUID();
  const job = { id, userId: user.id, agent, file: join(UPLOAD_DIR, `${id}.apk`), state: 'uploading', progress: 0, message: '', finished: false, updatedAt: Date.now() };
  jobs.set(id, job);
  return job;
}

/** The file is on disk: hand the job to the agent (it downloads it from /agent/file). */
function dispatchApkJob(job, index, name, size) {
  Object.assign(job, { state: 'downloading', progress: 0, updatedAt: Date.now() });
  console.log(`job ${job.id.slice(0, 8)}: install "${name}" (${(size / 1048576).toFixed(1)} MB) on ${agentLabel(job.agent)} #${index}`);
  job.agent.send({ type: 'cmd', action: 'install-apk', job: job.id, index, name, size });
}

/** MCP install_apk: the relay downloads the URL (public addresses only), then a normal APK job. */
async function installApkFromUrl(user, machineId, index, url) {
  if (machineId === SERVER_MACHINE && !ownsServerPhone(user, index)) throw new ToolError('Không có điện thoại này.');
  const agent = userAgent(user, machineId);
  if (!agent) throw new ToolError('PC đang offline.');
  const job = newJob(user, agent);
  await mkdir(UPLOAD_DIR, { recursive: true });
  let got;
  try {
    got = await downloadToFile(url, job.file, { maxBytes: config.apkMaxBytes });
  } catch (err) {
    finishJob(job, 'error', `tải URL thất bại: ${err.message}`);
    throw new ToolError(`Không tải được APK: ${err.message}`);
  }
  if (agent.ws.readyState !== agent.ws.OPEN) {
    finishJob(job, 'error', 'PC mất kết nối với server');
    throw new ToolError('PC đang offline.');
  }
  dispatchApkJob(job, index, apkName(got.name), got.size);
  return job.id;
}

function jobStatus(user, id) {
  const job = jobs.get(id);
  if (!job || job.userId !== user.id) return null;
  return { state: job.state, progress: job.progress, message: job.message };
}

/** Machines of the user with their devices, for MCP list_devices. */
async function devicesByMachine(user) {
  const { devices } = await listDevices(user);
  const server = config.workerKey
    ? [{ machine: SERVER_MACHINE, name: SERVER_NAME, online: !!serverWorker, devices: devices.filter((d) => d.server).map((d) => ({ index: d.index, name: d.name, running: !!d.running, serial: d.id ? d.id.slice(d.id.indexOf('/') + 1) : null, adb: !!d.adb })) }]
    : [];
  return server.concat(store.listMachines(user.id).map((m) => ({
    machine: m.id,
    name: m.name,
    online: !!userAgent(user, m.id),
    devices: devices
      .filter((d) => d.machine === m.id)
      .map((d) => ({ index: d.index ?? null, name: d.name, running: !!d.running, serial: d.id ? d.id.slice(d.id.indexOf('/') + 1) : null, adb: !!d.adb })),
  })));
}

/** machine id (number or numeric string) or exact name → machine id of this user. */
function resolveMachine(user, value) {
  if (config.workerKey && (value === SERVER_MACHINE || value === '0' || (typeof value === 'string' && ['máy chủ', 'server'].includes(value.trim().toLowerCase())))) {
    return SERVER_MACHINE;
  }
  const machines = store.listMachines(user.id);
  if (Number.isInteger(value) || (typeof value === 'string' && /^\d+$/.test(value))) {
    const id = Number(value);
    if (machines.some((m) => m.id === id)) return id;
  }
  if (typeof value === 'string') {
    const found = machines.filter((m) => m.name.toLowerCase() === value.trim().toLowerCase());
    if (found.length === 1) return found[0].id;
    if (found.length > 1) throw new ToolError(`Có nhiều PC tên "${value}", dùng id.`);
  }
  throw new ToolError(`Không có PC "${value ?? ''}" (xem list_devices).`);
}

const mcpApi = {
  version: VERSION,
  PACKAGE_RE: null, // set below (declared later in the file)
  cleanName: (v, max) => cleanName(v, max),
  devices: devicesByMachine,
  resolveMachine,
  async command(user, machineId, cmd, timeoutMs) {
    try {
      return await runAgentCommand(user, machineId, cmd, timeoutMs);
    } catch (err) {
      throw err instanceof CommandError ? new ToolError(err.message) : err;
    }
  },
  installFromUrl: installApkFromUrl,
  jobStatus,
};

/** Agent side of an APK job: `/agent/file?job=` streams the stored upload as binary messages. */
function sendJobFile(ws, job) {
  const stream = createReadStream(job.file, { highWaterMark: 256 * 1024 });
  stream.on('data', (chunk) => {
    if (ws.readyState !== ws.OPEN) return stream.destroy();
    ws.send(chunk);
    if (ws.bufferedAmount > PIPE_HIGH_WATER * 4) {
      stream.pause();
      ws._socket.once('drain', () => stream.resume());
    }
  });
  stream.on('end', () => ws.close(1000));
  stream.on('error', () => ws.close(1011, 'file unavailable'));
  ws.on('close', () => stream.destroy());
}

const INSTANCE_ACTIONS = new Set(['launch', 'quit', 'reboot']);
const PACKAGE_RE = /^[A-Za-z][\w]*(\.[A-Za-z_][\w]*)+$/;
mcpApi.PACKAGE_RE = PACKAGE_RE;

/** LDPlayer management API (instances, screenshots, APKs, apps). Returns false when no route matched. */
async function handleMachineApi(req, res, user, path) {
  const { method } = req;
  let m;
  if ((m = path.match(/^\/api\/jobs\/([\w-]+)$/)) && method === 'GET') {
    const job = jobs.get(m[1]);
    if (!job || job.userId !== user.id) return sendJson(res, 404, { error: 'Không tìm thấy tác vụ.' });
    return sendJson(res, 200, { state: job.state, progress: job.progress, message: job.message });
  }
  if ((m = path.match(/^\/api\/machines\/(\d+)\/instances$/)) && method === 'POST') {
    const b = (await body(req)) ?? {};
    const name = cleanName(b.name, 40);
    if (!name) return sendJson(res, 400, { error: 'Tên máy không được trống.' });
    if (b.action !== 'create' && b.action !== 'copy') return sendJson(res, 400, { error: 'bad action' });
    const cmd = { action: b.action, name };
    if (b.action === 'copy') {
      if (!Number.isInteger(b.from) || b.from < 0) return sendJson(res, 400, { error: 'Thiếu máy nguồn.' });
      cmd.from = b.from;
    }
    const r = await agentCommand(res, user, Number(m[1]), cmd, 60000);
    return r && sendJson(res, 200, { ok: true, index: r.index ?? null, pending: !!r.pending });
  }
  if (!(m = path.match(/^\/api\/machines\/(\d+)\/instances\/(\d+)(\/.*)?$/))) return false;
  const machineId = Number(m[1]);
  const index = Number(m[2]);
  const rest = m[3] ?? '';

  if (rest === '' && method === 'PATCH') {
    const b = (await body(req)) ?? {};
    const name = cleanName(b.name, 40);
    if (!name) return sendJson(res, 400, { error: 'Tên máy không được trống.' });
    return (await agentCommand(res, user, machineId, { action: 'rename', index, name })) && sendJson(res, 200, { ok: true });
  }
  if (rest === '' && method === 'DELETE') {
    return (await agentCommand(res, user, machineId, { action: 'remove', index }, 90000)) && sendJson(res, 200, { ok: true });
  }
  if ((m = rest.match(/^\/(\w+)$/)) && INSTANCE_ACTIONS.has(m[1]) && method === 'POST') {
    return (await agentCommand(res, user, machineId, { action: m[1], index }, 60000)) && sendJson(res, 200, { ok: true });
  }
  if (rest === '/screenshot' && method === 'GET') {
    const r = await agentCommand(res, user, machineId, { action: 'screenshot', index }, 15000);
    if (!r) return;
    const img = Buffer.from(String(r.data ?? ''), 'base64');
    res.writeHead(200, { 'Content-Type': r.mime || 'image/jpeg', 'Content-Length': img.length, 'Cache-Control': 'no-store' });
    return res.end(img);
  }
  if (rest === '/apk' && method === 'POST') return handleApkUpload(req, res, user, machineId, index);
  if (rest === '/apps' && method === 'GET') {
    const r = await agentCommand(res, user, machineId, { action: 'apps', index }, 20000);
    return r && sendJson(res, 200, { apps: Array.isArray(r.apps) ? r.apps : [] });
  }
  if ((m = rest.match(/^\/apps\/([^/]+)(?:\/(launch|stop))?$/))) {
    const pkg = decodeURIComponent(m[1]);
    if (!PACKAGE_RE.test(pkg)) return sendJson(res, 400, { error: 'Tên gói không hợp lệ.' });
    const action = m[2] && method === 'POST' ? `app-${m[2]}` : !m[2] && method === 'DELETE' ? 'app-uninstall' : null;
    if (!action) return false;
    return (await agentCommand(res, user, machineId, { action, index, package: pkg }, 60000)) && sendJson(res, 200, { ok: true });
  }
  return false;
}

// ---------------------------------------------------------------- piping

const closeCode = (code) => (code >= 3000 && code <= 4999) || code === 1000 || code === 1011 ? code : 1000;

/** Forwards messages both ways; when one side's send buffer fills up, stops reading the other. */
function pipe(a, b) {
  const forward = (from, to) => {
    let paused = false;
    from.on('message', (data, isBinary) => {
      if (to.readyState !== to.OPEN) return;
      to.send(data, { binary: isBinary });
      if (!paused && to.bufferedAmount > PIPE_HIGH_WATER) {
        paused = true;
        from._socket.pause();
        to._socket.once('drain', () => {
          paused = false;
          from._socket.resume();
        });
      }
    });
    from.on('close', (code, reason) => to.close(closeCode(code), reason.toString()));
  };
  forward(a, b);
  forward(b, a);
}

// ---------------------------------------------------------------- http API

const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role });

async function body(req) {
  try {
    return await readJsonBody(req);
  } catch {
    return null;
  }
}

/** Account API for a logged-in user. Returns false when no route matched. */
async function handleUserApi(req, res, user, path) {
  const { method } = req;
  let m;

  if (path === '/api/session') return sendJson(res, 200, { user: publicUser(user) });
  if (path === '/api/devices' && method === 'GET') return sendJson(res, 200, await listDevices(user));

  if (path === '/api/password' && method === 'POST') {
    const b = await body(req);
    if (!b || !(await verifyPasswordHash(String(b.current ?? ''), user.password_hash))) {
      return sendJson(res, 400, { error: 'Mật khẩu hiện tại không đúng.' });
    }
    const error = validateCredentials(user.username, b.password);
    if (error) return sendJson(res, 400, { error });
    store.setPassword(user.id, await hashPassword(b.password));
    store.deleteUserSessions(user.id, auth.token(req)); // log out every other browser
    return sendJson(res, 200, { ok: true });
  }

  // ---- API keys
  if (path === '/api/keys' && method === 'GET') return sendJson(res, 200, { keys: store.listApiKeys(user.id) });
  if (path === '/api/keys' && method === 'POST') {
    const b = await body(req);
    const name = String(b?.name ?? '').trim().slice(0, 60) || 'Key';
    if (store.listApiKeys(user.id).length >= 50) return sendJson(res, 400, { error: 'Tối đa 50 key.' });
    const { id, key } = store.createApiKey(user.id, name);
    return sendJson(res, 200, { id, key, name });
  }
  if ((m = path.match(/^\/api\/keys\/(\d+)$/)) && method === 'DELETE') {
    const id = Number(m[1]);
    if (!store.deleteApiKey(user.id, id)) return sendJson(res, 404, { error: 'not found' });
    kickAgents((a) => a.keyId === id, 'api key revoked');
    return sendJson(res, 200, { ok: true });
  }

  // ---- machines (PCs)
  if (path === '/api/machines' && method === 'GET') {
    const machines = store.listMachines(user.id).map((mc) => ({ ...mc, online: agents.get(mc.id)?.userId === user.id }));
    return sendJson(res, 200, { machines });
  }
  if ((m = path.match(/^\/api\/machines\/(\d+)$/))) {
    const id = Number(m[1]);
    if (method === 'PATCH') {
      const b = await body(req);
      const name = cleanName(b?.name, 40);
      if (!name) return sendJson(res, 400, { error: 'Tên không được trống.' });
      return store.renameMachine(user.id, id, name) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'not found' });
    }
    if (method === 'DELETE') {
      if (!store.deleteMachine(user.id, id)) return sendJson(res, 404, { error: 'not found' });
      kickAgents((a) => a.machineId === id && a.userId === user.id, 'machine removed');
      return sendJson(res, 200, { ok: true });
    }
  }

  // ---- admin
  if (path.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'forbidden' });
    if (path === '/api/admin/users' && method === 'GET') {
      const online = new Map();
      for (const a of agents.values()) online.set(a.userId, (online.get(a.userId) ?? 0) + 1);
      const users = store.listUsers().map((u) => ({ ...u, online: online.get(u.id) ?? 0 }));
      return sendJson(res, 200, { users, allowRegister: config.allowRegister });
    }
    if ((m = path.match(/^\/api\/admin\/users\/(\d+)$/))) {
      const id = Number(m[1]);
      const target = store.userById(id);
      if (!target) return sendJson(res, 404, { error: 'not found' });
      if (id === user.id) return sendJson(res, 400, { error: 'Không tự khoá, đổi quyền hay xoá chính mình.' });
      if (method === 'PATCH') {
        const b = (await body(req)) ?? {};
        if (b.status !== undefined && !['active', 'disabled'].includes(b.status)) return sendJson(res, 400, { error: 'bad status' });
        if (b.role !== undefined && !['user', 'admin'].includes(b.role)) return sendJson(res, 400, { error: 'bad role' });
        if (b.password !== undefined) {
          const error = validateCredentials(target.username, b.password);
          if (error) return sendJson(res, 400, { error });
        }
        if (b.status) {
          store.setUserStatus(id, b.status);
          if (b.status !== 'active') {
            store.deleteUserSessions(id);
            kickAgents((a) => a.userId === id, 'account disabled');
            kickViewers(id, 'account disabled');
          }
        }
        if (b.role) store.setUserRole(id, b.role);
        if (b.password !== undefined) {
          store.setPassword(id, await hashPassword(b.password));
          store.deleteUserSessions(id);
        }
        const changes = Object.keys(b).filter((k) => ['status', 'role', 'password'].includes(k));
        console.log(`admin "${user.username}" updated "${target.username}": ${changes.map((k) => (k === 'password' ? k : `${k}=${b[k]}`)).join(', ')}`);
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        removeServerPhonesOf(id);
        store.deleteUser(id);
        kickAgents((a) => a.userId === id, 'account deleted');
        kickViewers(id, 'account deleted');
        console.log(`admin "${user.username}" deleted user "${target.username}"`);
        return sendJson(res, 200, { ok: true });
      }
    }
  }
  return false;
}

/** Owner of a Bearer API key as a request user (machine API and MCP only, never account routes). */
function keyUser(req) {
  if (!/^Bearer\s/i.test(req.headers.authorization ?? '')) return null;
  const owner = agentOwner(req);
  if (!owner || owner.worker) return null;
  if (owner.key_id) store.touchApiKey(owner.key_id);
  // The account's real role: an admin's key (an AI agent on MCP) may use the server phones' shell.
  return { id: owner.user_id, username: owner.username, role: owner.role === 'admin' ? 'admin' : 'user', viaKey: true };
}

async function handleRequest(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/mcp') {
    const user = keyUser(req);
    if (!user) return sendJson(res, 401, { error: 'API key required (Authorization: Bearer ldr_…)' }, { 'WWW-Authenticate': 'Bearer' });
    return handleMcp(req, res, user, mcpApi);
  }
  if (pathname.startsWith('/api/')) {
    // Scripts and AI agents: an API key may drive the machine API (not the account API).
    const byKey = !req.headers.cookie && keyUser(req);
    if (byKey) {
      if ((await handleMachineApi(req, res, byKey, pathname)) === false) sendJson(res, 404, { error: 'not found' });
      return;
    }
    // The session cookie is SameSite=Strict; also refuse state changes announced from another site.
    if (req.method !== 'GET' && req.headers.origin && !auth.isSameOrigin(req)) return sendJson(res, 403, { error: 'bad origin' });
    if (pathname === '/api/config') {
      return sendJson(res, 200, { allowRegister: config.allowRegister });
    }
    if (pathname === '/api/login' && req.method === 'POST') return auth.handleLogin(req, res);
    if (pathname === '/api/register' && req.method === 'POST') return auth.handleRegister(req, res);
    if (pathname === '/api/logout' && req.method === 'POST') return auth.handleLogout(req, res);
    const user = auth.user(req);
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    if ((await handleUserApi(req, res, user, pathname)) !== false) return;
    if ((await handleMachineApi(req, res, user, pathname)) === false) sendJson(res, 404, { error: 'not found' });
    return;
  }
  return serveStatic(req, res, PUBLIC_DIR);
}

const server = createServer((req, res) =>
  handleRequest(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }),
);

// ---------------------------------------------------------------- websockets

// Agents answer pull_file / adb binary output with up to 8 MB of base64 in one message.
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32 << 20 });

function reject(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
}

function accept(req, socket, head, onOpen) {
  wss.handleUpgrade(req, socket, head, (ws) => {
    socket.setKeepAlive(true, 5000);
    socket.setNoDelay(true);
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', (err) => console.warn('websocket error:', err.message));
    onOpen(ws);
  });
}

/** The (active) owner of the API key in the Authorization header, or undefined. */
function agentOwner(req) {
  const key = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!key) return undefined;
  if (config.workerKey && safeEqual(key, config.workerKey)) return { worker: true, key_id: null, user_id: null, username: 'server worker' };
  if (config.legacyAgentKey && safeEqual(key, config.legacyAgentKey)) {
    const admin = store.firstAdmin();
    return admin && { key_id: null, user_id: admin.id, username: admin.username };
  }
  return store.apiKeyOwner(key);
}

function cleanName(value, max) {
  let s = String(value ?? '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // not percent-encoded
  }
  return s.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, max);
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const ip = auth.clientIp(req);

  if (url.pathname === '/agent') {
    const owner = agentOwner(req);
    if (owner?.worker) return accept(req, socket, head, (ws) => registerWorker(ws, ip));
    const name = cleanName(req.headers['x-agent-name'], 40);
    // Agents without a machine id (older versions) are told apart by name.
    const machineId = cleanName(req.headers['x-machine-id'], 64) || name;
    if (!owner || !name) {
      console.warn(`rejected agent connection from ${ip} (${owner ? 'no name' : 'bad key'})`);
      return reject(socket, '401 Unauthorized');
    }
    const machine = store.upsertMachine({ userId: owner.user_id, machineId, name, keyId: owner.key_id, ip });
    return accept(req, socket, head, (ws) => registerAgent(owner, machine, ws, ip));
  }

  if (url.pathname === '/agent/file') {
    const job = jobs.get(url.searchParams.get('job') ?? '');
    const owner = agentOwner(req);
    const allowed = owner && (owner.worker ? job?.agent === serverWorker : owner.user_id === job?.userId);
    if (!job || job.finished || !allowed) return reject(socket, '404 Not Found');
    return accept(req, socket, head, (ws) => sendJobFile(ws, job));
  }

  if (url.pathname === '/agent/channel') {
    const id = url.searchParams.get('id');
    const channel = channels.get(id);
    const owner = agentOwner(req);
    const allowed = owner && (owner.worker ? channel?.agent === serverWorker : channel?.agent !== serverWorker && owner.user_id === channel?.agent.userId);
    if (!channel || !allowed) return reject(socket, '401 Unauthorized');
    channels.delete(id);
    clearTimeout(channel.timer);
    return accept(req, socket, head, (ws) => {
      if (channel.viewer.readyState !== channel.viewer.OPEN) return ws.close(1000);
      pipe(channel.viewer, ws);
    });
  }

  if (url.pathname === '/ws') {
    const user = auth.user(req);
    if (!user || !auth.isSameOrigin(req)) return reject(socket, '401 Unauthorized');
    const device = url.searchParams.get('device') ?? '';
    const slash = device.indexOf('/');
    const machine = Number(device.slice(0, slash));
    const serial = device.slice(slash + 1);
    const found = machine === SERVER_MACHINE ? (ownsServerPhone(user, indexForSerial(serial)) ? serverWorker : null) : agents.get(machine);
    const agent = machine === SERVER_MACHINE || found?.userId === user.id ? found : null;
    return accept(req, socket, head, (viewer) => {
      const entry = { ws: viewer, userId: user.id };
      viewers.add(entry);
      viewer.on('close', () => viewers.delete(entry));
      if (slash <= 0 || !agent) {
        viewer.send(JSON.stringify({ type: 'status', state: 'stopped', message: 'PC (agent) đang offline' }));
        return viewer.close(4404, 'agent offline');
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        channels.delete(id);
        viewer.send(JSON.stringify({ type: 'status', state: 'stopped', message: 'agent không phản hồi' }));
        viewer.close(4504, 'agent timeout');
      }, CHANNEL_TIMEOUT_MS);
      channels.set(id, { viewer, agent, timer });
      viewer.on('close', () => {
        if (channels.delete(id)) clearTimeout(timer);
      });
      agent.send({ type: 'open', channel: id, serial, ice: iceServers(user.id) });
    });
  }

  reject(socket, '404 Not Found');
});

// Drop half-open connections (sleeping phones, dead NAT mappings) within ~10 s, so a stalled
// viewer or agent reconnects quickly instead of freezing until TCP gives up.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

setInterval(() => store.purgeExpiredSessions(), 3600 * 1000).unref();

// Leftovers from before a restart belong to jobs that no longer exist.
rmSync(UPLOAD_DIR, { recursive: true, force: true });

server.listen(config.port, config.host, () => {
  console.log(`relay listening on http://${config.host}:${config.port} (trust proxy: ${config.trustProxy})`);
  console.log(config.turnSecret ? `TURN: ${config.turnHost}:${config.turnPort}` : 'TURN: not configured (WebRTC may fail on mobile networks)');
  if (config.workerKey) {
    console.log(`server phones: max ${config.serverPhonesMax}, ${config.serverPhonesPerUser} per user, ${config.serverPhonesRunningMax} running`);
  }
});
