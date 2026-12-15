#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 PSD 模板提取卡牌生成所需图层资产（卡框/数值徽章/勾玉/卡牌标识/文字样式）。

用法: python extract_psd_assets.py
输出: assets-src/cards/template/<资产名>.png + manifest.json（bbox + 文字颜色）

⚠ psd-tools 要点（踩过坑，勿改回）:
  1) 不能用 layer.topil() 提取——本 PSD 部分大图层会解出条纹伪影，必须走 composite()；
  2) Group.bbox 有缓存（lyr._bbox），动态切换可见性后必须清缓存，否则整组被跳过；
  3) 每次渲染前必须把所有图层重新隐藏——否则之前点亮的卡框会垫在底下造成混色
     （曾导致"墨染变暗红/红框压幻境框"）。
"""
import json
import os
import numpy as np
from PIL import Image
from psd_tools import PSDImage
from psd_tools.composite import composite

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PSD = os.path.join(ROOT, 'assets-src', 'psd', '百闻牌DIY模板整合（更新战力、乏力标识）BY 鹿倉暦.psd')
OUT = os.path.join(ROOT, 'assets-src', 'cards', 'template')
os.makedirs(OUT, exist_ok=True)

psd = PSDImage.open(PSD)

def walk(layer):
    yield layer
    if layer.is_group():
        for ch in layer:
            yield from walk(ch)

ALL = list(walk(psd))

def hide_all():
    for lyr in ALL:
        if lyr != psd and hasattr(lyr, '_record'):
            try:
                lyr._record.flags.visible = False
            except AttributeError:
                pass

def clear_bbox_cache():
    for lyr in ALL:
        if hasattr(lyr, '_bbox'):
            lyr._bbox = None

hide_all()

def top_group(name):
    for lyr in psd:
        if lyr.name == name:
            return lyr
    raise KeyError(name)

def find_in(group, name):
    for lyr in group:
        if lyr.name == name:
            return lyr
    raise KeyError('%s / %s' % (group.name, name))

def show_chain(*layers):
    """点亮目标层及其全部祖先。"""
    for lyr in layers:
        lyr._record.flags.visible = True
        p = lyr.parent
        while p is not None:
            try:
                p._record.flags.visible = True
            except AttributeError:
                pass
            p = p.parent

def render(bbox=None):
    clear_bbox_cache()
    r = composite(psd, force=True)
    c, s, a = r
    c = np.squeeze(np.array(c, dtype=np.float32))
    s = np.squeeze(np.array(s, dtype=np.float32))
    if c.ndim == 2:
        c = np.repeat(c[:, :, None], 3, axis=2)
    if c.shape[2] == 4:
        c = c[:, :, :3]
    safe = np.maximum(s, 1e-6)[..., None]
    rgb = np.clip(c / safe, 0, 1)
    img = Image.fromarray((np.dstack([rgb, s]) * 255).astype(np.uint8))
    if bbox:
        x0, y0, x1, y1 = bbox
        x0 = max(0, min(int(x0), psd.width - 1))
        y0 = max(0, min(int(y0), psd.height - 1))
        x1 = max(x0 + 1, min(int(x1), psd.width))
        y1 = max(y0 + 1, min(int(y1), psd.height))
        img = img.crop((x0, y0, x1, y1))
    return img

manifest = {}

def save(key, lyr, img):
    img.save(os.path.join(OUT, key + '.png'))
    manifest[key] = {'bbox': list(lyr.bbox) if lyr is not None else None}
    print('saved', key, img.size)

def extract_single(target):
    """隔离渲染单个图层/组：先全部隐藏，再点亮目标链。"""
    hide_all()
    show_chain(target)
    return target

# ---------- 卡框 4 种（外形映射定案，逐一隔离提取） ----------
frames = [
    ('frame_法术_基础', '卡框-法术', '基础'),
    ('frame_幻境_琉璃光境', '卡框-幻境', '琉璃光境'),
    ('frame_战斗_百炼', '卡框-战斗', '百炼'),
    ('frame_战斗_墨染', '卡框-战斗', '墨染'),
]
for key, gname, cname in frames:
    g = top_group(gname)
    lyr = extract_single(find_in(g, cname))
    save(key, lyr, render(lyr.bbox))

# ---------- 数值徽章（隐藏组内文字层和 +/- 号，数值由生成器绘制） ----------
NUM_BBOX = {
    '法术-数值': (67, 540, 368, 617),
    '幻境-数值': (297, 550, 365, 610),
    '战斗-数值': (67, 537, 362, 615),
    '基础/形态-数值': (67, 540, 368, 617),
}
for gname in ['法术-数值', '幻境-数值', '战斗-数值', '基础/形态-数值']:
    g = top_group(gname)
    hide_all()
    show_chain(g)
    for lyr in walk(g):
        if lyr.kind == 'type' or lyr.name in ('加号', '减号'):
            lyr._record.flags.visible = False
    key = 'num_' + gname.replace('/', '_')
    bbox = NUM_BBOX[gname]
    save(key, None, render(bbox))
    manifest[key]['bbox'] = list(bbox)

# ---------- 勾玉（等阶标识：一阶=一勾玉…） ----------
g = top_group('勾玉')
for name in ['勾玉-底框', '底框-觉醒', '一勾玉', '二勾玉', '三勾玉']:
    lyr = extract_single(find_in(g, name))
    save('gouyu_' + name, lyr, render(lyr.bbox))

# ---------- 卡牌标识图标（备用，生成器暂未上卡面） ----------
g = top_group('卡牌标识（如需使用自行调整尺寸）')
for lyr in g:
    extract_single(lyr)
    save('mark_' + lyr.name, lyr, render(lyr.bbox))

# ---------- 配套文字样式：每组文字组在其对应卡框上渲染并逐层采样 ----------
# 文字层在画布上的锚定 bbox（来自 PSD 文字层记录）
TEXT_BOXES = {
    '卡名': (170, 408, 262, 452),
    '词缀': (180, 448, 252, 478),
    '描述': (180, 478, 252, 505),
    '横幅': (170, 588, 262, 612),   # 名称-式神 / 式神-战斗 等底部横幅
}
FRAME_PAIR = {
    '基础': ('卡框-基础/形态', '基础'),
    '百炼': ('卡框-战斗', '百炼'),
    '琉璃光境': ('卡框-幻境', '琉璃光境'),
    '墨染': ('卡框-战斗', '墨染'),
}
text_colors = {}
for sname, tname in [('基础', '文字-基础'), ('百炼', '文字-百炼'),
                     ('琉璃光境', '文字-琉璃光境'), ('墨染', '文字-墨染')]:
    fg, fc = FRAME_PAIR[sname]
    hide_all()
    show_chain(find_in(top_group(fg), fc))
    tg = top_group(tname)
    for lyr in walk(tg):
        lyr._record.flags.visible = True
    img = render(None)
    arr = np.array(img)
    res = {}
    for tname2, (x0, y0, x1, y1) in TEXT_BOXES.items():
        sub = arr[y0:y1, x0:x1]
        m = sub[:, :, 3] > 160
        if m.sum() < 10:
            res[tname2] = None
            continue
        px = sub[:, :, :3][m].astype(np.float32)
        # 文字色 = 该区域中与背景对比最大的聚类：取暗端/亮端里占比更像"字"的一端
        lum = px.mean(axis=1)
        lo = np.percentile(lum, 10)
        hi = np.percentile(lum, 90)
        # 深底浅字时文字在亮端，浅底深字时在暗端；取端点像素中位数
        dark_med = np.median(px[lum <= lo], axis=0)
        light_med = np.median(px[lum >= hi], axis=0)
        # 依据卡框面板亮度判断该端是否为文字：先取区域整体中位亮度做背景参考
        bg_lum = np.median(lum)
        text_med = light_med if abs(np.median(light_med) - bg_lum) >= abs(np.median(dark_med) - bg_lum) else dark_med
        res[tname2] = '#%02X%02X%02X' % tuple(text_med.astype(int))
    text_colors[sname] = res
    print('text style', sname, res)

manifest['text_colors'] = text_colors

with open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8') as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
print('done ->', OUT)
