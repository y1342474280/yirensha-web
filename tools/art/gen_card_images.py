#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""完整卡牌生成器：卡图 + 卡框模板（PSD 提取） + 数值/标识。

用法:
  python gen_card_images.py                 # 生成全部卡牌
  python gen_card_images.py --preview       # 每种类型生成 2 张样卡
  python gen_card_images.py --names 妙手空空,百辟刀
  python gen_card_images.py --only 法术      # 只生成某类型

外形映射（用户定案）:
  法术牌      卡框[法术]  颜色[基础]     文字[基础]
  状态牌      卡框[幻境]  颜色[琉璃光境] 文字[琉璃光境]
  装备·武器牌 卡框[战斗]  颜色[百炼]     文字[百炼]
  装备·宝具牌 卡框[战斗]  颜色[墨染]     文字[墨染]
  勾玉 = 等阶（一阶=一勾玉 … 三阶=三勾玉）
"""
import csv
import json
import os
import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter
from scipy import ndimage

BASE = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
CSV_PATH = os.path.join(BASE, 'docs', 'data', '卡表_结构化.csv')
ASSET_DIR = os.path.join(BASE, 'assets-src', 'cards', 'template')
ART_DIR = os.path.join(BASE, 'assets-src', 'cards', 'generated')
FONT_NAME = os.path.join(BASE, 'assets-src', 'fonts', '田氏颜体大字库（卡牌名字体）.ttf')
FONT_TEXT = os.path.join(BASE, 'assets-src', 'fonts', '方正北魏楷书（卡牌描述字体）.ttf')
OUT_DIR = os.path.join(BASE, 'assets-src', 'cards', 'rendered')

# 渲染倍率（用户 2026-12-04：1x 成品 356×616 在 2x 屏上发糊，改 2x）。
# 下面所有坐标/字号都按 1x 设计值书写，实际使用时乘以 S。
# 文字是矢量字体、卡图原画是 1254×1254，2x 后是真清晰；
# 卡框模板 PNG 只有 333×577，放大靠 LANCZOS，边框纹饰会偏软。
# 临时验证用 KAPAI_CARD_SCALE=1 覆盖。
S = int(os.environ.get('KAPAI_CARD_SCALE', '2'))

# 画布坐标（与 PSD 画布一致 709x663），最终裁到成品区域
CANVAS_W, CANVAS_H = 709 * S, 663 * S
CARD_CROP = tuple(v * S for v in (36, 18, 392, 634))   # 成品输出区域（含勾玉、数值）

# 数值文字颜色（徽章上）
C_NUM = '#FBFEE5'

# 模板配套文字样式颜色：从 卡牌资产/manifest.json 的 text_colors 读取
# 每种配色一套 {卡名, 词缀, 描述, 横幅}，词条高亮 = 词缀色

NAME_CENTER = (216 * S, 430 * S)
AFFIX_CENTER = (216 * S, 464 * S)
BANNER_CENTER = (216 * S, 599 * S)
DESC_RECT = tuple(v * S for v in (80, 478, 352, 576))       # 无数值徽章时（法术），避开底部边框
DESC_RECT_NUM = tuple(v * S for v in (95, 478, 337, 576))   # 底部有数值徽章与横幅，末行留在装饰线以上

# 行首禁排标点
NO_LEAD = '，。、；：！？」』）'

# 数值文字中心（自文字层 bbox 取得）
NUM_CENTER_ATK = (100 * S, 581 * S)     # 基础/形态 攻击
NUM_CENTER_BTL_ATK = (113 * S, 579 * S) # 战斗 攻击
NUM_CENTER_BTL_HP = (346 * S, 579 * S)  # 战斗 右徽章（护甲位 → 武器耐久/宝具血量）
NUM_CENTER_HJ = (331 * S, 582 * S)      # 幻境 数值

# 类型 → 资产（文字样式与卡框颜色同名配套）
STYLE = {
    '法术':        {'frame': 'frame_法术_基础',    'num': None,             'text': '基础',
                    'placeholder': ((150, 170, 205), (240, 240, 235))},
    '状态':        {'frame': 'frame_幻境_琉璃光境', 'num': 'num_幻境-数值',  'text': '琉璃光境',
                    'placeholder': ((60, 50, 115), (150, 125, 205))},
    ('装备', '武器'): {'frame': 'frame_战斗_百炼',  'num': 'num_战斗-数值',  'text': '百炼',
                    'placeholder': ((125, 30, 42), (205, 85, 70))},
    ('装备', '宝具'): {'frame': 'frame_战斗_墨染',  'num': 'num_战斗-数值',  'text': '墨染',
                    'placeholder': ((28, 26, 34), (95, 78, 52))},
}

TIER_GOUYU = {'一阶': '一勾玉', '二阶': '二勾玉', '三阶': '三勾玉'}
GOUYU_BASE = 'gouyu_勾玉-底框'

# 描述高亮词条
KEYWORDS = ['禁制', '聚神', '共鸣', '瞬发', '遗愿', '连击', '必杀', '强袭', '贯通', '迅捷',
            '警戒', '守护', '绝唱', '余烬', '追击', '衍生', '蓄力', '蚀印', '加护', '唯一',
            '终局', '威压', '连锁', '觉醒', '灵咒', '启程', '战意', '新月', '弦月', '满月',
            '腐蚀', '武装', '战技']

_manifest = None
def manifest():
    global _manifest
    if _manifest is None:
        with open(os.path.join(ASSET_DIR, 'manifest.json'), encoding='utf-8') as f:
            _manifest = json.load(f)
    return _manifest

def asset(key):
    """取模板图层：图按 S 放大（LANCZOS），bbox 同步乘 S。

    模板 PNG 是从 PSD 按 1x 导出的（卡框最大 333×577），2x 渲染时只能放大 ——
    边框纹饰会偏软。要真清晰需从 PSD 重新导出 2x 模板。
    """
    bbox = manifest()[key]['bbox']
    img = Image.open(os.path.join(ASSET_DIR, key + '.png')).convert('RGBA')
    if S != 1:
        img = img.resize((img.width * S, img.height * S), Image.LANCZOS)
    return img, tuple(v * S for v in bbox)

def style_of(row):
    t = row['type']
    if t == '装备':
        return STYLE[('装备', row['sub'])]
    return STYLE[t]

# ---------- 卡框镂空掩码 ----------
_hole_cache = {}
def frame_hole_mask(frame_key):
    """计算卡框内部镂空（卡图透出区域），返回 (mask ndarray, bbox)。

    掩码必须在 **1x 原图**上算，再按最近邻放大到 S 倍。
    若在 LANCZOS 放大后的图上算：细不透明线会被插值成半透明（alpha<10），
    原本分隔的两块透明区连成一片 —— 实测 frame_法术_基础 的镂空高度
    从 362 变成 550，卡图窗口被错误撑大，构图变窄。2026-12-04 踩过。
    """
    if frame_key in _hole_cache:
        return _hole_cache[frame_key]
    bbox = manifest()[frame_key]['bbox']
    raw = Image.open(os.path.join(ASSET_DIR, frame_key + '.png')).convert('RGBA')
    alpha = np.array(raw)[:, :, 3]
    transparent = alpha < 10
    labels, n = ndimage.label(transparent)
    border_labels = set(labels[0, :]) | set(labels[-1, :]) | set(labels[:, 0]) | set(labels[:, -1])
    border_labels.discard(0)
    outside = np.isin(labels, list(border_labels))
    hole = transparent & ~outside
    if S != 1:
        hole = np.array(
            Image.fromarray((hole * 255).astype(np.uint8)).resize(
                (raw.width * S, raw.height * S), Image.NEAREST
            )
        ) > 127
    _hole_cache[frame_key] = (hole, tuple(v * S for v in bbox))
    return _hole_cache[frame_key]

def cover_fit(art, w, h):
    sw, sh = art.size
    scale = max(w / sw, h / sh)
    nw, nh = max(w, int(sw * scale + 0.5)), max(h, int(sh * scale + 0.5))
    art = art.resize((nw, nh), Image.LANCZOS)
    x0 = (nw - w) // 2
    y0 = (nh - h) // 2
    return art.crop((x0, y0, x0 + w, y0 + h))

def placeholder_art(c1, c2, w, h):
    """色块占位：垂直渐变 + 柔光。"""
    arr = np.zeros((h, w, 3), dtype=np.float32)
    for i in range(3):
        arr[:, :, i] = np.linspace(c1[i], c2[i], h)[:, None]
    yy, xx = np.mgrid[0:h, 0:w]
    sheen = np.clip(1 - np.sqrt(((xx - w * 0.35) / w) ** 2 + ((yy - h * 0.3) / h) ** 2) * 1.6, 0, 1)
    arr += sheen[:, :, None] * 28
    img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), 'RGB')
    return img.convert('RGBA')

def load_art(name, style):
    path = os.path.join(ART_DIR, name + '.png')
    if os.path.exists(path):
        return Image.open(path).convert('RGBA'), False
    c1, c2 = style['placeholder']
    return placeholder_art(c1, c2, 400 * S, 560 * S), True

# ---------- 文本 ----------
_kw_font = None
def text_font(size, name=False):
    path = FONT_NAME if name else FONT_TEXT
    return ImageFont.truetype(path, size)

def draw_center(draw, xy, text, size, color, name=False, max_w=None, stroke=None):
    size = int(round(size * S))
    if max_w:
        max_w = max_w * S
        while size > 10 * S and draw.textlength(text, font=text_font(size, name)) > max_w:
            size -= 1
    draw.text(xy, text, font=text_font(size, name), fill=color, anchor='mm',
              stroke_width=S if stroke else 0, stroke_fill=stroke)

def wrap_line(draw, text, font, max_w):
    lines, cur, w = [], '', 0
    for ch in text:
        cw = draw.textlength(ch, font=font)
        if w + cw > max_w and cur:
            # 行首禁排：标点贴回上一行
            if ch in NO_LEAD:
                cur += ch
                lines.append(cur)
                cur, w = '', 0
                continue
            lines.append(cur)
            cur, w = ch, cw
        else:
            cur += ch
            w += cw
    if cur:
        lines.append(cur)
    return lines

def split_keywords(seg):
    """把片段按已知词条/引号切分成 (text, color) 序列。"""
    parts = []
    buf = ''
    i = 0
    while i < len(seg):
        # 「...」 或 '...' 整体高亮
        for q_open, q_close in (('「', '」'), ('\u2018', '\u2019')):
            if seg[i] == q_open:
                j = seg.find(q_close, i + 1)
                if j > 0:
                    if buf:
                        parts.append((buf, None)); buf = ''
                    parts.append((seg[i:j + 1], 'kw'))
                    i = j + 1
                    break
        else:
            matched = False
            rest = seg[i:]
            for kw in KEYWORDS:
                if rest.startswith(kw):
                    j = i + len(kw)
                    # 词缀型：词条后紧跟「：」才高亮（正文里的普通词不高亮）
                    if j < len(seg) and seg[j] in '：:':
                        if buf:
                            parts.append((buf, None)); buf = ''
                        parts.append((seg[i:j], 'kw'))
                        parts.append((seg[j], 'kw'))
                        i = j + 1
                        matched = True
                        break
            if not matched:
                buf += seg[i]
                i += 1
    if buf:
        parts.append((buf, None))
    return parts

ZONE_Y = 528 * S            # 该行中心低于此值时进入徽章行
NARROW_X = (152 * S, 286 * S)   # 徽章行使用的中间窄栏

def draw_desc(canvas, text, rect, c_desc, c_kw, zones=None):
    """描述绘制。zones: [(x0, x1)] 需要避开的徽章横向区域（仅当行进入其纵向范围时绕开）。"""
    x0, y0, x1, y1 = rect
    meas = ImageDraw.Draw(canvas)
    size, line_h = 17 * S, 23 * S
    while True:
        font = text_font(size)
        lines = _flow_wrap(meas, text, font, rect, line_h, zones)
        if len(lines) * line_h <= (y1 - y0) or size <= 9 * S:
            break
        size -= 1
        line_h = int(size * 1.35)
    y = y0 + line_h // 2
    draw = ImageDraw.Draw(canvas)
    for (line, lx0, lx1) in lines:
        parts = split_keywords(line)
        widths = [draw.textlength(t, font=font) for t, _ in parts]
        total = sum(widths)
        cx = (lx0 + lx1) / 2 - total / 2
        for (t, tag), w in zip(parts, widths):
            color = c_kw if tag == 'kw' else c_desc
            draw.text((cx, y), t, font=font, fill=color, anchor='lm')
            cx += w
        y += line_h

def _flow_wrap(meas, text, font, rect, line_h, zones):
    x0, y0, x1, y1 = rect
    lines = []
    y = y0
    for raw in text.split('\n'):
        buf = ''
        lx0, lx1 = _line_box(y, line_h, zones, x0, x1)
        for ch in raw:
            cw = meas.textlength(ch, font=font)
            if buf and meas.textlength(buf, font=font) + cw > (lx1 - lx0):
                if ch in NO_LEAD:
                    buf += ch
                    lines.append((buf, lx0, lx1))
                    buf = ''
                    y += line_h
                    lx0, lx1 = _line_box(y, line_h, zones, x0, x1)
                    continue
                lines.append((buf, lx0, lx1))
                buf = ch
                y += line_h
                lx0, lx1 = _line_box(y, line_h, zones, x0, x1)
            else:
                buf += ch
        if buf:
            lines.append((buf, lx0, lx1))
            y += line_h
    return lines

def _line_box(y, line_h, zones, x0, x1):
    if zones and (y + line_h / 2) >= ZONE_Y:
        return NARROW_X
    return (x0, x1)

# ---------- 数值 ----------
def draw_number(canvas, center, value, size=38):
    draw = ImageDraw.Draw(canvas)
    text = str(value)
    size = size * S
    while size > 20 * S and draw.textlength(text, font=text_font(size)) > 52 * S:
        size -= 2
    # 深色描边增强可读性
    draw.text(center, text, font=text_font(size), fill=C_NUM, anchor='mm',
              stroke_width=2 * S, stroke_fill=(40, 20, 25))

# ---------- 组装 ----------
def build_card(row):
    style = style_of(row)
    canvas = Image.new('RGBA', (CANVAS_W, CANVAS_H), (0, 0, 0, 0))

    # 1) 卡图（按卡框镂空实际大小取图，最大化保留原画面积）
    art, is_ph = load_art(row['name'], style)
    hole, fbbox = frame_hole_mask(style['frame'])
    fx0, fy0 = fbbox[0], fbbox[1]
    ys, xs = np.where(hole)
    ax0 = int(xs.min()) + fx0 - 2 * S
    ax1 = int(xs.max()) + fx0 + 3 * S
    ay0 = int(ys.min()) + fy0 - 2 * S
    ay1 = int(ys.max()) + fy0 + 3 * S
    art_fit = cover_fit(art, ax1 - ax0, ay1 - ay0)
    art_layer = Image.new('RGBA', canvas.size, (0, 0, 0, 0))
    art_layer.paste(art_fit, (ax0, ay0))
    hole_full = np.zeros((CANVAS_H, CANVAS_W), dtype=bool)
    hole_full[fy0:fy0 + hole.shape[0], fx0:fx0 + hole.shape[1]] = hole
    art_arr = np.array(art_layer)
    art_arr[~hole_full] = 0
    canvas.alpha_composite(Image.fromarray(art_arr))

    # 2) 卡框
    frame_img, fbbox = asset(style['frame'])
    canvas.alpha_composite(frame_img, (fbbox[0], fbbox[1]))

    draw = ImageDraw.Draw(canvas)

    # 3) 勾玉（等阶）
    base_img, bb = asset(GOUYU_BASE)
    canvas.alpha_composite(base_img, (bb[0], bb[1]))
    gy = TIER_GOUYU.get(row['tier'])
    if gy:
        gy_img, gb = asset('gouyu_' + gy)
        canvas.alpha_composite(gy_img, (gb[0], gb[1]))

    # 4) 数值徽章
    t, sub = row['type'], row['sub']
    num = (row['num'] or '').strip()
    if t == '装备':
        nimg, nb = asset(style['num'])
        if sub == '武器':
            # 左：攻击，右：耐久
            left = nimg.crop((0, 0, 140 * S - nb[0] + 7 * S, nimg.height))
            canvas.alpha_composite(left, (nb[0], nb[1]))
            right_x0 = 290 * S - nb[0]
            right = nimg.crop((right_x0, 0, nimg.width, nimg.height))
            canvas.alpha_composite(right, (nb[0] + right_x0, nb[1]))
            if '/' in num:
                atk, dur = num.split('/', 1)
            else:
                atk, dur = num, ''
            draw_number(canvas, NUM_CENTER_BTL_ATK, atk)
            if dur:
                draw_number(canvas, NUM_CENTER_BTL_HP, dur)
        else:
            # 宝具：仅右侧血量
            right_x0 = 290 * S - nb[0]
            right = nimg.crop((right_x0, 0, nimg.width, nimg.height))
            canvas.alpha_composite(right, (nb[0] + right_x0, nb[1]))
            draw_number(canvas, NUM_CENTER_BTL_HP, num)
    elif t == '状态':
        nimg, nb = asset(style['num'])
        canvas.alpha_composite(nimg, (nb[0], nb[1]))
        draw_number(canvas, NUM_CENTER_HJ, num)

    # 5) 文字（使用模板配套文字样式颜色）
    tc = manifest()['text_colors'][style['text']]
    c_name, c_affix = tc['卡名'], tc['词缀']
    c_banner, c_desc, c_kw = tc['横幅'], tc['描述'], tc['词缀']
    draw_center(draw, NAME_CENTER, row['name'], 29, c_name, name=True, max_w=272)
    draw_center(draw, AFFIX_CENTER, sub, 19, c_affix)
    draw_center(draw, BANNER_CENTER, '%s·%s' % (t, sub), 15, c_banner)
    if row['text']:
        has_num = (t == '装备' or t == '状态')
        draw_desc(canvas, row['text'], DESC_RECT_NUM if has_num else DESC_RECT,
                  c_desc, c_kw, zones=has_num)

    return canvas.crop(CARD_CROP), is_ph

def load_rows():
    with open(CSV_PATH, encoding='utf-8-sig') as f:
        return list(csv.DictReader(f))

def safe_name(name):
    import re
    return re.sub(r'[\\/:*?"<>|]', '_', name).strip()

def main():
    args = sys.argv[1:]
    rows = load_rows()
    preview = '--preview' in args
    names = None
    only = None
    out_dir = OUT_DIR
    if '--names' in args:
        i = args.index('--names')
        names = [x.strip() for x in args[i + 1].split(',')]
    if '--only' in args:
        i = args.index('--only')
        only = args[i + 1]
    if '--out' in args:
        # 输出到别处（做 1x/2x 对比样卡时不覆盖 rendered/）
        out_dir = os.path.abspath(args[args.index('--out') + 1])
    if names:
        rows = [r for r in rows if r['name'] in names]
    if only:
        rows = [r for r in rows if r['type'] == only or (only == '装备' and r['type'] == '装备')]

    if preview:
        picked = {}
        for r in rows:
            key = r['type'] if r['type'] != '装备' else '装备·' + r['sub']
            picked.setdefault(key, []).append(r)
        sel = []
        for key, rs in picked.items():
            sel.extend(rs[:2])
        rows = sel

    os.makedirs(out_dir, exist_ok=True)
    ph = 0
    for i, row in enumerate(rows):
        img, is_ph = build_card(row)
        out = os.path.join(out_dir, safe_name(row['name']) + '.png')
        img.save(out)
        ph += is_ph
        print('[%d/%d] %s %s %dx%d -> %s' % (i + 1, len(rows), row['name'],
              '(色块占位)' if is_ph else '(卡图)', img.width, img.height, out), flush=True)
    print('=== 完成 %d 张，其中 %d 张使用色块占位 ===' % (len(rows), ph))

if __name__ == '__main__':
    main()
