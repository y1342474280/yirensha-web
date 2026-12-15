#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""兼容入口：实际脚本已迁至 tools/art/batch_generate.py。"""
import os
import runpy
import sys

_real = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     'tools', 'art', 'batch_generate.py')
sys.argv[0] = _real
runpy.run_path(_real, run_name='__main__')
