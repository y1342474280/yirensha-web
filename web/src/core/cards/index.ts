/**
 * 卡模块聚合注册表（自动汇总，别在这里写卡）。
 *
 * 旧注册表（EFFECTS/ACTIVES/TRIGGERS/PREVENTS/RESONANCE/EMBER/
 * REQUIREMENTS/TIMING）各自 `{ ...旧表, ...本文件对应的 MODULE_* }`，
 * 就完成了"模块优先"的适配。新增一张试点卡 = 加一个文件 + 在
 * `CARD_MODULES` 里登记一行。
 */

import type { ActiveDef, EffectFn, PreventDef, TriggerDef } from '../effects';
import type { EmberDef } from '../ember';
import type { ResonDef } from '../resonance';
import type { Requirement } from '../requires';
import type { Timing } from '../timing';
import type { CardModule } from './spec';

import { shangXinQiHua } from './pilot/shangxinqihua';
import { wuWei } from './pilot/wuwei';
import { xingChenQiYuan } from './pilot/xingchenqiyuan';
import { xingYun } from './pilot/xingyun';
import { yinXueJian } from './pilot/yinxuejian';

/** 已迁移为模块的卡（P1 试点的全部范围） */
export const CARD_MODULES: readonly CardModule[] = [
  xingYun,
  xingChenQiYuan,
  yinXueJian,
  shangXinQiHua,
  wuWei,
];

export const CARD_MODULE_NAMES: ReadonlySet<string> = new Set(CARD_MODULES.map((m) => m.name));

export function findCardModule(name: string): CardModule | undefined {
  return CARD_MODULES.find((m) => m.name === name);
}

// ---------------------------------------------------------------- 汇总表

export const MODULE_EFFECTS: Record<string, EffectFn> = {};
export const MODULE_ACTIVES: Record<string, ActiveDef> = {};
export const MODULE_TRIGGERS: Record<string, TriggerDef> = {};
export const MODULE_PREVENTS: Record<string, PreventDef> = {};
export const MODULE_RESONANCE: Record<string, ResonDef> = {};
export const MODULE_EMBERS: Record<string, EmberDef> = {};
export const MODULE_REQUIREMENTS: Record<string, Requirement> = {};
export const MODULE_TIMING: Record<string, Timing> = {};

for (const m of CARD_MODULES) {
  if (m.main) MODULE_EFFECTS[m.name] = m.main.run;
  if (m.resonance) MODULE_RESONANCE[m.name] = m.resonance;
  if (m.ember) MODULE_EMBERS[m.name] = m.ember;
  if (m.requirement) MODULE_REQUIREMENTS[m.name] = m.requirement;
  if (m.timing) {
    if (m.timing.profile) MODULE_TIMING[m.name] = m.timing.profile;
    if (m.timing.active) MODULE_ACTIVES[m.name] = m.timing.active;
    if (m.timing.trigger) MODULE_TRIGGERS[m.name] = m.timing.trigger;
    if (m.timing.prevent) MODULE_PREVENTS[m.name] = m.timing.prevent;
  }
}
