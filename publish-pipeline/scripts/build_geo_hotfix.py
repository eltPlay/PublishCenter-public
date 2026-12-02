# -*- coding: utf-8 -*-
"""Build the GEO skill hotfix downlink bundle for the customer machine (channel geo-1008).

Why a separate channel (10-08): incremental update packages structurally cannot reach
.workbuddy/skills/** and 工具脚本/** (make_update_package INCLUDE_DIRS only covers
publish-pipeline subdirs, apply lands files under publish-pipeline/ only). The customer
machine runs the GEO one-stop itself, so the geo-article-publish scripts MUST match the
company authority -- /dl/ single-file hotfix is the shortest existing route.

Rebuild after any GEO skill change (rel=workspace-root path; customer applies via
publish-pipeline/scripts/pull_geo_hotfix.ps1):
    runtime\\python\\python.exe publish-pipeline\\scripts\\build_geo_hotfix.py
    ... --out D:\\ops-share\\deploy\\geo-1008

1105: builtAt is now a full ISO timestamp; the customer puller compares it per file, so an
older bundle cannot revert a newer delivery from the rules lane (the two bundles share six
files). Publishing pushes a pull immediately; there is no priority/window gate.
Safety guards: geo_accounts.json (credentials) and any cookies*.json NEVER enter the bundle.
"""
import argparse
import datetime
import hashlib
import io
import json
import os
import re
import shutil
import sys

WS = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
OUT = r'D:\ops-share\deploy\geo-1008'  # ShareRoot of deploy_http_server.js (GET /dl/geo-1008/...)

SCRIPTS_DIR = os.path.join(WS, '.workbuddy', 'skills', 'geo-article-publish', 'scripts')
REFS_DIR = os.path.join(WS, '.workbuddy', 'skills', 'geo-article-publish', 'references')

# 1111：凭据件一律不入包。原来只挡 geo_accounts.json，而 1110 新增的 sq_accounts.json
#   （示例企业F顺企账密，gitignore、任务书明写「不入包」）被 os.listdir 照收——gitignore 拦不住走盘。
#   下面 collect_rels 用它过滤，末尾断言再用同一份名单兜底（两处同源，别各写一份）。
# 1118：补 kuaiyibo（快易播登录口令，示例企业C/示例企业B共用）——同款漏排，录入当天审计抓到。
#   tenant_c_site_account.json 不在此列：它走 FOR_MACHINES 定向只发示例企业C机，是有意下发。
#   名单与 .gitignore/整体包排除的一致性由 check_credential_exclusions.js 断言（selfcheck「1az」）。
CREDENTIAL_FILES = ('geo_accounts', 'sq_accounts', 'kuaiyibo')

# 1112：并行会话/回滚器会在 skill 目录留 `.bak-<tag>-<date>` 临时备份（未入库）。
#   清单原先 os.listdir 全量收，实测 3 个 .bak 被写进生产热修包发往外部机；
#   .gitignore 拦不住走盘（同 1111 凭据件事故）。在清单层过滤，末尾断言兜底。
BACKUP_FILE_MARKS = ('.bak',)


def is_bundle_backup(name):
    low = str(name).lower()
    return (any(m in low for m in BACKUP_FILE_MARKS)
            or low.endswith('~') or low.endswith('.tmp') or low.endswith('.orig'))

# 1112: per-machine pruning. One bundle serves every customer machine (geo-1008 is a single
# channel), so the tenant_d box used to receive 示例企业B/示例企业A/示例企业F/示例企业C profiles and then ran a
# LOCAL prune_non_tenant_d.js after every pull -- "deliver, delete, deliver again" forever, and
# a second source of truth that can delete a newly added shared file.
# Now the manifest tags enterprise-specific entries with forMachines, and pull_geo_hotfix.ps1
# skips entries whose list does not contain the local id from D:\wbops\machine.txt.
# Unknown/absent machine id => apply everything (fail-open: a missing id must never stop a
# delivery). Ids are the channel machine ids (tenant_d/tenant_a), not the Chinese enterprise
# names -- the same key the token and the return folder already use.
# Files NOT listed here are deliberately shared: media-plan.json is the single authority for
# every enterprise (splitting it would create two drifting copies), and the generic
# publishers/gates serve all of them.
FOR_MACHINES = {
    '.workbuddy/skills/geo-article-publish/references/tenant_b.md': ['tenant_b'],
    '.workbuddy/skills/geo-article-publish/references/tenant_b-25-daily.md': ['tenant_b'],
    '.workbuddy/skills/geo-article-publish/references/tenant_d.md': ['tenant_d'],
    '.workbuddy/skills/geo-article-publish/references/tenant_f.md': ['tenant_f'],
    '.workbuddy/skills/geo-article-publish/references/tenant_c.md': ['tenant_c'],
    '.workbuddy/skills/geo-article-publish/references/tenant_c_site_account.json': ['tenant_c'],
    '.workbuddy/skills/geo-article-publish/references/tenant_a.md': ['tenant_a'],
    '.workbuddy/skills/geo-article-publish/scripts/check_tenant_d_topics.py': ['tenant_d'],
    '.workbuddy/skills/geo-article-publish/scripts/check_tenant_c_topics.py': ['tenant_c'],
    '.workbuddy/skills/geo-article-publish/scripts/tenant_b_append_special.py': ['tenant_b'],
}
KNOWN_MACHINES = {'tenant_d', 'tenant_a', 'tenant_b', 'tenant_f', 'tenant_c'}




SKILL_SCRIPTS_REL = '.workbuddy/skills/geo-article-publish/scripts'
# Customer machines already have these libs (shipped by the full/weekly update package).
# When a skill script starts requiring a NEW lib, either add it to the hotfix bundle
# (rels.append below) or register it here WITH A REASON -- otherwise the assert below
# refuses to build. 1112: md-table-gate.js was added at 10:09 but never shipped; both
# customer machines installed the bundle, hit MODULE_NOT_FOUND in test_liejv_channel,
# and the 1106 rollback correctly restored the pre-push state (so the fix never landed).
CUSTOMER_STOCK_LIBS = {
    'atomic-write.js', 'cdp.js', 'file-lock.js', 'task-claim.js',
    'task-dedupe.js', 'wsroot.js',
}


def skill_lib_deps():
    """Scan skill .js files for every publish-pipeline/lib/<name> require (never hand-copy)."""
    d = os.path.join(WS, SKILL_SCRIPTS_REL.replace('/', os.sep))
    out = set()
    for n in sorted(os.listdir(d)):
        if not n.endswith('.js'):
            continue
        text = io.open(os.path.join(d, n), encoding='utf-8', errors='replace').read()
        for m in re.finditer(r'publish-pipeline[/\\]lib[/\\]([A-Za-z0-9_-]+)', text):
            out.add(m.group(1))
        # path.join(__dirname, ..., 'publish-pipeline', 'lib', 'x.js') form
        for m in re.finditer(r"'publish-pipeline'\s*,\s*'lib'\s*,\s*'([A-Za-z0-9_.-]+)'", text):
            out.add(m.group(1))
    return set((n if n.endswith('.js') else n + '.js') for n in out)


def assert_skill_libs(rels):
    """Fail the build when a skill script requires a lib we neither ship nor account for."""
    missing = sorted(n for n in skill_lib_deps()
                     if ('publish-pipeline/lib/' + n) not in rels and n not in CUSTOMER_STOCK_LIBS)
    assert not missing, ('skill 脚本 require 到未随包下行、且未登记为客户机既有的 lib：%s '
                         '—— 补进 rels 或在 CUSTOMER_STOCK_LIBS 写理由（1112 两机 MODULE_NOT_FOUND 事故）'
                         % missing)


def collect_rels():
    rels = []
    for n in sorted(os.listdir(SCRIPTS_DIR)):
        if os.path.isfile(os.path.join(SCRIPTS_DIR, n)) and not is_bundle_backup(n):
            rels.append('.workbuddy/skills/geo-article-publish/scripts/' + n)
    for n in sorted(os.listdir(REFS_DIR)):
        p = os.path.join(REFS_DIR, n)
        if (os.path.isfile(p) and not any(c in n.lower() for c in CREDENTIAL_FILES)
                and not is_bundle_backup(n)):
            rels.append('.workbuddy/skills/geo-article-publish/references/' + n)
    rels.append('工具脚本/md2backend_payload.py')
    rels.append('工具脚本/geo_chrome.js')
    # 1119: 官媒建单暂停闸（1118 立）。客户机不跑 GEO 建单，但**整包会带上 skill 脚本**，
    #   而 media_batch_publish.js / tenant_f_geo_publish.js 在**顶层** require 这个 lib ⇒
    #   少发它＝客户机一旦加载这两个脚本就 MODULE_NOT_FOUND（1112 同型事故）。
    #   ⚠ 只发 lib、**不发** references/geo-media-pause.json：客户机没有暂停态数据面，
    #   任何建单尝试都会被它 fail-closed 拦住（读不到配置＝BLOCK），正是我们要的姿态；
    #   哪天真让客户机建单，再把 JSON 一起下发，别让它拿着一份过期的 active。
    rels.append('publish-pipeline/lib/geo-media-pause.js')
    # 1130: 示例企业B官媒试投闸（1128 立）——media_batch_publish.js 在**顶层** require 它，
    #   而 skill 脚本随整包走 ⇒ 只发脚本不发 lib＝客户机一加载建单脚本就 MODULE_NOT_FOUND
    #   （同 1112 事故形态；test-geo-hotfix-libs.py 与 test-drift-lane-scope 都在拦这条）。
    #   同 geo-media-pause 的姿态：**只发 lib、不发** references/tenant_b-media-trial.json ——
    #   loadConfig() 读不到返回 {missing:true} ⇒ decideWith 判「试投未启用」，fail-safe 不崩，
    #   客户机本来也不跑示例企业B官媒建单。
    rels.append('publish-pipeline/lib/tenant_b-media-trial.js')
    # 1009 起本通道同时承载「成稿规格闸＋配图标签表＋工序信息图」：客户机社交班（明早合并班）
    # 要按"先相关性、后能否带名"选图，就得在它那台机上也有闸和图——增量包到不了 工具脚本/。
    rels.append('工具脚本/check_draft_spec.py')
    rels.append('工具脚本/make_ld_diagram_cards.py')
    rels.append('企业配图/示例企业D/配图标签.json')
    rels.append('企业配图/示例企业D/配图视觉索引.json')
    # 1013: 通用单件下行同时承载运维通道脚本——poller（心跳上行＋双道白名单）、用户道
    # 注册器、以及本 pull 脚本自身（自愈：客户机下次 pull 即换到带 -Only 的版本）。
    # 正本永远在仓内；更新包（周一 apply）同样携带这三件，此通道只是更快。
    rels.append('publish-pipeline/scripts/wb_poll_inbox.ps1')
    rels.append('publish-pipeline/scripts/install_inbox_user_task.ps1')
    rels.append('publish-pipeline/scripts/pull_geo_hotfix.ps1')
    # 1106: 验证失败回滚器——pull_geo_hotfix.ps1 写盘后才验证（验证要跑已安装 skill 的自检，
    #   没法像 pull_rules.ps1 那样先暂存），所以验证不过必须由它把机器退回推前状态。
    #   不随热修下发＝客户机拉到新拉取器却没有回滚器，失败时只能靠人肉（1106 16:03 事故形态）。
    rels.append('publish-pipeline/scripts/restore_hotfix_backup.ps1')
    # 1102: 规则快车道客户侧两件——拉取器与 04:20 任务注册器。先经本通道落到客户机，
    #   才能当天注册并跑起来（更新包要等 05:40 拉 + 次日 04:10 装，赶不上明早的班）。
    #   之后 pull_rules.ps1 自己也随规则包每日自更新（与 pull_geo_hotfix 同一形态）。
    rels.append('publish-pipeline/scripts/pull_rules.ps1')
    rels.append('publish-pipeline/scripts/install_rules_pull_task.ps1')
    # 1031: apply 后自动重拉热修的钩子就在 sync_deploy_share.ps1 里；不随热修下发＝
    #   下一次 04:10 apply 仍会把 prompt/plan_images 打回包内旧版（10-31 实测）。
    rels.append('publish-pipeline/scripts/sync_deploy_share.ps1')
    # 1015: 示例企业D发布班机械门四件套——「4h 门过度拦截 + 模型越门」同源于算术藏在 prompt 里。
    # 正本下行：ld_gate.js（新）+ wrapper（挂门）+ 任务书/prompt（预检③改所需×2 口径）。
    rels.append('publish-pipeline/scripts/ld_gate.js')
    # 1112 改名：wrapper → daily_publish.ps1；示例企业A适配器仍按新名转调，必须同批下行，
    # 否则示例企业A班继续跑旧 wrapper 副本（两份逻辑各自漂）。
    rels.append('publish-pipeline/scripts/daily_publish.ps1')
    rels.append('publish-pipeline/scripts/mcode_daily_publish_tenant_a.ps1')
    # 1112: the mcode registrar still carried the 1013 source/target names and threw on today's
    #   Arguments; it now inspects and refuses instead of cloning the obsolete -MCode pair.
    #   A fixed registrar that never reaches the customer box is worth nothing, and this
    #   channel is the only same-day route into publish-pipeline/scripts there.
    rels.append('publish-pipeline/scripts/install_mcode_daily_task.ps1')
    rels.append('publish-pipeline/cron/ld-shunqi-daily.taskbook.md')
    rels.append('publish-pipeline/cron/ld-shunqi-daily.prompt.txt')
    # 1030: 创作班 prompt 也必须能即时下行——它里面新增「配图照 plan_images 写回的计划抄」；
    #   更新包每周才到，等一周＝客户机继续手挑（1030 实测成稿与计划 27/30 不一致的根因）。
    rels.append('publish-pipeline/cron/ld-shunqi-create.prompt.txt')
    # 1015b: 顺企标题/关键词机器门（SHUNQI_TITLE_BRAND/shunqi_brand_errors/ENTERPRISE_TITLE_TABOO）
    #   落在 md2batch.py 正本里；创作班在客户机跑，门不下行＝任务书写了判据也无人执行。
    #   1124 品牌位置口径改判后，mustContain 同步要求 shunqi_brand_errors（防下游留旧前缀实现）。
    rels.append('publish-pipeline/scripts/md2batch.py')
    # 1031: apply_update_package.py 的 keep-overlay（热修 state.json）——不随热修下发＝
    #   客户机下一次 apply 仍会用旧版「无脑覆盖」，把热修文件盖回包内旧版。
    rels.append('publish-pipeline/scripts/apply_update_package.py')
    # 1028: 配图匹配器与试跑 CLI——md2batch 的 Python 侧是镜像判据，但客户机要试跑/
    #   以后 index.js 升级都要这两件；热修通道是唯一能当天到达客户机的路径。
    rels.append('publish-pipeline/lib/image-match.js')
    # 1124：匹配器/预览/媒体台账的新依赖必须同包；少任何一件都会在外部机 MODULE_NOT_FOUND。
    rels.append('publish-pipeline/lib/image-policy.js')
    rels.append('publish-pipeline/lib/image-preflight.js')
    rels.append('publish-pipeline/lib/image-outcomes.js')
    rels.append('publish-pipeline/scripts/pick-images.js')
    rels.append('publish-pipeline/scripts/image_policy.py')
    rels.append('publish-pipeline/scripts/image_review.py')
    rels.append('publish-pipeline/rules/image-policy.json')
    rels.append('publish-pipeline/rules/image-review-baseline.json')
    # 1106：发布器本体。零命中不放图判据在 lib 里，但旧 index.js 遇到空 picks 会掉进
    #   「无标签表」分支随机配图——lib 新行为必须连同调用方一起下行，否则客户机静默回退随机。
    #   下发前核对：客户机 bare 仓 blob 须与公司 HEAD 一致（1106 实测 tenant_d 3c68bfd 一致）。
    rels.append('publish-pipeline/index.js')
    # 1111：顺企适配器本体＋发后公开页回读判据。示例企业A机那份 shunqi.v4.js 停在 1104 修复之前
    #   （第 851 行仍是 `kind === 'news' && uploadedUrls.length > 1`），产品稿占位符被静默删除
    #   ⇒ 线上产品正文 0 图＋「示意图：」图注空挂，连着 7 天全绿。适配器不在 rules 快车道八件里，
    #   热修通道是唯一能当天到达的路径。判据 lib 必须连同调用方一起下行（同 1106 image-match 那条教训）。
    rels.append('publish-pipeline/platforms/shunqi.v4.js')
    rels.append('publish-pipeline/lib/shunqi-public.js')
    # 1112: backend_manual_import.js (HTML-side table gate) requires this lib. It was
    #   committed at 10:09 but never added to the bundle -- customer machines then failed
    #   test_liejv_channel with MODULE_NOT_FOUND and auto-rolled back (same 1106 lesson).
    rels.append('publish-pipeline/lib/md-table-gate.js')
    # 1028: 计划配图器——创作班成批前按主题选图（复用优先），客户机不生图
    rels.append('publish-pipeline/scripts/plan_images.js')
    # 1028: 选题计划生成器与矩阵——客户机创作班每天自己生成当天 30 条，不依赖公司机下发
    rels.append('publish-pipeline/scripts/ld_topic_plan.py')
    rels.append('publish-pipeline/cron/ld-shunqi-topic-matrix.json')
    # 1017: 跳过日台账必须随本通道走。客户机 wrapper 的第一道门就是 skip_days.js check，
    # 而台账正本在公司机仓内——只改公司机那份，客户机明天照跑（1017 示例企业D客户要求停发一天，
    # 增量包周一才 apply，等不起）。这是运行状态类小配置，随包走无害（脚本头注已如此定）。
    rels.append('publish-pipeline/skip-days.json')
    pic_dir = os.path.join(WS, '企业配图', '示例企业D')
    # 1106：AI 生成图放 _AI生成/ 子目录（image-match.js 的 _relIndex 已能索引子目录），
    # 名单要递归走并认 '-AI-' 前缀，否则新图不进包、客户机选图时静默落空。
    for root, _dirs, files in os.walk(pic_dir):
        for n in sorted(files):
            if not os.path.isfile(os.path.join(root, n)):
                continue
            # '-示意-' = 30-35 的工序信息图（1017 起随包，客户机没有这 6 张就没法用于工序稿）
            # '-展厅现场' = 21-29 的竣工现场照（1021 起随包）。原来只发示意卡，导致公司机把竖照
            #   裁成横版后客户机拿不到、明早创作仍读到旧竖图 —— 图片是内容资产，改了就必须跟着走。
            # '-AI-' = _AI生成/ 下的 AI 专属图（1106 起随包）。
            if '-示意-' in n or '-展厅现场' in n or '-专属-' in n or '-AI-' in n:
                rels.append(os.path.relpath(os.path.join(root, n), WS).replace(os.sep, '/'))
    for rel in rels:
        base = os.path.basename(rel).lower()
        assert not any(c in base for c in CREDENTIAL_FILES), 'credential file in bundle: ' + rel
        assert not base.startswith('cookies'), 'cookie file in bundle: ' + rel
    assert '企业配图/示例企业D/配图标签.json' in rels, '配图标签表漏进包：客户机侧图题相关性会静默失效'
    assert 'publish-pipeline/scripts/ld_gate.js' in rels, 'ld_gate.js 漏进包：客户机 wrapper 起班会报缺模块（虽 fail-open，但机械门形同虚设）'
    assert 'publish-pipeline/cron/ld-shunqi-daily.taskbook.md' in rels, '任务书漏进包：客户机继续按已作废的 4h 门跑'
    assert 'publish-pipeline/scripts/md2batch.py' in rels, 'md2batch.py 漏进包：客户机创作班的顺企标题机器门（1015）静默空转'
    assert 'publish-pipeline/scripts/apply_update_package.py' in rels, 'apply 脚本漏进包：热修 overlay 跳过逻辑无法到达客户机'
    assert 'publish-pipeline/lib/image-match.js' in rels, '配图匹配器漏进包：客户机 index.js/试跑 CLI 会报缺模块'
    assert 'publish-pipeline/platforms/shunqi.v4.js' in rels, '顺企适配器漏进包：客户机产品稿正文继续 0 图（1104 修复到不了）'
    assert 'publish-pipeline/lib/shunqi-public.js' in rels, '顺企回读判据漏进包：新适配器 require 不到 lib，每哨 MODULE_NOT_FOUND（同 1106 sq-run-lock 事故）'
    assert 'publish-pipeline/lib/md-table-gate.js' in rels, '表格门禁 lib 漏进包：客户机 backend_manual_import.js require 不到，验证失败整包回滚（1112 两机实测）'
    assert 'publish-pipeline/scripts/ld_topic_plan.py' in rels, '选题计划生成器漏进包：客户机创作班退回旧口径'
    assert 'publish-pipeline/scripts/plan_images.js' in rels, '计划配图器漏进包：客户机只能手抓配图'
    assert 'publish-pipeline/scripts/install_mcode_daily_task.ps1' in rels, '注册器漏进包：客户机拿不到 1112 的「已迁移就拒绝注册」守卫（误跑会双触发）'
    _stale = sorted(set(FOR_MACHINES) - set(rels))
    assert not _stale, 'FOR_MACHINES 里的文件已不在包内（改名/归档了？）——不修就会静默漏裁剪：' + ', '.join(_stale)
    _badm = sorted({m for v in FOR_MACHINES.values() for m in v} - KNOWN_MACHINES)
    assert not _badm, 'FOR_MACHINES 出现未知机器 id（拼错＝那台机永远收不到该文件）：' + ', '.join(_badm)
    assert 'publish-pipeline/cron/ld-shunqi-create.prompt.txt' in rels, '创作班 prompt 漏进包：客户机继续按手挑配图跑（与计划不一致）'
    assert 'publish-pipeline/scripts/sync_deploy_share.ps1' in rels, 'apply 后热修复位钩子漏进包：旧包还会覆盖新热修'
    assert any('-专属-' in r for r in rels), '专属图漏进包：客户机匹配器看不到 1028 新入库的 4 张图'
    assert 'publish-pipeline/skip-days.json' in rels, '跳过日台账漏进包：客户机 wrapper 首门读不到 → 客户点名的停发日照跑（1017）'
    assert 'publish-pipeline/scripts/pull_rules.ps1' in rels, '规则快车道拉取器漏进包：客户机无法当天注册 04:20 任务'
    assert 'publish-pipeline/scripts/restore_hotfix_backup.ps1' in rels, '回滚器漏进包：验证失败时客户机只能留着坏件等人肉（1106）'
    assert 'publish-pipeline/scripts/install_rules_pull_task.ps1' in rels, '规则快车道注册器漏进包：客户机换机后无法重建 04:20 任务'
    assert_skill_libs(rels)
    # 断言用字面常量而非 is_bundle_backup：把过滤函数 monkeypatch 成恒 False 时，
    # 备份件仍会在这里被抓到并判红（可证明这道门真的能红，不是自证绿）。
    _bak = [r for r in rels if '.bak' in os.path.basename(r).lower()]
    assert not _bak, '临时备份件漏进热修包：' + ', '.join(_bak[:3])
    return rels


def main(argv=None):
    ap = argparse.ArgumentParser(description='Build the geo-1008 hotfix downlink bundle.')
    ap.add_argument('--out', default=OUT,
                    help='share directory to write (default: %(default)s)')
    args = ap.parse_args(argv)
    out = os.path.abspath(args.out)
    built_at = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
    entries = []
    for rel in collect_rels():
        src = os.path.join(WS, rel.replace('/', os.sep))
        dst = os.path.join(out, 'files', rel.replace('/', os.sep))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(src, dst)
        data = open(src, 'rb').read()
        entry = {'rel': rel, 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}
        if rel in FOR_MACHINES:
            entry['forMachines'] = FOR_MACHINES[rel]
        entries.append(entry)
    manifest = {
        'channel': 'geo-1008',
        'builtAt': built_at,
        'source': WS + '（公司机正本，git HEAD 内容）',
        'authority': '本目录只是分发件；规则与代码正本永远在工作空间仓内，客户机不得手改。',
        'why': [
            '客户机停在 0929 版 skill，缺 10-08 全天接线：列举网正文门（0 图 + 纯文本>=1500）、',
            'check 读正文修复、md2backend_payload 0 图长稿通道、del_rejected 处置配套、',
            'test_liejv_channel 回归、以及 profile 里 402「报错其实已落单」动作口径。',
            '增量包机制结构上到不了 .workbuddy/skills 与 工具脚本 ⇒ /dl/ 单件热修。',
            'config.json 的 maxAgeMin=240 走增量包正常通道（updates/），本包不带配置。',
            '1013: 兼载运维通道脚本三件（wb_poll_inbox 心跳+双道白名单 / install_inbox_user_task 用户道注册器 /',
            '本 pull 脚本自更新）——正本在仓内，更新包周一 apply 同样携带，此通道只是更快。',
        ],
        'files': entries,
    }
    with io.open(os.path.join(out, 'manifest.json'), 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    print('OK bundle=%d files builtAt=%s -> %s'
          % (len(entries), built_at, out))
    for e in entries:
        print('  %10d  %s' % (e['bytes'], e['rel']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
