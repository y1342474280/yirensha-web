/**
 * 运势判定与占卜 —— 《规则判定表》里「随机与信息」那一类的落地。
 *
 * ## 运势（wiki 7.7 / 裁决表 R-10）
 *
 * ```
 * 掷骰 → 加算修正 → 固定值覆盖 → 判定（final ≥ X）
 * ```
 *
 * 顺序不能换，两条理由都是裁决表原文：
 *  - **加算在固定值之前**：天命之子「固定为 6」必须最后覆盖，
 *    否则「固定 6」会被鸿蒙朴石 +2 变成 8（R-10 注意项）。
 *  - **终值截断到 [1,6]**（2026-10-20 设计师裁定）：呼应骰子最大点数 6、
 *    最小 1。鸿蒙朴石 +2 把 4 抬成 6 才"出现运势 6"，否则注定碰不到 6。
 *    截断只发生在固定值覆盖之后、判定之前。
 *
 * 修正的来源全是**场上牌**（知北游 +1、鸿蒙朴石 +2、劫运缠身 −1、
 * 问卦 +展示牌阶数、再来一次改掷骰方式、天命之子固定值）。
 * 所以 rollFortune 内部自己扫场，调用方（卡效）只报一个阈值 X。
 *
 * ## 占卜（wiki 7.8 / 裁决表 R-11）
 *
 * 看牌堆顶（或底）X 张 → 玩家决定哪些放牌底、其余的顺序 → 放回。
 * 三条容易做错的：
 *  1. **内容不公开**（除非卡面写「展示」）—— 引擎日志不列牌名，
 *     只有弹窗里的人知道看了什么。
 *  2. **「若此卡在占卜中被发现」类效果逐张检查**，玩家选不选都触发（7.8.4）。
 *     这是 R-11 第 5 条，四张卡：知北游、昭昭暗渡、飞星传恨、鬼面。
 *  3. 牌底占卜（龟甲奇占）放回时也放回底部。
 *
 * ## 为什么骰子和占卜都走 io
 * 骰子结果是引擎产生的随机，但「展示给谁看、选哪颗」是玩家决定 ——
 * 与 askPick/askChoice 同一个理由：引擎问、界面答、测试脚本答。
 */

import { dealDamage, healPlayer } from './combat';
import type { EngineIO } from './io';
import type { GameState } from './state';
import { CardId, PlayerId, other } from './types';

// ---------------------------------------------------------------- 小工具

/** 某方场上有几张叫这个名字的牌（融合感知：镂金石融合武器也算它的材料） */
function countOnField(st: GameState, p: PlayerId, name: string): number {
  return st.fieldCount(p, name);
}

/** 场上查找第一张叫这个名字的牌（融合感知） */
function findOnField(st: GameState, p: PlayerId, name: string): CardId | null {
  return st.fieldFind(p, name) ?? null;
}

// ---------------------------------------------------------------- 运势判定

/** 一条加算修正（日志与骰子展示都要列出来） */
export interface FortuneMod {
  source: string;
  value: number;
}

export interface FortuneResult {
  roller: PlayerId;
  /** 骰面（修正前）。出千/九莲宝灯数的是这颗骰子「投掷出」的点数 */
  base: number;
  /** 加算明细 */
  mods: FortuneMod[];
  /** 最终点数：固定值覆盖后，**不封顶**（R-10） */
  final: number;
  /** 判定阈值 */
  need: number;
  success: boolean;
  /** 固定值覆盖的值（天命之子 / 上上签余烬），没有则 null */
  fixed: number | null;
}

export interface FortuneOpts {
  /** 卡名，写进日志用 */
  label?: string;
  /** 强制最终为 6（【上上签】余烬「本次运势必定为 6」） */
  forceFixed6?: boolean;
}

/**
 * 运势判定。`need` 是卡面上的「运势 X」。
 *
 * 修正顺序（R-10，顺序即规则）：
 *   ① 掷骰方式：【再来一次】掷 2 颗选 1（7.7.6，在加算之前）
 *   ② 加算：知北游 +1/张、鸿蒙朴石 +2（本回合一次，可选）、
 *      问卦（先占卜 1 张，+展示牌阶数）、劫运缠身 −1/张
 *   ③ 固定值覆盖：天命之子（自己 6 / 对方 1）、forceFixed6
 *   ④ 判定 final ≥ need
 */
export async function rollFortune(
  st: GameState,
  io: EngineIO,
  roller: PlayerId,
  need: number,
  opts: FortuneOpts = {},
): Promise<FortuneResult> {
  const mods: FortuneMod[] = [];
  const tag = opts.label ? `【${opts.label}】` : '';
  opts = { ...opts };

  /*
   * 【余烬·上上签】"本次运势必定为 6" —— 掷骰**之前**拦截。
   *
   * 为什么不走事件唤醒（emitEmber/flushEmber）：运势掷骰发生在连锁结算
   * **中途**，等连锁结束再问就晚了 —— 骰子已经用掉，"本次"无从谈起。
   * 所以当场问（askResonance 通道，UI 照常弹"余烬触发"条），代价同为除外，
   * 发动计入 emberCount。与 rules.ts 时代 fortuneRoll 的行为一致，
   * 收编到这里的理由是：运势判定只能有一个入口。
   */
  const tagCard = st.p[roller].grave.find(
    (c) => st.cards[c].zone === 'grave' && st.name(c) === '上上签',
  );
  if (tagCard != null) {
    const go = await io.askResonance(roller, {
      card: tagCard,
      name: '余烬·上上签',
      trigger: '运势判定掷出了骰子',
      prompt: '除外此牌：本次运势必定为 6',
      owner: roller,
      kind: 'ember',
    });
    if (go) {
      st.toBanished(tagCard);
      st.emberCount += 1;
      opts.forceFixed6 = true;
      st.say(`【余烬·上上签】除外自身，本次运势必定为 6`);
    }
  }

  // ① 掷骰方式
  let base: number;
  if (countOnField(st, roller, '再来一次') > 0) {
    const a = st.rng.d6();
    const b = st.rng.d6();
    const pick = await io.askChoice(roller, {
      title: '【再来一次】掷出了两颗骰子，选一颗作为判定结果',
      options: [`骰子 ${a}`, `骰子 ${b}`],
      hints: [`选择 ${a}`, `选择 ${b}`],
    });
    base = pick === 1 ? b : a;
    st.say(`${tag}【再来一次】掷出 ${a} 和 ${b}，选 ${base}`);
  } else {
    base = st.rng.d6();
  }

  // ② 加算修正
  const zb = countOnField(st, roller, '知北游');
  if (zb > 0) mods.push({ source: `知北游×${zb}`, value: zb });

  const hm = findOnField(st, roller, '鸿蒙朴石');
  if (hm != null && st.p[roller].hongmengUsedTurn !== st.turn) {
    const yes = await io.askChoice(roller, {
      title: '【鸿蒙朴石】指定运势判定 +2？（一回合一次）',
      options: ['+2', '不加'],
      hints: ['本回合仅能指定一次', '保持原样'],
    });
    if (yes === 0) {
      st.p[roller].hongmengUsedTurn = st.turn;
      mods.push({ source: '鸿蒙朴石', value: 2 });
    }
  }

  if (countOnField(st, roller, '问卦') > 0) {
    // 问卦：先占卜 1 张，展示，运势判定结果 +该牌阶数
    const r = await scry(st, io, roller, 1, { label: '问卦', reveal: true });
    const c = r.viewed[0];
    if (c != null) {
      const t = st.effectiveTier(c);
      mods.push({ source: '问卦', value: t });
      st.say(`【问卦】展示【${st.name(c)}】（${t} 阶），运势判定 +${t}`);
    }
  }

  const jyCard = findOnField(st, roller, '劫运缠身');
  if (jyCard != null) {
    const v = st.cards[jyCard].pendingJieDoubled ? -2 : -1;
    mods.push({ source: '劫运缠身', value: v });
  }

  const modified = base + mods.reduce((s, m) => s + m.value, 0);

  // ③ 固定值覆盖（必须最后，R-10 注意项）
  let final = modified;
  let fixed: number | null = null;
  if (opts.forceFixed6) {
    final = 6;
    fixed = 6;
  } else if (st.fortuneFixedBy != null) {
    final = st.fortuneFixedBy === roller ? 6 : 1;
    fixed = final;
  }

  // 劫运缠身「翻倍」（2026-10-20 设计师裁定）：若它造成的 −1 把本该成功的
  // 运势判定判成失败，则效果翻倍成 −2，记到卡上（之后此卡按 −2 算）。
  // 注：翻倍触发后再叠加 +2（鸿蒙朴石）仍走正常加算；"持续回合+1"该卡无
  // 自然 duration，视作永久强化。
  if (jyCard != null && !st.cards[jyCard].pendingJieDoubled) {
    const withoutJie = base + mods.filter((m) => m.source !== '劫运缠身').reduce((s, m) => s + m.value, 0);
    const withoutFinal =
      opts.forceFixed6 ? 6 : st.fortuneFixedBy != null ? (st.fortuneFixedBy === roller ? 6 : 1) : withoutJie;
    if (withoutFinal >= need && final < need) {
      st.cards[jyCard].pendingJieDoubled = true;
      final -= 1; // 已在 −1 基础上，再 −1 → −2
      st.say(`${tag}【劫运缠身】其 −1 使运势效果失效，效果翻倍 → −2（持续回合+1）`);
    }
  }

  // ④ 终值截断到 [1,6]（2026-10-20 设计师裁定，呼应骰子点数范围）
  final = Math.max(1, Math.min(6, final));

  const success = final >= need;

  // ④ 统计与钩子
  if (final >= 4) st.fortuneHighCount += 1;
  else st.fortuneLowCount += 1;
  if (base === 6) st.sixCount[roller] += 1;
  if (!st.dieSeen[roller].includes(base)) {
    st.dieSeen[roller].push(base);
    // 九莲宝灯：本局每投出一个不同的数字 +1/+1
    const jl = findOnField(st, roller, '九莲宝灯');
    if (jl != null) {
      st.cards[jl].atk += 1;
      st.cards[jl].dur += 1;
      st.say(`${tag}【九莲宝灯】投出新点数 ${base}，+1/+1`);
    }
  }
  // 鸿蒙朴石：出现运势 6 恢复 3 生命（"运势 6"按阈值语言读，即最终点数）
  if (final === 6 && hm != null) {
    healPlayer(st, roller, 3);
    st.say(`${tag}【鸿蒙朴石】出现运势 6，恢复 3 点生命`);
  }

  const modText = mods.length
    ? `，${mods.map((m) => `${m.source} ${m.value > 0 ? '+' : ''}${m.value}`).join('，')}`
    : '';
  st.say(
    `${tag}🎲 运势判定（需 ≥${need}）：骰 ${base}${modText} → ${final}` +
      `${fixed != null ? '（固定值覆盖）' : ''}，${success ? '成功' : '失败'}`,
  );
  io.onDice?.({ roller, base, final, need, success, mods, fixed: fixed != null });

  // 事件总线：共鸣【代行世变·大灾星】听"掷出了 1"
  st.fire('fortune', { actor: roller, detail: { roll: base } });

  // 【靡毒】"每次触发占卜、运势、引渡、余烬时获得 1 点易伤" —— 运势每次掷都算
  if (st.fieldHas(roller, '靡毒')) {
    st.grantVuln(roller, 1, '运势');
  }

  return { roller, base, mods, final, need, success, fixed };
}

// ---------------------------------------------------------------- 占卜

export interface ScryOpts {
  label?: string;
  /** 牌底占卜（龟甲奇占）：从底部往上取，放回时也放回底部 */
  fromBottom?: boolean;
  /** 展示：战报里列出牌名（问卦的"展示占卜的牌"） */
  reveal?: boolean;
  /**
   * 占卜哪一方的牌堆（默认 = 决策者 p）。
   * 【编织命运】"占卜双方牌顶 5：先自己、再对方，全由施放者排序"—— 这时
   * owner 传对方，决策者仍是施放者（io.askScry 的 p）。
   */
  owner?: PlayerId;
}

export interface ScryResult {
  /** 被查看的牌（含被发现后离开的） */
  viewed: CardId[];
  /** 玩家选择放入牌底的牌 */
  toBottom: CardId[];
  /** 放回牌堆的牌（按玩家指定顺序） */
  rest: CardId[];
  /** 触发"在占卜中被发现"效果的牌 */
  discovered: CardId[];
}

/**
 * 「若此卡在占卜中被发现」类效果（7.8.4 / R-11 第 5 条）。
 *
 * **逐张检查、玩家选不选都触发** —— 这是 R-11 特意点出来的：
 * 四张卡都能在玩家完全没选它的情况下改变局面。
 */
const DISCOVERED: Record<string, (st: GameState, io: EngineIO, p: PlayerId, card: CardId) => Promise<void>> = {
  知北游: async (st, _io, p, c) => {
    st.place(c, 'hand', st.cards[c].owner);
    st.say(`【占卜·发现】【知北游】加入手牌`);
    void p;
  },
  昭昭暗渡: async (st, _io, p, c) => {
    st.place(c, 'hand', st.cards[c].owner);
    st.say(`【占卜·发现】【昭昭暗渡】加入手牌`);
    void p;
  },
  飞星传恨: async (st, io, p, c) => {
    st.say(`【占卜·发现】【飞星传恨】对对方造成 5 伤害`);
    await dealDamage(st, io, st.cards[c].owner, { kind: 'hero', player: other(p) }, 5, {
      kind: 'spell',
      source: c,
    });
  },
  鬼面: async (st, _io, p, c) => {
    // 无视阶数装备到装备区 —— 直接 placeToField，绕过等阶门槛
    st.placeToField(c, st.cards[c].owner);
    st.say(`【占卜·发现】【鬼面】无视阶数装备到装备区`);
    void p;
  },
};

/**
 * 占卜：看牌堆顶（或底）n 张，玩家决定放牌底的与顺序，然后放回。
 *
 * 内容**不公开**（7.8.3）—— 日志只写"查看了 n 张"，不列牌名；
 * 只有 `reveal`（问卦的展示）和卡面明写展示时才列。
 */
export async function scry(
  st: GameState,
  io: EngineIO,
  p: PlayerId,
  n: number,
  opts: ScryOpts = {},
): Promise<ScryResult> {
  // 如重浊：本方场上若有减益【如重浊】，则无法触发占卜
  if (countOnField(st, p, '如重浊') > 0) {
    st.say(`【如重浊】P${p} 无法触发占卜`);
    return { viewed: [], toBottom: [], rest: [], discovered: [] };
  }
  // 斛量灾：下一次占卜的卡牌数量 +1（全局一次性，设计师 2026-10-20 裁定）
  if (st.nextScryBonus > 0) {
    n += st.nextScryBonus;
    st.say(`【斛量灾】本次占卜数量 +${st.nextScryBonus}`);
    st.nextScryBonus = 0;
  }
  const deckOwner = opts.owner ?? p;
  const deck = st.p[deckOwner].deck;
  const take = Math.min(n, deck.length);
  const viewed = opts.fromBottom
    ? deck.splice(Math.max(0, deck.length - take), take)
    : deck.splice(0, take);
  st.scryCountThisTurn[p] += 1;
  st.say(
    `【占卜】P${p} 查看牌堆${opts.fromBottom ? '底' : '顶'} ${viewed.length} 张` +
      (opts.reveal ? `：${viewed.map((c) => st.name(c)).join('、')}（展示）` : ''),
  );

  // 心狩眼明·百目鬼：每次占卜，对对方造成「占卜数量」点伤害
  const baimu = findOnField(st, p, '心狩眼明·百目鬼');
  if (baimu != null && viewed.length > 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, viewed.length, {
      kind: 'spell',
      source: baimu,
    });
    st.say(`【心狩眼明·百目鬼】占卜 ${viewed.length} 张，对对方造成 ${viewed.length} 点伤害`);
  }

  // 7.8.4 发现效果：逐张检查，即使玩家不选也触发
  const discovered: CardId[] = [];
  const pool: CardId[] = [];
  for (const c of viewed) {
    const eff = DISCOVERED[st.name(c)];
    if (eff) {
      discovered.push(c);
      st.say(`【占卜】【${st.name(c)}】在占卜中被发现了`);
      // 卡片属于哪个牌堆，"被发现"效果就按那个牌堆的归属方结算
      await eff(st, io, deckOwner, c);
      /*
       * 效果没写去向的卡（飞星传恨只写"对对方造成5伤害"）——发完效果
       * 回到池子里，照常参与排序/放牌底。不回去它就带着 zone=deck
       * 留在牌堆数组外面，成了孤儿卡（全卡池 fuzz 抓到的真 bug）。
       * 写了去向的（知北游→手牌、鬼面→场上）zone 已变，不会进来。
       */
      if (st.cards[c].zone === 'deck') pool.push(c);
    } else {
      pool.push(c);
    }
  }

  // 问玩家：哪些放牌底、其余的顺序
  let toBottom: CardId[] = [];
  let rest: CardId[] = [...pool];
  if (pool.length > 0) {
    const ans = await io.askScry(p, {
      title: opts.label ? `占卜 · ${opts.label}` : '占卜',
      cards: [...pool],
      labels: pool.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
      fromBottom: opts.fromBottom ?? false,
      maxBottom: pool.length,
    });
    toBottom = ans.toBottom.filter((c) => pool.includes(c));
    rest = ans.order.filter((c) => pool.includes(c) && !toBottom.includes(c));
    // 玩家没动的牌按原顺序补在末尾（UI 默认行为，脚本 IO 可能只回一部分）
    for (const c of pool) {
      if (!rest.includes(c) && !toBottom.includes(c)) rest.push(c);
    }
  }

  // 放回
  if (opts.fromBottom) {
    // 牌底占卜：放回底部，保持查看时的相对顺序
    for (const c of [...rest, ...toBottom]) deck.push(c);
  } else {
    // 顶占卜：rest[0] 在最上面；放牌底的沉底
    for (const c of [...rest].reverse()) deck.unshift(c);
    for (const c of toBottom) deck.push(c);
  }
  if (toBottom.length > 0) {
    st.say(`【占卜】${toBottom.length} 张放入牌底`);
  }
  // 【靡毒】"每次触发占卜时获得 1 点易伤"（空占卜不成立不算）
  if (viewed.length > 0 && st.fieldHas(p, '靡毒')) {
    st.grantVuln(p, 1, '占卜');
  }
  return { viewed, toBottom, rest, discovered };
}

// ---------------------------------------------------------------- 引渡

/**
 * 引渡：从牌河取牌（2.4.4）。
 * **按实际可取数量结算**：牌河有 n 张取 min(n, x) 张；牌河为空时不成立，
 * 不拿牌也不触发「引渡时」类效果。
 *
 * 2026-12-02 起改为 async：【心腹之患】"对方引渡时改为：速攻。将引渡牌和
 * 对方牌河两张牌混洗，选择一张除外"的拦截要问心腹之患主选牌 —— 调用点全部
 * 加了 await（effects.ts 六处）。
 */
export async function ferry(st: GameState, p: PlayerId, n: number, io: EngineIO): Promise<CardId[]> {
  // 【僵毒】"无法进行引渡"；【源头活水】"此牌发动的回合无法引渡"
  if (st.p[p].noFerryTurn === st.turn) {
    st.say('【源头活水】本回合无法引渡');
    return [];
  }
  if (st.fieldHas(p, '僵毒')) {
    st.say('【僵毒】无法进行引渡');
    return [];
  }
  // 【心腹之患】引渡拦截（速攻：直接结算，不走连锁）。
  // "引渡牌和对方牌河两张牌混洗，选择一张除外" —— 选的人是心腹之患的主；
  // 只除外一张，其余留在牌河原位（混洗只是选牌方式）。
  if (st.xinfuOwner != null && st.xinfuOwner !== p && st.p[p].river.length > 0) {
    const q = st.xinfuOwner;
    const mix = st.p[p].river.slice(0, Math.min(3, st.p[p].river.length));
    st.rng.shuffle(mix);
    st.say(`【心腹之患】P${p} 的引渡被拦截（速攻）`);
    const picked = await io.askPick(q, {
      title: '【心腹之患】引渡牌与牌河两张牌混洗，选择一张除外',
      cards: mix,
      labels: mix.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const ban = picked[0] ?? mix[0];
    st.toBanished(ban, true);
    st.say(`【心腹之患】混洗中的【${st.name(ban)}】被除外，本次引渡不成立`);
    return [];
  }
  const river = st.p[p].river;
  const take = Math.min(n, river.length);
  if (take === 0) {
    st.say(`【引渡】牌河为空，引渡不成立`);
    return [];
  }
  const out = river.splice(0, take);
  for (const c of out) st.place(c, 'hand', p);
  st.say(`【引渡】取 ${take} 张：${out.map((c) => st.name(c)).join('、')}`);
  // 【靡毒】"每次触发引渡时获得 1 点易伤"
  if (st.fieldHas(p, '靡毒')) {
    st.grantVuln(p, 1, '引渡');
  }
  return out;
}

/**
 * 【霞羽客】"可以弃置任意张手牌，恢复弃置牌阶数和 ×2 的血量"。
 * 发动时（effects.ts）与每回合结束时（ongoingTurnEnd）共用这一段。
 * ⚠ 卡面后半句（对方回合从上回合自己弃置的牌中免费发动一张）暂未实现
 * —— 需要跨回合的"墓地里免费施放"交互窗口。
 */
export async function xiaYuKeDiscard(st: GameState, io: EngineIO, p: PlayerId): Promise<void> {
  const hand = [...st.p[p].hand];
  if (hand.length === 0) return;
  const picked = await io.askPick(p, {
    title: '【霞羽客】可弃置任意张手牌，恢复弃置牌阶数和 ×2 的生命',
    cards: hand,
    labels: hand.map((c) => st.name(c)),
    min: 1,
    max: hand.length,
    optional: true,
  });
  if (picked.length === 0) return;
  let heal = 0;
  for (const c of picked) {
    heal += st.effectiveTier(c) * 2;
    st.toGrave(c);
  }
  st.say(`【霞羽客】弃置 ${picked.length} 张手牌 → 恢复 ${heal} 点生命`);
  healPlayer(st, p, heal);
}

// ---------------------------------------------------------------- 持续效果

/**
 * 场上牌的持续效果（回合开始 / 回合结束触发）。
 *
 * 与共鸣/余烬的区别：那些住在牌河/墓地，这些住在场上 ——
 * 抽状态、装宝具得来的常驻效果。跟装备专属效果（饮血剑回血那类）
 * 同一个思路，集中在一处免得 beginTurn/endTurn 里长草。
 *
 * 只扫**当前行动方**的场：「回合结束时占卜」说的是这张牌的控制者的回合。
 */
export async function ongoingTurnStart(st: GameState, io: EngineIO): Promise<void> {
  const p = st.active;

  // 【百彩青髓·五仙蛊】回合开始：消耗 1 点灵能，把对方墓地一张含「毒」字段的
  // 非法术牌移到自己场上（谁装备着谁结算；能量不足或没有目标则跳过）
  const wuxianGu = st.fieldFind(p, '百彩青髓·五仙蛊');
  if (wuxianGu != null && st.p[p].energy >= 1) {
    const oppG = st.p[other(p)].grave.filter(
      (c) => st.category(c) !== 'spell' && st.def(c).text.includes('毒'),
    );
    if (oppG.length > 0) {
      const picked = await io.askPick(p, {
        title: '【五仙蛊】消耗 1 点灵能：将对方墓地一张含「毒」的非法术牌移到自己场上',
        cards: oppG,
        labels: oppG.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? oppG[0];
      st.p[p].energy -= 1;
      st.placeToField(c, p);
      st.say(`【五仙蛊】对方墓地的【${st.name(c)}】移到了自己场上`);
    }
  }

  // 【鹤挂衣】自己没有手牌时，回合开始恢复 1 点灵能
  if (countOnField(st, p, '鹤挂衣') > 0 && st.p[p].hand.length === 0) {
    st.gainEnergy(p, 1);
    st.say(`【鹤挂衣】没有手牌，回合开始 +1 灵能 → ${st.p[p].energy}`);
  }

  // 天命之子：自己回合开始时，生命低于对方则恢复 5，否则抽 1
  if (st.fortuneFixedBy === p) {
    if (st.p[p].hp < st.p[other(p)].hp) {
      healPlayer(st, p, 5);
      st.say(`【天命之子】生命低于对方，恢复 5 点生命`);
    } else {
      st.draw(p, 1);
      st.say(`【天命之子】抽 1 张牌`);
    }
  }

  // 小周天运转：每回合开始获得 1 点灵能（获得，可超额）
  if (countOnField(st, p, '小周天运转') > 0) {
    st.gainEnergy(p, 1);
    st.say(`【小周天运转】每回合开始获得 1 点灵能 → ${st.p[p].energy}`);
  }

  // 占星宝珠：自己回合开始时占卜 2
  if (countOnField(st, p, '占星宝珠') > 0) {
    await scry(st, io, p, 2, { label: '占星宝珠' });
  }

  // 【交相辉映】自己回合开始：运势 4 → 自己获得 1 点灵能
  if (countOnField(st, p, '交相辉映') > 0) {
    const r = await rollFortune(st, io, p, 4, { label: '交相辉映' });
    if (r.success) {
      st.gainEnergy(p, 1);
      st.say(`【交相辉映】运势 ≥4，自己获得 1 点灵能 → ${st.p[p].energy}`);
    }
  }

  // 【不堕金云】回合开始耐久 +3；上回合有剩余灵能则本回合灵能 +1
  const buduo = findOnField(st, p, '不堕金云');
  if (buduo != null) {
    st.cards[buduo].dur += 3;
    st.say(`【不堕金云】回合开始耐久 +3 → ${st.cards[buduo].dur}`);
    if (st.p[p].leftoverEnergy > 0) {
      st.gainEnergy(p, 1);
      st.say(`【不堕金云】上回合剩余 ${st.p[p].leftoverEnergy} 点灵能 → 本回合 +1 → ${st.p[p].energy}`);
    }
  }

  // 【祸延生】回合开始支付 5 生命；对方受 5 伤害并弃 1 手牌，不弃则受 10
  const huoyan = findOnField(st, p, '祸延生');
  if (huoyan != null) {
    st.p[p].hp -= 5;
    st.say(`【祸延生】支付 5 点生命 → ${st.p[p].hp} HP`);
    if (st.p[p].hp <= 0) st.gameOver = other(p);
    await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, 5, {
      kind: 'status',
      source: huoyan,
    });
    const opp = other(p);
    if (st.p[opp].hand.length > 0) {
      const hand = [...st.p[opp].hand];
      const picked = await io.askPick(opp, {
        title: '【祸延生】将一张手牌送入墓地',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: true,
      });
      const c = picked[0];
      if (c != null) {
        st.toGrave(c);
        st.say(`【祸延生】P${opp} 弃置【${st.name(c)}】`);
      } else {
        await dealDamage(st, io, p, { kind: 'hero', player: opp }, 10, {
          kind: 'status',
          source: huoyan,
        });
        st.say('【祸延生】对方没有弃牌，受到 10 点伤害');
      }
    } else {
      await dealDamage(st, io, p, { kind: 'hero', player: opp }, 10, {
        kind: 'status',
        source: huoyan,
      });
      st.say('【祸延生】对方没有手牌可弃，受到 10 点伤害');
    }
  }
}

export async function ongoingTurnEnd(st: GameState, io: EngineIO): Promise<void> {
  const p = st.active;

  /*
   * 【交相辉映】对方回合结束时：运势 4 → 对方（= 当前行动方）获得 1 点灵能。
   *
   * 这条是 ongoingTurnEnd 里**唯一**扫对方场的：卡的持续效果都挂在
   * "控制者的回合"上，只有这张卡明写"对方回合结束时"触发。
   * 运势由卡的**控制者**掷（触发者是这张牌，不是受益的一方）。
   *
   * ⚠ 到账方式：引擎规则"灵能不结转"（endTurn 末尾清零），此刻直接
   * gainEnergy 会被当场清掉。所以登记进 `nextTurnEnergyGain`（不堕金云
   * 同一通道），在下一次 beginTurn 回满**之后**到账 —— "获得"语义可超额。
   */
  const jxhyOwner = other(p);
  if (countOnField(st, jxhyOwner, '交相辉映') > 0) {
    const r = await rollFortune(st, io, jxhyOwner, 4, { label: '交相辉映' });
    if (r.success) {
      st.p[p].nextTurnEnergyGain += 1;
      st.say(`【交相辉映】运势 ≥4，P${p} 下回合开始额外获得 1 点灵能`);
    }
  }

  // 【霞羽客】每回合结束时可以弃牌回血
  if (countOnField(st, p, '霞羽客') > 0) {
    await xiaYuKeDiscard(st, io, p);
  }

  // 【芥子须弥】回合结束时可将一张手牌与除外区的一张牌替换
  const jzxm = findOnField(st, p, '芥子须弥');
  const recoverableBanished = st.p[p].banished.filter((c) => !st.cards[c].permanentlyBanished);
  if (jzxm != null && st.p[p].hand.length > 0 && recoverableBanished.length > 0) {
    const pickedHand = await io.askPick(p, {
      title: '【芥子须弥】可将一张手牌与除外区的牌替换（先选要送出去的手牌）',
      cards: [...st.p[p].hand],
      labels: st.p[p].hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: true,
    });
    const h = pickedHand[0];
    if (h != null) {
      const pickedB = await io.askPick(p, {
        title: '【芥子须弥】选择除外区的一张牌加入手牌',
        cards: recoverableBanished,
        labels: recoverableBanished.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const b = pickedB[0] ?? recoverableBanished[0];
      if (b != null) {
        st.toBanished(h);
        st.place(b, 'hand', p);
        st.say(`【芥子须弥】手牌与除外区交换：【${st.name(h)}】↔【${st.name(b)}】`);
      }
    }
  }

  // 天齐满：双方各获得"回合结束时运势 4，恢复 4 点生命值"
  if (st.p[p].endHealFortune) {
    const r = await rollFortune(st, io, p, 4, { label: '天齐满' });
    if (r.success) {
      healPlayer(st, p, 4);
      st.say('【天齐满】运势 ≥4：恢复 4 点生命');
    }
  }

  // 不语钟：回合结束时若本回合没有打出手牌，恢复 5 点生命；
  // 自己墓地没有牌的场合额外恢复 4 点（"没有打出手牌"按 p 自己的出牌记录读）
  if (countOnField(st, p, '不语钟') > 0 && st.playedThisTurnBy[p].length === 0) {
    healPlayer(st, p, 5);
    st.say('【不语钟】本回合没有打出手牌，恢复 5 点生命');
    if (st.p[p].grave.length === 0) {
      healPlayer(st, p, 4);
      st.say('【不语钟】自己墓地没有牌，额外恢复 4 点生命');
    }
  }

  // 婆娑酒杯：回合结束后恢复所有灵能，若灵能已满则抽 1 张。
  // "恢复"的结算挪到 rules.endTurn 的灵能清零**之后**（否则当场被清零盖掉，
  // 2026-12-02 修复）；这里只按"结束时灵能是否已满"判抽牌。
  if (countOnField(st, p, '婆娑酒杯') > 0) {
    if (st.p[p].energy >= st.effectiveEnergyMax(p)) {
      st.draw(p, 1);
      st.say(`【婆娑酒杯】回合结束灵能已满，额外抽 1 张`);
    }
  }

  // 【南疆毒囊】自己回合结束时给对方 +1 易伤
  if (countOnField(st, p, '南疆毒囊') > 0) {
    st.grantVuln(other(p), 1, '南疆毒囊');
  }

  // 【僵毒】回合结束时若牌河已空，受到 5 点伤害
  if (countOnField(st, p, '僵毒') > 0 && st.p[p].river.length === 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, {
      kind: 'status',
      source: findOnField(st, p, '僵毒'),
    });
    st.say('【僵毒】牌河已空，受到 5 点伤害');
  }

  // 【愁云锁暮】回合结束受 2 伤害
  if (countOnField(st, p, '愁云锁暮') > 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 2, {
      kind: 'status',
      source: findOnField(st, p, '愁云锁暮'),
    });
    st.say('【愁云锁暮】回合结束受到 2 点伤害');
  }

  // 【槐阴鬼】回合结束受 2 伤害（无法攻击在 rules.attack）
  if (countOnField(st, p, '槐阴鬼') > 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 2, {
      kind: 'status',
      source: findOnField(st, p, '槐阴鬼'),
    });
    st.say('【槐阴鬼】回合结束受到 2 点伤害');
  }

  // 【毒燠苦】回合结束受 4 伤害（无法打出状态牌在 rules.canPlay）
  if (countOnField(st, p, '毒燠苦') > 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 4, {
      kind: 'status',
      source: findOnField(st, p, '毒燠苦'),
    });
    st.say('【毒燠苦】回合结束受到 4 点伤害');
  }

  // 【密云锢天】回合结束受「4 × 本回合使用牌数」伤害
  if (countOnField(st, p, '密云锢天') > 0) {
    const n = st.playedThisTurnBy[p].length;
    if (n > 0) {
      await dealDamage(st, io, p, { kind: 'hero', player: p }, 4 * n, {
        kind: 'status',
        source: findOnField(st, p, '密云锢天'),
      });
      st.say(`【密云锢天】本回合使用 ${n} 张牌 → 受到 ${4 * n} 点伤害`);
    }
  }

  // 【妙品莲花】回合结束恢复 5 点生命（无法造成伤害在 combat）
  if (countOnField(st, p, '妙品莲花') > 0) {
    healPlayer(st, p, 5);
    st.say('【妙品莲花】回合结束恢复 5 点生命');
  }

  // 【抱石眠】回合结束恢复 10 点生命（无法打出手牌在 rules.canPlay）
  if (countOnField(st, p, '抱石眠') > 0) {
    healPlayer(st, p, 10);
    st.say('【抱石眠】回合结束恢复 10 点生命');
  }

  // 【屯田】本回合没有造成伤害则计数 +1；状态消失时抽「计数+1」张
  const tuntian = findOnField(st, p, '屯田');
  if (tuntian != null && st.p[p].stats.dmgDealt === 0) {
    st.cards[tuntian].counter += 1;
    st.say(`【屯田】本回合没有造成伤害，计数 → ${st.cards[tuntian].counter}`);
  }

  // 【金窍兑隅·杀收宫】回合结束可将一张手牌除外，再次获得攻击力 +2
  const jinqiao = findOnField(st, p, '金窍兑隅·杀收宫');
  if (jinqiao != null && st.p[p].hand.length > 0) {
    const hand = [...st.p[p].hand];
    const picked = await io.askPick(p, {
      title: '【金窍兑隅】可将一张手牌除外，再次获得攻击力 +2',
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: true,
    });
    const c = picked[0];
    if (c != null) {
      st.toBanished(c);
      st.p[p].baseAtk += 2;
      st.say(`【金窍兑隅】除外【${st.name(c)}】，攻击力永久 +2 → ${st.p[p].baseAtk}`);
    }
  }

  // 【终焉之刻】"此状态最后一回合结算时，受到 20 伤害"
  // ⚠ 另半句"不是因持续回合归零送去墓地的场合受到 7 伤害"需要在
  //   所有破坏路径上区分送墓原因，暂未接入。
  const zhongyan = findOnField(st, p, '终焉之刻');
  if (zhongyan != null && st.cards[zhongyan].dur === 1) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 20, {
      kind: 'status',
      source: zhongyan,
    });
    st.say('【终焉之刻】最后一回合结算，受到 20 点伤害');
  }

  // 如重浊：本方场上有此减益时，回合结束受到 3 点伤害。
  // 伤害类别 = status（2026-12-02 默认裁决：状态牌造成的伤害）——
  // 这样【不伤石】"一回合一次免疫状态伤害"能挡它。
  if (countOnField(st, p, '如重浊') > 0) {
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 3, {
      kind: 'status',
      source: findOnField(st, p, '如重浊'),
    });
    st.say(`【如重浊】回合结束受到 3 点伤害`);
  }

  // 瞳瞳鬼眸：回合结束时占卜 1，对对方造成「占卜牌阶数×3」伤害
  if (countOnField(st, p, '瞳瞳鬼眸') > 0) {
    const r = await scry(st, io, p, 1, { label: '瞳瞳鬼眸' });
    if (r.viewed.length > 0) {
      const tier = st.effectiveTier(r.viewed[0]);
      await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, tier * 3, {
        kind: 'spell',
        source: findOnField(st, p, '瞳瞳鬼眸'),
      });
      st.say(`【瞳瞳鬼眸】占卜牌 ${tier} 阶，对对方造成 ${tier * 3} 点伤害`);
    }
  }

  // 昭昭暗渡：回合结束时占卜 3；每有一张移入牌底恢复 2 生命
  if (countOnField(st, p, '昭昭暗渡') > 0) {
    const r = await scry(st, io, p, 3, { label: '昭昭暗渡' });
    if (r.toBottom.length > 0) {
      const heal = r.toBottom.length * 2;
      healPlayer(st, p, heal);
      st.say(`【昭昭暗渡】${r.toBottom.length} 张移入牌底，恢复 ${heal} 点生命`);
    }
  }

  // 月华流照：回合结束时占卜 2；全同类型 → 展示、选 1 张入手（不耗灵能）；
  // 不全同 → 下回合临时 +1 等阶
  if (countOnField(st, p, '月华流照') > 0) {
    const r = await scry(st, io, p, 2, { label: '月华流照', reveal: true });
    const types = new Set(r.viewed.map((c) => st.category(c)));
    if (r.viewed.length > 0 && types.size === 1) {
      st.say(`【月华流照】占卜的牌类型全部相同（${[...types][0]}），展示给对方`);
      const picked = await io.askPick(p, {
        title: '【月华流照】选 1 张加入手牌（不消耗灵能）',
        cards: [...r.rest],
        labels: r.rest.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? r.rest[0];
      if (c != null) {
        st.place(c, 'hand', p);
        // 2026-12-02 修复：这张牌是回合结束阶段入手的，本回合已没有出牌窗口
        // —— "不消耗灵能"只能落在下回合。之前记 st.turn，下回合 st.turn 已
        // +1，等式永不成立（效果在任何对局里都不会生效）。
        st.cards[c].freeCastTurn = st.turn + 1;
        st.say(`【月华流照】【${st.name(c)}】加入手牌，下回合打出时不消耗灵能`);
      }
    } else if (r.viewed.length > 0) {
      // 下回合的临时等阶不能借用 tierBoost —— 那个字段回合结束就清，
      // 在 endTurn 里加会被同一个函数的清理逻辑当场擦掉。
      st.p[p].nextTurnTierBoost += 1;
      st.say(`【月华流照】类型不全相同，下回合临时 +1 等阶`);
    }
  }
}
