// Downloads a file from a URL an API caller gave us (MCP `install_apk`), without letting that URL
// reach this server's own network: every connection's resolved address is checked, including
// after redirects, so localhost / LAN / cloud metadata addresses are refused.
import { lookup as dnsLookup } from 'node:dns';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(net, bits, 'ipv4');
// (Not ::ffff:0:0/96: BlockList matches every IPv4 address against it. Mapped addresses are
// unwrapped below instead.)
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(net, bits, 'ipv6');
}

export function isPublicAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) address = mapped[1];
  const family = isIP(address);
  return family !== 0 && !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** dns.lookup that refuses non-public addresses (used by http.request, so it covers every hop). */
function safeLookup(hostname, options, callback) {
  // Node's http asks for all addresses (happy eyeballs) or just one, depending on version/options.
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || !addresses.length) return callback(new Error(`địa chỉ ${bad?.address ?? hostname} không được phép`));
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * Saves `url` to `file`. Resolves with { size, name } (name from the URL or Content-Disposition).
 * Rejects on non-http(s) URLs, private addresses, more than `maxBytes`, or `timeoutMs` overall.
 */
export async function downloadToFile(url, file, { maxBytes, timeoutMs = 15 * 60e3, maxRedirects = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = new URL(url);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('chỉ hỗ trợ URL http/https');
    if (isIP(current.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(current.hostname.replace(/^\[|\]$/g, ''))) {
      throw new Error('địa chỉ nội bộ không được phép');
    }
    const res = await new Promise((resolve, reject) => {
      const lib = current.protocol === 'https:' ? https : http;
      const req = lib.get(current, { lookup: safeLookup, headers: { 'User-Agent': 'ldplayer-remote-relay' } }, resolve);
      req.setTimeout(Math.max(1000, deadline - Date.now()), () => req.destroy(new Error('quá thời gian tải')));
      req.on('error', reject);
    });
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current);
      continue;
    }
    if (res.statusCode !== 200) {
      res.resume();
      throw new Error(`máy chủ trả về HTTP ${res.statusCode}`);
    }
    const declared = Number(res.headers['content-length'] ?? 0);
    if (maxBytes && declared > maxBytes) {
      res.resume();
      throw new Error(`file quá lớn (${Math.round(declared / 1048576)} MB)`);
    }
    let size = 0;
    res.on('data', (chunk) => {
      size += chunk.length;
      if (maxBytes && size > maxBytes) res.destroy(new Error('file quá lớn'));
    });
    const timer = setTimeout(() => res.destroy(new Error('quá thời gian tải')), Math.max(1000, deadline - Date.now()));
    try {
      await pipeline(res, createWriteStream(file));
    } catch (err) {
      await rm(file, { force: true });
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const disposition = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(res.headers['content-disposition'] ?? '');
    const name = decodeURIComponent(disposition?.[1] ?? current.pathname.split('/').pop() ?? '') || 'app.apk';
    return { size, name };
  }
  throw new Error('quá nhiều lần chuyển hướng');
}
