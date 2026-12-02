# Tasks：4 个 bug 修复

对应 [spec.md](./spec.md)。按顺序执行，每步完成后改状态。

- [x] T1 共鸣等阶门禁（F1）

- 文件：`web/src/core/resonance.ts`、`web/src/core/rules.ts`
- `resonance.ts` 新增导出 `resonanceTierOk(st,p,card)`：卡面 `text` 含「游戏开始时」→ 豁免；否则 `effectiveTier(card) <= min(3, tiers[cat] + tierBoost)`。
- `rules.ts` 接入 5 处：`ResonanceHub.flush()`（提问前）、`freeResonance`、`unavailableResonance`、`activateResonance`、`responseOptions` 的 `respondTo` 分支；不满足静默跳过。
- 不改 `emit()` 入队时机（否则首回合占星宝珠永远不触发）。
- 验收：首回合升装备→占星宝珠触发；升法术/状态→不触发；第二回合→不触发。
- 状态：done

- [x] T2 细风扶柳剑减伤覆盖运势额外伤害（F2）

- 文件：`web/src/core/rules.ts`（约 3513-3524 行）
- 先 `rollFortune` 并把 `r.final * 2` 累加进 `dmg`，最后统一 `dmg = Math.ceil(dmg * 0.5)`。
- 不动其后的制蛮斧 / 月下美人 / 慈航屠刀分支。
- 验收：3+3=6、运势 5 → 8。
- 状态：done

- [x] T3 冰蟾毒息改作用于持有者（F3）

- 文件：`web/src/core/effects.ts`（约 651-657 行）
- `const p = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);`
- 验收：减的是对手 `energyMax`。
- 状态：done

- [x] T4 牌河保密（F4）

- 文件：`web/src/core/view.ts`、`web/src/ui/app.ts`
- `isSecretTo` 增加 river && zoneOwner !== viewer；同步头注释。
- `openZoneViewer` 对手牌河只显示「N 张（内容保密）」；`riverBtnHtml` 只对己方牌河高亮。
- 状态：done

- [x] T5 测试更新

- `web/tests/run.ts`：占星宝珠四条（升装备/升法术/升状态/第二回合）+ 游戏开始时豁免；细风扶柳剑伤害期望值改写；冰蟾毒息改为对手上限；旧共鸣用例按自身等阶补 `tiers`。
- `web/tests/net.test.ts`：`hidden` 加入对手牌河；`pub()` 移除对手牌河；新增牌河掩码断言。
- 状态：done

- [x] T6 验证与构建

- `npm run check`、`npm run test`、`npm run test:net`、`npm run smoke`、`npm run build:worker`。
- 全绿后汇报四项修复结果（暂不部署）。
- 状态：done（引擎 1304 / 联机 104 / smoke 无错误 / 构建完成）
