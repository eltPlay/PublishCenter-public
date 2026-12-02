// 共享纯格式化／显示名函数（自 App.vue 搬入，零状态依赖，供各视图复用）。
export function date(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { hour12: false });
}
export function stateClass(state: string): string {
  if (state === 'SUCCEEDED' || state === 'done' || state === 'ONLINE') return 'success';
  if (['RETRYABLE_FAILED', 'NEEDS_HUMAN', 'FAILED', 'failed', 'OFFLINE', 'DEGRADED'].includes(state)) return 'danger';
  return 'warning';
}
export function displayState(state: string): string {
  const labels: Record<string, string> = {
    SUCCEEDED: '已成功', FAILED: '失败', RETRYABLE_FAILED: '失败，可重试', NEEDS_HUMAN: '需要人工处理',
    PENDING: '等待执行', RUNNING: '执行中', CANCELED: '已取消', BLOCKED: '已暂停', UNKNOWN: '结果待确认',
    DEAD: '失败（不再重试）', RETRY_WAIT: '等待重试',
    HISTORICAL: '历史记录', SCHEDULED: '已排期', READY: '待执行', done: '已完成', retry: '等待重试',
    blocked: '已暂停', failed: '失败', deleted: '已删除', ONLINE: '在线', OFFLINE: '离线', DEGRADED: '异常',
    RECONCILED: '已核对', LEGACY_UNKNOWN: '结果待确认', NOT_STARTED: '尚未开始', AFTER_SUBMIT: '提交后待核对',
  };
  return labels[state] ?? '状态待确认';
}
export function phaseLabel(phase: string): string {
  return ({ done: '完成', publish: '发布', submit: '提交', claim: '领取任务', complete: '完成', heartbeat: '心跳', scheduled: '已排期' } as Record<string, string>)[phase] ?? '任务更新';
}
export const PLATFORM_LABEL: Record<string, string> = { shunqi: '顺企网', sohu: '搜狐号', toutiao: '头条', csdn: 'CSDN', zhihu: '知乎', netease: '网易号', weixin: '微信公众号', baijiahao: '百家号', xiaohongshu: '小红书', bilibili: 'B站', yidian: '一点号', weibo: '微博', douyin: '抖音', kuaishou: '快手', channels: '视频号' };
export function legacyLabel(capability: string): string | null {
  const m = /^legacy\.([a-z]+)\.(dry_run|publish|fill_only)$/.exec(capability);
  if (!m) return null;
  const name = PLATFORM_LABEL[m[1]] ?? m[1];
  return m[2] === 'dry_run' ? `${name}登录态检查（不发布）` : m[2] === 'fill_only' ? `${name}填表验收（不发布）` : `${name}真实发布`;
}
export function capabilityLabel(capability: string): string {
  if (capability === 'synthetic.echo') return '连通性测试（不发布）';
  if (capability === 'content.validate') return '基础内容检查（不发布）';
  return legacyLabel(capability) ?? '其他受控检查';
}
export function jobTypeLabel(jobType: string): string {
  if (jobType === 'content.validate') return '基础内容检查';
  const l = legacyLabel(jobType);
  if (l) return l.replace('（不发布）', '');
  return '连通性测试';
}
export function environmentLabel(environment: string): string {
  return ({ UNREVIEWED: '待管理员核对', PRODUCTION: '旧生产数据', STAGING: '测试', TEST: '测试' } as Record<string, string>)[environment] ?? '待确认';
}
export function reviewLabel(status: string): string {
  return ({ PENDING: '待核对', NEEDS_MAPPING: '需要补充映射', REVIEWED: '已核对' } as Record<string, string>)[status] ?? '待确认';
}
export function displayValue(value: unknown): string { return typeof value === 'object' ? JSON.stringify(value) : String(value); }
// 账号组/任务分组的人话显示：tenant_a:a2:shunqi→"账号a2 · 顺企网"；*＝默认；synthetic:*＝合成试验。原始值留在 title。
export function groupKeyLabel(groupKey: string): string {
  if (groupKey === '*') return '默认（全部账号组）';
  const m = /^tenant_a:([a-z0-9]+):([a-z]+)$/.exec(groupKey);
  if (m) return '账号' + m[1] + ' · ' + (PLATFORM_LABEL[m[2]] ?? m[2]);
  if (groupKey.startsWith('synthetic:')) return '合成试验（隔离）';
  return groupKey;
}
// 分配规则账号组的平台段显示名（正则与 api/src/app.ts 授权中心同源）：*＝企业默认，synthetic:*＝隔离试验。
export function bindingPlatformLabel(groupKey: string): string {
  if (groupKey === '*') return '默认（全部账号组）';
  const m = /^tenant_a:([a-z0-9]+):([a-z]+)$/.exec(groupKey);
  if (m) return PLATFORM_LABEL[m[2]] ?? m[2];
  if (groupKey.startsWith('synthetic:')) return '合成试验（隔离验收）';
  return groupKey;
}

