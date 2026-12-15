# Cloudflare 免费版约束核对（yirensha-web）

- 核对对象：`yirensha-web` main `1b4c766`（2026-12-15 工作区）
- 官方文档查阅日期：2026-12-15
- 范围：Workers、Static Assets、Durable Objects（DO）的免费额度，以及家用电脑 + Cloudflare Tunnel 的可行性
- 本文只做评估，不改产品代码。所有“实测”均在本机 Node 22 沙箱完成，不是 Workers 运行时；涉及 CPU 的结论需以线上指标复核，已单独标注。

## 结论摘要

- **脚本体积已不是约束**：Workers 自 2026-09-04 起统一为 **64 MiB 未压缩**、取消压缩体积上限；本项目 worker 实测 **2.22 MB 未压缩 / 488 KB gzip**，余量很大。仓库里“免费 3 MB / 付费 10 MB”的注释已过时。
- **Static Assets 容量足够**：免费版 **20,000 文件 / 单文件 25 MiB**，静态资源请求免费且不限量；本项目 `web/assets` 为 **341 文件 / 56.9 MB / 最大 7.57 MB（7.21 MiB）**，三项都通过。但当前 `/assets/*` 由 Worker 转发，图片请求会消耗 Worker 的 100k/天，而不是走免费静态额度。
- **DO 免费版可用，但按“房间·小时”算很紧**：100,000 请求/天、13,000 GB-s/天、5 GB 存储/账户、1 GB/DO，且只支持 SQLite 后端。常驻 WebSocket 不休眠时按 128 MB 持续计费，免费额度约等于 **28.2 个房间·小时/天**，即 30 分钟一局约 **56 局/天**；一个房间 7×24 开着就用掉约 85%。
- **真正先触顶的是广播与存档写放大，不是脚本大小**：30 张构筑卡组单次快照约 **47 KB/座位**，一局下行约 **14–20 MB/房间**；默认全牌池（532 张卡实例）单次快照约 **301 KB/座位**，一局下行可达 **210 MB/房间**，每局还有约 **98 次（构筑）到 114–231 次（全池）**的全量存档写入。
- **迁移判断**：免费版适合 **≤约 50 局/天**的内测；再往上优先升 Workers Paid（按量，通常比换 VPS 便宜），**约 500–1,000 局/天以上、需要 24×7 房间、或必须改善大陆延迟/自控运维**时再换 2C2G VPS。家用电脑 + Tunnel 只适合自用测试或 1–3 个房间的小范围试玩。

## 1. Workers 免费版

| 项目 | 官方免费额度 | 本项目现状 | 判断 |
|---|---|---|---|
| 脚本大小 | 64 MiB（未压缩；无压缩体积上限） | 2,218,571 B（2.12 MiB）；gzip 488,183 B | 通过，余量约 30 倍 |
| 每日请求 | 100,000/天，00:00 UTC 重置（北京时间 08:00） | 健康检查、页面、bundle、CSS、`/assets/*` 都走 Worker | 小规模够用；按页面加载计约 1,000–3,000 次/天 |
| 单次 CPU | HTTP 请求 10 ms | 入口只做路由和 `ASSETS.fetch`；按代码路径估算远低于 1 ms（未单独压测） | 入口无风险 |
| 内存 | 128 MB/isolate | 未实测常驻内存 | 未见风险 |
| 启动时间 | 1 秒 | 2.22 MB bundle，冷启动未实测 | 预计通过，未核实 |
| 子请求 | 50/请求 | 每个 `/assets/*` 一次 `ASSETS.fetch` | 单请求 1 次，通过 |

补充：

- `src/worker/assets.gen.ts` 单独是 1.35 MB（内嵌 HTML + 前端 bundle + CSS）；完整 worker bundle 是 2.22 MB。`src/worker/heroArt.gen.ts` 还有 1.72 MB 的历史 base64 生成物，但当前 `index.ts` 没有引用它，打包不包含。
- 页面与资源目前都由 Worker 返回：`/`、`/bundle.js`、`/paper-theme.css` 直接读内嵌字符串；`/assets/*` 剥掉前缀后交给 `ASSETS.fetch`。因此**每次图片请求都算一次 Worker 请求**，不能按“静态资源免费且不限量”来估容量。
- 每日 100k 是 Worker 请求池，和 DO 的 100k 请求池是两套额度。

## 2. Workers Static Assets

| 项目 | 官方免费额度 | 本项目现状 | 判断 |
|---|---|---|---|
| 文件数 | 20,000/Worker 版本 | 341 | 通过（占用 1.7%） |
| 单文件大小 | 25 MiB | 最大 7,565,233 B（约 7.21 MiB，`assets/heroes/portrait/萧何.png`） | 通过 |
| 总容量 | 官方未列出总量上限；存储不额外收费 | 56.9 MB（其中卡图 34.0 MB、原始立绘 19.4 MB、压缩立绘 1.29 MB） | 通过 |
| 请求额度 | 命中静态资源时**免费且不限量**；未命中才调用 Worker | 当前 URL 是 `/assets/...`，而 assets 根目录对应 `/heroes/...`，全部不命中，转由 Worker 取 | **当前写法拿不到免费额度** |

重写前端后的判断：

- 仅按容量，56 MB 卡图/英雄图完全放得下；线上实际使用 `assets/heroes/opt/` 的压缩图时，卡图 + 压缩立绘 + 头像 + 背景合计约 37 MB，更宽松。
- 要让静态请求真正免费，需要让请求路径与 assets 清单一致（例如把目录布局改成包含 `assets/` 前缀，或把页面 URL 改成 `/heroes/...`），或配置 SPA/`not_found_handling`，避免所有未知路径都回 Worker。这属于后续改造项，本文不展开。

## 3. Durable Objects 免费版

### 3.1 额度与限制

| 项目 | 官方免费额度/限制 | 本项目现状 | 判断 |
|---|---|---|---|
| 是否可用 | 可用，但**只能用 SQLite 后端** | `wrangler.jsonc` 使用 `new_sqlite_classes` | 通过 |
| DO 类数量 | 100/账户 | 1 个 `GameDO` | 通过 |
| 请求 | 100,000/天（含 HTTP、WS 消息、alarm） | 每次入站 WS 消息都算；出站消息不计费 | 30 分钟一局约 227 次（含心跳），约 440 局/天 |
| 时长 | 13,000 GB-s/天 | 不用 Hibernation，WebSocket 连接期间常驻 128 MB | **约 28.2 房间·小时/天，最先触顶** |
| 存储/账户 | 5 GB | 每局终局存档约 46–308 KB | 约 1.7 万–10.8 万个已结束房间 |
| 存储/DO | 1 GB | 单房间远低于 1 GB | 通过 |
| 单值大小 | key + value ≤ 8 MB | 存档 46–308 KB | 通过，但长局需关注 |
| WS 消息大小 | 32 MiB（仅接收） | 上行只有意图/回答，远小于 1 KB | 通过 |
| 行读/行写 | 5,000,000 行读/天；100,000 行写/天（SQLite 存储计费自 2026-01 起） | 每次操作 `storage.put('save')` 一次全量快照：构筑约 98 次/局，全池约 114–231 次/局 | 约 430–1,000 局/天，通常晚于时长触顶 |
| CPU/请求 | 官方两处表述冲突：DO Limits 表写 30 秒默认；FAQ 又说与 Workers 计划一致（免费 10 ms） | 见 4.3 实测 | **未核实**，需线上指标确认 |

### 3.2 一局一 DO + 常驻 WebSocket + 全量广播

- 一局一 DO、房间码 `idFromName` 的模式本身没问题；免费版对 DO 数量没有实际约束。
- 关键在**时长**：代码没有使用 WebSocket Hibernation API，`accept()` 后只要连接在，DO 就按 128 MB 持续计费。20 分钟无操作只会关闭连接，不会让 DO 休眠；页面开着不操作也算常驻。
- 按免费 13,000 GB-s/天：
  - `13,000 ÷ (0.128 × 3,600) ≈ 28.2` 房间·小时/天；
  - 30 分钟一局 ≈ **56 局/天**；20 分钟一局 ≈ **85 局/天**；
  - 一个房间 7×24 常开 ≈ `24 × 3,600 × 0.128 = 11,059 GB-s`，占免费额度 **85%**，即**最多约 1.18 个全天候房间**。
- 请求额度通常晚于时长触顶：30 分钟一局约 83 次业务消息 + 144 次心跳 ≈ 227 次，100k/天 ≈ 440 局/天。官方对“入站 WS 消息按 20:1 折算”仅说明用于计费口径，免费额度是否同样折算**未核实**；上表按 1:1 保守估算。
- 存储写额度通常也晚于时长触顶：30 张卡组约 98 次/局，100k 行写 ≈ 1,000 局/天；默认全池约 114–231 次/局 ≈ 430–880 局/天。
- 5 GB 账户存储没有 TTL 兜底：已结束房间的存档会一直占着，按 46 KB/局约 10.8 万局、按 290 KB/局约 1.7 万局后写满。免费额度用尽后写入报错，需清理或加 TTL。

## 4. 结合项目实测的估算

### 4.1 口径

- 用 `GameSession` 直接驱动双人自动应答，统计每条下行消息的 `JSON.stringify` 字节数、`persistHook` 的存档字节数、入站消息数与进程 CPU。
- 两组牌：默认牌池（无卡组码，双方各约 266 张，共 532 个卡实例）与预设 30 张构筑（`preset-burn`，共 70 个卡实例）。
- 自动玩家会积极响应，状态消息数偏上限；人类对局通常更少，但“每次操作广播全量快照”这一结构不变。

### 4.2 体积

| 指标 | 30 张构筑 | 默认全牌池 |
|---|---|---|
| 单次快照 `state` | 43.8–52.2 KB（均值约 47 KB） | 301 KB 起，长局约 315 KB |
| 单次广播（双方各一份） | 约 94 KB | 约 602 KB |
| 一局快照条数（15–20 回合） | 306–433 条 | 3,689 条（40 回合，自动应答偏激进） |
| 一局下行/座位 | 7.2–10.2 MB | 105 MB |
| 一局下行/房间 | 14.3–20.3 MB | 210 MB |
| 终局存档 | 均值 45.7 KB，最大 52.0 KB | 均值 298 KB，最大 308 KB |
| 战报条数/字节 | 163–196 条 / 5.5–6.1 KB | 427 条 / 16.4 KB |
| 每次操作 CPU（Node，含结算+广播+存档） | p50 4.1–4.5 ms，p95 9.4 ms，max 15.9 ms | p50 27.2 ms，p95 84.1 ms，max 168 ms |
| 每条入站消息平均 CPU（Node） | 1.65–1.70 ms | 9.31 ms |

### 4.3 解读

- **全量快照是主要成本**：`viewOf()` 把每个卡实例都序列化一遍，默认全牌池 532 个实例就固定带来约 301 KB/座位；即使对手隐藏信息已掩码，字节量仍在。30 张构筑把实例数降到 70，快照直接降到约 47 KB。
- **存档是“每次操作全量重写”**：`saveState()` 对 300 KB 状态做 JSON 深拷贝，再 `storage.put('save')`。一局约 98–231 次写，既是存储行写压力，也是 CPU 压力（默认全池单次约 1.9 ms 的 `saveState`，加上写盘前序列化约 1.3 ms）。
- **CPU 是否触限取决于免费 DO 实际按 10 ms 还是 30 s**：
  - 若按 Workers 免费的 10 ms/请求：30 张构筑的**操作级** p95 已到 9.4 ms（一个操作可能含多条入站消息，单请求通常更低），属于边缘；默认全池 p95 84 ms，**大概率触限**。
  - 若按 DO Limits 表的 30 s：两者都不会触限。
  - 官方两处表述不一致，标记**未核实**；上线前应看 Workers/DO 的 CPU 指标（`exceededCpu`）确认。
- **长对局存档**：主要随卡实例数和战报线性增长。按实测约 0.5–0.6 KB/卡实例、约 34–40 B/战报条线性外推，1000 条战报只增加约 35–40 KB；离 8 MB 单值上限很远。真正的风险是“无 TTL 的 5 GB 账户存储”和“每次全量写”的行写额度，而不是单值上限。
- **出站字节不直接计费**：DO 对出站 WS 消息不收费，Cloudflare 侧也不按 Worker 出站字节收费；210 MB/局主要影响客户端流量与 DO 序列化 CPU，不会直接产生账单。

## 5. 迁移判断

### 5.1 继续用 Cloudflare 的规模上限

**免费版够用的区间（建议）**

- ≤约 **50 局/天**（30 分钟一局），或 ≤约 **28 房间·小时/天**；
- 同时常开的房间 ≤约 **1 个**（7×24 只能 1 个）；
- 使用 **30 张构筑卡组**，不要长期用默认全牌池；
- 页面/资源请求 ≤约 **1,000–3,000 次完整加载/天**（当前 `/assets/*` 走 Worker 的写法）；
- 能接受没有房间 TTL、没有历史战绩、没有细粒度监控。

**中间档：Workers Paid（通常不需要换 VPS）**

- $5/月起，DO 含 100 万请求/月 + 400,000 GB-s/月（约 28.9 房间·小时/天，和免费日额度接近），超出 $12.50/百万 GB-s。
- 粗算：100 局/天（30 分钟）约 1,500 房间·小时/月，超量约 29 万 GB-s，约 **$8–9/月**；1,000 局/天约 **$80–90/月**。
- 这个区间内，Cloudflare 仍比自建 VPS 省运维；只有到“数百至上千局/天”或需要自控时才考虑 VPS。

**必须换 VPS 的信号**

- 稳定超过 **500–1,000 局/天**，或需要大量 7×24 常驻房间；
- 需要房间 TTL、战绩持久化、审计、灰度、细粒度监控等 Cloudflare 免费版不提供的运维能力；
- 必须改善中国大陆访问延迟（Cloudflare 全球边缘在境外，官方明确说明境外路由存在显著延迟与可靠性问题）；
- 或免费 DO 的 CPU 10 ms 口径被证实适用于本负载，而默认全池无法在 10 ms 内完成一次结算+广播+存档。

### 5.2 换到 2C2G VPS 要动哪些模块

| 模块 | 现状 | 迁移做法 |
|---|---|---|
| `web/src/worker/do.ts` | 座位、重连、20 分钟空闲踢人、存档、rematch | 改成 Node 的 `Room` 类：`ws` 库 + 房间注册表；保留 `playerKey`、`lastSeen`、`idleKickDue` 逻辑 |
| `web/src/worker/index.ts` | Worker 路由、内嵌页面、`ASSETS` 转发 | 改成 Node HTTP 服务/反向代理；静态文件交给 Caddy/Nginx，不再内嵌 |
| `web/src/net/session.ts` | 传输无关的会话主循环 | **基本不动**；继续用 `validatorFor` 做每次回答的值域校验，服务端权威不削弱 |
| `web/src/net/protocol.ts` | 四类消息 | 不改字段；如必须改，加版本号，不做静默改名 |
| 存档 | `ctx.storage.put('save', SaveJSON)` | 换成 SQLite/Postgres 一行 JSON/BLOB；保留 `SaveJSON` 结构；增加房间 TTL 清理任务 |
| 构建 | `gen_assets.mjs` 把 bundle 内嵌成 `assets.gen.ts` | 不再内嵌；前端 bundle 与 56 MB 资源直接由静态服务器下发 |
| 部署 | `wrangler deploy` | systemd/Docker + Caddy 自动 TLS + 进程守护 + 日志轮转 |
| 验证 | `npm run check` / `npm test` / `npm run test:net` | 全部保留；`test:net` 已不依赖 Worker，可直接复用；补一个 Node WS 服务器集成测试 |

2C2G 的粗略容量（估算，未实测）：

- CPU：按 1.7 ms/条入站消息，100 条/秒约占 17% 单核，回合制消息率远低于此；2 核可支撑数百个并发房间的结算。
- 内存：单会话状态约 46–300 KB 序列化，加引擎对象估计 1–3 MB；2 GB 大约可放数百个房间，需留 GC 余量。
- 带宽：30 张卡组约 14–20 MB/房间/局，摊到 30 分钟约 8–11 KB/s/房间，100 房间约 7–9 Mbps；默认全池约 120 KB/s/房间，100 房间约 96 Mbps，**默认全池会把带宽先打满**。

### 5.3 家用电脑 + Cloudflare Tunnel 是否可行

**可行，但只建议作为过渡或自用测试。**

| 维度 | 结论与限制 |
|---|---|
| 带宽 | Tunnel 本身官方未公布免费版带宽上限（**未核实**）。实际瓶颈是家宽上行：30 张卡组 100 房间约 7–9 Mbps；默认全池 100 房间约 96 Mbps。全量资源首次加载 56 MB 原图（或约 37 MB 实际用图）在上行 20 Mbps 下约 15–22 秒，之后靠 CDN 缓存。 |
| 稳定性 | 无 SLA；停电、系统更新、家宽抖动都会断局。Cloudflare 明确说明网络发版/重启可能终止 WebSocket；项目已有 25 秒 ping 与重连，但仍会闪断。Quick Tunnel **无 uptime 保证、单隧道最多 200 个在途请求、不支持 SSE、每次启动域名都变**；长期用应使用命名 Tunnel（每条隧道 4 条长连接，可多副本）。 |
| 安全 | Tunnel 只出不进，不暴露公网 IP，HTTP 层有 WAF/DDoS；但 WebSocket 只在 101 升级时过 WAF，建连后不再检查。房间码是弱鉴权，建议套 Cloudflare Access（邮箱 OTP）或额外口令；继续保留 `session.ts` 的服务端值域校验；家用机单独 VLAN、只开 `cloudflared` 出站、及时打补丁。 |
| 备案/合规 | Cloudflare 全球网络文档未把 ICP 作为接入前提；**China Network 明确要求 ICP 且仅 Enterprise**。家用电脑放在大陆、通过境外边缘对公众提供服务，涉及运营商“家宽不得对外提供服务器”的条款与备案义务，具体适用**未核实**，需自行咨询法务/运营商。 |
| 大陆访问质量 | 官方说明：流量经境外服务器会因网络边界出现显著延迟与可靠性问题；实际丢包/晚高峰表现因地区而异（**未核实**）。只做小范围测试可接受，公开运营不建议。 |

**建议定位**

- 自用/朋友内测：命名 Tunnel + Access 邮箱白名单 + 30 张构筑卡组，控制在 1–3 个并发房间。
- 公开测试：至少上 Workers Paid 或一台有公网带宽的 VPS；不要用家用电脑承担公开流量。
- 无论哪种，先加房间 TTL 与存档清理，否则 5 GB 免费存储会被已结束房间慢慢吃满。

## 6. 未核实清单

- 免费 DO 的每请求 CPU 上限究竟是 10 ms（Workers 免费口径）还是 30 s（DO Limits 表口径），官方页面表述冲突。
- 免费 DO 的 100k/天请求额度是否对入站 WebSocket 消息套用 20:1 折算；本文按 1:1 保守估算。
- Workers 冷启动 2.22 MB bundle 是否稳定低于 1 秒启动上限（未在线上压测）。
- Tunnel 免费版的明确带宽上限；官方未给出数值。
- 家用电脑在大陆对外提供游戏服务的备案/家宽条款适用性；需法务与运营商确认。
- 迁移后 2C2G 的实际并发容量（本文为按序列化体积与 CPU 的估算，未做压测）。

## 7. 来源（官方文档）

- Workers Limits：<https://developers.cloudflare.com/workers/platform/limits/>
- Workers Pricing：<https://developers.cloudflare.com/workers/platform/pricing/>
- Workers 脚本上限调整（2026-09-04，64 MiB）：<https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/>
- Static Assets 计费与限制：<https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/>
- Static Assets 路由行为：<https://developers.cloudflare.com/workers/static-assets/>
- Durable Objects Limits：<https://developers.cloudflare.com/durable-objects/platform/limits/>
- Durable Objects Pricing：<https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Durable Objects WebSocket / Hibernation：<https://developers.cloudflare.com/durable-objects/best-practices/websockets/>
- Cloudflare Tunnel 概览：<https://developers.cloudflare.com/tunnel/>
- Quick Tunnels 限制：<https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/>
- Cloudflare WebSocket 行为（空闲超时、发版断连）：<https://developers.cloudflare.com/network/websockets/>
- Cloudflare China Network（ICP/Enterprise）：<https://developers.cloudflare.com/china-network/>
