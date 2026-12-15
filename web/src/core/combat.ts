/**
 * 伤害与治疗。
 *
 * 《规则判定表》§4 的两条管线：
 *  §4.1 英雄管线（8 步）—— 替代 → 免疫 → 加成 → 百分比 → 取整 → 破甲 → 护甲 → 生命
 *  §4.2 宝具管线（9.2b）—— **跳过护甲**，改为扣耐久；贯通按 2× 溢出打回英雄
 *
 * 这两条管线必须分开写，不能用一个函数加 if。
 * 宝具没有护甲这个概念，硬套会写出"宝具也有护甲"的 bug。
 */

import { EngineIO } from './io';
import { heroDamageCap, heroDamageMul, heroSpellBonus } from './heroMods';
import { GameState } from './state';
import { CardId, DmgKind, PlayerId, Target, ceilInt, other } from './types';

export interface DamageOpts {
  kind: DmgKind;
  /** 破甲：跳过护甲，直接打生命 */
  pierce?: boolean;
  /** 贯通：只对宝具，溢出部分 ×2 打英雄 */
  trample?: boolean;
  /** 腐蚀：只对宝具，破坏它 */
  corrode?: boolean;
  /** 来源卡（用于日志） */
  source?: CardId | null;
}

export interface DamageResult {
  dealt: number;
  absorbed: number;
  destroyed: boolean;
  lethal: boolean;
}

/**
 * 【分光对影仪】"每回合首次卡牌伤害 +2，第二次法术伤害减少 2"（圆满效果翻倍）。
 *
 * 卡牌伤害 = kind === 'spell' 的伤害（法术与装备造成，含命中宝具）。
 * 计数记在拥有者的 `cardDmgInst` 上（换回合自动归零）；两条伤害管线共用这一个
 * 计数点，首次 +2 / 第二次 -2 不会各算各的。返回修正量（可为负）。
 */
function fenGuangMod(st: GameState, attacker: PlayerId): number {
  if (!hasOnField(st, attacker, '分光对影仪')) return 0;
  const ps = st.p[attacker];
  if (ps.cardDmgInstTurn !== st.turn) {
    ps.cardDmgInstTurn = st.turn;
    ps.cardDmgInst = 0;
  }
  ps.cardDmgInst += 1;
  const mult = isYuanmanOf(st, attacker) ? 2 : 1;
  if (ps.cardDmgInst === 1) return 2 * mult;
  if (ps.cardDmgInst === 2) return -2 * mult;
  return 0;
}

/** 统一入口：按目标类型分流 */
export async function dealDamage(
  st: GameState,
  io: EngineIO,
  attacker: PlayerId | null,
  target: Target,
  amount: number,
  opts: DamageOpts,
): Promise<DamageResult> {
  if (amount <= 0) return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };

  /*
   * 先手第一回合不能造成伤害（用户 2026-10-22 定稿）。
   *
   * 先手（座位 0）在**第 1 回合**造成的伤害一律按 0 结算 —— 不是减免，是"不发生"：
   * 在整条管线最外层直接返回，护甲/免疫窗口/受伤触发/共鸣/余烬一概不惊动
   * （否则会出现"0 伤但触发了受伤效果"这种半截状态）。
   * 配套的初始等阶是 0/0/0，开局这一回合用来升阶和布局。
   */
  if (st.turn === 1 && attacker === 0) {
    st.say(`先手第一回合不能造成伤害 → 本次伤害按 0 结算`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }

  /*
   * 【毒风冲灾宝杵】"所有伤害获得腐蚀"（2026-12-02 裁定：**只有持有者**的
   * 伤害获得腐蚀，对方的攻击不会腐蚀我方宝具）。
   */
  if (attacker != null && hasOnField(st, attacker, '毒风冲灾宝杵')) {
    opts = { ...opts, corrode: true };
  }
  /*
   * 法术关键词「腐蚀」通用入口（2026-12-02 裁定）：
   * 带腐蚀关键词的牌造成的伤害，若作用于宝具则直接破坏 ——
   * 走 opts.source 判定，卡面有关键词就生效，不用逐卡传参。
   */
  if (opts.source != null && st.hasKw(opts.source, '腐蚀')) {
    opts = { ...opts, corrode: true };
  }

  /*
   * 【命运预兆】"下次造成伤害时，翻开牌顶"—— 放在管线**之前**：
   * 法术牌是"伤害 +5"，事后加就是回溯修改已经发生的事。
   */
  let reveal: { owner: PlayerId; source: string } | undefined;
  if (attacker != null) {
    const idx = st.pendingReveals.findIndex((r) => r.owner === attacker);
    if (idx >= 0) {
      reveal = st.pendingReveals.splice(idx, 1)[0];
    } else if (st.pendingReveal?.owner === attacker) {
      // 兼容旧测试/旧状态直接设置 pendingReveal 的入口；一次性消费必须清掉。
      reveal = st.pendingReveal;
      st.pendingReveal = null;
    }
  }
  if (reveal != null && attacker != null) {
    // 新逻辑以队列为准；pendingReveal 仅保留给旧测试/界面读取。
    if (st.pendingReveals.length > 0 || st.pendingReveal === reveal) {
      st.pendingReveal = st.pendingReveals[0] ?? null;
    }
    const top = st.p[attacker].deck[0];
    if (top != null) {
      const cat = st.category(top);
      const catLabel = cat === 'spell' ? '法术' : cat === 'status' ? '状态' : '装备';
      st.say(`【命运预兆】翻开牌顶：【${st.name(top)}】（${catLabel}）`);
      if (cat === 'spell') {
        amount += 5;
        st.say(`【命运预兆】法术 → 本次伤害 +5（${amount}）`);
      } else if (cat === 'status') {
        healPlayer(st, attacker, 8);
      } else {
        // 装备：破坏对方场上一张牌
        const pool = st.p[other(attacker)].field;
        if (pool.length > 0) {
          const picked = await io.askPick(attacker, {
            title: '【命运预兆】破坏对方场上一张牌',
            cards: pool,
            labels: pool.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: false,
          });
          const c = picked[0] ?? pool[0];
          st.say(`【命运预兆】破坏了【${st.name(c)}】`);
          st.toGrave(c);
        } else {
          st.say('【命运预兆】对方场上没有牌可破坏');
        }
      }
    }
  }

  /*
   * 【下下签】圆满"对方下次伤害 -x"—— 取 debuff 读法（与主效果的
   * "施加易伤"同向：整张卡都在咒对方）。护盾读法（减少对方受到的伤害）
   * 与卡面主题相悖，记在这里备查。
   */
  if (attacker != null && st.pendingVulnGuard?.target === attacker) {
    const g = st.pendingVulnGuard;
    st.pendingVulnGuard = null;
    const before = amount;
    amount = Math.max(0, amount - g.amount);
    st.say(`【下下签·圆满】对方伤害 -${g.amount}（${before} → ${amount}）`);
  }

  if (target.kind === 'hero') {
    return dealToHero(st, io, target.player, amount, opts, attacker);
  }
  return dealToEquip(st, io, target.card, amount, opts, attacker);
}

// ---------------------------------------------------------------- 场上光环

/** 场上是否有叫这个名字的牌（融合感知：镂金石融合武器也算它的材料） */
function hasOnField(st: GameState, p: PlayerId, name: string): boolean {
  return st.fieldHas(p, name);
}

/** 圆满：三类等阶全满 3 阶（计入临时提升，与 effects.isYuanman 同口径） */
function isYuanmanOf(st: GameState, p: PlayerId): boolean {
  const t = st.p[p].tiers;
  const b = st.p[p].tierBoost;
  return t.spell + b >= 3 && t.equip + b >= 3 && t.status + b >= 3;
}

/**
 * 场上光环对一次伤害的修正：加成 → 百分比（取整交给调用方）。
 *
 * 用"扫场派生"而不是在 PlayerState 上记字段 —— 卡离场就不再生效，
 * 不需要写反向操作，也不会漏清（同 recomputeAuras 的思路）。
 */
function fieldDamageMods(
  st: GameState,
  attacker: PlayerId | null,
  victim: PlayerId,
  kind: DmgKind,
  x: number,
): number {
  let v = x;
  // 妙品莲花：持有者无法造成伤害（本次伤害归零）
  if (attacker != null && hasOnField(st, attacker, '妙品莲花')) {
    st.say('【妙品莲花】持有者无法造成伤害 → 0');
    return 0;
  }
  // 赶山覆海法剑：装备期间免疫攻击伤害
  if (kind === 'attack' && hasOnField(st, victim, '赶山覆海法剑')) {
    st.say('【赶山覆海法剑】免疫攻击伤害');
    return 0;
  }
  // 明牌：手牌公开期间，自己造成的伤害 +2
  if (attacker != null && hasOnField(st, attacker, '明牌')) {
    v += 2;
    st.say('【明牌】伤害 +2');
  }
  // 鹤挂衣：自己没有手牌时免疫攻击伤害
  if (kind === 'attack' && hasOnField(st, victim, '鹤挂衣') && st.p[victim].hand.length === 0) {
    st.say('【鹤挂衣】没有手牌，免疫攻击伤害');
    return 0;
  }

  // 蓄势：下一次法术伤害 +50%（向上取整），造成法术伤害后状态本身消失
  if (attacker != null && kind === 'spell' && st.p[attacker].spellCharged) {
    v += ceilInt(v * 0.5);
    st.p[attacker].spellCharged = false;
    const charged = st.fieldFind(attacker, '蓄势');
    st.say('【蓄势】下一次法术伤害 +50%');
    if (charged != null) st.toGrave(charged);
  }
  // 众妙之门：自身受到的法术伤害减半、攻击伤害翻倍
  if (hasOnField(st, victim, '众妙之门·玉中人')) {
    v = kind === 'spell' ? ceilInt(v * 0.5) : kind === 'attack' ? v * 2 : v;
    st.say(`【众妙之门】${kind === 'spell' ? '法术伤害减半' : '攻击伤害翻倍'} → ${v}`);
  }
  // 不详之刃：自己受到的伤害 +50%
  if (hasOnField(st, victim, '不详之刃')) {
    v += Math.floor(v / 2);
    st.say(`【不详之刃】受到伤害 +50% → ${v}`);
  }
  // 魔气腾腾："双方受到的伤害均提升 50%"（任何一方持有都全局生效）
  if (hasOnField(st, 0, '魔气腾腾') || hasOnField(st, 1, '魔气腾腾')) {
    const bonus = Math.floor(v / 2);
    v += bonus;
    st.say(`【魔气腾腾】双方受到伤害 +50% → ${v}`);
  }
  // 琉璃百褶裙：受到的伤害 -1，圆满改为 -3（下限 0）
  if (hasOnField(st, victim, '琉璃百褶裙')) {
    const flat = isYuanmanOf(st, victim) ? 3 : 1;
    v = Math.max(0, v - flat);
    st.say(`【琉璃百褶裙】受到伤害 -${flat} → ${v}`);
  }
  // 督山点灵令："受到伤害减少 x，x 为所持装备数"（场上扫描，离场即失效）
  if (hasOnField(st, victim, '督山点灵令')) {
    const equips = st.p[victim].field.filter((c) => st.category(c) === 'equip').length;
    if (equips > 0) {
      v = Math.max(0, v - equips);
      st.say(`【督山点灵令】持有 ${equips} 件装备，受到伤害 -${equips} → ${v}`);
    }
  }
  return v;
}

// ---------------------------------------------------------------- 英雄管线

async function dealToHero(
  st: GameState,
  io: EngineIO,
  victim: PlayerId,
  raw: number,
  opts: DamageOpts,
  attacker: PlayerId | null,
): Promise<DamageResult> {
  const ps = st.p[victim];
  let x = raw;
  const src = opts.source != null ? `【${st.name(opts.source)}】` : '';

  // ② 免疫：空城计只挡法术伤害（9.3.5 护主只挡攻击，与此不同）
  if (ps.immuneSpell && opts.kind === 'spell') {
    st.say(`${src}P${victim} 免疫了 ${x} 点法术伤害（空城计）`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }
  // ② 免疫：【雪中送炭】聚神：免疫下一次伤害（用掉即失效，跨回合保留）
  if (x > 0 && ps.immuneNext) {
    ps.immuneNext = false;
    st.say(`${src}P${victim} 免疫了 ${x} 点伤害（雪中送炭·聚神）`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }
  // ② 免疫：【余烬·慈悲渡魂灵刃】本回合免疫所有伤害（不限种类）
  if (ps.immuneTurn === st.turn) {
    st.say(`${src}P${victim} 免疫了 ${x} 点伤害（慈悲渡魂灵刃）`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }
  // ② 免疫：【不伤石】"一回合一次，免疫状态伤害"（只挡 kind === 'status'）。
  //    按宝具实例的 triggerTurn 记"本回合用没用"（2026-12-02 修复：之前是永久自动免疫）
  if (opts.kind === 'status') {
    const stone = st.fieldFind(victim, '不伤石');
    if (stone != null && st.cards[stone].triggerTurn !== st.turn) {
      st.cards[stone].triggerTurn = st.turn;
      st.say(`${src}P${victim} 免疫了 ${x} 点状态伤害（不伤石，一回合一次）`);
      return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
    }
  }

  // ③ 加成：法术强度（R-17=B：装备造成的非攻击伤害也算法术伤害）。
  //    归属方是**造成伤害的一方**（【君韬危】是给自己的 buff，2026-10-20 用户确认）
  //    —— 此前误读受击方的 spellPower，buff 永远加不到自己头上。
  // 英雄·白起【浴血】：每损失 10 点生命，法术伤害 +1（与卡牌法术强度同一层加算）
  const heroSp = attacker != null ? heroSpellBonus(st, attacker) : 0;
  const totalSp = attacker != null ? st.p[attacker].spellPower + heroSp : 0;
  if (opts.kind === 'spell' && attacker != null && totalSp !== 0) {
    x += totalSp;
    st.say(
      `${src}法术强度 +${totalSp}（P${attacker}${heroSp !== 0 ? `，含浴血 +${heroSp}` : ''}）→ ${x}`,
    );
  }

  // ③ 加成：【聚能法杖】"攻击后获得卡牌伤害 +2，可累积"—— 下一次**卡牌伤害**
  //    触发时消费（用掉即清零，对应"持续到下一次卡牌伤害触发"）。
  //    攻击伤害（kind='attack'）不吃这个加成，也不清空累积。
  if (opts.kind === 'spell' && attacker != null && st.p[attacker].cardDmgBonus > 0) {
    const b = st.p[attacker].cardDmgBonus;
    st.p[attacker].cardDmgBonus = 0;
    x += b;
    st.say(`${src}【聚能法杖】累积消费：卡牌伤害 +${b} → ${x}`);
  }

  // ③ 加成：【分光对影仪】本回合首次卡牌伤害 +2 / 第二次法术伤害 -2（圆满翻倍）
  if (opts.kind === 'spell' && attacker != null) {
    const fg = fenGuangMod(st, attacker);
    if (fg !== 0) {
      x += fg;
      st.say(`${src}【分光对影仪】${fg > 0 ? '首次卡牌伤害' : '第二次法术伤害'} ${fg > 0 ? '+' : ''}${fg} → ${x}`);
    }
  }

  // ③ 加成：【风不定】"每次造成伤害，运势：提升等同运势点数的伤害"
  //    （运势判定走 st.fortuneDamageMod 回调，Engine 装载 —— combat 不认识 fortune）
  if (
    attacker != null &&
    hasOnField(st, attacker, '风不定') &&
    st.fortuneDamageMod != null &&
    st.fortuneModDepth < 2
  ) {
    st.fortuneModDepth += 1;
    let d = 0;
    try {
      d = await st.fortuneDamageMod(attacker, 'deal', x);
    } finally {
      st.fortuneModDepth -= 1;
    }
    if (d !== 0) {
      x += d;
      st.say(`${src}【风不定】造成伤害：运势修伤 +${d} → ${x}`);
    }
  }

  // ③ 加成：场上光环（明牌 +2 / 蓄势 +50% / 众妙之门 / 不详之刃 / 琉璃百褶裙）
  const auras = fieldDamageMods(st, attacker, victim, opts.kind, x);
  if (auras !== x) {
    st.say(`${src}伤害修正 ${x} → ${auras}`);
    x = auras;
  }

  // ③ 加成：英雄·萧何【攀龙】"本回合造成伤害 +50%（向上取整）"
  if (attacker != null) x = heroDamageMul(st, attacker, x);

  // ③ 加成：易伤（9.4）—— "下一次"受到的伤害 +X，用掉即归零
  if (ps.vuln > 0) {
    st.say(`${src}易伤：+${ps.vuln} 点（${x} → ${x + ps.vuln}）`);
    x += ps.vuln;
    // 【万毒菱华】"易伤触发后不会移除"
    if (!hasOnField(st, victim, '万毒菱华')) ps.vuln = 0;
    else st.say('【万毒菱华】易伤触发后不会移除');
  }

  /*
   * 攻击/法术结算后追加易伤的两张卡（放在消耗易伤之后，避免新加的易伤
   * 被这一次伤害当场吃掉）：
   *  - 【花弄影】给自己加等量易伤，每累计 2 次恢复 1 灵能
   *  - 【脱煞胎】给对方 +1 易伤
   */
  if (attacker != null && x > 0) {
    const floral = st.fieldFind(attacker, '花弄影');
    if (floral != null) {
      st.grantVuln(attacker, x, '花弄影');
      st.cards[floral].counter += 1;
      if (st.cards[floral].counter % 2 === 0) {
        st.gainEnergy(attacker, 1);
        st.say('【花弄影】满 2 次施加易伤 → 恢复 1 点灵能');
      }
    }
    if (hasOnField(st, attacker, '脱煞胎')) {
      st.grantVuln(victim, 1, '脱煞胎');
    }
  }

  // ④·5 减免：【风不定】"每次受到伤害，运势：降低等同运势点数的伤害"
  if (hasOnField(st, victim, '风不定') && st.fortuneDamageMod != null && st.fortuneModDepth < 2) {
    st.fortuneModDepth += 1;
    let d = 0;
    try {
      d = await st.fortuneDamageMod(victim, 'take', x);
    } finally {
      st.fortuneModDepth -= 1;
    }
    if (d !== 0) {
      x = Math.max(0, x + d);
      st.say(`${src}【风不定】受到伤害：运势减伤 ${d} → ${x}`);
    }
  }

  // ⑤ 百分比：安如山 -50%；【众妙之门·玉中人】法术减半 / 攻击翻倍（向上取整与安如山同一口径）
  if (ps.takeSpellHalf && opts.kind === 'spell') x = ceilInt(x * 0.5);
  if (ps.takeAttackDouble && opts.kind === 'attack') x = x * 2;
  if (ps.dmgReduction) x = ceilInt(x * 0.5);

  // ⑤ 百分比：【余烬·魔气腾腾】"下次受到的伤害提升50%"（本回合内，用掉即失效）
  //    R-30：+50% 里的除法部分向下取整 —— floor(x/2) 追加，等价 floor(1.5x)
  if (ps.dmgBoostTurn === st.turn) {
    const bonus = Math.floor(x / 2);
    st.say(`${src}魔气腾腾余烬：伤害 +50%（${x} → ${x + bonus}）`);
    x += bonus;
    ps.dmgBoostTurn = -1; // "下次" —— 用掉即失效
  }

  // ⑥ 取整（R-30 默认向下）
  x = Math.floor(x);
  /*
   * 英雄·萧何【文心】：一回合内造成 / 受到的伤害累计 ≥18 时固定至 18。
   * 两边的账分开算（造成看攻击方的 dmgDealt，受到看受击方的 dmgTaken），
   * 与 combat 里已有的统计字段同源 —— 不另建一套计数器。
   */
  if (attacker != null) x = heroDamageCap(st, attacker, x, 'dealt');
  x = heroDamageCap(st, victim, x, 'taken');
  if (x <= 0) return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };

  /*
   * ⑥·35 【不动明王】"受到的所有伤害不执行计算，改为在此状态消失时执行一次
   * 总额计算"。把算好的总额记在卡实例的 counter 上，本次伤害整体取消
   * （免疫窗口/护甲/扣血都不走 —— 现在没有伤害发生）；状态离场时由
   * st.pendingLumpDamage 队列一次性结账（Engine.flushPoints 兑现）。
   * 只拦英雄伤害：宝具管线的耐久没有"延后扣"的语义。
   */
  const budong = st.fieldFind(victim, '不动明王');
  if (budong != null) {
    st.cards[budong].counter += x;
    st.say(`${src}【不动明王】伤害不执行：累计 ${st.cards[budong].counter} 点（状态消失时一次结算）`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }

  /*
   * ⑥·4 【瑞气云】"可以将对对方的伤害转化为对自己的治疗"。
   *
   * 数字算完之后、免疫窗口之前问**进攻方**（转化是它的选择）：场上有瑞气云、
   * 打的是对方英雄时才问。回调里完成治疗 + 运势 + 护甲，返回 true 则本次伤害
   * 整个取消 —— 免疫/护甲/扣血都不再走（伤害已经变成了治疗）。
   * 深度限制与免疫窗口同理：转化结算途中产生的伤害可以被再转化，但不能无限套。
   */
  if (
    st.damageRedirect != null &&
    st.redirectDepth < 2 &&
    attacker != null &&
    victim === other(attacker)
  ) {
    st.redirectDepth += 1;
    let converted = false;
    try {
      converted = await st.damageRedirect(attacker, victim, x, opts);
    } finally {
      st.redirectDepth -= 1;
    }
    if (converted) {
      return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
    }
  }

  /*
   * ⑥·5 免疫窗口（"受到伤害才能发动，免疫该伤害"）。
   *
   * 放在护甲之前：玩家看到的是"将要吃多少伤害"，用护甲垫掉再免疫等于浪费。
   * 由 Engine 装上的回调负责问人、付费、结算（combat 不认识 Engine）。
   * 返回 true = 这一手取消，后面的护甲/生命都不再走。
   */
  if (st.interceptDamage != null && st.interceptDepth < 2) {
    st.interceptDepth += 1;
    let canceled = false;
    try {
      canceled = await st.interceptDamage(victim, x, opts, attacker);
    } finally {
      st.interceptDepth -= 1;
    }
    if (canceled) {
      return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
    }
  }

  // ⑦ 护甲：破甲直接跳过；【吾主在此】让自己所有伤害获得破甲
  let absorbed = 0;
  const pierce = opts.pierce || (attacker != null && hasOnField(st, attacker, '吾主在此'));
  if (!pierce && ps.armor > 0) {
    absorbed = Math.min(ps.armor, x);
    ps.armor -= absorbed;
    x -= absorbed;
  }

  // ⑧ 生命
  if (x > 0) {
    ps.hp -= x;
    // 统计：本回合受伤 / 造成伤害（痛觉残留·其人之道·狂潮 读它）
    ps.stats.dmgTaken += x;
    st.turnDmgTaken[victim] += x;
    if (attacker != null) st.p[attacker].stats.dmgDealt += x;
    st.say(`${src}P${victim} 受到 ${x} 点${kindLabel(opts.kind)}伤害${absorbed ? `（护甲吸收 ${absorbed}）` : ''} → ${ps.hp} HP`);
    // 【莫邪】"对方生命降低时，恢复自己等量生命并增加等量上限"
    // （2026-12-02 补齐 —— 之前整张卡除面板和余烬外全是白板）
    const moyeHolder = victim === 0 ? 1 : 0;
    if (hasOnField(st, moyeHolder, '莫邪')) {
      st.p[moyeHolder].maxHp += x;
      const healed = healPlayer(st, moyeHolder, x);
      st.say(
        `【莫邪】对方生命降低 ${x} → 持有者生命上限 +${x}，恢复 ${healed} 点生命`,
      );
    }
  } else {
    st.say(`${src}P${victim} 的护甲完全吸收了 ${absorbed} 点伤害`);
  }

  /*
   * 【毒风冲灾宝杵】"每次造成伤害，除外对手牌堆底部、墓地顶部、手牌左侧各一张牌"。
   * 三个位置都是"有序区域的端点"：牌堆底 = 数组尾，墓地顶 = 数组尾（后进在上），
   * 手牌左 = 数组头（手牌按 order 排，见 R-20）。
   */
  if (attacker != null && x > 0 && hasOnField(st, attacker, '毒风冲灾宝杵')) {
    const deck = ps.deck;
    const grave = ps.grave;
    const hand = ps.hand;
    const picks: CardId[] = [];
    if (deck.length > 0) picks.push(deck[deck.length - 1]);
    if (grave.length > 0) picks.push(grave[grave.length - 1]);
    if (hand.length > 0) picks.push(hand[0]);
    for (const c of picks) {
      if (st.cards[c].zone === 'deck' || st.cards[c].zone === 'grave' || st.cards[c].zone === 'hand') {
        st.toBanished(c);
      }
    }
    st.say(`【毒风冲灾宝杵】除外对方 ${picks.length} 张牌（牌堆底/墓地顶/手牌左）`);
  }

  // 巫毒娃娃：受到 ≥6 的伤害必须弃一张手牌
  if (raw >= 6 && st.statusesOf(victim).some((c) => st.name(c) === '巫毒娃娃') && ps.hand.length > 0) {
    const picked = await io.askPick(victim, {
      title: '巫毒娃娃：弃置一张手牌',
      cards: [...ps.hand],
      labels: ps.hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? ps.hand[0];
    st.toGrave(c);
    st.say(`巫毒娃娃：P${victim} 弃置了【${st.name(c)}】`);
  }

  // 【狂潮】"每造成 7 点伤害，恢复 1 点灵能"（按实际造成的伤害累计）
  if (attacker != null && x > 0 && hasOnField(st, attacker, '狂潮')) {
    st.p[attacker].dmgForMana += x;
    while (st.p[attacker].dmgForMana >= 7) {
      st.p[attacker].dmgForMana -= 7;
      st.gainEnergy(attacker, 1);
      st.say(`【狂潮】累计造成 7 点伤害 → P${attacker} 恢复 1 点灵能`);
    }
  }

  // 【竹取】"每次造成、受到伤害为自己增加 1 点易伤。每累计获得 3 点易伤
  // 必须将一张手牌送去墓地"（累计记在卡实例 counter 上，跨回合不清）
  if (x > 0) {
    for (const who of [attacker, victim] as (PlayerId | null)[]) {
      if (who == null) continue;
      const zhuqu = st.fieldFind(who, '竹取');
      if (zhuqu == null) continue;
      st.grantVuln(who, 1, '竹取');
      st.cards[zhuqu].counter += 1;
      while (st.cards[zhuqu].counter >= 3) {
        st.cards[zhuqu].counter -= 3;
        const hand = [...st.p[who].hand];
        if (hand.length === 0) {
          st.say('【竹取】累计满 3 点易伤，但没有手牌可弃');
          break;
        }
        const picked = await io.askPick(who, {
          title: '【竹取】累计获得 3 点易伤：必须送一张手牌去墓地',
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? hand[0];
        st.say(`【竹取】送【${st.name(c)}】去墓地`);
        st.toGrave(c);
      }
    }
  }

  /*
   * 英雄技能：受到伤害之后（怀柔 / 十离）。
   * 放在扣血与统计之后、`fatal` 事件之前 —— 怀柔要读"这次受了多少"，
   * 十离要读牌堆顶，两者都得等这一击落地。
   */
  if (x > 0 && st.afterHeroDamage != null) {
    await st.afterHeroDamage(victim, x, opts.kind, attacker);
  }

  const lethal = ps.hp <= 0;
  if (lethal) st.gameOver = victim === 0 ? 1 : 0;
  // 事件总线：共鸣与余烬共听。 damage 在致命之前发 ——
  // 否则生死簿的余烬永远等不到"致命伤害"（那时游戏已经结束了）。
  if (x > 0) {
    // `by` 是"造成伤害时"这个时点的主角（打人的一方）；victim 是"受到伤害时"的
    st.fire('damage', {
      actor: victim,
      detail: { amount: x, victim, kind: opts.kind, by: attacker ?? undefined },
    });
  }
  if (lethal && x > 0) st.fire('fatal', { actor: victim, detail: { amount: x, victim, by: attacker ?? undefined } });
  return { dealt: x, absorbed, destroyed: false, lethal };
}

// ---------------------------------------------------------------- 宝具管线

async function dealToEquip(
  st: GameState,
  _io: EngineIO,
  card: CardId,
  raw: number,
  opts: DamageOpts,
  attacker: PlayerId | null,
): Promise<DamageResult> {
  const inst = st.cards[card];
  const owner = inst.controller;
  const ps = st.p[owner];

  /*
   * 防御性断言：武器不该走到这里。
   *
   * 攻击目标（rules.attackTargets）与法术目标（effects.damageTargets）
   * 都已经排除了武器，所以正常流程命中不到。
   *
   * 留这段是为了"吵醒"：如果哪天新卡写了"对武器造成伤害"，
   * 应当先去裁决规则，而不是让它悄悄掉进宝具管线按伤害扣耐久。
   */
  if (st.sub(card) === '武器') {
    st.say(`⚠【${st.name(card)}】是武器，不参与伤害结算（耐久只在宣告攻击时 -1）`);
    return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
  }

  /*
   * ⑥·5 免疫窗口（宝具管线）：【福星】这类"受到攻击时免疫"的宝具，
   * 护主迫使对手攻击宝具，免疫必须在这里发生，否则永无触发机会。
   */
  if (opts.kind === 'attack' && st.interceptEquipDamage != null) {
    const canceled = await st.interceptEquipDamage(owner, card, raw, opts, attacker);
    if (canceled) {
      return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };
    }
  }

  /*
   * 腐蚀（R-05 / 武器关键词）：命中宝具不需要打空耐久，直接破坏。
   * 之前 `corrode` 只活在 DamageOpts 类型里，没有任何分支读它 ——
   * 于是所有带腐蚀的武器等于没写这半句（2026-10-20 补上）。
   */
  if (opts.corrode) {
    st.say(`腐蚀：【${st.name(card)}】被破坏（跳过耐久结算）`);
    st.toGrave(card);
    return { dealt: raw, absorbed: 0, destroyed: true, lethal: false };
  }

  let x = raw;

  // 英雄·白起【浴血】：每损失 10 点生命，法术伤害 +1（与卡牌法术强度同一层加算）
  const heroSp = attacker != null ? heroSpellBonus(st, attacker) : 0;
  const totalSp = attacker != null ? st.p[attacker].spellPower + heroSp : 0;
  if (opts.kind === 'spell' && attacker != null && totalSp !== 0) {
    x += totalSp;
    st.say(
      `法术强度 +${totalSp}（P${attacker}${heroSp !== 0 ? `，含浴血 +${heroSp}` : ''}）→ ${x}`,
    );
  }
  // 【聚能法杖】累积：命中宝具的卡牌伤害同样消费（与英雄管线一致）
  if (opts.kind === 'spell' && attacker != null && st.p[attacker].cardDmgBonus > 0) {
    const b = st.p[attacker].cardDmgBonus;
    st.p[attacker].cardDmgBonus = 0;
    x += b;
    st.say(`【聚能法杖】累积消费：卡牌伤害 +${b} → ${x}`);
  }
  // 【分光对影仪】命中宝具的卡牌伤害同样计入首次/第二次（与英雄管线共用计数）
  if (opts.kind === 'spell' && attacker != null) {
    const fg = fenGuangMod(st, attacker);
    if (fg !== 0) {
      x += fg;
      st.say(`【分光对影仪】${fg > 0 ? '首次卡牌伤害' : '第二次法术伤害'} ${fg > 0 ? '+' : ''}${fg} → ${x}`);
    }
  }
  if (ps.dmgReduction) x = ceilInt(x * 0.5);
  x = Math.floor(x);
  if (x <= 0) return { dealt: 0, absorbed: 0, destroyed: false, lethal: false };

  // 9.2b：宝具**没有护甲**，直接扣耐久
  const before = inst.dur;
  inst.dur -= x;
  const overflow = Math.max(0, -inst.dur);
  if (inst.dur < 0) inst.dur = 0;

  st.say(`【${st.name(card)}】耐久 ${before} → ${inst.dur}（受到 ${x} 点伤害）`);

  let destroyed = false;
  if (inst.dur <= 0) {
    destroyed = true;
    st.say(`【${st.name(card)}】被破坏`);
    st.toGrave(card);
  }

  // 贯通：溢出 ×2 打英雄，只对宝具（R-05 / Q-A）
  if (opts.trample && overflow > 0 && attacker != null) {
    const back = overflow * 2;
    st.say(`贯通：${overflow} 点溢出 ×2 = ${back} 点打到 P${owner}`);
    await dealToHero(st, _io, owner, back, { ...opts, trample: false }, attacker);
  }

  return { dealt: x, absorbed: 0, destroyed, lethal: false };
}

// ---------------------------------------------------------------- 治疗

export function healPlayer(st: GameState, p: PlayerId, amount: number, src?: CardId): number {
  const ps = st.p[p];
  if (ps.noHeal) {
    st.say(`P${p} 无法恢复生命（巫毒娃娃）`);
    return 0;
  }
  // 妙道化生石：所有治疗效果 +1，溢出上限的部分转为等量护甲（"所有"= 双方）
  const stone = hasOnField(st, 0, '妙道化生石') || hasOnField(st, 1, '妙道化生石');
  const amt = stone ? amount + 1 : amount;
  const before = ps.hp;
  ps.hp = Math.min(ps.maxHp, ps.hp + amt);
  const real = ps.hp - before;
  const over = amt - real;
  if (real > 0) {
    st.say(`P${p} 恢复 ${real} 点生命 → ${ps.hp} HP`);
    // 本回合受到的治疗记账（【底牌】虚假生命的存亡判定读它）
    if (ps.healTakenTurn !== st.turn) {
      ps.healTakenTurn = st.turn;
      ps.healTakenAmount = 0;
    }
    ps.healTakenAmount += real;
  }
  if (stone && over > 0) {
    grantArmor(st, p, over);
    st.say(`【妙道化生石】溢出 ${over} 点治疗转为护甲`);
  }
  /*
   * 共鸣：发生了治疗（【损魂烧命】听"对方恢复至满血"）。
   * `src` 记下"这次治疗是哪张牌给的" —— 触发式响应【蕴宝瓶】靠它认出
   * 自己额外恢复的那 3 点，否则会自己叫醒自己、无限循环。
   */
  st.fire('heal', { actor: p, detail: { amount: real, src } });
  return real;
}

/** 12 临时护甲（天佑）：直接加护甲，离场时由 onLeave 收回 */
export function grantArmor(st: GameState, p: PlayerId, amount: number): void {
  st.p[p].armor += amount;
  st.say(`P${p} 获得 ${amount} 点护甲 → ${st.p[p].armor}`);
}

function kindLabel(k: DmgKind): string {
  return k === 'attack' ? '攻击' : k === 'spell' ? '法术' : '状态';
}
