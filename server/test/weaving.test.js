'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const Engine = require('../../shared/engine.js');
const Pattern = require('../../shared/pattern.js');
const Weaving = require('../../shared/weaving.js');

const STATIONS = ['A', 'B'];

function paint(id, author, color, cells) {
  return { id, type: 'paint', author, color, cells, clientSeq: 1 };
}
function acceptPaint(engine, id, author, color, row) {
  const cells = [{ row, col: 0 }];
  const check = Engine.validateOp(engine, paint(id, author, color, cells), STATIONS);
  assert.ok(check.ok, check.reason);
  Engine.applyOp(engine, paint(id, author, color, cells));
}

// 取服务端当前图某行的色号，便于按图构造回报
function rowColors(engine, row) {
  const colors = [];
  for (let c = 0; c < Pattern.GRID_SIZE; c++) colors.push(Engine.effectiveColor(engine, row, c));
  return colors;
}

function act(weave, engine, action) {
  const check = Weaving.validateAction(weave, engine, action);
  assert.ok(check.ok, '动作应通过校验: ' + check.reason);
  return Weaving.applyAction(weave, engine, action);
}
function reject(weave, engine, action, match) {
  const check = Weaving.validateAction(weave, engine, action);
  assert.strictEqual(check.ok, false);
  if (match) assert.match(check.reason, match);
  return check;
}
function claim(weave, engine, reqId) {
  return act(weave, engine, { reqId, kind: 'claim', station: 'A' });
}

describe('领织：逐行领取、行单固化颜色、一次一张', () => {
  test('A 从第 1 行开始领，行单固化领取时的 24 个色格', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    assert.strictEqual(t.row, 0);
    assert.strictEqual(t.status, 'held');
    assert.strictEqual(t.patternColors.length, 24);
    assert.deepStrictEqual(t.patternColors, rowColors(engine, 0));

    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.activeTicket.id, t.id);
    assert.strictEqual(view.canClaim, false);
    assert.match(view.blockedReason, /结清/);
  });

  test('手上有未结清单时不能再领；结清后才能领下一行', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    claim(weave, engine, 'r1');
    reject(weave, engine, { reqId: 'r2', kind: 'claim', station: 'A' }, /结清/);

    act(weave, engine, { reqId: 'r3', kind: 'start', station: 'A', ticketId: weave.ticketOrder[0] });
    act(weave, engine, {
      reqId: 'r4', kind: 'report', station: 'A',
      ticketId: weave.ticketOrder[0], colors: rowColors(engine, 0)
    });
    const t2 = claim(weave, engine, 'r5');
    assert.strictEqual(t2.row, 1);
  });

  test('领取后改色不影响旧行单上固化的颜色', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    const before = t.patternColors.slice();
    acceptPaint(engine, 'p1', 'B', 'gold', 0); // 改第 1 行
    assert.deepStrictEqual(weave.tickets[t.id].patternColors, before);
    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.activeTicket.stale, true);
  });

  test('只有工位 A 能领织，B 的请求被拒', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    reject(weave, engine, { reqId: 'x', kind: 'claim', station: 'B' }, /工位 A/);
  });
});

describe('行单：开织/报织成/退单状态机', () => {
  test('未开织可退单；已开织不可退单，只能报织成', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t1 = claim(weave, engine, 'r1');
    act(weave, engine, { reqId: 'r2', kind: 'return', station: 'A', ticketId: t1.id });
    assert.strictEqual(weave.tickets[t1.id].status, 'returned');
    // 退单后可重新领同一行
    const t2 = claim(weave, engine, 'r3');
    assert.strictEqual(t2.row, 0);

    act(weave, engine, { reqId: 'r4', kind: 'start', station: 'A', ticketId: t2.id });
    reject(weave, engine, { reqId: 'r5', kind: 'return', station: 'A', ticketId: t2.id }, /已开织/);
  });

  test('报织成按单上颜色登记实物，实物行数推进', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    act(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A',
      ticketId: t.id, colors: t.patternColors.slice()
    });
    assert.strictEqual(weave.tickets[t.id].status, 'woven');
    assert.strictEqual(Weaving.countPhysicalRows(weave), 1);
    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.physicalRows, 1);
    assert.strictEqual(view.earliestDiff, null);
    assert.strictEqual(view.nextRow, 1);
  });

  test('重复 reqId 幂等去重，重发只生效一次', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    claim(weave, engine, 'dup');
    const again = Weaving.validateAction(weave, engine, { reqId: 'dup', kind: 'claim', station: 'A' });
    assert.strictEqual(again.ok, false);
    assert.strictEqual(again.duplicate, true);
    assert.strictEqual(weave.seq, 1);
  });

  test('报织成色号非法或格数不对被拒', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    reject(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A', ticketId: t.id, colors: ['gold']
    }, /24 个/);
    const bad = rowColors(engine, 0); bad[3] = 'nope';
    reject(weave, engine, {
      reqId: 'r3', kind: 'report', station: 'A', ticketId: t.id, colors: bad
    }, /色号未知/);
  });
});

describe('核对：用当前图核对已织色格，差异停发新单', () => {
  test('相符时无提示且可继续领；改色后标出最早不同行与拆线行数', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    // 织 3 行，全部按图
    for (let row = 0; row < 3; row++) {
      const t = claim(weave, engine, 'c' + row);
      act(weave, engine, {
        reqId: 'cr' + row, kind: 'report', station: 'A',
        ticketId: t.id, colors: rowColors(engine, row)
      });
    }
    let view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.physicalRows, 3);
    assert.strictEqual(view.earliestDiff, null);
    assert.strictEqual(view.canClaim, true);

    // 改第 2 行（row 1）：最早不同 = 第 2 行，从布尾拆 2 行
    acceptPaint(engine, 'p1', 'B', 'gold', 1);
    view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.earliestDiff, 1);
    assert.strictEqual(view.unravelRows, 2);
    assert.strictEqual(view.canClaim, false);
    assert.match(view.blockedReason, /拆线/);
    assert.strictEqual(view.physicalRecords[0].ok, true);
    assert.strictEqual(view.physicalRecords[1].ok, false);
    assert.strictEqual(view.physicalRecords[1].diffs[0].actual,
      engine && Weaving.checkTicket(engine, Weaving.physicalTicketAt(weave, 1))[0].actual);

    // 手上没有单时可登记拆线
    assert.strictEqual(view.canUnravel, true);
  });

  test('撤销/恢复后核对结果跟着变化：撤销改色恢复相符、提示清除', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    act(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A',
      ticketId: t.id, colors: rowColors(engine, 0)
    });
    acceptPaint(engine, 'p1', 'B', 'gold', 0);
    assert.strictEqual(Weaving.buildView(weave, engine).earliestDiff, 0);

    // B 撤销自己的笔 → 恢复原图 → 相符，提示清除
    const undo = { id: 'u1', type: 'undo', author: 'B', paintId: 'p1', clientSeq: 2 };
    assert.ok(Engine.validateOp(engine, undo, STATIONS).ok);
    Engine.applyOp(engine, undo);
    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.earliestDiff, null);
    assert.strictEqual(view.physicalRecords[0].ok, true);
  });

  test('有差异时停发新单，但手上的单仍可回报或退回', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    // 先织 1 行
    const t0 = claim(weave, engine, 'r1');
    act(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A', ticketId: t0.id, colors: rowColors(engine, 0)
    });
    // 领第 2 行
    const t1 = claim(weave, engine, 'r3');
    // 改第 1 行造成差异（此时手上还有第 2 行单）
    acceptPaint(engine, 'p1', 'B', 'gold', 0);
    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.earliestDiff, 0);
    assert.strictEqual(view.canClaim, false);
    // 手上的单仍可退回
    act(weave, engine, { reqId: 'r4', kind: 'return', station: 'A', ticketId: t1.id });
    assert.strictEqual(weave.tickets[t1.id].status, 'returned');
  });
});

describe('拆线：登记剩余行数，保留实物记录，相符后接续领织', () => {
  test('有在手行单时不能拆线', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    claim(weave, engine, 'r1');
    reject(weave, engine, { reqId: 'u', kind: 'unravel', station: 'A', remainingRows: 0 }, /手上还有行单/);
  });

  test('拆线登记后只保留剩余行实物，旧单迟到/重复回报不能推进新单', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const tickets = [];
    for (let row = 0; row < 3; row++) {
      const t = claim(weave, engine, 'r' + row);
      tickets.push(t);
      act(weave, engine, {
        reqId: 'rp' + row, kind: 'report', station: 'A',
        ticketId: t.id, colors: rowColors(engine, row)
      });
    }
    // 拆掉第 2、3 行，剩 1 行
    act(weave, engine, { reqId: 'u1', kind: 'unravel', station: 'A', remainingRows: 1 });
    assert.strictEqual(Weaving.countPhysicalRows(weave), 1);
    assert.strictEqual(weave.tickets[tickets[1].id].detached, true);
    assert.strictEqual(weave.tickets[tickets[2].id].detached, true);
    assert.strictEqual(weave.tickets[tickets[0].id].detached, false);

    // 旧单迟到回报：已拆行的单被拒
    reject(weave, engine, {
      reqId: 'late1', kind: 'report', station: 'A',
      ticketId: tickets[1].id, colors: rowColors(engine, 1)
    }, /已拆/);
    // 重复回报已织成的单被拒
    reject(weave, engine, {
      reqId: 'late2', kind: 'report', station: 'A',
      ticketId: tickets[0].id, colors: rowColors(engine, 0)
    }, /已报织成/);

    // 实物相符后从第 2 行接着领
    const view = Weaving.buildView(weave, engine);
    assert.strictEqual(view.earliestDiff, null);
    const tAgain = claim(weave, engine, 'r-new');
    assert.strictEqual(tAgain.row, 1);
  });

  test('拆线行数非法（负数/超过实物行数）被拒', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    act(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A', ticketId: t.id, colors: rowColors(engine, 0)
    });
    reject(weave, engine, { reqId: 'u1', kind: 'unravel', station: 'A', remainingRows: 5 }, /剩余行数/);
    reject(weave, engine, { reqId: 'u2', kind: 'unravel', station: 'A', remainingRows: -1 }, /剩余行数/);
  });

  test('退掉的单不产生实物行，下一张单仍是同一行', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    act(weave, engine, { reqId: 'r2', kind: 'return', station: 'A', ticketId: t.id });
    assert.strictEqual(Weaving.countPhysicalRows(weave), 0);
    const t2 = claim(weave, engine, 'r3');
    assert.strictEqual(t2.row, 0);
  });
});

describe('织样快照往返', () => {
  test('toSnapshot/fromSnapshot 后视图等价', () => {
    const engine = Engine.createInitialState();
    const weave = Weaving.createInitialWeaving();
    const t = claim(weave, engine, 'r1');
    act(weave, engine, {
      reqId: 'r2', kind: 'report', station: 'A', ticketId: t.id, colors: rowColors(engine, 0)
    });
    acceptPaint(engine, 'p1', 'B', 'gold', 0);
    const restored = Weaving.fromSnapshot(Weaving.toSnapshot(weave));
    assert.strictEqual(restored.seq, weave.seq);
    assert.strictEqual(Weaving.countPhysicalRows(restored), 1);
    assert.strictEqual(Weaving.buildView(restored, engine).earliestDiff, 0);
    // reqId 去重表也恢复
    assert.ok(restored.seenReqIds.r1);
  });
});
