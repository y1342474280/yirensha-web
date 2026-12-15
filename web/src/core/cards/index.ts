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

import { bingChanDuXi } from './pilot/bingchanduxi';
import { chuiLian } from './pilot/chuilian';
import { diWuZhu } from './pilot/diwuzhu';
import { fenChaLuKou } from './pilot/fenchalukou';
import { fouJiTaiLai } from './pilot/foujitailai';
import { fuGuangLveYing } from './pilot/fuguanglveying';
import { fuHuoXiangYi } from './pilot/fuhuoxiangyi';
import { fuYunChangLong } from './pilot/fuyunchanglong';
import { jianXiangAi } from './pilot/jianxiangai';
import { jingTiaoXiXuan } from './pilot/jingtiaoxixuan';
import { kaiWuChanZhang } from './pilot/kaiwuchanzhang';
import { kuiZeng } from './pilot/kuizeng';
import { kuRongYiMuShenGuang } from './pilot/kurongyimushenguang';
import { liuYunSuoYin } from './pilot/liuyunsuoyin';
import { qingLeiLuo } from './pilot/qingleiluo';
import { qiongBingDuMo } from './pilot/qiongbingdumo';
import { shengFang } from './pilot/shengfang';
import { shangXinQiHua } from './pilot/shangxinqihua';
import { suiRenTongShen } from './pilot/suirementongshen';
import { tiCui } from './pilot/ticui';
import { tiaoZhuYou } from './pilot/tiaozhuyou';
import { tiGu } from './pilot/tigu';
import { tongXin } from './pilot/tongxin';
import { wanLiTiaoYiTianLingGen } from './pilot/wanlitiaoyitianlinggen';
import { wuWei } from './pilot/wuwei';
import { wuCongYu } from './pilot/wucongyu';
import { wuMingJian } from './pilot/wumingjian';
import { xianXueGeMing } from './pilot/xianxuegeming';
import { xingChenQiYuan } from './pilot/xingchenqiyuan';
import { xingYun } from './pilot/xingyun';
import { yiShouWeiGong } from './pilot/yishouweigong';
import { yiShunFenXinHeChongTian } from './pilot/yishunfenxinhechongtian';
import { yinXueJian } from './pilot/yinxuejian';
import { zhengShiLiangYiDiGuanYuan } from './pilot/zhengshiliangyidiguanyuan';
import { zhuanZhuGe } from './pilot/zhuanzhuge';

/** 已迁移为模块的卡（P1 试点 + 第一批 + 第三批） */
export const CARD_MODULES: readonly CardModule[] = [
  xingYun,
  xingChenQiYuan,
  yinXueJian,
  shangXinQiHua,
  wuWei,
  // 第一批（只挂 main）
  xianXueGeMing,
  qiongBingDuMo,
  jingTiaoXiXuan,
  liuYunSuoYin,
  fuYunChangLong,
  fuHuoXiangYi,
  jianXiangAi,
  tiCui,
  shengFang,
  wanLiTiaoYiTianLingGen,
  bingChanDuXi,
  chuiLian,
  kaiWuChanZhang,
  zhuanZhuGe,
  fouJiTaiLai,
  // 第三批（只挂 main，含 preDeclaredDamage）
  tongXin,
  fenChaLuKou,
  diWuZhu,
  zhengShiLiangYiDiGuanYuan,
  wuMingJian,
  tiaoZhuYou,
  suiRenTongShen,
  fuGuangLveYing,
  qingLeiLuo,
  tiGu,
  wuCongYu,
  yiShouWeiGong,
  kuiZeng,
  yiShunFenXinHeChongTian,
  kuRongYiMuShenGuang,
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
