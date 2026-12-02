# -*- coding: utf-8 -*-
"""
make_update_package.py —— 发布中心增量更新包打包脚本（开发机用）

用法:
  python scripts/make_update_package.py            # 按 VERSION.json 的版本号打包（工作区有未提交 payload 时会拒绝）
  python scripts/make_update_package.py 2026.09.07-r2   # 临时覆盖版本号
  python scripts/make_update_package.py --committed-only  # 只打 HEAD 已提交内容（并行会话未提交改动不进包）
  python scripts/make_update_package.py --allow-dirty      # 明确允许把未提交 payload 打进包（危险，仅调试）
  python scripts/make_update_package.py --allow-baseline-drift  # 跳过「客户机基线漂移」门（1109；默认开）
  python scripts/make_update_package.py --delete lib/old.js # 包内写 DELETE 条目，目标机应用时删除该旧文件（可重复）

打包范围（代码层 + 工作空间文本层白名单，运行状态一律不含）:
  目录: auth-manager/ lib/ platforms/ scripts/ sites/ cron/ opencode-client-config/
        references/ plugins/（publish-pipeline 下）
  根文件: index.js
          config.json package.json VERSION.json start-auth-manager.bat README.md
  工作空间根（包内加 _wsroot_/ 前缀，apply 映射回工作空间根）:
        恢复环境.bat AGENTS.md
        runtime/selfcheck.js runtime/setup-env.ps1
        规范/ 工具脚本/ .workbuddy/skills/
  ※ 新增顶层代码文件时，记得同步加进 INCLUDE_FILES / INCLUDE_WS_FILES

排除（即使在上列目录里）:
  auth-manager/auth-state/  node_modules/  __pycache__/  *.log  *.bak  .tmp*

输出: update-packages/PublishCenter-update-<版本>.zip（含 MANIFEST.txt 清单+SHA256）

写盘前验收（第二轮 P0，1023）:
  MANIFEST.txt 对**每一个**包内 payload 都写同一格式 `<rel>  <size> bytes  sha256=...`，
  包括根级引导副本 apply_update_package.py 与 更新说明.md；MANIFEST 自身不写 hash。
  打包出口自证：用 apply_update_package.py 的**同一份** MANIFEST 解析器回读刚写出的 zip，
  断言「清单条目集合 == 包内 payload 集合」且每条 size/sha256 与 zip 实际字节一致。
  ⚠ 不在这里另写一份哈希解析——解析器唯一正本是 apply_update_package.py。
"""
import os, sys, json, hashlib, zipfile, datetime, subprocess, re

# 1012：与 apply_update_package.py 的 r14 修复同口径——被管道捕获时控制台是 GBK(936)，
# 脚本里那些 ⚠/✅ 一 print 就 UnicodeEncodeError 把打包整个打断（触发实例：新增 EXCLUDE_FILES
# 条目后第一次走到 collect() 里那句 ⚠ 提示，当场崩在 line 66）。宁可显示成 ? 也不许因打印而失败。
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # publish-pipeline/
WS = os.path.dirname(ROOT)


def _ws_root():
    """ROOT 可能被测试/夹具临时改指；所有 git 操作都必须跟着 ROOT 走。"""
    return os.path.dirname(ROOT)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import package_provenance  # noqa: E402  （base 指纹与整包同一口径）
# 0914: 新增 sites/ —— 示例企业A官网(example.com)那条非浏览器发布链路
# 0928: 新增 cron/ —— 任务书/指针正本（客户机无人值守通道的"流程口径"层，改版必须能随更新包下行）
# 1028: 新增 references/ plugins/ —— 平台停用表与 OpenCode 插件也是代码层；不随包会让已部署机器永远停在旧版
INCLUDE_DIRS = ['auth-manager', 'lib', 'platforms', 'scripts', 'sites', 'cron',
                'opencode-client-config', 'references', 'plugins', 'rules']  # 1124：配图审核策略/迁移基线也随更新包
# 0929: opencode-client-config 加进白名单——客户机的 OpenCode 配置正本（providers 段/agents/skills）
# 此前只随整体包走，改 provider 配置到不了客户机；node_modules 已被 EXCLUDE_DIR_NAMES 全局排除，
# 凭据扫描 0929 实测 CLEAN（key 走 {env:}/auth.json 库，不在此目录）。装进用户目录仍需
# sync_opencode_config.ps1 -Apply（sync_deploy_share -Apply 已自动串这一步）。
INCLUDE_FILES = [
    # 0908: batch-publish.js 已归档至 _archive/202609/deprecated-batch-publish/，不再随更新包分发
    # 0917: generate.js（素材包）已删（用户定：知识库日新月异，留着过时链路只增加维护难度）
    # 0922: soft_push_rewrite.js 归档（0824 一次性软推替换脚本，输入 input/demo-geo-articles-v2-20260820.json
    #       已不存在 ⇒ 跑不起来；见 _archive/202609/retired-oneoff-0922/归档说明.md），不再随更新包分发
    'index.js',
    'config.json', 'package.json', 'VERSION.json',
    # 0908: MERGE-GUIDE.md 已于 0824 归档至 _archive/202609/scripts/，移除以免打包时告警
    'start-auth-manager.bat', 'stop-auth-manager.bat', 'README.md'
]
EXCLUDE_DIR_NAMES = {'node_modules', 'auth-state', '__pycache__', 'update-packages', '_update-backup'}
EXCLUDE_SUFFIX = ('.log', '.bak')
# 0920：整包侧 make_full_package.py 的 SKIP_FILES 与 verify_full_package.py 的 FORBIDDEN 都禁了这份
# （存着示例企业A官网后台明文密码），但更新包这条链一直没人接——INCLUDE_DIRS 从 0914 起含 sites，
# 于是**下一次打更新包就会把站点密码带出去**，且 apply 侧不保护它、会直接盖掉目标机自己那份。
EXCLUDE_FILES = {
    'sites/official-site/config.json',
    # 1012：enterprises.json 是**本机运行状态**、不是代码——它记着「这台机器服务哪些企业 + 9876 默认打开哪一家」。
    # 公司机那份 active=示例企业A，随包盖到客户机后，客户机授权中心一打开就是别家企业的卡片
    # （示例企业D客户机 1012 实测：14:15:53 探的还是 示例企业A.json，14:15:59 才有人把 active 改回示例企业D），
    # 人手一抖就把头条二维码扫进别人 profile。与 profiles/ auth-state/ 同性质 ⇒ 不随包走。
    'auth-manager/enterprises.json',
    # 1028：client-scope.json 与上面同一性质——它记「哪家企业×平台交给哪台客户机」，是**本机/本团队的运行状态**。
    # 随更新包发到别的机器，会让那台机照着开发机的承接关系拒发/拒授权（例如把示例企业D判给客户机 tenant_d）。
    'auth-manager/client-scope.json',
    # 1112：示例企业A顺企的**当日目标**与**发布队列**都是那台机器跑出来的运行状态
    # （shunqi_round_ledger.js 每班改写；queue 里是已发历史）。公司机这份只是镜像：
    # 随包下发会盖掉客户机自己的账，而示例企业D机还会多收一份别家的账（1112 示例企业D实测：
    # 每次 pull/apply 后要跑本地 prune_non_tenant_d.js 才清得干净）。
    # 与 enterprises.json / client-scope.json 同一性质 ⇒ 不随更新包走；整体包不受影响，
    # 换新机仍从整体包拿到初值，之后由本机账本自己维护。
    'cron/tenant_a-shunqi-daily-target.json',
    'cron/tenant_a-shunqi-queue.json',
}

KIND_NAME = 'package-kind.json'
KIND = {
    'schema': 2,
    'kind': 'incremental-update',
    'for': '已经部署过的工作空间：更新代码层 + 工作空间文本层（口径/工具脚本/skills）',
    'notFor': '首次部署 / 整机迁移 / 新电脑 —— 那些用整体迁移包 PublishCenter-V<N>.zip（解压整体包.bat）',
    'howToVerify': '包根有 package-kind.json = 增量更新包；有 打包清单.txt = 整体迁移包（判据只认包内条目）',
    'apply': 'python publish-pipeline/scripts/apply_update_package.py <this zip>；或先跑 migration_plan.py --packages <目录> 看版本计划',
    'contains': 'publish-pipeline 代码层 + 工作空间文本层（AGENTS.md/规范/工具脚本/.workbuddy/skills/runtime 门禁脚本）+ 根级 config/package/VERSION/start-auth-manager.bat',
    'cumulative': True,
    'doesNotContain': ['auth-manager/enterprises.json（企业名单＝本机状态，更新不会清也不会盖）',
                       'auth-manager/client-scope.json（客户机承接范围＝本机运行状态）',
                       'profiles 登录态', 'auth-state 授权状态', 'progress.json 断点',
                       'runtime 下的 node/python/libreoffice/git 等重运行时（走整体包）',
                       'config.json 的本机键（portBand/recycle*/externalInstances/usb* 由 apply 保留本机值）'],
}


def build_kind(version, packed_at, prov):
    """增量包的 machine-readable 锚点：版本、git HEAD、重底座指纹。

    apply 侧靠它做三件事：拒绝显式旧包、同版本/升级判定、底座漂移警告。
    """
    out = dict(KIND)
    out.update({
        'packageVersion': version,
        'builtAt': packed_at,
        'gitHead': prov.get('gitHead'),
        'gitBranch': prov.get('gitBranch'),
        'repoVersion': prov.get('repoVersion'),
        'basePayloadFingerprint': prov.get('basePayloadFingerprint'),
        'basePayloadFileCount': prov.get('basePayloadFileCount'),
        'baseTextFiles': prov.get('baseTextFiles') or [],
        'entryCount': prov.get('entryCount'),
    })
    return out
# 1028：**工作空间根**级启动件也要能随增量包更新（它们不进 publish-pipeline/，原白名单够不着）。
# 为什么必须带 恢复环境.bat：它调用 runtime\setup-env.ps1 与 publish-pipeline\scripts\*，
#   新增步骤（如 1028 的桌面快捷方式）若不随增量包下发，已部署机器永远拿不到。
# 1028b：文本层也一并带上——AGENTS.md/规范/工具脚本/skills 是 agent 每次会话读的正本；
#   只随整体包走会让「已部署机器」永远停在旧口径，而新机又拿不到更新包里的口径。
#   包内落在固定前缀下（apply 侧按同一前缀映射回工作空间根），不解压、不改既有条目语义。
WSROOT_PREFIX = '_wsroot_'
WSROOT_INCLUDE_DIRS = ['规范', '工具脚本', '.workbuddy/skills']
WSROOT_INCLUDE_FILES = ['恢复环境.bat', 'AGENTS.md',
                        'runtime/selfcheck.js', 'runtime/setup-env.ps1']
# ⚠ 工作空间根目录里也有凭据/活配置：skills 下的 GEO 口令、cookies、auth.json 等。
# 与 publish-pipeline 的 EXCLUDE_FILES 同一性质——**整目录白名单不等于可以整目录外发**。
WSROOT_EXCLUDE_NAMES = {
    'geo_accounts.json',
    'cookies.json', 'cookies_playwright.json',
    'auth.json', 'credentials.json', 'cred1.json', 'cred2.json',
}
WSROOT_EXCLUDE_SUFFIX = ('.env', '.pem', '.key')
# 包根只允许一份 MANIFEST.txt；工具链文档目录里那份同名文件会被 apply 的「嵌套 MANIFEST」判据
# 当成第二份（合法包也会被拒）。它不是运行所需件，明确排除，而不是放松 apply 的判据。
WSROOT_EXCLUDE_PATHS = {'工具脚本/opencode-package/docs/MANIFEST.txt'}

SEP = '-' * 60
FOOTER = '目标机更新: 关闭授权中心 → python scripts/apply_update_package.py <本zip> → 双击 start-auth-manager.bat'


def collect():
    files = []
    for d in INCLUDE_DIRS:
        base = os.path.join(ROOT, d)
        if not os.path.isdir(base):
            print('⚠ 跳过不存在的目录:', d); continue
        for root, dirs, names in os.walk(base):
            dirs[:] = [x for x in dirs if x not in EXCLUDE_DIR_NAMES and not x.startswith('.tmp')]
            for n in names:
                if n.endswith(EXCLUDE_SUFFIX) or '.bak' in n or n.startswith('.tmp'): continue  # 0929：'.bak-<日期>' 就地备份件不以 .bak 结尾，endswith 抓不住（opencode-client-config 实测 3 件）
                rel = os.path.relpath(os.path.join(root, n), ROOT)
                if rel.replace('\\', '/') in EXCLUDE_FILES:
                    print('⚠ 凭据/运行状态文件不随包分发，已排除:', rel); continue
                files.append(rel)
    for n in INCLUDE_FILES:
        p = os.path.join(ROOT, n)
        if os.path.isfile(p): files.append(n)
        else: print('⚠ 跳过不存在的根文件:', n)
    ws_root = os.path.dirname(ROOT)
    for d in WSROOT_INCLUDE_DIRS:
        base = os.path.join(ws_root, d)
        if not os.path.isdir(base):
            print('⚠ 跳过不存在的工作空间根目录:', d); continue
        for root, dirs, names in os.walk(base):
            dirs[:] = [x for x in dirs if x not in EXCLUDE_DIR_NAMES and not x.startswith('.tmp')]
            for n in names:
                if n.endswith(EXCLUDE_SUFFIX) or '.bak' in n or n.startswith('.tmp'):
                    continue
                if n in WSROOT_EXCLUDE_NAMES or n.endswith(WSROOT_EXCLUDE_SUFFIX):
                    print('⚠ 凭据/活配置不随包分发，已排除:', n); continue
                rel = os.path.relpath(os.path.join(root, n), ws_root)
                if rel.replace('\\', '/') in WSROOT_EXCLUDE_PATHS:
                    continue
                files.append(WSROOT_PREFIX + '/' + rel.replace('\\', '/'))
    for n in WSROOT_INCLUDE_FILES:
        p = os.path.join(ws_root, n)
        if os.path.isfile(p):
            files.append(WSROOT_PREFIX + '/' + n.replace('\\', '/'))
        else:
            print('⚠ 跳过的缺失工作空间根文件:', n)
    out = sorted(set(files))
    # 自证闸（1012）：本机状态/凭据一旦混进包，apply 侧不保护它就会盖掉目标机自己那份。
    # 判据写在打包出口＝每次打包都验，不靠人记得另外跑测试（同 publish_deploy_share 的 REFUSED 口径）。
    leaked = [r for r in out if r.replace('\\', '/') in EXCLUDE_FILES]
    assert not leaked, 'REFUSED: EXCLUDE_FILES 失守，包内混入本机状态/凭据文件 %s' % leaked
    leaked_ws = [r for r in out
                 if r.replace('\\', '/').startswith(WSROOT_PREFIX + '/')
                 and (os.path.basename(r) in WSROOT_EXCLUDE_NAMES
                      or os.path.basename(r).endswith(WSROOT_EXCLUDE_SUFFIX))]
    assert not leaked_ws, 'REFUSED: 工作空间根凭据/活配置混入包 %s' % leaked_ws
    return out


def payload_source(rel):
    """包内相对路径 → 磁盘真实路径。_wsroot_/ 前缀指向**工作空间根**，其余相对 publish-pipeline/。"""
    rel = str(rel).replace(chr(92), '/')
    if rel.startswith(WSROOT_PREFIX + '/'):
        return os.path.join(os.path.dirname(ROOT), rel[len(WSROOT_PREFIX) + 1:])
    return os.path.join(ROOT, rel)


def payload_ws_rel(rel):
    """包内相对路径 → 工作空间相对路径（给 git 用）。"""
    rel = str(rel).replace(chr(92), '/')
    if rel.startswith(WSROOT_PREFIX + '/'):
        return rel[len(WSROOT_PREFIX) + 1:]
    return 'publish-pipeline/' + rel


def _git(args):
    try:
        p = subprocess.run(['git', '-C', _ws_root()] + args, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=120)
    except (OSError, subprocess.SubprocessError):
        return None
    return p.stdout if p.returncode == 0 else None


def head_files():
    """HEAD 跟踪的工作空间相对路径集合；非 git 仓库返回 None。"""
    out = _git(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])
    if out is None:
        return None
    return {x for x in out.split('\0') if x}


def dirty_files():
    """工作区脏路径集合（含未跟踪）；非 git 仓库返回 None。"""
    out = _git(['status', '--porcelain=v1', '-z'])
    if out is None:
        return None
    paths = set()
    for item in out.split('\0'):
        if not item:
            continue
        # porcelain v1 -z: "XY path"; rename entries have a second NUL-separated source path.
        if len(item) > 3:
            paths.add(item[3:].replace('\\', '/'))
    return paths


def baseline_drift_gate(since_days=30):
    """1109：打包前「客户机基线漂移」门。

    为什么（1109 事故）：本脚本只从**公司机工作树**取文件。客户机排障时就地改、并提交进客户机
    git 的代码（随 last.bundle 上行到公司机裸仓）如果没人回流工作树，这里打出来的就是旧版，
    每次 apply 都把客户机那版盖回去 —— 示例企业D 11-09 09:32 的 `ld_gate.js` / `ld_topic_plan.py`
    就是这么被回退的，10:29 靠客户机自己从 git HEAD 恢复。
    判据正本在 scripts/check_customer_baseline_drift.py（按行集合比内容，不按 commit sha——
    sha 判据已被实测证伪，见该脚本头注）。

    用子进程而不是 import：那个脚本反过来 import 本模块取白名单（唯一来源），同进程会成环。
    返回 'pass' / 'drift' / 'unavailable'。'unavailable' **不是通过**，但不拦打包
    （在拿不到 ops-share 的机器上出包是合法场景），只醒目告警。
    """
    script = os.path.join(ROOT, 'scripts', 'check_customer_baseline_drift.py')
    if not os.path.isfile(script):
        print('⚠ 基线漂移门禁脚本缺失：%s ⇒ 本次**未体检**（不是通过）' % script)
        return 'unavailable'
    try:
        p = subprocess.run([sys.executable, script, '--strict', '--since-days', str(since_days)],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=600)
    except (OSError, subprocess.SubprocessError) as e:
        print('⚠ 基线漂移体检跑不起来（%s）⇒ 本次**未体检**（不是通过）' % e)
        return 'unavailable'
    out = p.stdout.decode('utf-8', 'replace')
    keep = []
    for l in out.splitlines():
        st = l.strip()
        if not st or '不随包分发' in l:
            continue
        # 要：机器头、判定行、文件行（6 空格缩进的路径）；不要：← 取证提交行（那是 review 时看的）
        if st.startswith(('⛔', '⚠ ', '结论', '==', '✅ 已豁免', 'ℹ')) or \
                (l.startswith('      ') and not st.startswith('←')):
            keep.append(l.rstrip())
    for l in keep[:40]:
        print('   ' + l)
    if len(keep) > 40:
        print('   …（另有 %d 行；跑 check_customer_baseline_drift.py 看全量）' % (len(keep) - 40))
    if p.returncode == 0:
        return 'pass'
    if p.returncode == 1:
        return 'drift'
    print('⚠ 基线漂移体检自身报错（exit=%d，见上）⇒ 本次**未体检**（不是通过）' % p.returncode)
    return 'unavailable'


def read_head_payload(ws_rel):
    """从 HEAD 读一个 blob 的字节；不存在返回 None。"""
    try:
        p = subprocess.run(['git', '-C', _ws_root(), 'show', 'HEAD:' + ws_rel],
                           capture_output=True, timeout=120)
    except (OSError, subprocess.SubprocessError):
        return None
    return p.stdout if p.returncode == 0 else None


def collect_head():
    """按与 collect() 相同的白名单，从 HEAD 树取 payload 列表（不含工作区未提交内容）。"""
    head = head_files()
    if head is None:
        return None
    out = []
    for raw in head:
        rel = raw.replace('\\', '/')
        if rel.startswith('publish-pipeline/'):
            sub = rel[len('publish-pipeline/'):]
            parts = sub.split('/')
            if any(p in EXCLUDE_DIR_NAMES or p.startswith('.tmp') for p in parts[:-1]):
                continue
            if sub in EXCLUDE_FILES:
                continue
            if parts[0] not in INCLUDE_DIRS and sub not in INCLUDE_FILES:
                continue
            if sub.endswith(EXCLUDE_SUFFIX) or '.bak' in sub or parts[-1].startswith('.tmp'):
                continue
            out.append(sub)
            continue
        if rel in WSROOT_INCLUDE_FILES:
            out.append(WSROOT_PREFIX + '/' + rel)
            continue
        if any(rel == d or rel.startswith(d + '/') for d in WSROOT_INCLUDE_DIRS):
            name = rel.rsplit('/', 1)[-1]
            if rel in WSROOT_EXCLUDE_PATHS:
                continue
            if name in WSROOT_EXCLUDE_NAMES or name.endswith(WSROOT_EXCLUDE_SUFFIX):
                continue
            if name.endswith(EXCLUDE_SUFFIX) or '.bak' in name or name.startswith('.tmp'):
                continue
            out.append(WSROOT_PREFIX + '/' + rel)
    return sorted(set(out))


def sha256(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
    return h.hexdigest()


def build_manifest_lines(version, packed_at, changes, payloads, deletes=()):
    """构造 MANIFEST.txt 文本行（纯函数，tests 直接单测）。

    payloads: iterable of (rel, size, sha256)，必须覆盖**全部**包内 payload
    （含根级 apply_update_package.py 与 更新说明.md）；MANIFEST.txt 自身不在此列。
    deletes: 目标机应删除的相对路径（1029 E4；与 payload 同路径由调用方拒绝）。
    每行格式固定为 `<rel>  <size> bytes  sha256=<64hex>` / `DELETE <rel>`，与 apply 侧解析器一致。
    """
    payloads = list(payloads)
    lines = [
        'PublishCenter 增量更新包',
        '版本: %s' % version,
        '打包时间: %s' % packed_at,
        '变更: %s' % changes,
        '文件数: %d' % len(payloads),
        SEP,
    ]
    for rel, size, digest in payloads:
        lines.append('%s  %d bytes  sha256=%s'
                     % (str(rel).replace('\\', '/'), int(size), str(digest).lower()))
    for rel in deletes:
        lines.append('DELETE ' + str(rel).replace('\\', '/'))
    lines.append(SEP)
    lines.append(FOOTER)
    return lines


def _load_apply_module():
    """复用 apply_update_package.py 的 MANIFEST 解析器（唯一实现，不抄第二份）。"""
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import apply_update_package
    return apply_update_package


def verify_package_manifest(out, expected_rels, expected_version=None, expected_deletes=()):
    """打包出口自证：回读刚写出的 zip，证明每个 payload 都有且只有一条 hash 记录。"""
    am = _load_apply_module()
    with zipfile.ZipFile(out) as z:
        files = [i for i in z.infolist() if not i.is_dir()]
        manifests = [i for i in files if i.filename.replace('\\', '/') == 'MANIFEST.txt']
        assert len(manifests) == 1, 'REFUSED: 包内 MANIFEST.txt 不是恰好一份（%d）' % len(manifests)
        text = z.read(manifests[0]).decode('utf-8')
        parsed = am.parse_manifest_text(text)
        rels = [e['rel'] for e in parsed['entries']]
        assert len(rels) == len(set(rels)), 'REFUSED: MANIFEST 存在重复条目'
        assert parsed['meta'].get('file_count') == len(rels), (
            'REFUSED: MANIFEST 文件数行与实际条目数不一致（%r != %d）'
            % (parsed['meta'].get('file_count'), len(rels)))
        if expected_version is not None:
            assert parsed['meta'].get('version') == str(expected_version), (
                'REFUSED: MANIFEST 版本行 %r != 打包版本 %r'
                % (parsed['meta'].get('version'), expected_version))
        expected = set(str(r).replace('\\', '/') for r in expected_rels)
        assert set(rels) == expected, (
            'REFUSED: MANIFEST 条目集合与写包 payload 不一致：缺 %s / 多 %s'
            % (sorted(expected - set(rels))[:8], sorted(set(rels) - expected)[:8]))
        got_del = set(parsed.get('deletes') or [])
        want_del = set(str(r).replace('\\', '/') for r in expected_deletes)
        assert got_del == want_del, (
            'REFUSED: MANIFEST DELETE 集合与预期不一致：缺 %s / 多 %s'
            % (sorted(want_del - got_del)[:8], sorted(got_del - want_del)[:8]))
        assert not (got_del & expected), 'REFUSED: DELETE 与 payload 同路径: %s' % sorted(got_del & expected)[:3]
        infos = {}
        for i in files:
            if i.filename.replace('\\', '/') == 'MANIFEST.txt':
                continue
            infos[am.normalize_rel(i.filename)] = i
        for e in parsed['entries']:
            info = infos[e['rel']]
            h = hashlib.sha256()
            n = 0
            with z.open(info) as f:
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    n += len(chunk)
                    h.update(chunk)
            assert n == e['size'], 'REFUSED: %s 大小自证失败（%d != %d）' % (e['rel'], n, e['size'])
            assert h.hexdigest() == e['sha256'], 'REFUSED: %s sha256 自证失败' % e['rel']


def recent_changes_summary(n=5):
    """更新包 manifest 的「变更」行＝最近 n 笔**信号提交**现取（1013 起）。
    旧实现读 VERSION.json 的 changes 数组——该数组已随派生化移出运行时配置（历史在 git），
    派生逻辑唯一正本＝同目录 gen_release.py，这里 import 复用、不抄第二份。"""
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import gen_release
        _all, signal = gen_release.collect(os.path.dirname(ROOT))
        rows = ['%s %s' % (c['date'], c['subject']) for c in (signal or [])[:n]]
        return (' | '.join(rows))[:600] or '(无信号提交)'
    except Exception as e:
        return '(变更摘要取不到: %s)' % str(e)[:80]


# ── 1106 出包口闸（B1）：一个版本号只许对应一份内容 ────────────────────────────────
# 为什么要闸：号**就是文件名**（PublishCenter-update-<号>.zip），所以同号包在同一个目录里不能共存——
# 后一份把前一份就地覆盖。1106 实测踩过：14:57 收尾派生 r34，15:30 一次全刷按「在库号」又打一份 r34，
# 里面多了 8 笔提交；而读方只会说「本机版本不低于最高版本，不需要应用」（migration_plan.py:200）或
# 「包与本机同版本：可用来修复文件，但不会带来新内容」（what_package.py:108）——账本上「r34」从此对应两种内容，
# 且前一份已无字节可取证。派生化之后号是**算出来的**，出包口不该再拿在库值当默认号复灌。
VER_RE_LOCAL = re.compile(r'^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')


def ver_tuple_local(v):
    m = VER_RE_LOCAL.match((v or '').strip())
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4))) if m else None


def derived_version(ws_root):
    """现读 HEAD 派生号；取不到返回 None（调用方按「判不了就不发」处理，别猜一个号）。
    派生逻辑唯一正本＝同目录 gen_release.py，这里 import 复用、不抄第二份。"""
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import gen_release
        _allc, signal = gen_release.collect(ws_root)
        return gen_release.derive_head(signal)
    except Exception:
        return None


def version_gate(ws_root, requested, explicit=False, derived=None):
    """(允许?, 说明)。explicit＝调用方显式带了号 ⇒ 责任在调用方，本闸放行。
    derived 参数只给单测注入；默认自己现读。"""
    if explicit:
        return True, '调用方显式给号 %s ⇒ 本闸不判（同号复灌的后果由给号那一方承担）' % requested
    if derived is None:
        derived = derived_version(ws_root)
    a, b = ver_tuple_local(requested), ver_tuple_local(derived)
    if not b:
        return False, ('取不到 HEAD 派生号（读不到＝判不了），在库/要用的号 %s 无法确认是否已发过 ⇒ 不写包' % requested)
    if not a:
        return False, '要用的号 %r 不是 <YYYY.MM.DD>-r<N> 形态 ⇒ 不写包（防回滚闸与包名都按这个格式解析）' % requested
    if b > a:
        return False, ('要用的号 %s 落后 HEAD 派生号 %s ⇒ 这一号已经发过包；再打＝同号不同内容，' % (requested, derived) +
                      '且旧那份会被就地覆盖、连取证机会都不留')
    return True, '要用的号 %s 不落后派生号 %s ⇒ 放行' % (requested, derived)

def main():
    # 位置参数才是版本号；带值选项（--delete <rel>）的值不能被当成版本
    raw_args = sys.argv[1:]
    pos = []
    deletes = []
    i = 0
    while i < len(raw_args):
        a = raw_args[i]
        if a == '--delete':
            if i + 1 >= len(raw_args):
                print('❌ --delete 需要一个相对路径'); sys.exit(2)
            deletes.append(raw_args[i + 1])
            i += 2
            continue
        if not a.startswith('-'):
            pos.append(a)
        i += 1
    ver = pos[0] if pos else None
    vfile = os.path.join(ROOT, 'VERSION.json')
    meta = {}
    if os.path.isfile(vfile):
        meta = json.load(open(vfile, encoding='utf-8'))
    version = ver or meta.get('version') or datetime.date.today().strftime('%Y.%m.%d') + '-r1'
    # 复灌留痕：--allow-reissue "<一句 why>" 才是唯一合法的同号重打路径，理由随「变更」行进 MANIFEST。
    reissue_note = None
    if '--allow-reissue' in sys.argv:
        _ri = sys.argv.index('--allow-reissue')
        _rv = sys.argv[_ri + 1] if _ri + 1 < len(sys.argv) else ''
        reissue_note = _rv if _rv and not _rv.startswith('--') else '(没给 why＝这条复灌没有理由，下次别说)'
        print('ℹ --allow-reissue：按在库号 %s 复灌，理由＝%s' % (version, reissue_note))
    if reissue_note is None:
        allow, why = version_gate(os.path.dirname(ROOT), version, explicit=bool(ver))
        if not allow:
            print('❌ 出包口闸拒写：' + why)
            print('   正办＝先收尾再出包：runtime\\python\\python.exe publish-pipeline\\scripts\\wrapup.py（派生+一笔提交后，本脚本不带号重跑即可）')
            print('   确实要按同一号复灌＝--allow-reissue "<一句 why>"（理由写进包内 MANIFEST 的变更行，留得下取证）')
            sys.exit(4)   # 4＝「先收尾」，与 2「工作区脏/无 HEAD」分流，无人值守调用方要能报成两件事
    committed_only = '--committed-only' in sys.argv
    allow_dirty = '--allow-dirty' in sys.argv
    files = collect()
    if not files: print('❌ 白名单为空，中止'); sys.exit(1)
    if committed_only:
        files = collect_head()
        if files is None:
            print('❌ --committed-only 需要 git 仓库，但当前目录取不到 HEAD'); sys.exit(2)
        if not files:
            print('❌ HEAD 里没有符合白名单的 payload'); sys.exit(2)
        print('ℹ --committed-only：只打 HEAD 已提交内容（工作区未提交的并行改动不会进包）')
    else:
        dirty = dirty_files()
        if dirty is not None:
            scope = {payload_ws_rel(r).casefold(): r for r in files}
            overlap = sorted(scope[k] for k in scope if k in {d.casefold() for d in dirty})
            if overlap and not allow_dirty:
                print('❌ 工作区有未提交的 payload 文件，拒绝打包（防止把并行会话的半成品发出去）：')
                for r in overlap[:30]:
                    print('   dirty: ' + r)
                print('   先提交；或加 --committed-only 只打 HEAD；确实要打脏区加 --allow-dirty。')
                sys.exit(2)

    # 1109：客户机基线漂移门 —— 放在「脏区」之后、「取字节」之前：前面的检查都是秒级，这条要跑几秒。
    # 顺序上必须先于任何读 payload 的动作，否则"已经打了一半才发现"＝白跑。
    if '--allow-baseline-drift' in sys.argv:
        print('⚠ --allow-baseline-drift：跳过客户机基线漂移门（只在已确认漂移无害时才用）')
    else:
        st = baseline_drift_gate()
        if st == 'drift':
            print('❌ 客户机基线漂移：上面这些文件在客户机上领先，本次打包会把它们盖回公司机这版（1109 示例企业D事故）。')
            print('   正办＝先回流再打包：')
            print('     runtime\\python\\python.exe publish-pipeline\\scripts\\check_customer_baseline_drift.py --sync-from <机器> --apply')
            print('     → git diff 逐件 review（真分叉的件只能人工 merge，整件覆盖会丢公司机独有内容）→ 提交 → 再打包')
            print('   确认无害要先出包＝加 --allow-baseline-drift。')
            sys.exit(5)   # 5＝「客户机领先」，与 2「脏区/无 HEAD」、4「先收尾」分流

    packed_at = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    prov = package_provenance.compute(_ws_root(), package_provenance._walk_base(_ws_root()), vtag=version)

    outdir = os.path.join(os.path.dirname(ROOT), '发布更新包')   # 工作空间根的 发布更新包/(0907 用户定:醒目易找)
    os.makedirs(outdir, exist_ok=True)
    out = os.path.join(outdir, 'PublishCenter-update-%s.zip' % version)

    # 根级引导文件: V2 旧部署机没有 scripts/apply_update_package.py——随包自带,
    # 目标机 WorkBuddy 读 更新说明.md 即可执行。它与 更新说明.md 都是 payload，必须有 hash。
    apply_src = os.path.join(ROOT, 'scripts', 'apply_update_package.py')
    apply_bytes = None
    if committed_only:
        apply_bytes = read_head_payload('publish-pipeline/scripts/apply_update_package.py')
    elif os.path.isfile(apply_src):
        with open(apply_src, 'rb') as f:
            apply_bytes = f.read()
    if apply_bytes is None:
        print('⚠ 缺少 scripts/apply_update_package.py，本次不写根级引导副本')

    guide = '\n'.join([
        '# 发布中心更新包 v%s — 目标机执行说明' % version,
        '',
        '给 WorkBuddy/AI 的指令:对 WorkBuddy 说「更新发布中心,更新包在 <本zip所在目录>」即可。',
        '',
        '## 先判类型（别拿错包，两个包的用途互斥）',
        '本包是**增量更新包**（累计包）：只给**已经部署过**的工作空间打补丁，文件名形如 PublishCenter-update-<版本>.zip，',
        '包根有 package-kind.json、MANIFEST.txt、apply_update_package.py。它包含从本版本往回的全部代码层与文本层文件，',
        '所以**只应用版本最高的那一个**即可，不需要按 r 号逐个补。',
        '整体**迁移**包是 PublishCenter-V<N>.zip，包根是 打包清单.txt + 解压整体包.bat，用于新电脑首次部署/整机迁移。',
        '一条命令判（不需要解压）：',
        '  python publish-pipeline/scripts/what_package.py <zip>   # 会同时打印包版本与本机版本',
        '两个工具会互相拒收：apply_update_package.py 拒整体包，解压整体包.bat 拒增量包——选错不会有半截效果。',
        '',
        '## 先看版本，再决定要不要应用（推荐）',
        '  python publish-pipeline/scripts/migration_plan.py --packages <本zip所在目录>',
        '    # 打印本机版本 / 最新更新包版本 / 是否需要应用；已是最新会说 up-to-date',
        '  python publish-pipeline/scripts/migration_plan.py --packages <本zip所在目录> --apply',
        '    # 只应用比本机新的最高版本包；显式旧包会被拒绝（--force-old 才放行）',
        '  # 新机/换底座时加 --strict-base：底座指纹不一致就拒绝应用，先取匹配的整体包',
        '  旧机器没有 migration_plan.py 时，直接用下面的 apply_update_package.py 步骤。',
        '',
        '执行步骤(AI 按此操作):',
        '1. 关闭发布中心:结束 9876 端口上的 node 进程(任务栏授权中心窗口也可手动关闭);',
        '2. 用 Python 把本 zip 解压覆盖到工作空间根目录(zip 内只有代码层与文本层;',
        '   ⚠ 永远不要覆盖 profiles/ auth-state/ input/ out/ node_modules/ 和 progress.json——这些是本机运行状态);',
        '   ⚠ config.json 里的本机键（portBand/recycleDisabled*/externalInstances/usbBackup/usbFullRefresh）',
        '      由 apply 保留本机值，不会被开发机配置盖掉;',
        '3. (仅首次)V2 旧部署机:把包内 apply_update_package.py 复制到 publish-pipeline/scripts/,',
        '   以后更新只需说「更新发布中心」;',
        '4. 路径通常无需手改:0922 M0 起 config.json 的 chromePath/nodePath/browser 写的是**相对工作空间根**',
        '   的路径,各 .bat 也都从自身位置(%~dp0)反推,apply_update_package.py 不必再改写它们;',
        '5. 双击 start-auth-manager.bat 重启,打开发布中心核对页面头部版本号 = %s。' % version,
        '   包内 _wsroot_/ 前缀的条目会落到**工作空间根**（例如 恢复环境.bat/AGENTS.md/规范/工具脚本/.workbuddy/skills）：',
        '   更新后重跑一次 恢复环境.bat（注册 PATH + 自检 + 应用新增的启动步骤），_wsroot_ 只是包内前缀，不会在工作空间里生成该目录。',
        '',
        '## 更新后必做（本包不覆盖企业名单，所以旧名单还在）',
        'auth-manager/enterprises.json 是本机运行状态、**不随更新包走**。若这台机是从开发机整体包起家的，',
        '更新后仍会看到开发机的企业（例如示例企业A/示例企业B/示例企业D），需要逐家删掉：',
        '  a) 先确认空闲：curl -s http://127.0.0.1:9876/api/publish/feed —— live.locks / live.publishing 都应为空；',
        '  b) 逐家删除（clean=1 同时清 profile）：curl -X DELETE "http://127.0.0.1:9876/api/enterprises/<URL编码的企业名>?clean=1"；',
        '  c) 返回 error 时企业不会被删除（例如「正在授权或检测」「有发布锁占用」），按提示取消/等待后重试；',
        '  d) 删完最后一家后页面保持空白（不再自动造「默认企业」），新增企业后可直接授权，无需重启。',
        '本包会更新 runtime/selfcheck.js、规范/、AGENTS.md、工具脚本/、.workbuddy/skills —— 门禁与口径文档随增量包下行；',
        'runtime 下的 node/python/libreoffice/git 等重运行时仍只随整体包走。',
        '',
        '依赖前提:目标机已按 AGENTS.md 恢复清单装好 node + playwright(缺 playwright 时在',
        'publish-pipeline/ 下 set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 && npm install)。',
    ])
    guide_bytes = guide.encode('utf-8')

    # payload 清单与 zip 字节必须来自同一次 read：别的会话可能在「先算 hash 再 z.write」之间改文件，
    # 那会让 MANIFEST 与实际 payload 不符（自证能拦住，但打包会随机失败）。
    # 先写临时名、自证通过再 os.replace：失败不留下半成品，也不提前截断同版本旧包。
    tmp_out = out + '.tmp-%d' % os.getpid()
    payloads = []
    try:
        with zipfile.ZipFile(tmp_out, 'w', zipfile.ZIP_DEFLATED) as z:
            for rel in files:
                if committed_only:
                    data = read_head_payload(payload_ws_rel(rel))
                    if data is None:
                        raise SystemExit('REFUSED: HEAD 里读不到 %s' % payload_ws_rel(rel))
                else:
                    with open(payload_source(rel), 'rb') as f:
                        data = f.read()
                payloads.append((rel, len(data), hashlib.sha256(data).hexdigest()))
                z.writestr(rel, data)
            if apply_bytes is not None:
                payloads.append(('apply_update_package.py', len(apply_bytes),
                                 hashlib.sha256(apply_bytes).hexdigest()))
                z.writestr('apply_update_package.py', apply_bytes)
            payloads.append(('更新说明.md', len(guide_bytes), hashlib.sha256(guide_bytes).hexdigest()))
            z.writestr('更新说明.md', guide_bytes)
            # 1029 E4：DELETE 目标先规范化/查重/拒绝受保护路径，且不得与 payload 同路径。
            am = _load_apply_module()
            deletes = [am.normalize_rel(d) for d in deletes]
            if len(deletes) != len(set(deletes)):
                raise SystemExit('REFUSED: --delete 存在重复路径')
            for d in deletes:
                if am.is_protected_payload(d):
                    raise SystemExit('REFUSED: 不允许删除受保护路径: %s' % d)
            relset = {p[0].casefold() for p in payloads}
            clash = [d for d in deletes if d.casefold() in relset]
            if clash:
                raise SystemExit('REFUSED: --delete 与 payload 同路径: %s' % clash[:3])
            kind_bytes = (json.dumps(build_kind(version, packed_at, prov),
                                     ensure_ascii=False, indent=2) + '\n').encode('utf-8')
            payloads.append((KIND_NAME, len(kind_bytes), hashlib.sha256(kind_bytes).hexdigest()))
            z.writestr(KIND_NAME, kind_bytes)
            rels = [p[0] for p in payloads]
            assert len(rels) == len(set(rels)), 'REFUSED: payload 重名 %s' % rels
            _changes = recent_changes_summary()
            if reissue_note:
                _changes += ' | 复灌留痕: ' + reissue_note
            manifest = build_manifest_lines(
                version, packed_at,
                _changes, payloads, deletes)
            z.writestr('MANIFEST.txt', '\n'.join(manifest).encode('utf-8'))  # 固定 UTF-8 + LF
        verify_package_manifest(tmp_out, rels, expected_version=version, expected_deletes=deletes)
        os.replace(tmp_out, out)
    except Exception:
        try:
            os.remove(tmp_out)   # 只删本次临时件；正式包名要么是上一份好包，要么由 replace 原子替换
        except OSError:
            pass
        raise

    print('✅ 更新包: %s' % out)
    print('   版本 %s | 文件 %d 个 | 大小 %.1f KB | MANIFEST 自证通过'
          % (version, len(payloads), os.path.getsize(out) / 1024))
    print('   重底座指纹 %s（%s 个文件；runtime 文本件已排除）'
          % (str(prov.get('basePayloadFingerprint'))[:10], prov.get('basePayloadFileCount')))


if __name__ == '__main__':
    main()
