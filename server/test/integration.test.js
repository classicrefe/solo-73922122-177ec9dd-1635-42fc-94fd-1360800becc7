'use strict';

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const SyncSession = require('../../shared/session.js');
const Engine = require('../../shared/engine.js');
const Pattern = require('../../shared/pattern.js');

process.env.PORT = '0'; // 让内核分配空闲端口
const serverModule = require('../server.js');
const { server, wss } = serverModule;

let baseUrl;

function connect() {
  return new WebSocket(baseUrl + '/ws');
}

// 用浏览器同款会话类驱动一个测试客户端
async function makeClient(station) {
  const ws = connect();
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const session = new SyncSession(station);
  let gotSnapshot = false;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'snapshot') gotSnapshot = true;
    session.handleMessage(m);
  });
  session.attach(ws);
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (gotSnapshot) { clearInterval(timer); resolve(); }
    }, 5);
  });
  return { ws, session };
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function settle(ms) {
  return wait(ms || 120);
}

before(async () => {
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'ws://127.0.0.1:' + server.address().port;
});

after(async () => {
  wss.close();
  await new Promise((resolve) => server.close(resolve));
});

describe('集成：双工位协同改色', () => {
  test('两笔交叠按服务端接收顺序叠色，撤销露出下层、恢复回原位', async () => {
    const a = await makeClient('A');
    const b = await makeClient('B');

    const opA = a.session.makePaint('gold', [{ row: 3, col: 3 }, { row: 3, col: 4 }]);
    await settle();
    const opB = b.session.makePaint('jade', [{ row: 3, col: 3 }]);
    await settle();

    assert.strictEqual(Engine.topColor(a.session.confirmed, 3, 3), 'jade');
    assert.strictEqual(Engine.topColor(b.session.confirmed, 3, 3), 'jade');
    assert.strictEqual(Engine.topColor(a.session.confirmed, 3, 4), 'gold');
    assert.deepStrictEqual(
      Engine.cellStack(a.session.confirmed, 3, 3).map((p) => p.id),
      [opA.id, opB.id]
    );

    // B 撤销自己的上层笔 → 露出 A 的下层颜色
    b.session.makeToggle(opB.id, 'undo');
    await settle();
    assert.strictEqual(Engine.topColor(a.session.confirmed, 3, 3), 'gold');
    assert.strictEqual(b.session.confirmed.paints[opB.id].active, false);
    // 层序不变，撤销只是翻标志位
    assert.deepStrictEqual(
      b.session.confirmed.cellPaintIds[3][3], [opA.id, opB.id]
    );

    // B 恢复 → 回到原层位（仍在 A 之上）
    b.session.makeToggle(opB.id, 'redo');
    await settle();
    assert.strictEqual(Engine.topColor(a.session.confirmed, 3, 3), 'jade');
    assert.strictEqual(b.session.confirmed.paints[opB.id].active, true);

    a.ws.close();
    b.ws.close();
    await settle();
  });

  test('操作重发只生效一次（幂等）', async () => {
    const a = await makeClient('A');
    const seqBefore = a.session.confirmed.seq;
    const op = a.session.makePaint('plum', [{ row: 6, col: 6 }]);
    await settle();

    // 模拟应答丢失：手动再发一遍同一个 id
    a.ws.send(JSON.stringify({ type: 'op', op }));
    await settle();

    // 只新增一笔，seq 只前进 1；重复 id 被服务端去重
    assert.strictEqual(a.session.confirmed.seq, seqBefore + 1);
    assert.strictEqual(a.session.confirmed.paints[op.id].color, 'plum');
    assert.ok(a.session.confirmed.allOpIds[op.id]);
    assert.strictEqual(a.session.pending.length, 0);

    a.ws.close();
    await settle();
  });

  test('断线期间继续改色/撤销/恢复，重连按本机顺序补交，最终两边一致', async () => {
    const a = await makeClient('A');
    const b = await makeClient('B');

    // 先有一笔 A 的底层笔，双方确认
    const basePaint = a.session.makePaint('gold', [{ row: 9, col: 9 }]);
    await settle();
    assert.strictEqual(a.session.pending.length, 0);

    // B 断线
    b.ws.close();
    b.session.markDisconnected();
    await settle(300);

    // B 断线期间：改色一笔、再撤销自己更早的一笔（此前 B 无笔迹，改为对断线后新笔做撤销）
    const offlinePaint = b.session.makePaint('jade', [{ row: 9, col: 9 }, { row: 9, col: 10 }]);
    const offlineUndo = b.session.makeToggle(offlinePaint.id, 'undo');
    const offlineRedo = b.session.makeToggle(offlinePaint.id, 'redo');
    assert.strictEqual(b.session.pending.length, 3);

    // 乐观视图：redo 后该笔重新有效
    assert.strictEqual(Engine.topColor(b.session.viewState(), 9, 9), 'jade');

    // 重连：attach 收快照 → 对账 → 按 clientSeq 顺序补交三笔
    const ws2 = connect();
    await new Promise((resolve, reject) => {
      ws2.once('open', resolve);
      ws2.once('error', reject);
    });
    b.ws = ws2;
    ws2.on('message', (raw) => b.session.handleMessage(JSON.parse(raw.toString())));
    b.session.attach(ws2);
    await settle(300);

    assert.strictEqual(b.session.connected, true);
    assert.strictEqual(b.session.pending.length, 0, '补交后不应有待确认操作');
    assert.ok(b.session.confirmed.allOpIds[offlinePaint.id]);
    assert.ok(b.session.confirmed.allOpIds[offlineUndo.id]);
    assert.ok(b.session.confirmed.allOpIds[offlineRedo.id]);

    // 补交顺序必须是 paint → undo → redo（本机 clientSeq 顺序）
    const seqs = [
      b.session.confirmed.paints[offlinePaint.id].seq,
      b.session.confirmed.undoOps[offlineUndo.id].seq,
      b.session.confirmed.undoOps[offlineRedo.id].seq
    ];
    assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2], '补交顺序应为 paint→undo→redo');

    // 最终两边看到同一张色格图
    assert.strictEqual(Engine.topColor(a.session.confirmed, 9, 9), 'jade');
    assert.strictEqual(Engine.topColor(b.session.confirmed, 9, 9), 'jade');
    assert.strictEqual(Engine.topColor(a.session.confirmed, 9, 10), 'jade');
    assert.strictEqual(Engine.topColor(b.session.confirmed, 9, 10), 'jade');
    assert.deepStrictEqual(
      Engine.toSnapshot(a.session.confirmed).paints.map((p) => p.id).sort(),
      Engine.toSnapshot(b.session.confirmed).paints.map((p) => p.id).sort()
    );
    assert.strictEqual(a.session.confirmed.seq, b.session.confirmed.seq);

    // A 的底层笔仍在 B 的笔之下，层位未被重连打乱
    const stack = Engine.cellStack(b.session.confirmed, 9, 9);
    assert.deepStrictEqual(stack.map((p) => p.id), [basePaint.id, offlinePaint.id]);

    a.ws.close();
    ws2.close();
    await settle();
  });

  test('断线期间两端同时改同一格，重连补交后按服务端受理顺序收敛', async () => {
    const a = await makeClient('A');
    const b = await makeClient('B');

    b.ws.close();
    b.session.markDisconnected();
    await settle(200);

    // A 在线画 indigo；B 断线本地画 crimson（乐观显示自己在上）
    a.session.makePaint('indigo', [{ row: 12, col: 12 }]);
    await settle();
    const bOp = b.session.makePaint('crimson', [{ row: 12, col: 12 }]);
    assert.strictEqual(Engine.topColor(b.session.viewState(), 12, 12), 'crimson');

    const ws2 = connect();
    await new Promise((r, rej) => { ws2.once('open', r); ws2.once('error', rej); });
    ws2.on('message', (raw) => b.session.handleMessage(JSON.parse(raw.toString())));
    b.ws = ws2;
    b.session.attach(ws2);
    await settle(300);

    // B 后受理，故 B 在上；两端收敛到同一结果
    assert.strictEqual(b.session.pending.length, 0);
    assert.strictEqual(Engine.topColor(a.session.confirmed, 12, 12), 'crimson');
    assert.strictEqual(Engine.topColor(b.session.confirmed, 12, 12), 'crimson');
    assert.deepStrictEqual(
      Engine.cellStack(b.session.confirmed, 12, 12).map((p) => p.author),
      ['A', 'B']
    );

    // 撤销 B 的笔，露出 A 的下层
    b.session.makeToggle(bOp.id, 'undo');
    await settle();
    assert.strictEqual(Engine.topColor(a.session.confirmed, 12, 12), 'indigo');

    a.ws.close();
    ws2.close();
    await settle();
  });

  test('服务端以连接身份覆盖 author，拒绝越权撤销', async () => {
    const a = await makeClient('A');
    const b = await makeClient('B');

    const op = a.session.makePaint('gold', [{ row: 15, col: 15 }]);
    await settle();

    // B 伪造 author=A 去撤销 A 的笔
    const fake = {
      id: 'evil-1', type: 'undo', author: 'A', paintId: op.id, clientSeq: 99
    };
    let errorMsg = null;
    const onErr = (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'error') errorMsg = m;
    };
    b.ws.on('message', onErr);
    b.ws.send(JSON.stringify({ type: 'op', op: fake }));
    await settle();

    assert.ok(errorMsg, '应返回 error');
    assert.match(errorMsg.reason, /自己的笔/);
    assert.strictEqual(a.session.confirmed.paints[op.id].active, true);

    a.ws.close();
    b.ws.close();
    await settle();
  });
});

describe('集成：逐行领织协议', () => {
  function rowColors(engine, row) {
    const colors = [];
    for (let c = 0; c < Pattern.GRID_SIZE; c++) colors.push(Engine.effectiveColor(engine, row, c));
    return colors;
  }

  // 只看不删：在缓冲里按类型（可选过滤）找一条消息，容忍无关广播
  function findMsg(ws, type, filter, timeoutMs = 3000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        const hit = ws.messages.find((m) => m.type === type && (!filter || filter(m)));
        if (hit) return resolve(hit);
        if (Date.now() - start > timeoutMs) return reject(new Error('等待 ' + type + ' 超时'));
        setTimeout(tick, 15);
      };
      tick();
    });
  }

  async function rawClient(station) {
    const ws = connect();
    ws.messages = [];
    ws.on('message', (raw) => ws.messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'hello', author: station }));
    const snap = await findMsg(ws, 'snapshot');
    return { ws, snap };
  }

  let reqCounter = 0;
  function sendWeave(ws, kind, extra) {
    reqCounter += 1;
    const action = Object.assign({ reqId: 'w' + reqCounter, kind, station: 'A' }, extra || {});
    ws.send(JSON.stringify({ type: 'weave', action }));
    return action;
  }

  function clearMsgs(...clients) {
    clients.forEach((c) => { c.ws.messages.length = 0; });
  }

  const engineState = () => serverModule.state;

  test('快照带织样视图；A 领取/开织/报织成后两工位都看到实物行', async () => {
    serverModule.resetForTests();
    const { ws: wsA, snap } = await rawClient('A');
    const { ws: wsB } = await rawClient('B');
    assert.ok(snap.weaving && snap.weaveView, '快照应包含织样状态与视图');
    assert.strictEqual(snap.weaveView.physicalRows, 0);
    assert.strictEqual(snap.weaveView.canClaim, true);
    clearMsgs({ ws: wsA }, { ws: wsB });

    sendWeave(wsA, 'claim');
    const ack = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
    const ticketId = ack.ticketId;
    const upd1 = await findMsg(wsB, 'weaveUpdate', (m) => m.weaveView.activeTicket);
    assert.strictEqual(upd1.weaveView.activeTicket.id, ticketId);
    assert.strictEqual(upd1.weaveView.activeTicket.row, 0);
    assert.strictEqual(upd1.weaveView.activeTicket.patternColors.length, 24);
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 未结清再领被拒
    sendWeave(wsA, 'claim');
    const err1 = await findMsg(wsA, 'weaveError');
    assert.match(err1.reason, /结清/);
    clearMsgs({ ws: wsA });

    // 开织后退单被拒
    sendWeave(wsA, 'start', { ticketId });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'start');
    clearMsgs({ ws: wsA });
    sendWeave(wsA, 'return', { ticketId });
    const err2 = await findMsg(wsA, 'weaveError');
    assert.match(err2.reason, /已开织/);
    clearMsgs({ ws: wsA });

    // 按当前图逐格报织成
    sendWeave(wsA, 'report', { ticketId, colors: rowColors(engineState(), 0) });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'report');
    const upd2 = await findMsg(wsB, 'weaveUpdate', (m) => m.weaveView.physicalRows === 1);
    assert.strictEqual(upd2.weaveView.nextRow, 1);
    assert.strictEqual(upd2.weaveView.earliestDiff, null);
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 下一张行单从第 2 行开始
    sendWeave(wsA, 'claim');
    const ack2 = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
    assert.strictEqual(ack2.ticket.row, 1);

    wsA.close();
    wsB.close();
    await settle();
  });

  test('改色造成不符：两工位收到差异视图、停发新单；拆线相符后续织', async () => {
    serverModule.resetForTests();
    const { ws: wsA } = await rawClient('A');
    const { ws: wsB } = await rawClient('B');
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 先织 2 行（按当前图）
    for (let row = 0; row < 2; row++) {
      sendWeave(wsA, 'claim');
      const ack = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
      sendWeave(wsA, 'report', { ticketId: ack.ticketId, colors: rowColors(engineState(), row) });
      await findMsg(wsA, 'weaveAck', (m) => m.kind === 'report');
      clearMsgs({ ws: wsA }, { ws: wsB });
    }
    wsA.send(JSON.stringify({ type: 'resync' }));
    const s0 = await findMsg(wsA, 'snapshot');
    assert.strictEqual(s0.weaveView.physicalRows, 2);
    assert.strictEqual(s0.weaveView.earliestDiff, null);
    clearMsgs({ ws: wsA }, { ws: wsB });

    // B 改第 1 行颜色 → A、B 都应看到差异
    const paint = {
      id: 'it-p1', type: 'paint', author: 'B', color: 'gold',
      cells: [{ row: 0, col: 0 }], clientSeq: 1
    };
    wsB.send(JSON.stringify({ type: 'op', op: paint }));
    const updA = await findMsg(wsA, 'weaveUpdate', (m) => m.weaveView.earliestDiff === 0);
    assert.strictEqual(updA.weaveView.unravelRows, 2);
    assert.strictEqual(updA.weaveView.canClaim, false);
    const updB = await findMsg(wsB, 'weaveUpdate', (m) => m.weaveView.earliestDiff === 0);
    assert.strictEqual(updB.weaveView.unravelRows, 2);
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 无在手单但有差异：领单被服务端拒绝
    sendWeave(wsA, 'claim');
    const err = await findMsg(wsA, 'weaveError');
    assert.match(err.reason, /拆线/);
    clearMsgs({ ws: wsA });

    // 登记拆线：剩 0 行
    sendWeave(wsA, 'unravel', { remainingRows: 0 });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'unravel');
    const upd2 = await findMsg(wsB, 'weaveUpdate', (m) => m.weaveView.physicalRows === 0);
    assert.strictEqual(upd2.weaveView.earliestDiff, null);
    assert.strictEqual(upd2.weaveView.canClaim, true);
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 相符后从第 1 行接着领，新单固化改色后的图（第 1 格为 gold）
    sendWeave(wsA, 'claim');
    const ack = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
    assert.strictEqual(ack.ticket.row, 0);
    assert.strictEqual(ack.ticket.patternColors[0], 'gold');

    wsA.close();
    wsB.close();
    await settle();
  });

  test('B 工位发起领织被拒；重复 reqId 幂等；旧单迟到回报不推进', async () => {
    serverModule.resetForTests();
    const { ws: wsA } = await rawClient('A');
    const { ws: wsB } = await rawClient('B');
    clearMsgs({ ws: wsA }, { ws: wsB });

    // B 越权领单
    wsB.send(JSON.stringify({ type: 'weave', action: { reqId: 'b1', kind: 'claim', station: 'B' } }));
    const errB = await findMsg(wsB, 'weaveError');
    assert.match(errB.reason, /工位 A/);
    clearMsgs({ ws: wsB });

    // A 领单并报织成（记下已受理请求的 reqId，用它重发验证幂等）
    const claimAction = sendWeave(wsA, 'claim');
    const ack = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
    const ticketId = ack.ticketId;
    const reportAction = sendWeave(wsA, 'report', { ticketId, colors: rowColors(engineState(), 0) });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'report');
    clearMsgs({ ws: wsA }, { ws: wsB });

    // 重发“已受理”的领单 reqId：duplicate 拒绝，不产生第二张单
    wsA.send(JSON.stringify({ type: 'weave', action: claimAction }));
    const e1 = await findMsg(wsA, 'weaveError');
    assert.strictEqual(e1.duplicate, true);
    clearMsgs({ ws: wsA });
    // 再重发一次仍被去重
    wsA.send(JSON.stringify({ type: 'weave', action: claimAction }));
    const e2 = await findMsg(wsA, 'weaveError');
    assert.strictEqual(e2.duplicate, true);
    clearMsgs({ ws: wsA });
    // 重发已受理的报织成 reqId 同样被去重
    wsA.send(JSON.stringify({ type: 'weave', action: reportAction }));
    const e2b = await findMsg(wsA, 'weaveError');
    assert.strictEqual(e2b.duplicate, true);
    clearMsgs({ ws: wsA });

    // 对已织成的旧单迟到回报：拒绝，不推进
    sendWeave(wsA, 'report', { ticketId, colors: rowColors(engineState(), 0) });
    const e3 = await findMsg(wsA, 'weaveError');
    assert.match(e3.reason, /重复回报/);
    clearMsgs({ ws: wsA });

    // 拆线后对旧单回报仍被拒（已拆）
    sendWeave(wsA, 'unravel', { remainingRows: 0 });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'unravel');
    clearMsgs({ ws: wsA }, { ws: wsB });
    sendWeave(wsA, 'report', { ticketId, colors: rowColors(engineState(), 0) });
    const e4 = await findMsg(wsA, 'weaveError');
    assert.match(e4.reason, /已拆/);

    wsA.close();
    wsB.close();
    await settle();
  });

  test('重连快照含完整织样状态，断线期间无脏状态', async () => {
    serverModule.resetForTests();
    const { ws: wsA } = await rawClient('A');
    clearMsgs({ ws: wsA });
    sendWeave(wsA, 'claim');
    const ack = await findMsg(wsA, 'weaveAck', (m) => m.kind === 'claim');
    sendWeave(wsA, 'start', { ticketId: ack.ticketId });
    await findMsg(wsA, 'weaveAck', (m) => m.kind === 'start');
    wsA.close();
    await settle(200);

    const { ws: wsA2, snap } = await rawClient('A');
    assert.strictEqual(snap.weaving.tickets.length, 1);
    assert.strictEqual(snap.weaving.tickets[0].status, 'weaving');
    assert.strictEqual(snap.weaveView.activeTicket.id, ack.ticketId);
    assert.strictEqual(snap.weaveView.canClaim, false);
    wsA2.close();
    await settle();
  });
});
