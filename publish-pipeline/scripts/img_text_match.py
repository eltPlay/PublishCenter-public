# -*- coding: utf-8 -*-
"""图文一致 · 通用判定核心（1104 立，示例企业C客户投诉「四代技术文配 KIKI 图」后抽象）。

判据一句话：正文/标题提到什么（产品名/代际词/案例名/主题词），配图就必须是什么；
一个词都没提到的通用稿不限制。任何企业、任何平台（GEO 媒体稿/官网稿/自媒体稿）都能用：
  - 门禁集成：load_mapping() + check()（见 check_tenant_c_topics.py 用法）
  - 临时/平台侧使用：命令行 python img_text_match.py --mapping m.json --title T --html-file x --images a,b,c

词表正本约定（唯一一份，不抄进代码）：各企业图库根的**配图标签.json** 里放「图文一致.映射」对象
（企业配图/<企业>/配图标签.json——该文件进 git、随整体包走；img_text_match.load_mapping 也兼容独立的
{"映射": {...}} json，作过渡形态）。

别名匹配注意：纯数字别名（如 "5.0"）用前后无数字约束防误命中（"5.15 亿"不会触发）；
自然词别名（天鹅/自由鸟）可能误中散文——判红后的改法二选一：换对应图，或改掉正文产品词。
"""
import argparse
import datetime
import io
import json
import os
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

DIGIT_GUARDED = r"(?<!\d)%s(?!\d)"


def load_mapping(path):
    """读映射文件：支持两种形态——配图标签.json 的「图文一致.映射」，或独立 {"映射": {...}}。
    文件缺失/无映射段 ⇒ 空 dict（调用方据此跳过判定，绝不猜）。"""
    try:
        data = json.load(io.open(path, encoding="utf-8"))
    except (IOError, ValueError):
        return {}
    if isinstance(data, dict):
        if isinstance(data.get(u"映射"), dict):
            return data[u"映射"]
        node = data.get(u"图文一致")
        if isinstance(node, dict) and isinstance(node.get(u"映射"), dict):
            return node[u"映射"]
    return {}


def find_mentions(title, html, mapping):
    """按映射表找 (标题+正文) 提到的词。返回 [(alias, dirs)]，按别名长度降序（先报具体词）。"""
    text = (title or u"") + re.sub(r"<[^>]+>", u"", html or u"")
    found = []
    for alias in sorted(mapping.keys(), key=len, reverse=True):
        if re.fullmatch(r"\d+(\.\d+)?", alias):
            pat = DIGIT_GUARDED % re.escape(alias)
            if re.search(pat, text):
                found.append((alias, mapping[alias]))
        elif alias in text:
            found.append((alias, mapping[alias]))
    return found


def img_prefixes(image_paths):
    """images 列表的所属目录名集合——取**末级目录**（父目录），兼容两种引用形态：
    'A3欲兔/oy-x.jpg'→'A3欲兔'；'推广图-20261030/A3欲兔/oy-x.jpg'（池内 rglob 反查形态）→'A3欲兔'。
    裸文件名/根目录图无父目录 ⇒ 忽略（存在性由别的门禁管）。"""
    out = []
    for p in image_paths or []:
        norm = str(p).replace("\\", "/").strip()
        if "/" in norm:
            parent = norm.rsplit("/", 1)[0].rsplit("/", 1)[-1].strip()
            if parent:
                out.append(parent)
    return out


def check(title, html, image_paths, mapping):
    """返回违规说明列表（空＝通过）。规则：提到了产品词 ⇒ 配图前缀至少要命中一个所提产品的目录。"""
    if not mapping:
        return []
    found = find_mentions(title, html, mapping)
    if not found:
        return []
    prefixes = img_prefixes(image_paths)
    if any(d in prefixes for _, dirs in found for d in dirs):
        return []
    return [u"图文不符：正文提到 %s，配图却是 %s——读者会把产品名/代际词对到具体款；改法：换对应产品图，或改掉正文的产品词"
            % (u"、".join(a for a, _ in found), u"、".join(prefixes) or u"（无前缀）")]


def check_quality(image_paths, root=None, min_kb=120, min_w=0):
    """本地文件可读时卡清晰度：体积 <min_kb 或 宽度 <min_w（>0 时）判低清。
    读不到文件的不判（平台侧图床无法本地验证）；PIL 缺失时只按体积判，不静默放过体积检查。
    1105：从「只在测试里跑」接进生产（md2batch / 载荷），阈值由 配图标签.json 的「清晰度」给。"""
    flags = []
    img_mod = None
    try:
        from PIL import Image as img_mod  # noqa: N813
    except Exception:
        img_mod = None
    for p in image_paths or []:
        fp = os.path.join(root, p) if root else p
        if not os.path.isfile(fp):
            continue
        kb = os.path.getsize(fp) // 1024
        w = 0
        if img_mod is not None:
            try:
                w = img_mod.open(fp).width
            except Exception:
                w = 0
        if kb < min_kb or (min_w and w and w < min_w):
            dim = (u"%dpx / " % w) if w else u""
            flags.append(u"%s（%s%dKB；门槛 %s%dKB）" % (
                p, dim, kb, (u"宽≥%d 且 " % min_w) if min_w else u"≥", min_kb))
    return flags


def _too_small(fp, min_kb=0, min_w=0):
    """候选清晰度过滤：体积 <min_kb 或（给了 min_w 时）宽度 <min_w ⇒ 低清，不入选。"""
    if not (min_kb or min_w) or not fp or not os.path.isfile(fp):
        return False
    if min_kb and os.path.getsize(fp) // 1024 < min_kb:
        return True
    if min_w:
        try:
            from PIL import Image
            if Image.open(fp).width < min_w:
                return True
        except Exception:
            pass
    return False


def load_pick_config(tags_path):
    """读配图标签.json 的「自动选图」数据面。缺该键返回 None ⇒ 调用方必须 fail-closed，
    不许在脚本里另写一套偏好（同「词表不抄进代码」那条规矩）。"""
    try:
        d = json.load(io.open(tags_path, encoding="utf-8"))
    except Exception:
        return None
    return d.get(u"自动选图") or None


def load_level(tags_path):
    """「图文一致.生效」：error（默认）＝判红拦批次；warn＝只报告。
    与「自动换图」的联动（1105 定）：**warn 期只报不改**——词表还在观察误报面时自动换图会把
    「正文顺带一提」的词当成点名，换进来一张并不合适的图；升 error 才是「这条判据我认了」。"""
    try:
        d = json.load(io.open(tags_path, encoding="utf-8"))
    except Exception:
        return u"error"
    return ((d.get(u"图文一致") or {}).get(u"生效") or u"error") if isinstance(d, dict) else u"error"


# 观察台账：warn 期的每一条判红原文都落这里（按月一份、append-only、JSONL）。
# 为什么要有（1105 用户定「warn 观察两天再决定升不升红」）：warn 只在终端打一行，
# 跑完就没了 ⇒ 两天后没人拿得出「误报到底长什么样」的证据，只能凭印象升红或永远不升。
OBS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                       u"产物库", u"文档")


def observation_path(when=None):
    day = when or datetime.date.today().isoformat()
    # 夹具必须能把台账写到临时目录（否则假判红会混进真证据）：env 覆盖优先，其次模块常量
    root = os.environ.get("TEXTMATCH_OBS_DIR") or OBS_DIR
    return os.path.join(root, u"图文一致观察台账-%s.jsonl" % day[:7].replace("-", ""))


def log_observation(enterprise, source, title, violations, images=None, when=None):
    """记一条 warn 期判红（返回台账路径；写不进去只提示、不拦发布——它是证据不是闸）。"""
    rec = {"date": when or datetime.date.today().isoformat(),
           "source": source, "enterprise": enterprise, "title": title or u"",
           "images": list(images or []), "violations": list(violations or [])}
    p = observation_path(rec["date"])
    try:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with io.open(p, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception as e:
        print(u"⚠ 图文一致观察台账写不进去（%s）：%s——不影响发布，但这条证据丢了" % (p, e))
    return p


def dir_of(path):
    s = str(path or "").replace("\\", "/")
    return s.split("/")[0] if "/" in s else ""


def generic_violations(image_paths, cfg):
    """通用稿（正文一个产品词都没提到）却配了非通用款目录 ⇒ 判据说明。
    cfg 里没有「通用款目录」时不判（不误伤没登记过的企业）。"""
    allow = (cfg or {}).get(u"通用款目录") or []
    if not allow:
        return []
    # 没有目录前缀的文件名判不了归属（夹具、以及把图平铺在图库根的企业）⇒ 不判，别误伤
    bad = sorted({dir_of(p) for p in (image_paths or [])
                  if dir_of(p) and dir_of(p) not in allow})
    if not bad:
        return []
    return [u"通用稿配图越界：正文未点名产品，配图却用了 %s——通用款只允许 %s"
            % (u"、".join(bad), u"、".join(allow))]


def load_labels(tags_path):
    """配图标签.json 的 images 段（平铺图库的「归属」来源：文件名 → {tags, banned, brand_visible}）。
    缺失/无该段返回 {} ——调用方据此退化成只看目录，绝不猜标签。"""
    try:
        d = json.load(io.open(tags_path, encoding="utf-8"))
    except Exception:
        return {}
    imgs = d.get(u"images") if isinstance(d, dict) else None
    return imgs if isinstance(imgs, dict) else {}


def owner_tokens(image_paths, labels=None):
    """一组图的归属集合 = **末级目录名 ∪ 登记标签词**。
    这样同一套判定既能管目录式图库（示例企业C `A3欲兔/oy-x.jpg`→`A3欲兔`），
    也能管平铺标签式图库（示例企业A/示例企业D/示例企业F只有文件名，靠 配图标签.json 的 tags 认归属）。"""
    out = set()
    for p in image_paths or []:
        s = str(p).replace("\\", "/").strip()
        if not s:
            continue
        if "/" in s:
            parent = s.rsplit("/", 1)[0].rsplit("/", 1)[-1].strip()
            if parent:
                out.add(parent)
        rec = (labels or {}).get(s.rsplit("/", 1)[-1]) or {}
        for t in (rec.get(u"tags") or []):
            if str(t).strip():
                out.add(str(t).strip())
    return out


def tok_hit(need, owners):
    """归属命中判定：字面相等，或**中文词**互为子串（标签表爱写长短语——映射里写「知识库」，
    标签写的是「企业知识库」「知识库问答录屏」，逐字相等会把对得上的图判成不符）。
    包含判定只对「较短的一侧不是纯 ASCII」成立：否则「AI」会把「AI销冠」判中、「DP」会把「DP线」判中——
    ASCII 缩写必须在映射里逐字登记（数据面能写清，就不靠猜）。"""
    for o in owners or ():
        if not o:
            continue
        if o == need:
            return True
        need, o = str(need), str(o)
        if len(need) < 2 or len(o) < 2:
            continue
        short = need if len(need) <= len(o) else o
        long_ = o if len(need) <= len(o) else need
        if short in long_ and not short.isascii():
            return True
    return False


def check_owners(title, html, image_paths, mapping, labels=None):
    """check() 的加宽版：归属可以是目录名，也可以是标签词。"""
    if not mapping:
        return []
    found = find_mentions(title, html, mapping)
    if not found:
        return []
    owners = owner_tokens(image_paths, labels)
    if any(tok_hit(d, owners) for _, dirs in found for d in (dirs or [])):
        return []
    return [u"图文不符：正文提到 %s，配图却是 %s——读者会把产品名/代际词对到具体款；改法：换对应产品图，或改掉正文的产品词"
            % (u"、".join(a for a, _ in found),
               u"、".join(sorted(owners)) or u"（无归属：既不在产品目录、也没登记标签）")]


def verdict(title, html, image_paths, mapping, cfg=None, labels=None, want=3):
    """**一篇稿的图文判定唯一口径**（GEO 早停门与发布中心 md2batch 共用，别各写一份）。
    返回 (违规说明列表, 命中的产品词)。

    规则：
      1. 正文/标题提到产品词 ⇒ 每个被点名的归属都得有自己的图（比「至少命中一个」严：
         防止「贝壳那段配小电魔图」这类放行却仍看错款）；
         ⚠ 点名款数 > 图位数时退回「至少命中一个」——3 张图位装不下 4 款，硬判等于逼稿改写正文。
      2. 一个词都没提到（通用稿）⇒ 按 cfg「通用款目录」加严（只对目录池生效）。
      3. 词表为空 ⇒ 不判（机制待命，绝不猜）。
    """
    if not mapping:
        return [], []
    found = find_mentions(title, html, mapping)
    if not found:
        return generic_violations(image_paths, cfg), []
    owners = owner_tokens(image_paths, labels)
    need = []
    for _alias, dirs in found:
        for d in (dirs or []):
            if d not in need:
                need.append(d)
    base = check_owners(title, html, image_paths, mapping, labels)
    if len(need) > want:
        return base, found
    miss = [u"点名「%s」缺 %s 的图" % (al, u"/".join(ds))
            for al, ds in found if not any(tok_hit(n, owners) for n in (ds or []))]
    return (base or ([u"点名未全覆盖：" + u"；".join(miss)] if miss else [])), found


def make_review_policy(enterprise, tags_path, platform=u"", media=u"", article_type=u""):
    """给自动选图构造审核上下文；enterprise 为空＝旧夹具/旧调用，保持兼容。"""
    if not enterprise:
        return None
    try:
        table = json.load(io.open(tags_path, encoding="utf-8"))
    except Exception:
        table = {}
    return {u"enterprise": enterprise, u"platform": platform, u"media": media,
            u"article_type": article_type, u"table": table}


def _review_allow(path, labels=None, review_policy=None, slot=u""):
    if not review_policy:
        return True
    import image_policy
    rp = review_policy
    review = image_policy.review_for(rp.get(u"enterprise"), path, (labels or {}).get(os.path.basename(str(path))) or {},
                                     {u"platform": rp.get(u"platform"), u"media": rp.get(u"media"),
                                      u"article_type": rp.get(u"article_type"),
                                      u"slot": slot or rp.get(u"slot") or u"body"}, rp.get(u"table") or {})
    return bool(review.get(u"auto"))


def _visual_allow(picked, candidate, review_policy):
    if not review_policy:
        return True
    import image_policy
    return not image_policy.similar_pairs(list(picked or []) + [candidate], review_policy.get(u"enterprise"))


def _seq_candidates(cfg, d, used, banned, root, min_kb=0, min_w=0, review_policy=None, labels=None, slot=u""):
    """某目录里按人工安全序取可用文件：跳过停用、本批已用、未审核、盘上不存在、**低于清晰档**的。"""
    out = []
    for f in (cfg.get(u"目录序列") or {}).get(d) or []:
        p = u"%s/%s" % (d, f)
        if p in banned or p in used or not _review_allow(p, labels, review_policy, slot):
            continue
        if root:
            fp = os.path.join(root, p.replace("/", os.sep))
            if not os.path.isfile(fp) or _too_small(fp, min_kb, min_w):
                continue
        out.append(p)
    return out


def pick_by_tags(images, title, html, mapping, cfg, labels, want=3, used=None, zero_brand=False,
                 root=None, min_kb=0, min_w=0, review_policy=None):
    """平铺标签池（示例企业A/示例企业D/示例企业F这类图都在库根、靠 配图标签.json 的 tags 认归属）的补漏式换图。

    与「目录序列」那套的差别是刻意的：目录池靠人工安全序整组重排（图多、风险要靠人排的序压住），
    标签池则**只动没覆盖点名的槽位**，作者已经选对的图一张不碰——改动面越小越可复核。
    需求按**点名条目**算（一个条目对应一组可接受归属，任缺其一就补一张能同时覆盖的），
    否则「AI销冠→[AI销冠,销冠]」会被当成两个需求、白白多塞一张。
    补不到（该归属库里没图／被 banned／零带名平台撞上带名图／名额装不下）一律返回 None 转人工。
    """
    used = set(used or ())
    banned = set((cfg or {}).get(u"停用文件") or [])
    found = find_mentions(title, html, mapping)
    if not found:
        return None, [u"正文没有点名词，标签池自动选图没有判据依据（通用稿不自动换）"]
    if not labels:
        return None, [u"图库没有配图标签.json 的 images 段，标签归属判不了，不自动选"]
    keep2, spare = [], []
    for p in (images or []):
        if p in banned or _banned_rec(labels, p) or not _review_allow(p, labels, review_policy, u"body%d" % len(keep2)):
            continue                      # 禁用/未审图直接出局，也不回填名额
        if not _visual_allow(keep2, p, review_policy):
            continue
        t = owner_tokens([p], labels)
        (keep2 if any(tok_hit(n, t) for _a, ds in found for n in (ds or [])) else spare).append(p)
    covered = set()
    for p in keep2:
        covered |= owner_tokens([p], labels)
    picks = []
    have = set(covered)
    for alias, dirs in found:
        if any(tok_hit(n, have) for n in (dirs or [])):
            continue
        cand = None
        for n in (dirs or []):
            c = _tag_candidates(labels, n, used, banned, zero_brand, (images or []) + picks,
                                root=root, min_kb=min_kb, min_w=min_w, review_policy=review_policy,
                                slot=u"body%d" % (len(keep2) + len(picks)))
            c = [x for x in c if _visual_allow(keep2 + picks, x, review_policy)]
            if c:
                cand = c[0]
                break
        if not cand:
            return None, [u"点名「%s」缺 %s，且图库里没有带这些标签的可用图"
                          u"（banned/停用/零带名/本批已用都排除）⇒ 转人工"
                          % (alias, u"/".join(dirs or []))]
        picks.append(cand)
        have |= owner_tokens([cand], labels)
        used = used | {cand}
        if len(keep2) + len(picks) > want:
            return None, [u"点名 %d 款 + 已保留 %d 张 > 图位 %d，装不下——要么改正文要么人工调图"
                          % (len(picks), len(keep2), want)]
    out = keep2 + picks
    for p in spare:
        if len(out) >= want:
            break
        if p not in banned and not _banned_rec(labels, p) and p not in out \
                and _review_allow(p, labels, review_policy, u"body%d" % len(out)) and _visual_allow(out, p, review_policy):
            out.append(p)
    if len(out) < want:
        return None, [u"候选不足（只凑到 %d/%d 张），转人工" % (len(out), want)]
    return out, [u"点名 %s ⇒ 补进 %s（已选对的 %d 张不动）"
                 % (u"、".join(u"%s（%s）" % (a, u"/".join(ds)) for a, ds in found),
                    u"、".join(picks), len(keep2))]


def _banned_rec(labels, path):
    rec = (labels or {}).get(str(path).replace("\\", u"/").rsplit("/", 1)[-1]) or {}
    return bool(rec.get(u"banned"))


def _tag_candidates(labels, tag, used, banned, zero_brand, avoid, root=None, min_kb=0, min_w=0, review_policy=None, slot=u""):
    """某归属标签的可用图：非 banned、非停用、非本批已用、非本篇已有；
    零带名平台不取带企业名的图，其余场合也把带名图排在后面（少露出企业名是通用取向）。
    同权按文件名升序＝可复现，别用随机（同一天重跑两次给出两套图就没法复核审计行）。"""
    rows = []
    for name, rec in (labels or {}).items():
        if not rec or not tok_hit(tag, [str(t) for t in (rec.get(u"tags") or [])]):
            continue
        if rec.get(u"banned") or name in used or name in banned or name in avoid or not _review_allow(name, labels, review_policy, slot):
            continue
        if zero_brand and rec.get(u"brand_visible"):
            continue
        if root and _too_small(os.path.join(root, name), min_kb, min_w):
            continue
        rows.append((1 if rec.get(u"brand_visible") else 0, name))
    rows.sort()
    return [n for _b, n in rows]


def pick_images(images, title, html, mapping, cfg, want=3, used=None, root=None,
                labels=None, zero_brand=False, min_kb=0, min_w=0, review_policy=None):
    """门禁判红后自己换图：返回 (新图列表 or None, 理由)。正文一字不动，只换 images:。

    策略由数据面选（正本都在同一张 配图标签.json 的「自动选图」里，脚本不写死偏好）：
      · `选图策略:"标签"` ⇒ 走 pick_by_tags()（平铺图库，补漏式，只动没覆盖点名的槽位）；
      · 否则按「目录序列」整套重排（目录图库，人工安全序优先）。

    规则（1105 与用户定）：
      · 提到产品词 ⇒ 每个被点名的归属**至少占一张**（这是「至少一个命中即放行」那条门禁的加强版，
        防止「贝壳那段配小电魔图」这类放行却仍会看错款的情况），其余名额在同批未用过的候选里按序补；
      · 没提产品词（通用稿）⇒ 全部换成「通用款目录」的图；
      · 需要的归属在数据面里没有可用来源 ⇒ 返回 None，让调用方报红而不是瞎猜；
      · 「不入选目录」「停用文件」「banned」永不入选。
    """
    if (cfg or {}).get(u"选图策略") == u"标签":
        return pick_by_tags(images, title, html, mapping, cfg, labels or {}, want, used, zero_brand,
                            root=root, min_kb=min_kb, min_w=min_w, review_policy=review_policy)
    used = set(used or ())
    banned = set((cfg or {}).get(u"停用文件") or [])
    no_auto = set((cfg or {}).get(u"不入选目录") or {})
    seqs = (cfg or {}).get(u"目录序列") or {}
    if not seqs:
        return None, [u"配图标签.json 缺「自动选图.目录序列」，不自动选图"]

    found = find_mentions(title, html, mapping)
    reasons = []
    if found:
        need = []
        for _alias, dirs in found:
            for d in dirs:
                if d not in need:
                    need.append(d)
        for d in need:
            if d in no_auto:
                return None, [u"需要的目录 %s 在「不入选目录」里（需人工判断），不自动选" % d]
            if not seqs.get(d):
                return None, [u"需要的目录 %s 没有人工排序（自动选图.目录序列），不自动选" % d]
        pool = need
        # 先给每个被点名的目录留一格（否则三款同名产品会把名额占满，另一款又没图了）
        picked = []
        for d in need:
            for p in (images or []):
                if dir_of(p) == d and p not in used and p not in banned and p not in picked \
                        and _review_allow(p, labels, review_policy, u"body%d" % len(picked)) and _visual_allow(picked, p, review_policy):
                    picked.append(p)
                    break
        reasons.append(u"点名 %s ⇒ 每个目录至少一张" % u"、".join(
            u"%s（%s）" % (a, u"/".join(ds)) for a, ds in found))
    else:
        pool = (cfg or {}).get(u"通用款目录") or []
        picked = []
        for p in (images or []):
            if len(picked) >= want:
                break
            if dir_of(p) in pool and p not in used and p not in banned \
                    and _review_allow(p, labels, review_policy, u"body%d" % len(picked)) and _visual_allow(picked, p, review_policy):
                picked.append(p)
        reasons.append(u"通用稿 ⇒ 只用通用款目录 %s" % u"、".join(pool))

    used2 = set(used) | set(picked)
    # 先保证每个需要的目录各占一张，再按序补满
    for d in pool:
        if len(picked) >= want:
            break
        if any(dir_of(p) == d for p in picked):
            continue
        c = [x for x in _seq_candidates(cfg, d, used2, banned, root, min_kb, min_w, review_policy, labels, u"body%d" % len(picked))
             if _visual_allow(picked, x, review_policy)]
        if c:
            picked.append(c[0])
            used2.add(c[0])
    ri = 0
    while len(picked) < want and pool:
        c = [x for x in _seq_candidates(cfg, pool[ri % len(pool)], used2, banned, root, min_kb, min_w, review_policy, labels, u"body%d" % len(picked))
             if _visual_allow(picked, x, review_policy)]
        ri += 1
        if c:
            picked.append(c[0])
            used2.add(c[0])
        if ri > 40:
            break
    if len(picked) < want:
        return None, reasons + [u"候选不足（只凑到 %d/%d 张），转人工" % (len(picked), want)]
    return picked, reasons


def rewrite_images_line(path, title, new_images):
    """成稿 md 里只替换「该篇」的 `images:` 行（正文一字不动）。
    逐篇按标题锚点定位，命中数≠1 直接拒绝写盘——防的是「同题两篇改错一篇」这种静默错换。"""
    txt = io.open(path, encoding="utf-8").read()
    parts = re.split(r"(\r?\n---\r?\n)", txt)
    hit = 0
    for n, p in enumerate(parts):
        if not p or p.startswith("---"):
            continue
        m = re.search(r"^##\s*\d+\.\s*(.+)$", p, flags=re.M)
        if not (m and m.group(1).strip() == title):
            continue
        hit += 1
        lines = p.split("\n")
        for j, ln in enumerate(lines):
            if re.match(r"^images:[ \t]*", ln):
                lines[j] = u"images: " + u", ".join(new_images)
                break
        parts[n] = "\n".join(lines)
    if hit != 1:
        return False, u"标题锚点命中 %d 次（应为 1）：%s" % (hit, title[:24])
    io.open(path, "w", encoding="utf-8", newline="\n").write("".join(parts))
    return True, u""


def auto_fix_md(path, items, tags_path, ent_dir, zero_brand=False, min_kb=None, min_w=0,
                platform=u"", media=u"", article_type=u"", media_items=None):
    """成稿级自动换图（1105 用户定：识别到异常自己换正确的配图，换完不等确认）。
    items 由调用方解析（`[{'title','html','images'}...]`，顺序与文件内篇序一致）——
    成稿格式知识留在各调用方，判据/选图/写盘只在核心这一处。
    图位数**按该篇 images 行的实际张数**（0 图稿不判也不换：长稿本就无图，判了只能逼人加图）。
    返回 (审计行, 换不动的说明)；两遍走：先算出要换的篇，让它们**旧图不占名额**，
    否则会出现「后面的篇把候选用光、前面的篇反而凑不满」。"""
    mapping = load_mapping(tags_path)
    cfg = load_pick_config(tags_path)
    labels = load_labels(tags_path)
    if not cfg:
        return [], [u"配图标签.json 没有「自动选图」数据面 ⇒ 不自动换，按原样判红（机制待命）"]
    level = load_level(tags_path)
    ent_name = os.path.basename(str(ent_dir or "").rstrip("\\/"))
    img_root = os.path.join(ent_dir, str(cfg.get(u"图库根") or u"")) if ent_dir else None
    review_policy = make_review_policy(ent_name, tags_path, platform, media, article_type)
    if min_kb is None:
        # 媒体侧默认 120KB（官网那档 1500px/180KB 不适用于媒体修图，会把可用图全筛掉）
        try:
            q = json.load(io.open(tags_path, encoding="utf-8")).get(u"清晰度") or {}
        except Exception:
            q = {}
        m = q.get(u"媒体") if isinstance(q.get(u"媒体"), dict) else {}
        min_kb = int(m.get(u"minKB") or 120)
    todo = []
    for i, it in enumerate(items, 1):
        imgs = it.get(u"images")
        if it.get(u"err") or not imgs:
            continue
        v = verdict(it[u"title"], it.get(u"html") or u"", imgs, mapping, cfg,
                    labels, want=len(imgs))[0]
        if v:
            todo.append((i, it, v, len(imgs)))
    if level == u"warn":
        # 观察期：判照样判、证据照样落台账，只是不改图（1105 用户定「观察两天再决定升不升红」）
        for _i, it, v, _w in todo:
            log_observation(ent_name, u"warn", it[u"title"], v, it.get(u"images"))
        if todo:
            print(u"⚠ 图文一致（生效=warn 只报告不改图）：%d 篇判出不符，已记入 %s"
                  % (len(todo), observation_path()))
        return [], [u"「图文一致.生效=warn」⇒ 只报告不改图（%d 篇已记入观察台账；"
                    u"词表观察期，确认误报面后把该字段改成 error 再交给自动换图）" % len(todo)]
    keep_used = set()
    for i, it in enumerate(items, 1):
        if it.get(u"err") or any(i == t[0] for t in todo):
            continue
        keep_used.update(it[u"images"])
    audit, blocked, used = [], [], set(keep_used)
    for i, it, v, w in todo:
        item_policy = review_policy
        if review_policy and media_items and i <= len(media_items):
            item_policy = dict(review_policy, media=media_items[i - 1])
        new, why = pick_images(it[u"images"], it[u"title"], it.get(u"html") or u"", mapping, cfg,
                               want=w, used=used, root=img_root, labels=labels,
                               zero_brand=zero_brand, min_kb=min_kb, min_w=min_w,
                               review_policy=item_policy)
        if not new:
            blocked.append(u"第%d篇「%s」：%s（%s）" % (i, it[u"title"][:20], u"；".join(v), u"；".join(why)))
            continue
        ok, err = rewrite_images_line(path, it[u"title"], new)
        if not ok:
            blocked.append(u"第%d篇 写盘被拒：%s" % (i, err))
            continue
        used.update(new)
        audit.append({u"idx": i, u"title": it[u"title"], u"old": it[u"images"], u"new": new,
                      u"why": v[0], u"reason": u"；".join(why)})
    return audit, blocked


def main():
    ap = argparse.ArgumentParser(description=u"图文一致临时判定（任何平台稿都能跑）")
    ap.add_argument(u"--mapping", required=True, help=u"映射 json 路径")
    ap.add_argument(u"--title", default=u"")
    ap.add_argument(u"--html-file", default=None)
    ap.add_argument(u"--html", default=None)
    ap.add_argument(u"--images", default=u"", help=u"逗号分隔的图路径（含目录前缀才参与判定）")
    a = ap.parse_args()
    html = u""
    if a.html_file:
        html = io.open(a.html_file, encoding=u"utf-8").read()
    elif a.html:
        html = a.html
    mapping = load_mapping(a.mapping)
    if not mapping:
        print(u"⚠ 映射为空（文件缺失或无「映射」段）——不判定")
        return 0
    imgs = [s.strip() for s in a.images.split(u",") if s.strip()]
    bad = check(a.title, html, imgs, mapping)
    for b in bad:
        print(u"❌ " + b)
    return 1 if bad else 0


if __name__ == u"__main__":
    sys.exit(main())
