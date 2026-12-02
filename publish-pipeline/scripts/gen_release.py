# -*- coding: utf-8 -*-
"""gen_release.py —— 版本号与 CHANGELOG 从 git 历史派生（1013 立，取代 bump_version.py 手工升号仪式）

为什么立（取证）：全仓 895 笔提交里 288 笔（32.2%）是纯仪式（`chore(版本号): 升…` + `chore: 重导出
CHANGELOG`），一个逻辑改动平均 3 笔提交、"改了什么"被抄 4 份（提交信息/bump 提交/VERSION.json
changes/CHANGELOG.md）。审计结论＝**派生优于维护**：单一事实源 = git 历史，版本号与 CHANGELOG 都
是它的函数，不再手喂摘要、不再单独提交仪式笔。（背景全文＝《WorkbuddyWorkSpace-规则AI效率审计.md》）

派生规则（**唯一正本就在本文件**；旧 check_version_freshness.js 的 CODE_PATHSPEC 已随 1013 重写迁到这里）：
  · 信号提交 = 提交信息不匹配 RITUAL_PATTERNS（升号/重导出仪式）**且**动了 CODE_PATHSPEC（代码/规则
    路径，数据类排除——progress.json 等被定时任务天天改写，算进来版本号会跟内容生产瞎涨）。
  · HEAD 派生版本 = `<D>-r<N>`：D = 最新一笔信号提交的日期，N = D 当天的信号提交笔数。
    语义与 0912 旧约定「r 号 = 当天第几批改动、跨天回 r1」兼容，只是"批"从手工升号次数变成提交数。
  · 写入模式（收尾）= 预告式：D' = 今天（墙钟），N' = 今天信号提交数 + 1（+1 = 即将发生的那笔收尾
    提交；提交后 HEAD 派生恰好等于写入值，--check 自洽）。收尾提交信息必须用信号格式
    （feat/fix/docs/chore(范围): …），**禁用** `chore(版本号):`/`chore: 重导出 CHANGELOG` 前缀——
    那会被当仪式排除、计数差一，--check 会红给你看。
  · CHANGELOG.md = 全部信号提交按 conventional 类型分组渲染；头部 `<!-- derive-base: <hash> -->`
    记录生成时的 HEAD。check 用它做**收尾自指容忍**：base..HEAD 的信号提交若只有 1 笔且它动了
    VERSION.json（＝收尾提交本身），CHANGELOG 视为最新（它生成于那笔提交之前，天然记不到自己）。
  · 版本格式 `<YYYY.MM.DD>-r<N>` 字面**不变**：apply_update_package.py 的防回滚闸、更新包命名、
    9876 徽标都按这个格式解析（0922 事故后立的闸，别动它的契约）。

用法：
  python scripts/gen_release.py                 # 只读：打印 HEAD 派生结果与在库值对比
  python scripts/gen_release.py --write         # 收尾写入：VERSION.json(version/date) + CHANGELOG.md；绝不提交
  python scripts/gen_release.py --check         # 校验在库版本与 CHANGELOG 是最新派生（供 selfcheck/freshness 调）
  python scripts/gen_release.py --check --json  # 同上，机器可读
  python scripts/gen_release.py --recent 5      # 最近 5 笔信号提交摘要（make_update_package 的「变更」行用）
  python scripts/gen_release.py --selftest      # 正反夹具（临时 git 仓库自证能红）
  python scripts/gen_release.py --repo <dir>    # 指定仓库根（默认从自身位置反推，不写死盘符）
退出码：--check 时 0=ok/skip/ahead 1=stale/bad；--selftest 时 0=全过 2=有断言失败；其余 0/非0=成败。
零副作用纪律：默认只读；--write 只写 VERSION.json 与 CHANGELOG.md 两个文件；任何模式都绝不 git commit。
"""
import argparse
import collections
import datetime
import io
import json
import os
import re
import subprocess
import sys

# 1012 同口径：被管道捕获时控制台是 GBK(936)，打印 ⚠/✅ 会 UnicodeEncodeError 打断整个脚本。
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))            # publish-pipeline/scripts
PIPE = os.path.dirname(HERE)                                 # publish-pipeline
ROOT_DEFAULT = os.path.dirname(PIPE)                         # 工作空间根（从自身位置反推，禁写死）

VERSION_REL = os.path.join('publish-pipeline', 'VERSION.json')
CHANGELOG_REL = 'CHANGELOG.md'

# 仪式提交（派生时排除；这两类提交在派生模式下不再需要存在）
RITUAL_PATTERNS = [
    re.compile(r'^chore\(版本号\)'),
    re.compile(r'^chore[:：]\s*重导出\s*CHANGELOG'),
]

# 「代码/规则」路径 = 升号对它有意义的提交范围（数据类排除，正本自 check_version_freshness.js 迁入）
CODE_PATHSPEC = [
    'publish-pipeline', 'runtime', '工具脚本', '规范', 'AGENTS.md', '.workbuddy/skills',
    ':(exclude)publish-pipeline/out', ':(exclude)publish-pipeline/profiles', ':(exclude)publish-pipeline/input',
    ':(exclude)publish-pipeline/auth-state', ':(exclude)publish-pipeline/auth-state/*',
    ':(exclude)publish-pipeline/progress.json', ':(exclude)publish-pipeline/daily-run-log.json',
    ':(exclude)publish-pipeline/tenant_b-batch-ledger.json',
]

TYPE_ORDER = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'style', 'data', 'tools']
TYPE_LABEL = {
    'feat': '新功能', 'fix': '修复', 'perf': '性能', 'refactor': '重构',
    'docs': '文档/规则', 'test': '测试/门禁', 'build': '构建', 'ci': 'CI',
    'chore': '杂项', 'style': '格式', 'data': '数据', 'tools': '工具', 'other': '其它',
}
CONV = re.compile(r'^([a-z]+)(\([^)]*\))?(!?)[:：]\s*(.*)$')
VER_RE = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
BASE_MARK_RE = re.compile(r'<!--\s*derive-base:\s*([0-9a-f]{7,40})\s*-->')
SEP_REC = '\x1e'
SEP_FIELD = '\x1f'


def git_exe(repo):
    p = os.path.join(repo, 'runtime', 'git', 'cmd', 'git.exe')
    return p if os.path.isfile(p) else 'git'


def git(repo, args, env_extra=None, timeout=60):
    """一律 cwd=repo 不用 -C（0921 实测：git.exe 与仓库跨盘时 -C 直接失败）。失败返回 None。"""
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
    if env_extra:
        env.update(env_extra)
    try:
        r = subprocess.run([git_exe(repo)] + args, cwd=repo, capture_output=True,
                           encoding='utf-8', errors='replace', timeout=timeout, env=env)
    except Exception:
        return None
    if r.returncode != 0:
        return None
    return r.stdout or ''


def is_repo(repo):
    out = git(repo, ['rev-parse', '--is-inside-work-tree'])
    return bool(out and out.strip() == 'true')


def is_ritual(subject):
    return any(p.search(subject) for p in RITUAL_PATTERNS)


def parse_conventional(subject):
    m = CONV.match(subject)
    if m:
        return m.group(1).lower(), (m.group(2) or '').strip('()'), bool(m.group(3)), m.group(4).strip()
    return 'other', '', False, subject.strip()


def log_commits(repo, rev='HEAD', pathspec=None, extra=None):
    """git log → [{h,date,subject}]（时间倒序）。pathspec=None 时不加路径过滤。"""
    args = ['log', rev, '--date=short', '--pretty=format:%h' + SEP_FIELD + '%ad' + SEP_FIELD + '%s' + SEP_REC]
    if extra:
        args = ['log'] + extra + [rev, '--date=short', '--pretty=format:%h' + SEP_FIELD + '%ad' + SEP_FIELD + '%s' + SEP_REC]
    if pathspec:
        args += ['--'] + pathspec
    raw = git(repo, args, timeout=120)
    if raw is None:
        return None
    out = []
    for rec in raw.split(SEP_REC):
        rec = rec.strip('\n')
        if not rec.strip():
            continue
        parts = rec.split(SEP_FIELD)
        if len(parts) < 3:
            continue
        out.append({'h': parts[0], 'date': parts[1], 'subject': parts[2]})
    return out


def collect(repo, rev='HEAD'):
    """返回 (all_commits, signal_commits)；git 不可用时 (None, None)。
    signal = 动代码/规则路径 且 非仪式提交。"""
    allc = log_commits(repo, rev=rev)
    if allc is None:
        return None, None
    codec = log_commits(repo, rev=rev, pathspec=CODE_PATHSPEC)
    if codec is None:
        return None, None
    signal = [c for c in codec if not is_ritual(c['subject'])]
    return allc, signal


def derive_head(signal):
    """HEAD 态派生：D=最新信号提交日期，N=D 当天信号笔数。无信号提交返回 None。"""
    if not signal:
        return None
    d = signal[0]['date']
    n = sum(1 for c in signal if c['date'] == d)
    return '%s-r%d' % (d.replace('-', '.'), n)


def derive_write(signal):
    """收尾写入派生：D'=今天（墙钟），N'=今天信号提交数+1（+1=即将提交的收尾笔）。"""
    today = datetime.date.today().strftime('%Y-%m-%d')
    n = sum(1 for c in (signal or []) if c['date'] == today)
    return '%s-r%d' % (today.replace('-', '.'), n + 1)


def ver_tuple(v):
    m = VER_RE.match((v or '').strip())
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))) if m else None


def render_changelog(allc, signal, version_str, base_hash):
    """纯函数渲染（字节可复现；不含墙钟——同一 base 重渲两次必须一致，否则 --check 会假红）。"""
    ritual_n = sum(1 for c in (allc or []) if is_ritual(c['subject']))
    total = len(allc or [])
    grouped = collections.OrderedDict()
    for c in (signal or []):
        typ, scope, bang, desc = parse_conventional(c['subject'])
        grouped.setdefault(typ, []).append((c, scope, bang, desc))
    m = VER_RE.match(version_str or '')
    if m:
        d_iso = '%s-%s-%s' % (m.group(1), m.group(2), m.group(3))
        n_day = sum(1 for c in (signal or []) if c['date'] == d_iso)
        ver_note = '派生＝%s 当天 %d 笔信号提交' % (d_iso, n_day)
    else:
        ver_note = '（版本串不是 <YYYY.MM.DD>-r<N> 派生形态）'
    L = []
    L.append('# CHANGELOG（从 git 提交历史自动派生）')
    L.append('')
    L.append('> 事实源＝git 提交历史。信号提交＝动过代码/规则路径（publish-pipeline/runtime/工具脚本/规范/AGENTS.md/.workbuddy\\skills，')
    L.append('> 数据类排除）且非升号仪式的提交。本文件由 `publish-pipeline/scripts/gen_release.py --write` 派生写入（收尾器 `wrapup.py` 会自动调），')
    L.append('> **勿手改**——手改会被 `--check` 判红。派生规则正本＝gen_release.py 头注。')
    L.append('> 旧手工摘要（VERSION.json 的 changes 数组，2026-08~2026-10-13 共 534 条）已于 1013 移出运行时配置；')
    L.append('> 全文在 git 历史：`git log -p --follow -- publish-pipeline/VERSION.json`。')
    L.append('<!-- derive-base: %s -->' % (base_hash or ''))
    L.append('')
    L.append('当前版本：**%s**（%s；格式契约＝apply_update_package.py 防回滚闸/更新包命名/9876 徽标，字面不变）' % (version_str or '?', ver_note))
    L.append('')
    L.append('统计：全部提交 %d 笔 → 信号 %d 笔；已过滤仪式提交 %d 笔（占全部 %.1f%%，派生模式下不再产生）'
             % (total, len(signal or []), ritual_n, 100.0 * ritual_n / total if total else 0))
    L.append('')
    L.append('---')
    for typ in TYPE_ORDER + [t for t in grouped if t not in TYPE_ORDER]:
        if typ not in grouped:
            continue
        rows = grouped[typ]
        L.append('')
        L.append('## %s（%s） · %d 条' % (TYPE_LABEL.get(typ, typ), typ, len(rows)))
        L.append('')
        for c, scope, bang, desc in rows:
            flag = ' **[破坏性]**' if bang else ''
            sc = ('**%s** ' % scope) if scope else ''
            L.append('- %s`%s` %s（%s）%s' % (sc, c['h'], desc, c['date'], flag))
    return '\n'.join(L) + '\n'


def read_version_file(repo):
    p = os.path.join(repo, VERSION_REL)
    try:
        with io.open(p, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def read_changelog(repo):
    p = os.path.join(repo, CHANGELOG_REL)
    if not os.path.isfile(p):
        return None
    with io.open(p, 'r', encoding='utf-8', newline='') as f:
        return f.read()


def norm_eol(s):
    return (s or '').replace('\r\n', '\n')


def head_hash(repo):
    out = git(repo, ['rev-parse', 'HEAD'])
    return (out or '').strip() or None


def commit_touches(repo, h, rel_git):
    out = git(repo, ['show', '--name-only', '--pretty=format:', h])
    if out is None:
        return False
    return any(ln.strip() == rel_git for ln in out.splitlines())


def check(repo):
    """返回 dict：status/version_status/changelog_status/derived/in_repo/reason/fix。
    status 取两侧最差：ok < skip < ahead < stale < bad。"""
    ORDER = {'ok': 0, 'skip': 1, 'ahead': 2, 'stale': 3, 'bad': 4}
    res = {'status': 'skip', 'version_status': 'skip', 'changelog_status': 'skip',
           'derived': '', 'in_repo': '', 'reason': '', 'fix': ''}
    if not os.path.isdir(os.path.join(repo, '.git')) or not is_repo(repo):
        res['reason'] = '不是 git 仓库（整体包分发不带 .git，新机降级属正常，不误报）'
        return res
    allc, signal = collect(repo)
    if signal is None:
        res['reason'] = 'git 不可用（runtime\\git 与 PATH 都取不到）'
        return res
    vf = read_version_file(repo)
    if vf is None:
        res['version_status'] = 'bad'
        res['reason'] = '读不到/解析不了 publish-pipeline/VERSION.json'
        res['fix'] = '恢复＝runtime\\git\\cmd\\git.exe checkout -- publish-pipeline/VERSION.json；再跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write'
    else:
        res['in_repo'] = vf.get('version', '')
        derived = derive_head(signal)
        res['derived'] = derived or '(无信号提交)'
        tv, td = ver_tuple(vf.get('version')), ver_tuple(derived) if derived else None
        if not tv:
            res['version_status'] = 'bad'
            res['reason'] = 'VERSION.json 的 version 不是 <YYYY.MM.DD>-r<N> 形式：%r' % vf.get('version')
            res['fix'] = '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write 重写为派生值'
        elif not td:
            res['version_status'] = 'skip'
            res['reason'] = '仓库还没有信号提交（无派生基准）'
        elif tv == td:
            res['version_status'] = 'ok'
        elif tv < td:
            res['version_status'] = 'stale'
            res['reason'] = '版本滞后：HEAD 派生 %s > 在库 %s（派生之后又有代码/规则提交没收尾）' % (derived, vf.get('version'))
            res['fix'] = '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（或 gen_release.py --write 后把 VERSION.json+CHANGELOG.md 随代码一笔提交）'
        else:
            res['version_status'] = 'ahead'
            res['reason'] = '版本超前：在库 %s > HEAD 派生 %s（收尾在途——已 --write 未提交；提交后即自洽）' % (vf.get('version'), derived)
            res['fix'] = '把 publish-pipeline/VERSION.json 与 CHANGELOG.md 随本轮改动一起提交；若悬空已久（上个会话没收尾），重跑 gen_release.py --write 再提交'
    # CHANGELOG 侧
    cl = read_changelog(repo)
    if cl is None:
        res['changelog_status'] = 'stale'
        res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 不存在'
        res['fix'] = res['fix'] or '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write'
    else:
        bm = BASE_MARK_RE.search(cl)
        if not bm:
            res['changelog_status'] = 'bad'
            res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 没有 derive-base 标记（旧手工形态或被手改）'
            res['fix'] = '跑 runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --write 切换为派生形态（旧内容在 git 历史）'
        else:
            base = bm.group(1)
            if git(repo, ['cat-file', '-e', base + '^{commit}']) is None:
                res['changelog_status'] = 'bad'
                res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'derive-base %s 在仓库里找不到（历史被重写/amend？）' % base[:12]
                res['fix'] = '重跑 gen_release.py --write 以当前 HEAD 重新派生'
            else:
                allb, sigb = collect(repo, rev=base)
                expect = render_changelog(allb, sigb, res['in_repo'] or (read_version_file(repo) or {}).get('version', ''), base)
                if norm_eol(cl) != norm_eol(expect):
                    res['changelog_status'] = 'bad'
                    res['reason'] = (res['reason'] + '；' if res['reason'] else '') + 'CHANGELOG.md 与按 derive-base 重渲的派生结果不一致（派生物被手改）'
                    res['fix'] = '重跑 gen_release.py --write（派生物手改无效，改动请落在提交信息里）'
                else:
                    after = log_commits(repo, extra=['%s..HEAD' % base], pathspec=CODE_PATHSPEC) or []
                    after_sig = [c for c in after if not is_ritual(c['subject'])]
                    if not after_sig:
                        res['changelog_status'] = 'ok'
                    elif len(after_sig) == 1 and commit_touches(repo, after_sig[0]['h'], VERSION_REL.replace('\\', '/')):
                        res['changelog_status'] = 'ok'   # 收尾自指容忍：那 1 笔就是写 CHANGELOG 的收尾提交本身
                    else:
                        res['changelog_status'] = 'stale'
                        res['reason'] = (res['reason'] + '；' if res['reason'] else '') + ('CHANGELOG 落后：derive-base 之后有 %d 笔信号提交没进派生' % len(after_sig))
                        res['fix'] = '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（或 gen_release.py --write + 一笔提交）'
    worst = 'ok'
    for k in ('version_status', 'changelog_status'):
        if ORDER[res[k]] > ORDER[worst]:
            worst = res[k]
    res['status'] = worst
    # 附带情报（不算负项）：代码/规则路径已改未提交的文件——收尾常漏在这一步（1c 的黄项提示消费它）
    st = git(repo, ['status', '--porcelain', '--'] + CODE_PATHSPEC) or ''
    res['dirty'] = [ln[3:].strip().strip('"') for ln in st.splitlines()
                    if ln.strip() and not ln.strip().endswith('VERSION.json')]
    if not res['reason']:
        res['reason'] = {'ok': '版本与 CHANGELOG 均为最新派生', 'skip': '环境降级（见 reason）',
                         'ahead': '收尾在途', 'stale': '待收尾派生', 'bad': '派生形态被破坏'}[worst]
    return res


def write(repo, quiet=False):
    say = (lambda *a: None) if quiet else print
    if not is_repo(repo):
        say('❌ --write 需要 git 仓库（派生的事实源就是 git 历史）：', repo)
        return 1
    allc, signal = collect(repo)
    if signal is None:
        say('❌ git 不可用，无法派生')
        return 1
    base = head_hash(repo)
    version = derive_write(signal)
    if not version:
        say('❌ 派生不出版本（无信号提交且今天也没收尾）——先提交代码')
        return 1
    today = version.split('-r')[0].replace('.', '-')
    # VERSION.json：瘦身形态（1013 起 changes 数组移出运行时配置，历史全交 git + 派生 CHANGELOG）
    vpath = os.path.join(repo, VERSION_REL)
    old = read_version_file(repo) or {}
    dropped = len(old.get('changes') or [])
    data = collections.OrderedDict()
    data['version'] = version
    data['date'] = today
    data['releaseTool'] = ('版本号与 CHANGELOG 由 publish-pipeline/scripts/gen_release.py 从 git 历史派生（1013 起）；'
                           '收尾＝runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py。'
                           '别手改本文件的 version/date：机器算比人记可靠（0911-0912 两次手改都漂过）。'
                           '校验＝gen_release.py --check（selfcheck 1c 接线）。')
    if old.get('requires'):
        data['requires'] = old['requires']
    with io.open(vpath, 'w', encoding='utf-8', newline='') as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2))
    # CHANGELOG.md：按 HEAD（=base）派生渲染；收尾提交后 --check 的自指容忍会认账
    text = render_changelog(allc, signal, version, base)
    cpath = os.path.join(repo, CHANGELOG_REL)
    with io.open(cpath, 'w', encoding='utf-8', newline='') as f:
        f.write(text)
    say('派生版本    :', version, '（今天信号提交 %d 笔 + 收尾 1 笔；base=%s）'
        % (sum(1 for c in (signal or []) if c['date'] == today), (base or '')[:12]))
    say('已写入      :', VERSION_REL, ('（changes 数组 %d 条已移出——历史见 git log -p -- publish-pipeline/VERSION.json）' % dropped) if dropped else '')
    say('已写入      :', CHANGELOG_REL, '（%d 字节，%d 笔信号提交）' % (len(text.encode('utf-8')), len(signal or [])))
    say('')
    say('下一步＝把这两个文件随本轮改动**一笔提交**（提交信息用信号格式，禁 chore(版本号): 前缀）：')
    say('  runtime\\git\\cmd\\git.exe add -- <本轮改动路径> publish-pipeline/VERSION.json CHANGELOG.md')
    say('  runtime\\git\\cmd\\git.exe commit -m "feat/fix/docs(范围): 摘要"')
    say('提交后校验：runtime\\python\\python.exe publish-pipeline\\scripts\\gen_release.py --check')
    return 0


def recent(repo, n):
    allc, signal = collect(repo)
    if signal is None:
        print('(git 不可用)')
        return 1
    for c in signal[:n]:
        print('- %s %s %s' % (c['date'], c['h'], c['subject']))
    return 0


# ────────────────────────── 正反自测（临时 git 仓库，逐例证明能红） ──────────────────────────

def selftest():
    import tempfile
    import shutil
    tmp = tempfile.mkdtemp(prefix='genrelease-selftest-')
    passed, failed = 0, 0

    def assert_(name, cond, got=''):
        nonlocal passed, failed
        if cond:
            passed += 1
            print('  [OK]   ' + name)
        else:
            failed += 1
            print('  [NG]   ' + name + ' —— 实测 ' + repr(got)[:300])

    def sh(repo, args, env_extra=None):
        env = dict(os.environ, GIT_TERMINAL_PROMPT='0')
        if env_extra:
            env.update(env_extra)
        r = subprocess.run([git_exe(repo)] + args, cwd=repo, capture_output=True,
                           encoding='utf-8', errors='replace', env=env)
        return r

    IDENT = ['-c', 'user.email=t@t', '-c', 'user.name=T', 'commit.gpgsign=false']

    def mkrepo(name):
        d = os.path.join(tmp, name)
        os.makedirs(d, exist_ok=True)
        sh(d, ['init', '-q', '-b', 'main'])
        return d

    def wfile(d, rel, text):
        p = os.path.join(d, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with io.open(p, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)

    def commit(d, msg, date_iso=None):
        sh(d, ['add', '-A'])
        env = None
        if date_iso:
            env = {'GIT_AUTHOR_DATE': date_iso + 'T12:00:00', 'GIT_COMMITTER_DATE': date_iso + 'T12:00:00'}
        return sh(d, ['-c', 'user.email=t@t', '-c', 'user.name=T', '-c', 'commit.gpgsign=false',
                      'commit', '-q', '--allow-empty', '-m', msg], env_extra=env)

    def do_write(d):
        """调用 write()（导入本模块自身逻辑，避免子进程编码干扰；quiet 免打印噪音混进自测输出）。"""
        return write(d, quiet=True)

    try:
        g = sh(tmp, ['--version'])
        if g.returncode != 0:
            print('  [SKIP] git 不可用，跳过自测')
            print('\n--selftest 0/0（git 缺失）')
            return 0
        today = datetime.date.today().strftime('%Y-%m-%d')
        yesterday = (datetime.date.today() - datetime.timedelta(days=1)).strftime('%Y-%m-%d')

        # ① 收尾闭环：代码提交 → write → 收尾提交 → check 必须 ok（版本+CHANGELOG 双侧）
        A = mkrepo('a')
        wfile(A, 'publish-pipeline/code.js', '// v1\n')
        commit(A, 'feat(管线): 第一笔代码', date_iso=yesterday)
        wfile(A, VERSION_REL, json.dumps({'version': yesterday.replace('-', '.') + '-r1', 'date': yesterday}))
        commit(A, 'fix(管线): 第二笔代码', date_iso=today)
        assert_('write 模式退出 0', do_write(A) == 0)
        vf = read_version_file(A)
        assert_('写入版本 = 今天-r2（今天信号 1 笔 + 收尾 1 笔）', vf and vf.get('version') == today.replace('-', '.') + '-r2', vf)
        r = check(A)
        assert_('写入后未提交 → ahead（收尾在途，不误红）', r['status'] == 'ahead' and r['version_status'] == 'ahead', r)
        commit(A, 'chore(收尾): 派生版本与 CHANGELOG 随代码提交')
        r = check(A)
        assert_('收尾提交后 → 全绿 ok（自指容忍生效）', r['status'] == 'ok', r)
        assert_('HEAD 派生 == 在库版本', r['derived'] == r['in_repo'] == today.replace('-', '.') + '-r2', r)

        # ② 改了代码不收尾 → 必须 stale（版本与 CHANGELOG 都追不上）
        wfile(A, 'publish-pipeline/code.js', '// v2\n')
        commit(A, 'feat(管线): 改代码没收尾')
        r = check(A)
        assert_('代码提交未收尾 → stale（能红）', r['status'] == 'stale' and r['version_status'] == 'stale' and r['changelog_status'] == 'stale', r)

        # ③ 数据类提交不计入派生（progress.json 天天被定时任务改写，版本号不许跟着涨）
        B = mkrepo('b')
        wfile(B, 'publish-pipeline/code.js', '// v1\n')
        commit(B, 'feat: 代码')
        do_write(B)
        commit(B, 'chore(收尾): 派生')
        before = read_version_file(B).get('version')
        wfile(B, 'publish-pipeline/progress.json', '{"tick":1}\n')
        commit(B, 'data: 定时任务台账')
        r = check(B)
        assert_('数据类提交（progress.json）不计入 → 仍 ok', r['status'] == 'ok' and r['derived'] == before, r)

        # ④ 仪式提交不计入（历史兼容：chore(版本号) 不许把 r 号顶大）
        wfile(B, 'publish-pipeline/VERSION.json', json.dumps({'version': before}))
        commit(B, 'chore(版本号): 升 %s（历史仪式形态）' % before)
        r = check(B)
        assert_('仪式提交（chore(版本号)）不计入 → 仍 ok', r['status'] == 'ok' and r['derived'] == before, r)

        # ⑤ 跨天回 r1（0912 约定的派生等价物）
        C = mkrepo('c')
        wfile(C, 'publish-pipeline/code.js', '// v1\n')
        commit(C, 'feat: 昨天第一笔', date_iso=yesterday)
        wfile(C, 'publish-pipeline/code.js', '// v2\n')
        commit(C, 'feat: 昨天第二笔', date_iso=yesterday)
        _, sigC = collect(C)
        assert_('昨天 2 笔信号 → HEAD 派生 = 昨天-r2', derive_head(sigC) == yesterday.replace('-', '.') + '-r2', derive_head(sigC))
        wfile(C, 'publish-pipeline/code.js', '// v3\n')
        commit(C, 'feat: 今天第一笔', date_iso=today)
        _, sigC = collect(C)
        assert_('今天新提交 → HEAD 派生翻到 今天-r1（跨天回 r1）', derive_head(sigC) == today.replace('-', '.') + '-r1', derive_head(sigC))

        # ⑥ CHANGELOG 手改 → bad（派生物不许手改）
        D = mkrepo('d')
        wfile(D, 'publish-pipeline/code.js', '// v1\n')
        commit(D, 'feat: 代码')
        do_write(D)
        commit(D, 'chore(收尾): 派生')
        p = os.path.join(D, CHANGELOG_REL)
        with io.open(p, 'a', encoding='utf-8') as f:
            f.write('\n手改的一行\n')
        r = check(D)
        assert_('CHANGELOG 被手改 → bad（能红）', r['changelog_status'] == 'bad' and r['status'] == 'bad', r)

        # ⑦ 旧形态 CHANGELOG（无 derive-base）→ bad
        E = mkrepo('e')
        wfile(E, 'publish-pipeline/code.js', '// v1\n')
        wfile(E, CHANGELOG_REL, '# CHANGELOG\n\n## #1\n\n旧手工形态\n')
        wfile(E, VERSION_REL, json.dumps({'version': today.replace('-', '.') + '-r1', 'date': today}))
        commit(E, 'feat: 代码 + 旧形态日志')
        r = check(E)
        assert_('旧手工形态 CHANGELOG → bad（提示切派生）', r['changelog_status'] == 'bad', r)

        # ⑧ 非 git 目录 → skip（新机/整体包降级，不误报）
        F = os.path.join(tmp, 'f')
        os.makedirs(os.path.join(F, 'publish-pipeline'), exist_ok=True)
        wfile(F, VERSION_REL, json.dumps({'version': '2026.10.13-r1', 'date': '2026-10-13'}))
        r = check(F)
        assert_('非 git 仓库 → skip（降级不误报）', r['status'] == 'skip', r)

        # ⑨ 渲染幂等：同一 base 渲两次字节一致（--check 的字节比对靠这条）
        allD, sigD = collect(D)
        t1 = render_changelog(allD, sigD, '2026.10.13-r1', head_hash(D))
        t2 = render_changelog(allD, sigD, '2026.10.13-r1', head_hash(D))
        assert_('渲染幂等（同 base 两次字节一致）', t1 == t2)

        # ⑩ version 格式坏 → bad
        G = mkrepo('g')
        wfile(G, 'publish-pipeline/code.js', '// v1\n')
        wfile(G, VERSION_REL, json.dumps({'version': 'oops', 'date': today}))
        commit(G, 'feat: 代码')
        r = check(G)
        assert_('version 格式坏 → bad（能红）', r['version_status'] == 'bad' and r['status'] == 'bad', r)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print('\n--selftest %d/%d' % (passed, passed + failed))
    return 2 if failed else 0


def main():
    ap = argparse.ArgumentParser(description='版本号与 CHANGELOG 从 git 历史派生（正本规则见文件头注）')
    ap.add_argument('--repo', default=ROOT_DEFAULT)
    ap.add_argument('--write', action='store_true', help='收尾写入 VERSION.json + CHANGELOG.md（绝不提交）')
    ap.add_argument('--check', action='store_true', help='校验在库版本与 CHANGELOG 是最新派生')
    ap.add_argument('--json', action='store_true', help='--check 输出 JSON（check_version_freshness.js 消费）')
    ap.add_argument('--recent', type=int, default=0, metavar='N', help='打印最近 N 笔信号提交摘要')
    ap.add_argument('--selftest', action='store_true')
    a = ap.parse_args()

    if a.selftest:
        sys.exit(selftest())
    repo = os.path.abspath(a.repo)
    if a.recent:
        sys.exit(recent(repo, a.recent))
    if a.write:
        sys.exit(write(repo))
    if a.check:
        r = check(repo)
        if a.json:
            print(json.dumps(r, ensure_ascii=False, indent=2))
        else:
            tag = {'ok': '[OK]', 'skip': '[SKIP]', 'ahead': '[WARN]', 'stale': '[NG]', 'bad': '[NG]'}[r['status']]
            print('%s   版本派生校验：%s（在库 %s / HEAD 派生 %s）' % (tag, r['status'], r['in_repo'] or '?', r['derived'] or '?'))
            print('       version=%s changelog=%s' % (r['version_status'], r['changelog_status']))
            if r['reason']:
                print('       ' + r['reason'])
            if r['fix']:
                print('       修复：' + r['fix'])
        sys.exit(0 if r['status'] in ('ok', 'skip', 'ahead') else 1)
    # 默认只读：打印派生结果与在库值对比
    if not is_repo(repo):
        print('不是 git 仓库：', repo)
        sys.exit(1)
    allc, signal = collect(repo)
    if signal is None:
        print('git 不可用')
        sys.exit(1)
    derived = derive_head(signal)
    vf = read_version_file(repo) or {}
    ritual_n = sum(1 for c in allc if is_ritual(c['subject']))
    print('仓库        :', repo)
    print('全部提交    : %d 笔（信号 %d / 仪式 %d，仪式占 %.1f%%）'
          % (len(allc), len(signal), ritual_n, 100.0 * ritual_n / len(allc) if allc else 0))
    print('HEAD 派生   :', derived or '(无信号提交)')
    print('收尾写入将是:', derive_write(signal), '（今天信号 +1）')
    print('在库 VERSION:', vf.get('version', '(读不到)'))
    sys.exit(0)


if __name__ == '__main__':
    main()
