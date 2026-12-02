# Spec：占星宝珠等阶门禁 + 细风扶柳剑减伤 + 冰蟾毒息对象 + 牌河保密

日期：2026-10-25
范围：`web/src/core/resonance.ts`、`web/src/core/rules.ts`、`web/src/core/effects.ts`、`web/src/core/view.ts`、`web/src/ui/app.ts`，以及引擎/联机测试
状态：已实施并验证

---

## 1. 用户报告（原文要点）

### B1 占星宝珠无视等阶就能发动共鸣

> 共鸣效果先检查有没有「游戏开始时」字段，有才能无视等阶发动，没有就必须满足那张共鸣牌的等阶才能触发。因此占星宝珠的正确实现是其第一回合选择提升装备的等阶才能触发。第一回合选择提升法术或者状态的等阶不能触发占星宝珠的共鸣。而第二回合则就错过了占星宝珠的发动时机「首个回合」。

### B2 细风扶柳剑的额外伤害没有吃到 -50%

> 细风拂柳剑有一个自己攻击下降 50% 的 debuff，但是没有正确生效，描述里说了运势判定的额外伤害也是攻击伤害，应该也被降低 50%。假设某个人攻击力是 3，装备了细风扶柳剑后攻击 +3，但受 debuff 的被动影响，显示的攻击力是 6，但是实际造成伤害应该还是 3，触发了运势判定的额外伤害也要降低一半。假设运势判定 5，最终伤害 =（3+3+5×2）×50% = 8。

### B3 冰蟾毒息效果对象错误

> 作为减益卡，放置在对手状态区，正确实现是降低对手的灵能上限，但却变成降低发动者的灵能上限。

### B4 双方可以看到对手牌河

> 牌河是保密的，点击对手牌河只能看到有几张看不到具体详细。

---

## 2. 根因

### R1 共鸣没有等阶门禁

- `web/src/core/resonance.ts` **整个文件不存在任何等阶判断**（grep `tier|等阶` 只命中潜能爆发的 `tierBoost` 与 `tierLabel`）。
- 共鸣的可用性判断散落在 `rules.ts` 四处，全部只看「在牌河里 / 事件匹配 / `when()`」：
  - `ResonanceHub.flush()`（约 692-770 行）在提问前；
  - `freeResonance(p)`（862 行）列举可点卡；
  - `unavailableResonance(p)`（877 行）列举不可用卡；
  - `activateResonance(card)`（895 行）玩家点牌河时；
  - `responseOptions`（2734-2750 行）列举 `respondTo` 型（定风珠）。
- 占星宝珠 `when` 只判 `st.turn === 1 && ctx.actor === p`，所以首回合无论升的是哪一阶都能触发。
- 时序关键事实（已核实）：`turnStart` 事件在 `beginTurn` 开头（rules.ts:1359）就 emit 入队，但真正的提问发生在抽牌与升阶之后（rules.ts:1604 `emit('poll')` → 1606 `resonance.flush()`）。**因此门禁必须放在提问/点亮/响应枚举处，不能放在 `emit()` 入队处**——否则首回合的占星宝珠永远等不到「已升装备等阶」，会在入队时就被丢掉。

### R2 细风扶柳剑先减半、后加运势

`rules.ts` 约 3513-3524 行：

```ts
if (wNames.includes('细风扶柳剑')) {
  dmg = Math.ceil(dmg * 0.5);          // ← 先减半
  const r = await rollFortune(...);
  if (r.success) { dmg += r.final * 2; } // ← 后加运势，追加部分没减半
}
```

用户公式要求整体乘 50%，即 `(基础 + 武器 + 运势×2) × 50%`。

### R3 冰蟾毒息读的是发动者

`effects.ts` 约 651-657 行：

```ts
async 冰蟾毒息({ st, link }) {
  const p = link.caster;                       // ← 错：减益卡应作用于持有者
  st.p[p].energyMax = Math.max(0, st.p[p].energyMax - 1);
```

同类减益卡的正确写法（神净讨魔，effects.ts 约 1213 行）：

```ts
const holder = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);
```

### R4 视图把牌河当公开区

`web/src/core/view.ts` 头注释与 `isSecretTo` 只把 `hand` / `deck` 当隐藏区；`viewOf` 原样下发牌河。`app.ts` 的 `openZoneViewer(p, 'river')` 直接渲染 `st.p[p].river` 的卡名与卡面。

---

## 3. 修复方案（决策完成）

### F1 共鸣等阶门禁（通用，新增导出）

文件：`web/src/core/resonance.ts`

新增导出：

```ts
/**
 * 共鸣等阶门禁：卡面带「游戏开始时」字段的共鸣无视等阶；
 * 其余必须满足「该共鸣牌自身等阶 ≤ 当前对应类别等阶（含临时提升）」。
 */
export function resonanceTierOk(st: GameState, p: PlayerId, card: CardId): boolean {
  if ((st.def(card).text ?? '').includes('游戏开始时')) return true;
  const cat = st.category(card);
  const have = st.p[p].tiers[cat] + (st.p[p].tierBoost ?? 0);
  return st.effectiveTier(card) <= Math.min(3, have);
}
```

豁免清单以卡面 `text` 含「游戏开始时」为准（`波动命运`、`慈航屠刀`、`底牌`、`天命之子`、`魔种` 等）。

文件：`web/src/core/rules.ts`，import 该函数后接入 5 处，**不满足时静默跳过**（不写任何公开日志，避免向对手泄露牌河卡名）：

| 位置 | 行号（约） | 改法 |
| --- | --- | --- |
| `ResonanceHub.flush()` 取到 entry / 算出 owner 后、`askResonance` 前 | 692-770 | `if (!resonanceTierOk(st, p, self)) { 标记该 ready 项不亮; continue; }`（保留既有去重/队列语义，不提问、不入链） |
| `freeResonance(p)` 过滤链 | 862 | 增加 `&& resonanceTierOk(st, p, c)` |
| `unavailableResonance(p)` | 877 | 对不满足者**不列入不可用清单**（静默，不暴露） |
| `activateResonance(card)` 前置校验 | 895 | 不满足直接 `return false`，不进确认弹窗 |
| `responseOptions` 的 `respondTo` 分支 | 2734-2750 | 在 `def.respondTo` 前加 `if (!resonanceTierOk(st, p, card)) continue;` |

占星宝珠本身无需改 `when`：它已是 `st.turn === 1 && ctx.actor === p`，加上门禁后自然变成「首回合、且装备等阶 ≥ 1」才触发。

### F2 细风扶柳剑：先累计运势再整体减半

文件：`web/src/core/rules.ts`（约 3513-3524 行）

```ts
if (wNames.includes('细风扶柳剑')) {
  const r = await rollFortune(st, this.io, attacker, 4, { label: '细风扶柳剑' });
  if (r.success) {
    const extra = r.final * 2;
    dmg += extra;
    st.say(`细风扶柳剑 运势 ${r.final} ≥ 4，额外 +${extra}`);
  } else {
    st.say(`细风扶柳剑 运势 ${r.final} < 4，无追加`);
  }
  // 减伤放在最后：运势额外伤害同样是攻击伤害，一起 ×50%（向上取整）
  dmg = Math.ceil(dmg * 0.5);
}
```

- 只重排本段内顺序，**不动**其后的制蛮斧 / 月下美人满月 / 慈航屠刀等分支。
- 验收：基础 3 + 武器 3 = 6、运势 5 → `(6 + 10) × 50% = 8`。

### F3 冰蟾毒息：作用于牌的实际持有者

文件：`web/src/core/effects.ts`（约 651-657 行）

```ts
async 冰蟾毒息({ st, link }) {
  const p = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);
  st.p[p].energyMax = Math.max(0, st.p[p].energyMax - 1);
  st.p[p].energy = Math.min(st.p[p].energy, st.p[p].energyMax);
  st.say(`【冰蟾毒息】对方灵能上限 −1（现 ${st.p[p].energyMax}）`);
}
```

`effects.ts` 已 import `other`，无需新增依赖。

### F4 牌河保密

1. `web/src/core/view.ts`
   - `isSecretTo` 增加 `c.zone === 'river' && c.zoneOwner !== viewer`（`place()` 已为 river 写入 `zoneOwner`）；
   - 更新头注释：牌河改为隐藏区。
2. `web/src/ui/app.ts`
   - `openZoneViewer(p, zone)`：当 `zone === 'river' && p !== this.me` 时，**不渲染任何卡**，只显示「对方牌河 · N 张（内容保密）」占位；
   - `riverBtnHtml(p)`：高亮（`hot`）只在 `p === this.me` 时计算，避免「对方有可发动共鸣」这一信息也泄露。
3. `web/tests/net.test.ts`
   - `assertIsolation` 的 `hidden` 加入 `view.p[opp].river`；
   - `pub()` 移除 `pub(view.p[opp].river)`；
   - 新增断言：对手牌河全部 `defId === -1`，己方牌河身份可见。

---

## 4. 测试计划

### 引擎 `web/tests/run.ts`

1. **占星宝珠（改写旧用例 1723-1736）**
   - 首回合 `tiers.equip = 1`（其余 0）→ `toRiver(0,'占星宝珠')` + `emit('turnStart')` + `flush()` → 询问并加入手牌；
   - 首回合 `tiers.spell = 1` / `tiers.status = 1`（equip 仍 0）→ **不**触发；
   - `tiers.equip = 1` 但 `st.turn = 2` → 不触发；
   - 带「游戏开始时」的共鸣（如 `魔种`）在 `tiers` 0 时仍可问（豁免）。
2. **共鸣门禁回归**：全量跑 `npm run test`，凡因新门禁失败的旧共鸣用例，按「该卡自身等阶」补设 `tiers`（属于规则变更的预期调整），不放宽实现。
3. **细风扶柳剑（改 2295、2465-2471、3062-3066、5621-5627 的期望值）**：基础 3 + 武器 3、运势 5 → 伤害 8；运势失败 → `ceil(6*0.5)=3`。
4. **冰蟾毒息（改 3209-3212）**：`give(0,'冰蟾毒息')` 后按减益落点放置 → **对手** `energyMax` −1、**发动者**不变；同步校验对手 `energy` 被裁剪。

### 联机 `web/tests/net.test.ts`

5. 视图隔离：对手牌河全部卡背（`defId === -1`），己方牌河可见；战报审计不误报。

### 命令

- `npm run check`
- `npm run test`（当前 1296 条）
- `npm run test:net`（当前 96 条）
- `npm run smoke`
- `npm run build:worker`

---

## 5. 验收标准

- 首回合升装备 → 占星宝珠可发动；首回合升法术或状态 → 不发动；第二回合 → 不发动；带「游戏开始时」的共鸣不受等阶限制。
- 细风扶柳剑：显示攻击力 6、运势 5 时实际造成 8 点。
- 冰蟾毒息放在对手状态区后，减少的是对手灵能上限，发动者不变。
- 对手牌河在界面上只显示张数，点击后无卡名/卡面；己方牌河照常。
- `check / test / test:net / smoke / build:worker` 全绿；不引入与本次无关的重构。
