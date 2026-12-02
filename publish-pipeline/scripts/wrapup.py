# -*- coding: utf-8 -*-
"""wrapup.py —— 收尾器：一条幂等命令编排「派生升号 → 提交指令 → 人工项提示 → 提交后校验」（1013 立，交接阶段 2-B）

为什么立：收尾动作散在规则册里靠人/AI 记得（收尾三笔、改后重启 9876、cron prompt 复验 IDENTICAL、
U 盘备份两条、打包前瘦身）——「记得跑仪式」型规则必然被漏（审计 §3 P1，事故史已证明）。能编排成
一条命令的别拆成 N 步靠自觉。**不用 git 钩子**：本仓 .git 不进整体包、跨机不生效（审计 §5 已否决）。

流程（幂等；缺的步骤**显式报错**而非静默跳过）：
  [1] 盘点    git 状态（代码/规则路径）+ gen_release --check 派生一致性
              —— 工作区干净且派生一致 → 报「无需收尾」退 0（重复跑不产生任何写入）
  [2] 派生写入 gen_release --write（VERSION.json 的 version/date + CHANGELOG.md 全量派生）
  [3] 提交指令 打印显式路径的一笔提交命令（**绝不自动提交**——提交边界归调用方：多会话并行是常态，
              脚本分不清哪些文件是"你自己这轮的活"，`git add -A` 会提走别人半成品）
  [4] 人工项   按本轮改动文件触发提示（9876 重启 / cron prompt 复验 / 规则完整性 / U 盘备份），
              每条都给可直接复制的命令；触发规则表 HINTS 是正本，别在别处抄一份
  [5] --verify 提交后校验：gen_release --check 应转 ok；--full 时再跑全量 selfcheck

用法：
  python scripts/wrapup.py                # 收尾（盘点 → 派生写入 → 打印提交指令与人工项）
  python scripts/wrapup.py --verify       # 提交之后跑：校验派生一致性 + 残留人工项
  python scripts/wrapup.py --verify --full# 同上 + 全量 selfcheck（分钟级）
  python scripts/wrapup.py --tidy         # 收尾前先跑瘦身（tidy_workspace.py --apply，会删文件——须显式要求）
  python scripts/wrapup.py --repo <dir>   # 指定仓库根（默认从自身位置反推，禁写死盘符）
退出码：0=正常（含「无需收尾」） 1=环境不满足或派生失败（显式报错）。
"""
import argparse
import io
import os
import re
import subprocess
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))       # publish-pipeline/scripts
PIPE = os.path.dirname(HERE)                            # publish-pipeline
ROOT_DEFAULT = os.path.dirname(PIPE)                    # 工作空间根（自反推，不写死）
sys.path.insert(0, HERE)
import gen_release  # noqa: E402  派生逻辑唯一正本，同目录直接 import（不搞第二份实现）

# 人工项触发表（正本）：(改动路径正则, 为什么要做, 可复制命令)
HINTS = [
    (re.compile(r'publish-pipeline[/\\](config\.json|auth-manager[/\\])'),
     '改了 config.json / 授权中心代码 → 必须重启 9876 常驻服务，否则改动不生效（空闲回收器也住在这个进程里）',
     'powershell -NoProfile -ExecutionPolicy Bypass -File "publish-pipeline\\scripts\\install_auth_autostart.ps1" -Restart'),
    (re.compile(r'\.workbuddy[/\\]zcode-backup[/\\]automations|verify_(app|qoder)_cron_prompt|patch_app_cron_prompt|cron[/\\]'),
     '定时任务 prompt / 任务书正本有改动 → 必须重新导出并复验到 IDENTICAL（库内正本与调度器里的实体是两份）',
     'runtime\\python\\python.exe 工具脚本\\verify_app_cron_prompt.py --dump  （应用侧；Qoder 侧＝ verify_qoder_cron_prompt.py）'),
    (re.compile(r'^AGENTS\.md|^规范[/\\]|publish-pipeline[/\\]scripts[/\\](check_|rule-checks|agents_sections)'),
     '规则/门禁文件有改动 → 跑规则完整性与引用一致性（畸形行/必备标记/别名表/孤儿脚本）',
     'runtime\\node\\node.exe publish-pipeline\\scripts\\check_rule_integrity.js  然后  runtime\\node\\node.exe publish-pipeline\\scripts\\check_doc_refs.js'),
    (re.compile(r'publish-pipeline[/\\](index\.js|platforms[/\\]|scripts[/\\]md2batch\.py)'),
     '发布链路主代码有改动 → 建议提交后跑一遍全量体检（35+ 节门禁）',
     'runtime\\node\\node.exe runtime\\selfcheck.js'),
]


def git(repo, args, timeout=60):
    return gen_release.git(repo, args, timeout=timeout)


def dirty_code_files(repo):
    # -c core.quotePath=false: git 默认把非 ASCII 路径转成八进制转义（"\350\247\204…"＝「规范」），
    # [3] 打印的 add 命令照抄必失败（1013 实测，1013b 修）。关掉转义后路径是原样 UTF-8，剥引号无害。
    st = git(repo, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--'] + gen_release.CODE_PATHSPEC) or ''
    files = []
    for ln in st.splitlines():
        if not ln.strip():
            continue
        f = ln[3:].strip().strip('"')
        if ' -> ' in f:
            f = f.split(' -> ').pop()
        files.append(f.replace('\\', '/'))
    return files


def backup_remote_dir(repo):
    # 2026-11-02: path lives in repo-local git config (OpenChamber rejects local-path remotes);
    # legacy 'backup' remote is still honoured.
    url = (git(repo, ['config', '--get', 'publishcenter.backupPath']) or '').strip()
    if not url:
        url = (git(repo, ['remote', 'get-url', 'backup']) or '').strip()
    if not url:
        return None
    p = url.replace('/', os.sep)
    return p if os.path.exists(os.path.dirname(p) if p.lower().endswith('.git') else p) else None


def hints_for(files, repo):
    out = []
    for pat, why, cmd in HINTS:
        if any(pat.search(f) for f in files):
            out.append((why, cmd))
    bdir = backup_remote_dir(repo)
    if bdir:
        out.append(('U 盘备份远端在位 → 收尾备份两条都跑（文本层 + 配图镜像；企业配图不在 git 里，非跑不可）',
                    'powershell -NoProfile -ExecutionPolicy Bypass -File "publish-pipeline\\scripts\\push_git_backup.ps1"\n'
                    '  powershell -NoProfile -ExecutionPolicy Bypass -File "publish-pipeline\\scripts\\mirror_assets_to_usb.ps1"'))
    return out


def print_hints(hints):
    if not hints:
        print('  （本轮改动没有命中任何人工项触发规则）')
        return
    for i, (why, cmd) in enumerate(hints, 1):
        print('  %d) %s' % (i, why))
        for cl in cmd.split('\n'):
            print('     ' + cl)


def dirty_age_report(repo):
    """判龄（正本＝check_dirty_age.js；selfcheck 1c 与 00:00 整理任务共用）：红项点名 + 产物流水账。只报不判负。"""
    script = os.path.join(HERE, 'check_dirty_age.js')
    node = os.path.join(repo, 'runtime', 'node', 'node.exe')
    if not os.path.isfile(script):
        print("  ⚠ 找不到 %s，跳过判龄（selfcheck 1c 仍会查）" % script)
        return
    exe = node if os.path.isfile(node) else 'node'
    try:
        r = subprocess.run([exe, script, '--hours', '6', '--include-products', '--product-hours', '24'],
                           cwd=repo, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=180)
    except Exception as e:
        print('  ⚠ 判龄门跑不起来：%s' % e)
        return
    out = (r.stdout or '').strip() or (r.stderr or '').strip()
    for line in out.splitlines():
        print('  ' + line)
    if '未提交的代码/规则文件' in out and '超阈值 0 个' not in out:
        print('  ↑ 有超过 6h 的代码/规则改动：收尾前当场处理（提交 / 临时文件/pending-*.md 写明等什么 / 明确豁免）')


def do_wrapup(repo, tidy=False):
    if not gen_release.is_repo(repo):
        print('❌ 不是 git 仓库：%s' % repo)
        print('   派生收尾的事实源就是 git 历史；新机请先恢复 .git（见 规范/发布打包与迁移.md「远端与备份」节）或显式跑 gen_release.py --write --repo <仓>')
        return 1
    files = dirty_code_files(repo)
    st = gen_release.check(repo)

    if tidy:
        print('== [0] 瘦身（--tidy 显式要求）==')
        py = sys.executable
        r = subprocess.run([py, os.path.join(HERE, 'tidy_workspace.py'), '--apply'], cwd=repo)
        if r.returncode != 0:
            print('❌ 瘦身失败（退出码 %d）——先修它再收尾，别带着半瘦身状态派生版本' % r.returncode)
            return 1

    print('== [1] 盘点 ==')
    print('  工作区改动的代码/规则文件：%d 个%s' % (len(files), ('（' + '、'.join(files[:6]) + ('…' if len(files) > 6 else '') + '）') if files else ''))
    print('  派生校验现状：%s（在库 %s / HEAD 派生 %s）' % (st['status'], st.get('in_repo') or '?', st.get('derived') or '?'))
    print('  判龄（与 selfcheck 1c 同源；产物只报不判负）：')
    dirty_age_report(repo)

    if not files and st['status'] == 'ok':
        print('✅ 无需收尾：工作区（代码/规则路径）干净，版本与 CHANGELOG 均为最新派生（%s）。' % st.get('in_repo', '?'))
        return 0
    if st['status'] == 'skip':
        print('⚠ 派生校验降级（%s），仍继续收尾写入。' % st.get('reason', ''))

    print('== [2] 派生写入（gen_release --write）==')
    rc = gen_release.write(repo)
    if rc != 0:
        print('❌ 派生写入失败——收尾中止（不许带着旧版本号提交）')
        return rc

    print('== [3] 提交指令（wrapup 绝不自动提交——多会话并行，边界只有你知道）==')
    changed = [f for f in files if not f.endswith(('VERSION.json',))] + ['publish-pipeline/VERSION.json', 'CHANGELOG.md']
    print('  runtime\\git\\cmd\\git.exe add -- ' + ' '.join('"%s"' % c for c in dict.fromkeys(changed)))
    print('  runtime\\git\\cmd\\git.exe commit -m "feat/fix/docs(范围): 摘要"')
    print('  ⚠ 只加**你自己这轮动过的**路径（禁 git add -A，会把并行会话的半成品提走）；')
    print('    提交信息必须信号格式（feat/fix/docs/chore(范围): …），禁 chore(版本号): 前缀——仪式格式会被派生计数排除、版本号对不上。')

    print('== [4] 人工项（按本轮改动触发；每条都可直接复制）==')
    print_hints(hints_for(files, repo))

    print('== [5] 提交之后 ==')
    print('  校验：runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py --verify（应报派生一致；加 --full 连 selfcheck 一起跑）')
    return 0


def do_verify(repo, full=False):
    if not gen_release.is_repo(repo):
        print('❌ 不是 git 仓库：%s —— 校验不了派生一致性' % repo)
        return 1
    st = gen_release.check(repo)
    tag = {'ok': '✅', 'ahead': '⚠', 'stale': '❌', 'bad': '❌', 'skip': '⚠'}[st['status']]
    print('%s 派生一致性：%s（在库 %s / HEAD 派生 %s）' % (tag, st['status'], st.get('in_repo') or '?', st.get('derived') or '?'))
    if st.get('reason'):
        print('   ' + st['reason'])
    if st.get('fix'):
        print('   修复：' + st['fix'])
    dirty = [f for f in (st.get('dirty') or [])]
    if dirty:
        print('⚠ 仍有 %d 个代码/规则文件已改未提交：%s' % (len(dirty), '、'.join(dirty[:5]) + ('…' if len(dirty) > 5 else '')))
        print_hints(hints_for(dirty, repo))
    rc = 0 if st['status'] in ('ok', 'skip') else 1
    if full:
        print('== 全量 selfcheck（--full）==')
        node = os.path.join(repo, 'runtime', 'node', 'node.exe')
        r = subprocess.run([node if os.path.isfile(node) else 'node', os.path.join(repo, 'runtime', 'selfcheck.js')], cwd=repo)
        rc = rc or (0 if r.returncode == 0 else 1)
    return rc


def main():
    ap = argparse.ArgumentParser(description='收尾器：派生升号 + 提交指令 + 人工项提示（正本规则见文件头注）')
    ap.add_argument('--repo', default=ROOT_DEFAULT)
    ap.add_argument('--verify', action='store_true', help='提交之后跑：校验派生一致性')
    ap.add_argument('--full', action='store_true', help='--verify 时连全量 selfcheck 一起跑')
    ap.add_argument('--tidy', action='store_true', help='收尾前先跑瘦身 tidy_workspace.py --apply（会删文件，须显式要求）')
    a = ap.parse_args()
    repo = os.path.abspath(a.repo)
    if a.verify:
        sys.exit(do_verify(repo, full=a.full))
    sys.exit(do_wrapup(repo, tidy=a.tidy))


if __name__ == '__main__':
    main()
