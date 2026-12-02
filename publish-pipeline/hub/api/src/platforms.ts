// 平台目录：key 与旧发布管线 publish-pipeline/platforms/*.v4.js 的 15 个适配器一一对应
// （旧资产盘点 LEG-ADP-001）。这里只登记“可选平台”，不代表任何平台已授权或可发布；
// 登录态与发布能力仍由 Worker 侧受控适配器另行验收。
// 1128 r26：authKind 登记远程登录协助的凭据类型（password=账号密码／sms=手机验证码／qr=扫码）。
// 只登记有实测依据的平台（顺企＝1008b passwordLogin 客户机实测通路）；其余平台逐平台验证后补登记，
// 未登记＝前端不显示远程协助输入框（仍走扫码/人工）。
export interface PlatformCatalogEntry {
  key: string;
  label: string;
  authKind?: 'password' | 'sms' | 'qr';
}

export const PLATFORM_CATALOG: PlatformCatalogEntry[] = [
  { key: 'sohu', label: '搜狐' },
  { key: 'toutiao', label: '头条' },
  { key: 'csdn', label: 'CSDN' },
  { key: 'zhihu', label: '知乎' },
  { key: 'netease', label: '网易号' },
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'bilibili', label: 'B站' },
  { key: 'shunqi', label: '顺企网', authKind: 'password' },
  { key: 'yidian', label: '一点号' },
  { key: 'weibo', label: '微博' },
  { key: 'kuaishou', label: '快手' },
  { key: 'douyin', label: '抖音' },
  { key: 'channels', label: '视频号' },
  { key: 'weixin', label: '微信公众号' },
  { key: 'baijiahao', label: '百家号' },
];

export const PLATFORM_KEYS: ReadonlySet<string> = new Set(PLATFORM_CATALOG.map((entry) => entry.key));

export function platformLabel(key: string): string {
  return PLATFORM_CATALOG.find((entry) => entry.key === key)?.label ?? key;
}