'use strict';

/*
 * DOM 级端到端测试（无浏览器环境的替代验证）：
 * 用 jsdom 加载真实 public/index.html + 全部 shared/public 脚本，
 * 桩掉 CanvasRenderingContext2D（jsdom 不渲染）与 WebSocket（接真实服务端），
 * 驱动页面上真实的按钮/弹窗事件，走一遍：
 *   选工位 → 领单 → 报织成 → 改图产生差异 → 停发新单 → 拆线 → 相符后续织。
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const WebSocket = require('ws');

process.env.PORT = '0';
const serverModule = require('../server.js');
const { server } = serverModule;

const ROOT = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function loadScript(window, rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  window.eval(code);
}

function makeDom(port) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:' + port + '/'
  });
  const { window } = dom;

  // 桩 canvas getContext（jsdom 不实现 2d 渲染；draw 调用全部空实现）
  window.HTMLCanvasElement.prototype.getContext = function () {
    return new Proxy({}, {
      get: () => () => {},
      set: () => true
    });
  };
  window.HTMLCanvasElement.prototype.getBoundingClientRect = function () {
    return { width: 480, height: 480, left: 0, top: 0, right: 480, bottom: 480 };
  };

  // 用真实 ws 库接服务端
  const stubs = [];
  window.WebSocket = function (url) {
    const real = new WebSocket(url);
    const listeners = { open: [], message: [], close: [], error: [] };
    real.on('open', () => listeners.open.forEach((f) => f({})));
    real.on('message', (raw) => listeners.message.forEach((f) => f({ data: raw.toString() })));
    real.on('close', (ev) => listeners.close.forEach((f) => f(ev || { code: 1000 })));
    real.on('error', () => listeners.error.forEach((f) => f({})));
    const stub = {
      send: (d) => real.send(d),
      close: () => real.close(),
      addEventListener: (t, f) => listeners[t] && listeners[t].push(f),
      set onopen(f) { listeners.open.push(f); },
      set onmessage(f) { listeners.message.push((ev) => f(ev)); },
      set onclose(f) { listeners.close.push(f); },
      set onerror(f) { listeners.error.push(f); },
      get readyState() { return real.readyState; },
      // 测试拆卸用：模拟同工位被顶（4002），页面停止自动重连
      _fireClose(code) { listeners.close.forEach((f) => f({ code })); },
      _real: real
    };
    stubs.push(stub);
    return stub;
  };
  window.WebSocket.OPEN = 1;
  window.WebSocket.CONNECTING = 0;
  window.crypto = require('crypto').webcrypto;
  window.alert = () => {};

  // 按 index.html 的顺序加载真实脚本
  loadScript(window, 'shared/pattern.js');
  loadScript(window, 'shared/engine.js');
  loadScript(window, 'shared/weaving.js');
  loadScript(window, 'shared/session.js');
  loadScript(window, 'public/app.js');
  dom._stubs = stubs;
  return dom;
}

// 拆卸：先发 4002 让页面停止重连，再终止底层 socket，杜绝测试结束后的异步活动
function teardownDom(dom) {
  for (const stub of dom._stubs) {
    try { stub._fireClose(4002); } catch (_) { /* ignore */ }
    try { stub._real.removeAllListeners(); stub._real.terminate(); } catch (_) { /* ignore */ }
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(ms) { await delay(ms || 150); }

function click(window, selector) {
  const el = window.document.querySelector(selector);
  assert.ok(el, '元素存在: ' + selector);
  el.dispatchEvent(new window.Event('click', { bubbles: true }));
}
function text(window, selector) {
  const el = window.document.querySelector(selector);
  return el ? el.textContent : null;
}

let baseUrl;
before(async () => {
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'ws://127.0.0.1:' + server.address().port;
});
after(async () => {
  serverModule.wss.close();
  await new Promise((resolve) => server.close(resolve));
});

describe('DOM 端到端：改图后回报与拆线后续织', () => {
  test('A 工位页面完整走查领织/差异/拆线/续织，B 页面同看核对结果', async () => {
    serverModule.resetForTests();
    const port = server.address().port;
    const domA = makeDom(port);
    const domB = makeDom(port);
    const wA = domA.window;
    const wB = domB.window;

    // 选工位
    click(wA, '[data-station="A"]');
    click(wB, '[data-station="B"]');
    await settle(300);
    assert.ok(text(wA, '#weave-panel').includes('下一张行单'));
    assert.ok(text(wB, '#weave-panel').includes('工位 B 只读'));

    // A 领第 1 行行单
    const claimBtn = wA.document.querySelector('#weave-panel .wv-btn.primary');
    assert.ok(claimBtn && claimBtn.textContent.includes('第 1 行'));
    claimBtn.dispatchEvent(new wA.Event('click', { bubbles: true }));
    await settle();
    assert.ok(text(wA, '#weave-panel').includes('领取时服务端确认的色格'));
    // B 也看到同一张在手单
    assert.ok(text(wB, '#weave-panel').includes('在手'));

    // 报织成：打开弹窗并确认（默认按行单色登记 = 与图相符）
    const reportBtn = Array.from(wA.document.querySelectorAll('#weave-panel .wv-btn'))
      .find((b) => b.textContent.includes('报织成'));
    reportBtn.dispatchEvent(new wA.Event('click', { bubbles: true }));
    await settle();
    const modalCells = wA.document.querySelectorAll('.wv-report-cell');
    assert.strictEqual(modalCells.length, 24, '弹窗逐格登记 24 色');
    const confirmBtn = Array.from(wA.document.querySelectorAll('.wv-modal .wv-btn'))
      .find((b) => b.textContent.includes('确认报织成'));
    confirmBtn.dispatchEvent(new wA.Event('click', { bubbles: true }));
    await settle();
    // 相符提示出现
    assert.ok(/全部相符/.test(text(wA, '#weave-panel')));
    assert.ok(text(wA, '#weave-panel').includes('布上实物'));

    // B 改第 1 行第 1 格颜色 → 产生差异（经服务端引擎受理并广播，等价 B 一笔改色）
    const Engine = require('../../shared/engine.js');
    const op = {
      id: 'dom-p1', type: 'paint', author: 'B', color: 'gold',
      cells: [{ row: 0, col: 0 }], clientSeq: 1
    };
    const check = Engine.validateOp(serverModule.state, op, ['A', 'B']);
    assert.ok(check.ok, check.reason);
    Engine.applyOp(serverModule.state, op);
    // 触发与服务端一致的广播路径：直接发 weaveUpdate 给所有连接
    const view = serverModule.currentWeaveView();
    serverModule.wss.clients.forEach((ws) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'weaveUpdate', weaveView: view, peerCount: 2 }));
      }
    });
    await settle(300);

    // A、B 页面都标最早不同=第 1 行、拆 1 行、停发新单
    const panelA = text(wA, '#weave-panel');
    const panelB = text(wB, '#weave-panel');
    assert.ok(/最早不同：第 1 行/.test(panelA), 'A 标最早不同行: ' + panelA.slice(0, 60));
    assert.ok(/拆掉 1 行/.test(panelA));
    assert.ok(/拆线相符前停发新单/.test(panelA));
    assert.ok(/最早不同：第 1 行/.test(panelB), 'B 同看差异');
    // 领单按钮置灰
    const blockedClaim = wA.document.querySelector('#weave-panel .wv-btn.primary');
    assert.ok(blockedClaim === null || blockedClaim.disabled, '有差异时领单不可点');
    // 拆线区出现
    assert.ok(text(wA, '#weave-panel').includes('拆线登记'));

    // A 登记拆线：剩 0 行
    const unravelInput = wA.document.querySelector('#weave-panel .wv-input');
    unravelInput.value = '0';
    const unravelBtn = Array.from(wA.document.querySelectorAll('#weave-panel .wv-btn'))
      .find((b) => b.textContent.includes('登记拆线'));
    unravelBtn.dispatchEvent(new wA.Event('click', { bubbles: true }));
    await settle(300);
    // 差异提示清除、可重新领第 1 行
    const after = text(wA, '#weave-panel');
    assert.ok(!/最早不同/.test(after), '拆线后差异提示清除');
    const newClaim = wA.document.querySelector('#weave-panel .wv-btn.primary');
    assert.ok(newClaim && !newClaim.disabled && newClaim.textContent.includes('第 1 行'));

    // 相符后从第 1 行重领，新单固化改色后的 gold
    newClaim.dispatchEvent(new wA.Event('click', { bubbles: true }));
    await settle();
    const again = text(wA, '#weave-panel');
    assert.ok(again.includes('第 1 行'), '从第 1 行接着领');

    teardownDom(domA);
    teardownDom(domB);
  });

  test('未开织可退单，退单后重领仍是同一行', async () => {
    serverModule.resetForTests();
    const dom = makeDom(server.address().port);
    const w = dom.window;
    click(w, '[data-station="A"]');
    await settle(300);

    w.document.querySelector('#weave-panel .wv-btn.primary')
      .dispatchEvent(new w.Event('click', { bubbles: true }));
    await settle();
    const returnBtn = Array.from(w.document.querySelectorAll('#weave-panel .wv-btn'))
      .find((b) => b.textContent.includes('退单'));
    assert.ok(returnBtn && !returnBtn.disabled);
    w.confirm = () => true;
    returnBtn.dispatchEvent(new w.Event('click', { bubbles: true }));
    await settle(300);

    const panel = text(w, '#weave-panel');
    assert.ok(/领第 1 行行单/.test(panel), '退单后下一张仍是第 1 行');
    // 流水里有一条已退单
    assert.ok(/已退单/.test(panel));
    teardownDom(dom);
  });
});
