import { computed, reactive, ref, type Ref } from 'vue';
import { api } from '../api';
import { type PlatformEntry } from '../labels';

export interface AuthItem { tenantId: string; tenantName: string; enterprise: string; accountCode: string; platform: string; workerId: string; workerLabel: string; workerState: string; resolved: boolean; lastProbe?: { at: string; ok: boolean; status: string; code: string; message: string } | null }

// 授权中心：逐平台登录态探测＋凭据中转远程登录协助（自 App.vue 搬入，行为不变）。
export function useAuthCenter(platformCatalog: Ref<PlatformEntry[]>) {
// 1128 r22 授权中心：逐平台登录态探测（只读 probe）。未授权时 runner 置前登录窗口留人工扫码，再重新检查。
// 1128 r26c 企业优先：授权上下文来自 /auth-context（企业别名读正本），probe/reauth 用所选企业上下文，不写死企业名。
const authContext = ref<{ tenants: { id: string; display_name: string }[]; items: AuthItem[] }>({ tenants: [], items: [] });
const authTenantId = ref('');
const authTenants = computed(() => authContext.value.tenants);
const authItemsForTenant = computed(() => authContext.value.items.filter((i) => i.tenantId === authTenantId.value));
function authKey(i: AuthItem): string { return `${i.tenantId}:${i.accountCode}:${i.platform}`; }
function authKindOf(p: string): string | undefined { return platformCatalog.value.find((e) => e.key === p)?.authKind; }
const authState = reactive<Record<string, { status: string; note: string; busy: boolean; shot?: string; at?: string }>>({});
function authBadge(key: string): string {
  const s = authState[key]?.status;
  return s === 'ok' ? 'success' : s === 'error' || s === 'reauth' ? 'danger' : s === 'checking' || s === 'unbound' ? 'idle' : 'warning';
}
// 1202 r32 学老授权中心：徽章只放短状态，长说明走描述行；卡片边框/底色随状态；"最后检测"相对时间。
function authBadgeLabel(key: string): string {
  const s = authState[key]?.status;
  return s === 'ok' ? '已授权' : s === 'error' ? '登录态失效' : s === 'reauth' ? '需授权' : s === 'checking' ? '探测中' : s === 'unbound' ? '电脑离线' : '未探测';
}
function authCardClass(key: string): string {
  const s = authState[key]?.status;
  return s === 'ok' ? 'st-ok' : s === 'error' || s === 'reauth' ? 'st-bad' : s === 'checking' ? 'st-wait' : 'st-idle';
}
function authLine(key: string): { text: string; tone: string } {
  const st = authState[key];
  const s = st?.status;
  if (s === 'ok') return { text: '可用 · 最近确认 ' + fmtAt(st?.at), tone: 'ok' };
  if (s === 'error') return { text: '待复核 · ' + String(st?.note ?? '上次检查失败').slice(0, 40) + '（点「检查登录态」刷新）', tone: 'bad' };
  if (s === 'reauth') return { text: '待授权 · 扫码或「远程登录协助」完成后点「检查登录态」复核', tone: 'bad' };
  if (s === 'checking') return { text: '探测中…', tone: 'wait' };
  if (s === 'unbound') return { text: '执行电脑离线（待上线）', tone: 'idle' };
  return { text: '尚未检查（点「检查登录态」）', tone: 'idle' };
}
function fmtAt(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function authAgo(key: string): string {
  const at = authState[key]?.at;
  if (!at) return '从未';
  const ms = Date.now() - new Date(at).getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return '刚刚';
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + ' 分钟前';
  if (ms < 86_400_000) return Math.floor(ms / 3_600_000) + ' 小时前';
  return Math.floor(ms / 86_400_000) + ' 天前';
}
async function probePlatform(item: AuthItem) {
  const key = authKey(item);
  if (item.workerState !== 'ONLINE') { authState[key] = { status: 'unbound', note: '执行电脑离线（待上线）', busy: false }; return; }
  authState[key] = { status: 'checking', note: '探测中…', busy: true };
  try {
    const created = await api<{ id: string }>('/execution-jobs/platform-probe', { method: 'POST', body: JSON.stringify({ targetWorkerId: item.workerId, platform: item.platform, enterprise: item.enterprise, accountCode: item.accountCode }) });
    for (let k = 0; k < 60; k++) {
      await new Promise((r) => setTimeout(r, 2000));
      const detail = await api<{ job: any; lease: any }>(`/execution-jobs/${created.id}`);
      const st = detail.job?.status;
      if (['SUCCEEDED', 'DEAD', 'CANCELLED', 'UNKNOWN'].includes(st)) {
        const lr = detail.lease?.result ?? {};
        if (st === 'SUCCEEDED' && lr.authorized) authState[key] = { status: 'ok', note: '已授权', busy: false, at: new Date().toISOString() };
        else if (lr.keepForHuman || lr.code === 'AUTH_REQUIRED') authState[key] = { status: 'reauth', note: '需授权：画面如下。扫码类直接扫；密码/短信类用「远程登录协助」或在该电脑输入，完成后点「检查登录态」复核', busy: false, shot: lr.authScreenshot, at: new Date().toISOString() };
        else authState[key] = { status: 'error', note: String(detail.job?.last_error || lr.message || st).slice(0, 60), busy: false, at: new Date().toISOString() };
        return;
      }
    }
    authState[key] = { status: 'error', note: '探测超时', busy: false, at: new Date().toISOString() };
  } catch (e) { authState[key] = { status: 'error', note: String((e as Error).message).slice(0, 60), busy: false, at: new Date().toISOString() }; }
}
// 1128 r26 凭据中转·远程登录协助（试点顺企密码类）：凭据一次性内存转发执行电脑，用完即焚，页面不保存。
const reauthForms = reactive<Record<string, { account: string; password: string; open: boolean; busy: boolean; note: string; ok: boolean }>>({});
function reauthForm(key: string) {
  if (!reauthForms[key]) reauthForms[key] = { account: '', password: '', open: false, busy: false, note: '', ok: false };
  return reauthForms[key];
}
function toggleReauthForm(key: string) { const f = reauthForm(key); f.open = !f.open; }
async function submitReauth(item: AuthItem) {
  const key = authKey(item);
  const f = reauthForm(key);
  if (item.workerState !== 'ONLINE') { f.note = '执行电脑离线（待上线）'; f.ok = false; return; }
  if (!f.account.trim() || !f.password) { f.note = '请填写账号与密码'; f.ok = false; return; }
  f.busy = true; f.note = '凭据已加密发送，执行电脑登录中…'; f.ok = false;
  let body = JSON.stringify({ targetWorkerId: item.workerId, platform: item.platform, enterprise: item.enterprise, accountCode: item.accountCode, authKind: 'password', account: f.account.trim(), password: f.password });
  f.account = ''; f.password = '';
  let created: { id: string };
  try { created = await api<{ id: string }>('/execution-jobs/reauth-input', { method: 'POST', body }); }
  catch (e) { f.note = String((e as Error).message).slice(0, 80); f.ok = false; f.busy = false; return; }
  finally { body = ''; }
  try {
    for (let k = 0; k < 90; k++) {
      await new Promise((r) => setTimeout(r, 2000));
      const detail = await api<{ job: any; lease: any; reauthAwaiting?: string }>(`/execution-jobs/${created.id}`);
      const st = detail.job?.status;
      if (['SUCCEEDED', 'DEAD', 'CANCELLED', 'UNKNOWN'].includes(st)) {
        const lr = detail.lease?.result ?? {};
        if (st === 'SUCCEEDED' && lr.authorized) {
          f.note = lr.reauth === 'already-authorized' ? '登录态有效，无需重登' : '远程登录成功，已授权'; f.ok = true;
          authState[key] = { status: 'ok', note: '已授权', busy: false, at: new Date().toISOString() };
        } else if (lr.code === 'NEEDS_HUMAN_AUTH' || lr.code === 'REAUTH_VERIFY_FAILED') {
          f.note = '需人工完成验证（滑块/风控），完成后点「检查登录态」复核'; f.ok = false;
          authState[key] = { status: 'reauth', note: '需人工验证（滑块/风控）：画面如下，请在该电脑或远程桌面完成后点「检查登录态」复核', busy: false, shot: lr.authScreenshot, at: new Date().toISOString() };
        } else {
          f.note = String(detail.job?.last_error || lr.message || st).slice(0, 80); f.ok = false;
          authState[key] = { status: 'error', note: f.note, busy: false, shot: lr.authScreenshot, at: new Date().toISOString() };
        }
        f.busy = false; return;
      }
    }
    f.note = '远程登录超时，请点「检查登录态」复核'; f.ok = false; f.busy = false;
  } catch (e) { f.note = String((e as Error).message).slice(0, 80); f.ok = false; f.busy = false; }
}
  async function loadAuth() {
    const [ctx, catalogPage] = await Promise.all([
      api<{ tenants: { id: string; display_name: string }[]; items: AuthItem[] }>('/auth-context'),
      platformCatalog.value.length ? Promise.resolve({ items: platformCatalog.value }) : api<{ items: PlatformEntry[] }>('/platform-catalog'),
    ]);
    authContext.value = ctx;
    // 刷新后不丢"最后检测"：用服务端最近一次探测 seeding（不覆盖本会话已探的状态）。
    for (const i of ctx.items) {
      const key = authKey(i);
      if (authState[key] || !i.lastProbe) continue;
      const lp = i.lastProbe;
      if (lp.ok) authState[key] = { status: 'ok', note: '已授权', busy: false, at: lp.at };
      else if (lp.code === 'AUTH_REQUIRED' || lp.code === 'NEEDS_HUMAN_AUTH' || lp.code === 'REAUTH_VERIFY_FAILED') authState[key] = { status: 'reauth', note: '需授权', busy: false, at: lp.at };
      else authState[key] = { status: 'error', note: lp.message || '上次检查失败', busy: false, at: lp.at };
    }
    platformCatalog.value = catalogPage.items;
    if (!authTenantId.value || !ctx.tenants.some((t) => t.id === authTenantId.value)) {
      const withItems = ctx.tenants.find((t) => ctx.items.some((i) => i.tenantId === t.id));
      authTenantId.value = (withItems ?? ctx.tenants[0])?.id ?? '';
    }
  }
  return { authContext, authTenantId, authTenants, authItemsForTenant, authKey, authKindOf, authState, authBadge, authBadgeLabel, authCardClass, authLine, authAgo, probePlatform, reauthForms, reauthForm, toggleReauthForm, submitReauth, loadAuth };
}
