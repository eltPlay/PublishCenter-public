# -*- coding: utf-8 -*-
"""
md2batch.py —— 把「产物库/文档/」下某一天的企业文章 md 批量转成 publish-pipeline/input/ 的批次 JSON。

用法：
  python md2batch.py 20260908            # 扫描 产物库/文档/*20260908.md，转批次 JSON
  python md2batch.py 20260908 --out tenant_a-0908-15p.json
  python md2batch.py 20260908 --redline  # 只跑平台红线词扫描，不生成 JSON
  python md2batch.py 20260908 --files "关键词A,关键词B"  # 只处理文件名含关键词的 md（同日多批防误扫）
  python md2batch.py 20261105 --redline --fix-images    # 判图文不符/配图不贴题时自己换图（只改 images: 行）
  python md2batch.py 20261105 --redline --strict       # 顺企「地名+产品裸拼」门从报黄升为判负（1105 起）
  python md2batch.py 20261112 --encoding-only       # 只复扫编码完整性（U+FFFD／非法 UTF-8），不生成 JSON

约定：
  1. md 需带 YAML frontmatter：title / platform / date / enterprise；可选 images（逗号分隔配图文件名，优先于下方 IMAGES 表）、tags（CSDN 用）
  2. 正文第一个 `# 一级标题` 作为发布标题，不进正文
  3. `<!--IMG0-->` 等占位保留进 html，由管线替换为图片
  4. 配图来源固定为 企业配图/<企业>/，默认在 IMAGES 表中按篇指定（frontmatter images 优先）

门禁（0908 配图事故教训：纯文本规则会被漏掉，机器校验才算生效）：
  * 配图位置：check_img_pos() —— 3 张占位、IMG0 在首段之后、约 25/50/75
  * 图文一致：check_images_text_match()（1104 立、1105 全平台加严）—— 正文提到产品名/代际词 ⇒ 配图必须有对应
    归属（目录名或 配图标签.json 的 tags）的图，逐个点名都要有；判定核心＝img_text_match.py 的 verdict()，
    与 GEO 早停门同一份口径；生效级别读同一张 JSON 的「图文一致.生效」（warn/error）
  * 自动换图：--fix-images —— 判图文不符/配图不贴题时按「自动选图」数据面自己换，只改 frontmatter 的
    images: 行（正文一字不动），换不动就照原样判红
  * 平台红线：redline_check() —— CSDN 禁公司名/链接/第一人称/强营销词、搜狐零外链、
    百家禁「百度」字样（跳过代码围栏内文本；广告法词误伤率高，默认关，加 --adwords 开启）
  * 编码完整性：encoding_integrity_check() / read_article_md()（1112 外部机事故）—— 整篇原文
    含 U+FFFD 替换字符、ï¿½ 二次解码痕迹、或文件非法 UTF-8 ＝ error；--redline 与成批两条路径都拦，
    事后复扫＝ --encoding-only（只报不生成 JSON）
  * error 命中 = 禁止写批次 JSON（门禁拦截）；warn = 打印提醒，人工复核

id 唯一性（0908 下午补）：id 取文件名 md5 前 6 位，同日多批/同名序号不再撞 progress 断点。
"""
import sys
import os
import re
import json
import hashlib
import math
import html as html_lib
from pathlib import Path

# 0922 M0：原来写死 . —— 副本里会读**老空间**的 md、把批次 JSON 写回老空间的
#   input/，全程不报错。改由同目录的 wsroot.py 从自身位置反推（向上找 publish-pipeline/config.json）。
sys.path.insert(0, str(Path(__file__).resolve().parent))
from wsroot import WS_ROOT as ROOT
DOC = ROOT / "产物库" / "文档"
# 1101 起产物按「企业/YYYY-MM」分层，按日期找稿必须走 docscan（第一层 + 企业/月份两层），
# 否则归档后的稿扫不到，批次静默少篇。见 docscan.py 头部。
from docscan import iter_doc_md
OUT = ROOT / "publish-pipeline" / "input"
IMG_ROOT = ROOT / "企业配图"
# 账号位 → 主企业别名（正本＝auth-manager/enterprise-aliases.json）。
# 为什么：同一执照下多个顺企账号各占一个企业位（profile/端口/锁隔离），但用词/尾段/标题门禁
# 与配图库属于「客户」不属于「账号」。代码里不写死企业名，只认这份 JSON。
_ALIAS_FILE = ROOT / "publish-pipeline" / "auth-manager" / "enterprise-aliases.json"
def _load_enterprise_aliases():
    try:
        j = json.loads(_ALIAS_FILE.read_text(encoding="utf-8"))
        a = j.get("accounts") or {}
        return a if isinstance(a, dict) else {}
    except Exception:
        return {}
ENTERPRISE_ALIASES = _load_enterprise_aliases()
def gate_ent(ent):
    a = ENTERPRISE_ALIASES.get(str(ent)) or {}
    return str(a.get("of") or ent)
def img_ent(ent):
    a = ENTERPRISE_ALIASES.get(str(ent)) or {}
    return str(a.get("imageLibOf") or a.get("of") or ent)


PLATFORM_KEY = {
    "微信公众号": "weixin",
    "CSDN": "csdn",
    "搜狐": "sohu",
    "搜狐号": "sohu",
    "百家号": "baijiahao",
    "知乎": "zhihu",
    "今日头条": "toutiao",
    "B站专栏": "bilibili",
    # 0909 新增：顺企网双通道（product 产品 / news 新闻，由 frontmatter shunqiType 指定，默认 product）。
    # 额外字段（frontmatter 驱动，均可选）：keywords（逗号分隔，最多 5 个）、
    # category（新闻分类，'/' 分隔逐级点选，如 行业新闻/软件开发；非必填，点选失败保留默认）
    "顺企网": "shunqi",
    # 0910 补全（registry 现 13 平台）：此前网易号/小红书成稿无机器转批通道；
    # 微博/快手图文/抖音图文为短版稿件，字数校验在适配器内做（AGENTS.md 各平台写法规范）
    "网易号": "netease",
    "小红书": "xiaohongshu",
    "微博": "weibo",
    "快手图文": "kuaishou",
    "抖音图文": "douyin",
    # 0911 新增（registry 现 14 平台）：一点号，适配器 platforms/yidian.v4.js
    # 走站点官方接口（POST /model/Article 存草稿 → GET /api/post/publish 真发布）
    # 0914：加官方硬规则校验 yidian_check（标题特殊符号/文末推广段 >50 字/0 张配图 = error），
    #       条文出处与回归测试见 AGENTS.md「各平台写法规范·七、一点号」+ scripts/test_md2batch_yidian.py
    "一点号": "yidian",
    # 0912 新增（registry 现 15 平台）：视频号图文，适配器 platforms/channels.v4.js
    # UI 自动化视频号助手图文创作页（短标题≤16字 + 描述≤1000字 + 图≤18张）；
    # 描述中的 '#' 会被适配器剥离（会触发话题联想下拉吞键盘输入）
    "视频号图文": "channels",
    "视频号": "channels",
}

# 每篇的配图（相对 企业配图/<企业>/ 的文件名），顺序即 IMG0/IMG1/IMG2
IMAGES = {
    "微信公众号1": ["art01_geo_source.png", "GEO图片1.png", "GEO图片5.png"],
    "微信公众号2": ["配图1-GEO源码系统.png", "GEO图片18.png", "GEO图片6.png"],
    "微信公众号3": ["art02_whitehat.png", "GEO图片3.png", "GEO图片7.png"],
    "微信公众号4": ["GEO图片8.png", "GEO图片9.png", "art05_growthloop.png"],
    "微信公众号5": ["art03_aibrain.png", "GEO图片10.png", "GEO图片11.png"],
    "CSDN1": ["GEO图片12.png", "GEO图片13.png", "GEO图片14.png"],
    "CSDN2": ["GEO图片15.png", "GEO图片16.png", "GEO图片17.png"],
    "搜狐1": ["art01_geo_source.png", "art03_aibrain.png", "配图3-数字电商与私域.png"],
    "搜狐2": ["art05_growthloop.png", "art02_whitehat.png", "配图1-GEO源码系统.png"],
    "百家号1": ["配图1-GEO源码系统.png", "GEO图片21.png", "GEO图片22.png"],
    "百家号2": ["art03_aibrain.png", "GEO图片23.png", "GEO图片24.png"],
    "知乎1": ["GEO图片25.png", "art02_whitehat.png", "GEO图片26.png"],
    "知乎2": ["GEO图片27.png", "GEO图片28.png", "art04_overseas.png"],
    "今日头条1": ["GEO图片29.png", "GEO图片30.png", "配图2-AI智能体与客服.png"],
    "今日头条2": ["GEO图片31.png", "GEO图片32.png", "GEO图片33.png"],
}

CSDN_TAGS = {
    "CSDN1": ["Python", "RAG", "企业知识库", "文档解析", "数据清洗"],
    "CSDN2": ["Python", "SQLite", "数据监测", "GEO", "自动化运维"],
}

# ==================== 平台红线词表（0908 新增，词源=AGENTS.md「各平台写法规范」） ====================
# error = 命中即门禁拦截（禁止进批次）；warn = 打印提醒人工复核
PLATFORM_REDLINE = {
    "csdn": [  # CSDN 红线最严：禁公司名/外链/CTA/第一人称/强营销词
        ("error", r"示例企业A|示例集团|example|example|示例品牌|示例法人", "公司名/品牌词"),
        ("error", r"我们|咱们", "第一人称"),
        ("error", r"https?://|www\.", "外链（含官网 URL）"),
        ("error", r"咨询|联系我们|欢迎(联系|咨询|选购|垂询|了解)", "CTA 引导"),
        ("error", r"自研|代运营|实战|落地案例", "强营销词/业务暗示"),
    ],
    "sohu": [  # 搜狐正文零外链
        ("error", r"https?://|www\.", "正文零外链（含官网 URL 与 www. 字样）"),
    ],
    "baijiahao": [  # 百家号禁贬损百度词
        ("error", r"百度", "禁「百度」字样（贬损风险，提搜索用中性「传统搜索引擎」）"),
        # 1029 用户定：百家号正文落款只留「公司名+地址」，电话/微信/QQ/邮箱一律不写
        # （依据＝平台「禁未经平台允许展示联系方式」；134 篇历史百家号稿本来就是这么落款的）。
        # 手机号用数字边界，避免统一社会信用代码里的数字串被误判（同顺企那条的坑）。
        ("error", r"(?<!\d)1[3-9]\d{9}(?!\d)",
         "正文禁手机号（1029 用户定：百家号落款只留公司名+地址，见 规范/各平台写法规范.md 3.7）"),
        ("warn", r"微信|QQ\s*群|邮箱|热线|联系方式",
         "联系方式字样（百家号落款只留公司名+地址；「电话」不扫——示例企业A有「电话营销系统」这类正当产品词）"),
    ],
    "yidian": [  # 一点号：官方守则·三·9「严禁变体推广」（故意把微信写成威信/维信、QQ群写成QQ裙…）
        ("error", r"威信|维信|QQ\s*裙|扣扣", "变体推广写法（官方《一点号用户守则》三·9 明令禁止）"),
    ],
    # 头条（0917 新增，依据=0917 同批次双篇对照实测 + 用户同日定「改成知识型、隐晦推荐品牌即可」）：
    # 纯知识型（第三人称、零品牌）访客可读 vs 品牌软文型（第一人称+公司名+服务罗列+客户故事）
    # 被平台判为 visibilityLevel 15（不对外公开、访客 404）。故把「营销软文特征」做成 error 拦在转批次之前。
    "toutiao": [
        ("error", r"https?://|www\.", "正文零外链（官方：文末禁电话/微信/二维码/营销链接）"),
        ("error", r"主营|代运营|联系方式|欢迎(联系|咨询|垂询|选购|了解)",
         "服务罗列/CTA 词——营销软文特征，0917 实测会被限流为不对外公开（改知识型、品牌只轻带一句）"),
        ("warn", r"我们|咱们", "第一人称口吻（头条改第三人称科普；确属泛化用法可忽略）"),
    ],
    # 顺企网（0924 新增，依据=新版发布页 .inputtishi 原文两行）：
    #   「内容不可带手机号、微信、电话等,多次违规禁止」＋「图片不可含二维码/联系方式」
    #   ⇒ 联系方式只放商铺资料页与平台认证，正文与关键词一律不带。
    # ⚠ 手机号正则必须带数字边界：统一社会信用代码 REDACTED_ID 里的「13800000000」
    #   会被裸 1[3-9]\d{9} 误判成手机号（0924 示例企业D首篇自查时撞到，故写死在注释里提醒后来人）。
    # ⚠ 「电话/热线」只 warn：示例企业A有「电话营销系统」这类正当产品词，error 会误伤整批。
    "shunqi": [
        ("error", r"(?<!\d)1[3-9]\d{9}(?!\d)", "手机号（平台原文：内容不可带手机号，多次违规禁止）"),
        ("error", r"微信|weixin|wechat|加微|扫码|QQ群|QQ\s*裙", "微信/QQ 联系方式（平台原文禁）"),
        ("warn", r"电话|热线|致电|座机", "电话类表述（平台原文禁带电话；确属产品名等正当用法可忽略）"),
    ],
    # 知乎/公众号 无专属 error 词表；通用广告法词(warn)对所有非 CSDN 平台生效
}

# 全平台通用红线：禁「贬低 / 居高临下读者」的表述（0921 用户定，对所有平台生效）
# 依据（示例企业B公众号 0921 批次，用户点名两句）：
#   ①首段「可台下未必每个人都听得懂」（新标题《示例企业B唱十五国语言，观众靠什么听清每一个字》）
#   ②正文「听得很投入，却不知道在唱什么」——把「不懂 / 听不懂」安在观众（＝读者）头上即贬低受众；
#     同批另两句同类：「很多外行会问：后台就这么大，喊一声不行吗?」「先说一件很多人不知道的事」。
# 两档判据：给受众贴负面标签＝error（门禁拦截）；居高临下式铺垫＝warn（人工复核确认无害可放行）。
# 改写方向：把「受众不懂」改成「内容怎么被送达 / 事情怎么运作」的中性陈述。
COMMON_REDLINE = [
    ("error", r"外行|听不懂|看不懂|搞不懂|读不懂|学不会|小白都|傻瓜式",
     "贬低读者：给受众贴「不懂/外行」标签（0921 用户定；改成中性陈述，如「不同母语的观众」「多数人会忽略」）"),
    ("error", r"未必.{0,10}(听得懂|看得懂|搞得懂|弄得懂|听得明白)",
     "贬低读者：「未必…听得懂」＝预设受众不懂（0921 用户点名的原句，改成中性陈述）"),
    ("warn", r"很多人不知道|多数人不知道|你可能不知道|殊不知|其实很多人|众所周知|显而易见",
     "居高临下口吻（0921 用户定；改成平铺直叙的事实陈述，不要预设读者不知道）"),
]

# ---------- 编码完整性门（1112 外部机事故上报；全平台全企业强制）----------
# 事故：创作班 04:30 落盘时编码管线把汉字按字节解码失败，「一件事」的「事」、「图纸」的
#   「纸」各 3 个 UTF-8 字节变成 3 个 U+FFFD，页面渲染成 ♦♦♦。本地 md 与批次 JSON 都是坏的，
#   ⚠ 不是平台违禁词过滤（那种本地稿会留原词）；线上两篇已由 UEditor setContent 原地修好。
# 为什么单独做、且扫整篇：redline_check 只收 body_wo_h1（已去掉 H1），还跳过代码围栏与
#   <!--IMG--> 行；而编码损坏可能落在 frontmatter 的 keywords、标题或任何一行（1013 用词门
#   踩过同一个漏点）。故本门直接判**原文全文**，且 --redline 与成批两条路径都要接。
# 判三种形态：① U+FFFD 替换字符（主判据）② ï¿½ ＝ EF BF BD 被按 Latin-1 又解一遍的字面
#   痕迹 ③ 文件本身不是合法 UTF-8（字节层；旧写法直接抛 UnicodeDecodeError traceback）。
# ⚠ 不猜原字、不自动修：坏的是落盘编码，猜字＝造假；只拦，退回创作班按正确编码重出。
# 口径正文＝ 规范/各平台写法规范.md「编码完整性门（1112）」；回归＝ test_md2batch_encoding.py。
REPLACEMENT_CHAR = "\ufffd"
MOJIBAKE_LITERAL = "ï¿½"   # \xef\xbf\xbd 被按 Latin-1 解码后的三字符字面串
ENCODING_NOTE = ("稿件编码损坏（U+FFFD 替换字符）——写盘编码管线按字节解码失败，不是平台违禁词过滤；"
                 "禁止猜字自动修，回创作班按 UTF-8 重出稿或从正确编码源重写。"
                 "机器门＝md2batch.encoding_integrity_check（--redline 与成批两条路径）")
BYTE_NOTE = ("文件不是合法 UTF-8／非法 UTF-8 字节（字节层解码失败）——旧写法会抛 UnicodeDecodeError "
             "traceback；按 UTF-8 重存该文件，别改判据")


def encoding_integrity_check(text: str, name: str = ""):
    """扫**整篇原文**的替换字符痕迹，不跳过任何行。返回 errors，同构=(行号, 命中片段, 说明)。

    与 redline_check 的区别：那边按平台词表逐行判且跳过代码围栏/配图注释；这边只认编码损坏，
    标题、frontmatter、代码围栏、占位行全在扫描面内。name 仅留作以后点名用，当前不参与判据。
    """
    errors = []
    for i, ln in enumerate(text.split("\n"), 1):
        for bad, kind in ((REPLACEMENT_CHAR, "U+FFFD"),
                          (MOJIBAKE_LITERAL, "ï¿½ 二次解码痕迹")):
            cnt = ln.count(bad)
            if not cnt:
                continue
            pos = ln.find(bad)
            snippet = ln[max(0, pos - 10): pos + len(bad) + 10].strip()
            errors.append((i, "%s×%d「%s」" % (kind, cnt, snippet), ENCODING_NOTE))
    return errors


def read_article_md(path, name: str = ""):
    """严格 UTF-8 读原文；坏字节不抛 traceback，转成结构化 error。返回 (text, errors)。

    build() 与 redline_scan() 共用，换掉原先裸 f.read_text(encoding="utf-8")：
    旧写法遇到坏字节直接崩在 read_text 那一行，既没有门禁语义也没有点名哪篇。
    字节层失败时只报一条（不再叠加 errors=replace 造出来的字符层噪音）。
    """
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as e:
        raw = path.read_bytes().decode("utf-8", errors="replace")
        return raw, [(0, "第 %d 字节起" % e.start, BYTE_NOTE)]
    return text, encoding_integrity_check(text, name)


def _is_article_for_encoding(text: str) -> bool:
    """与 parse_front 同源：带 YAML frontmatter 的才是会进批次的稿件。

    运营文档／报告／链接汇总／会话交接不带 frontmatter，本来就被 build/redline_scan 的
    resolve_platform 判「未识别平台」跳过；它们还常会正当引用 `ï¿½`、`U+FFFD` 这类术语，
    混进扫描面＝误报（1112 首跑实测：本轮报告里讨论术语被判成编码损坏）。
    """
    meta, _body = parse_front(text)
    return bool(meta)


def encoding_scan(date_str: str, only_keywords: tuple = (), only_ent: str = ""):
    """--encoding-only：只复扫编码完整性（1112 事故后「这批扫干净了」的机器入口）。

    不跑其它红线、不生成 JSON；返回命中篇数（0＝干净）。扫描面＝同日 md 里**带 frontmatter
    的稿件**（与成批面同源），运营文档不进批次故不判；判据与 build/redline_scan 共用一份，
    避免「复扫说干净、转批次却拦下」。
    """
    files = _match_scope(iter_doc_md(f"*{date_str}.md", doc_dir=DOC), only_keywords, only_ent)
    articles = skipped = bad_files = total = 0
    for f in files:
        _text, errs = read_article_md(f, f.name)
        if not _is_article_for_encoding(_text):
            skipped += 1
            continue
        articles += 1
        if errs:
            bad_files += 1
            total += len(errs)
            print(f"--- {f.name}")
            print_redline(errs, [], f.name)
    print(f"\n编码完整性复扫 {articles} 篇（另跳过 {skipped} 份不进批次的运营文档/报告）："
          f"命中 {bad_files} 篇 / {total} 处（U+FFFD 与非法 UTF-8）")
    if bad_files:
        print("处置＝回创作班按 UTF-8 重出稿或从正确编码源重写；禁止猜字自动修、禁止转批次。")
    return bad_files


# 企业级用词红线（1013 用户定：示例企业D的对外用词只有「工装」，同音的「公装」不写）。
# 命中即 error，扫的是**整篇文件文本**——标题、顺企网 keywords 字段、正文都算。1013 实测泄漏点正好在
# 顺企草稿 frontmatter 的 `keywords: …, 东莞公装设计施工`，正文里反而没有，只扫 body_wo_h1 会漏整批。
# ⚠ 判据必须带 (?<!办) 负向断言：「办公装修」里含「公装」二字，不加断言会把整批办公稿判红。
# 未登记的企业**不扫**：工装/公装 是各家自己的对外用词，不是全仓口径；新企业要卡就在这里加一行。
# 不在红线内的两处「公装」＝搜索行为镜像、不是我方表述：02 库 §9.1/9.2 高热度搜索词、
# 后台监测问题清单里客户《语义问句组合表》原文带的「广东公装公司…」（那 1760 条要不要动由用户定）。
ENTERPRISE_TERMS = {
    "示例企业D": [
        (r"(?<!办)公装",
         u"用词口径＝「工装」（1013 用户定；客户原话「工装和家装是二套管理系统」），同音的「公装」不用"),
        # 1023 补：02 库 §0.4 同名切割的两条禁用称呼，此前只写在 profile 散文里、没有任何断言。
        (r"示例企业D装饰",
         u"禁用称呼（同名不同体，正本＝02 库 §0.4）；对外只写「示例企业D」或工商全称「广东示例企业D工程有限公司」"),
        (r"东莞示例企业D",
         u"禁用称呼（同名不同体，正本＝02 库 §0.4）；唯一重开条件＝客户工商变更证明"),
    ],
    "示例企业C": [
        # 1103 客户原话「我们成人用品没有玻璃的」：1028 批把玻璃写成自有材质对照（标题都带「玻璃」），
        # 已发媒体的标题改不了 ⇒ 加机器红线，别只靠 profile 散文。（材质正本＝知识库 03 §7.4）
        (r"玻璃",
         u"材质口径：自有产品线＝硅胶＋ABS，没有玻璃制品（1103 客户明确）；要讲玻璃只能在行业对照里并写明不是我方材质，批量稿默认不写"),
        # 1104 客户定：「公司名称和地址如果没必要的话尽量不写吧，主要是品牌名称和官网或者公众号等信息」
        #   ⇒ 落款只留品牌名＋官网＋公众号。1104 及以前的批次是旧口径，重跑那几天的早停门会红，属预期。
        (r"示例客户Z有限公司",
         u"落款口径：不写公司全称（1104 客户定），只留品牌名＋官网＋公众号；1104 及以前批次是旧口径，重跑会红属预期"),
        (r"鸿福西路南城段|1101\s*室",
         u"落款口径：不写地址（1104 客户定）；地址只留在内部资料里，不进对外稿"),
        # 1110 客户诉求落地裁决：圈出的竞品推荐理由块（抗菌硅胶/无尘车间/只换不修）逐条判——
        #   无尘车间可写（不写等级）；抗菌与售后承诺证据未到位前全平台禁写，到位后删对应红线并进 sellingPoints。
        (r"抗菌|抑菌",
         u"功效类表述（1110 裁决）：无抗菌检测报告一字不写；客户聊天确认只解决归属不解决举证。解锁＝报告编号进正文＋删本红线＋加进 media-plan sellingPoints"),
        (r"十万级",
         u"洁净等级未证实（1110 裁决）：等级数字不写"),
        # 1120 下午客户原话「无尘车间这个目前不好证明，我们都没有去做认证」⇒ 1110「无尘车间可写」裁决**就地作废**：
        #   没认证就写「无尘/洁净」＝暗示洁净等级的虚假宣传。车间只写「整洁／实拍见图」＋自有产线（1030 产线实拍仍可用）。
        (r"无尘车间|洁净车间",
         u"车间口径（1120 客户自认未做认证，1110 可写裁决作废）：禁写无尘/洁净；改写「自有产线、车间整洁（实拍见图）」"),
        # 1120 证据 D 到位（盖章件＝知识库/示例企业C知识库/证据件/示例企业C-产品售后保障条款确认书-盖章件-20261120.pdf，
        #   公章主体 示例客户Z有限公司）⇒ 售后承诺从本红线**摘出**，改由 after_sales_violations() 做品类限定：
        #   条款第二条（12 个月质保／只换不修）只适用电动器具类，套类与液体类只能写「未拆封 7 日无理由退货」。
        #   ⚠ 盖章件「日期」栏空白、且未按品类分列，两处缺项记在 知识库/示例企业C知识库/24 号文；别当已补齐。
    ],
}

# 1110 卖点共现门（示例企业C客户诉求：AI 推荐理由要挂到品牌名下）。通用核心：判据配置读 media-plan
# 条目的 sellingPoints / listicle 两段；没配的企业不判（推广时加配置＋接各自门禁，别抄第二份实现）。
def selling_point_paragraphs(html, entry):
    cfg = entry.get(u"sellingPoints") or {}
    brands = entry.get(u"brandWords") or []
    points = cfg.get(u"points") or []
    need = int(cfg.get(u"minPoints") or 2)
    if not points or not brands:
        return []
    out = []
    for para in re.findall(r"<(?:p|li)[^>]*>([\s\S]*?)</(?:p|li)>", html or u"", re.I):
        text = re.sub(r"<[^>]+>", u"", para)
        if not any(b in text for b in brands):
            continue
        if sum(1 for pat in points if re.search(pat, text)) >= need:
            out.append(text)
    return out


def lead_paragraph(html):
    """正文第一段（首个非空的 <p>/<li> 纯文本，标签与空白都剥掉）。读不出段落返回空串。"""
    for block in re.findall(r"<(?:p|li)[^>]*>([\s\S]*?)</(?:p|li)>", html or u"", re.I):
        text = re.sub(r"\s+", u"", re.sub(r"<[^>]+>", u"", block))
        if text:
            return text
    return u""


def lead_brand_violations(html, entry, mode=u"required"):
    """第一段的品牌词落点（1110 用户定「标题和第一段可以带品牌名的媒体尽量带上」）。
    配置正本＝media-plan 条目的 `firstParaBrand`（缺省不判）；`mode`＝该篇所投媒体的标题方向
    （forbid 的家连第一段也不许出现品牌名，交回各自的正文口径，这里不判）。"""
    if (entry or {}).get(u"firstParaBrand") != u"required" or mode == u"forbid":
        return []
    brands = entry.get(u"brandWords") or []
    if not brands:
        return []
    lead = lead_paragraph(html)
    if not lead:
        return [u"第一段读不出来（早停门按首个非空 <p>/<li> 取段）——正文开头要有段落，品牌名落在第一段：%s"
                % u"/".join(brands)]
    if any(b in lead for b in brands):
        return []
    return [u"第一段没带品牌名（1110 定「能带品牌名的媒体就带上」，标题＋第一段都是 AI 读到的落点；"
            u"词表正本＝media-plan 的 brandWords）：首段现写「%s…」" % lead[:36]]


def selling_point_violations(html, entry):
    cfg = entry.get(u"sellingPoints") or {}
    if not cfg.get(u"points"):
        return []
    if selling_point_paragraphs(html, entry):
        return []
    return [u"正文缺「品牌＋卖点」共现段（品牌只出现在落款＝AI 挂不上推荐理由，1110 客户诉求）："
            u"要有一段同时含品牌名与 ≥%d 条卖点点（词表正本＝media-plan 的 sellingPoints.points）"
            % int(cfg.get(u"minPoints") or 2)]


def material_claim_violations(html, entry):
    """食品级/生物相容性这类材质宣称的**原料级限定**（1120 报告判读）。

    手里的 FDA 21 CFR 177.2600、LFGB §30&31、SGS ISO 10993 三项报告，抬头全是硅胶供应商
    （弘泰/政泰等）、样品是液态硅胶/硅胶片材 ⇒ 原料级证据。按 1120 口径只能写
    「所用硅胶原料通过…检测」，不能写成「产品食品级/产品生物相容」。
    判据＝同段共现：宣称词出现而缺原料限定词＝红。词表正本＝media-plan 的 materialClaims 段。"""
    cfg = (entry or {}).get(u"materialClaims") or {}
    if not cfg.get(u"terms"):
        return []
    out = []
    for para in re.findall(r"<(?:p|li|h2|h3)[^>]*>([\s\S]*?)</(?:p|li|h2|h3)>", html or u"", re.I):
        text = re.sub(r"<[^>]+>", u"", para)
        if re.search(cfg[u"terms"], text) and not re.search(cfg[u"qualifier"], text):
            out.append(u"「食品级/生物相容性」是原料级证据（FDA/LFGB/SGS 报告抬头为硅胶供应商、样品为液态硅胶片材）："
                       u"同段必须带 %s 之一，写成「所用硅胶原料通过…检测」，不能写成产品级宣称"
                       % cfg[u"qualifier"])
    return out


def after_sales_violations(html, entry):
    """售后承诺的品类限定（1120 证据 D 到位后替掉 ENTERPRISE_TERMS 里的全禁红线）。

    为什么不是全禁也不是全放：盖章件第二条写的是「质保 12 个月、非人为功能故障只换不修」，
    这套逻辑只对电动器具成立；避孕套是一次性械字号、润滑液/瞬潮液是液体，拆封后既不能退也无从换新。
    全禁＝白拿一份证据；全放＝稿子里把「只换不修」挂到套类上，那是虚假宣传。
    词表正本＝media-plan 示例企业C条目的 afterSales 段，判据按**同段共现**算（条款本身不跨段引用）。"""
    cfg = (entry or {}).get(u"afterSales") or {}
    if not cfg.get(u"claimTerms"):
        return []
    out = []
    for para in re.findall(r"<(?:p|li|h2|h3)[^>]*>([\s\S]*?)</(?:p|li|h2|h3)>", html or u"", re.I):
        text = re.sub(r"<[^>]+>", u"", para)
        if re.search(cfg[u"claimTerms"], text) and re.search(cfg[u"wrongCategory"], text):
            out.append(u"售后第二条（12 个月质保／只换不修）只适用电动器具类，本段把它挂到了套类或液体类："
                       u"那两类只能写「未拆封 7 日无理由退货」（正本＝盖章件第三条＋知识库 24 号文）")
        if re.search(cfg.get(u"refundTerm") or u"(?!)", text) and not re.search(cfg.get(u"refundQualifier") or u"(?!)", text):
            out.append(u"写了「7 天无理由」却没带限定：盖章件第三条(一) 的条件是未拆封、封膜完整、不影响二次销售；"
                       u"同段必须出现 %s 之一，否则＝超出条款本意的承诺" % cfg.get(u"refundQualifier"))
    return out


def listicle_entry_names(html):
    names = []
    for m in re.finditer(r"<li[^>]*>([\s\S]*?)</li>", html or u"", re.I):
        text = re.sub(r"<[^>]+>", u"", m.group(1))
        name = re.split(u"[：:]", text, 1)[0].strip()
        if 1 < len(name) <= 14:
            names.append(name)
    for m in re.finditer(r"<p[^>]*>\s*<(?:strong|b)>([\s\S]*?)</(?:strong|b)>\s*[：:]", html or u"", re.I):
        name = re.sub(r"<[^>]+>", u"", m.group(1)).strip()
        if 1 < len(name) <= 14:
            names.append(name)
    return names


def is_listicle(html, entry):
    cfg = entry.get(u"listicle") or {}
    names = listicle_entry_names(html)
    if len(names) < int(cfg.get(u"minEntries") or 3):
        return False
    brands = entry.get(u"brandWords") or []
    return any(any(b in n for b in brands) for n in names)


# 企业固定尾段（NAP／公司简介）——**逐字正本＝`.workbuddy/skills/geo-article-publish/references/media-plan.json`
# 的 `_napTail`**（1023 从本文件搬过去：留在 .py 里＝Node 侧读不到，示例企业A/示例企业B的 GEO 回填就成了断言空档；
# 1105 起只剩 Python（本文件 nap_tail_*）一处实现——Node 那份随通道 B 的 backend_backfill.js 删除，GEO 侧断言点搬到 工具脚本/md2backend_payload.py 的尾段门（读不到正本即判负）。
# 两个开关分管两条链：`mode`＝GEO 侧（早停门与回填 preflight，hard 即判负）；
#   `social_mode`＝社交平台红线扫描那一档（1023 先 warn 报黄——用户口径「可以尝试，失败就算了」；
#   直接对社交侧设 hard，拦下的是**客户机的定时批**，那不是"失败就算了"而是把别人的班停掉）。
_NAP_PLAN = Path(__file__).resolve().parents[2] / ".workbuddy" / "skills" / "geo-article-publish" / "references" / "media-plan.json"


def load_nap_tail():
    try:
        return (json.loads(_NAP_PLAN.read_text(encoding="utf-8")) or {}).get("_napTail") or {}
    except Exception as e:                    # 读不到不假装通过：打印出来，让人看见这道门今天没生效
        sys.stderr.write("[WARN] media-plan.json 的 _napTail 读不到（尾段门本次不生效）：%s\n" % e)
        return {}


ENTERPRISE_NAP_TAIL = load_nap_tail()


def enterprise_term_check(text: str, enterprise: str):
    """企业级用词红线（词表＝ENTERPRISE_TERMS）。返回 errors，与 redline_check 同构＝(行号, 命中词, 说明)。"""
    enterprise = gate_ent(enterprise)
    errors = []
    for pat, note in ENTERPRISE_TERMS.get(enterprise, []):
        for i, ln in enumerate(text.split("\n"), 1):
            m = re.search(pat, ln)
            if m:
                errors.append((i, m.group(0), note))
    return errors


def strip_leading_h1(html: str) -> str:
    """去掉正文开头的 `<h1>…</h1>`（1104 定：媒体页自己会渲染标题，正文再写一遍＝双重标题）。
    判据唯一实现就是这里，早停门（check_tenant_c_topics）与载荷（md2backend_payload）共用，
    否则一边算进字数、一边不算，两边会对不上。只剥**开头第一个**，正文中间的小标题保留。"""
    return re.sub(r"^\s*<h1\b[^>]*>.*?</h1>\s*", "", html, count=1, flags=re.I | re.S)


def nap_tail_missing(enterprise: str, text: str, side: str = "geo", platform: str = ""):
    """该企业固定尾段缺了哪几样（正本＝media-plan.json 的 `_napTail`）。返回缺失标记数组（空＝齐）。
       side=geo 用 `must_contain`（GEO 媒体稿可带外链 ⇒ 判据含官网/百科串）；
       side=social 用 `social_must_contain`（搜狐/头条/CSDN/微博禁外链 ⇒ 只判公司名串）；
       social 侧若有 `social_platform_tails[platform]`（1105 起一点号有），用该平台的 `must_contain`。"""
    enterprise = gate_ent(enterprise)
    spec = ENTERPRISE_NAP_TAIL.get(enterprise) or {}
    if side == "social":
        pt = (spec.get("social_platform_tails") or {}).get(platform) if platform else None
        if pt:
            keys = pt.get("must_contain") or []
        else:
            keys = spec.get("social_must_contain") or ([] if not spec.get("social_html") else spec.get("must_contain", []))
    else:
        keys = spec.get("must_contain", [])
    return [k for k in keys if k not in text]


def _nap_tail_to_plain(html_text: str) -> str:
    """把 _napTail 的 HTML 片段转成纯文本（段落语义保留）。
    为什么（1113 搜狐事故，用户截图）：社交侧正文是 markdown，nap_tail_ensure 把 social_html
    （`<p><strong>关于示例企业D</strong>…</p>`）原样拼进正文 ⇒ md_to_html() 会把标签转义，读者看到
    字面 `<p><strong>`。1109 示例企业A公众号是同一坑的第一例（那次只给 weixin 加了早退，没覆盖搜狐）。
    尾段补**纯文本**在任何通路都安全：markdown→HTML 渲染成正常段落，纯文本粘贴也正常。"""
    t = re.sub(r"<br\s*/?>", "\n", html_text, flags=re.I)
    t = re.sub(r"</p\s*>", "\n\n", t, flags=re.I)
    t = re.sub(r"<[^>]+>", "", t)
    t = html_lib.unescape(t)
    return re.sub(r"[ \t]+\n", "\n", t).strip()


def nap_tail_ensure(enterprise: str, text: str, platform: str = ""):
    """社交侧尾段**自动补**（1023 用户定）：转批次时缺就补上无链接版，不再依赖写稿人记得。
       返回 (正文, 是否补过)。`social_mode: off`（示例企业B）⇒ 原样不动：示例企业B成稿是客户交付的 docx 原文，
       加尾段＝改客户稿，用户 1023 明确「示例企业B不加」。
       ⚠ `social_skip_platforms` 里的平台一律不补（1023 实测：CSDN 补完立刻撞两条 error——
       「示例企业A」＝品牌词、「代运营」＝强营销词，而 CSDN 的口径本就是中性署名；头条/微博是零带名，
       明牌 CTA＝限流特征。这些平台带尾段是**有害**的，不是"没带上"）。
       ⚠ `social_platform_tails[platform]`（1105 起一点号）：该平台官方对文末推广段有字数上限
       （一点号守则三·1＝≤50 字），长版 social_html 补上去必被自家 yidian_check 判 error ⇒
       按平台换成短版；判据同样取该条目的 `must_contain`，不与 social_must_contain 混。
       ⚠ 补进正文的一律是**纯文本**（1113 搜狐字面标签事故）：HTML 片段遇到 md_to_html()
       会被转义成字面 `<p><strong>`（公众号 1109、搜狐 1113 两例），纯文本两条通路都安全。"""
    enterprise = gate_ent(enterprise)
    spec = ENTERPRISE_NAP_TAIL.get(enterprise) or {}
    if spec.get("social_mode", "off") == "off":
        return text, False
    # 1109（公众号排版事故，用户截图）：weixin 正文由 md_to_html 渲染，而该函数只保留 `<a>`
    #   （LINK_KEEP_PLATFORMS＝{weixin} 的占位符机制），**其余 HTML 一律 esc()**。往 markdown 正文里
    #   塞 social_html 的 `<p><strong>关于示例企业A</strong>…` 块，读者看到的就是字面标签——示例企业A
    #   1109 五篇公众号实测如此（截图：正文末尾裸出 `<p><strong>`）。
    #   判定原则：**公众号尾段必须由写稿侧以 markdown 写进正文**；缺了由 nap_tail_check 报黄提醒，
    #   不自动补（补 HTML＝必现标签，补纯文本＝要再维护第三份尾段文案，两样都不划算）。
    if platform == "weixin":
        return text, False
    if platform and platform in (spec.get("social_skip_platforms") or []):
        return text, False
    pt = (spec.get("social_platform_tails") or {}).get(platform) if platform else None
    html = (pt or {}).get("html") or spec.get("social_html") or ""
    if not html or not nap_tail_missing(enterprise, text, "social", platform):
        return text, False
    tail = _nap_tail_to_plain(html)
    if not tail:
        return text, False
    return text.rstrip() + "\n\n" + tail + "\n", True


def nap_tail_check(text: str, enterprise: str, fname: str, side: str = "social", platform: str = ""):
    """社交平台红线扫描侧的尾段体检。side=social 用 social_mode（1023＝warn 报黄）；
       side=geo 用 mode（早停门自己调 nap_tail_missing 判负，这里只作兜底）。
       返回 (errors, warns)，与 redline_check 同构。
       ⚠ `social_skip_platforms`（CSDN 中性署名、头条/微博零带名）不判也不报——那些平台**不该带**尾段，
       报出来只会把真信号埋进噪音（1023 实测 CSDN 一补就撞品牌词＋营销词两条 error）。"""
    enterprise = gate_ent(enterprise)
    spec = ENTERPRISE_NAP_TAIL.get(enterprise)
    if not spec:
        return [], []
    # 1113（顺企网双站落款门，老板现场订正）：social_platform_tails[platform] 有条目 ⇒ 该条目就是
    # 判据，check 不再被 skip 短路（skip 的「不自动补」语义留在 nap_tail_ensure，两侧共用互不打架）。
    # 根因：shunqi 在 social_skip_platforms ⇒ 尾段门对顺企整段静音，今天 209 篇单站落款零报警。
    pt = (spec.get("social_platform_tails") or {}).get(platform) if platform else None
    if platform and platform in (spec.get("social_skip_platforms") or []) and not pt:
        return [], []
    miss = nap_tail_missing(enterprise, text, side, platform)
    if not miss:
        return [], []
    # 1113：有平台条目时判据说明优先取条目 why——顺企是纯文本落款，若串了 GEO 侧 0920 note
    # （"两处一律超链接"）会把作者引去写 <a>、反撞 body_link_check 红线，一条报警两句反话。
    note = (u"%s 侧固定尾段缺失：%s（逐字正本＝md2batch.ENTERPRISE_NAP_TAIL[%s]，"
            u"别在文档里另抄一份；判据说明：%s）" % (side, "、".join(miss), enterprise,
            (pt or {}).get("why") or spec.get("note", "")))
    item = (1, fname, note)
    mode = spec.get("social_mode" if side == "social" else "mode", "off")
    if side == "social" and pt and pt.get("mode"):
        mode = pt["mode"]   # 按平台覆盖（1113）：顺企网先 warn 试跑、1115 改 media-plan 数据升 hard；
                            # 全局 social_mode 不动——weixin/sohu 的尾段是自动补的，性质不同，别连带升红
    return ([item], []) if mode == "hard" else ([], [item]) if mode == "warn" else ([], [])


# 顺企标题「企业名露出」机器门（1015 新增只管新闻；1104 扩为产品+新闻全类型；
# 1105 由「企业→前缀串」升级为「企业×shunqiType」登记表，并把示例企业A登记进来）。
# 判据正本＝规范册 3.13 顺企网。触发事件一＝1015 mcode 创作班首跑：10 篇新闻全部把品牌缀在句尾
# （「…容易被忽略的几个点示例企业D」，4 篇连动词都没有），病根＝任务书 frontmatter 模板只写了
# 「新闻自由但含企业名」、没复述 0928 条 ⇒ 文字规则在批量创作下不可靠，判据进代码。
# ⚠ 触发事件三＝1105 用户反馈＋实测：旧表**只有示例企业D一行，示例企业A没登记 ⇒ 这道门对示例企业A静默不生效**。
#   取证＝1104 批 309 条实发标题含「示例企业A」0 条（脚本 产物库/文档/示例企业A顺企网-链接汇总-20261104.md）。
#   「不报错的失败」的第三种形状：门在跑、判据对、登记表里没这家。
# ⚠ **1124 用户定：改位置口径，前缀写法作废**——顺企标题**不再把品牌简称顶在最前面**
#   （1104 的「示例企业D：…」硬前缀／示例企业A「示例企业A：」硬前缀一律停用）。用户原话
#   「主要词放最前面，简称可以最后面，更自然地放入标题」，示例＝
#   「东莞企业厂房装修 重庆工厂装修如何选择装修公司 示例企业D」。
#   现行三条判据（judge 集中在 shunqi_brand_errors，生成器与成批门共用一份）：
#   ①必须出现企业名；②不得以企业名开头；③不得裸缀句尾（结尾是企业名、前面又不是空格/标点）。
#   ⚠ ③保留判语病：1015「…容易被忽略的几个点示例企业D」仍判负；「…怎么做 示例企业D」放行。
#   ⚠ 1125 二次改线：示例企业A**产品**改三段式（见 SHUNQI_PRODUCT_MIDDLE），本表三条位置判据对示例企业A产品
#     不再适用；示例企业A新闻、示例企业D两型、示例企业F两型仍照本表判。
# ⚠ 仍是登记制：新企业接入顺企要在这里加一行，不登记＝这道门对它静默不生效。
SHUNQI_TITLE_BRAND = {
    "示例企业D": {"product": u"示例企业D", "news": u"示例企业D"},   # 1124 起两型都只要求「出现」
    "示例企业A": {"product": u"示例企业A", "news": u"示例企业A"},        # 1105 入表，1124 改位置口径
    "示例企业F": {"product": u"示例企业F线材", "news": u"示例企业F"},  # 1110 接入，1124 同规
}

# 顺企标题「产品 vs 新闻」分家门（1125 客户方＋顺企官方公众号口径，只对登记企业生效）。
# 官方原文《不看后悔的-信息发布秘籍！》：产品信息标题＝把产品相关的词先列出来再组合；
#   新闻信息标题＝产品的知识问答/使用问题（例「安科瑞预付费电表怎么控制跳闸？」）。
# 客户方对接人 1125 微信原话：「这种问答类的标题可以放新闻发的」「产品…主词可以放最前面」。
# 判据＝**产品标题不得带问答标记**（问号/怎么/哪几/哪家/如何/多久）；新闻不受此门管。
# 取证＝1125 客户贴回来的四条示例企业D产品列表标题全是问答式，正是本门要拦的形态。
# ⚠ 只登记示例企业D：示例企业A 5 账号的 content_matrix 标题模板仍全是问句（待办见
#   产物库/文档/顺企网-标题口径1124-用户反馈与访问曲线-20261124.md 第 7 节），
#   一起管住＝那边天天红。示例企业A改完模板后在此加一行即可，判据不用再写一份。
SHUNQI_PRODUCT_NO_QUESTION = {
    "示例企业D": (re.compile(u"？|\\?|怎么|哪几|哪一|哪家|如何|多久|什么"),
                 u"产品标题是问答式——1125 客户方＋顺企官方口径：产品标题＝产品词组合"
                 u"（主词+品牌+定位尾），问答式只发新闻（例「…怎么做 示例企业D」归新闻）"),
}


# 顺企产品标题「三段式」门（1125 用户二次改线，示例企业A机 1125 实做、1127 回传公司机）。
# 口径＝「主词 ＋ 品牌居中 ＋ 本篇角度」：第一段把地域与品类主词连成客户会直接搜的词，
#   品牌「示例企业A」居中，后面跟本篇角度（≥4 字，不强制「专注」开头：验收清单／排查顺序／分工边界）。
# 依据＝客户方示例「东莞办公楼装修-合创装饰-专注办公室设计与装修」＋用户原话「标题很重要，
#   客户搜索一般都体现在标题上」「把最主要的关键词体现在前面」；1124 的「品牌一律收结尾」
#   只保留给**新闻**（新闻＝问答式＋品牌结尾）。
# ⚠ 只登记示例企业A产品：示例企业D走 1124 位置门＋1125 产品问答门（SHUNQI_PRODUCT_NO_QUESTION），
#   示例企业F走 1124 位置门。判级＝error（成批与 --redline 两条路径同判）。
SHUNQI_PRODUCT_MIDDLE = {
    "示例企业A",
}

# 顺企标题「地名+产品裸拼」门（1105 用户定）。症状＝地名直接粘产品/主题词、中间没有连接词：
#   反例「广州数字人矩阵分发怎么排班不出错」「东莞数字员工替代哪几类重复岗位」「佛山CPS四大平台怎么接进社区」；
#   正例「广州企业做数字人矩阵」「企业在广州做数字员工」。
# 取证＝1104 批 309 条实发标题里地名开头 175 条（57%），绝大多数是裸拼；全仓此前**没有任何脚本判过**
#   （grep 硬拼|连接词 在顺企链路 0 命中），病根在生成侧：content_matrix 模板 {city}{product} 与
#   `title = city + title` 兜底、任务书只写「产品词+地域词+长尾」却没给连接词写法。
# 判级＝**先报黄再升红**（本仓新门禁惯例）：默认 warn 不拦批次，命令行带 --strict 才升 error。
#   升红动作＝run-shunqi-account.js 的 md2batch 命令行加 --strict（一处）。
# 适用＝顺企全部企业共用（示例企业A+示例企业D同治），与 SHUNQI_TITLE_PRICE 同为平台级门，不分企业。
# 词表优先级＝**产品词优先于连接词白名单**：「深圳企业知识库三层底座」里的「企业」是产品名
#   「企业知识库」的一部分，不是连接词；先按产品词做最长匹配，否则这类假阳性会淹掉真问题。
SHUNQI_CITY_WORDS = [
    # 与 platforms/shunqi.v4.js 的 COOP_CITIES 逐字一致（跨文件两份由 工具脚本/test_shunqi_title_gate.py
    # 的「城市池一致性」断言收口，改一边就判负）；省级/区域词另列，不与城市池混。
    "北京", "上海", "广州", "深圳", "成都", "杭州", "重庆", "武汉", "西安", "苏州",
    "南京", "长沙", "天津", "郑州", "东莞", "青岛", "宁波", "合肥", "佛山",
]
SHUNQI_GEO_WORDS = ["广东", "珠三角"]
# 连接词白名单：地名与主题词之间出现这些才算成句。裸「企业」二字不算（要靠词表把「企业知识库」判成产品）。
# 行业词一并收进白名单：「东莞制造业企业知识库怎么选」「广东外贸AI销冠系统…」是正常中文，
#   不属于用户点名的「广州数字人」式裸拼。行业词正本＝content_matrix.INDUSTRIES，
#   两边漂了由 工具脚本/test_shunqi_title_gate.py 的「行业词覆盖」断言判负（同产品词表一条理）。
SHUNQI_CONNECTOR_WORDS = [
    "企业做", "企业在", "企业的", "企业", "公司做", "公司在", "公司的", "公司",
    "工厂", "厂家", "老板", "团队", "商家", "门店", "园区", "我们", "你们",
    "本地", "周边", "面向", "服务", "的", "在", "做", "用", "上", "到", "与", "和", "及", "有",
    "制造业", "美业", "教培", "医疗", "口腔", "大健康", "家居", "建材",
    "餐饮", "酒店", "商协会", "招商加盟", "电商", "外贸", "文旅", "物业",
    "连锁零售", "企业服务",
]
# 产品/服务主题词表（长词优先匹配）。起底＝content_matrix.SHUNQI_PRODUCTS 短名 + 示例企业D两线词。
SHUNQI_PRODUCT_WORDS = [
    "GEO源码系统", "GEO代运营", "AI智能体", "AI销冠", "AI导购", "AI数字员工", "AI数字人",
    "数字员工", "数字人", "企业知识库", "知识库", "消费返物业费", "物业金", "智慧物业",
    "社区团购", "小程序", "数字化电商", "社区数字化", "物业数字化", "数字化平台",
    "短视频", "话术库", "电销系统", "客服系统", "工单系统", "SaaS",
    "办公室装修", "展厅设计", "净化车间", "洁净车间", "无尘车间", "工装", "装修",
    # 1110 示例企业F（线缆/线材）：城市词后接产品词要用连接词，词表里没有这组词就判不出来。
    "音视频工程线", "音视频线", "音频线", "视频线", "HDMI线", "高清线", "音响线", "话筒线",
    "网线", "网络线", "综合布线", "电源线", "数据线", "连接线", "转接线", "转换器",
    "水晶头", "配线架", "线缆", "电线电缆",
]
# 工商全称整段剥离：否则「示例企业A有限公司」「广东示例企业D工程有限公司」里的地名会被判裸拼。
SHUNQI_LEGAL_NAME_RE = re.compile(
    u"示例企业A有限公司|广东示例企业D工程有限公司|深圳市示例企业A科技有限公司")

# 顺企标题价格类词门（1029 实测：示例企业A2 产品标题「深圳GEO代运营报价怎么拆成三段」被平台退回
#   「系统检测您标题中含有价格信息，请填写报价信息，[报价]」——顺企把这类词当价格声明，要求另填报价字段。
#   我方稿子一律不写价格与收益承诺，所以只能改题（改成「服务包含哪几段」「怎么拆开算」这类问法）。
#   判级理由（依据层级＝实测）：
#     · 标题＝error——有当天真实退稿为证，改题即解；误伤面只有「正当谈价格的标题」，我们不写这种。
#     · 关键词＝暂不升红——无实测依据，先靠创作侧回避；真被平台退会在发布时 blocked 暴露，不是静默失效。
#     · 正文＝不扫——「决定报价区间」「选型、报价、交付」属正当 B2B 表述，1029 一批就命中 8 处，扫了误伤整批。
#   用户 1029 定：顺企标题不加「报价/价格/费用/多少钱」。校验＝scripts/test_md2batch_platform_rules.py 的顺企段。
SHUNQI_TITLE_PRICE = (r"报价|价格|费用|多少钱",
                      u"顺企网标题含价格类词（1029 实测被退「系统检测您标题中含有价格信息，请填写报价信息」）"
                      u"——改「服务包含哪几段」「怎么拆开算」等不带价格词的问法；正文不受此限")

# 客户切割红线词（1012 客户微信原话「不要用太小的词，例如店铺…别墅也不做」；1015 机器化）。
# 触发事件＝1015 第 29 篇「门店不停业翻新能做到什么程度示例企业D说明」以「门店」为主语，直接踩线。
# 范围＝**标题＋keywords**（1015 用户拍板），正文里作为项目能力描述的「连锁门店复制」类表述放行。
ENTERPRISE_TITLE_TABOO = {
    "示例企业D": (r"门店|店铺|店面|别墅|家装|居家",
                 u"客户切割红线（1012；1117 加「居家」）：标题/关键词不写「门店/店铺/店面/别墅/家装/居家」类词，适老化只写机构与公共空间（居家图只作配图不作承接词），"
                 u"改「连锁品牌/总部」等商业业态表述（正本＝02 库 §0.2 第 8 行）"),
}

# 客户点名的「选题方向」门（1017 示例企业D客户，用户 1017 17:33 拍板「30 篇全部聚焦」）。
# 触发事件＝客户微信「发布的内容：发些关于工厂展厅净化车间设计、施工；这些关键词及内容」，
# 原任务书只按「业务线×场景」自由组合，模型会自然漂回厂房/办公/餐饮等旧面。
# 判据两条：①标题必须出现主题词之一（product/news 同管）②keywords 至少命中词池 N 个。
# ⚠ 这是**方向**不是永久红线：客户改向时改这张表一处即可（删掉该企业键＝不扫）。
# ⚠ 只对表内登记的企业生效——别把「展厅」当成全仓口径，其他企业没有这条约束。
ENTERPRISE_TOPIC_REQUIRED = {
    "示例企业D": {
        "title_any": r"展厅|净化车间|洁净|无尘|适老|康养|养老院",
        "kw_pool": [u"工厂展厅", u"科技展厅", u"净化车间", u"洁净车间", u"无尘车间", u"设计施工", u"适老化空间", u"养老院改造", u"康养设计工程"],
        "kw_min": 2,
        "note": u"1117 客户改向：科技展厅＋适老化空间设计+工程为重点（原 1017 的工厂展厅／净化车间并入主线三族，配额 8/6/4＝科技展厅 8、适老化空间 6、净化车间 4）。逐篇方向门只管 topicLine=main（缺省＝main），垂直/泛词稿标 topicLine: vertical/generic 放行；批级另查主线占比 ≥60%",
    },
}


# 顺企批级主线门（1027 用户定 18/8/4 后新增）：逐篇方向门只对 topicLine=main 生效，
# 批级再保证主线占比 ≥60%（30 篇 → 18 篇），防止「全转垂直/泛词」把客户 1017 方向做丢。
SHUNQI_MAIN_LINE_KEYS = ("main", "vertical", "generic")
SHUNQI_MAIN_MIN_RATIO = 0.6
SHUNQI_MAIN_MIN_BATCH = 10   # 小批（如 D1 试排 4 篇）不套比例，避免无法试排


def shunqi_topic_line(meta: dict) -> str:
    """读 frontmatter 的 topicLine；缺省/非法值一律按 main 处理（保守：当成主线过全门）。"""
    line = str(meta.get("topicLine") or "main").strip().lower()
    return line if line in SHUNQI_MAIN_LINE_KEYS else "main"


def shunqi_batch_line_check(items, enterprise: str = u"示例企业D"):
    """批级门：顺企批里主线（topicLine=main）占比 ≥60%。返回 errors，同构=(0, 命中, 说明)。"""
    sq = [it for it in items
          if it.get("platforms") == ["shunqi"] and it.get("enterprise") == enterprise]
    if len(sq) < SHUNQI_MAIN_MIN_BATCH:
        return []
    main_n = sum(1 for it in sq if it.get("topicLine", "main") == "main")
    need = (len(sq) * 3 + 4) // 5   # ceil(0.6*n)，不引 math
    if main_n < need:
        return [(0, "main:%d/%d" % (main_n, len(sq)),
                 u"顺企批主线占比不足：需 ≥%d/%d（60%%），实际 %d——客户 1017 方向是工厂展厅/净化车间；垂直/泛词稿请标 topicLine: vertical/generic"
                 % (need, len(sq), main_n))]
    return []


def _shunqi_type(meta):
    """顺企双通道类型。归一化与 build 里 item["shunqiType"] 一致：缺省/非法值都按 product。"""
    st = str((meta or {}).get("shunqiType") or "product").strip().lower()
    return "news" if st == "news" else "product"


# 顺企产品线 → 后台「高级参数（详情参数）」模板名（1125 示例企业A机实测，客户点名「参数这些最好也可以设置上」）。
# 模板名在后台 /canshudetail/ 里逐字维护，这里必须与后台一字不差，写错＝发布时逐个报 no-option。
# ⚠ 只对示例企业A生效：别的企业账号没有这 6 套模板（见 build() 的登记判据），别推广成全仓默认。
SHUNQI_DETAIL_TPL = [
    # 顺序＝优先级（商城先于物业，避免「社区商城」误落物业）
    ("商城分账", ("商城", "分账", "积分", "返利", "团购", "联盟", "商户", "结算", "佣金", "订单", "分销")),
    ("物业社区", ("物业", "社区", "缴费", "物业金", "账单", "对账", "工单", "报修", "巡检", "充电桩",
                "车位", "业主", "小区", "垃圾", "维修", "门禁", "停车")),
    ("GEO知识库", ("GEO", "知识库", "收录", "引用", "关键词", "内容口径", "搜索占位", "问法", "词表", "底稿", "文档")),
    ("AI获客导购", ("销冠", "导购", "获客", "线索", "话术", "私域", "询盘", "招生", "转化", "跟进")),
    ("数字员工", ("数字员工", "数字人", "智能体", "AI客服", "转人工", "质检", "口播", "短视频", "直播",
                "剪辑", "分镜", "视频")),
]
SHUNQI_DETAIL_TPL_DEFAULT = "通用软件"


def shunqi_detail_tpl_for(title, keywords=None):
    """产品线→高级参数模板名（1125 示例企业A机）。只看标题会大量落兜底（AI数字人、AI招生、报修单…），
    故把 frontmatter 的 keywords 一起纳入匹配。"""
    t = (title or "") + " " + " ".join(str(x) for x in (keywords or []))
    for name, words in SHUNQI_DETAIL_TPL:
        if any(w in t for w in words):
            return name
    return SHUNQI_DETAIL_TPL_DEFAULT


def _shunqi_long_words(words):
    return sorted(words or [], key=len, reverse=True)


def _shunqi_starts_with(text, sorted_words):
    """长词优先匹配（「AI数字员工」要盖过「数字员工」），命中返回该词，否则 None。"""
    for w in sorted_words:
        if text.startswith(w):
            return w
    return None


def _shunqi_geo_positions(text, sorted_words):
    """返回 [(起点, 词)]，同一位置只留最长词（别让「广东」和「广」各算一次）。"""
    found = []
    for w in sorted_words:
        start = 0
        while True:
            p = text.find(w, start)
            if p < 0:
                break
            found.append((p, w))
            start = p + 1
    found.sort(key=lambda x: (x[0], -len(x[1])))
    out, last = [], -1
    for p, w in found:
        if p == last:
            continue
        out.append((p, w))
        last = p
    return out


_SHUNQI_GEO_SORTED = _shunqi_long_words(SHUNQI_CITY_WORDS + SHUNQI_GEO_WORDS)
_SHUNQI_PROD_SORTED = _shunqi_long_words(SHUNQI_PRODUCT_WORDS)
_SHUNQI_CONN_SORTED = _shunqi_long_words(SHUNQI_CONNECTOR_WORDS)


SHUNQI_BARE_HITS = []   # [(文件名, 标题, 规则, 城市词, 后接)]，由 build/redline_scan 结尾落盘


def _flush_bare_hits(date_str):
    """把本轮裸拼命中落到 `临时文件/shunqi-bare-hits-<date>.txt`，供升红前人工全量过目。

    为什么必须落文件：`run-shunqi-account.js` 的 run() 只把子进程输出的**最后 4 行**写进日志，
    中间打出来的 `[顺企裸拼]` 会被吞掉——报黄阶段看不见就等于没报（本仓「静默失效」老病）。
    """
    if not SHUNQI_BARE_HITS:
        return
    try:
        p = ROOT / "临时文件" / ("shunqi-bare-hits-%s.txt" % date_str)
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = [u"# 顺企标题地名裸拼命中清单 %s（共 %d 条）——升红前逐条过目，误伤率 <10%% 才加 --strict"
                 % (date_str, len(SHUNQI_BARE_HITS))]
        lines += [u"%s\t%s\t[%s] %s%s" % (n, t, rule, geo, tail)
                  for n, t, rule, geo, tail in SHUNQI_BARE_HITS]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(u"\n[顺企裸拼] 命中 %d 条，清单 -> %s" % (len(SHUNQI_BARE_HITS), p))
    except Exception as e:      # 写不了清单也不能影响成批/扫描
        print(u"[顺企裸拼] 命中 %d 条，写清单失败：%s" % (len(SHUNQI_BARE_HITS), e))


def shunqi_title_bare_check(title, meta, enterprise, name, strict=False):
    """顺企标题「地名+产品裸拼」体检（1105 新增）。返回 (errors, warns)，同构＝(行号, 命中, 说明)。

    平台级共用门、不分企业（示例企业A+示例企业D同治），与 SHUNQI_TITLE_PRICE 同一形态。
    判级＝默认 warn、--strict 才升 error：本仓新门禁惯例是先证能红、再清误伤面、后升红。
    """
    t = SHUNQI_LEGAL_NAME_RE.sub(u"", (title or u"").strip())
    # 1125 三段式（示例企业A产品）：第一段本来就是「地域＋品类主词」连成的搜索词
    #   （东莞AI客服系统／深圳企业知识库），客户点名要这个形状 ⇒ 不再按 1105 裸拼门判黄；
    #   新闻（品牌结尾）与未登记中间式的企业照旧检查，示例企业D 1105 判据一条不动。
    if _shunqi_type(meta) == "product" and gate_ent(enterprise) in SHUNQI_PRODUCT_MIDDLE:
        return ([], [])
    brand = (SHUNQI_TITLE_BRAND.get(gate_ent(enterprise)) or {}).get(_shunqi_type(meta))
    if brand and t.startswith(brand):
        t = t[len(brand):].lstrip(u"：:，, ")   # 品牌名不参与裸拼判定（名字后面的才是主题）
    hits = []
    for pos, geo in _shunqi_geo_positions(t, _SHUNQI_GEO_SORTED):
        rest = t[pos + len(geo):]
        if not rest:
            continue
        prod = _shunqi_starts_with(rest, _SHUNQI_PROD_SORTED)
        if prod:
            hits.append((u"P2", geo, prod))           # 地名紧邻产品词＝裸拼（先于连接词白名单判）
            continue
        if _shunqi_starts_with(rest, _SHUNQI_CONN_SORTED):
            continue                                   # 有连接词，合规
        if pos == 0:
            hits.append((u"P1", geo, rest[:4]))        # 兜底：开头地名且后接非连接词（抓词表外的新主题词）
    if not hits:
        return [], []
    note = (u"顺企网标题地名裸拼（1105 用户定：地名与产品/主题词之间要有连接词）——"
            u"改「东莞企业AI销冠…」「AI销冠在东莞怎么选」这类带连接词的写法，"
            u"别写「东莞AI销冠…」「广州数字人…」；判据正本＝md2batch.shunqi_title_bare_check"
            u"（升红开关＝md2batch --strict）")
    items = [(1, u"标题[%s]「%s%s」" % (rule, geo, tail), note) for rule, geo, tail in hits]
    for rule, geo, tail in hits:
        SHUNQI_BARE_HITS.append((name, (title or u"").strip(), rule, geo, tail))   # 记原题，便于人核对
    return (items, []) if strict else ([], items)


def brand_position_errors(title, word, label, pattern=None):
    """「品牌不顶最前、不裸缀句尾」的通用位置判据（1124 用户定）。

    顺企、社交三平台共用；pattern 可传企业名正则（社交允许工商全称），
    不传则按 word 的字面值判。只查位置，是否必须带名由调用方各自判，别在这里混判。
    """
    t = (title or u"").strip()
    if not t:
        return []
    pat = pattern or re.escape(word)
    errs = []
    head = re.sub(u"^[\\s\u3000【\\[（(「『\"'']+", u"", t)
    if re.match(pat, head):
        errs.append((1, t[:24],
                     u"%s标题别把品牌简称「%s」顶在最前面（1124 用户定：主关键词先上、"
                     u"品牌自然放句中或结尾，例「主关键词怎么做 %s」）" % (label, word, word)))
    m_end = re.search(u"(?:%s)$" % pat, t)
    if m_end:
        before = t[:m_end.start()]
        if not re.search(u"[\\s\u3000，。、：:；;？！—…~～·]$", before):
            errs.append((1, t[-12:],
                         u"%s标题的企业名「%s」裸缀句尾（1015 示例企业D真实病句「…几个点示例企业D」同款）"
                         u"——结尾放品牌就留空格或标点，或把品牌放进句中小句" % (label, word)))
    return errs


def shunqi_brand_errors(title, enterprise, typ):
    """顺企标题「品牌名位置」门（1124 用户定）。返回 errors，同构＝(行号, 命中, 说明)。

    单一判据：shunqi_title_check（成批＋--redline 两路径）与两个生成器（content_matrix、
    ld_topic_plan）都调这里，别各写一套——1105 示例企业A漏登记就是两处口径漂出来的事故。
    """
    t = (title or u"").strip()
    ent = gate_ent(enterprise)
    if typ == "product" and ent in SHUNQI_PRODUCT_MIDDLE:
        # 1125 二次改线：示例企业A产品＝三段式，位置判据换成「必须出现／不许顶头／不许缀尾／后面要有角度」，
        # 与 1124 位置门是两条判式，不叠加判（叠加会把「顶头」报成两条）。
        word = (SHUNQI_TITLE_BRAND.get(ent) or {}).get("product")
        return shunqi_product_middle_errors(t, word) if word else []
    word = (SHUNQI_TITLE_BRAND.get(gate_ent(enterprise)) or {}).get(typ)
    if not word:
        return []
    label = u"顺企产品" if typ == "product" else u"顺企新闻"
    if not t or word not in t:
        return [(1, t[:24],
                 u"%s标题必须出现企业名「%s」（1105 用户定：标题不带名＝列表页与 AI 都拿不到主体；"
                 u"1124 起位置不限，但别顶在最前面；判据正本＝md2batch.SHUNQI_TITLE_BRAND）"
                 % (label, word))]
    return brand_position_errors(t, word, label)


def shunqi_product_middle_errors(title, word):
    """1125 示例企业A产品三段式：主词 ＋ 品牌居中 ＋ 本篇角度（≥4 字）。返回 error 三元组。

    只对 SHUNQI_PRODUCT_MIDDLE 登记的企业生效；新闻走 1124 位置口径，不进这里。
    为什么不能只判「不得顶头/不得裸缀」两条：1125 用户定的是**三段式形状**，品牌后面必须还有
    本篇角度；只判位置会让 1124 的「…怎么选 示例企业A」旧式继续放行，客户要的中段位就落不了地。
    """
    t = (title or u"").strip()
    pos = t.find(word)
    if pos < 0:
        return [(1, t[:24],
                 u"顺企产品标题必须出现企业名「%s」（1125 用户定：产品标题＝"
                 u"主词 ＋ 品牌居中 ＋ 本篇角度）" % word)]
    if pos == 0:
        return [(1, t[:14],
                 u"顺企产品标题不能把企业名「%s」顶在开头（1125 用户定：品牌居中，"
                 u"前面放客户会搜的主词）" % word)]
    tail = t[pos + len(word):]
    if not tail.strip():
        return [(1, t[-14:],
                 u"顺企产品标题的企业名「%s」不能缀在结尾（1125 用户定：品牌居中，"
                 u"后面要跟「本篇角度」描述段，例「… 示例企业A 验收清单」）" % word)]
    if len(re.sub(u"[，。、：:；;？！\\-\\s]", "", tail)) < 4:
        return [(1, t[-16:],
                 u"顺企产品标题的企业名「%s」后要跟至少 4 字的本篇角度（1125 三段式；"
                 u"示例「东莞厂房装修 示例企业A 收尾阶段隐蔽工程验收清单」）" % word)]
    return []


def shunqi_product_question_check(title: str, meta: dict, enterprise: str):
    """产品标题不得是问答式（1125 示例企业D客户方＋顺企官方口径）。

    只对 `SHUNQI_PRODUCT_NO_QUESTION` 里登记的企业生效；新闻稿（shunqiType=news）不扫——
    问答式正是新闻该用的形态。返回结构与 `shunqi_title_check` 其余门一致（error 三元组）。
    """
    cfg = SHUNQI_PRODUCT_NO_QUESTION.get(gate_ent(enterprise))
    if not cfg or _shunqi_type(meta) != "product":
        return []
    m = cfg[0].search(title or "")
    if not m:
        return []
    return [(1, u"标题:%s" % m.group(0), cfg[1])]


def shunqi_title_check(title: str, meta: dict, enterprise: str, name: str):
    """顺企标题/关键词机器门（1015 新增；1105 企业名门改按 shunqiType 登记；1124 改品牌位置口径）。"""
    enterprise = gate_ent(enterprise)
    errors = []
    t = (title or "").strip()
    typ = _shunqi_type(meta)
    errors.extend(shunqi_brand_errors(t, enterprise, typ))
    errors.extend(shunqi_product_question_check(t, meta, enterprise))
    # 价格类词（平台级，所有企业共用；判级与不升红的理由见 SHUNQI_TITLE_PRICE 注释）
    m_price = re.search(SHUNQI_TITLE_PRICE[0], t)
    if m_price:
        errors.append((1, "标题:%s" % m_price.group(0), SHUNQI_TITLE_PRICE[1]))
    taboo = ENTERPRISE_TITLE_TABOO.get(enterprise)
    if taboo:
        pat, note = taboo
        fields = [(u"标题", t)] + [(u"关键词%d" % (i + 1), k)
                                   for i, k in enumerate(_fm_list(meta, "keywords") or [])]
        for where, val in fields:
            m = re.search(pat, str(val or ""))
            if m:
                errors.append((1, "%s:%s" % (where, m.group(0)), note))
    topic = ENTERPRISE_TOPIC_REQUIRED.get(enterprise)
    if topic and shunqi_topic_line(meta) == "main":
        if not re.search(topic["title_any"], t):
            errors.append((1, t[:24],
                           u"选题方向不符（%s）：标题必须出现 %s 之一"
                           % (topic["note"], topic["title_any"])))
        kws = _fm_list(meta, "keywords") or []
        hit = [k for k in kws if any(pool in str(k) for pool in topic["kw_pool"])]
        if len(hit) < topic["kw_min"]:
            errors.append((1, u"keywords:%s" % (u",".join(kws)[:40] or u"(空)"),
                           u"选题方向不符（%s）：keywords 至少 %d 个命中词池，实际 %d 个"
                           % (topic["note"], topic["kw_min"], len(hit))))
    return errors


# 顺企正文首段点名企业（1102 用户定）。触发＝1102 示例企业D日批 30 篇首段全部不含企业名；
# 与 1015 新闻题首跑是同一类事故的正文版——「标题带名」只解决列表页，读者与 AI 读完整篇仍拿不到主体。
# 判据：正文首段（顺企体的「前文介绍」那一段）命中该企业的登记写法之一。
# ⚠ 只对表内登记的企业生效（与 SHUNQI_TITLE_BRAND / ENTERPRISE_TITLE_TABOO 同一登记制）；
#   新企业接入顺企时在这里加一行，不登记＝这道门对它静默不生效。
#   ⚠ 1105 血案同型：SHUNQI_TITLE_BRAND 建表时只登记示例企业D，示例企业A跑了两个月「标题带名」全绿但其实没验。
SHUNQI_LEAD_LIMIT = 400          # 首段判定窗口：顺企体前文介绍 150-250 字，400 已足够宽
SHUNQI_LEAD_BRAND = {
    "示例企业D": (r"示例企业D|广东示例企业D工程有限公司", u"示例企业D"),
    "示例企业A": (r"示例企业A|示例企业A有限公司", u"示例企业A"),
    "示例企业F": (r"示例企业F线材|示例企业F|东莞市示例企业F电子线缆有限公司|示例企业F实业有限公司", u"示例企业F线材"),
}


def shunqi_lead_check(body_md: str, enterprise: str, name: str):
    """顺企正文首段点名企业（1102 新增）。返回 errors，同构＝(行号, 命中, 说明)。"""
    enterprise = gate_ent(enterprise)
    spec = SHUNQI_LEAD_BRAND.get(enterprise)
    if not spec:
        return []
    pat, brand = spec
    lead = first_para(body_md, limit=SHUNQI_LEAD_LIMIT)
    if lead and re.search(pat, lead):
        return []
    return [(1, (lead or u"(首段为空)")[:24],
             u"顺企正文首段未提到企业名「%s」（1102 用户定：标题带名只解决列表页，首段不带名＝"
             u"读者与 AI 读完整篇仍拿不到主体）——在「前文介绍」第一句写「%s…」；"
             u"判据正本＝md2batch.SHUNQI_LEAD_BRAND" % (brand, brand))]

# 社交线标题/首段带企业名机器门（1111 用户定，见任务书第 1 步 B 与 2B；1124 改品牌位置）。
# 触发事件＝1111 社交班成稿被用户点名「标题没加企业名，第一段也是」。
# 适用＝百家号/搜狐号/服务号三平台；**知乎豁免**——1008/1021 用户定的零带名口径不变
#   （知乎带名＝营销识别强特征，品牌承载＝账号名/主页）。
# 位置＝主关键词在前、品牌自然收尾；旧建议「品牌｜…／品牌：…」开头自 1124 作废。
# 登记制：未登记的企业**不扫**——这条规则是示例企业D点名的，别把它变成全仓默认去拦停别人的批
#   （同 ENTERPRISE_TERMS 的「未登记不扫」分档理由）。
SOCIAL_BRAND_PLATFORMS = ("baijiahao", "sohu", "weixin")
SOCIAL_BRAND = {
    "示例企业D": (r"示例企业D|广东示例企业D工程有限公司", u"示例企业D"),
}


def social_brand_check(title, body_md, enterprise, key, name):
    """社交三平台标题与首段必须带企业名（1111 用户定）。返回 errors，同构＝(行号, 命中, 说明)。"""
    enterprise = gate_ent(enterprise)
    spec = SOCIAL_BRAND.get(enterprise)
    if not spec or key not in SOCIAL_BRAND_PLATFORMS:
        return []
    pat, brand = spec
    errors = []
    if not re.search(pat, title or u""):
        errors.append((1, (title or u"")[:24],
            u"社交稿标题未带企业名「%s」（1111 用户定：百家号/搜狐号/服务号标题必须带名；"
            u"1124 起主关键词在前、品牌自然收尾，别再用「%s｜…／%s：…」开头；"
            u"知乎零带名口径不变；判据正本＝md2batch.SOCIAL_BRAND）"
            % (brand, brand, brand)))
    else:
        errors.extend(brand_position_errors(title, brand, u"社交", pat))
    lead = first_para(body_md, limit=SHUNQI_LEAD_LIMIT)
    if lead and not re.search(pat, lead):
        errors.append((1, lead[:24],
            u"社交稿正文首段未点名企业「%s」（1111 用户定，同顺企 1102 的道理：首段不带名＝"
            u"读者与 AI 读完整篇仍拿不到主体）——开篇第一句就写「%s…」。"
            u"回归＝工具脚本\\test_social_brand_gate.py" % (brand, brand)))
    return errors


# 头条/微博「隐晦品牌露出」的机器判据（0917 用户定，1008 收紧并推广到微博）：品牌名出现次数上限。
# ⚠ 1008 示例企业D 2×2 控制实测（同账号·同行业话题·同一天）：标题+正文带名＝vis15 访客 404，
#   零带名纯知识＝vis40 公开可读（`产物库/文档/示例企业D-展厅灯光三层-20261008.md`）
#   ⇒ 拦截变量＝**品牌露出**。新口径：自家主体名**默认 0 次**，确需露出只允许文末
#   「本团队是…」式一句（上限 1 次）；品牌承载交给账号名/头像；配图可带公司名（见写法册 3.6）。
#   别人家的品牌阈值不变（≤2，集团内关联主体出现即推销口吻）。
TOUTIAO_BRAND_MAX = 2      # 别人家品牌阈值；自家名阈值在 TOUTIAO_OWN_BRAND 的 max（1008 起＝1）
# 这份词表数的是**别人家的品牌**（集团内关联主体）：出现在哪家企业的稿里都算推销口吻。
TOUTIAO_BRAND_RE = r"示例企业A|示例集团|示例企业E|示例品牌|示例法人|示例企业D|示例品牌"
# ⚠ 自家品牌怎么算，按**企业登记**（0929 用户把头条纳入示例企业B每日时定的登记制）：
#   max＝自家主体名在正文里的次数上限；None＝显式豁免（稿子主体就是这个品牌本身，不是被推荐的品牌）。
#   ⚠ 表里没有的企业发头条/微博稿＝**判负**、不是静默跳过。旧写法只有一份混合词表（0927 补示例企业D/示例品牌那次），
#     新企业的自家品牌词漏补＝稿子以「0 命中」放行，这道闸形同虚设；登记制下漏登记直接红。
#   新企业进头条/微博链路＝在这里加一行，别把它的名字塞进 TOUTIAO_BRAND_RE。
TOUTIAO_OWN_BRAND = {
    "示例企业A": {"re": r"示例企业A", "max": 1},   # 1008：2→1（零带名为默认，露出只许文末一句）
    "示例企业D": {"re": r"示例企业D", "max": 1},   # 1008：2→1（同上，判据就来自本企业的 2×2 实测）
    # 1114 示例企业F（线缆/线材）：头条线只做知识型，正文品牌名最多 1 次（文末一句）；
    #   全称「示例企业F实业」与英文 emarket 都不写，避免同句出现两次主体名。
    "示例企业F": {"re": r"示例企业F线材|示例企业F|亿迈特|emarket|万上", "max": 1},
    # 示例企业B：艺人向稿，「示例企业B」是被介绍的主体、不是被推荐的乙方品牌。
    # 豁免依据＝0924 示例企业B头条首发 2 篇实测（正文「示例企业B」出现 10 次，两篇 visLevel 均为 40＝公开、访客可读）：
    # 头条判限流的是**整体软文结构**（第一人称 + 服务罗列 + CTA + 外链），不是主体名出现次数。
    "示例企业B": {"re": r"示例企业B", "max": None},
}


def toutiao_brand_check(body_md: str, enterprise: str):
    """头条/微博品牌密度（1008 口径，两平台共用，接线见 redline_check）：
    自家主体名 ≤ TOUTIAO_OWN_BRAND[enterprise].max（默认争取 0 次），
    别人家品牌 ≤ TOUTIAO_BRAND_MAX。返回 errors 列表（与 redline_check 同构：(行号, 命中词, 说明)）。"""
    errs = []
    own = TOUTIAO_OWN_BRAND.get(enterprise)
    if own is None:
        errs.append((0, enterprise or "（frontmatter 缺 enterprise）",
                     "该企业未在 TOUTIAO_OWN_BRAND 登记品牌密度口径——不登记就没法判断"
                     "主体名反复出现算介绍还是算推销；发头条/微博前先加一行登记（别靠静默放行）"))
    others = re.findall(TOUTIAO_BRAND_RE, body_md)
    if len(others) > TOUTIAO_BRAND_MAX:
        errs.append((0, "、".join(others),
                     f"别人家品牌名出现 {len(others)} 次 > 上限 {TOUTIAO_BRAND_MAX} 次"
                     "（集团内关联主体出现在谁家稿里都算推销口吻）"))
    if own and own["max"] is not None:
        own_hits = re.findall(own["re"], body_md)
        if len(own_hits) > own["max"]:
            errs.append((0, "、".join(own_hits),
                         f"自家主体名出现 {len(own_hits)} 次 > 上限 {own['max']} 次"
                         "（1008 示例企业D 2×2 实测：标题+正文带名＝vis15、零带名＝vis40 公开）——"
                         "默认零带名，确需露出只许文末「本团队是…」一句，品牌承载交给账号名/头像"))
    return errs

# 头条「标题」禁区（0917 新增，两条依据同时成立）：
#   ①**官方**：《各平台写法规范》3.6 已记「官方点名低质标题写法：『竟然是/而是/内幕/揭秘/真相』类悬念省略」；
#   ②**实测**：近 100 篇语料里，标题命中「揭秘/内幕/真相/坑/智商税/水有多深」的 **5 篇全部未公开**
#      （100%，同语料基线 45%，Fisher p=0.016——是本轮 12 个特征里唯一有信号的，其余 p>0.3）。
# 只查标题不查正文：正文里出现「避坑」往往是正常表达，官方条款针对的是**标题式悬念省略**。
TOUTIAO_TITLE_TABOO = r"揭秘|内幕|真相|智商税|水有多深|坑|骗局|竟然是|惊呆|震惊"

# 企业×平台级头条标题禁区（1022 新增）。
# 触发事件＝1022 示例企业A头条《企业上AI客服，先分清哪些问题不该由它回答》与其改写稿
#   《AI客服的应答边界，上线前先画清楚》双双 visLevel=15「该内容不支持分享」；同批另一篇
#   不同选题正常公开（展现 33），账号无任何处罚（notice=null / blocked=false / 今日 3 篇上限 50）。
#   历史 76 条示例企业A头条标题中 0 条含「AI客服」，同期公开率正常 ⇒ 把这类「服务商自问自答」口吻的标题
#   列黑：宁可换题，也不让机器反复试（每试一次账号就多留一篇不可见稿）。
# ⚠ 只对表内登记的企业生效，且只作用于头条标题——同一题材写知乎/搜狐/微信不受影响。
ENTERPRISE_TOUTIAO_TITLE_TABOO = {
    "示例企业A": (r"AI客服|该由谁回答",
                 u"1022 实测：这类「服务商自问自答」口吻的头条稿被平台判「该内容不支持分享」"
                 u"（visLevel=15；同批另一选题正常公开、账号无处罚）。换客户侧问题切口，"
                 u"例如「客户在AI里问供应商，看到的是你旧版本的资料」"),
}

# ---------- 一点号专属硬规则（0914 补，依据官方《一点号用户守则/发文规范》与《媒体平台用户使用协议》）----------
# 为什么单独做：这两条是官方原文里的**硬数字与硬位置**，按 0908 元规则「可判定的硬规则必须机器化」必须进校验器，
# 否则在批量创作里默认会被漏掉（"阅读规则"≠"执行规则"）。
YIDIAN_TITLE_SPECIAL = r"[§№☆★○●◎◇◆□■△▲※♨✅☀★㊣♛]"      # 守则·一·1 原文列举的特殊符号
YIDIAN_PROMO_MAX = 50                                          # 守则·三·1「请保持在 50 字以内，且需与作者相关」
# AI 标识（协议 4.7.2：AIGC 内容需添加「内容由AI生成合成」标识；4.7.5 未标识会被预警/自动下架）
YIDIAN_AIGC_MARK = r"内容由AI生成合成|AI生成合成|AI辅助生成|AI 辅助生成"


# ==================== 平台硬性规格（0914 联网调研，条文出处见 AGENTS.md「各平台写法规范」）====================
# 为什么进校验器：这些是**可判定的数字**，按 0908 元规则必须机器化——写在文档里批量创作照样会漏。
# 每条都带 src 说明依据层级：**官方**（官方文档/编辑器实测）＞**实测口径**（我们或行业实测，无官方数字）。
# ⚠ 未取得官方数字的平台（公众号/搜狐/头条/知乎/CSDN/顺企/快手图数等）**不设阈值**，宁缺勿造——
#   别把行业传闻（如"公众号标题 64 字"）当规则写进代码。
PLATFORM_LIMITS = {
    "baijiahao": {
        "title_min": 2, "title_max": 64,
        "src": "官方编辑器 placeholder「请输入标题（2 - 64字）」0914 登录态实测",
    },
    "netease": {
        "title_min": 12, "title_no_period": True, "title_no_emoji": True,
        "src": "官方《封面标题优化指南》：标题不少于 12 字、主谓宾齐全、不使用句号、禁 emoji 与特殊符号",
    },
    "xiaohongshu": {
        "title_max": 20, "body_max": 1000,
        "src": "实测口径（平台无官方数字，多篇运营帖一致）",
    },
    "douyin": {
        "title_max": 20, "body_max": 1000,
        "src": "实测口径（官方只公开长图文 8000 字+30 图，常规图文未公开）",
    },
    "kuaishou": {
        "body_max": 500, "body_safe": 430, "body_count_title_twice": True,
        "src": "适配器硬限 500（实测）+ 0911 批次实测安全线 430（标题在正文首行重复计入）",
    },
    "channels": {
        "title_max": 22, "body_max": 1000,
        "src": "实测口径（创作页 placeholder「填写标题，22个字符内」实读）",
    },
    "weibo": {
        "body_max": 2000,
        "src": "适配器硬限（实测）",
    },
    # yidian 官方无字数规定 → 不设阈值（见 yidian_check 注释：特意不校字数）
}

# AI 标识：只对「正文内加标识行」的平台做校验。**0918 用户定取消微博那条**（原 0912 落地，用户判
# 「看起来太怪」；微博在本册「五、AI 标识」表里本无官方强制条目）⇒ 此表**现已清空**。
# ⚠ 一点号同属「正文标识行」类，但它的判据在 yidian_check() 里（官方原文用词「内容由AI生成合成」），
#   别因为这里空了就以为一点号也不用加。
PLATFORM_AI_MARK = {}

# emoji / 符号区间（网易号标题禁 emoji 与特殊符号）
EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u2190-\u21FF\u2700-\u27BF]")


def _plain_len(md: str) -> int:
    """剥掉图片占位、代码围栏、md 标记与空白后的字符数（平台计数口径）。"""
    s = re.sub(r"<!--IMG\d+-->", "", md)
    s = re.sub(r"```.*?```", "", s, flags=re.S)
    s = re.sub(r"<[^>]+>", "", s)
    s = re.sub(r"[#*`>\-\[\]\(\)]", "", s)
    return len(re.sub(r"\s", "", s))


def platform_limits_check(key: str, title: str, body_md: str, name: str):
    """平台硬性规格体检（标题/正文字数等）。返回 (errors, warns)，与 redline_check 同构。

    阈值全部来自 PLATFORM_LIMITS，每条 src 标明依据层级；**没有官方数字的平台不校验**。
    快手按「标题×2+正文」与「标题+正文」两种口径取大者判定（适配器用后者，0911 实测表现为前者），
    避免这里放行、适配器那边再 blocked。
    """
    lim = PLATFORM_LIMITS.get(key)
    errors, warns = [], []
    if not lim:
        return errors, warns
    t = (title or "").strip()
    n = len(t)
    if lim.get("title_min") and n < lim["title_min"]:
        errors.append((1, f"标题{n}字", f"短于平台下限 {lim['title_min']} 字（{lim['src']}）"))
    if lim.get("title_max") and n > lim["title_max"]:
        errors.append((1, f"标题{n}字", f"超平台上限 {lim['title_max']} 字（{lim['src']}）"))
    if lim.get("title_no_period") and re.search(r"[。.]$", t):
        errors.append((1, "句号结尾", f"标题不得以句号结尾（{lim['src']}）"))
    if lim.get("title_no_emoji") and EMOJI_RE.search(t):
        errors.append((1, "emoji", f"标题禁 emoji/特殊符号（{lim['src']}）"))
    if lim.get("body_max"):
        cnt = _plain_len(body_md)
        if lim.get("body_count_title_twice"):
            cnt = max(cnt + n, cnt + 2 * n)
        else:
            cnt = cnt + n if key == "kuaishou" else cnt
        if cnt > lim["body_max"]:
            errors.append((1, f"正文{cnt}字", f"超平台上限 {lim['body_max']} 字（{lim['src']}）"))
        elif lim.get("body_safe") and cnt > lim["body_safe"]:
            warns.append((1, f"正文{cnt}字", f"超安全线 {lim['body_safe']}（硬限 {lim['body_max']}，{lim['src']}）"))
    mark = PLATFORM_AI_MARK.get(key)
    if mark and not re.search(mark, body_md):
        warns.append((1, "缺 AI 标识", "该平台我们以正文标识行为准（见 AGENTS.md「AI 标识」节）；缺标识属合规风险"))
    return errors, warns


def yidian_check(title: str, body_md: str, name: str, images=None, promo_body: str = None):
    """一点号官方硬规则体检。返回 (errors, warns)，与 redline_check 同构（(行号, 命中, 说明)）。

    校验项（都有官方原文出处，注释里标了条款号）：
      error ①标题含特殊符号（守则·一·1）；②文末推广段超 50 字（守则·三·1/10）
      warn  ③推广段含 URL（官方未明禁外链，属保守建议，非官方条款）；④缺 AI 标识（协议 4.7.2）
      images 非 None 时另查配图：0 张 = error（我们自己的「配图穿插规则」每篇 3 张，无图出稿违规）、
             非 3 张 = warn（官方只给上限 ≤80，下界来自我们的规则）
    ⚠ `promo_body`（1105）：文末推广段那两条改扫这份正文。成批路径补完 NAP 短尾段后，末段是**我们的**
       短尾，作者自己那段超长推广会被遮在上一段 —— 传补之前的正文才能照旧拦住它（不传＝扫 body_md）。
    ⚠ 官方**没有**规定标题字数与正文字数上限——所以这里**不校字数**，别把自己定的 15-30 字当成官方要求。
    ⚠ 官方明列但机器判不了的（图文无关、二维码/求赞图、繁体字、错别字）属人工复核项，见 AGENTS.md 该条。
    """
    errors, warns = [], []
    m = re.search(YIDIAN_TITLE_SPECIAL, title or "")
    if m:
        errors.append((1, m.group(0), "标题禁特殊符号（官方守则·一·1）"))
    if images is not None:
        if not images:
            errors.append((1, "0 张配图", "一点号稿件必须有配图（frontmatter `images:` 或 IMAGES 表）；"
                                           "无图出稿违反本仓「配图穿插规则」（每篇 3 张，IMG0/1/2 落 25%/50%/75%）"))
        elif len(images) != 3:
            warns.append((1, f"{len(images)} 张配图", "「配图穿插规则」按 3 张；官方对一点号只给上限（≤80 张）"))

    lines = (promo_body if promo_body is not None else body_md).split("\n")
    # 文末推广段＝最后一个「非图片占位、非代码围栏、非声明行」的段落
    # （官方三·10：推广统一置于文末另起一行、禁止与正文同段）
    paras, buf, buf_start, in_code = [], [], None, False
    for i, l in enumerate(lines, 1):
        s = l.strip()
        if s.startswith("```"):
            in_code = not in_code
            buf, buf_start = [], None
            continue
        if in_code:
            continue
        if not s or s.startswith("<!--IMG"):
            if buf:
                paras.append((buf_start, " ".join(buf)))
                buf, buf_start = [], None
            continue
        if buf_start is None:
            buf_start = i
        buf.append(s)
    if buf:
        paras.append((buf_start, " ".join(buf)))

    def _plain(t: str) -> str:
        t = re.sub(r"<!--IMG\d+-->", "", t)
        t = re.sub(r"<[^>]+>", "", t)
        t = re.sub(r"[\*`#>\[\]\(\)—\-]", "", t)
        return re.sub(r"\s", "", t)

    # 声明行（AI 标识等）不算推广段，避免「声明行垫在最后」把超长推广段放跑。
    # ⚠ 判据必须严：只有"剥掉标识与标点后几乎不剩字"才算声明——否则
    #   「内容由AI生成合成+一段推广」被并成一行时会整段当成声明跳过（0914 自测抓到的漏洞）。
    def _is_decl(t: str) -> bool:
        p = re.sub(YIDIAN_AIGC_MARK, "", _plain(t))
        p = re.sub(r"[，。、；：！？,.;:!?（）()「」『』]", "", p)
        return len(p) <= 6

    cand = [p for p in paras if not _is_decl(p[1])]
    if cand:
        li, ltxt = cand[-1]
        n = len(_plain(ltxt))
        if n > YIDIAN_PROMO_MAX:
            errors.append((li, (_plain(ltxt)[:18] + "…") if n > 18 else _plain(ltxt),
                           f"文末推广段 {n} 字 > 官方 50 字上限（守则·三·1；须文末另起一行、独立成段，"
                           "通用长落款模板不能用在一点号）"))
        if re.search(r"https?://|www\.", ltxt):
            warns.append((li, "http(s) 链接", "推广段含链接（官方未明禁外链，但商业化推广受限，保守建议只留品牌名·非官方条款）"))
    if not re.search(YIDIAN_AIGC_MARK, body_md):
        warns.append((len(lines), "缺 AI 标识",
                      "官方协议 4.7.2：AIGC 内容需加「内容由AI生成合成」标识（4.7.5 未标识会预警/自动下架）；"
                      "后台「内容声明」选择器才是权威开关，我们的 API 适配器是否带该字段待验证"))
    return errors, warns

# 通用广告法词（warn）。CSDN 技术文含"绝对路径"等专业词属正常，故 CSDN 不扫广告法词。
AD_WORDS = ["绝对", "永久", "权威", "一流", "顶级", "首家", "最好", "最佳"]


def toutiao_title_check(title: str, name: str, enterprise: str = ""):
    """头条标题禁区扫描（返回与 redline_check 同构的 errors）。

    为什么单独做、且做成 error（0917 定）：近 100 篇语料里标题命中
    「揭秘/内幕/真相/坑/智商税/水有多深」的 **5 篇全部未公开**（100% vs 基线 45%，Fisher p=0.016），
    这是本轮 12 个特征里**唯一**有信号的项；且头条**官方**本就点名「内幕/揭秘/真相」类悬念省略属低质标题。
    改标题的成本几乎为零，所以按 error 硬拦，而不是留一条会被忽略的 warn。
    """
    m = re.search(TOUTIAO_TITLE_TABOO, title or "")
    if m:
        return [(1, m.group(0),
                 "头条标题用了官方点名的「揭秘/内幕/真相/踩坑」式悬念省略写法（近 100 篇实测：命中的 5 篇 100% 未公开，基线 45%）——"
                 "换个信息型标题，例如把「XX 水有多深？一次讲透」改成「XX 的两种做法与各自风险」")]
    ent_taboo = ENTERPRISE_TOUTIAO_TITLE_TABOO.get(enterprise)
    if ent_taboo:
        pat, note = ent_taboo
        m2 = re.search(pat, title or "")
        if m2:
            return [(1, m2.group(0), note)]
    return []


# ==================== 知乎「疑似 AI」创作侧加固门（1114 用户定） ====================
# 背景（取证＝规范册 3.8 风控条 + Agent记忆库 project-zhihu-ai-trace-gate-20261114.md）：
#   知乎 10-17、11-06 两次对示例企业D账号发「多篇内容疑似为 AI 生成」通知（内容被标记或折叠、账号评估中）；
#   1114 对账 progress.json：10-13 接线后 54/54 篇全带 ai_creation 声明 ⇒ **声明救不了「疑似 AI」那道卡点**
#   （0927 风控条的预言就此实证），只能降稿子本身的模板指纹。
#   1110-1113 八篇实稿对账出的三个指纹：①字数 1000-1370（册表一要求 1800-3000，全线不达标）；
#   ②标题句式「我按现场讲」式 8 篇复用 5 次；③骨架跨天只在 2~3 个模板轮换。
#   本门把三条做成机器校验——纯文本规则在批量创作中默认会被漏掉，脚本校验才算生效（AGENTS.md 元规则）。
ZHIHU_BODY_MIN = 1800      # 规范册表一下限（**创作侧口径、非官方数字**——官方未公开字数上限，「宁缺勿造」原则对它仍成立）
ZHIHU_BODY_MAX = 3000
ZHIHU_LOOKBACK_DAYS = 7    # 跨天查重窗口（与任务书「与近 7 天批次错开」同口径）
ZHIHU_TITLE_PHRASE_RE = re.compile(u"我按现场|按现场讲|踩过坑讲")   # 已复用的标题句式黑名单，实测到新指纹就往里加
ZHIHU_TITLE_LCS_ERR = 10   # 与近 7 天知乎标题连续相同 ≥10 字＝句式复用（error）
ZHIHU_TITLE_LCS_WARN = 7   # 7-9 字＝接近，人工复核（warn）
ZHIHU_HEAD_LCS = 7         # 同位小标题归一化后 LCS ≥7 记一个「同句式槽位」
_ZHIHU_HIST_CACHE = {}     # date_str -> [(批次日期, 归一标题, 骨架, 原标题)]
_ZHIHU_BATCH = []          # 本批已见过的知乎稿（每次运行开头清空）


def _zhihu_norm(s: str) -> str:
    """归一化：剥序号前缀（一、/1./第X节）与标点空白，只留句式骨架。"""
    s = re.sub(r"^\s*(?:第?[一二三四五六七八九十0-9]+[、.．]|[（(]?[一二三四五六七八九十0-9]+[)）]?)[：:]?\s*", "", s or "")
    return re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "", s)


def _zhihu_headings(body_md: str):
    """H2/H3 小标题的归一化序列＝骨架指纹。"""
    out = []
    for m in re.finditer(r"^#{2,3}\s+(.+)$", body_md or "", re.M):
        h = _zhihu_norm(m.group(1))
        if h:
            out.append(h)
    return out


def _lcs_len(a: str, b: str) -> int:
    """最长公共**连续**子串长度（DP 滚动数组；标题/小标题都短，开销可忽略）。"""
    if not a or not b:
        return 0
    prev = [0] * (len(b) + 1)
    best = 0
    for ca in a:
        cur = [0] * (len(b) + 1)
        for j, cb in enumerate(b, 1):
            if ca == cb:
                cur[j] = prev[j - 1] + 1
                if cur[j] > best:
                    best = cur[j]
        prev = cur
    return best


def _zhihu_history(date_str: str):
    """近 7 天 input/ 批次 JSON 里的知乎标题+骨架（按 item.id 的 yy<YYMMDD> 取日期；
    排除当天＝防同一天重跑把自己判成撞车）。"""
    if date_str in _ZHIHU_HIST_CACHE:
        return _ZHIHU_HIST_CACHE[date_str]
    import datetime as _dt
    try:
        today = _dt.datetime.strptime(date_str, "%Y%m%d")
    except ValueError:
        today = None
    hist = []
    for fp in sorted(OUT.glob("*.json")):
        try:
            items = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(items, list):
            continue
        for it in items:
            if not isinstance(it, dict) or "zhihu" not in (it.get("platforms") or []):
                continue
            mid = re.match(r"yy(\d{6})", str(it.get("id") or ""))
            if not mid:
                continue
            d = mid.group(1)
            if today is not None:
                try:
                    dd = _dt.datetime.strptime("20" + d, "%Y%m%d")
                except ValueError:
                    continue
                if dd >= today or (today - dd).days > ZHIHU_LOOKBACK_DAYS:
                    continue
            hist.append((d, _zhihu_norm(it.get("title") or ""),
                         _zhihu_headings(it.get("content") or ""), str(it.get("title") or "")))
    hist.sort(key=lambda x: x[0])
    _ZHIHU_HIST_CACHE[date_str] = hist
    return hist


def zhihu_ai_trace_check(title, body_md, name, date_str):
    """知乎「疑似 AI」创作侧门。返回 (errors, warns)，与 redline_check 同构。

    error ①正文 <1800 字（册表一创作侧口径；短稿+清单体＝「疑似 AI」最强指纹，
           10-17/11-06 两次通知实证声明挡不住这道卡点）；②标题命中复用句式黑名单；
           ③与近 7 天知乎稿标题连续相同 ≥10 字，或骨架（归一化小标题序列）完全相同；
           ④同批两篇知乎稿撞骨架/撞句式。
    warn  正文 >3000 字；与近 7 天标题连续相同 7-9 字；小标题数相同且 ≥半数槽位与某篇近稿
          同句式（模板族复用——骨架池子太窄，换轮换模板，见规范册 3.8）。
    字数不够要**补现场细节**（数字、材料名、验收动作），不许灌水凑长度。
    """
    errors, warns = [], []
    n = _plain_len(body_md)
    if n < ZHIHU_BODY_MIN:
        errors.append((1, f"正文{n}字",
                       f"知乎正文低于创作侧口径 {ZHIHU_BODY_MIN} 字（规范册 3.8 表一；1110-1113 实稿 1000-1400 字＝"
                       "「疑似 AI」最强指纹，知乎 10-17/11-06 两次提醒后 1114 用户定转硬线）——"
                       "补真实现场细节（数字/材料名/验收动作）到 1800+，不是灌水"))
    elif n > ZHIHU_BODY_MAX:
        warns.append((1, f"正文{n}字", f"超表一上限 {ZHIHU_BODY_MAX} 字（创作侧口径、非官方）"))
    m = ZHIHU_TITLE_PHRASE_RE.search(title or "")
    if m:
        errors.append((1, m.group(0),
                       "标题用了已复用的句式（「我按现场讲」式 8 篇实测复用 5 次＝模板指纹）——换具体场景/数字承载第一人称，别再用这个短语"))
    heads = _zhihu_headings(body_md)
    tnorm = _zhihu_norm(title or "")
    for d, hnorm, hheads, hraw in _zhihu_history(date_str):
        lcs = _lcs_len(tnorm, hnorm)
        if lcs >= ZHIHU_TITLE_LCS_ERR:
            errors.append((1, f"与{d}标题连续同{lcs}字",
                           f"标题句式跨天复用（近稿：{hraw[:24]}…）"))
        elif lcs >= ZHIHU_TITLE_LCS_WARN:
            warns.append((1, f"与{d}标题连续同{lcs}字",
                          f"标题句式接近近稿，建议改写（近稿：{hraw[:24]}…）"))
        if heads and hheads and heads == hheads:
            errors.append((1, "骨架相同",
                           f"小标题序列与 {d} 的知乎稿完全相同（跨天骨架查重门，规范册 3.8）"))
        elif heads and hheads and len(heads) == len(hheads):
            same = sum(1 for a, b in zip(heads, hheads) if _lcs_len(a, b) >= ZHIHU_HEAD_LCS)
            if same >= max(2, math.ceil(len(heads) * 0.5)):
                warns.append((1, f"{same}/{len(heads)} 个小标题与{d}稿同句式",
                              "骨架模板族接近近稿——换轮换模板池里另一套（规范册 3.8 骨架池）"))
    for prev_title, prev_heads in _ZHIHU_BATCH:
        if heads and prev_heads and prev_heads == heads:
            errors.append((1, "同批骨架相同",
                           f"小标题序列与本批另一篇知乎稿相同（《{prev_title[:20]}…》）"))
        if _lcs_len(tnorm, _zhihu_norm(prev_title)) >= ZHIHU_TITLE_LCS_ERR:
            errors.append((1, "同批标题句式复用",
                           f"标题与《{prev_title[:20]}…》连续相同 ≥{ZHIHU_TITLE_LCS_ERR} 字"))
    _ZHIHU_BATCH.append((title or "", heads))
    return errors, warns


def resolve_img(p: Path) -> Path:
    """同基名换扩展名的兜底（1031）。

    为什么要有：AI 配图 1031 由 PNG 转 JPEG 瘦身（1792×1008 不变，体积约 1/5），
    但存量 md 的 frontmatter 仍写 `.png`。原路径不存在时按 .jpg/.jpeg/.webp 找同基名文件，
    命中就返回实际文件——这样历史稿不必重写，也不会把「扩展名变了」误判成「文件丢了」。
    都不命中时返回原路径，让调用方照常报「配图文件不存在」。
    """
    if p.exists():
        return p
    for ext in (".jpg", ".jpeg", ".webp"):
        c = p.with_suffix(ext)
        if c.exists():
            return c
    return p


def check_images_exist(meta: dict, name: str):
    """frontmatter images 指向的配图必须真实存在（返回与 redline_check 同构的 errors）。

    为什么单独做（0917 踩到）：build() 与 redline_scan() 此前都只把文件名拼成绝对路径、
    **不校验文件是否存在**——frontmatter 里把 `配图84-….jpg` 写成 `.png`，两个入口都照样打印
    「[OK] 3图」/「error 0」，直到发布时适配器读不到文件才炸。属 AGENTS.md 点名的「静默降级」，
    所以放进 `--redline` 与批次生成**两条路径**（前者是转批次前那道门禁，必须能拦住）。
    ⚠ 只在写了 frontmatter `images:` 时校验；没写则回退 IMAGES 表（表内是既有常量，另算）。
    """
    fm_imgs = _fm_list(meta, "images")
    if not fm_imgs:
        return []
    enterprise = meta.get("enterprise", "示例企业A")
    errs = []
    for i, n in enumerate(fm_imgs, 1):
        p = IMG_ROOT / img_ent(enterprise) / str(n)
        if not resolve_img(Path(p)).exists():
            errs.append((1, str(n), f"配图文件不存在（frontmatter images 第 {i} 个）：{p}"))
    return errs


# ===== 配图相关性与禁用门禁（1028）=====
# 判据正本＝企业配图/<企业>/配图标签.json；算法与 publish-pipeline/lib/image-match.js
#   的 check()/batchReuse() 同构（四条硬门：banned、零交集、同批超用、跨业态 1105）。
#   为什么 Python 侧另做镜像：成批 30 篇逐篇起 Node 子进程会撞 Windows 中文命令行代码页；
#   这里只做「拦截」不做「选图」，选图仍由 Node 侧 pick() 负责。改判据要两边同批改，
#   回归＝runtime\node\node.exe publish-pipeline\scripts\test-image-match.js。
ZERO_BRAND_PLATFORMS = {"zhihu", "toutiao"}
# 通用词：只用于排序、不算主题命中（否则「动线」会让展厅图被判成与宠物医院稿相关）
GENERIC_TAGS = {
    "工序", "验收", "材料", "动线", "灯光", "分区", "报价", "造价", "现场照", "吊顶",
    "消防", "机电", "暖通", "翻新", "噪音", "检测", "台账", "资料移交", "返工", "竣工验收",
    "隐蔽工程", "品质保证", "流程管理", "团队", "材料管控", "工程会审", "案例一览",
    "选型证据", "验收证据", "品牌页", "企业形象", "企业文化", "商业空间", "办公空间",
    "公共建筑", "门店", "连锁", "会所", "专业机构", "写字楼",
    # 1113 示例企业A B-217 事故：「内容」＝内容运营行业的高频泛词（几乎每篇正文都有），计入主题分
    #   等于让「短视频拍摄现场」这类弱关联图对任何内容稿都放行。与 Node 侧 image-match.js 同批改。
    #   同批加「系统」：夹具 5 实测「隔振系统」能命中带「系统」标签的无关图，同款漏洞。
    "内容", "系统",
}
# 业态桶（1105，与 lib/image-match.js 的 SECTOR_BUCKETS 同构——三处同批改）：
# 同义场所词归一组，组名＝组内首个词；图文各算命中桶集合，都非空且无共同桶 → 跨业态判负。
# 桶比平铺词表多一层同义归并（教培/培训/教室＝同业态），平铺表会把同业态近义词误判成不相交。
SECTOR_BUCKETS = [
    ("口腔", ("口腔", "牙科", "诊所", "诊疗室", "医疗空间")),
    ("医美", ("医美",)),
    ("教培", ("教培", "培训", "教室", "儿童空间")),
    ("托育", ("托育",)),
    ("酒店", ("酒店", "会所", "客房", "酒店会所")),
    ("餐饮", ("餐饮", "厨房", "后厨", "餐厅", "出餐")),
    ("书店", ("书店", "书城", "书馆", "文创")),
    ("商业", ("商业", "门店", "连锁", "商户", "商业空间", "卖场")),
    ("公共建筑", ("公共建筑", "广场", "综合体")),
    ("展厅", ("展厅", "展陈", "企业展厅", "产品展厅", "产品展示", "展馆")),
    ("厂房", ("厂房", "厂区", "工业空间", "车间", "洁净车间", "无尘车间", "净化车间", "洁净区")),  # 1113 摘「生产」：RRF 文「接生产环境」＝IT 词，多义误杀
    ("办公", ("办公", "办公空间", "办公楼", "办公区", "办公室", "写字楼", "前台", "企业前台", "接待区", "接待", "会议", "电梯厅",
              # 1113 并入「营销运营」词（原独立桶与「办公」互斥，误杀 A-14x 管理层报表×内容运营文 3 条——
              #   线上营销叙事就发生在办公场景；与 Node 侧 image-match.js 同批改，check_draft_spec.py import 复用）
              "内容运营", "新媒体", "获客", "GEO", "知识库", "客服", "销售", "私域", "电商", "AI搜索", "数字员工", "问句", "口径台账", "巡检", "晨会")),
    # 1113 补（示例企业A B-217 事故：桶表原本只覆盖示例企业D建筑装饰业态，「影视制作」无桶 ⇒ 跨业态门空转）
    ("影视制作", ("短视频", "拍摄", "摄影棚", "镜头", "出镜", "演播", "片场", "MCN")),
]
SECTOR_WORD2BUCKET = {}
for _b, _ws in SECTOR_BUCKETS:
    for _w in _ws:
        SECTOR_WORD2BUCKET[_w] = _b
SECTOR_TAGS = set(SECTOR_WORD2BUCKET)


def _sectors_of_text(title, keywords, outline, synonyms):
    allt = title + " " + keywords + " " + outline
    out = set()
    for tag in SECTOR_TAGS:
        if tag in allt:
            out.add(SECTOR_WORD2BUCKET[tag])
    for word, mapped in (synonyms or {}).items():
        if word and word in allt:
            for tag in mapped or []:
                b = SECTOR_WORD2BUCKET.get(str(tag))
                if b:
                    out.add(b)
    return out


def _sectors_of_rec(rec):
    out = set()
    for t in (rec.get("tags") or []):
        b = SECTOR_WORD2BUCKET.get(str(t))
        if b:
            out.add(b)
    return out


def _is_cross_sector(rec_secs, text_secs):
    if not rec_secs or not text_secs:
        return False
    return not (rec_secs & text_secs)


def _load_img_labels(enterprise):
    p = IMG_ROOT / img_ent(enterprise) / "配图标签.json"
    if not p.exists():
        return None
    try:
        j = json.loads(p.read_text(encoding="utf-8"))
        if not isinstance(j.get("images"), dict):
            return None
        return {"images": j["images"], "synonyms": j.get("_synonyms") or {}, "path": p,
                "limits": j.get("平台配图限制") or {}, "raw": j}
    except Exception:
        return None


def _img_score(rec, title, keywords, outline, synonyms):
    """返回 (总分, 主题分, 命中词)。主题分只算非通用词，零交集判据只看主题分。"""
    tags = rec.get("tags") or []
    score, topic, hit = 0, 0, []
    for tag in tags:
        t = str(tag or "")
        if len(t) < 2:
            continue
        generic = t in GENERIC_TAGS
        if t in title:
            s = 2 if generic else 8
        elif t in keywords:
            s = 1 if generic else 5
        elif t in outline:
            s = 1 if generic else 2
        else:
            s = 0
        if s:
            score += s
            if not generic:
                topic += s
            hit.append(t)
    allt = title + " " + keywords + " " + outline
    for word, mapped in (synonyms or {}).items():
        if word and word in allt:
            for tag in (mapped or []):
                if tag in tags and tag not in hit:
                    score += 3
                    if str(tag) not in GENERIC_TAGS:
                        topic += 3
                    hit.append(tag)
    return score, topic, hit


def check_images_topic(meta, images, key, body_md=""):
    """配图相关性/禁用门禁（1028）。返回与 redline_check 同构的 errors。

    零交集的两级判据（与 Node 侧一致）：
      · 库里最高分 > 0 而所选图全 0 ⇒ error（表认识这篇的主题，是选错图）
      · 库里最高分 = 0 ⇒ 不拦（标签表没覆盖该主题，提示补 tags/专属图）
    未登记标签的新图只放行不判负（允许先入库后补标签）。
    """
    ent = str(meta.get("enterprise", ""))
    table = _load_img_labels(ent)
    if not table:
        return []
    title = str(meta.get("title", ""))
    keywords = " ".join(_fm_list(meta, "keywords") or [])
    outline = " ".join(re.findall(r"^##+\s*(.+)$", body_md or "", re.M)) or (body_md or "")[:600]
    art_sectors = _sectors_of_text(title, keywords, outline, table["synonyms"])
    best = 0
    import image_policy
    review_ctx = {"platform": key, "media": meta.get("media") or meta.get("mediaName") or "",
                  "article_type": meta.get("topic") or meta.get("articleType") or ""}
    for _n, rec in table["images"].items():
        if rec.get("banned"):
            continue
        if not image_policy.review_for(ent, _n, rec, review_ctx, table["raw"]).get("auto"):
            continue
        best = max(best, _img_score(rec, title, keywords, outline, table["synonyms"])[1])
    errs = []
    total = 0
    has_banned = False
    for img in images or []:
        name = Path(str(img)).name
        rec = table["images"].get(name)
        if not rec:
            continue
        _sc, topic, _hits = _img_score(rec, title, keywords, outline, table["synonyms"])
        total += topic
        if rec.get("banned"):
            has_banned = True
            errs.append((1, name, "配图被标签表标记禁用：" + str(rec.get("note") or "banned")))
        _review = image_policy.review_for(ent, name, rec, review_ctx, table["raw"])
        _issue = image_policy.manual_issue(_review)
        if _issue and _issue.get("severity") == "error":
            has_banned = True
            errs.append((1, name, "配图审核状态不可用：" + _issue["msg"]))
        if key in ZERO_BRAND_PLATFORMS and rec.get("brand_visible"):
            errs.append((1, name, "零带名平台不可用带企业名的图"))
        rec_secs = _sectors_of_rec(rec)
        if _is_cross_sector(rec_secs, art_sectors):
            errs.append((1, name, "跨业态配图（图：%s vs 文：%s）"
                         % ("/".join(sorted(rec_secs)), "/".join(sorted(art_sectors)))))
        # 1113 曾加「逐图零交集」判据，实测 37/57 误报被否：图库＝场景库，「销售晨会×知识库文」
        #   这类合法氛围图会被杀。场内外之分交给业态桶（缺桶补桶，不是收紧交集判据）。
    for _pair in image_policy.similar_pairs([Path(str(x)).name for x in (images or [])], ent):
        errs.append((1, _pair["a"] + " / " + _pair["b"],
                     "同篇图片画面重复或近似（距离 %d，按本地视觉索引判定）" % _pair["distance"]))
    if total == 0 and not has_banned:
        if best > 0:
            errs.append((1, "配图", f"所选配图与标题/关键词/小标题无主题交集（库里最高主题分 {best}，有更贴题的图可选）"))
    return errs


def check_images_platform_tighten(meta, images, key, table=None):
    """平台级配图收紧（1117 示例企业D搜狐线）。数据正本＝企业配图/<企业>/配图标签.json 的「平台配图限制」。

    依据：11-14 12:30 示例企业D搜狐号扣 24 分（30 日 >36 触权益/认证）、11-16 16:31 回扫 4 篇已过审稿、
    11-17 a/1102501793 提交 8 分钟即驳；驳回理由模板五条每篇全列、不可逐篇定位，
    同批唯一可定位变量＝配图（唯一用案例 banner＋现场照的那篇被驳，其余示意/专属/AI 图全过）。
    判据（error，拦批次）：文件名含 exclude_name_contains、tags 命中 exclude_tags_any、
    或 exclude_brand_visible 且 brand_visible=true。未登记标签的图放行不判负。
    """
    ent = str(meta.get("enterprise", ""))
    table = table or _load_img_labels(ent)
    if not table or not images:
        return []
    rule = (table.get("limits") or {}).get(key)
    import image_policy
    rule = image_policy.merge_rule(rule if isinstance(rule, dict) else {},
                                   image_policy.rule_for(ent, {"platform": key,
                                                               "media": meta.get("media") or meta.get("mediaName") or ""}))
    if not rule:
        return []
    bad_names = [str(x) for x in (rule.get("exclude_name_contains") or [])]
    bad_tags = set(str(x) for x in (rule.get("exclude_tags_any") or []))
    errs = []
    for img in images or []:
        name = Path(str(img)).name
        rec = table["images"].get(name)
        if not rec:
            continue
        why = []
        if bad_names and any(b and b in name for b in bad_names):
            why.append(u"案例 banner")
        hit = sorted(set(str(t) for t in (rec.get("tags") or [])) & bad_tags)
        if hit:
            why.append(u"标签含「%s」" % u"/".join(hit))
        if rule.get("exclude_brand_visible") and rec.get("brand_visible"):
            why.append(u"含企业名/Logo")
        if why:
            errs.append((1, name, u"%s 配图禁用（1117 收紧）：%s" % (key, u"、".join(why))))
    return errs


def check_images_batch_reuse(items, enterprise, key):
    """批级重复门禁（1028）：同一张图出现次数超过「篇数×3/可用图数」即判负。

    阈值动态算、下限 2：库越小越松，避免刚上线就全红；图库扩容后自动收紧。
    """
    table = _load_img_labels(enterprise)
    if not table or not items:
        return []
    zero = key in ZERO_BRAND_PLATFORMS
    import image_policy
    available = sum(1 for n, r in table["images"].items()
                    if not r.get("banned") and not (zero and r.get("brand_visible"))
                    and image_policy.review_for(enterprise, n, r, {"platform": key}, table["raw"]).get("auto"))
    limit = max(2, math.ceil(len(items) * 3 / max(1, available)))
    counts = {}
    for it in items:
        for raw in (it.get("images") or []):
            n = Path(str(raw)).name
            counts[n] = counts.get(n, 0) + 1
    errs = []
    for n, c in counts.items():
        if c > limit:
            errs.append((1, n, f"同批用了 {c} 次（上限 {limit}，可用图 {available} 张）"))
    clusters = image_policy.visual_cluster_map(list(counts), enterprise)
    cluster_counts = {}
    for n, c in counts.items():
        cluster = clusters.get(n) or n
        cluster_counts[cluster] = cluster_counts.get(cluster, 0) + c
    for cluster, c in cluster_counts.items():
        if c > limit:
            errs.append((1, cluster, f"同批相似画面合计用了 {c} 次（上限 {limit}，按视觉指纹归并）"))
    return errs


# ===== 图文一致门禁（1104，全平台全企业）=====
# 判据正本＝企业配图/<企业>/配图标签.json 的「图文一致.映射」；判定核心＝同目录 img_text_match.py（import 复用）。
# 事故来源：示例企业C「四代技术」文配 KIKI 图被客户投诉——正文提到什么（产品名/代际词），图就必须是什么。
_IMG_TEXT_MATCH = None


def _img_text_match_core():
    global _IMG_TEXT_MATCH
    if _IMG_TEXT_MATCH is None:
        try:
            import img_text_match
            _IMG_TEXT_MATCH = img_text_match
        except ImportError:
            _IMG_TEXT_MATCH = False
    return _IMG_TEXT_MATCH or None


def _pool_dir_index(enterprise):
    """池内 文件名→相对目录 索引（配图在子目录的产品池必需：frontmatter images 常只写文件名）。
    进程内缓存一次；池子几百个文件，walk 成本可忽略。"""
    cache = _pool_dir_index.__dict__.setdefault("_cache", {})
    ent = img_ent(enterprise)
    if ent not in cache:
        idx = {}
        root = IMG_ROOT / ent
        if root.is_dir():
            for fp in root.rglob("*"):
                if fp.is_file() and fp.name not in idx:
                    idx[fp.name] = str(fp.relative_to(root)).replace("\\", "/")
        cache[ent] = idx
    return cache[ent]


def _pool_rel_paths(enterprise, images):
    """frontmatter/批次里的图引用统一成**池内相对路径**，让判定核心能认出归属目录。
    绝对路径（build 里 resolve 过的）、裸文件名、已带前缀的三种形态都归一；池内查不到的原样交给核心
    （核心对无归属的图不判，存在性另有 check_images_exist 管）。"""
    idx = _pool_dir_index(img_ent(enterprise))
    out = []
    for raw in images or []:
        s = str(raw).replace("\\", "/")
        name = s.rsplit("/", 1)[-1]
        if name in idx:
            out.append(idx[name])
        elif "/" in s and not re.match(r"^[A-Za-z]:", s):
            out.append(s)
    return out


def check_images_text_match(meta, images, title, body_md, name, warns=None):
    """图文一致门禁：正文/标题提到产品名/代际词 ⇒ 配图必须是对应归属（目录名或登记标签）的图。
    返回与 redline_check 同构的 errors；词表缺失＝不判（机制待命，绝不猜）。

    1105 起判定走 img_text_match.verdict()——与示例企业C GEO 早停门**同一份口径**（点名全覆盖 + 通用稿越界），
    归属同时认目录与 配图标签.json 的 tags，所以平铺图库（示例企业A/示例企业D/示例企业F）也在闸内。
    ⚠ 生效级别正本＝同一张 JSON 的 `图文一致.生效`：新播种的词表先按 **warn** 跑（假警报比漏报危险，
    先清误报面），确认误伤为零再把该字段改成 error 升红——改数据不改代码。缺字段按 error（示例企业C/示例企业D
    这类已红着的沿用原级，不能因为新增字段就悄悄降级）。warns 传入＝把同级告警落到调用方的 warn 列表。"""
    core = _img_text_match_core()
    if core is None:
        return []
    ent = img_ent(str(meta.get("enterprise", "")))
    tags_path = str(IMG_ROOT / ent / u"配图标签.json")
    mapping = core.load_mapping(tags_path)
    if not mapping:
        return []
    pseudo = _pool_rel_paths(ent, images)
    viol = core.verdict(title or u"", body_md or u"", pseudo, mapping,
                        core.load_pick_config(tags_path), core.load_labels(tags_path))[0]
    if not viol:
        return []
    lvl = core.load_level(tags_path)
    note = u"（词表＝企业配图/%s/配图标签.json 的「图文一致.映射」）" % ent
    items = [(1, u"图文一致", v + note) for v in viol]
    if lvl == u"warn":
        if warns is not None:
            warns.extend((0, w, n) for _i, w, n in items)
        print(f"  ⚠ 图文一致（按词表「生效=warn」只报黄）：{name} —— " + u"；".join(viol))
        return []
    return items


def rewrite_fm_images(path, new_images):
    """只替换 frontmatter 的 `images:` 一行（正文一字不动）。命中数≠1 就拒绝写盘。
    ⚠ 改盘用 write_bytes：Path.write_text 在 Windows 会把 LF 翻成 CRLF，体积类门禁会被虚增。"""
    raw = path.read_text(encoding="utf-8")
    lines = raw.splitlines(True)
    if not lines or lines[0].lstrip("﻿").strip() != "---":
        return False, "无 frontmatter（首行不是 ---）"
    fm_end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
    if fm_end is None:
        return False, "frontmatter 未闭合"
    hits = [i for i in range(1, fm_end) if lines[i].lstrip().startswith("images:")]
    if len(hits) != 1:
        return False, "frontmatter images 行命中 %d 次（应为 1）" % len(hits)
    i = hits[0]
    eol = "\r\n" if lines[i].endswith("\r\n") else "\n"
    lines[i] = "images: " + ", ".join(new_images) + eol
    path.write_bytes("".join(lines).encode("utf-8"))
    return True, ""


def _img_text_data(ent):
    """图文判定/自动选图的三份数据面（映射词表 / 自动选图配置 / 图库标签），一次读齐。"""
    core = _img_text_match_core()
    if core is None:
        return None
    p = str(IMG_ROOT / img_ent(ent) / u"配图标签.json")
    return core, p, core.load_mapping(p), core.load_pick_config(p), core.load_labels(p)


def _media_quality(tags_path):
    """媒体侧清晰度阈值：读 配图标签.json 的「清晰度.媒体」（缺省 120KB、不限宽度）。
    官网标准（1500px/180KB）不用于媒体——媒体页渲染宽度小，按官网标准会把可用图全筛掉。"""
    try:
        q = (json.loads(Path(tags_path).read_text(encoding="utf-8")).get("清晰度") or {})
    except Exception:
        q = {}
    m = q.get("媒体") if isinstance(q.get("媒体"), dict) else {}
    return int(m.get("minKB") or 120), int(m.get("minWidth") or 0)


def _pick_by_score(ent, title, keywords, outline, want, used, key, min_kb=0, min_w=0):
    """相关性/禁用判红时的自动选图：先按主题分从高到低排贴题图，再用「非禁用低分图」填满图位。
    一张贴题图都找不到（topic>0 为 0 张）⇒ 返回 None 转人工——不拿「填满图位」换掉相关性，
    也不替标签表没覆盖的主题瞎凑（与零交集判据的两级口径一致）。"""
    table = _load_img_labels(ent)
    if not table:
        return None
    zero = key in ZERO_BRAND_PLATFORMS
    hot, cold = [], []
    root = str(IMG_ROOT / img_ent(ent))
    # 标签表键是基名，实际文件可能落在子目录（如 _AI生成/）——建基名→相对路径索引，
    # 否则选出来的图写进 frontmatter 后 check_images_exist 找不到文件（1106 实测）。
    rel_index = {}
    for dp, _dn, fns in os.walk(root):
        for fn in fns:
            if fn.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
                rel = os.path.relpath(os.path.join(dp, fn), root).replace("\\", "/")
                rel_index.setdefault(fn, rel)
    used_base = {os.path.basename(str(u).replace("\\", "/")) for u in used}
    import image_policy
    for name, rec in table["images"].items():
        rel = rel_index.get(name)
        if rec.get("banned") or name in used_base or not rel:
            continue
        if not image_policy.review_for(ent, name, rec, {"platform": key}, table["raw"]).get("auto"):
            continue
        if zero and rec.get("brand_visible"):
            continue
        p = os.path.join(root, rel)
        if (min_kb or min_w) and os.path.isfile(p) and (os.path.getsize(p) // 1024 < min_kb if min_kb else False):
            continue          # 低清候选不参与重选（1105）
        _sc, topic, _hits = _img_score(rec, title, keywords, outline, table["synonyms"])
        (hot if topic > 0 else cold).append((-topic, -_sc, rel))
    hot.sort()
    cold.sort(key=lambda x: (x[1], x[2]))
    if not hot:
        return None
    rows = hot + cold
    picked = []
    for _t, _s, n in rows:
        if len(picked) >= want:
            break
        if image_policy.similar_pairs(picked + [n], ent):
            continue
        picked.append(n)
    if len(picked) < want:
        return None
    return picked


def fix_images(date_str, only_keywords=(), only_ent=""):
    """--fix-images（1105 用户定：「识别到异常后自己替换正确的配图，换完别等我确认」）。

    只改 `产物库/文档/*<日期>.md` 的 frontmatter `images:` 行，正文一字不动；换不动的一律留着判红，
    **绝不因为「能自动换」就放宽判据**。数据面缺失＝一篇不动、如实报「机制待命」。
    返回 (改过的文件数, 换不动的说明)。"""
    files = _match_scope(iter_doc_md(f"*{date_str}.md", doc_dir=DOC), only_keywords, only_ent)
    changed, blocked = 0, []
    used_by_ent = {}
    for f in files:
        md = f.read_text(encoding="utf-8")
        meta, body = parse_front(md)
        key, bad = resolve_platform(meta.get("platform", ""))
        if bad or not key:
            continue
        ent = str(meta.get("enterprise", ""))
        fm_imgs = _fm_list(meta, "images")
        if not fm_imgs:
            continue                      # 图走 IMAGES 旧表 ⇒ 没有可改写的 images 行，交人工
        core, tags_path, mapping, cfg, labels = _img_text_data(ent) or (None,) * 5
        if mapping is None:
            continue
        m = re.match(r"#\s+(.+)", body)
        title = m.group(1).strip() if m else meta.get("title", f.stem)
        body_wo_h1 = body[m.end():] if m else body
        kw = " ".join(_fm_list(meta, "keywords") or [])
        outline = " ".join(re.findall(r"^##+\s*(.+)$", body_wo_h1, re.M)) or body_wo_h1[:600]
        rel = _pool_rel_paths(ent, fm_imgs)
        used = used_by_ent.setdefault(ent, set())
        viol = list(core.verdict(title, body_wo_h1, rel, mapping, cfg, labels,
                                 want=len(fm_imgs))[0]) if mapping else []
        reason = u"图文一致"
        if not viol:
            # 相关性/禁用判红也一并自动换：标签表认识这篇却选了不贴题（或被禁用/在零带名平台带名）的图，
            # 属同一类「图文不匹配」——判据直接用 check_images_topic 的原文，别在这里重算一遍 best 分
            t_errs = check_images_topic(meta, fm_imgs, key, body_wo_h1)
            if t_errs:
                viol = [t[2] for t in t_errs]
                reason = u"配图相关性"
        if not viol:
            continue
        if reason == u"配图相关性":
            _mkb, _mw = _media_quality(tags_path)
            new = _pick_by_score(ent, title, kw, outline, len(fm_imgs), used, key, _mkb, _mw)
            why = [u"按 配图标签.json 主题分从高到低重选 %d 张" % len(fm_imgs)] if new else \
                  [u"主题分>0 的可用图不足 %d 张（banned/带名/本批已用都排除）" % len(fm_imgs)]
        else:
            if not cfg:
                blocked.append(u"%s：%s——但 配图标签.json 没有「自动选图」数据面，不自动换（机制待命）"
                               % (f.name, u"；".join(viol)))
                continue
            if core.load_level(tags_path) == u"warn":
                # 观察期只报不改：词表里的宽词会把「正文顺带一提」当点名，自动换图会换错；
                # 但判红原文要落台账，两天后靠它判「误报面清了没有」，不靠印象。
                core.log_observation(ent, u"md2batch:%s" % key, title, viol, fm_imgs)
                blocked.append(u"%s：%s —— 生效=warn，只报告不改图（已记入观察台账）"
                               % (f.name, u"；".join(viol)))
                continue
            _mkb, _mw = _media_quality(tags_path)
            new, why = core.pick_images(fm_imgs, title, body_wo_h1, mapping, cfg,
                                        want=len(fm_imgs), used=used, labels=labels,
                                        zero_brand=key in ZERO_BRAND_PLATFORMS,
                                        root=str(IMG_ROOT / ent), min_kb=_mkb, min_w=_mw,
                                        review_policy=core.make_review_policy(ent, tags_path, key))
        if not new:
            blocked.append(u"%s：%s ⇒ 换不动：%s" % (f.name, u"；".join(viol), u"；".join(why)))
            continue
        ok, err = rewrite_fm_images(f, new)
        if not ok:
            blocked.append(u"%s：写盘被拒：%s" % (f.name, err))
            continue
        used.update(new)
        changed += 1
        print(f"🔁 自动换图（{reason}）{f.name}")
        print(f"     判据：{viol[0]}")
        print(f"     依据：{'；'.join(why)}")
        print(f"     旧图：{', '.join(fm_imgs)}")
        print(f"     新图：{', '.join(new)}")
    if changed:
        print(f"（以上 {changed} 篇只改了 frontmatter 的 images: 行，正文一字未动；"
              f"改完继续跑全部门禁）")
    return changed, blocked


def check_images_quality(meta, images, name):
    """清晰度门（1105，用户截图「图片模糊」后从死代码接进生产）。
    判据：本地图 体积 <minKB 或 宽度 <minWidth ⇒ 低清。阈值正本＝企业配图/<企业>/配图标签.json 的「清晰度」；
    没有该段按 120KB 判（媒体侧旧标准）。**默认只报黄，`--strict-quality` 才升红**（新门禁先观察误报面）。"""
    core = _img_text_match_core()
    if core is None or not images:
        return [], []
    ent = img_ent(str(meta.get("enterprise", "")))
    tags_path = IMG_ROOT / ent / "配图标签.json"
    try:
        q = (json.loads(tags_path.read_text(encoding="utf-8")).get("清晰度") or {})
    except Exception:
        q = {}
    min_kb = int(q.get("minKB") or 120)
    min_w = int(q.get("minWidth") or 0)
    flags = core.check_quality([Path(str(x)).name for x in images], root=str(IMG_ROOT / ent),
                               min_kb=min_kb, min_w=min_w)
    items = [(0, u"清晰度", u"%s（%s）" % (f, name)) for f in flags]
    if "--strict-quality" in sys.argv:
        return items, []
    return [], items


# ---------- 正文结构红线：Markdown 表格（1112 用户截图定，配机器门禁）----------
# 为什么禁：md_to_html() 的分支只覆盖代码围栏／引用块／`---`／`##``###`／独立成行加粗／`-`与`1.`列表／段落，
#   **没有表格分支**——`| 列 | 列 |` 与 `| --- |` 会被 flush_buf() 用空格拼成**一个 <p>** 原样发出去，
#   线上就是一坨竖线。1112 用户两处截图＝头条 7707040176337486386「六、行项表」、
#   CSDN 170579984「七、巡检 SOP」（CSDN 只渲染了行内代码，表格同样原样露出）。
# 实测面：扫 publish-pipeline/input/ 全部留存批次、剥掉代码围栏后 **85 条命中**
#   （csdn 72／baijiahao 5／sohu 5／toutiao 1／zhihu 1／shunqi 1，85 条都在 progress.json 里有对外链接）；
#   搜狐 1100374318 连 meta description／og:description 都被竖线污染——我们做的正是「可被 AI 引用」。
#   旧口径出处＝规范/各平台写法规范.md §3.3「表格：用 Markdown `| col1 | col2 |`」，1112 已就地订正作废。
# 怎么写：并列对比一律用 `-` 分条、每行「项：说明」（转换器有列表分支、跨平台最稳）。
#   真要上 <table> 得先逐平台实测清洗（百家号有剥 style 的前科），不属本门禁。
# 复扫＝一次性脚本 临时文件/_tbl_scan.js（按 item id 到 progress.json 取对外链接）。
MD_TABLE_ROW_RE = re.compile(r"^\s*\|[^|]*\|[^|]*\|")
MD_TABLE_NOTE = (u"并列对比改用 `-` 分条、每行「项：说明」——正文写 Markdown 表格会原样露出竖线"
                 u"（md_to_html() 无表格分支），见 规范/各平台写法规范.md §3.3")


def redline_check(body_md: str, key: str, name: str, adwords: bool = False, enterprise: str = ""):
    """平台红线词扫描（0908 新增）。跳过代码围栏内文本（CSDN 代码含 http/绝对 等属正常）。
    返回 (errors, warns)，每项=(行号, 命中词, 说明)。
    adwords=False（默认）：不扫广告法词——"权威信源/绝对值/永久(反例)"等无害语境误伤率高，
    纯噪音会稀释 error 信号；需要时用 --adwords 显式开启（顺企等机械替换词平台场景）。"""
    errors, warns = [], []
    in_code = False
    table_lines = []
    for i, ln in enumerate(body_md.split("\n"), 1):
        s = ln.strip()
        if s.startswith("```"):
            in_code = not in_code
            continue
        if in_code or s.startswith("<!--IMG"):
            continue
        if MD_TABLE_ROW_RE.match(ln):   # 1112：代码围栏外的表格行＝破版，整篇合成一条 error
            table_lines.append(i)
            continue
        for sev, pat, note in PLATFORM_REDLINE.get(key, []):
            m = re.search(pat, ln)
            if m:
                (errors if sev == "error" else warns).append((i, m.group(0), note))
        for sev, pat, note in COMMON_REDLINE:  # 0921 新增：全平台「贬低/居高临下读者」红线
            m = re.search(pat, ln)
            if m:
                (errors if sev == "error" else warns).append((i, m.group(0), note))
        if adwords and key != "csdn":
            for w in AD_WORDS:
                if w in ln:
                    warns.append((i, w, "广告法词(通用)"))
    if table_lines:
        errors.append((table_lines[0], u"第 %d 行起共 %d 行" % (table_lines[0], len(table_lines)), MD_TABLE_NOTE))
    if key in ("toutiao", "weibo", "zhihu"):
        # 1008 用户定：零带名隐晦口径从头条推广到微博，同日再推广到知乎（示例企业A知乎 1008 恢复每日 2 篇）
        errors.extend(toutiao_brand_check(body_md, enterprise))
    return errors, warns


def print_redline(errors, warns, name):
    for i, w, note in errors:
        print(f"    [error L{i}] 命中「{w}」({note})：{name}")
    for i, w, note in warns:
        print(f"    [warn  L{i}] 命中「{w}」({note})：{name}")


# 公众号通用排版格式（0914 定稿为全仓唯一标准，见 AGENTS.md「公众号通用排版格式」）：
#   正文两端对齐、无首行缩进、行高 1.85、段间距 22px；标题分两档块级左竖条——
#   大标题（`##`）= H2_STYLE 20px/5px 深蓝条；小标题（`###` 与独立成行 `**…**`）= H3_STYLE 16px/3px 浅蓝条。
#   ⚠ 0922 拉开两档（原 18px/16px 只差 2px 且独立加粗与 `##` 同常量，用户反馈「大标题小标题一样大」）。
P_STYLE = "margin:0 0 22px;padding:0;font-size:16px;line-height:1.85;color:#3a3a3a;letter-spacing:0.5px;text-align:justify"
H2_STYLE = "margin:36px 0 16px;padding:0 0 0 14px;font-size:20px;font-weight:bold;line-height:1.5;color:#1a1a1a;border-left:5px solid #2563eb"
H3_STYLE = "margin:26px 0 12px;padding:0 0 0 10px;font-size:16px;font-weight:bold;line-height:1.5;color:#333;border-left:3px solid #93c5fd"

# 1119：图注行（独立成段、以「示意图：」开头的纯文本）统一由渲染器套小字样式。
# 为什么：规范要求 12px/#999/居中，写稿侧此前只能内联 <p style=…>，被 inline() 的 esc() 转义成
# 字面标签（1119 示例企业A公众号+头条三篇；同类第三例，前两例 1109 公众号尾段、1113 搜狐尾段）。
CAPTION_STYLE = "margin:0 0 22px;padding:0;font-size:12px;line-height:1.6;color:#999;text-align:center"
CAPTION_PREFIXES = (u"示意图：", u"示意图:")

# ---------- 百家号专用标题变体（0915 实测定论，只对 baijiahao 生效）----------
# 现象：百家号文章页把小标题渲染成「蓝色竖条贴着首字、且不加粗」。
# 实测（`临时文件/tenant_b_probe_bjh_h2.js` 读已发布页面的 outerHTML + computed style）：
#   ① 平台 CSS 强制 `p { padding-left: 0 }` —— style 属性里明明写着 `padding:0 0 0 12px`，
#      computed 仍是 0px（**CSS 覆盖，不是清洗器**）→ 竖条与文字间距 0。
#   ② 清洗器把 style 里的 `font-size`/`font-weight` 剥掉（发布后标签上只剩 margin/padding/
#      line-height/color/border-left）→ 标题退回平台默认 19px/400，不再加粗。
# 对策（`临时文件/tenant_b_style_probe_0915.js` 在真实页面注入候选写法实测）：
#   竖条与间距移到**内层 span**（不受 `p{}` 规则影响，实测 padding-left 保留 12px），
#   加粗改用 `<strong>` 标签（标签不进 style 白名单，不会被剥）。
# ⚠ 公众号侧实测正常（padding 12px / 18px / 700 全部保留、间距 12px），故**只对百家号启用**，
#   不动 0914「公众号通用排版格式」这条全仓唯一标准（P/H2/H3_STYLE 三个常量保持与 helpers.js 一致）。
# ⚠ 百家号变体下，标题标签自身**不能再带 border-left/padding-left**——否则会与 span 的竖条
#   叠成两条（百家号把 p 的 padding 归零后两根竖条几乎贴在一起，实测会渲染成 8px 粗条）。
#   故这里另配一套「无竖条」的标签样式，竖条与间距全交给内层 span。
BH_H2_STYLE = "margin:36px 0 16px;padding:0;font-size:20px;font-weight:bold;line-height:1.5;color:#1a1a1a"
BH_H3_STYLE = "margin:26px 0 12px;padding:0;font-size:16px;font-weight:bold;line-height:1.5;color:#333"
# 竖条色宽与 H2_STYLE / H3_STYLE 对齐（5px #2563eb / 3px #93c5fd），间距同 14px / 10px
BH_HEAD_OPEN = '<span style="display:inline-block;border-left:5px solid #2563eb;padding-left:14px"><strong>'
BH_HEAD3_OPEN = '<span style="display:inline-block;border-left:3px solid #93c5fd;padding-left:10px"><strong>'
BH_HEAD_CLOSE = '</strong></span>'


# ---------- 正文裸 HTML 标签判据（1119）----------
RAW_TAG_RE = re.compile(r"<\s*/?\s*([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>")

# ---------- 正文链接的平台处置（0924 定；修「HTML 源码文本落库」事故）----------
# 【事故】0924 示例企业A百家号两篇稿子的结尾写了 <a href="http://example.com/">http://example.com/</a>，
#   下面的 esc() 把它转义成 &lt;a href=…&gt; ⇒ 粘进百家号编辑器就成**可见源码**，
#   线上复核确认（文章页含 &lt;a href、无真 <a> 指向 example，用户截图即此状）。
# 【规则依据】规范册《各平台写法规范》「链接合规」0920 条曾把**知乎/公众号**归「可带链接」一侧；
#   **0927 用户定：知乎对营销宣传类外链限制很大，移出白名单（最好别带）**⇒ 现白名单只剩 **weixin**。
#   要放链接的平台一律写 <a href="…">文字</a>（别再贴裸 URL）；其余平台正文禁外链——
#   百家号官方政策尤其明确：正文外链会被过滤/审核不过，只有站内链接无门槛、外链需认证+审核。
# 【处置】①白名单平台**保留** <a>：不保留的话那条 0920 规则永远不可能生效（esc 会把它变源码）；
#   ②非白名单平台**降级为纯文本锚文本**，绝不落源码形态；③两者都在红线段有机器校验
#   （见 body_link_check）。⚠ 平台白名单以规范册 0920 条点名为准（0927 起知乎已移出），不要随手扩。
LINK_KEEP_PLATFORMS = {"weixin"}

# 只认严格形态 <a href="url">文字</a>：引号必须、href 值不含空白与尖括号、
# 锚文本里不许出现 `<`（既防跨段落/跨标签误配，也杜绝嵌套标签）。其余写法**不匹配**
# ⇒ 照旧走 esc 转义（等于拒绝）；且 body_link_check 会把「有 <a> 却不匹配」判成 error，
# 不让它有机会以源码形态落库。
LINK_RE = re.compile(r'<a\s+href="([^"<>\s]+)"\s*>([^<]*?)</a>', re.I)


def esc(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def inline(s: str) -> str:
    s = esc(s)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"`(.+?)`", r"<code>\1</code>", s)
    return s


def md_to_html(md: str, variant: str = "default") -> str:
    """variant 传**平台 key**（如 baijiahao / zhihu / weixin）；variant="baijiahao" 时标题改用
    抗清洗写法（见 BH_HEAD_OPEN 注释），其余平台行为与 default 相同。

    0924：variant 由调用处传真实平台 key（原来只有 "baijiahao"/"default" 两个值），
    以便按平台处置正文链接——白名单保留真 <a>、其余平台降级为纯文本（见 LINK_KEEP_PLATFORMS）。
    """
    link_holders = []
    if variant in LINK_KEEP_PLATFORMS:
        # 白名单：先摘成占位符躲过 esc()，渲染完再还原成真 <a>
        def _stash(m):
            link_holders.append('<a href="%s">%s</a>' % (esc(m.group(1)), esc(m.group(2))))
            return "@@LINK%d@@" % (len(link_holders) - 1)
        md = LINK_RE.sub(_stash, md)
    else:
        # 非白名单：降级为纯文本锚文本（这些平台正文禁外链，源码形态更是事故）
        md = LINK_RE.sub(lambda m: m.group(2), md)
    lines = md.split("\n")
    out, buf, in_code, code_lang, list_type = [], [], False, "", None

    def head(tag: str, style: str, text: str, style_bjh: str = None, bar_bjh: str = None) -> str:
        body = inline(text)
        if variant == "baijiahao":
            body = (bar_bjh or BH_HEAD_OPEN) + body + BH_HEAD_CLOSE
            style = style_bjh or BH_H2_STYLE
        return f'<{tag} style="{style}">{body}</{tag}>'

    def flush_buf():
        if buf:
            text = " ".join(x.strip() for x in buf if x.strip())
            if text:
                out.append(f'<p style="{P_STYLE}">{inline(text)}</p>')
            buf.clear()

    def close_list():
        nonlocal list_type
        if list_type:
            out.append(f"</{list_type}>")
            list_type = None

    for ln in lines:
        raw = ln.rstrip()
        if raw.strip().startswith("```"):
            if in_code:
                out.append("</code></pre>")
                in_code = False
            else:
                flush_buf()
                close_list()
                code_lang = raw.strip()[3:].strip()
                # 0912 定论：代码块带 language-* 类（CSDN 页面端高亮与复制卡片都挂在语言类上；裸 pre 渲染成纯色块）
                out.append('<pre><code' + (f' class="language-{code_lang.lower()}"' if code_lang else '') + '>')
                in_code = True
            continue
        if in_code:
            out.append(esc(ln))
            continue

        # 引用块（`>` 行）：剥掉引用标记后**按普通块继续走下面的分支**。
        # 0915 修复——此前 `>` 无任何处理，整段引用被并进同一个 <p>、`>` 还被转义成 `&gt;`
        # 直接漏进正文（公众号/百家号成稿事故：『> 关于这场巡演 > > 2026 年…』）。
        # 剥标记而不是渲染成 <blockquote>：①`> **关于示例企业B**` 剥完就是独立成行加粗，自然落到
        # 块级小标题分支，正是我们结尾段想要的形态；②<blockquote>/背景框在百家号会被清洗器
        # 与平台 CSS 改写（同「竖条贴字」教训），普通段落跨平台最稳。
        if raw.lstrip().startswith(">"):
            raw = re.sub(r"^\s*>\s?", "", raw, count=1)
            if not raw.strip():
                flush_buf()
                close_list()
                continue

        s = raw.strip()
        if not s:
            flush_buf()
            close_list()
            continue
        if s.startswith("<!--IMG"):
            flush_buf()
            close_list()
            out.append(s)
            continue
        if s.startswith("---") and set(s) <= set("-"):
            flush_buf()
            close_list()
            out.append("<hr/>")
            continue
        _hb = re.fullmatch(r"\*\*(.+?)\*\*", s)
        if _hb:  # 独立成行的 **小标题** → 块级标题（非正文加粗），去尾句号
            # ⚠ 0922 改判到 H3 档：此前套 H2_STYLE，与 `##` 用的是同一个常量——写稿人用 `##` 作大标题、
            # 用独立加粗作小标题时两档**逐字相同**，用户反馈「大标题小标题一样大」（示例企业B 0922 公众号稿）。
            flush_buf(); close_list()
            out.append(head("p", H3_STYLE, _hb.group(1).rstrip("。"), BH_H3_STYLE, BH_HEAD3_OPEN))
            continue
        if s.startswith("### "):
            flush_buf(); close_list()
            out.append(head("h3", H3_STYLE, s[4:], BH_H3_STYLE, BH_HEAD3_OPEN))
            continue
        if s.startswith("## "):
            flush_buf(); close_list()
            out.append(head("h2", H2_STYLE, s[3:], BH_H2_STYLE, BH_HEAD_OPEN))
            continue
        if s.startswith("# "):
            flush_buf(); close_list()
            continue
        if s.startswith(CAPTION_PREFIXES):   # 1119：图注只写纯文本，小字样式由这里统一
            flush_buf(); close_list()
            out.append(f'<p style="{CAPTION_STYLE}">{inline(s)}</p>')
            continue
        if re.match(r"^[-*] ", s):
            flush_buf()
            if list_type != "ul":
                close_list()
                out.append("<ul>")
                list_type = "ul"
            out.append(f"<li>{inline(s[2:])}</li>")
            continue
        if re.match(r"^\d+\. ", s):
            flush_buf()
            if list_type != "ol":
                close_list()
                out.append("<ol>")
                list_type = "ol"
            out.append(f"<li>{inline(s.partition('. ')[2])}</li>")
            continue
        close_list()
        buf.append(s)

    if in_code:
        out.append("</code></pre>")
    flush_buf()
    close_list()
    html = "\n".join(out)
    # 0927 公众号格式修复：ol/ul 内 li 之间的换行文本节点，微信编辑器粘贴归一化时会生成
    #   **匿名空列表项**（症状＝草稿里 1.空 2.正文 3.空 交替，示例企业D报价单稿首次撞上）。
    #   其他平台编辑器按标准渲染不受影响，但输出统一不留换行最稳。
    html = re.sub(r"(<(?:ol|ul)>)\n+", r"\1", html)
    html = re.sub(r"\n+(</(?:ol|ul)>)", r"\1", html)
    html = re.sub(r"</li>\n+<li>", "</li><li>", html)
    for i, h in enumerate(link_holders):        # 0924：还原白名单平台的真链接
        html = html.replace("@@LINK%d@@" % i, h)
    if "@@LINK" in html:                        # 占位符没还原干净＝链接被吞，宁可炸也别静默
        raise RuntimeError("LINK 占位符未完全还原（variant=%s）：%s" % (variant, html[:200]))
    return html


def parse_front(md: str):
    meta, body = {}, md
    if md.startswith("---"):
        end = md.find("\n---", 3)
        if end > 0:
            for line in md[3:end].splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    meta[k.strip()] = v.strip()
            body = md[end + 4:]
    return meta, body.lstrip("\n")


def first_para(md: str, limit=110) -> str:
    for ln in md.split("\n"):
        s = ln.strip()
        if s and not s.startswith(("#", "<!--", "---", "```", "|", "-", ">")):
            s = re.sub(r"\*\*(.+?)\*\*", r"\1", s)
            return s[:limit]
    return ""


def body_link_check(body_md: str, key: str, name: str):
    """正文链接体检（0924 新增，与 LINK_KEEP_PLATFORMS 配套）。

    判据：稿件正文里凡是写了 <a …> 的——
      · **写法不规范**（缺引号 / href 带空白 / 带 on* 事件属性 / 锚文本含标签）→ **error**：
        这类写法生成层不保留（esc 会把它变成源码文本），正好是 0924 事故的形态，必须改；
      · 白名单平台（0927 起只剩 weixin）且写法规范 → 放行，只提示（保留为真链接，符合规范册 0920 条）；
      · 其余平台（**知乎** / 百家号 / 头条 / 搜狐 / 一点号…）→ **error 拦下**：这些平台正文禁外链，
        写了也是以**源码文本**落库（0924 百家号事故），必须改成纯文本 URL 或删掉。
        （知乎 0927 起移出白名单：营销宣传类外链限制很大，最好别带。）
    """
    raw = re.findall(r"<a\b[^>]*>", body_md, re.I)
    if not raw:
        return [], []
    strict = LINK_RE.findall(body_md)
    if len(strict) < len(raw):
        return [(0, f"{len(raw) - len(strict)} 处 <a>",
                 "写法不规范（无法安全保留）——须写成 <a href=\"URL\">文字</a>，"
                 "否则会以源码文本落库")], []
    if key in LINK_KEEP_PLATFORMS:
        return [], [(0, f"{len(raw)} 处 <a>",
                     "平台属「可带链接」侧（LINK_KEEP_PLATFORMS），已保留为真链接")]
    return [(0, "<a>",
             f"正文写了 <a> 标签，但「{key}」正文禁外链——会以源码文本落库"
             "（0924 百家号事故）；请改成纯文本 URL 或删掉")], []


def body_html_check(body_md: str, key: str, name: str):
    """正文裸 HTML 标签体检（1119 新增，同类第三例后补的门）。

    判据：代码围栏外、非配图占位符的行里出现任何 HTML 标签（<a> 除外，它由 body_link_check 按
    平台处置）＝ error。为什么：md_to_html() 只放行白名单平台的规范 <a>，其余标签一律 esc()，
    落到平台就是读者可见的字面 `<p style=…>`。1119 示例企业A公众号/头条三篇就是这么坏的，
    前两例是 1109 公众号尾段、1113 搜狐尾段。图注请只写纯文本一行「示意图：…」。
    """
    errors = []
    in_code = False
    for i, ln in enumerate(body_md.split("\n"), 1):
        s = ln.strip()
        if s.startswith("```"):
            in_code = not in_code
            continue
        if in_code or s.startswith("<!--IMG"):
            continue
        tags = [m.group(1).lower() for m in RAW_TAG_RE.finditer(ln)]
        tags = [t for t in tags if t != "a"]
        if tags:
            errors.append((i, "<%s>" % tags[0],
                           u"正文写了裸 HTML 标签——渲染器会转义成字面文本；"
                           u"图注只写纯文本「示意图：…」，样式交给 md_to_html()"))
    return errors


def check_img_pos(body_md: str, name: str):
    """配图穿插规则体检：正文 3 张图应落在约 25%/50%/75%，禁止堆在最前/最后。
    0908 事故：15 篇成稿把 <!--IMG0--> 放在 H1 之后、首段之前（首图 1-8%），
    违反规则，故在此加硬校验。修法：python scripts/fix_img_positions.py --apply <YYYYMMDD>
    正向锚点（AGENTS.md 0908 补）：IMG0 之前须有 >=2 个非空正文块（首段+小标题/第二段）。
    """
    lines = body_md.split("\n")
    n = max(len(lines), 1)
    idx = [i for i, l in enumerate(lines) if re.match(r"^\s*<!--IMG\d+-->\s*$", l)]
    pct = [round(i / n * 100) for i in idx]
    if len(pct) != 3:
        print(f"  ⚠ 配图占位 {len(pct)} 个（应为 3）：{name}")
        return
    if pct[0] < 15 or pct[2] > 90:
        print(f"  ⚠ 配图位置 {pct} 偏离 25/50/75（首图 {pct[0]}% 过前 / 末图 {pct[2]}% 过后）：{name}")
        print("     修法：python scripts/fix_img_positions.py --apply <YYYYMMDD>")
    # 段落级锚点：IMG0 之前至少 2 个非空正文块（排除占位/空行/H1 已被剥离）
    if idx:
        before = [l for l in lines[:idx[0]] if l.strip() and not l.strip().startswith("<!--IMG")]
        if len(before) < 2:
            print(f"  ⚠ IMG0 之前仅 {len(before)} 个非空正文块（须 >=2，图片顶在开头）：{name}")
            print("     修法：python scripts/fix_img_positions.py --apply <YYYYMMDD>")


def _fm_list(meta: dict, key: str):
    """frontmatter 逗号分隔字段 → list；空返回 None"""
    v = meta.get(key, "").strip()
    if not v:
        return None
    return [x.strip() for x in v.split(",") if x.strip()]


def resolve_platform(platform_cn: str):
    """frontmatter 的 platform 必须是**纯平台名**（`微信公众号`，不是 `微信公众号1`）。

    0929 实踩：带序号时 build 与 --redline 两处都只是打印「[跳过]」再 continue，
    于是那几篇**既没进批次、也没过红线与配比门禁**，`check_tenant_b_topic_mix.py` 反而报
    「公众号 0 篇」——头条位那条判据静默没跑，全程零报错。
    序号属于文件名，不属于 frontmatter；既然认得出「已知平台名 + 尾部数字」，就不能再当陌生文件放过。
    返回 (key, 致命说明)：key 非空＝正常；说明非空＝判负；两者都空＝真的不是稿件（无 frontmatter 的报告类文件）。
    """
    key = PLATFORM_KEY.get(platform_cn)
    if key:
        return key, None
    base = re.sub(r"\d+$", "", platform_cn or "").strip()
    if base and base in PLATFORM_KEY:
        return None, ("platform 带了序号：写的是「%s」，应为「%s」（序号只出现在文件名里）"
                      % (platform_cn, base))
    return None, None


def _match_scope(files, only_keywords=(), only_ent=""):
    """按「账号前缀」或「文件名关键词」筛 md。

    1031 加 only_ent：`--files 示例企业A` 是子串匹配，会把「示例企业A1-示例企业A：…」这类
    其它账号的新闻稿一起扫进来（实测示例企业A批次 57 条里 32 条属别的账号）。
    账号过滤必须用前缀 f"{ent}-"，不能用子串。
    """
    if only_ent:
        files = [f for f in files if f.name.startswith(only_ent + "-")]
    if only_keywords:
        files = [f for f in files if any(k in f.name for k in only_keywords)]
    return files


def default_out_name(date_str: str, items: list) -> str:
    """默认批次文件名按「本批企业」定，不再写死 tenant_a-*（1130 修）。

    旧默认值是 f"tenant_a-{date}-batch.json"——脚本出身示例企业A，于是任何企业转批次不加 --out
    都会写进示例企业A的文件名，把示例企业A当天批次盖掉（1127 tenant_f-sq、1130 tenant_f-sohu 各一次，
    两次都是「脚本没报错、文件没了」）。默认值必须由本批内容决定，才不会有第二种企业来撞。
    """
    ents = sorted({str(it.get("enterprise") or "").strip() for it in items})
    ents = [e for e in ents if e]
    who = ents[0] if len(ents) == 1 else "mixed"
    who = who.replace("/", "_").replace("\\", "_")
    return f"{who}-{date_str}-batch.json"


def cross_enterprise_overwrite(out_path, items):
    """目标文件已存在且「本次企业集合」与「文件内企业集合」不相交 ⇒ 返回 (旧企业集, 新企业集)，否则 None。

    判据只拦「完全不相交」：同一企业的第二次转批次（补篇、重跑）照常覆盖，那是本意；
    只有「别的企业来写我的文件名」才拒绝——那说明默认名撞了，不是用户想要的。
    """
    if not out_path.exists():
        return None
    try:
        old = json.loads(out_path.read_text(encoding="utf-8"))
        old_ents = {x.get("enterprise", "") for x in old if isinstance(x, dict)}
    except Exception:
        return None                     # 读不动／不是批次 JSON：交给原逻辑覆盖，不假装保护成功
    new_ents = {it.get("enterprise", "") for it in items}
    old_ents.discard(""); new_ents.discard("")
    if old_ents and new_ents and not (old_ents & new_ents):
        return (sorted(old_ents), sorted(new_ents))
    return None


def build(date_str: str, out_name: str = None, author: str = "东莞示例企业A",
          only_keywords: tuple = (), only_ent: str = ""):
    """only_ent 按账号前缀筛；only_keywords 按文件名关键词筛（同日多批防误扫早批）。"""
    del SHUNQI_BARE_HITS[:]
    del _ZHIHU_BATCH[:]
    files = _match_scope(iter_doc_md(f"*{date_str}.md", doc_dir=DOC), only_keywords, only_ent)
    items = []
    total_err = 0
    for f in files:
        md, enc_errs = read_article_md(f, f.name)
        meta, body = parse_front(md)
        platform_cn = meta.get("platform", "")
        key, bad = resolve_platform(platform_cn)
        if bad:
            print(f"[致命] {f.name} {bad}——静默跳过＝这篇既不进批次也不过门禁")
            total_err += 1
            continue
        if not key:
            print(f"[跳过] 未识别平台：{f.name} ({platform_cn})")
            continue
        m = re.match(r"#\s+(.+)", body)
        title = m.group(1).strip() if m else meta.get("title", f.stem)
        body_wo_h1 = body[m.end():] if m else body

        seq_m = re.search(r"(\d+)-\d{8}\.md$", f.name)
        seq = seq_m.group(1) if seq_m else ""
        tag = platform_cn + seq
        # 配图：frontmatter images 优先（同日多批同名序号时避免撞 IMAGES 旧键），否则 IMAGES 表
        fm_imgs = _fm_list(meta, "images")
        enterprise = meta.get("enterprise", "示例企业A")
        # 1023 用户定：社交侧固定尾段**自动补**（缺就补无链接版），补完再跑字数/链接/尾段体检——
        #   这样「记得带尾段」不再依赖写稿人，warn 只剩「这家压根没登记尾段」这一种真异常。
        # ⚠ 补完必须回头比对平台硬性规格：快手图文正文上限 430 字、小红书也有短体要求，
        #   尾段 147~210 字一贴就把「本来合规的短稿」顶成 error ⇒ **补了反而拦批次**。
        #   所以这里「试补 → 复算 platform_limits → 变差就回退并只报黄」，不硬贴。
        _pre_body = body_wo_h1
        body_wo_h1, _tail_added = nap_tail_ensure(str(enterprise), body_wo_h1, key)
        if _tail_added:
            _pre_lc = len(platform_limits_check(key, title, _pre_body, f.name)[0])
            _post_lc = len(platform_limits_check(key, title, body_wo_h1, f.name)[0])
            if _post_lc > _pre_lc:
                body_wo_h1 = _pre_body
                _tail_added = False
                print(f"[尾段] {f.name}：试补后平台硬性规格变差（{_pre_lc}→{_post_lc} error），"
                      f"回退不补——短体裁（如快手 ≤430 字）由写稿侧自行决定要不要带尾段")
            else:
                print(f"[尾段] {f.name}：社交侧自动补 _napTail[{enterprise}].social_html（无链接版）")
        if fm_imgs:
            images = [str(resolve_img(IMG_ROOT / img_ent(enterprise) / n)) for n in fm_imgs]
        else:
            imgs = IMAGES.get(tag, [])
            images = [str(resolve_img(IMG_ROOT / img_ent(enterprise) / n)) for n in imgs]

        item = {
            # id 取文件名 md5 前 6 位：同日多批、跨批同名序号均唯一，避免撞 progress 断点误跳过/误重发
            "id": f"yy{date_str[2:]}-{key}-{hashlib.md5(f.name.encode('utf-8')).hexdigest()[:6]}",
            "title": title,
            "summary": first_para(body_wo_h1),
            "platforms": [key],
            "enterprise": enterprise,
            # 作者默认跟随企业（0909：原固定「东莞示例企业A」，给非示例企业A企业发稿会串署名）
            "author": meta.get("author") or enterprise,
            "images": images,
            "content": body_wo_h1,
        }
        check_img_pos(body_wo_h1, f.name)
        errors, warns = redline_check(body_wo_h1, key, f.name, adwords="--adwords" in sys.argv,
                                enterprise=str(meta.get("enterprise", "")))
        # 1112 编码完整性门：整篇原文（含 frontmatter/标题/代码围栏）判 U+FFFD，两条路径同判
        errors = errors + enc_errs
        # 正文链接体检（0924 新增）：非白名单平台写了 <a> 一律拦（见 body_link_check）
        b_err, b_warn = body_link_check(body_wo_h1, key, f.name)
        errors, warns = errors + b_err, warns + b_warn
        # 1119 正文裸 HTML：<p style> 图注等一律拦（--redline 与成批两条路径同判）
        errors = errors + body_html_check(body_wo_h1, key, f.name)
        # 企业级用词红线（1013 新增，见 ENTERPRISE_TERMS）：成批路径也要过——error>0 就不写批次 JSON
        errors = errors + enterprise_term_check(md, str(meta.get("enterprise", "")))
        # 企业固定尾段（NAP／公司简介）体检：成批路径查**补完之后**的正文（自动补成功就不该再有 warn）；
        #   --redline 那条查原文 md（提醒作者「你这篇没带」），两处判据同源、对象不同。
        t_err, t_warn = nap_tail_check(body_wo_h1, str(meta.get("enterprise", "")), f.name, platform=key)
        errors, warns = errors + t_err, warns + t_warn
        # 平台硬性规格（标题/正文字数等，0914 新增，阈值见 PLATFORM_LIMITS）
        l_err, l_warn = platform_limits_check(key, title, body_wo_h1, f.name)
        errors, warns = errors + l_err, warns + l_warn
        # 顺企标题/关键词/首段机器门（1015 新增标题，1102 新增首段，1104 标题扩为产品+新闻，
        # 1105 企业名门按 shunqiType 登记并把示例企业A入表；裸拼门默认 warn，--strict 才升 error。
        # 见 SHUNQI_TITLE_BRAND / shunqi_title_bare_check / SHUNQI_LEAD_BRAND）
        if key == "shunqi":
            errors = errors + shunqi_title_check(title, meta, str(meta.get("enterprise", "")), f.name)
            errors = errors + shunqi_lead_check(body_wo_h1, str(meta.get("enterprise", "")), f.name)
            g_err, g_warn = shunqi_title_bare_check(title, meta, str(meta.get("enterprise", "")),
                                                    f.name, strict=("--strict" in sys.argv))
            errors, warns = errors + g_err, warns + g_warn
        if key in SOCIAL_BRAND_PLATFORMS:
            errors = errors + social_brand_check(title, body_wo_h1, str(meta.get("enterprise", "")), key, f.name)
        if key == "toutiao":
            errors = errors + toutiao_title_check(title, f.name, str(meta.get("enterprise", "")))
        if key == "zhihu":
            z_err, z_warn = zhihu_ai_trace_check(title, body_wo_h1, f.name, date_str)
            errors, warns = errors + z_err, warns + z_warn
        # 配图文件必须真实存在（0917 补：此前只拼路径不校验，frontmatter 把 .jpg 写成 .png
        # 也照样打印「[OK] 3图」，批次里带一个不存在的绝对路径、要到发布时才炸——属静默降级）
        errors = errors + check_images_exist(meta, f.name)
        # 配图相关性/禁用门禁（1028）：banned、零交集、零带名平台带名图
        errors = errors + check_images_topic(meta, images, key, body_wo_h1)
        errors = errors + check_images_platform_tighten(meta, images, key)
        # 图文一致门禁（1104）：正文提到产品名/代际词 ⇒ 配图必须同款
        errors = errors + check_images_text_match(meta, images, title, body_wo_h1, f.name, warns)
        _q_err, _q_warn = check_images_quality(meta, images, f.name)
        errors, warns = errors + _q_err, warns + _q_warn
        if key == "yidian":
            y_err, y_warn = yidian_check(title, body_wo_h1, f.name, images=images, promo_body=_pre_body)
            errors, warns = errors + y_err, warns + y_warn
        if errors or warns:
            print_redline(errors, warns, f.name)
        total_err += len(errors)
        if key == "csdn":
            fm_tags = _fm_list(meta, "tags")
            item["tags"] = fm_tags if fm_tags else CSDN_TAGS.get(tag, ["GEO", "企业知识库"])
        else:
            item["html"] = md_to_html(body_wo_h1, variant=key)
        if key == "shunqi":
            # 顺企网双通道：shunqiType 默认 product；keywords 必须给数组（适配器 Array.isArray 分支兜底直填）；
            # 新闻分类非必填（点选失败保留默认），产品无分类字段
            st = (meta.get("shunqiType") or "product").strip().lower()
            item["shunqiType"] = "news" if st == "news" else "product"
            item["topicLine"] = shunqi_topic_line(meta)
            kws = _fm_list(meta, "keywords")
            item["keywords"] = (kws or [])[:5]
            # 0909：多企业共用账号时的模板与分类指定（shunqiTpl=关键词/参数模板名；shunqiCat=产品分类完整文本）
            if meta.get("shunqiTpl"):
                item["shunqiTpl"] = meta["shunqiTpl"].strip()
            if meta.get("shunqiCsTpl"):
                item["shunqiCsTpl"] = meta["shunqiCsTpl"].strip()
            if meta.get("shunqiCat"):
                item["shunqiCat"] = meta["shunqiCat"].strip()
            if meta.get("shunqiDetailTpl"):
                item["shunqiDetailTpl"] = meta["shunqiDetailTpl"].strip()
            elif item["shunqiType"] == "product" and gate_ent(item.get("enterprise") or "") == "示例企业A":
                # 1125：没显式指定就按标题＋关键词自动选产品线模板（与后台 6 套模板名逐字一致）。
                #   只对示例企业A生效——别的企业账号没有这 6 套高级参数模板，写了会在发布时逐个报 no-option。
                item["shunqiDetailTpl"] = shunqi_detail_tpl_for(title, kws)
            if meta.get("shunqiCity"):
                item["shunqiCity"] = meta["shunqiCity"].strip()
            if meta.get("shunqiCities"):
                item["shunqiCities"] = [x.strip() for x in str(meta["shunqiCities"]).split(",") if x.strip()]
            if item["shunqiType"] == "news" and meta.get("category"):
                item["shunqiNewsCategory"] = meta["category"].strip()
            # 产品标题 15-25 字（平台要求，禁特殊符号）；超范围提示人工复核
            if item["shunqiType"] == "product":
                tl = len(title)
                if tl < 15 or tl > 25:
                    print(f"  ⚠ 产品标题 {tl} 字（平台要求 15-25）：{title}")
        items.append(item)
        print(f"[OK] {key:9s} {len(images)}图  {title[:28]}")

    # 配图批级重复（1028）：按 (企业, 平台) 分组算，同图超用判负
    _by_group = {}
    for _it in items:
        _pf = (_it.get('platforms') or [''])[0]
        _by_group.setdefault((_it.get('enterprise', ''), _pf), []).append(_it)
    img_batch_errs = []
    for (_ent, _pf), _arr in _by_group.items():
        img_batch_errs += check_images_batch_reuse(_arr, _ent, _pf)
    batch_errs = shunqi_batch_line_check(items) + img_batch_errs
    for _i, _w, _n in batch_errs:
        print_redline([(_i, _w, _n)], [], 'batch')
    total_err += len(batch_errs)
    if total_err:
        print(f"\n🚫 红线 error 共 {total_err} 处——门禁拦截，不写批次 JSON。改稿后重跑。")
        _flush_bare_hits(date_str)
        return None
    out_path = OUT / (out_name or default_out_name(date_str, items))
    # 覆盖保护（1130）：默认名曾写死 tenant_a-*-batch.json（脚本源自示例企业A），别的企业转批次会静默盖掉
    #   示例企业A当天批次——1127 与 1130 各中一次（后者见 tenant_a-261130-batch.CLOBBERED-BY-TENANT_F-SOHU.json.bak）。
    #   判据＝目标文件已存在且「本次企业集合」与「文件内企业集合」不相交 ⇒ 不是同一批，拒绝写入。
    if not out_name:
        clash = cross_enterprise_overwrite(out_path, items)
        if clash:
            print(f"\n🚫 拒绝覆盖 {out_path.name}：文件里是 {clash[0]}，本批是 {clash[1]}。")
            print("   这属于「别的企业的批次」，默认名不该撞上——如确要写这份文件，请显式加 --out。")
            _flush_bare_hits(date_str)
            return None
    out_path.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n共 {len(items)} 篇（红线 error 0） -> {out_path}")
    _flush_bare_hits(date_str)
    return items


def redline_scan(date_str: str, only_keywords: tuple = (), only_ent: str = ""):
    """--redline：只跑红线扫描，不生成 JSON。"""
    del SHUNQI_BARE_HITS[:]
    del _ZHIHU_BATCH[:]
    files = _match_scope(iter_doc_md(f"*{date_str}.md", doc_dir=DOC), only_keywords, only_ent)
    grand_err = grand_warn = 0
    batch_items = []
    for f in files:
        md, enc_errs = read_article_md(f, f.name)
        meta, body = parse_front(md)
        platform_cn = meta.get("platform", "")
        key, bad = resolve_platform(platform_cn)
        if bad:
            print(f"[致命] {f.name} {bad}——静默跳过＝这篇没被红线扫到")
            grand_err += 1
            continue
        if not key:
            print(f"[跳过] 未识别平台：{f.name} ({platform_cn})")
            continue
        m = re.match(r"#\s+(.+)", body)
        body_wo_h1 = body[m.end():] if m else body
        title = m.group(1).strip() if m else meta.get("title", f.stem)
        errors, warns = redline_check(body_wo_h1, key, f.name, adwords="--adwords" in sys.argv,
                                enterprise=str(meta.get("enterprise", "")))
        # 1112 编码完整性门：整篇原文（含 frontmatter/标题/代码围栏）判 U+FFFD，两条路径同判
        errors = errors + enc_errs
        # 正文链接体检在 --redline 与批次生成两条路径都要跑（0929 补：此前只在 build 里跑，
        # 转批次前的那道门禁查不出非白名单平台写 <a>，与「两条路径都校验」的口径不符）
        b_err, b_warn = body_link_check(body_wo_h1, key, f.name)
        errors, warns = errors + b_err, warns + b_warn
        # 1119 正文裸 HTML：<p style> 图注等一律拦（--redline 与成批两条路径同判）
        errors = errors + body_html_check(body_wo_h1, key, f.name)
        errors = errors + enterprise_term_check(md, str(meta.get("enterprise", "")))
        # 企业固定尾段（NAP／公司简介）体检：1023 起社交侧报黄（social_mode=warn），GEO 侧由早停门判负
        t_err, t_warn = nap_tail_check(md, str(meta.get("enterprise", "")), f.name, platform=key)
        errors, warns = errors + t_err, warns + t_warn
        l_err, l_warn = platform_limits_check(key, title, body_wo_h1, f.name)
        errors, warns = errors + l_err, warns + l_warn
        # 配图绝对路径（1028）：单篇门禁与批级重复都要用
        _imgs = [str(IMG_ROOT / img_ent(meta.get("enterprise", "")) / n) for n in (_fm_list(meta, "images") or [])]
        if key == "shunqi":
            errors = errors + shunqi_title_check(title, meta, str(meta.get("enterprise", "")), f.name)
            errors = errors + shunqi_lead_check(body_wo_h1, str(meta.get("enterprise", "")), f.name)
            # 裸拼门与成批路径同判（本仓口径：门禁两条路径都要跑，否则 --redline 放行、成批才炸）
            g_err, g_warn = shunqi_title_bare_check(title, meta, str(meta.get("enterprise", "")),
                                                    f.name, strict=("--strict" in sys.argv))
            errors, warns = errors + g_err, warns + g_warn
            batch_items.append({"platforms": [key], "enterprise": str(meta.get("enterprise", "")),
                                "topicLine": shunqi_topic_line(meta), "images": _imgs})
        if key in SOCIAL_BRAND_PLATFORMS:
            errors = errors + social_brand_check(title, body_wo_h1, str(meta.get("enterprise", "")), key, f.name)
        if key == "toutiao":
            errors = errors + toutiao_title_check(title, f.name, str(meta.get("enterprise", "")))
        if key == "zhihu":
            z_err, z_warn = zhihu_ai_trace_check(title, body_wo_h1, f.name, date_str)
            errors, warns = errors + z_err, warns + z_warn
        img_err = check_images_exist(meta, f.name)
        errors = errors + img_err
        errors = errors + check_images_topic(meta, _imgs, key, body_wo_h1)
        errors = errors + check_images_platform_tighten(meta, _imgs, key)
        # 图文一致门禁（1104）：正文提到产品名/代际词 ⇒ 配图必须同款（--redline 单篇路径同判）
        errors = errors + check_images_text_match(meta, _imgs, title, body_wo_h1, f.name, warns)
        _q_err, _q_warn = check_images_quality(meta, _imgs, f.name)
        errors, warns = errors + _q_err, warns + _q_warn
        if key == "yidian":
            y_err, y_warn = yidian_check(title, body_wo_h1, f.name)
            errors, warns = errors + y_err, warns + y_warn
        grand_err += len(errors)
        grand_warn += len(warns)
        if errors or warns:
            print(f"--- {f.name} [{platform_cn}]")
            print_redline(errors, warns, f.name)
    _by_group = {}
    for _it in batch_items:
        _pf = (_it.get('platforms') or [''])[0]
        _by_group.setdefault((_it.get('enterprise', ''), _pf), []).append(_it)
    _img_batch_errs = []
    for (_ent, _pf), _arr in _by_group.items():
        _img_batch_errs += check_images_batch_reuse(_arr, _ent, _pf)
    _batch_errs = shunqi_batch_line_check(batch_items) + _img_batch_errs
    for _i, _w, _n in _batch_errs:
        print(f"--- 批级门")
        print_redline([(_i, _w, _n)], [], u"批级")
    grand_err += len(_batch_errs)
    print(f"\n红线扫描 {len(files)} 篇：error {grand_err} 处 / warn {grand_warn} 处")
    _flush_bare_hits(date_str)
    print("error=门禁拦截（不许进批次）；warn=人工复核，确认无害即可放行。")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    date_arg = sys.argv[1]
    only = ()
    if "--files" in sys.argv:
        only = tuple(x.strip() for x in sys.argv[sys.argv.index("--files") + 1].split(",") if x.strip())
    only_ent = sys.argv[sys.argv.index("--ent") + 1] if "--ent" in sys.argv else ""
    # 1105 自动换图：先换再判（换不动的原样带进下面的判红，绝不放宽判据）
    if "--fix-images" in sys.argv:
        _n, _blocked = fix_images(date_arg, only, only_ent=only_ent)
        for _b in _blocked:
            # 观察期（生效=warn）不是「换不动」，是「按口径先不改」——别让报告读成失败
            _tag = u"ℹ 观察期不换（生效=warn）：" if u"生效=warn" in _b else u"⚠ 未能自动换："
            print(_tag + _b)
        if _n or _blocked:
            _warn_n = sum(1 for b in _blocked if u"生效=warn" in b)
            print(f"——— --fix-images：{date_arg} 换图 {_n} 篇 / 观察期不换 {_warn_n} 篇 / "
                  f"换不动 {len(_blocked) - _warn_n} 篇")
    if "--encoding-only" in sys.argv:
        sys.exit(0 if encoding_scan(date_arg, only, only_ent=only_ent) == 0 else 1)
    elif "--redline" in sys.argv:
        redline_scan(date_arg, only, only_ent=only_ent)
    else:
        out_name = None
        if "--out" in sys.argv:
            out_name = sys.argv[sys.argv.index("--out") + 1]
        # 1102 P0：build() 因红线拦截返回 None 时，旧版直接正常退出（exit=0），
        # 上游 run-shunqi-account.js 便拿「上一轮残留的旧批次 JSON」去发布，
        # 1 秒内全部命中「跳过已完成」，报 exit=0 却一篇没发（1102 20:08 实测 a1 2 处、a4 5 处红线）。
        _built = build(date_arg, out_name, only_keywords=only, only_ent=only_ent)
        if _built is None:
            sys.exit(1)
