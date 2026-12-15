#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""串行批量生图：提交 -> 轮询 -> 下载，按卡名命名。支持断点续传。"""
import csv, json, os, re, sys, time, urllib.request, urllib.error
from datetime import datetime, timedelta

try:
    import msvcrt
except ImportError:
    msvcrt = None

FREE_ONLY = False
LOCK_F = None

BASE = 'https://art.fengjungpt.com'
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
CSV_PATH = os.path.join(ROOT, 'docs', 'data', '卡图生成提示词.csv')
OUT_DIR = os.path.join(ROOT, 'assets-src', 'cards', 'generated')
STATE_PATH = os.path.join(OUT_DIR, '_state.json')
TOKEN_LOG = 'C:/Users/Administrator/.workbuddy-ai/app/session/Partitions/agent-browser-preview-webview/Local Storage/leveldb/000003.log'
MODEL = 'gpt-image-2.5-sunburst'
CONFIG_ID = 24
POLL_INTERVAL = 4
TASK_TIMEOUT = 420

def get_token():
    s = open(TOKEN_LOG, 'rb').read().decode('utf-8', 'ignore')
    m = re.search(r'\x00\x01token\x02\x01(eyJ[\w\-\.]+)', s)
    if not m:
        raise RuntimeError('未找到登录 token')
    return m.group(1)

TOKEN = get_token()
H = {'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0'}

def api_get(path, timeout=25):
    return json.loads(urllib.request.urlopen(urllib.request.Request(BASE + path, headers=H), timeout=timeout).read().decode('utf-8'))

def api_post(path, body, timeout=30):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode('utf-8'), headers=H, method='POST')
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode('utf-8'))

def download(url, filepath, retries=3):
    full = BASE + url if url.startswith('/') else url
    for a in range(retries):
        try:
            req = urllib.request.Request(full, headers={'User-Agent': 'Mozilla/5.0', 'Referer': BASE + '/'})
            data = urllib.request.urlopen(req, timeout=90).read()
            tmp = filepath + '.tmp'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, filepath)
            return len(data)
        except Exception:
            if a == retries - 1:
                raise
            time.sleep(2 * (a + 1))

def load_rows():
    with open(CSV_PATH, encoding='utf-8-sig') as f:
        return list(csv.DictReader(f))

def safe_name(name):
    return re.sub(r'[\\/:*?"<>|]', '_', name).strip()

def load_state():
    if os.path.exists(STATE_PATH):
        try:
            return json.load(open(STATE_PATH, encoding='utf-8'))
        except Exception:
            pass
    return {'submitted': {}, 'done': {}}

def save_state(st):
    tmp = STATE_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(st, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATE_PATH)

def task_url(tid):
    """从任务接口取图片 URL。返回 url 或 None。"""
    try:
        t = api_get('/api/image/tasks/%s' % tid).get('data', {})
        if t.get('status') == 'success':
            res = t.get('result') or {}
            data = res.get('data')
            if isinstance(data, list) and data:
                return data[0].get('url')
            if isinstance(data, dict):
                return data.get('url')
    except Exception:
        pass
    return None

def submit(prompt):
    body = {'prompt': prompt, 'model': MODEL, 'quantity': '1', 'expected_free': True,
            'model_config_id': CONFIG_ID, 'resolution': '1k', 'aspect_ratio': '1:1', 'auto_size': False}
    wait = 20
    while True:
        # 重试期间也可能跨过免费时段，必须在每次尝试前检查，避免扣积分
        if FREE_ONLY and not in_free_window():
            raise RuntimeError('免费时段已结束，停止提交')
        try:
            r = api_post('/api/image/generate', body)
            if r.get('success') and r.get('task_id'):
                return r['task_id']
            if r.get('success') and r.get('data'):
                d = r['data']
                return ('SYNC', d.get('url') if isinstance(d, dict) else None)
            raise RuntimeError(str(r)[:150])
        except urllib.error.HTTPError as e:
            raw = e.read().decode('utf-8', 'ignore')
            if e.code in (401, 403):
                raise RuntimeError('认证失效 ' + raw[:120])
            if e.code == 429:
                m = re.search(r'(\d+)\s*分钟', raw)
                secs = min(int(m.group(1)) * 60 + 8 if m else wait, 330)
                print('    [限流] 等待 %d 秒' % secs, flush=True)
                time.sleep(secs)
                continue
            time.sleep(wait)
        except Exception:
            time.sleep(wait)
        wait = min(wait * 2, 120)

def in_free_window():
    """北京时间免费时段: 09:00-10:00, 18:00-19:00"""
    h = datetime.now().hour
    return h == 9 or h == 18

def wait_for_free_window():
    """等待到下一个免费时段开始，最多等到 18:00。"""
    while not in_free_window():
        now = datetime.now()
        # 计算下一个免费时段起点
        if 10 <= now.hour < 18:
            target = now.replace(hour=18, minute=0, second=0, microsecond=0)
        elif now.hour >= 19 or now.hour < 9:
            target = now.replace(hour=9, minute=0, second=0, microsecond=0)
            if target <= now:
                target = target + timedelta(days=1)
        else:
            time.sleep(30)
            continue
        secs = (target - now).total_seconds()
        print('[时段] 当前非免费时段，等待到 %s (%d 秒)' % (target.strftime('%H:%M'), secs), flush=True)
        # 分段等待，便于中途退出
        while secs > 0 and not in_free_window():
            time.sleep(min(30, secs))
            secs -= 30

def main():
    global FREE_ONLY
    limit = None
    args = sys.argv[1:]
    if args and args[0].isdigit():
        limit = int(args[0])
    FREE_ONLY = '--free-only' in args
    # 单实例锁：避免两个进程同时提交同一批卡图，造成重复提交、覆盖和限流
    global LOCK_F
    if msvcrt:
        LOCK_F = open(STATE_PATH + '.lock', 'a+b')
        LOCK_F.seek(0, os.SEEK_END)
        if LOCK_F.tell() == 0:
            LOCK_F.write(b'\0')
            LOCK_F.flush()
        LOCK_F.seek(0)
        try:
            msvcrt.locking(LOCK_F.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            print('[锁] 已有生图进程在运行，本次退出', flush=True)
            return
    rows = load_rows()
    if limit:
        rows = rows[:limit]
    os.makedirs(OUT_DIR, exist_ok=True)
    st = load_state()
    print('总计 %d, 已完成 %d, 免费时段模式=%s' % (len(rows), len(st['done']), FREE_ONLY), flush=True)

    for i, row in enumerate(rows):
        name = row['卡名']
        out = os.path.join(OUT_DIR, safe_name(name) + '.png')
        if os.path.exists(out) and os.path.getsize(out) > 10000:
            st['done'][str(i)] = out
            save_state(st)
            continue
        idx = str(i)
        tid = st['submitted'].get(idx)
        # 已有任务先查 URL
        url = None
        if isinstance(tid, list):
            url = tid[1]
        elif tid:
            url = task_url(tid)
        # 没有任务则提交
        if not url:
            if FREE_ONLY and not in_free_window():
                print('[时段] 免费时段已结束，本次运行退出（下次由定时任务继续）', flush=True)
                break
            try:
                tid = submit(row['提示词'])
                st['submitted'][idx] = tid
                save_state(st)
                print('[%d/%d] 提交 %s' % (i+1, len(rows), name), flush=True)
                if isinstance(tid, list):
                    url = tid[1]
            except Exception as e:
                print('[%d/%d] 提交失败 %s: %s' % (i+1, len(rows), name, str(e)[:100]), flush=True)
                continue
        # 轮询新任务
        if not url and not isinstance(tid, list):
            start = time.time()
            while time.time() - start < TASK_TIMEOUT:
                url = task_url(tid)
                if url:
                    break
                time.sleep(POLL_INTERVAL)
            if not url:
                print('[%d/%d] 超时 %s' % (i+1, len(rows), name), flush=True)
                continue
        # 下载
        try:
            n = download(url, out)
            st['done'][idx] = out
            save_state(st)
            print('[%d/%d] ✓ %s (%d bytes)' % (i+1, len(rows), name, n), flush=True)
        except Exception as e:
            print('[%d/%d] 下载失败 %s: %s' % (i+1, len(rows), name, str(e)[:100]), flush=True)

    done = sum(1 for i in range(len(rows)) if str(i) in st['done'])
    print('=== 完成 %d/%d ===' % (done, len(rows)), flush=True)

if __name__ == '__main__':
    main()
