/* 双工位协同提花色格前端 */
(function () {
  'use strict';

  var G = JacquardPattern.GRID_SIZE;
  var session = null;
  var ws = null;
  var reconnectDelay = 500;
  var reconnectTimer = null;
  var stopped = false; // 同工位被顶掉后停止自动重连

  var canvas = document.getElementById('grid-canvas');
  var ctx = canvas.getContext('2d');
  var paletteEl = document.getElementById('palette');
  var currentColorEl = document.getElementById('current-color');
  var historyEl = document.getElementById('history');
  var cellInfoEl = document.getElementById('cell-info');
  var connDot = document.getElementById('conn-dot');
  var connText = document.getElementById('conn-text');
  var peerCountEl = document.getElementById('peer-count');
  var pendingCountEl = document.getElementById('pending-count');
  var resendBtn = document.getElementById('resend-btn');
  var weavePanelEl = document.getElementById('weave-panel');
  var picker = document.getElementById('picker');
  var errorToast = document.getElementById('error-toast');
  var toastTimer = null;
  var weaveToastTimer = null;

  var currentColor = JacquardPattern.PALETTE[0].id;
  var strokeCells = [];
  var strokeSeen = Object.create(null);
  var stroking = false;
  var hoverRC = null;

  /* ---------------- 工位与连接 ---------------- */

  function pickStation(station) {
    if (session) return;
    picker.classList.add('hidden');
    session = new SyncSession(station);
    session.onChange = renderAll;
    document.querySelectorAll('.station-btn').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.station === station);
    });
    stopped = false;
    connect();
  }

  function connect() {
    if (!session || stopped) return;
    var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    ws = new WebSocket(url);

    ws.addEventListener('open', function () {
      reconnectDelay = 500;
      session.attach(ws); // hello + 快照对账/补交都在会话内完成
    });

    ws.addEventListener('message', function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      session.handleMessage(msg);
      if (msg.type === 'error' && !msg.duplicate) showError(msg.reason);
      if (msg.type === 'weaveError') showWeaveError(msg.reason);
    });

    ws.addEventListener('close', function (ev) {
      if (session) session.markDisconnected();
      if (ev.code === 4002) {
        stopped = true;
        alert('本工位已在别处接入，此页面停止同步。请回到新标签操作，或重新选择工位。');
        session = null;
        picker.classList.remove('hidden');
        document.querySelectorAll('.station-btn').forEach(function (b) {
          b.classList.remove('active');
        });
        draw(); // session 为空时回退渲染内置底图
        return;
      }
      scheduleReconnect();
    });

    ws.addEventListener('error', function () {
      try { ws.close(); } catch (e) { /* ignore */ }
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 2, 8000);
      connect();
    }, reconnectDelay);
  }

  /* ---------------- 配色盘 ---------------- */

  function buildPalette() {
    JacquardPattern.PALETTE.forEach(function (c) {
      var b = document.createElement('button');
      b.className = 'swatch' + (c.id === currentColor ? ' selected' : '');
      b.style.background = c.hex;
      b.dataset.color = c.id;
      b.innerHTML = '<span class="sw-name">' + c.name + '</span>';
      b.addEventListener('click', function () {
        currentColor = c.id;
        paletteEl.querySelectorAll('.swatch').forEach(function (x) {
          x.classList.toggle('selected', x.dataset.color === currentColor);
        });
        renderCurrentColor();
      });
      paletteEl.appendChild(b);
    });
    renderCurrentColor();
  }

  function renderCurrentColor() {
    var c = JacquardPattern.HEX_BY_ID[currentColor];
    currentColorEl.textContent = currentColor;
    currentColorEl.style.background = c;
  }

  /* ---------------- 画布与拖笔 ---------------- */

  function resizeCanvas() {
    var dpr = window.devicePixelRatio || 1;
    var rect = canvas.getBoundingClientRect();
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  window.addEventListener('resize', resizeCanvas);

  function cellSize() {
    return canvas.getBoundingClientRect().width / G;
  }

  function eventRC(ev) {
    var rect = canvas.getBoundingClientRect();
    var x = (ev.clientX - rect.left);
    var y = (ev.clientY - rect.top);
    var s = rect.width / G;
    var col = Math.floor(x / s);
    var row = Math.floor(y / s);
    if (row < 0 || row >= G || col < 0 || col >= G) return null;
    return { row: row, col: col };
  }

  canvas.addEventListener('pointerdown', function (ev) {
    if (!session) return;
    ev.preventDefault();
    canvas.setPointerCapture(ev.pointerId);
    stroking = true;
    strokeCells = [];
    strokeSeen = Object.create(null);
    addStrokeCell(eventRC(ev));
  });

  canvas.addEventListener('pointermove', function (ev) {
    var rc = eventRC(ev);
    hoverRC = rc;
    if (stroking) addStrokeCell(rc);
    draw();
    updateCellInfo();
  });

  canvas.addEventListener('pointerup', function (ev) {
    if (!stroking) return;
    ev.preventDefault();
    stroking = false;
    canvas.releasePointerCapture(ev.pointerId);
    if (strokeCells.length && session) {
      // 整笔多格作为一个操作提交；断线时进入 pending，重连自动补交
      session.makePaint(currentColor, strokeCells);
    }
    strokeCells = [];
    strokeSeen = Object.create(null);
    draw();
  });

  canvas.addEventListener('pointerleave', function () {
    hoverRC = null;
    updateCellInfo();
    draw();
  });

  function addStrokeCell(rc) {
    if (!rc) return;
    var key = rc.row + ',' + rc.col;
    if (strokeSeen[key]) return;
    strokeSeen[key] = true;
    strokeCells.push(rc);
    draw();
  }

  function draw() {
    var rect = canvas.getBoundingClientRect();
    var size = rect.width;
    var s = size / G;
    var grid = session ? session.viewGrid() : JacquardPattern.buildGrid();

    for (var r = 0; r < G; r++) {
      for (var c = 0; c < G; c++) {
        ctx.fillStyle = grid[r][c].hex;
        ctx.fillRect(c * s, r * s, s + 0.5, s + 0.5);
      }
    }

    // 正在拖的格子用当前画笔预览
    if (stroking) {
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = JacquardPattern.HEX_BY_ID[currentColor];
      strokeCells.forEach(function (rc) {
        ctx.fillRect(rc.col * s, rc.row * s, s, s);
      });
      ctx.globalAlpha = 1;
    }

    // 悬停描边
    if (hoverRC) {
      ctx.strokeStyle = '#c79a3a';
      ctx.lineWidth = 2;
      ctx.strokeRect(hoverRC.col * s + 1, hoverRC.row * s + 1, s - 2, s - 2);
    }

    // 格线
    ctx.strokeStyle = 'rgba(0,0,0,0.18)';
    ctx.lineWidth = 1;
    for (var i = 0; i <= G; i++) {
      ctx.beginPath(); ctx.moveTo(i * s, 0); ctx.lineTo(i * s, size); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i * s); ctx.lineTo(size, i * s); ctx.stroke();
    }

    drawWeaveMarkers(s, size);
  }

  // 织样行标记：已织实物行（左侧绿点）、最早不同行（红色整行框）、下一张行单（金色整行框）
  function drawWeaveMarkers(s, size) {
    if (!session || !session.weaveView) return;
    var view = session.weaveView;

    // 已织实物行：左侧绿点；不符行改红点
    for (var r = 0; r < view.physicalRows; r++) {
      var rec = view.physicalRecords[r];
      ctx.beginPath();
      ctx.fillStyle = rec.ok ? '#3f8f5d' : '#c0392b';
      ctx.arc(s * 0.18, r * s + s / 2, Math.max(2.5, s * 0.1), 0, Math.PI * 2);
      ctx.fill();
    }

    // 最早不同行：红色整行框（告诉织样师从布尾拆到这一行）
    if (view.earliestDiff !== null) {
      var dr = view.earliestDiff;
      ctx.strokeStyle = '#c0392b';
      ctx.lineWidth = 3;
      ctx.strokeRect(1.5, dr * s + 1.5, size - 3, s - 3);
      ctx.fillStyle = '#c0392b';
      ctx.font = 'bold ' + Math.max(10, s * 0.42) + 'px sans-serif';
      ctx.fillText('第' + (dr + 1) + '行起不同·拆' + view.unravelRows + '行', s * 0.4, dr * s + s * 0.72);
    }

    // 在手行单：金色整行框；无单且可领时标下一行
    var markRow = null;
    if (view.activeTicket) {
      markRow = view.activeTicket.row;
    } else if (view.canClaim) {
      markRow = view.nextRow;
    }
    if (markRow !== null && markRow !== view.earliestDiff) {
      ctx.strokeStyle = '#c79a3a';
      ctx.lineWidth = 3;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(1.5, markRow * s + 1.5, size - 3, s - 3);
      ctx.setLineDash([]);
    }
  }

  function updateCellInfo() {
    if (!hoverRC || !session) return;
    var stack = session.cellStack(hoverRC.row, hoverRC.col);
    var base = JacquardPattern.buildGrid()[hoverRC.row][hoverRC.col];
    var lines = ['格 (' + hoverRC.row + ',' + hoverRC.col + ') 底图=' + base.baseColor];
    if (!stack.length) {
      lines.push('无有效改色层，显示底图色');
    } else {
      lines.push('叠层（下层→上层）: ' + stack.map(function (p, i) {
        return '#' + (i + 1) + ' 工位' + p.author + '·' + p.color +
          (p.id && session.pending.some(function (q) { return q.id === p.id; }) ? '·待确认' : '');
      }).join(' / '));
    }
    cellInfoEl.textContent = lines.join('；');
  }

  /* ---------------- 笔迹面板（任意撤销/恢复） ---------------- */

  function renderHistory() {
    historyEl.innerHTML = '';
    if (!session) return;
    var items = session.history();
    if (!items.length) {
      var li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '还没有笔迹，拖一笔试试。';
      historyEl.appendChild(li);
      return;
    }
    items.forEach(function (p) {
      var li = document.createElement('li');
      var isPending = session.pending.some(function (q) {
        return q.type === 'paint' && q.id === p.id;
      });
      li.className = 'history-item' + (p.active ? '' : ' inactive') + (isPending ? ' pending' : '');

      var chip = document.createElement('span');
      chip.className = 'hi-chip';
      chip.style.background = JacquardPattern.HEX_BY_ID[p.color];

      var meta = document.createElement('span');
      meta.className = 'hi-meta';
      var label = p.color + ' · ' + p.cells.length + '格 · #' + p.seq +
        (isPending ? ' · 待确认' : '') + (p.active ? '' : ' · 已撤销');
      meta.innerHTML = label + '<br><small>' + p.id.slice(0, 8) + '</small>';

      var btn = document.createElement('button');
      btn.className = 'hi-toggle';
      btn.textContent = p.active ? '撤销' : '恢复';
      btn.addEventListener('click', function () {
        if (!session) return;
        session.makeToggle(p.id, p.active ? 'undo' : 'redo');
      });

      li.appendChild(chip);
      li.appendChild(meta);
      li.appendChild(btn);
      historyEl.appendChild(li);
    });
  }

  /* ---------------- 状态栏 ---------------- */

  function renderStatus() {
    if (!session) return;
    var on = session.connected;
    connDot.className = 'conn-dot ' + (on ? 'on' : 'off');
    connText.textContent = on ? '已连接' : '断线中（可继续操作，重连自动补交）';
    peerCountEl.textContent = session.peerCount;
    pendingCountEl.textContent = session.pending.length;
    resendBtn.disabled = session.pending.length === 0 || !on;
  }

  resendBtn.addEventListener('click', function () {
    if (session) session.resendPending();
  });

  function showError(text) {
    errorToast.textContent = '服务端提示：' + text;
    errorToast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      errorToast.classList.add('hidden');
    }, 4000);
  }

  function showWeaveError(text) {
    var el = document.getElementById('weave-error');
    if (!el) return;
    el.textContent = '服务端拒绝：' + text;
    el.classList.remove('hidden');
    if (weaveToastTimer) clearTimeout(weaveToastTimer);
    weaveToastTimer = setTimeout(function () {
      el.classList.add('hidden');
    }, 5000);
  }

  /* ---------------- 逐行领织面板 ---------------- */

  function colorName(id) {
    for (var i = 0; i < JacquardPattern.PALETTE.length; i++) {
      if (JacquardPattern.PALETTE[i].id === id) return JacquardPattern.PALETTE[i].name;
    }
    return id;
  }

  function makeBtn(text, cls, handler, disabled) {
    var b = document.createElement('button');
    b.className = cls || 'wv-btn';
    b.textContent = text;
    b.disabled = !!disabled;
    b.addEventListener('click', handler);
    return b;
  }

  // 一行 24 个色格的色条（行单颜色 / 实物登记颜色共用）
  function colorStrip(colors) {
    var wrap = document.createElement('div');
    wrap.className = 'wv-strip';
    colors.forEach(function (id, i) {
      var cell = document.createElement('span');
      cell.className = 'wv-cell';
      cell.style.background = JacquardPattern.HEX_BY_ID[id];
      cell.title = '第 ' + (i + 1) + ' 格 · ' + colorName(id);
      wrap.appendChild(cell);
    });
    return wrap;
  }

  function renderWeavePanel() {
    weavePanelEl.innerHTML = '';
    if (!session) {
      weavePanelEl.textContent = '请先选择工位。';
      return;
    }
    var view = session.weaveView;
    var isA = session.author === 'A';
    var offline = !session.connected;

    var err = document.createElement('div');
    err.id = 'weave-error';
    err.className = 'wv-error hidden';
    weavePanelEl.appendChild(err);

    if (!view) {
      weavePanelEl.appendChild(document.createTextNode('等待服务端织样状态…'));
      return;
    }

    // 进度
    var prog = document.createElement('div');
    prog.className = 'wv-progress';
    prog.innerHTML = '布上实物 <b>' + view.physicalRows + '</b> / ' + view.totalRows +
      ' 行 · 下一张行单：<b>第 ' + (view.nextRow + 1) + ' 行</b>' +
      (isA ? '' : '（工位 B 只读，领织由 A 操作）');
    weavePanelEl.appendChild(prog);

    // 核对提示：不符 → 标最早不同行 + 拆几行；相符 → 清除提示
    if (view.physicalRows > 0 && view.earliestDiff === null) {
      var ok = document.createElement('div');
      ok.className = 'wv-banner ok';
      ok.textContent = '已织 ' + view.physicalRows + ' 行与服务端当前图全部相符，可继续领下一行。';
      weavePanelEl.appendChild(ok);
    } else if (view.earliestDiff !== null) {
      var d = view.earliestDiff;
      var warn = document.createElement('div');
      warn.className = 'wv-banner warn';
      warn.innerHTML = '最早不同：<b>第 ' + (d + 1) + ' 行</b>（共 ' + view.earliestDiffs.length +
        ' 格不符）。从布尾拆掉 <b>' + view.unravelRows + '</b> 行，即可把这一行一起拆下；' +
        '拆线相符前停发新单。';
      weavePanelEl.appendChild(warn);
    }

    // 在手行单
    if (view.activeTicket) {
      var t = view.activeTicket;
      var card = document.createElement('div');
      card.className = 'wv-ticket' + (t.stale ? ' stale' : '');
      var head = document.createElement('div');
      head.className = 'wv-ticket-head';
      head.innerHTML = '行单 <small>' + t.id.slice(0, 8) + '</small> · <b>第 ' + (t.row + 1) +
        ' 行</b> · 状态：' + (t.status === 'held' ? '在手·未开织' : '已开织');
      card.appendChild(head);

      var label = document.createElement('div');
      label.className = 'wv-label';
      label.textContent = '领取时服务端确认的色格（' + (t.stale ? '该行此后被改过，实物仍按此单登记' : '与当前图一致') + '）：';
      card.appendChild(label);
      card.appendChild(colorStrip(t.patternColors));
      card.appendChild(document.createElement('br'));

      if (isA) {
        var btns = document.createElement('div');
        btns.className = 'wv-actions';
        if (t.status === 'held') {
          btns.appendChild(makeBtn('开织', 'wv-btn', function () {
            session.startTicket(t.id);
          }, offline));
          btns.appendChild(makeBtn('退单（未开织可退）', 'wv-btn ghost', function () {
            if (window.confirm('确认退回第 ' + (t.row + 1) + ' 行的行单？')) session.returnTicket(t.id);
          }, offline));
        }
        btns.appendChild(makeBtn('报织成', 'wv-btn primary', function () {
          openReportDialog(t);
        }, offline));
        card.appendChild(btns);
      } else {
        var ro = document.createElement('p');
        ro.className = 'hint';
        ro.textContent = '工位 B 只读：A 可开织/报织成/退单。';
        card.appendChild(ro);
      }
      weavePanelEl.appendChild(card);
    } else {
      // 无在手行单：A 可领新单（有差异时服务端会拒绝）
      var claimWrap = document.createElement('div');
      claimWrap.className = 'wv-actions';
      if (isA) {
        var claimBtn = makeBtn('领第 ' + (view.nextRow + 1) + ' 行行单', 'wv-btn primary', function () {
          session.claimTicket();
        }, offline || !view.canClaim);
        claimWrap.appendChild(claimBtn);
        if (!view.canClaim && view.blockedReason) {
          var why = document.createElement('p');
          why.className = 'wv-blocked';
          why.textContent = view.blockedReason;
          claimWrap.appendChild(why);
        }
      } else {
        var whyB = document.createElement('p');
        whyB.className = 'hint';
        whyB.textContent = '无在手行单。' + (view.blockedReason || 'A 工位可领下一张。');
        claimWrap.appendChild(whyB);
      }
      weavePanelEl.appendChild(claimWrap);

      // 拆线登记：仅无在手行单时可用
      if (view.canUnravel) {
        var rv = document.createElement('div');
        rv.className = 'wv-unravel';
        var rvText = document.createElement('div');
        rvText.className = 'wv-label';
        if (view.earliestDiff !== null) {
          rvText.innerHTML = '拆线登记：从布尾拆 ' + view.unravelRows +
            ' 行（拆到第 ' + (view.earliestDiff + 1) + ' 行，含该行），或自行登记剩余行数。';
        } else {
          rvText.textContent = '拆线登记：登记拆完后实际剩下的行数，保留这些行的实物记录。';
        }
        rv.appendChild(rvText);
        var row = document.createElement('div');
        row.className = 'wv-actions';
        var input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = String(view.physicalRows);
        input.value = String(view.earliestDiff !== null ? view.earliestDiff : 0);
        input.className = 'wv-input';
        row.appendChild(input);
        row.appendChild(makeBtn('登记拆线', 'wv-btn', function () {
          var n = parseInt(input.value, 10);
          if (!Number.isInteger(n)) { showWeaveError('剩余行数必须是整数'); return; }
          session.unravel(n);
        }, offline || !isA));
        rv.appendChild(row);
        weavePanelEl.appendChild(rv);
      }
    }

    renderWeaveHistory(view);
  }

  // 报织成弹窗：默认按行单颜色逐格预填，织样师按实物逐格核对修改
  function openReportDialog(ticket) {
    var mask = document.createElement('div');
    mask.className = 'wv-modal-mask';
    var dlg = document.createElement('div');
    dlg.className = 'wv-modal';
    dlg.innerHTML = '<h4>报织成 · 第 ' + (ticket.row + 1) + ' 行</h4>' +
      '<p class="hint">按行单颜色登记实物（默认与单一致）；点色块可改登记色号。</p>';
    var grid = document.createElement('div');
    grid.className = 'wv-report-grid';
    var chosen = ticket.patternColors.slice();
    chosen.forEach(function (id, i) {
      var cell = document.createElement('button');
      cell.className = 'wv-report-cell';
      cell.style.background = JacquardPattern.HEX_BY_ID[id];
      cell.title = '第 ' + (i + 1) + ' 格 · ' + colorName(id);
      cell.dataset.idx = String(i);
      cell.addEventListener('click', function () {
        var cur = chosen[i];
        var order = JacquardPattern.PALETTE.map(function (p) { return p.id; });
        chosen[i] = order[(order.indexOf(cur) + 1) % order.length];
        cell.style.background = JacquardPattern.HEX_BY_ID[chosen[i]];
        cell.title = '第 ' + (i + 1) + ' 格 · ' + colorName(chosen[i]);
      });
      grid.appendChild(cell);
    });
    dlg.appendChild(grid);

    var actions = document.createElement('div');
    actions.className = 'wv-actions';
    actions.appendChild(makeBtn('取消', 'wv-btn ghost', function () {
      mask.remove();
    }));
    actions.appendChild(makeBtn('确认报织成', 'wv-btn primary', function () {
      session.reportTicket(ticket.id, chosen.slice());
      mask.remove();
    }));
    dlg.appendChild(actions);
    mask.appendChild(dlg);
    document.body.appendChild(mask);
  }

  function renderWeaveHistory(view) {
    if (!view.history.length) return;
    var box = document.createElement('div');
    box.className = 'wv-history';
    box.innerHTML = '<div class="wv-label">行单流水（最新在下）</div>';
    var ul = document.createElement('ul');
    view.history.slice().reverse().forEach(function (h) {
      var li = document.createElement('li');
      var statusText = h.status === 'held' ? '在手'
        : h.status === 'weaving' ? '已开织'
        : h.status === 'woven' ? (h.detached ? '已拆' : '已织成')
        : '已退单';
      li.textContent = '第 ' + (h.row + 1) + ' 行 · ' + statusText + ' · ' + h.id.slice(0, 8);
      li.className = 'st-' + h.status + (h.detached ? ' detached' : '');
      ul.appendChild(li);
    });
    box.appendChild(ul);
    weavePanelEl.appendChild(box);
  }

  function renderAll() {
    draw();
    renderHistory();
    renderStatus();
    renderWeavePanel();
    updateCellInfo();
  }

  /* ---------------- 启动 ---------------- */

  document.querySelectorAll('[data-station]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      pickStation(btn.dataset.station);
    });
  });

  var param = new URLSearchParams(location.search).get('station');
  buildPalette();
  resizeCanvas();
  if (param === 'A' || param === 'B') pickStation(param);
})();
