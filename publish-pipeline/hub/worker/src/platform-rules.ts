// 1128 r21：全平台硬线唯一正本（新系统侧）。移植旧中心 md2batch.py / 各平台写法规范 已验证规则，
// 数据驱动、供统一 runner 预检消费——「阅读规则≠执行规则」，硬线进动作点代码。
// 旧适配器 DOM 逻辑不动；本表只描述可机器判定的内容硬线。新增平台＝加一行，不写第二份。
export interface PlatformRule {
  titleMax: number;            // 标题上限（字）
  titleMin?: number;
  bodyMin?: number;            // 正文下限（去空白字）
  bodyMax?: number;
  coverRequired?: boolean;     // 封面必带
  coverPool?: boolean;         // 存在池则必须轮转
  imageMaxBytes?: number;      // 单图上限（共享压缩安全线）
  titlePrice?: RegExp;         // 标题价格类词（仅标题）
  redline?: Array<{ code: string; re: RegExp; note: string }>; // 标题+正文红线
}

// 手机号必须带数字边界：统一社会信用代码数字串会被裸 1[3-9]\d{9} 误判（0924 示例企业D实测）。
const PHONE = { code: 'REDLINE_PHONE', re: /(?<!\d)1[3-9]\d{9}(?!\d)/, note: '手机号（平台原文禁，数字边界防信用代码误判）' };
const CONTACT = { code: 'REDLINE_CONTACT', re: /微信|weixin|wechat|加微|扫码|QQ群|QQ\s*裙/, note: '微信/QQ 联系方式（平台原文禁）' };

export const PLATFORM_RULES: Record<string, PlatformRule> = {
  shunqi: {
    titleMax: 200, bodyMin: 200, bodyMax: 20000, coverRequired: true, coverPool: true,
    titlePrice: /报价|价格|费用|多少钱/,
    redline: [PHONE, CONTACT],
  },
  xiaohongshu: { titleMax: 20, bodyMin: 1, bodyMax: 1000, coverRequired: true, redline: [PHONE, CONTACT, { code: 'REDLINE_LINK', re: /https?:\/\/|www\./, note: '小红书禁任何链接' }] },
  yidian: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT, { code: 'REDLINE_LINK', re: /https?:\/\/|www\./, note: '一点号正文零外链' }] },
  baijiahao: { titleMax: 120, bodyMax: 20000, redline: [PHONE] },
  csdn: { titleMax: 120, bodyMax: 20000, imageMaxBytes: 4.5 * 1024 * 1024, redline: [PHONE, CONTACT] },
  bilibili: { titleMax: 120, bodyMax: 20000, imageMaxBytes: 2 * 1024 * 1024, redline: [PHONE, CONTACT] },
  sohu: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT, { code: 'REDLINE_LINK', re: /https?:\/\/|www\./, note: '搜狐零外链' }] },
  toutiao: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT] },
  zhihu: { titleMax: 120, bodyMax: 20000, redline: [PHONE] },
  netease: { titleMax: 120, bodyMax: 20000, coverRequired: true, redline: [PHONE, CONTACT] },
  weixin: { titleMax: 120, bodyMax: 20000, redline: [PHONE] },
  weibo: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT] },
  douyin: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT] },
  kuaishou: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT] },
  channels: { titleMax: 120, bodyMax: 20000, redline: [PHONE, CONTACT] },
};

export interface PreflightHit { code: string; message: string }

// 统一预检：返回首个命中（不提交），无命中返回 null。顺序＝标题→价格→红线→正文→封面。
export function runPreflight(platform: string, content: { title?: unknown; bodyText?: unknown; images?: unknown }): PreflightHit | null {
  const rule = PLATFORM_RULES[platform];
  if (!rule) return null; // 未登记平台不预检（接入时补表）
  const title = String(content.title ?? '').trim();
  const body = String(content.bodyText ?? '');
  if (!title) return { code: 'TITLE_MISSING', message: `${platform} 标题必填,预检拦截未提交` };
  if (title.length > rule.titleMax) return { code: 'TITLE_TOO_LONG', message: `${platform} 标题超${rule.titleMax}字,预检拦截未提交: 现${title.length}字` };
  if (rule.titlePrice && rule.titlePrice.test(title)) return { code: 'TITLE_PRICE_WORD', message: `${platform} 标题含价格类词(实测退稿),预检拦截未提交` };
  const src = title + '\n' + body;
  for (const r of rule.redline ?? []) if (r.re.test(src)) return { code: r.code, message: `${platform} ${r.note},预检拦截未提交` };
  const plain = body.replace(/\s/g, '').length;
  if (rule.bodyMin !== undefined && plain < rule.bodyMin) return { code: 'CONTENT_TOO_SHORT', message: `${platform} 正文不足${rule.bodyMin}字(平台硬门槛),预检拦截未提交: 现${plain}字` };
  if (rule.coverRequired) {
    const imgs = content.images;
    if (!Array.isArray(imgs) || !imgs.length) return { code: 'COVER_MISSING', message: `${platform} 封面必填,预检拦截未提交` };
  }
  return null;
}