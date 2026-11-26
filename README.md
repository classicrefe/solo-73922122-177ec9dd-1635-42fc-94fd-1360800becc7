# 提花色格 · 双工位协同改色台（含逐行领织）

两位织样师各用一个工位（A / B），在浏览器里同时修改同一张内置 24×24 提花色格图：
按住拖过若干格子，抬手即**整笔多格一起改色**。Node.js 服务端通过 WebSocket 同步，
交叠格按**服务端首次收下各笔的顺序叠色**；每人可撤销/恢复自己的任意一笔，
撤销露出下层仍有效的颜色，恢复回到原来的叠放位置。支持断线续画与重连按序补交。

修样页另带**逐行领织**：A 工位从第 1 行起逐行领行单、按单报织成；服务端随时用当前图
核对已织色格，改色/撤销/恢复后标出最早不同的一行并提示从布尾拆几行，相符前停发新单。

## 快速开始

### Docker Compose（演示页推荐）

```bash
docker compose up --build
# 浏览器打开 http://localhost:8080
# 两个标签页分别选择工位 A、工位 B（或直接访问 ?station=A / ?station=B）
```

### 直接用 Node 运行

```bash
npm install
npm start            # 默认 8080 端口，可用 PORT 覆盖
# 打开 http://localhost:8080
```

### 测试与冒烟

```bash
npm test                       # 35 项：引擎/织样单元测试 + 真实 WebSocket 双客户端集成测试
node scripts/smoke.js          # 对已运行的服务端跑 18 项改色线协议冒烟（默认 8080）
node scripts/smoke-weaving.js  # 对已运行的服务端跑 18 项逐行领织线协议冒烟（默认 8080）
```

## 逐行领织规则对照

| 需求 | 实现 |
| --- | --- |
| A 工位从第 1 行开始逐行领织，一次只持一张行单 | `shared/weaving.js` 的 `findActiveTicket` 保证手上同时只有 held/weaving 单；未结清再领被拒（“手上的行单结清后才能领下一张”） |
| 行单显示领取时服务端确认的色格 | 领取瞬间 `snapshotRowColors` 把该行 24 个有效色号固化进 `patternColors`，此后改色不改旧单；面板色条与画布行框展示 |
| 报织成按单上颜色登记实物 | 弹窗默认预填行单色、可逐格改登记色；服务端校验 24 格合法色号后存入 `reportedColors`，留下按行实物记录 |
| 未开织可退单 | 状态机 held→returned（开织 held→weaving 后拒绝退单）；退单不产生实物行，重领仍是同一行 |
| 旧单迟到/重复回报不能推进新单 | 已 woven 单重复回报被拒；拆线把旧单标 `detached`，再回报被拒；每个请求带 `reqId`，服务端 `seenReqIds` 幂等去重 |
| 用服务端当前图核对已织色格，两工位都能看到 | 每次改色/领织动作后服务端 `buildView` 重算并 `weaveUpdate` 广播；快照也带同一视图，A、B 看到一致结果 |
| 改色/撤销/恢复后标最早不同行，告知从布尾拆几行 | `earliestDiff` 取首个有差异的实物行，`unravelRows = 实物行数 - earliestDiff`；相符时 `earliestDiff=null`，提示自动清除 |
| 有差异停发新单，手上的单仍可回报/退回 | `validateClaim` 在 `earliestDiff!==null` 时拒绝领单；held/weaving 单的 report/return 不受影响 |
| 无在手单时登记拆完剩几行，保留这几行实物记录 | `unravel` 仅在无在手单时可用，按 `remainingRows` 把布尾行的 woven 单标 `detached`（行单流水保留可查），剩余行实物记录不动 |
| 已织部分相符后从下一行接着领 | 核对相符且无在手单时 `canClaim=true`，新单从 `physicalRows`（下一未织行）开始，固化当前最新图 |

## 功能与规则对照（协同改色）

| 需求 | 实现 |
| --- | --- |
| 同一张内置提花色格图 | `shared/pattern.js` 纯函数生成 24×24 底图与色盘，浏览器和服务端共用同一份 |
| 两个工位 | 连接先 `hello` 选择 A/B；同工位新连接顶掉旧连接（4002），状态以服务端连接身份为准 |
| 拖一笔给多格改色、整笔一起生效 | 前端 pointer 事件收集去重格子，抬手笔生成一个 `paint` 操作；服务端一次 `applyOp` 整体受理 |
| 交叠格按服务端首次收下顺序叠色 | 每笔受理时分配全局单调 `seq`，每格维护按 seq 升序的叠层，最上层有效笔决定显示色 |
| 撤销/恢复自己的任意一笔 | 只切换 paint 的 `active` 标志，**不改变 seq 层位**；撤销露出下层，恢复回到原叠放位置 |
| 断线可继续画/撤销/恢复 | 操作先进本机 `pending` 队列并乐观渲染，无需在线 |
| 重连按本机顺序补交 | 重连发 `hello` 收全量快照对账：已确认的出队，其余按本机 `clientSeq` 顺序重发 |
| 应答丢失可重发、已收只生效一次 | 每笔带全局唯一 id；服务端 `allOpIds` 去重，重复 id 返回 `duplicate` 错误，绝不二次生效；页面有“重发待确认”按钮 |
| 补交完两边看到同一张图 | 服务端单一事实源 + 全量快照对账；集成测试断言两端 seq、操作集合与各色格显示完全一致 |

## 目录结构

```
shared/
  pattern.js   内置底图、色盘（浏览器/Node 共用 UMD）
  engine.js    纯函数状态引擎：校验、按 seq 叠色、撤销/恢复翻标志位、快照序列化
  weaving.js   逐行领织域：行单状态机、领取固化色格、报织/退单/拆线、当前图核对与差异视图
  session.js   客户端同步会话：pending 队列、乐观视图、快照对账补交、领织动作封装
server/
  server.js    内置 http 静态服务 + ws WebSocket；改色/领织受理、id 与 reqId 去重、广播
  test/        node:test 单元测试与集成测试
public/        演示页面（画布拖笔、色盘、笔迹面板、逐行领织面板、连接/待确认状态）
scripts/
  smoke.js          改色 WebSocket 报文级冒烟脚本
  smoke-weaving.js  逐行领织 WebSocket 报文级冒烟脚本
Dockerfile / docker-compose.yml   容器化演示（含 /healthz 健康检查）
```

## 协议摘要

- 客户端 → 服务端：`hello`（选工位）、`op`（提交改色/撤销/恢复）、`resync`（重拉快照）、
  `weave`（领织动作：`claim`/`start`/`report`/`return`/`unravel`，带唯一 `reqId`）
- 服务端 → 客户端：`snapshot`（全量状态，含 `weaving` 与 `weaveView`）、`ack`（改色受理）、
  `op`（广播含全局 seq）、`weaveAck`/`weaveError`（领织应答/拒绝，带 `reqId` 与 `duplicate`）、
  `weaveUpdate`（改色或领织后广播最新核对视图）、`error`（含 `duplicate` 标志）、`presence`
- 改色操作对象：`{ id, type: 'paint'|'undo'|'redo', author, color?, cells?, paintId?, clientSeq }`
- 领织动作对象：`{ reqId, kind, station, ticketId?, colors?, remainingRows? }`

## 实测结果（本仓库交付前）

- `npm test`：**35/35 通过**。含原有交叠叠色、撤销露下层、层位恢复、越权拒绝、幂等、
  快照往返与断线补交等 15 项；新增逐行领织单元测试 16 项（领取/固化/一次一张、状态机、
  reqId 幂等、当前图核对、差异停发、拆线保留、旧单拒绝、快照往返）与 WebSocket 集成测试 4 项
  （双工位视图同步、改色差异到拆线续织全链路、B 越权与重复/迟到回报、重连快照）。
- `scripts/smoke.js` 对实时服务端：**18/18 通过**。
- `scripts/smoke-weaving.js` 对实时服务端：**18/18 通过**。含快照织样视图、领取/开织/
  报织成、停发新单、改色核对差异与拆线行数、reqId 幂等、已织成/已拆旧单回报拒绝、
  拆线相符后从第 1 行重领且固化新色、重连快照保留在手单。
- 静态资源与 `/shared/*.js`（含 `weaving.js`）经 HTTP 全部 200；目录穿越请求 404。

## 待完成 / 已知边界

- 本环境未安装 Docker，compose 文件按标准结构人工复核，未在本机实际 `docker compose up`；
  在有 Docker 的机器上可直接构建运行。
- 状态保存在内存，服务端重启后操作历史与领织记录清空（演示用途）；持久化未做。
- 未做用户认证，工位身份靠自选；同工位互踢仅适合同一台演示机双标签场景。
- 领织/报织/退单/拆线限定 A 工位执行，B 工位只读同一核对视图（按需求“两工位都能看到结果”）。
- 领织动作要求在线（无本地待发队列）；改色仍支持断线乐观操作与重连补交。
- 撤销/恢复目标笔不存在、重复切换等情况服务端会拒绝并提示；客户端按钮置灰以服务端裁决为准。
- 无操作级游标/选区协同与编辑锁；当前模型为“最后受理者在上层”的叠色语义，无冲突弹窗。
