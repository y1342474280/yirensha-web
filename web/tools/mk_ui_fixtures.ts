/**
 * 界面截图夹具：用真实引擎造出「弹窗/终局」状态，导出掩码视图 + 提问上下文。
 *
 * 目的：截图脚本要一次覆盖升阶、目标、选牌、占卜、响应、终局这些**很难靠
 * 随机对局稳定触发**的状态。这里不写任何规则，只是把测试里常用的 `fresh()`
 * 起手（满等阶、出牌阶段）摆好牌，再交给 `viewOf` 掩码 —— 界面拿到的
 * 就是服务器真正会下发的形状。
 *
 * 产物是纯数据（可 JSON 化），由 `tools/ui-shots.mjs` 用假 WebSocket 回放。
 */
import { Engine } from '../src/core/rules';
import { NullIO } from '../src/core/io';
import { viewOf } from '../src/core/view';
import { CardId, PlayerId } from '../src/core/types';

function seedGame(): Engine {
  const eng = new Engine(20261215, new NullIO());
  const st = eng.st;
  st.turn = 3;
  st.active = 0;
  st.phase = 'play';
  st.p[0].energy = 3;
  st.p[1].energy = 2;
  st.p[0].hero = '白起';
  st.p[1].hero = '柳如是';
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of [...st.p[p].hand]) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
  }
  return eng;
}

function toHand(eng: Engine, p: PlayerId, names: string[]): CardId[] {
  const out: CardId[] = [];
  for (const name of names) {
    const c = eng.st.makeCard(name, p);
    eng.st.place(c, 'hand', p);
    out.push(c);
  }
  return out;
}

function toField(eng: Engine, p: PlayerId, names: string[]): CardId[] {
  const out: CardId[] = [];
  for (const name of names) {
    const c = eng.st.makeCard(name, p);
    eng.st.place(c, 'field', p);
    out.push(c);
  }
  return out;
}

export interface UiFixture {
  /** 掩码视图（服务器 `state` 消息里的 view 字段） */
  view: Record<string, unknown>;
  ask: { kind: string; p: PlayerId; ctx: Record<string, unknown> } | null;
}

export function buildFixtures(): Record<string, UiFixture> {
  const out: Record<string, UiFixture> = {};

  // 升阶：抽牌阶段的三选一（含牌河取牌分支）
  {
    const eng = seedGame();
    const st = eng.st;
    st.phase = 'draw';
    st.p[0].tiers = { spell: 1, equip: 1, status: 1 };
    toHand(eng, 0, ['星陨', '净化', '天佑']);
    out.TIER = {
      view: viewOf(st, 0),
      ask: {
        kind: 'choice',
        p: 0,
        ctx: {
          title: '抽牌后 升阶',
          options: ['升阶：法术 1 → 2', '升阶：装备 1 → 2', '升阶：状态 1 → 2', '从牌河取 1 张（剩 5）'],
          hints: ['', '', '', '牌河顶：妙手空空、偷梁换柱、破魔封禁、百辟刀、月下美人'],
        },
      },
    };
  }

  // 满场：双方场上各 3~5 张（风格检查与卡名可读性）
  {
    const eng = seedGame();
    const st = eng.st;
    toHand(eng, 0, ['星陨', '净化', '天佑', '卸力']);
    toField(eng, 0, ['百辟刀', '天佑', '小周天运转', '不语钟', '巫毒娃娃']);
    toField(eng, 1, ['月下美人', '破魔封禁', '小周天运转', '唤魂铃']);
    for (const c of st.p[0].deck.slice(0, 2)) st.place(c, 'river', 0);
    out.FLD = { view: viewOf(st, 0), ask: null };
  }

  // 目标：攻击宣告
  {
    const eng = seedGame();
    const st = eng.st;
    toHand(eng, 0, ['星陨', '百辟刀', '月下美人', '神风']);
    toField(eng, 0, ['天佑']);
    toField(eng, 1, ['巫毒娃娃', '不语钟']);
    out.TGT = {
      view: viewOf(st, 0),
      ask: {
        kind: 'target',
        p: 0,
        ctx: {
          title: '攻击目标',
          targets: [{ kind: 'hero', player: 1 }],
          labels: ['对手英雄'],
          optional: true,
          damage: 4,
        },
      },
    };
  }

  // 选牌：弃置 / 破坏 2 选 2
  {
    const eng = seedGame();
    const st = eng.st;
    const hand = toHand(eng, 0, ['星陨', '净化', '天佑', '卸力', '神风']);
    out.PCK = {
      view: viewOf(st, 0),
      ask: {
        kind: 'pick',
        p: 0,
        ctx: {
          title: '选择弃置 2 张',
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: 1,
          max: 2,
          optional: true,
        },
      },
    };
  }

  // 占卜：看牌堆顶 3 张
  {
    const eng = seedGame();
    const st = eng.st;
    const top = st.p[0].deck.slice(0, 3);
    out.SCR = {
      view: viewOf(st, 0),
      ask: {
        kind: 'scry',
        p: 0,
        ctx: {
          title: '占卜 3',
          cards: top,
          labels: top.map((c) => st.name(c)),
          fromBottom: false,
          maxBottom: 3,
        },
      },
    };
  }

  // 响应：对方打出速攻时的连锁提示条
  {
    const eng = seedGame();
    const st = eng.st;
    st.active = 1;
    st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
    const hand = toHand(eng, 0, ['卸力', '神风', '净化', '星陨']);
    st.chain.push({ card: hand[3], name: '星陨', caster: 1, speed: 1, negated: false } as never);
    out.RSP = {
      view: viewOf(st, 0),
      ask: {
        kind: 'response',
        p: 0,
        ctx: {
          title: '连锁响应',
          window: { label: '对方打出速攻' },
          options: [
            { card: hand[0], name: '卸力', hint: '速度 3', source: 'hand' },
            { card: hand[1], name: '神风', hint: '速度 2', source: 'hand' },
          ],
        },
      },
    };
  }

  // 终局：P0 获胜
  {
    const eng = seedGame();
    const st = eng.st;
    st.gameOver = 0;
    st.p[1].hp = 0;
    out.GOV = { view: viewOf(st, 0), ask: null };
  }

  return out;
}
