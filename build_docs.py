# -*- coding: utf-8 -*-
"""从 KAPAI(2).xlsx 生成 规则书 / 词条与解释 / 英雄 三个 Markdown 文档，并同步卡表 CSV。"""
import zipfile, re, csv, shutil, datetime
import xml.etree.ElementTree as ET

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
SRC = "KAPAI(2).xlsx"
TODAY = "2026-10-19"

def load(path):
    z = zipfile.ZipFile(path)
    sst = ["".join(t.text or "" for t in si.iter(NS+"t"))
           for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(NS+"si")]
    def rows(p):
        o = {}
        for row in ET.fromstring(z.read(p)).iter(NS+"row"):
            d = {}
            for c in row.findall(NS+"c"):
                col = re.match(r"[A-Z]+", c.get("r")).group()
                t, v, isel = c.get("t"), c.find(NS+"v"), c.find(NS+"is")
                if t == "s" and v is not None: val = sst[int(v.text)]
                elif isel is not None: val = "".join(x.text or "" for x in isel.iter(NS+"t"))
                else: val = v.text if v is not None else ""
                if val and val.strip(): d[col] = val
            if d: o[int(row.get("r"))] = d
        return o
    return z, rows

def polish(lines):
    """标题前保证空行，折叠多余空行。"""
    out = []
    for ln in lines:
        if ln.startswith("#") and out and out[-1].strip() != "":
            out.append("")
        out.append(ln)
    txt = "\n".join(out)
    return re.sub(r"\n{3,}", "\n\n", txt)

z, rows = load(SRC)
R = rows("xl/worksheets/sheet1.xml")
T = rows("xl/worksheets/sheet2.xml")
H = rows("xl/worksheets/sheet3.xml")
C = rows("xl/worksheets/sheet4.xml")

# ---------- 1. 补 毒风冲灾宝杵 耐久 = 12 ----------
s4 = z.read("xl/worksheets/sheet4.xml").decode("utf-8")
sst4 = ["".join(t.text or "" for t in si.iter(NS+"t"))
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(NS+"si")]
ROW = re.compile(r'<row\b[^>]*?(?:/>|>.*?</row>)', re.S)
found = False
for tag in ROW.findall(s4):
    m = re.search(r'<c r="A(\d+)"[^>]*t="s"[^>]*><v>(\d+)</v>', tag)
    if not m or sst4[int(m.group(2))] != "毒风冲灾宝杵":
        continue
    rn = m.group(1)
    newcell = f'<c r="B{rn}" s="16" t="inlineStr"><is><t xml:space="preserve">12</t></is></c>'
    for pat in (re.compile(r'<c r="B%s"[^>]*/>' % rn),
                re.compile(r'<c r="B%s"[^>]*>.*?</c>' % rn, re.S)):
        mm = pat.search(tag)
        if mm:
            s4 = s4.replace(tag, tag.replace(mm.group(0), newcell), 1)
            found = True
            break
print("补耐久 12:", found)

# ---------- 2. 写回 xlsx ----------
with zipfile.ZipFile("_t.xlsx","w",zipfile.ZIP_DEFLATED) as zo:
    for it in z.infolist():
        zo.writestr(it, s4.encode("utf-8") if it.filename=="xl/worksheets/sheet4.xml" else z.read(it.filename))
z.close(); shutil.move("_t.xlsx", SRC)

# 重新载入，确保 CSV 反映最新写入
z, rows = load(SRC)
C = rows("xl/worksheets/sheet4.xml")

def cell(d, k): return (d.get(k) or "").strip()
cards = []
for r, d in sorted(C.items()):
    if r == 1 or not cell(d, "A"): continue
    cards.append(dict(name=cell(d,"A").strip('"'), type=cell(d,"C"), sub=cell(d,"D"),
                      tier=cell(d,"E"), num=cell(d,"B"), text=cell(d,"F")))
with open("卡表_结构化.csv","w",newline="",encoding="utf-8-sig") as f:
    w = csv.DictWriter(f, fieldnames=["name","type","sub","tier","num","text"])
    w.writeheader()
    for c in cards: w.writerow({k:c[k] for k in ["name","type","sub","tier","num","text"]})
print("CSV:", len(cards), "张")

# ---------- 3. 规则书 / Wiki 为手写文档，不在此生成 ----------

# ---------- 4. 词条与解释 ----------
def block_after(kw):
    """取以 kw 开头的标题行之后的连续 (A,B) 行，遇空行停止。"""
    ks = sorted(T)
    i = next(r for r in ks if (T[r].get("A") or "").startswith(kw))
    out = []
    for r in ks:
        if r <= i: continue
        d = T.get(r, {})
        a = (d.get("A") or "").strip()
        if not a: break
        if a in ("词条名称", "字段"): continue
        out.append((a, (d.get("B") or "").strip()))
    return out

def find_row(kw):
    return next(r for r in sorted(T) if (T[r].get("A") or "").startswith(kw))

def term_table(items, head1="词条", head2="释义"):
    out = [f"| {head1} | {head2} |", "|---|---|"]
    for a, b in items:
        out.append(f"| **{a}** | {b} |")
    return out

md = []
md.append("---")
md.append("title: 异人杀 · 词条与解释")
md.append("doc_type: 规则词条")
md.append("version: 2.1")
md.append(f"updated: {TODAY}")
md.append("source: KAPAI(2).xlsx › 基本词条与规则")
md.append("term_count: 22")
md.append("related: [游戏规则书.md, 英雄.md, 卡表_结构化.csv]")
md.append("---")
md.append("")
md.append("# 异人杀 · 词条与解释")
md.append("")
md.append("> 关键词的**唯一定义来源**。卡面文本中出现但未解释的词，先查这里。")
md.append("")
md.append("## 目录")
md.append("")
md.append("- [基础资源与区域](#基础资源与区域)")
md.append("- [卡牌类型与分类](#卡牌类型与分类)")
md.append("- [高阶词条解释](#高阶词条解释)")
md.append("- [卡牌效果词条](#卡牌效果词条)")
md.append("- [补充定义](#补充定义)")
md.append("- [数值字段说明](#数值字段说明)")
md.append("- [通用运算约定](#通用运算约定)")
md.append("- [备注](#备注)")
md.append("")

# 基础资源与区域
md.append("## 基础资源与区域"); md.append("")
md += term_table([(T[r]["A"], T[r]["B"]) for r in (3,4,5)])
md.append("")
# 卡牌类型
md.append("## 卡牌类型与分类"); md.append("")
md.append("- **法术卡**")
md.append(f"  - {T[9]['B']}")
md.append(f"  - {T[10]['B']}")
md.append(f"  - {T[11]['B']}")
md.append(f"- **状态卡**：{T[12]['B']}")
md.append("- **装备卡**")
md.append(f"  - {T[13]['B']}")
md.append(f"  - {T[14]['B']}")
md.append("")
# 高阶
md.append("## 高阶词条解释"); md.append("")
md += term_table([(T[18]["A"], T[18]["B"]), (T[19]["A"], T[19]["B"])])
md.append("")
# 卡牌效果词条
md.append("## 卡牌效果词条"); md.append("")
items = []
for r in range(22, 44):
    if r in T and "A" in T[r] and "B" in T[r]:
        a, b = T[r]["A"], T[r]["B"]
        if a == "辎重":
            b = "手牌上限 -2。（完整定义见「高阶词条解释 · 辎重」）"
        items.append((a, b))
md += term_table(items)
md.append("")
md.append(f"共 {len(items)} 条。")
md.append("")
# 补充定义
md.append("## 补充定义"); md.append("")
md.append("> v2.1 新增除外/护甲/免疫；v2.2 新增弹回/法术强度/封印。均为原表缺失或仅口头约定的机制。")
md.append("")
md += term_table(block_after("补充定义"))
md.append("")
# 数值字段
md.append("## 数值字段说明"); md.append("")
md.append("卡表 `数值` 列的含义随主类变化：")
md.append("")
md += term_table(block_after("数值字段说明"), "字段", "含义")
md.append("")
# 备注
md.append("## 备注"); md.append("")
md.append(f"> {T[find_row('备注')]['B']}")
md.append("")
md.append("## 通用运算约定"); md.append("")
md.append(f"- {T[45]['A']}")
md.append(f"- {T[46]['A']}")
md.append("")
md.append("---")
md.append("")
md.append("## 文档说明")
md.append("")
md.append("- 本文件由 `KAPAI(2).xlsx › 基本词条与规则` 自动导出，请以 xlsx 为唯一事实来源。")
md.append("- 「辎重」在原表中重复出现两次，此处以「高阶词条解释」为完整定义，效果词条表中改为指向该条。")
md.append("")
open("词条与解释.md","w",encoding="utf-8").write(polish(md))

# ---------- 5. 英雄 ----------
heroes = []
for r, d in sorted(H.items()):
    if r == 1 or not cell(d, "A"): continue
    heroes.append(dict(name=cell(d,"A"), title=cell(d,"B"), stat=cell(d,"C"),
                       diff=cell(d,"D"), tags=cell(d,"E").replace("，", "、"),
                       skills=cell(d,"F"), note=cell(d,"G")))
md = []
md.append("---")
md.append("title: 异人杀 · 英雄")
md.append("doc_type: 英雄资料")
md.append("version: 2.1")
md.append(f"updated: {TODAY}")
md.append("hero_count: %d" % len(heroes))
md.append("source: KAPAI(2).xlsx › 英雄牌")
md.append("related: [游戏规则书.md, 词条与解释.md, 卡表_结构化.csv]")
md.append("---")
md.append("")
md.append("# 异人杀 · 英雄")
md.append("")
md.append(f"> 共 **{len(heroes)} 名**可选英雄。「攻/血」为初始面板（攻击力/生命上限），难度为 1-5 星。")
md.append("")
md.append("## 一览")
md.append("")
md.append("| 英雄 | 称号 | 攻/血 | 难度 | 标签 |")
md.append("|---|---|---|---|---|")
for h in heroes:
    md.append(f"| {h['name']} | {h['title']} | {h['stat']} | {h['diff']} | {h['tags']} |")
md.append("")
md.append("## 技能索引")
md.append("")
for h in heroes:
    names = []
    for line in h["skills"].split("\n"):
        if "：" in line: names.append(line.split("：",1)[0].strip())
    md.append(f"- **{h['name']}**（{h['title']}）：{'、'.join(names)}")
md.append("")
md.append("---")
md.append("")
for h in heroes:
    md.append(f"## {h['name']} · {h['title']}"); md.append("")
    md.append(f"**攻/血** {h['stat']} · **难度** {h['diff']} · **标签** {h['tags']}")
    md.append("")
    md.append("### 技能"); md.append("")
    for line in h["skills"].split("\n"):
        line = line.strip()
        if not line: continue
        if "：" in line:
            a, b = line.split("：", 1)
            md.append(f"- **{a.strip()}**：{b.strip()}")
        else:
            md.append(f"- {line}")
    md.append("")
    if h["note"]:
        md.append("### 点评"); md.append("")
        md.append(h["note"].strip())
        md.append("")
    md.append("---")
    md.append("")
md.append("## 文档说明")
md.append("")
md.append("- 本文件由 `KAPAI(2).xlsx › 英雄牌` 自动导出，请以 xlsx 为唯一事实来源。")
md.append("- 英雄技能中引用的卡名，可在 `卡表_结构化.csv` 中按 `name` 检索。")
md.append("")
open("英雄.md","w",encoding="utf-8").write(polish(md))

print("生成: 词条与解释.md / 英雄.md / 卡表_结构化.csv（规则书与 Wiki 为手写，不覆盖）")
