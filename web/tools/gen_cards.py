# -*- coding: utf-8 -*-
"""从 卡表_结构化.csv 生成 data/cards.ts。只做数据转换，不含规则。"""
import csv, io, json, re, os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SRC = os.path.join(ROOT, 'docs', 'data', '卡表_结构化.csv')
DST = os.path.join(ROOT, 'web', 'data', 'cards.ts')

TIER = {"一阶": 1, "二阶": 2, "三阶": 3}

# 关键词词表（用于自动打标，仅作检索/高亮，不影响规则）
KWS = ["瞬发", "压轴", "聚神", "圆满", "连击", "回响", "共鸣", "余烬",
       "迅捷", "护主", "不破", "帷幕", "禁制", "破甲", "贯通", "腐蚀",
       "占卜", "运势", "召唤"]

rows = []
with io.open(SRC, encoding="utf-8-sig", newline="") as f:
    for r in csv.DictReader(f):
        name = (r.get("name") or "").strip()
        if not name:
            continue
        text = (r.get("text") or "").strip().replace("\r\n", "\n")
        tier_raw = (r.get("tier") or "").strip()
        tier = TIER.get(tier_raw, 0)
        num_raw = (r.get("num") or "").strip()
        # num 可能是 "3" 也可能是 "3/2"（攻击力/耐久）
        atk = None
        dur = None
        num = None
        if num_raw:
            parts = [p.strip() for p in num_raw.replace("／", "/").split("/")]
            try:
                if len(parts) == 2:
                    atk = int(parts[0]) if parts[0] else None
                    dur = int(parts[1]) if parts[1] else None
                else:
                    num = int(parts[0]) if parts[0] else None
            except ValueError:
                num = None
        kws = [k for k in KWS if k in text]
        card_type = (r.get("type") or "").strip()
        # 装备/宝具的单个数字是耐久；状态的单个数字是持续回合；法术的是效果量
        if dur is None and num is not None and card_type in ("装备", "状态"):
            dur = num
        rows.append({
            "name": name,
            "type": (r.get("type") or "").strip(),
            "sub": (r.get("sub") or "").strip(),
            "tier": tier,
            "num": num,
            "atk": atk,
            "dur": dur,
            "kw": kws,
            "text": text,
        })

# 去重（同名卡只保留第一条）
seen = set()
uniq = []
dups = []
for r in rows:
    if r["name"] in seen:
        dups.append(r["name"])
        continue
    seen.add(r["name"])
    uniq.append(r["name"] and r)

lines = []
lines.append("// 由 tools/gen_cards.py 自动生成，请勿手改。")
lines.append("// 源文件：卡表_结构化.csv（%d 张）" % len(uniq))
lines.append("")
lines.append("export interface CardDef {")
lines.append("  id: number;")
lines.append("  name: string;")
lines.append("  type: string;   // 法术 / 装备 / 状态")
lines.append("  sub: string;    // 吟唱 / 速攻 / 反制 / 武器 / 宝具 ...")
lines.append("  tier: number;   // 1-3")
lines.append("  num: number | null;   // 卡面数值（伤害/回复/护甲等）")
lines.append("  atk: number | null;   // 武器/宝具攻击力")
lines.append("  dur: number | null;   // 耐久 / 持续回合")
lines.append("  kw: string[];")
lines.append("  text: string;")
lines.append("}")
lines.append("")
lines.append("export const CARDS: CardDef[] = [")
for i, r in enumerate(uniq):
    lines.append("  { id: %d, name: %s, type: %s, sub: %s, tier: %d, num: %s, atk: %s, dur: %s, kw: %s, text: %s }," % (
        i,
        json.dumps(r["name"], ensure_ascii=False),
        json.dumps(r["type"], ensure_ascii=False),
        json.dumps(r["sub"], ensure_ascii=False),
        r["tier"],
        "null" if r["num"] is None else r["num"],
        "null" if r["atk"] is None else r["atk"],
        "null" if r["dur"] is None else r["dur"],
        json.dumps(r["kw"], ensure_ascii=False),
        json.dumps(r["text"], ensure_ascii=False),
    ))
lines.append("];")
lines.append("")
lines.append("export const BY_NAME: Record<string, CardDef> = {};")
lines.append("for (const c of CARDS) BY_NAME[c.name] = c;")
lines.append("")
lines.append("export function defOf(name: string): CardDef | undefined { return BY_NAME[name]; }")

os.makedirs(os.path.dirname(DST), exist_ok=True)
with io.open(DST, "w", encoding="utf-8", newline="\n") as f:
    f.write("\n".join(lines))

print("生成 %d 张卡" % len(uniq))
if dups:
    print("重复卡名 %d 个: %s" % (len(dups), ", ".join(dups[:10])))
from collections import Counter
print("等阶分布:", dict(Counter(r["tier"] for r in uniq)))
print("类型分布:", dict(Counter(r["type"] for r in uniq)))
print("副类型分布:", dict(Counter(r["sub"] for r in uniq)))
