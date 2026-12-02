/**
 * 全卡池压力测试 + 逐卡审计。
 *
 * 两部分：
 *  A. 全卡池对局 —— 把**全部 264 张卡**塞进双方牌堆（故意突破默认 30 张规模），
 *     随机乱打 N 局，每回合检查状态不变量。允许未实现卡（让占位路径也被踩）。
 *  B. 逐卡审计 —— 每张卡在干净局面里各打一次（锁定 / 允许未实现两种模式），
 *     记录结果：打出有效果 / 正确拒绝（附理由）/ 占位未实现 / 崩溃。
 *     崩溃是唯一的硬失败；"拒绝"只要理由合理就是正确行为。
 *
 * 跑法：npm run stress
 */

import { Engine, attackTargets, canPlay } from '../src/core/rules';
import { IMPLEMENTED, recomputeAuras } from '../src/core/effects';
import { ChoiceCtx, EngineIO, PickCtx, ResponseCtx, ScryAnswer, ScryCtx, TargetCtx } from '../src/core/io';
import { CardId, PlayerId, Target } from '../src/core/types';
import { RandomIO, checkInvariants, loadAllCards, ALL_CARD_NAMES } from './harness';

declare const process: { exit(code: number): never; argv?: string[] };

const GAMES = Number(process.argv?.[2] ?? 20);
const problems: string[] = [];

// ================================================================ Part A · 全卡池对局

/** 带覆盖率统计的随机 IO：记录所有真正被打出的卡 */
class CoverageIO extends RandomIO {
  usedCards = new Set<CardId>();
  async askResponse(p: PlayerId, c: ResponseCtx) {
    const r = await super.askResponse(p, c);
    if (r != null) this.usedCards.add(r);
    return r;
  }
}

console.log('=== Part A · 全卡池对局（每方牌堆 = 全部 264 张）===');
const coverage = new Set<string>();
let totalTurns = 0;
let totalActions = 0;
let finished = 0;

for (let g = 0; g < GAMES; g++) {
  const io = new CoverageIO(g * 7919 + 13, 0.4);
  let eng: Engine;
  try {
    eng = new Engine(g * 104729 + 7, io);
    loadAllCards(eng); // 全卡池
    eng.st.allowUnimplemented = true; // 占位路径也要踩
    // 压力旋钮：灵能拉高，让每回合能多打几张（不变量校验的是 ≤ energyMax，两个一起抬）
    for (const p of [0, 1] as PlayerId[]) {
      eng.st.p[p].energyMax = 10;
      eng.st.p[p].energy = 10;
    }
  } catch (e) {
    problems.push(`A·局 ${g}: 初始化崩溃 ${(e as Error).message}`);
    continue;
  }

  try {
    for (let t = 0; t < 30; t++) {
      if (eng.st.gameOver != null) break;
      await eng.beginTurn();
      totalTurns++;

      let guard = 0;
      while (eng.st.phase === 'play' && eng.st.gameOver == null && guard++ < 60) {
        const p = eng.st.active;
        const playable = eng.st.p[p].hand.filter((c) => canPlay(eng.st, p, c).ok);
        const roll = io.rng.range(100);
        totalActions++;

        if (roll < 75 && playable.length > 0) {
          const c = playable[io.rng.range(playable.length)];
          io.usedCards.add(c);
          coverage.add(eng.st.name(c));
          await eng.playCard(c);
        } else if (roll < 90) {
          const w = eng.st.weaponOf(p);
          if (w != null) {
            const { targets } = attackTargets(eng.st, p);
            await eng.attack(targets[io.rng.range(targets.length)]);
          } else break;
        } else {
          break;
        }
        if (eng.st.p[p].energy <= 0 && !eng.st.p[p].swiftCharge) break;
      }

      if (eng.st.gameOver != null) break;
      if (eng.st.phase === 'play') await eng.endTurn();
      recomputeAuras(eng.st);

      const bad = checkInvariants(eng, `A·局${g} 回合${t}`);
      if (bad.length) {
        problems.push(...bad.slice(0, 3));
        break;
      }
    }
    if (eng.st.gameOver != null) finished++;
    // 连锁响应打出的卡也计入覆盖
    for (const c of io.usedCards) coverage.add(eng.st.name(c));
  } catch (e) {
    const err = e as Error;
    problems.push(`A·局 ${g} 崩溃：${err.message}\n   ${(err.stack ?? '').split('\n')[1] ?? ''}`);
  }
}

console.log(`跑了 ${GAMES} 局，共 ${totalTurns} 回合、${totalActions} 次操作，分出胜负 ${finished} 局`);
console.log(`对局中实际打出过 ${coverage.size} / ${ALL_CARD_NAMES.length} 种不同的卡`);

// ================================================================ Part B · 逐卡审计

/** 自动回答一切的 IO：永远选第一个，让效果能跑到底 */
class AutoIO implements EngineIO {
  asks: string[] = [];
  refresh(): void {}
  async askResponse(): Promise<CardId | null> {
    return null; // 审计不测连锁响应（那部分有专门测试）
  }
  async askResonance(): Promise<boolean> {
    return false;
  }
  async askTarget(_p: PlayerId, c: TargetCtx): Promise<Target | null> {
    this.asks.push(`目标×${c.targets.length}`);
    return c.targets[0] ?? null;
  }
  async askPick(_p: PlayerId, c: PickCtx): Promise<CardId[]> {
    this.asks.push(`选牌×${c.cards.length}`);
    return c.cards.slice(0, c.min);
  }
  async askChoice(_p: PlayerId, c: ChoiceCtx): Promise<number> {
    this.asks.push(`选择:${c.options[0] ?? ''}`);
    return 0;
  }
  async askScry(_p: PlayerId, c: ScryCtx): Promise<ScryAnswer> {
    this.asks.push(`占卜×${c.cards.length}`);
    return { toBottom: [], order: [...c.cards] };
  }
}

interface AuditRow {
  name: string;
  locked: string; // allowUnimplemented = false 时的结果
  allowed: string; // allowUnimplemented = true 时的结果
  detail: string;
}

/**
 * 造一个"充实"的测试局：P0 回合、出牌阶段、等阶拉满，
 * 且**双方都有手牌和场牌** —— 否则一半以上的卡会被"没有合法目标"
 * 合理拒绝，审计就只剩"拒绝"两个字，测不到效果本身。
 * （时机卡如卸力/无效无效在出牌阶段本来就该拒绝，那是四道关在起作用。）
 */
function bare(seed: number): { eng: Engine; io: AutoIO } {
  const io = new AutoIO();
  const eng = new Engine(seed, io);
  const st = eng.st;
  st.turn = 1;
  st.active = 0;
  st.phase = 'play';
  st.p[0].energy = 2;
  st.p[1].energy = 2;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of [...st.p[p].hand]) st.place(c, 'deck', p);
  }
  // P0 自己场上有张减益状态（饮鸩要破坏它）和一把武器，另留一张手牌（偷梁换柱要拿自己的牌交换）
  st.placeToField(st.makeCard('兵粮寸断', 0), 0); // 减益状态
  st.placeToField(st.makeCard('饮血剑', 0), 0); // 武器
  st.place(st.makeCard('星陨', 0), 'hand', 0);
  // P1 有手牌（偷梁换柱/破魔封禁要偷/封）和三张场牌（同花顺禁制要 ≥3）
  for (const n of ['星陨', '净化', '长考']) st.place(st.makeCard(n, 1), 'hand', 1);
  st.placeToField(st.makeCard('安如山', 1), 1); // 状态
  st.placeToField(st.makeCard('百辟刀', 1), 1); // 武器
  st.placeToField(st.makeCard('落宝金钱', 1), 1); // 宝具
  return { eng, io };
}

/** 试打一张卡，返回结果标签 */
async function tryPlay(
  eng: Engine,
  io: AutoIO,
  name: string,
  allow: boolean,
): Promise<{ status: string; detail: string }> {
  const st = eng.st;
  st.allowUnimplemented = allow;
  const card = st.makeCard(name, 0);
  st.place(card, 'hand', 0);
  const logBefore = st.log.length;
  try {
    const check = canPlay(st, 0, card);
    if (!check.ok) return { status: '拒绝', detail: check.why };
    const okPlay = await eng.playCard(card);
    const newLines = st.log.slice(logBefore);
    if (!okPlay) return { status: '打出失败', detail: newLines.slice(-1)[0] ?? '' };
    if (newLines.some((l) => l.includes('尚未实现'))) {
      return { status: '占位', detail: '⚠效果尚未实现（预期行为）' };
    }
    const effLines = newLines.filter((l) => l.includes('【')).slice(-2);
    return { status: '有效果', detail: effLines.join(' / ').slice(0, 90) };
  } catch (e) {
    const err = e as Error;
    return { status: '崩溃', detail: `${err.message} @ ${(err.stack ?? '').split('\n')[1]?.trim() ?? ''}` };
  }
}

console.log('\n=== Part B · 逐卡审计（每张卡：锁定 / 允许未实现 两种模式）===');
const rows: AuditRow[] = [];
let seed = 1000;
for (const name of ALL_CARD_NAMES) {
  const ga = bare(seed++);
  const a = await tryPlay(ga.eng, ga.io, name, false);
  const gb = bare(seed++);
  const b = await tryPlay(gb.eng, gb.io, name, true);
  rows.push({ name, locked: a.status, allowed: b.status, detail: b.detail || a.detail });
}

// 汇总
const count = (pred: (r: AuditRow) => boolean) => rows.filter(pred).length;
const impl = new Set(IMPLEMENTED);
const crashes = rows.filter((r) => r.locked === '崩溃' || r.allowed === '崩溃');
const playFailed = rows.filter((r) => r.locked === '打出失败' || r.allowed === '打出失败');
// 已实现卡在"允许"模式下必须能打出或合理拒绝 —— 占位/崩溃都算问题
const implBad = rows.filter((r) => impl.has(r.name) && (r.allowed === '崩溃' || r.allowed === '占位'));
// 未实现卡在"锁定"模式下必须被拒绝（否则玩家会打出没反应的牌）
const stubLeak = rows.filter(
  (r) => !impl.has(r.name) && (r.locked === '有效果' || r.locked === '打出失败'),
);

console.log(`\n审计 ${rows.length} 张卡：`);
console.log(`  有效果（已实现）：${count((r) => r.allowed === '有效果')}`);
console.log(`  占位（未实现，明确告知）：${count((r) => r.allowed === '占位')}`);
console.log(`  拒绝（条件不满足等，附理由）：${count((r) => r.locked === '拒绝')}`);
console.log(`  崩溃：${crashes.length}｜打出失败：${playFailed.length}`);

// 已实现却被拒绝的卡 —— 单列出来人工过目理由（时机卡拒绝是四道关在起作用）
const implRefused = rows.filter((r) => impl.has(r.name) && r.allowed === '拒绝');
if (implRefused.length) {
  console.log(`\n  已实现但当前局面下不可发动（${implRefused.length} 张，理由应均为时机/目标类）：`);
  for (const r of implRefused) console.log(`    ${r.name}：${r.detail}`);
}

if (implBad.length) {
  problems.push(`已实现卡却走了占位/崩溃：${implBad.map((r) => r.name).join('、')}`);
}
if (stubLeak.length) {
  problems.push(`未实现卡在锁定模式下竟可打出：${stubLeak.map((r) => r.name).join('、')}`);
}
for (const r of crashes) problems.push(`崩溃：${r.name} — ${r.detail}`);
for (const r of playFailed) problems.push(`打出失败：${r.name} — ${r.detail}`);

// 明细：全部列出（用户要求"所有卡都测试一遍"）
console.log('\n--- 逐卡明细 ---');
for (const r of rows) {
  const mark = crashes.includes(r) ? '❌' : impl.has(r.name) ? '✅' : '·';
  console.log(
    `${mark} ${r.name.padEnd(12)} 锁定:${r.locked.padEnd(4)} 允许:${r.allowed.padEnd(4)} ${r.detail}`,
  );
}

console.log(`\n${'='.repeat(50)}`);
if (problems.length === 0) {
  console.log('✓ 全卡池压力测试通过：无崩溃、不变量全成立、锁定行为正确');
} else {
  console.log(`✗ 发现 ${problems.length} 个问题：`);
  for (const p of problems.slice(0, 30)) console.log('  - ' + p);
  process.exit(1);
}
