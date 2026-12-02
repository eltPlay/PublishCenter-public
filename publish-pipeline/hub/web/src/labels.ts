// 共享平台显示名（单一正本，App 与 composable 共用）。
export function platformLabel(platform: string | null): string {
  if (!platform) return '—';
  const labels: Record<string, string> = {
    csdn: 'CSDN', sohu: '搜狐', shunqi: '顺企网', baijiahao: '百家号', zhihu: '知乎', weixin: '微信公众号',
    toutiao: '今日头条', netease: '网易号', xiaohongshu: '小红书', bilibili: 'B站', yidian: '一点号',
    weibo: '微博', kuaishou: '快手', douyin: '抖音', channels: '视频号',
  };
  return labels[platform] ?? platform;
}

export interface PlatformEntry { key: string; label: string; authKind?: 'password' | 'sms' | 'qr' }

// 平台徽标（色块+字标，作图标用；真实 logo 涉及版权不内置）。
export const PLATFORM_GLYPH: Record<string, { code: string; color: string }> = {
  shunqi: { code: '顺', color: '#D93025' }, sohu: { code: '狐', color: '#F29900' }, toutiao: { code: '头', color: '#D93025' },
  csdn: { code: 'C', color: '#C62828' }, zhihu: { code: '知', color: '#0084FF' }, weixin: { code: '微', color: '#07C160' },
  netease: { code: '网', color: '#E60012' }, baijiahao: { code: '百', color: '#2932E1' }, xiaohongshu: { code: '红', color: '#FF2442' },
  bilibili: { code: 'B', color: '#FB7299' }, yidian: { code: '一', color: '#F04142' }, weibo: { code: '微', color: '#E6162D' },
  douyin: { code: '抖', color: '#161823' }, kuaishou: { code: '快', color: '#FF4906' }, channels: { code: '视', color: '#07C160' },
};
export function platformGlyph(p: string): { code: string; color: string } {
  return PLATFORM_GLYPH[p] ?? { code: (p || '?').slice(0, 1).toUpperCase(), color: '#7A8CA0' };
}
