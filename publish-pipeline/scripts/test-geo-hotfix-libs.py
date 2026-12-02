# -*- coding: utf-8 -*-
"""1112: the geo-1008 bundle must carry every NEW lib a skill script requires.

Root cause this guards: backend_manual_import.js started requiring
publish-pipeline/lib/md-table-gate.js, but the hotfix bundle did not carry it. Both
customer machines installed the bundle, hit MODULE_NOT_FOUND in test_liejv_channel,
and the 1106 auto-rollback correctly restored the pre-push state -- so a verified-
green bundle still never landed. Assertions must be able to go RED, hence the negative case.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_geo_hotfix as b  # noqa: E402

fails = 0
total = 0


def ck(cond, name, detail=''):
    global fails, total
    total += 1
    if cond:
        print('  ok   ' + name)
    else:
        fails += 1
        print('  FAIL ' + name + (' -- ' + str(detail)[:200] if detail else ''))


rels = b.collect_rels()
for rel in ('publish-pipeline/lib/md-table-gate.js',
            'publish-pipeline/lib/shunqi-public.js',
            'publish-pipeline/lib/image-match.js',
            'publish-pipeline/lib/image-policy.js',
            'publish-pipeline/lib/image-preflight.js',
            'publish-pipeline/lib/image-outcomes.js',
            'publish-pipeline/scripts/image_policy.py',
            'publish-pipeline/scripts/image_review.py',
            'publish-pipeline/rules/image-policy.json',
            'publish-pipeline/rules/image-review-baseline.json',
            '企业配图/示例企业D/配图视觉索引.json'):
    ck(rel in rels, 'bundle carries ' + rel)

ck('md-table-gate.js' in b.skill_lib_deps(), 'scanner actually sees the md-table-gate require')

try:
    b.assert_skill_libs(rels)
    ck(True, 'positive: current roster passes the lib gate')
except AssertionError as e:
    ck(False, 'positive: current roster passes the lib gate', e)

# Negative: drop the newly required lib -> the gate MUST refuse to build.
try:
    b.assert_skill_libs([r for r in rels if 'md-table-gate' not in r])
    ck(False, 'negative: unshipped new lib is refused (gate would be a green ornament)')
except AssertionError:
    ck(True, 'negative: unshipped new lib is refused (gate would be a green ornament)')

try:
    b.assert_skill_libs([r for r in rels if 'image-outcomes' not in r])
    ck(False, 'negative: unshipped image-outcomes is refused')
except AssertionError:
    ck(True, 'negative: unshipped image-outcomes is refused')

print('test-geo-hotfix-libs: %d/%d passed' % (total - fails, total))
sys.exit(1 if fails else 0)
