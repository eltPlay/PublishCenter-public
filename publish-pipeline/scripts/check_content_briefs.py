# -*- coding: utf-8 -*-
"""媒体创作说明书（content-briefs.json）的结构与取值校验。

用途：
  python publish-pipeline/scripts/check_content_briefs.py --selftest
  python publish-pipeline/scripts/check_content_briefs.py --enterprise 示例企业C --media 生活好物官（搜狐号） --channel pool

只读配置文件，不改文章或发布计划。媒体 override 先于企业频道默认；未命中时明确报 UNKNOWN，
避免定时班把别的企业/别的媒体要求套过去。
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CFG_PATH = ROOT / "references" / "content-briefs.json"
REQUIRED_ENTERPRISES = ["示例企业A", "示例企业B", "示例企业D", "示例企业C", "示例企业F"]
REQUIRED_CHANNEL_KEYS = ["format", "avoid"]
REQUIRED_BRIEF_KEYS = ["topics", "title", "proof", "avoid"]


def load():
    return json.loads(CFG_PATH.read_text(encoding="utf-8"))


def norm(s):
    return "".join(str(s or "").split()).replace("（", "(").replace("）", ")")


def validate(cfg):
    errors = []
    for ent in REQUIRED_ENTERPRISES:
        brief = (cfg.get("enterprises") or {}).get(ent)
        if not brief:
            errors.append("缺企业创作简报：" + ent)
            continue
        for channel in ["geo", "selfMedia", "officialSite", "shunqi"]:
            item = brief.get(channel)
            if not item:
                errors.append("%s 缺频道 %s" % (ent, channel))
                continue
            for key in REQUIRED_BRIEF_KEYS:
                if key not in item:
                    errors.append("%s/%s 缺字段 %s" % (ent, channel, key))
            if not item.get("topics"):
                errors.append("%s/%s topics 为空" % (ent, channel))
            if not item.get("proof"):
                errors.append("%s/%s proof 为空" % (ent, channel))
    for ent, rows in (cfg.get("mediaOverrides") or {}).items():
        if ent not in REQUIRED_ENTERPRISES:
            errors.append("override 指向未登记企业：" + ent)
        for key, item in (rows or {}).items():
            if ":" not in key:
                errors.append("%s/%s 缺 channel:media 前缀" % (ent, key))
            if not item.get("topic"):
                errors.append("%s/%s 缺 topic" % (ent, key))
            if not item.get("angles"):
                errors.append("%s/%s angles 为空" % (ent, key))
            if not item.get("format"):
                errors.append("%s/%s format 为空" % (ent, key))
    return errors


def resolve(cfg, enterprise, media, channel):
    ent = (cfg.get("enterprises") or {}).get(enterprise)
    if not ent:
        return None, "UNKNOWN_ENTERPRISE " + enterprise
    base_key = "geo" if channel == "pool" else channel
    channel_brief = ent.get(base_key)
    if not channel_brief:
        return None, "UNKNOWN_CHANNEL " + enterprise + "/" + channel
    override = ((cfg.get("mediaOverrides") or {}).get(enterprise) or {})
    hit = None
    for key, value in override.items():
        if norm(key) == norm(channel + ":" + media):
            hit = value
            break
    if hit:
        return {"enterprise": enterprise, "media": media, "channel": channel,
                "base": channel_brief, "override": hit}, None
    return {"enterprise": enterprise, "media": media, "channel": channel,
            "base": channel_brief, "override": None}, None


def selftest(cfg):
    errors = validate(cfg)
    if errors:
        return errors
    checks = [
        ("示例企业C", "生活好物官（搜狐号）", "pool", "q2", True),
        ("示例企业C", "搜狐健康客户端", "pool", "faq", True),
        ("示例企业C", "中国经济新闻网（经济号）", "selfMedia", "evidence", True),
        ("示例企业A", "列举网(可指定地区)", "pool", None, False),
        ("示例企业F", "中国品牌网", "pool", None, False),
    ]
    for ent, media, channel, topic, has_override in checks:
        brief, err = resolve(cfg, ent, media, channel)
        if err:
            errors.append(err)
            continue
        got = (brief.get("override") or {}).get("topic")
        if topic and got != topic:
            errors.append("%s/%s 应 override topic=%s，实得 %r" % (ent, media, topic, got))
        if bool(brief.get("override")) != has_override:
            errors.append("%s/%s override 状态错误：%r" % (ent, media, brief.get("override")))
    return errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--enterprise")
    ap.add_argument("--media")
    ap.add_argument("--channel", choices=["pool", "selfMedia", "geo", "officialSite", "shunqi"])
    args = ap.parse_args()
    cfg = load()
    if args.selftest:
        errors = selftest(cfg)
        if errors:
            print("FAIL")
            for e in errors:
                print(" -", e)
            return 1
        print(f"PASS content-briefs：{len(cfg['enterprises'])} 家企业×四频道齐备；override 精确命中；普通媒体回退企业默认")
        return 0
    if args.enterprise or args.media or args.channel:
        if not (args.enterprise and args.media and args.channel):
            print("--enterprise/--media/--channel 要一起给")
            return 2
        brief, err = resolve(cfg, args.enterprise, args.media, args.channel)
        if err:
            print(err)
            return 1
        print(json.dumps(brief, ensure_ascii=False, indent=2))
        return 0
    errors = validate(cfg)
    if errors:
        print("FAIL")
        for e in errors:
            print(" -", e)
        return 1
    print("PASS content-briefs.json 结构完整")
    return 0


if __name__ == "__main__":
    sys.exit(main())
