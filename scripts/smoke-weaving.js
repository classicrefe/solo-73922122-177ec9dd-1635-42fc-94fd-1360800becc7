#!/usr/bin/env node
/*
 * 逐行领织线协议冒烟：对已运行的服务端验证 weave 消息流。
 * 用法：node scripts/smoke-weaving.js [baseUrl]   默认 http://127.0.0.1:8080
 * 覆盖：快照织样视图、领取/开织/报织成、停发新单、改色核对差异、拆线、
 *       旧单迟到/重复回报拒绝、reqId 幂等、B 越权拒绝、重连快照。
 */
'use strict';

const WebSocket = require('ws');
const http = require('http');
const Pattern = require('../shared/pattern.js');

const base = process.argv[2] || 'http://127.0.0.1:8080';
const wsBase = base.replace(/^http/, 'ws') + '/ws';
const G = Pattern.GRID_SIZE;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ✓ ' + name);
  else { failures += 1; console.error('  ✗ ' + name + (extra ? ' -> ' + extra : '')); }
}

function open() {
  const ws = new WebSocket(wsBase);
  ws.messages = [];
  ws.on('message', (raw) => ws.messages.push(JSON.parse(raw.toString())));
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}
function waitFor(ws, type, filter, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('等待 ' + type + ' 超时')), timeoutMs);
    const tick = () => {
      const hit = ws.messages.find((m) => m.type === type && (!filter || filter(m)));
      if (hit) { clearTimeout(t); resolve(hit); } else setTimeout(tick, 15);
    };
    tick();
  });
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let reqN = 0;
function weave(ws, kind, extra) {
  reqN += 1;
  const action = Object.assign({ reqId: 'sw-' + reqN, kind, station: 'A' }, extra || {});
  ws.send(JSON.stringify({ type: 'weave', action }));
  return action;
}
// 按 reqId 精确匹配某个动作的应答，避免命中缓冲里的旧错误/旧应答
function waitAck(ws, reqId, kind) {
  return waitFor(ws, 'weaveAck', (m) => m.reqId === reqId && m.kind === kind);
}
function waitErr(ws, reqId) {
  return waitFor(ws, 'weaveError', (m) => m.reqId === reqId);
}
function rowFromSnapshot(snap, row) {
  // 用当前图算某行有效色号（底图 + 有效改色层）
  const grid = {};
  for (let r = 0; r < G; r++) grid[r] = {};
  snap.paints
    .filter((p) => p.active)
    .sort((a, b) => a.seq - b.seq)
    .forEach((p) => p.cells.forEach((c) => { grid[c.row][c.col] = p.color; }));
  const base2 = Pattern.buildGrid();
  const out = [];
  for (let c = 0; c < G; c++) out.push(grid[row][c] || base2[row][c].baseColor);
  return out;
}

(async () => {
  await new Promise((resolve, reject) => {
    http.get(base + '/healthz', (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        check('GET /healthz 返回 200 且含 weaveSeq',
          res.statusCode === 200 && 'weaveSeq' in JSON.parse(body));
        resolve();
      });
    }).on('error', reject);
  });

  const wsA = await open();
  wsA.send(JSON.stringify({ type: 'hello', author: 'A' }));
  let snapMsg = await waitFor(wsA, 'snapshot');
  let snap = snapMsg.snapshot;
  check('快照含 weaving 与 weaveView',
    Array.isArray(snapMsg.weaving.tickets) && snapMsg.weaveView && snapMsg.weaveView.physicalRows === 0);
  check('初始可领第 1 行', snapMsg.weaveView.canClaim === true && snapMsg.weaveView.nextRow === 0);
  wsA.messages.length = 0;

  const wsB = await open();
  wsB.send(JSON.stringify({ type: 'hello', author: 'B' }));
  await waitFor(wsB, 'snapshot');
  wsB.messages.length = 0;

  // B 越权领单被拒
  wsB.send(JSON.stringify({ type: 'weave', action: { reqId: 'sw-bad', kind: 'claim', station: 'B' } }));
  const errB = await waitErr(wsB, 'sw-bad');
  check('B 工位领织被拒', /工位 A/.test(errB.reason));

  // A 领第 1 行
  const aClaim1 = weave(wsA, 'claim');
  const ack1 = await waitAck(wsA, aClaim1.reqId, 'claim');
  const t1 = ack1.ticketId;
  check('行单从第 1 行开始且固化 24 色格',
    ack1.ticket.row === 0 && ack1.ticket.patternColors.length === G);
  const updB = await waitFor(wsB, 'weaveUpdate', (m) => m.weaveView.activeTicket);
  check('B 同步看到在手行单', updB.weaveView.activeTicket.id === t1);
  wsA.messages.length = 0; wsB.messages.length = 0;

  // 未结清不能再领
  const aClaimDup = weave(wsA, 'claim');
  const errHold = await waitErr(wsA, aClaimDup.reqId);
  check('手上有单时停领', /结清/.test(errHold.reason));
  wsA.messages.length = 0;

  // 未开织可退；退了再领同一行
  const aReturn1 = weave(wsA, 'return', { ticketId: t1 });
  await waitAck(wsA, aReturn1.reqId, 'return');
  const claimT2Action = weave(wsA, 'claim');
  const ack2 = await waitAck(wsA, claimT2Action.reqId, 'claim');
  const t2 = ack2.ticketId;
  check('退单后重领仍是第 1 行', ack2.ticket.row === 0);
  wsA.messages.length = 0;

  // 开织后不能退
  const aStart = weave(wsA, 'start', { ticketId: t2 });
  await waitAck(wsA, aStart.reqId, 'start');
  const aReturn2 = weave(wsA, 'return', { ticketId: t2 });
  const errStarted = await waitErr(wsA, aReturn2.reqId);
  check('开织后退单被拒', /已开织/.test(errStarted.reason));
  wsA.messages.length = 0;

  // 按单上报织成
  const aReport1 = weave(wsA, 'report', { ticketId: t2, colors: ack2.ticket.patternColors.slice() });
  await waitAck(wsA, aReport1.reqId, 'report');
  const upd2 = await waitFor(wsB, 'weaveUpdate', (m) => m.weaveView.physicalRows === 1);
  check('报织成后实物 1 行、无差异',
    upd2.weaveView.physicalRows === 1 && upd2.weaveView.earliestDiff === null);
  wsA.messages.length = 0; wsB.messages.length = 0;

  // 重复 reqId 幂等：重发上面已受理的领单请求
  wsA.send(JSON.stringify({ type: 'weave', action: claimT2Action }));
  const d1 = await waitErr(wsA, claimT2Action.reqId);
  wsA.send(JSON.stringify({ type: 'weave', action: claimT2Action }));
  const d2 = await waitErr(wsA, claimT2Action.reqId);
  check('重发已受理 reqId 均 duplicate 拒绝', d1.duplicate === true && d2.duplicate === true);
  wsA.messages.length = 0;

  // 旧单迟到回报不能推进（新 reqId，但单已 woven → 业务拒绝而非幂等）
  const lateAction = weave(wsA, 'report', { ticketId: t2, colors: ack2.ticket.patternColors.slice() });
  const errLate = await waitErr(wsA, lateAction.reqId);
  check('已织成单重复回报被拒', /重复回报/.test(errLate.reason) && errLate.duplicate !== true);
  wsA.messages.length = 0;

  // 再领第 2 行并织成，然后改第 1 行造成差异
  const aClaim3 = weave(wsA, 'claim');
  const ack3 = await waitAck(wsA, aClaim3.reqId, 'claim');
  wsA.send(JSON.stringify({ type: 'resync' }));
  snapMsg = await waitFor(wsA, 'snapshot');
  snap = snapMsg.snapshot;
  const aReport2 = weave(wsA, 'report', { ticketId: ack3.ticketId, colors: rowFromSnapshot(snap, 1) });
  await waitAck(wsA, aReport2.reqId, 'report');
  wsA.messages.length = 0; wsB.messages.length = 0;

  const change = {
    id: 'smoke-weave-p1', type: 'paint', author: 'B', color: 'gold',
    cells: [{ row: 0, col: 0 }], clientSeq: 1
  };
  wsB.send(JSON.stringify({ type: 'op', op: change }));
  const diff = await waitFor(wsA, 'weaveUpdate', (m) => m.weaveView.earliestDiff === 0);
  check('改色后标最早不同=第1行、拆 2 行、停发新单',
    diff.weaveView.earliestDiff === 0 &&
    diff.weaveView.unravelRows === 2 &&
    diff.weaveView.canClaim === false);
  wsA.messages.length = 0;

  // 有差异领单被拒
  const aClaimBlocked = weave(wsA, 'claim');
  const errClaim = await waitErr(wsA, aClaimBlocked.reqId);
  check('差异未消除时领单被拒', /拆线/.test(errClaim.reason));
  wsA.messages.length = 0;

  // 拆线到剩 0 行，旧单回报被拒，之后从第 1 行重领且固化新色
  const aUnravel = weave(wsA, 'unravel', { remainingRows: 0 });
  await waitAck(wsA, aUnravel.reqId, 'unravel');
  const updAfter = await waitFor(wsB, 'weaveUpdate', (m) => m.weaveView.physicalRows === 0);
  check('拆线后无实物、提示清除、可领新单',
    updAfter.weaveView.physicalRows === 0 &&
    updAfter.weaveView.earliestDiff === null &&
    updAfter.weaveView.canClaim === true);
  const aDetached = weave(wsA, 'report', { ticketId: t2, colors: ack2.ticket.patternColors.slice() });
  const errDetached = await waitErr(wsA, aDetached.reqId);
  check('已拆旧单回报被拒', /已拆/.test(errDetached.reason));
  wsA.messages.length = 0;

  const aClaimNew = weave(wsA, 'claim');
  const ackNew = await waitAck(wsA, aClaimNew.reqId, 'claim');
  check('相符后从第 1 行重领，新单固化改色后的 gold',
    ackNew.ticket.row === 0 && ackNew.ticket.patternColors[0] === 'gold');

  // 重连快照含完整织样状态
  wsA.close();
  await delay(150);
  const wsA2 = await open();
  wsA2.send(JSON.stringify({ type: 'hello', author: 'A' }));
  const rsMsg = await waitFor(wsA2, 'snapshot');
  check('重连快照保留行单与在手状态',
    rsMsg.weaving.tickets.length >= 3 && rsMsg.weaveView.activeTicket.id === ackNew.ticketId);

  wsA2.close();
  wsB.close();
  await delay(100);
  console.log(failures === 0 ? '\n领织冒烟全部通过 ✅' : '\n有 ' + failures + ' 项失败 ❌');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
