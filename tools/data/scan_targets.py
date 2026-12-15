# -*- coding: utf-8 -*-
"""扫描卡表中"需要指定对象才能发动"的卡。

判定方式：在**同一分句**内同时出现
  ① 动词（选择/指定/破坏/除外/加入/返回/弃置/交换/获得/取）
  ② 区域词（场上/墓地/手牌/牌堆/牌河/装备/状态）
  ③ 数量词（一张/两张/三张/最多/任意张）

只满足 ①③ 但没区域词的，标为 low（可能是"抽一张牌"这类自指，需人工判读）。
输出：目标依赖.csv
"""
import csv, io, re, os
from collections import Counter

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SRC = os.path.join(ROOT, 'docs', 'data', '卡表_结构化.csv')
DST = os.path.join(ROOT, 'docs', 'data', '目标依赖.csv')

VERBS = "选择|指定|选定|破坏|除外|加入|返回|弃置|交换|获得|取"
ZONES = "场上|墓地|手牌|牌堆|牌河|装备区|状态区|装备牌|状态牌|武器|宝具"
QUANTS = "一张|两张|三张|四张|1张|2张|3张|4张|最多|任意数量|任意张"

CLAUSE_SPLIT = re.compile(r"[。；;，,]")
HAS_VERB = re.compile(VERBS)
HAS_ZONE = re.compile(ZONES)
HAS_QUANT = re.compile(QUANTS)
LOOSE = re.compile(r"(?:%s)[^。；;，,]{0,12}(?:%s)" % (VERBS, QUANTS))

def clauses_of(text):
    """找出同时含 动词 + 区域 + 数量 的分句（顺序无关）"""
    out = []
    for c in CLAUSE_SPLIT.split(text):
        if HAS_VERB.search(c) and HAS_ZONE.search(c) and HAS_QUANT.search(c):
            out.append(c)
    return out

ZONE_MAP = [
    ("墓地", ["墓地"]),
    ("牌堆", ["牌堆", "卡组", "牌组"]),
    ("牌河", ["牌河"]),
    ("手牌", ["手牌"]),
    ("场上", ["场上", "装备区", "状态区", "装备牌", "状态牌", "武器", "宝具"]),
]

def zones_in(s):
    out = []
    for name, kws in ZONE_MAP:
        if any(k in s for k in kws):
            out.append(name)
    return out

def filter_in(s):
    if "状态牌" in s or "状态" in s:
        return "状态"
    if "装备牌" in s or "武器" in s or "宝具" in s or "装备" in s:
        return "装备"
    return "任意"

rows = []
with io.open(SRC, encoding="utf-8-sig", newline="") as f:
    for r in csv.DictReader(f):
        name = (r.get("name") or "").strip()
        text = (r.get("text") or "").strip()
        if not name:
            continue
        clauses = clauses_of(text)
        conf = ""
        doms = []
        if clauses:
            conf = "high"
            for c in clauses:
                doms.extend(zones_in(c))
        elif LOOSE.search(text):
            conf = "low"
            doms = zones_in(text)
        if not conf:
            continue

        rows.append({
            "name": name,
            "type": (r.get("type") or "").strip(),
            "sub": (r.get("sub") or "").strip(),
            "tier": (r.get("tier") or "").strip(),
            "confidence": conf,
            "domains": "/".join(sorted(set(doms))) if doms else "未标明",
            "filter": filter_in(clauses[0]) if clauses else filter_in(text),
            "clause": clauses[0][:40] if clauses else "",
            "text": text,
        })

with io.open(DST, "w", encoding="utf-8-sig", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["name", "type", "sub", "tier", "confidence", "domains", "filter", "clause", "text"])
    w.writeheader()
    for r in rows:
        w.writerow(r)

hi = [r for r in rows if r["confidence"] == "high"]
print("需要指定对象的卡：%d 张（high %d / low %d）" % (len(rows), len(hi), len(rows) - len(hi)))
print("\nhigh 置信度按目标区域：")
for k, v in Counter(r["domains"] for r in hi).most_common():
    print("  %-12s %d" % (k, v))
print("\nhigh 置信度按筛选类型：")
for k, v in Counter(r["filter"] for r in hi).most_common():
    print("  %-6s %d" % (k, v))
print("\n--- high 置信度清单 ---")
for r in hi:
    print("  [%s] %s/%s %s → %s/%s" % (r["name"], r["type"], r["sub"], r["tier"], r["domains"], r["filter"]))
