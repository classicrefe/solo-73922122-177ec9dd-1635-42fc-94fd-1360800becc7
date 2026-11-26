/*
 * 逐行领织域（浏览器与 Node 共用，UMD，纯函数式）。
 *
 * 织样模型（行 = 色格图上的一整行，共 Engine.GRID_SIZE 行）：
 *  - 工位 A 从第 1 行（row 0）开始逐行“领织”，手上同时只有一张行单；
 *    行单结清（报织成 / 退单）后才能领下一张。
 *  - 行单在领取那一刻固化服务端当前图上该行 24 个色格（patternColors），
 *    之后改色不会改动旧单上的颜色。
 *  - 行单状态机：held（在手未开织，可退单）→ weaving（已开织，不可退单）
 *    → woven（报织成，留下实物记录）；held 也可直接 → returned（退单）。
 *  - 报织成按单上的颜色逐格登记实物色（reportedColors），实物记录按行保留。
 *  - 用服务端当前图核对已织行：任一格不符即记一处差异，最早不符行为 earliestDiff。
 *  - 有差异时停发新单（手上的单仍可报织成或退回）；无在手行单时可登记拆线：
 *    从布尾拆掉 unravelRows 行，把 earliestDiff 那一行一起拆下来。
 *  - 已拆行的旧单回报/重报一律拒绝（迟到或重复回报不能推进新单）；
 *    每个请求带唯一 reqId，服务端去重，重发只生效一次。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./engine.js'), require('./pattern.js'));
  } else {
    root.Weaving = factory(root.Engine, root.JacquardPattern);
  }
})(typeof self !== 'undefined' ? self : this, function (Engine, Pattern) {
  'use strict';

  var GRID_SIZE = Engine.GRID_SIZE;
  var CLAIM_STATION = 'A'; // 领织/报织/退单/拆线均由 A 工位执行，B 工位只读

  function isId(s) {
    return typeof s === 'string' && s.length > 0 && s.length <= 128;
  }

  function uuid(prefix) {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return (prefix || 'id-') + crypto.randomUUID();
    }
    return (prefix || 'id-') + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 10) + '-' +
      Math.random().toString(36).slice(2, 10);
  }

  function createInitialWeaving() {
    return {
      seq: 0,
      tickets: {},        // ticketId -> 行单记录
      ticketOrder: [],    // 受理顺序（seq 升序）
      seenReqIds: {}      // 已受理请求 reqId -> { action, ticketId? }，幂等去重
    };
  }

  // 服务端当前图上某一行的 24 个有效色号（含底图回退）
  function snapshotRowColors(engineState, row) {
    var colors = [];
    for (var c = 0; c < GRID_SIZE; c++) {
      colors.push(Engine.effectiveColor(engineState, row, c));
    }
    return colors;
  }

  function findActiveTicket(weaveState) {
    for (var i = weaveState.ticketOrder.length - 1; i >= 0; i--) {
      var t = weaveState.tickets[weaveState.ticketOrder[i]];
      if (t.status === 'held' || t.status === 'weaving') return t;
    }
    return null;
  }

  // 某一实物行当前有效的行单：该行最后一张 woven 且未被拆线的单
  function physicalTicketAt(weaveState, row) {
    for (var i = weaveState.ticketOrder.length - 1; i >= 0; i--) {
      var t = weaveState.tickets[weaveState.ticketOrder[i]];
      if (t.row === row && t.status === 'woven' && !t.detached) return t;
    }
    return null;
  }

  // 当前布上实物行数：从第 1 行起连续存在有效 woven 记录的行数
  function countPhysicalRows(weaveState) {
    var n = 0;
    while (n < GRID_SIZE && physicalTicketAt(weaveState, n)) n += 1;
    return n;
  }

  function validColor(id) {
    return Object.prototype.hasOwnProperty.call(Pattern.HEX_BY_ID, id);
  }

  /* ---------------- 校验与受理 ---------------- */

  // action: { reqId, kind, station, ticketId?, colors?, remainingRows? }
  // 返回 { ok:true } 或 { ok:false, reason, duplicate? }
  function validateAction(weaveState, engineState, action) {
    if (!action || typeof action !== 'object') return { ok: false, reason: '请求不是对象' };
    if (!isId(action.reqId)) return { ok: false, reason: '缺少请求 id' };
    if (weaveState.seenReqIds[action.reqId]) {
      return { ok: false, reason: '重复的请求 id', duplicate: true };
    }
    if (action.station !== CLAIM_STATION) {
      return { ok: false, reason: '只有工位 A 可以领织/回报/退单/拆线' };
    }
    switch (action.kind) {
      case 'claim':   return validateClaim(weaveState, engineState);
      case 'start':   return validateStart(weaveState, action);
      case 'report':  return validateReport(weaveState, action);
      case 'return':  return validateReturn(weaveState, action);
      case 'unravel': return validateUnravel(weaveState, action);
      default: return { ok: false, reason: '未知领织操作: ' + action.kind };
    }
  }

  function validateClaim(weaveState, engineState) {
    if (findActiveTicket(weaveState)) {
      return { ok: false, reason: '手上的行单结清后才能领下一张' };
    }
    var physicalRows = countPhysicalRows(weaveState);
    if (physicalRows >= GRID_SIZE) {
      return { ok: false, reason: '24 行已全部织成，没有可领的行' };
    }
    var view = buildView(weaveState, engineState);
    if (view.earliestDiff !== null) {
      return { ok: false, reason: '已织部分与当前图不符，请先拆线再领新单' };
    }
    return { ok: true };
  }

  function validateStart(weaveState, action) {
    var t = weaveState.tickets[action.ticketId];
    if (!t) return { ok: false, reason: '行单不存在: ' + action.ticketId };
    if (t.status !== 'held') {
      return { ok: false, reason: '只有未开织的在手行单才能开织' };
    }
    return { ok: true };
  }

  function validateReport(weaveState, action) {
    var t = weaveState.tickets[action.ticketId];
    if (!t) return { ok: false, reason: '行单不存在: ' + action.ticketId };
    if (t.detached) {
      return { ok: false, reason: '该行实物已拆，旧单回报不能推进新单' };
    }
    if (t.status === 'returned') {
      return { ok: false, reason: '该单已退回，迟到回报不能生效' };
    }
    if (t.status === 'woven') {
      return { ok: false, reason: '该单已报织成，重复回报不能再次生效' };
    }
    if (t.status !== 'held' && t.status !== 'weaving') {
      return { ok: false, reason: '行单状态不允许报织成' };
    }
    if (!Array.isArray(action.colors) || action.colors.length !== GRID_SIZE) {
      return { ok: false, reason: '报织成需要逐格登记 ' + GRID_SIZE + ' 个色号' };
    }
    for (var i = 0; i < action.colors.length; i++) {
      if (!validColor(action.colors[i])) {
        return { ok: false, reason: '第 ' + (i + 1) + ' 格色号未知: ' + action.colors[i] };
      }
    }
    return { ok: true };
  }

  function validateReturn(weaveState, action) {
    var t = weaveState.tickets[action.ticketId];
    if (!t) return { ok: false, reason: '行单不存在: ' + action.ticketId };
    if (t.status === 'returned') {
      return { ok: false, reason: '该单已经退回' };
    }
    if (t.status === 'woven') {
      return { ok: false, reason: '已报织成的行单不能退单' };
    }
    if (t.status === 'weaving') {
      return { ok: false, reason: '行单已开织，不能退单' };
    }
    if (t.status !== 'held') {
      return { ok: false, reason: '行单状态不允许退单' };
    }
    return { ok: true };
  }

  function validateUnravel(weaveState, action) {
    if (findActiveTicket(weaveState)) {
      return { ok: false, reason: '手上还有行单，请先回报或退回后再拆线' };
    }
    var physicalRows = countPhysicalRows(weaveState);
    if (physicalRows === 0) {
      return { ok: false, reason: '布上没有已织行，无需拆线' };
    }
    var n = action.remainingRows;
    if (!Number.isInteger(n) || n < 0 || n > physicalRows) {
      return { ok: false, reason: '剩余行数必须是 0~' + physicalRows + ' 之间的整数' };
    }
    return { ok: true };
  }

  // 受理一个已校验通过的动作，返回受影响的行单（拆线返回 null）
  function applyAction(weaveState, engineState, action) {
    weaveState.seenReqIds[action.reqId] = { action: action.kind, ticketId: action.ticketId || null };
    weaveState.seq += 1;

    if (action.kind === 'claim') {
      var row = countPhysicalRows(weaveState);
      var id = isId(action.ticketId) ? action.ticketId : uuid('ticket-');
      var ticket = {
        id: id,
        row: row,
        status: 'held',
        patternColors: snapshotRowColors(engineState, row),
        reportedColors: null,
        claimReqId: action.reqId,
        seq: weaveState.seq,
        detached: false
      };
      weaveState.tickets[id] = ticket;
      weaveState.ticketOrder.push(id);
      return ticket;
    }

    var t = weaveState.tickets[action.ticketId];
    if (action.kind === 'start') {
      t.status = 'weaving';
    } else if (action.kind === 'report') {
      t.status = 'woven';
      t.reportedColors = action.colors.slice();
    } else if (action.kind === 'return') {
      t.status = 'returned';
    } else if (action.kind === 'unravel') {
      // 从布尾拆到只剩 remainingRows 行：这些行的实物记录标记 detached，
      // 行单本身保留（历史可查），但迟到/重复回报一律被拒。
      weaveState.ticketOrder.forEach(function (tid) {
        var tk = weaveState.tickets[tid];
        if (tk.row >= action.remainingRows && tk.status === 'woven' && !tk.detached) {
          tk.detached = true;
        }
      });
      return null;
    }
    return t;
  }

  /* ---------------- 核对与视图 ---------------- */

  // 用服务端当前图核对一条实物记录，返回差异格列表（空数组 = 相符）
  function checkTicket(engineState, ticket) {
    var diffs = [];
    for (var c = 0; c < GRID_SIZE; c++) {
      var expected = Engine.effectiveColor(engineState, ticket.row, c);
      var actual = ticket.reportedColors[c];
      if (actual !== expected) {
        diffs.push({ col: c, expected: expected, actual: actual });
      }
    }
    return diffs;
  }

  // 行单领取后图是否被改过：单上固化的颜色与当前图逐格比对
  function ticketStale(engineState, ticket) {
    for (var c = 0; c < GRID_SIZE; c++) {
      if (ticket.patternColors[c] !== Engine.effectiveColor(engineState, ticket.row, c)) {
        return true;
      }
    }
    return false;
  }

  // 面向 UI 的完整视图（服务端每次动作后算好广播，两工位看到同一份）
  function buildView(weaveState, engineState) {
    var physicalRows = countPhysicalRows(weaveState);
    var physicalRecords = [];
    var earliestDiff = null;
    var earliestDiffs = [];

    for (var r = 0; r < physicalRows; r++) {
      var tk = physicalTicketAt(weaveState, r);
      var diffs = checkTicket(engineState, tk);
      physicalRecords.push({
        row: r,
        ticketId: tk.id,
        colors: tk.reportedColors.slice(),
        ok: diffs.length === 0,
        diffs: diffs
      });
      if (diffs.length && earliestDiff === null) {
        earliestDiff = r;
        earliestDiffs = diffs;
      }
    }

    var active = findActiveTicket(weaveState);
    var activeTicket = null;
    if (active) {
      activeTicket = {
        id: active.id,
        row: active.row,
        status: active.status,
        patternColors: active.patternColors.slice(),
        stale: ticketStale(engineState, active)
      };
    }

    var canClaim = !activeTicket && earliestDiff === null && physicalRows < GRID_SIZE;
    var blockedReason = null;
    if (!canClaim) {
      if (activeTicket) blockedReason = '手上的行单（第 ' + (activeTicket.row + 1) + ' 行）结清后才能领下一张';
      else if (earliestDiff !== null) blockedReason = '已织部分与当前图不符，拆线相符后才能领新单';
      else blockedReason = '24 行已全部织成';
    }

    var unravelRows = earliestDiff === null ? 0 : physicalRows - earliestDiff;

    return {
      totalRows: GRID_SIZE,
      physicalRows: physicalRows,
      nextRow: physicalRows,
      physicalRecords: physicalRecords,
      earliestDiff: earliestDiff,
      earliestDiffs: earliestDiffs,
      unravelRows: unravelRows,
      activeTicket: activeTicket,
      canClaim: canClaim,
      blockedReason: blockedReason,
      canUnravel: !activeTicket && physicalRows > 0,
      history: weaveState.ticketOrder.map(function (tid) {
        var t = weaveState.tickets[tid];
        return {
          id: t.id,
          row: t.row,
          status: t.status,
          detached: t.detached,
          seq: t.seq,
          hasReport: t.reportedColors !== null
        };
      }),
      claimStation: CLAIM_STATION
    };
  }

  /* ---------------- 快照 ---------------- */

  function toSnapshot(weaveState) {
    return {
      seq: weaveState.seq,
      tickets: weaveState.ticketOrder.map(function (id) { return weaveState.tickets[id]; }),
      seenReqIds: Object.keys(weaveState.seenReqIds)
    };
  }

  function fromSnapshot(snap) {
    var ws2 = createInitialWeaving();
    ws2.seq = snap.seq | 0;
    (snap.tickets || []).forEach(function (t) {
      ws2.tickets[t.id] = t;
      ws2.ticketOrder.push(t.id);
    });
    (snap.seenReqIds || []).forEach(function (id) { ws2.seenReqIds[id] = true; });
    return ws2;
  }

  return {
    GRID_SIZE: GRID_SIZE,
    CLAIM_STATION: CLAIM_STATION,
    createInitialWeaving: createInitialWeaving,
    validateAction: validateAction,
    applyAction: applyAction,
    buildView: buildView,
    countPhysicalRows: countPhysicalRows,
    physicalTicketAt: physicalTicketAt,
    findActiveTicket: findActiveTicket,
    checkTicket: checkTicket,
    ticketStale: ticketStale,
    toSnapshot: toSnapshot,
    fromSnapshot: fromSnapshot
  };
});
