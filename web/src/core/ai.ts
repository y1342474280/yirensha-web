/**
 * 单人模式的标准策略。
 *
 * 输入只有发给 AI 的掩码 GameState 与定向提问上下文。策略不访问完整会话状态，
 * 也不修改引擎；所有动作仍由 GameSession 校验。评分是可解释的启发式，不是随机答案。
 */
import type { GameState } from './state';
import type { CardId, PlayerId, Target } from './types';
import type { AskKind, AnswerValue } from '../net/protocol';
import type {
  ChoiceCtx,
  PickCtx,
  ResponseCtx,
  ResonCtx,
  ScryCtx,
  TargetCtx,
} from './io';
import { attackTargets, canPlay, canUseActive, costOf, freeResonanceCards, freeEmberCards } from './rules';
import { heroActives } from './heroSkills';
import { heroAttackFree, heroAtkBonus } from './heroMods';
import { ACTIVES } from './effects';
import type { IntentAction } from '../net/protocol';

export interface AIIntent {
  action: IntentAction;
  card?: CardId;
  skill?: string;
  label: string;
  score: number;
}

const OTHER = (p: PlayerId): PlayerId => (p === 0 ? 1 : 0);
const norm = (s: string): string => s.replace(/\s+/g, '');

function textValue(text: string): number {
  const t = norm(text);
  let v = 0;
  if (/斩杀|造成.*(?:6|7|8|9|10|12|15).*伤害/.test(t)) v += 24;
  if (/摧毁|破坏|消灭|放逐|除外/.test(t)) v += 15;
  if (/抽.*(?:2|3|4|5).*牌|摸.*(?:2|3|4|5).*牌/.test(t)) v += 13;
  if (/抽.*牌|摸.*牌|引渡|取回|从牌河.*加入手牌/.test(t)) v += 8;
  if (/回复|恢复.*(?:4|5|6|8|10|12).*生命|获得.*护甲/.test(t)) v += 9;
  if (/攻击力.*\+|获得.*攻击|武器|装备/.test(t)) v += 5;
  if (/升阶|提升.*等阶|等阶.*\+/.test(t)) v += 8;
  if (/反制|无效|免疫|庇护|闪避|防止/.test(t)) v += 10;
  if (/眩晕|跳过|不能攻击|无法攻击|冻结|沉默|封印/.test(t)) v += 9;
  if (/召唤|衍生物|场攻/.test(t)) v += 6;
  if (/弃置|弃掉|丢弃/.test(t)) v -= 7;
  if (/失去.*生命|受到.*伤害|支付.*生命/.test(t)) v -= 5;
  if (/随机/.test(t)) v -= 2;
  return v;
}

export class StandardAI {
  readonly me: PlayerId;
  /** 本回合已尝试且没有成功改变区域/次数的主动动作，避免取消目标后立即重试。 */
  private tried = new Set<string>();
  private turn = -1;
  private lastAttackCount = -1;
  private lastHand = new Map<CardId, string>();
  private publicHealth: [number, number] = [40, 40];
  private handCount: [number, number] = [0, 0];
  private ownHealth = 40;
  private ownMaxHealth = 40;
  private ownNoHeal = false;
  private view: GameState | null = null;
  private publicAttack = 0;
  private rngState: number;

  constructor(seed = 1, me: PlayerId = 1) {
    this.me = me;
    this.rngState = seed >>> 0 || 1;
  }

  private jitter(): number {
    this.rngState ^= this.rngState << 13;
    this.rngState ^= this.rngState >>> 17;
    this.rngState ^= this.rngState << 5;
    return ((this.rngState >>> 0) / 4294967296 - 0.5) * 0.8;
  }

  /** 自己的明牌可使用掩码中的公开卡面文本；对手隐藏实例 defId<0，不反查身份。 */
  private pickValue(card: CardId, label: string | undefined): number {
    let text = label ?? '';
    const inst = this.view?.cards[card];
    if (inst && inst.defId >= 0 && this.view) text += ` ${this.view.def(card).text}`;
    return textValue(text) + this.jitter();
  }

  noteState(st: GameState): void {
    this.view = st;
    this.publicHealth = [
      st.p[0].hp + st.p[0].armor,
      st.p[1].hp + st.p[1].armor,
    ];
    this.handCount = [st.p[0].hand.length, st.p[1].hand.length];
    this.ownHealth = st.p[this.me].hp;
    this.ownMaxHealth = st.p[this.me].maxHp;
    this.ownNoHeal = st.p[this.me].noHeal;
    const weapon = st.weaponOf(this.me);
    this.publicAttack = st.p[this.me].baseAtk + heroAtkBonus(st, this.me) + (weapon ? st.cards[weapon].atk : 0);
    if (st.turn !== this.turn || st.active !== this.me) {
      this.turn = st.turn;
      this.tried.clear();
    }
    const hand = new Map<CardId, string>();
    for (const c of st.p[this.me].hand) hand.set(c, st.name(c));
    // 牌离开手牌后，针对旧实例的失败记录自然失效；同 ID 不会跨区域复用。
    for (const [id, name] of this.lastHand) {
      if (hand.get(id) !== name) this.tried.delete(`play:${id}`);
    }
    this.lastHand = hand;
    const attacks = st.p[this.me].attacksUsed;
    if (attacks !== this.lastAttackCount) {
      for (const key of [...this.tried]) if (key.startsWith('attack:')) this.tried.delete(key);
      this.lastAttackCount = attacks;
    }
  }

  private lethalDamage(st: GameState): number {
    const p = st.p[this.me];
    const w = st.weaponOf(this.me);
    // 与玩家面板一致：基础 + 英雄被动攻击加成 + 武器。
    return p.baseAtk + heroAtkBonus(st, this.me) + (w ? st.cards[w].atk : 0);
  }

  private heroLethal(st: GameState): boolean {
    const opp = st.p[OTHER(this.me)];
    const damage = this.lethalDamage(st);
    return damage > 0 && damage >= opp.hp + opp.armor;
  }

  /** 只用自己可见的公开状态估算法术能否斩杀；未知护盾/免疫不做乐观假设。 */
  private spellCanLethal(player: PlayerId, rawDamage: number): boolean {
    const st = this.view;
    if (!st || player === this.me || rawDamage <= 0) return false;
    const ps = st.p[player];
    if (ps.immuneSpell || ps.immuneNext || ps.immuneTurn === st.turn) return false;
    let damage = rawDamage + Math.max(0, ps.vuln);
    if (ps.takeSpellHalf) damage = Math.ceil(damage * 0.5);
    if (ps.dmgReduction) damage = Math.ceil(damage * 0.5);
    damage = Math.floor(damage);
    return damage >= ps.hp + ps.armor;
  }

  plan(st: GameState): AIIntent | null {
    this.noteState(st);
    if (st.gameOver != null || st.active !== this.me || st.phase !== 'play' || st.chain.length > 0) return null;
    // 纯查询只读 P1 自己的区域；不接收会话 Engine，也不触碰完整隐藏状态。
    const free = { resonance: freeResonanceCards(st, this.me), ember: freeEmberCards(st, this.me) };
    const me = st.p[this.me];
    const opp = st.p[OTHER(this.me)];
    const oppWeapon = st.weaponOf(OTHER(this.me));
    const danger = opp.baseAtk + (oppWeapon ? st.cards[oppWeapon].atk : 0);
    const lethal = this.heroLethal(st);

    const candidates: AIIntent[] = [];

    // 1) 能斩杀时，攻击优先于其他不直接增加斩杀的动作。
    const attack = this.attackIntent(st, lethal ? 1000 : 0);
    if (attack) candidates.push(attack);

    // 2) 英雄主动技通常是持续资源或直接收益，费用允许时优先使用。
    for (const skill of heroActives(st, this.me)) {
      if (!skill.ok || this.tried.has(`hero:${skill.name}`)) continue;
      const score = 42 + textValue(`${skill.name} ${skill.desc}`) + (me.hp <= 12 ? 8 : 0);
      candidates.push({ action: 'hero', skill: skill.name, label: `英雄技·${skill.name}`, score });
    }

    // 3) 场上启动式主动技（含爵制这类状态；不只武器/宝具）。
    for (const id of me.field) {
      if (ACTIVES[st.name(id)] == null && !(st.cards[id].fused ?? []).some((n) => ACTIVES[n] != null)) continue;
      const activeDef = ACTIVES[st.name(id)] ?? (st.cards[id].fused ?? []).map((n) => ACTIVES[n]).find(Boolean);
      if (this.tried.has(`active:${id}`) && !activeDef?.repeatable) continue;
      const chk = canUseActive(st, this.me, id);
      if (!chk.ok) continue;
      const name = st.name(id);
      candidates.push({ action: 'active', card: id, label: `发动 ${name}`, score: 38 + textValue(st.def(id).text) });
    }

    // 4) 无条件共鸣 / 余烬：可能是续航或解场，但会永久消耗墓地/牌河资源。
    for (const card of free.resonance) {
      if (this.tried.has(`resonance:${card}`)) continue;
      const name = st.name(card);
      candidates.push({ action: 'resonance', card, label: `共鸣·${name}`, score: 34 + textValue(st.def(card).text) });
    }
    for (const card of free.ember) {
      if (this.tried.has(`ember:${card}`)) continue;
      const name = st.name(card);
      candidates.push({ action: 'ember', card, label: `余烬·${name}`, score: 33 + textValue(st.def(card).text) });
    }

    // 5) 手牌：去除/防守/续航优先，其次装备与法术。
    for (const id of me.hand) {
      if (this.tried.has(`play:${id}`)) continue;
      const chk = canPlay(st, this.me, id);
      if (!chk.ok) continue;
      const name = st.name(id);
      const cat = st.category(id);
      const cost = costOf(st, this.me, id).cost;
      const text = st.def(id).text;
      let score = 30 + textValue(`${name} ${text}`) - cost * 1.8 + this.jitter();
      if (cat === 'equip') score += 10;
      if (cat === 'status') score += 4;
      if (/反制|无效|免疫|护|防止/.test(text) && opp.energy >= 2) score += 8;
      if (me.hp <= 12 && /回复|护甲|免疫|防止/.test(text)) score += 24;
      if (opp.hp <= this.lethalDamage(st) + 3 && /伤害|斩杀|攻击/.test(text)) score += 30;
      if (me.hand.length <= 3 && /抽|引渡|取回/.test(text)) score += 12;
      if (danger >= me.hp && /破坏|摧毁|封印|无法攻击|免疫/.test(text)) score += 20;
      if (name === '净化' || /当作【净化】/.test(text)) {
        const statuses = (p: PlayerId) => st.p[p].field.filter((c) => st.category(c) === 'status');
        const enemyStatuses = statuses(OTHER(this.me));
        const ownStatuses = statuses(this.me);
        const ownDebuffs = ownStatuses.filter((c) => this.statusIsHarmful(st, c));
        const ownBuffs = ownStatuses.filter((c) => !this.statusIsHarmful(st, c));
        const missingHp = Math.max(0, me.maxHp - me.hp);
        const heal = me.noHeal ? 0 : Math.min(4, missingHp);
        // 敌方常驻状态 dur=0 不等于无威胁；净化的主要价值是去除。
        if (enemyStatuses.length === 0 && ownDebuffs.length === 0 &&
            (heal < 3 || ownBuffs.length > 0)) continue;
        if (enemyStatuses.length > 0) score += 12;
        else if (ownDebuffs.length > 0) score += 7;
        else score -= 12;
      }
      // 没有明确收益且需要弃牌/失血的牌不要为了打光费用而打出。
      if (score < 20 && /弃置|失去.*生命/.test(text)) continue;
      candidates.push({ action: 'play', card: id, label: `打出 ${name}`, score });
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (!best) {
      // 能攻击但费用不足时，结束回合；不反复尝试非法攻击。
      return { action: 'endTurn', label: '结束回合', score: -1000 };
    }
    // 若攻击不是斩杀且仍有高价值动作，先出牌；否则攻击。
    if (best.action === 'attack' && !lethal) {
      const setup = candidates.find((c) => c.action !== 'attack' && c.score >= 42);
      if (setup) return setup;
    }
    return best;
  }

  private attackIntent(st: GameState, bonus: number): AIIntent | null {
    const me = st.p[this.me];
    const weapon = st.weaponOf(this.me);
    const extraLimit = me.attackLimitBonus + (st.fieldHas(this.me, '狂暴') ? 1 : 0);
    const limit = (weapon != null && st.fusionSources(weapon).includes('细风扶柳剑') ? 2 : 1) + extraLimit;
    if (this.tried.has('attack:hero') && this.tried.has('attack:equip')) return null;
    if (me.attacksUsed >= limit) return null;
    const swiftWeapon = weapon != null && this.weaponIsSwift(st, weapon);
    if (me.energy < 1 && !me.swiftCharge && !swiftWeapon && !heroAttackFree(st, this.me)) return null;
    const { targets } = attackTargets(st, this.me);
    let best: Target | null = null;
    let bestScore = -Infinity;
    for (const target of targets) {
      const key = target.kind === 'hero' ? 'attack:hero' : `attack:${target.card}`;
      if (this.tried.has(key)) continue;
      let score = 55 + bonus + this.jitter();
      if (target.kind === 'hero') {
        score += Math.min(30, this.lethalDamage(st) * 2);
        if (st.p[OTHER(this.me)].hp + st.p[OTHER(this.me)].armor <= this.lethalDamage(st)) score += 500;
      } else {
        const c = st.cards[target.card];
        const text = st.def(target.card).text;
        score += 18 + textValue(text) + Math.min(16, c.dur * 2);
        // 能一击拆掉关键宝具时优先处理。
        if (this.lethalDamage(st) >= c.dur) score += 16;
      }
      if (score > bestScore) {
        bestScore = score;
        best = target;
      }
    }
    if (!best) return null;
    return {
      action: 'attack',
      label: best.kind === 'hero' ? '攻击英雄' : `攻击宝具 ${st.name(best.card)}`,
      score: bestScore,
    };
  }

  markTried(intent: AIIntent): void {
    if (intent.action === 'play') this.tried.add(`play:${intent.card}`);
    else if (intent.action === 'active') this.tried.add(`active:${intent.card}`);
    else if (intent.action === 'resonance') this.tried.add(`resonance:${intent.card}`);
    else if (intent.action === 'ember') this.tried.add(`ember:${intent.card}`);
    else if (intent.action === 'hero') this.tried.add(`hero:${intent.skill}`);
    else if (intent.action === 'attack') {
      // 具体攻击目标由随后的 target 提问决定；先暂停攻击规划，等状态/次数刷新。
      this.tried.add('attack:hero');
      this.tried.add('attack:equip');
    }
  }

  answer(kind: AskKind, ctx: unknown): AnswerValue {
    switch (kind) {
      case 'choice':
        return this.choice(ctx as ChoiceCtx);
      case 'target':
        return this.target(ctx as TargetCtx);
      case 'pick':
        return this.pick(ctx as PickCtx);
      case 'response':
        return this.response(ctx as ResponseCtx);
      case 'resonance':
        return this.resonance(ctx as ResonCtx);
      case 'scry':
        return this.scry(ctx as ScryCtx);
      default:
        return null;
    }
  }

  private choice(ctx: ChoiceCtx): number {
    const options = ctx.options ?? [];
    if (options.length === 0) return 0;
    // 采音①：若可用手牌不足 2 张，发动后必然受到 5 点生命损失；直接跳过。
    // 足够 2 张时，后续 pick 会放满，避免“只放 1 张”的隐性惩罚。
    if (ctx.title.includes('【采音】') && ctx.title.includes('替换牌堆底')) {
      const n = Number(ctx.title.match(/(\d+)\s*张牌/)?.[1] ?? 0);
      if (Math.min(n, this.handCount[this.me]) < 2) {
        const skip = options.findIndex((text) => /跳过|不发动|取消/.test(text));
        if (skip >= 0) return skip;
      }
    }
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < options.length; i++) {
      const text = `${options[i]} ${ctx.hints?.[i] ?? ''}`;
      let score = textValue(text) + this.jitter();
      // 升阶：优先补最低阶，其次当前策略需要的类别；不能升的项通常已被移除。
      if (/升阶/.test(ctx.title)) {
        if (/法术/.test(text)) score += 5;
        if (/装备/.test(text)) score += 4;
        if (/状态/.test(text)) score += 3;
        if (/已满|不能|无法/.test(text)) score -= 50;
      }
      if (/取.*牌|引渡|牌河/.test(ctx.title) && /牌河/.test(text)) score += 6;
      if (/不|取消|放弃/.test(options[i]) && options.length > 1) score -= 12;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return best;
  }

  private target(ctx: TargetCtx): Target | null {
    if (!ctx.targets?.length) return ctx.optional ? null : ({ kind: 'hero', player: 0 } as Target);
    let best = ctx.targets[0];
    let bestScore = -Infinity;
    const helpful = /恢复|治疗|获得护甲|增益|强化|保护|庇护|复活/.test(ctx.title);
    const harmful = /破坏|摧毁|除外|消灭|伤害|弃置|沉默|封印|净化/.test(ctx.title);
    ctx.targets.forEach((t, i) => {
      const label = ctx.labels?.[i] ?? '';
      let score = textValue(label) + this.jitter();
      if (t.kind === 'hero') {
        const enemy = t.player === OTHER(this.me);
        score += enemy ? 18 : -8;
        if (helpful) score += enemy ? -120 : 100;
        if (harmful && !ctx.title.includes('攻击')) score += enemy ? 45 : -70;
        const hp = this.publicHealth[t.player];
        if (enemy && hp <= 6) score += 30;
        if (enemy && ctx.damage != null && this.spellCanLethal(t.player, ctx.damage)) {
          // 斩杀优先于拆宝具；不能只写“血量≤6”，否则装备去除分仍可能更高。
          score += 1000;
        }
        if (ctx.title.includes('攻击') && enemy) {
          if (this.publicAttack >= hp) score += 500;
          else score += Math.min(36, this.publicAttack * 3);
        }
      } else {
        const owner = this.view?.cards[t.card]?.zoneOwner;
        const mine = owner === this.me;
        score += 24 + textValue(label);
        if (helpful) score += mine ? 90 : -100;
        if (harmful) score += mine ? -90 : 70;
        if (/宝具|武器/.test(label)) score += 8;
        if (/耐久\s*([0-9]+)/.test(label)) {
          const dur = Number(label.match(/耐久\s*([0-9]+)/)?.[1] ?? 9);
          score += Math.max(0, 12 - dur * 2);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    });
    // 明确是负面效果且可以放弃时，不主动对自己或无关目标支付代价。
    if (ctx.optional && /失去|弃置|受到.*伤害|牺牲/.test(ctx.title) && bestScore < 12) return null;
    return best;
  }

  private pick(ctx: PickCtx): CardId[] {
    const cards = ctx.cards ?? [];
    if (!cards.length) return [];
    const min = Math.max(0, Math.min(cards.length, ctx.min ?? 0));
    const max = Math.max(min, Math.min(cards.length, ctx.max ?? cards.length));
    const title = ctx.title;

    // 袖里乾坤：配额按 P0/P1 归属分别计算，不能把聚神四张都选成同一方。
    if (ctx.zones) {
      const out: CardId[] = [];
      for (const q of [0, 1] as PlayerId[]) {
        const n = ctx.zones.quota[q] ?? 0;
        if (n <= 0) continue;
        const group = cards.filter((c) => {
          const owner = ctx.zones?.owners?.[c] ?? this.view?.cards[c]?.zoneOwner;
          return owner === q;
        });
        if (!group.length) continue;
        out.push(...this.pick({ ...ctx, cards: group, min: n, max: n, zones: undefined }));
      }
      return out;
    }

    // 霞羽客的提问把自己的牌“弃置”，但目的是治疗。满血/禁止治疗时没有收益，
    // 必须利用 optional 允许空数组的协议取消；残血时按治疗缺口控制数量。
    if (title.includes('【霞羽客】') && title.includes('恢复')) {
      if (this.ownNoHeal || this.ownHealth >= this.ownMaxHealth) return [];
      const need = this.ownMaxHealth - this.ownHealth;
      const ranked = cards
        .map((card, i) => ({
          card,
          tier: this.view?.effectiveTier(card) ?? 1,
          score: this.pickValue(card, ctx.labels?.[i]),
        }))
        .sort((a, b) => a.score - b.score || a.tier - b.tier);
      const chosen: CardId[] = [];
      let heal = 0;
      for (const item of ranked) {
        if (chosen.length >= max || (chosen.length >= min && heal >= need)) break;
        chosen.push(item.card);
        heal += item.tier * 2;
      }
      return chosen;
    }

    // 对敌方破坏/除外是收益，不是“自己的负面代价”。保密手牌的 label 相同，
    // 仍可合法盲选；公开牌按威胁/价值从高到低处理。
    const mentionsSelf = /自己|自身|我方/.test(title);
    const mentionsEnemy = /对方|对手/.test(title) ||
      title.includes('不可大意') || title.includes('慈航屠刀');
    const explicitBoth = mentionsSelf && mentionsEnemy;
    const outputEffect = title.includes('唤魂铃');
    const costVerb = /弃置|弃掉|舍弃|丢弃|牺牲|送去墓地|送入墓地|置入牌河|消耗|交出|交给对手|交给对方|除外/.test(title);
    const owners = cards.map((card) => this.view?.cards[card]?.zoneOwner);
    const known = owners.filter((owner): owner is PlayerId => owner != null);
    const hasOwnership = known.length === cards.length;
    const allMine = hasOwnership && known.every((owner) => owner === this.me);
    const allEnemy = hasOwnership && known.every((owner) => owner === OTHER(this.me));
    const destroyOrBanish = /破坏|除外/.test(title);
    const mixedRemoval = destroyOrBanish && known.some((owner) => owner === this.me) &&
      known.some((owner) => owner === OTHER(this.me));

    const ranked = cards
      .map((card, i) => {
        const base = this.pickValue(card, ctx.labels?.[i]);
        const owner = this.view?.cards[card]?.zoneOwner;
        const mine = owner === this.me;
        // 逐卡判断：交给对手/自己的除外/弃置等，只要候选属于自己就是代价。
        // 不能因标题出现“对手”就把我方手牌误判成敌方收益（共鸣·偷梁换柱）。
        const givesAway = /交给对手|交给对方|交出/.test(title);
        let selfCost = false;
        if (!outputEffect && !allEnemy && (costVerb || (destroyOrBanish && allMine))) {
          if (hasOwnership) {
            selfCost = (givesAway || explicitBoth || mentionsSelf || allMine) && mine;
          } else {
            // 合成/脱敏上下文没有归属时，按标题判断；纯“对方”池不是自我代价。
            selfCost = mentionsSelf || givesAway || !mentionsEnemy;
          }
        }
        const score = mixedRemoval && mine ? -base : base;
        const costly = selfCost || outputEffect;
        const view = this.view;
        const statusCard = view != null && view.cards[card]?.defId >= 0 && view.category(card) === 'status';
        // 状态去除：敌方状态与己方减益优先，己方增益是最后才愿意支付的损失。
        const removalRank = destroyOrBanish && /状态/.test(title) && statusCard && view != null
          ? (mine ? (this.statusIsHarmful(view, card) ? 1 : 2) : 0)
          : 3;
        return { card, score, base, selfCost, costly, mine, removalRank };
      })
      .sort((a, b) => {
        if (a.removalRank !== b.removalRank) return a.removalRank - b.removalRank;
        // 收益候选在前、代价候选在后；同组内收益选高价值，代价选低价值。
        if (a.costly !== b.costly) return a.costly ? 1 : -1;
        if (a.costly) return a.base - b.base;
        if (mixedRemoval && a.mine !== b.mine) return a.mine ? 1 : -1;
        if (mixedRemoval && a.mine && b.mine) return a.base - b.base;
        return b.score - a.score;
      });
    const negativeCost = ranked.every((item) => item.selfCost);
    const beneficialRemoval = destroyOrBanish && ranked.some((item) => !item.selfCost);

    // 采音的可用数量不是“任意 0~max”：只放 1 张会失去 5 生命，而放满 n 张
    // 可以直接取回 n 张。信息来自提问标题，不读取牌堆或完整英雄状态。
    if (title.includes('【采音】') && title.includes('放到牌堆底')) {
      if (max < 2) return [];
      return ranked.slice(0, max).map((item) => item.card);
    }

    let count = max;
    if (negativeCost && !beneficialRemoval) {
      // 强制弃置/牺牲必须满足下限；可取消的纯负面效果尽量不支付。
      count = min;
      if (ctx.optional && min === 0) return [];
    } else if (outputEffect || beneficialRemoval) {
      // 唤魂铃每多除外一张就多 2 点伤害；对敌方拆牌/除外也通常越多越好。
      // 若标题明确是“可选择”且没有任何正向文本，则只保留最低合法数量。
      if (ctx.optional && min === 0 && !/伤害|破坏|除外/.test(title)) count = 0;
      else count = Math.max(min, max);
    } else if (ctx.optional && min === 0) {
      // “是否选目标/选牌”类可选收益：只在最佳候选确有正收益时多选。
      count = ranked.filter((item) => item.score > 4).length;
      count = Math.min(max, Math.max(min, count));
    } else if (max > min) {
      // 正向数量选择通常随数量获得更多牌/灵能；保留明显差的装备并不划算。
      // 标题明确“最多 N 张”且每张有独立代价时，按正收益候选截取。
      const perCardCost = /每(?:张|件).*(?:失去|生命|灵能|弃置)/.test(title);
      if (perCardCost) {
        count = ranked.filter((item) => item.score > 4).length;
        count = Math.min(max, Math.max(min, count));
      }
    }
    return ranked.slice(0, count).map((item) => item.card);
  }

  private response(ctx: ResponseCtx): CardId | null {
    if (!ctx.options?.length) return null;
    let best: CardId | null = null;
    let bestScore = 6; // 没有明确收益时保留手牌/费用，不强行连锁。
    for (const o of ctx.options) {
      const score = textValue(`${o.name} ${o.hint}`) + (o.source === 'field' ? 3 : 0) + this.jitter();
      if (score > bestScore) {
        bestScore = score;
        best = o.card;
      }
    }
    return best;
  }

  private resonance(ctx: ResonCtx): boolean {
    const value = textValue(`${ctx.name} ${ctx.prompt} ${ctx.trigger}`);
    if (/失去|受到.*伤害|弃置|牺牲/.test(ctx.prompt) && value < 8) return false;
    return value > -6;
  }

  private scry(ctx: ScryCtx): { order: CardId[]; toBottom: CardId[] } {
    const ranked = (ctx.cards ?? [])
      .map((card, index) => ({
        card,
        score: textValue(ctx.labels?.[index] ?? '') + this.jitter(),
      }))
      .sort((a, b) => b.score - a.score);
    // 只把明确低收益的牌沉底，且严格遵守数量上限；order 与 toBottom 构成完整排列。
    const maxBottom = Math.max(0, Math.min(ctx.maxBottom ?? 0, ranked.length));
    const bottomCount = Math.min(maxBottom, ranked.filter((item) => item.score < 0).length);
    const toBottom = ranked.slice(-bottomCount).map((item) => item.card);
    const bottomSet = new Set(toBottom);
    const order = ranked.filter((item) => !bottomSet.has(item.card)).map((item) => item.card);
    return { order, toBottom };
  }

  /** 只根据自己可见卡面判断状态是否有害；未知/增益不会当成可随意拆除的目标。 */
  private statusIsHarmful(st: GameState, card: CardId): boolean {
    const inst = st.cards[card];
    if (!inst || inst.defId < 0) return false;
    return st.sub(card) === '减益' ||
      /负面|诅咒|中毒|流血|虚弱|眩晕|封印|不能|无法|跳过|失去/.test(st.def(card).text);
  }

  private weaponIsSwift(st: GameState, weapon: CardId): boolean {
    const name = st.name(weapon);
    if (name === '月下美人') return st.cards[weapon].moonPhase === 0;
    if (name === '干将' || name === '莫邪') return st.cards[weapon].equipTurn === st.turn;
    return st.hasKw(weapon, '迅捷');
  }
}
