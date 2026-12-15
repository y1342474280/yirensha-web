# 异人杀

卡牌游戏《异人杀》的电子化项目。当前主要可开发、可运行的是 **`web/` 网页版**：
TypeScript 规则引擎 + 原生 DOM 界面 + Cloudflare Workers / Durable Objects 联机。

## 快速开始

```powershell
cd E:\kapai\web
npm ci
npm run build
npm test
```

本地完整联机服务（含房间 WebSocket）：

```powershell
npm run build:worker
npx wrangler dev --port 8787 --ip 127.0.0.1
```

打开 <http://127.0.0.1:8787>。

只看大厅、卡组图鉴，也可以直接双击 `web/index.html`；创建/加入房间需要 HTTP 服务。
浏览器自动化使用本机 Chromium，路径与覆盖方式见 `web/tests/net-drive.ts`。

## 目录

```text
web/                  网页游戏（当前主项目，详见 web/README.md）
docs/
  rules/              规则书、wiki、英雄、裁决与判定资料
  data/               卡表、卡效分级、目标依赖、原始 xlsx
  archive/            已结束的规格、任务和历史审计（只作追溯）
assets-src/            本地美术源文件（不入库；克隆后可没有此目录）
  cards/template/     PSD 提取的卡框、徽章等模板
  cards/generated/    AI 生成的原始卡图（体积较大）
  cards/rendered/     合成后的 356×616 成品卡图
  fonts/              卡牌字体
  psd/                原始 PSD 模板
tools/
  art/                卡图生成、PSD 图层提取
  data/               卡牌数据分析脚本
archive/legacy/       旧单文件页面、UI 备份、一次性脚本
references/           第三方参考源码，不属于本项目运行依赖
```

早期微信小程序和 `卡图输出/` 原始 PNG 已移出当前仓库；需要追溯时可查看删除前的 Git 历史。

网页实际加载的压缩卡图在 `web/assets/cards/`，英雄图在 `web/assets/heroes/`，
这些运行时资产需要保留并随网页部署。

## 改卡牌资料

1. 编辑 `docs/data/卡表_结构化.csv`；
2. 在 `web/` 运行 `npm run cards` 重新生成 `web/data/cards.ts`；
3. 运行 `npm run build`。

卡面效果由 `web/src/core/effects.ts` 等规则模块实现，修改 CSV 只更新文字与基础数值，
不会自动生成新规则。

## 卡图更新

```powershell
# 源图放入 assets-src/cards/rendered/<卡名>.png 后
cd web
node tools/gen_card_imgs.mjs          # 新图或源图更新时自动转换；全部重建加 --force
npm run build
```

生成器会输出宽 300 的 WebP，并更新 `web/src/ui/cardArt.gen.ts`。

## 当前边界

- 联机是唯一对战模式，没有本地热座或 AI 对手。
- `docs/archive/审计报告_2026-12-02.md` 记录了一批尚未逐项闭环的卡牌语义问题；
  它是待办线索，不代表当前全部卡牌均已正确实现。
- 线上 Worker 的部署与健康状态需单独验证；本地构建成功不等于云端已发布。
- 不提交 `node_modules/`、`web/dist/`、原始大图、日志、临时截图和 Cloudflare 凭据。
