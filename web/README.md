# 异人杀 · 网页版

TypeScript + esbuild 的零运行时依赖卡牌游戏。规则引擎与界面分离，
联机由 Cloudflare Worker + Durable Object 承载；Node 测试与线上房间共用同一套会话逻辑。

## 运行

要求 Node.js 20+。

```powershell
npm ci
npm run build
```

- 直接打开 `index.html`：大厅、卡组编辑、规则手册可用。
- 完整创建/加入房间：

```powershell
npm run build:worker
npx wrangler dev --port 8787 --ip 127.0.0.1
```

访问 <http://127.0.0.1:8787>。本地状态在 `web/.wrangler/`。

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm run build` | 压缩英雄图清单并构建 `dist/bundle.js` |
| `npm run build:worker` | 构建前端、内嵌静态资源并生成 `dist/worker.js` |
| `npm run check` | TypeScript 严格类型检查 |
| `npm test` | 规则引擎断言测试 |
| `npm run fuzz` | 200 局随机对战与状态不变量检查 |
| `npm run stress` | 全卡池压力测试 / 逐卡审计 |
| `npm run test:net` | 联机协议与房间逻辑测试 |
| `npm run smoke` | `file://` 大厅、卡组、规则手册冒烟测试 |
| `npm run drive` | 双浏览器联机实测，输出截图到 `shots/` |
| `npm run cards` | 从 `docs/data/卡表_结构化.csv` 生成 `data/cards.ts` |
| `npm run inventory` | 查看卡牌效果实现清单 |

手动联机诊断（需先构建，且 Node 版本支持全局 `WebSocket`）：

```powershell
npx esbuild tests/ws-dev-smoke.ts --bundle --format=esm --platform=node --outfile=dist/ws-dev-smoke.mjs
node dist/ws-dev-smoke.mjs http://127.0.0.1:8787
```

`tests/smoke-online.ts` 是对应的部署后双客户端检查，默认连 workers.dev，也可把目标 origin 作为参数传入。
它会创建临时房间，不会修改代码或卡组数据。

`drive` 使用 `playwright-core`，需要本机 Chromium；浏览器路径见 `tests/net-drive.ts` 的
`findChrome()`。截图与 `dist/` 都是本地产物，不提交 Git。

## 代码结构

```text
web/
├─ index.html / paper-theme.css   页面骨架与主题样式
├─ data/cards.ts                  卡面数据（自动生成，勿手改）
├─ src/
│  ├─ main.ts                     启动与大厅路由
│  ├─ core/                       纯规则引擎，不依赖 UI / 网络
│  │  ├─ types.ts / state.ts      领域类型、对局状态、区域与拥有权
│  │  ├─ rules.ts                 回合、出牌、连锁、攻击与意图入口
│  │  ├─ effects.ts               卡牌打出效果
│  │  ├─ combat.ts                伤害与生命结算
│  │  ├─ timing.ts / requires.ts  时点询问、目标与合法条件
│  │  ├─ resonance.ts / ember.ts  共鸣、余烬
│  │  ├─ fortune.ts               运势与占卜
│  │  ├─ heroes.ts / heroSkills.ts 英雄与技能
│  │  ├─ view.ts / serialize.ts    玩家视角掩码与状态水合
│  │  └─ io.ts                    引擎提问、外部回答的边界接口
│  ├─ net/                        联机协议、客户端、对局会话
│  ├─ ui/                         对局界面、卡组编辑器、规则页、卡图助手
│  └─ worker/                     Cloudflare 入口、Durable Object、生成资源
├─ assets/                        网页实际加载的卡图、英雄图、背景
├─ tests/                         引擎、联机、随机与浏览器驱动
└─ tools/                         构建和资产管线
```

## 关键约定

1. **`core/` 不引用 `ui/` 或浏览器 API。** 引擎通过 `io.ts` 提问；
   本地测试用 NullIO/脚本 IO，联机由 `net/session.ts` 转发给对应玩家。
2. **服务器权威。** 客户端只发送意图；`canPlay` 等本地检查用于提示，不能代替服务器校验。
3. **隐藏信息走 `view.ts`。** 不要把对手手牌、牌堆详情直接发给客户端。
4. **`data/cards.ts`、`*.gen.ts`、`src/worker/assets.gen.ts` 是生成物。**
   改源数据或生成脚本，不要手改生成结果。
5. **卡牌规则按职责落位。** 打出效果在 `effects.ts`，主动技、触发响应、
   共鸣、余烬、运势分别有对应模块；不要在 UI 里写结算。
6. **历史逐轮记录已归档。** 当前规则以 `docs/rules/` 和代码测试为准，
   历史规格见 `docs/archive/`。

## 卡组编辑器交互

- 右侧图鉴是完整卡图网格；单击加入主卡组，`i` / 右键 / 长按查看详情。
- 牌堆与牌河支持双向拖动；牌河内部可排序。手机端使用行首 `⠿` 手柄。
- 对战卡组保存在浏览器 localStorage，并可通过卡组码导入/导出。

## 卡图管线

```text
assets-src/cards/rendered/<卡名>.png
  → node tools/gen_card_imgs.mjs
  → web/assets/cards/<卡名>.webp + src/ui/cardArt.gen.ts
```

文件名规则：`\/:*?"<>|` 替换为 `_` 并去掉首尾空格。默认只转换缺失或比源图旧的 WebP；
`node tools/gen_card_imgs.mjs --force` 可全量重建。运行时使用 `<img>` 相对路径，
不经过 fetch，因此 `file://` 也能显示。卡图四角透明；图鉴容器不铺深色底，
图片内部的卡框属于原图。

英雄图管线：`node tools/opt_hero_art.mjs && node tools/gen_hero_art.mjs`，
已包含在 `npm run build` 中。

## 部署

`wrangler.jsonc` 指定 `dist/worker.js`、`GAME` Durable Object 和 `ASSETS` 静态资产。
发布前必须执行 `npm run build:worker`，再使用已授权的 Wrangler 账号部署。
**本地构建不会自动更新线上 Worker；部署后还要验证 `/api/health`、首页和房间联机。**

## 规则资料

- 玩家规则：`docs/rules/游戏规则书.md`
- 完整 wiki：`docs/rules/异人杀wiki.md`
- 英雄：`docs/rules/英雄.md`
- 裁决记录：`docs/rules/裁决表.md`
- 早期引擎设计稿：`docs/archive/规则判定表_引擎设计_v1.2.md`（已被当前实现取代，仅作历史参考）
- 结构化卡牌数据：`docs/data/卡表_结构化.csv`
