'use strict';
/*
 * VLESS over WebSocket —— 零依赖单文件服务端
 * 专为 Render / Railway / Koyeb 这类免费 PaaS 设计：只要是个能跑 node 的 HTTP 服务就能用。
 *
 * 环境变量：
 *   UUID     必填，客户端用的 UUID（36 位带横线或 32 位纯十六进制都行）
 *   WS_PATH  可选，WebSocket 路径，默认 /ws（客户端必须一致）
 *   PORT     PaaS 会自动注入，本地默认 8080
 *
 * 协议：VLESS（无加密，安全性由外层 TLS 提供）+ WebSocket 二进制帧
 * 支持：TCP 转发（CMD=1）、域名/IPv4/IPv6 目标；UDP 与 mux 不支持（客户端关掉即可）
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const WS_PATH = (process.env.WS_PATH || '/ws').replace(/\?.*$/, '');
const RAW_UUID = (process.env.UUID || '').trim();

const UUID_HEX = RAW_UUID.replace(/-/g, '').toLowerCase();
if (!/^[0-9a-f]{32}$/.test(UUID_HEX)) {
  console.error('[fatal] 环境变量 UUID 不合法。请填 36 位 UUID，例如：');
  console.error('        UUID=8f3a1c92-5d4e-4b71-9a06-2c7be5d1f8a3');
  process.exit(1);
}
const UUID_BIN = Buffer.from(UUID_HEX, 'hex');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BUF = 4 * 1024 * 1024;   // 单连接缓冲上限，防内存打爆

// ---------------- WebSocket 帧编解码（不引第三方库，省得 npm install 出岔子） ----------------

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  head[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([head, payload]);
}

// 从缓冲区里切一个帧出来；不够就返回 null
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off);
    off += 2;
  } else if (len === 127) {
    if (buf.length < off + 8) return null;
    const hi = buf.readUInt32BE(off);
    const lo = buf.readUInt32BE(off + 4);
    if (hi !== 0) return null; // 4GB 以上的帧，直接放弃
    len = lo;
    off += 8;
  }
  let maskKey = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    maskKey = buf.slice(off, off + 4);
    off += 4;
  }
  if (buf.length < off + len) return null;
  let payload = buf.slice(off, off + len);
  if (masked && len > 0) {
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) out[i] = payload[i] ^ maskKey[i & 3];
    payload = out;
  }
  return { fin, opcode, payload, total: off + len };
}

// ---------------- VLESS 请求头解析 ----------------

function fmtIPv6(b) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  return parts.join(':');
}

// 返回 {consumed, cmd, port, addr} 或 null（数据还不够）
function parseVlessHeader(b) {
  if (b.length < 18) return null;
  const optLen = b[17];
  let off = 18 + optLen;
  if (b.length < off + 4) return null;
  const cmd = b[off];
  const port = b.readUInt16BE(off + 1);
  const atyp = b[off + 3];
  off += 4;

  let addr = null;
  if (atyp === 1) {
    if (b.length < off + 4) return null;
    addr = Array.from(b.slice(off, off + 4)).join('.');
    off += 4;
  } else if (atyp === 2) {
    if (b.length < off + 1) return null;
    const l = b[off];
    if (b.length < off + 1 + l) return null;
    addr = b.slice(off + 1, off + 1 + l).toString('utf8');
    off += 1 + l;
  } else if (atyp === 3) {
    if (b.length < off + 16) return null;
    addr = fmtIPv6(b.slice(off, off + 16));
    off += 16;
  } else {
    return { bad: true };
  }

  const uuid = b.slice(1, 17);
  const ver = b[0];
  return { ver, uuid, cmd, port, atyp, addr, consumed: off };
}

// ---------------- 一条 WebSocket 连接 = 一条隧道 ----------------

function handleTunnel(ws) {
  const sock = ws.socket;
  let acc = Buffer.alloc(0);
  let target = null;
  let headerDone = false;
  let closed = false;

  const send = (buf) => { try { sock.write(buf); } catch (_) { } };

  const close = (why) => {
    if (closed) return;
    closed = true;
    try { target && target.destroy(); } catch (_) { }
    try { sock.destroy(); } catch (_) { }
  };

  // 心跳：PaaS / CDN 的空闲超时大概 55~100 秒，不 ping 会被悄悄掐掉
  const pinger = setInterval(() => { if (!closed) send(encodeFrame(0x9, Buffer.alloc(0))); }, 25000);
  sock.on('close', () => { closed = true; clearInterval(pinger); try { target && target.destroy(); } catch (_) { } });
  sock.on('error', () => close('socket error'));
  sock.on('timeout', () => close('timeout'));

  function startTunnel(h, rest) {
    headerDone = true;
    if (!h.uuid.equals(UUID_BIN)) { close('uuid mismatch'); return; }
    if (h.cmd !== 1) { close('unsupported cmd ' + h.cmd); return; }  // 只支持 TCP

    target = net.connect({ host: h.addr, port: h.port }, () => {
      // VLESS 响应头：version=0, addonLen=0
      send(encodeFrame(0x2, Buffer.from([0, 0])));
      if (rest && rest.length) { try { target.write(rest); } catch (_) { } }
    });
    target.setNoDelay(true);
    target.on('data', (d) => send(encodeFrame(0x2, d)));
    target.on('close', () => close('target closed'));
    target.on('error', () => close('target error'));
  }

  sock.on('data', (chunk) => {
    if (closed) return;
    acc = Buffer.concat([acc, chunk]);
    if (acc.length > MAX_BUF) { close('buffer overflow'); return; }

    while (!closed) {
      const f = decodeFrame(acc);
      if (!f) break;
      acc = acc.slice(f.total);

      if (f.opcode === 0x8) { close('client close'); return; }
      if (f.opcode === 0x9) { send(encodeFrame(0xA, f.payload)); continue; }
      if (f.opcode === 0xA) continue;
      if (!f.payload.length) continue;

      if (!headerDone) {
        acc = Buffer.concat([f.payload, acc]);   // 把帧载荷塞回主缓冲，按字节流解析头
        const h = parseVlessHeader(acc);
        if (!h) break;
        if (h.bad) { close('bad atyp'); return; }
        const rest = acc.slice(h.consumed);
        acc = Buffer.alloc(0);
        startTunnel(h, rest);
        return;
      }
      try { target.write(f.payload); } catch (_) { close('write fail'); }
    }
  });
}

// ---------------- HTTP 入口 ----------------

function requestHandler(req, res) {
  // 普通访问给个无害页面，看起来就是个普通小站
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('ok\n');
}

// 想自己在 VPS 上跑 HTTPS 直连（不经 PaaS 反代）时，给这两个环境变量就自动切成 TLS
//   TLS_CERT=/path/cert.pem  TLS_KEY=/path/key.pem
//   TLS_PFX=/path/site.pfx   TLS_PFX_PASS=密码      （二选一）
let server;
if (process.env.TLS_PFX) {
  server = https.createServer(
    { pfx: fs.readFileSync(process.env.TLS_PFX), passphrase: process.env.TLS_PFX_PASS || '' },
    requestHandler
  );
} else if (process.env.TLS_CERT && process.env.TLS_KEY) {
  server = https.createServer(
    { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) },
    requestHandler
  );
} else {
  server = http.createServer(requestHandler);
}

server.on('upgrade', (req, socket) => {
  const urlPath = (req.url || '').split('?')[0];
  const key = req.headers['sec-websocket-key'];
  if (urlPath !== WS_PATH || !key) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  socket.setNoDelay(true);
  socket.setTimeout(0);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n'
  );
  handleTunnel({ socket });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('[ok] vless-ws listening on :' + PORT + '  path=' + WS_PATH);
  console.log('[ok] uuid=' + UUID_HEX.slice(0, 8) + '...(已隐藏)');
});

// 部署平台的健康检查 / 意外异常兜底
process.on('uncaughtException', (e) => console.error('[uncaught]', e && e.message));
process.on('unhandledRejection', (e) => console.error('[reject]', e && e.message));
