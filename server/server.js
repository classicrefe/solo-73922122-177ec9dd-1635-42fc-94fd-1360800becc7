/*
 * 协同提花色格服务端。
 * - Node 内置 http 提供静态页面；ws 提供 WebSocket。
 * - 全局只有一份引擎状态：操作按服务端“首次收下”的顺序分配 seq 并生效，
 *   同格多笔按 seq 叠色。
 * - 每个操作带唯一 id：重复提交拒绝（duplicate），保证重发只生效一次。
 * - 重连/首连发送全量 snapshot，客户端据此对账并按本机顺序补交未确认操作。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Engine = require('../shared/engine.js');
const Weaving = require('../shared/weaving.js');

const PORT = parseInt(process.env.PORT || '8080', 10);
const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');
const STATIONS = ['A', 'B'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

const state = Engine.createInitialState();
const weaving = Weaving.createInitialWeaving();
const clients = new Map(); // station -> ws

// 当前织样视图（每次改色或领织动作后重算并广播，两工位看到同一份核对结果）
function currentWeaveView() {
  return Weaving.buildView(weaving, state);
}

function weavePayload() {
  return {
    snapshot: Engine.toSnapshot(state),
    weaving: Weaving.toSnapshot(weaving),
    weaveView: currentWeaveView(),
    peerCount: clients.size
  };
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, seq: state.seq, weaveSeq: weaving.seq, peers: clients.size }));
    return;
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';

  // 只允许 public 与 shared 下的白名单路径，禁止目录穿越
  let baseDir;
  if (rel.startsWith('/shared/')) baseDir = SHARED_DIR;
  else baseDir = PUBLIC_DIR;
  const filePath = path.normalize(path.join(baseDir, rel.replace(/^\/(shared\/)?/, '')));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  serveFile(res, filePath);
});

const wss = new WebSocketServer({ server, path: '/ws' });

function peerCount() {
  return clients.size;
}

function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const ws of wss.clients) {
    if (ws.readyState === ws.OPEN) ws.send(text);
  }
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function isId(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 128;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.station = null;
  ws.on('pong', () => { ws.isAlive = true; });

  const helloTimer = setTimeout(() => {
    if (ws.station === null) {
      closeWith(ws, 4000, '未在规定时间内选择工位');
    }
  }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      send(ws, { type: 'error', reason: '消息不是合法 JSON' });
      return;
    }

    if (msg.type === 'hello') {
      const author = String(msg.author || '');
      if (!STATIONS.includes(author)) {
        send(ws, { type: 'error', reason: '工位必须是 A 或 B' });
        closeWith(ws, 4000, '非法工位');
        return;
      }
      // 同工位新连接顶掉旧连接（浏览器刷新/快速重连场景）
      const old = clients.get(author);
      if (old && old !== ws && old.readyState === old.OPEN) {
        closeWith(old, 4002, '同工位在别处接入，旧连接已关闭');
      }
      clearTimeout(helloTimer);
      ws.station = author;
      clients.set(author, ws);
      send(ws, { type: 'snapshot', ...weavePayload() });
      broadcast({ type: 'presence', peerCount: peerCount() });
      return;
    }

    if (ws.station === null) {
      send(ws, { type: 'error', reason: '请先发送 hello 选择工位' });
      return;
    }

    if (msg.type === 'op') {
      const op = msg.op;
      if (!op || typeof op !== 'object') {
        send(ws, { type: 'error', reason: '操作格式错误' });
        return;
      }
      // 工位身份以连接为准，不信任报文里的 author
      op.author = ws.station;
      const check = Engine.validateOp(state, op, STATIONS);
      if (!check.ok) {
        send(ws, {
          type: 'error',
          opId: op.id,
          duplicate: !!check.duplicate,
          reason: check.reason
        });
        return;
      }
      const record = Engine.applyOp(state, op); // 整笔一起生效，分配全局 seq
      send(ws, { type: 'ack', opId: record.id, seq: record.seq });
      broadcast({ type: 'op', op: record, peerCount: peerCount() });
      // 改色/撤销/恢复都可能改变已织行的核对结果：重算并向两工位广播
      broadcast({ type: 'weaveUpdate', weaveView: currentWeaveView(), peerCount: peerCount() });
      return;
    }

    if (msg.type === 'weave') {
      const action = msg.action;
      if (!action || typeof action !== 'object') {
        send(ws, { type: 'error', reason: '领织请求格式错误' });
        return;
      }
      // 工位身份以连接为准，不信任报文里的 station
      action.station = ws.station;
      if (action.kind === 'claim' && !isId(action.ticketId)) {
        // 允许客户端不预生成行单 id：服务端补一个
        action.ticketId = 'ticket-' + Date.now().toString(36) + '-' +
          Math.random().toString(36).slice(2, 10);
      }
      const check = Weaving.validateAction(weaving, state, action);
      if (!check.ok) {
        send(ws, {
          type: 'weaveError',
          reqId: action.reqId,
          duplicate: !!check.duplicate,
          reason: check.reason
        });
        return;
      }
      const ticket = Weaving.applyAction(weaving, state, action);
      send(ws, {
        type: 'weaveAck',
        reqId: action.reqId,
        kind: action.kind,
        ticketId: action.ticketId,
        ticket: ticket
      });
      broadcast({ type: 'weaveUpdate', weaveView: currentWeaveView(), peerCount: peerCount() });
      return;
    }

    if (msg.type === 'resync') {
      send(ws, { type: 'snapshot', ...weavePayload() });
      return;
    }

    send(ws, { type: 'error', reason: '未知消息类型: ' + msg.type });
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (ws.station && clients.get(ws.station) === ws) {
      clients.delete(ws.station);
      broadcast({ type: 'presence', peerCount: peerCount() });
    }
  });

  ws.on('error', () => { /* 由 close 统一清理 */ });
});

function closeWith(ws, code, reason) {
  try { ws.close(code, reason); } catch (_) { /* ignore */ }
}

// 心跳：清理断连但未触发 close 的连接
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* ignore */ }
  }
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`提花协同演示已启动: http://localhost:${PORT}  (WebSocket 路径 /ws)`);
});

module.exports = {
  server, wss, state, weaving, currentWeaveView,
  // 仅供测试：重置两个域的内存状态
  resetForTests() {
    const fresh = Engine.createInitialState();
    Object.keys(state).forEach((k) => delete state[k]);
    Object.assign(state, fresh);
    const freshWeave = Weaving.createInitialWeaving();
    Object.keys(weaving).forEach((k) => delete weaving[k]);
    Object.assign(weaving, freshWeave);
  }
};
