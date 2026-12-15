#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""仅重试「已提交但下载失败」的卡图，不提交新任务、不消耗积分。"""
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import batch_generate as bg


def curl_download(url, path, tries=3):
    """用 curl 兜底（TLS 实现与 Python 不同，可绕过部分 SSL 握手失败）。"""
    full = bg.BASE + url if url.startswith('/') else url
    for i in range(tries):
        tmp = path + '.curltmp'
        cmd = ['curl', '-fL', '--retry', '2', '--retry-delay', '2',
               '--connect-timeout', '20', '--max-time', '120',
               '-A', 'Mozilla/5.0', '-e', bg.BASE + '/', '-o', tmp, full]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=160)
            if r.returncode == 0 and os.path.exists(tmp) and os.path.getsize(tmp) > 10000:
                os.replace(tmp, path)
                return os.path.getsize(path)
        except Exception:
            pass
        if os.path.exists(tmp):
            os.remove(tmp)
        time.sleep(2 * (i + 1))
    return None


def main():
    st = bg.load_state()
    rows = bg.load_rows()
    pending = []
    for idx in sorted(st['submitted'], key=int):
        if idx in st['done']:
            continue
        i = int(idx)
        if i >= len(rows):
            continue
        tid = st['submitted'][idx]
        url = tid[1] if isinstance(tid, list) else bg.task_url(tid)
        pending.append((idx, rows[i]['卡名'], url))
    print('待重试 %d 张' % len(pending), flush=True)
    ok = 0
    for idx, name, url in pending:
        out = os.path.join(bg.OUT_DIR, bg.safe_name(name) + '.png')
        if os.path.exists(out) and os.path.getsize(out) > 10000:
            st['done'][idx] = out
            bg.save_state(st)
            ok += 1
            print('✓ %s（文件已存在）' % name, flush=True)
            continue
        if not url:
            print('✗ %s：任务接口未返回 URL，无法重试' % name, flush=True)
            continue
        n = None
        try:
            n = bg.download(url, out, retries=4)
        except Exception as e:
            print('  %s: Python 下载失败（%s），改用 curl' % (name, str(e)[:80]), flush=True)
        if not n:
            n = curl_download(url, out)
        if n:
            st['done'][idx] = out
            bg.save_state(st)
            ok += 1
            print('✓ %s (%d bytes)' % (name, n), flush=True)
        else:
            print('✗ %s：下载仍失败' % name, flush=True)
    print('重试完成：成功 %d/%d，当前进度 %d/%d' % (
        ok, len(pending), len(st['done']), len(rows)), flush=True)


if __name__ == '__main__':
    main()
