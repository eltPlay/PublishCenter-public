<script setup lang="ts">
import { iconPaths, type IconName } from './icons';
import type { Role, User, Tenant, ManagedUser, Membership, Job, Intent, Attempt, Delivery, Worker, Overview, Page, Health, Reconciliation, AuditItem, ExecutionJob, WorkerBinding, AccountGroup, ContentAsset } from './types';
import { computed, onMounted, reactive, ref } from 'vue';
import { api, ApiError } from './api';
import { platformLabel, platformGlyph, type PlatformEntry } from './labels';
import { date, stateClass, displayState, phaseLabel, legacyLabel, capabilityLabel, jobTypeLabel, environmentLabel, reviewLabel, displayValue, bindingPlatformLabel, groupKeyLabel } from './format';
import { useRiskTickets } from './composables/useRiskTickets';
import { useRemoteViewer } from './composables/useRemoteViewer';
import { useAuthCenter, type AuthItem } from './composables/useAuthCenter';
import { useUiFeedback } from './composables/useUiFeedback';
import { useContentAssets } from './composables/useContentAssets';
import { useWorkers } from './composables/useWorkers';
import { usePublish } from './composables/usePublish';
import { useOverview } from './composables/useOverview';
import { useAudit } from './composables/useAudit';
import { useReconciliation } from './composables/useReconciliation';
import { useUsers } from './composables/useUsers';
import { useCustomers } from './composables/useCustomers';

const { riskTickets, riskBusy, riskFlash, loadRisk, resolveRisk } = useRiskTickets();
const { remoteSession, remoteFrame, remoteStatus, remoteNote, remoteCanvasRef, openRemote, stopRemote, remoteMouse, remoteMove, remoteWheel, remoteKey, focusRemoteCanvas, remoteFiles, remoteFilesPath, remoteFilesOpen, remoteTransfers, remoteCopyFromRemote, remoteSendText, remoteOpenFiles, remoteListDir, remotePullFile, remoteCaps, remoteSyncOn, remoteToggleSync, remoteClipboardPending, remoteCopyPending, remoteTextOpen, remoteTextDraft, remoteSendDraft, remoteRoots, remoteFilesLoading, remoteFilesError, remoteRetryFiles, remoteSelectRoot, remoteActiveRoot, remoteFilesRel, remoteFilesUp, remoteFilesParent, joinRemote, fmtSize, fmtTime, remoteUploadFiles } = useRemoteViewer();
const rtFileInput = ref<HTMLInputElement | null>(null);
// 1202 r33：同 worker 跨租户＝多客户同 OS ⇒ 剪贴板降 browser 级防串；单客户保留 OS 级无缝。
function remoteScopeFor(workerId: string): 'os' | 'browser' { const tenants = new Set(authContext.value.items.filter((i) => i.workerId === workerId).map((i) => i.tenantId)); return tenants.size > 1 ? 'browser' : 'os'; }

type View = 'overview' | 'tenants' | 'assets' | 'jobs' | 'users' | 'workers' | 'auth' | 'risk' | 'reconciliation' | 'audit' | 'help';
const user = ref<User | null>(null);
const storage = ref<'unknown' | 'file' | 'postgresql'>('unknown');
const view = ref<View>('overview');
const { loading, error, success, handleError } = useUiFeedback(() => { user.value = null; });
const loginForm = reactive({ login: '', password: '' });
const passwordForm = reactive({ currentPassword: '', newPassword: '', confirmation: '' });
const tenants = ref<Tenant[]>([]);
const users = ref<ManagedUser[]>([]);
const { overview, importRequired, overviewJobs, loadOverviewView } = useOverview({ loadQueueStats });
const { audits, auditTotal, loadAuditView } = useAudit();
const { reconciliation, reconImportRequired, loadReconView } = useReconciliation();
const { userForm, resetTargetId, resetPassword, createUser, disableUser, resetUserPassword, loadUsers } = useUsers({ feedback: { loading, error, success, handleError }, users });
const executionJobs = ref<ExecutionJob[]>([]);
const queueStats = ref<{ pending: number; active: number; dead: number; succeeded: number; total: number; successRate: number | null } | null>(null);
const jobDetailOpen = ref<{ job: any; events: any[]; lease: any } | null>(null);
const glossaryOpen = ref(false);
const platformCatalog = ref<PlatformEntry[]>([]);
const { authContext, authTenantId, authTenants, authItemsForTenant, authKey, authKindOf, authState, authBadge, authBadgeLabel, authCardClass, authLine, authAgo, probePlatform, reauthForms, reauthForm, toggleReauthForm, submitReauth, loadAuth } = useAuthCenter(platformCatalog);

const healthFlags = ref<{ production_publishing: boolean; dry_run_only: boolean } | null>(null);

const isAdmin = computed(() => user.value?.role === 'ADMIN');
const greeting = computed(() => { const h = new Date().getHours(); return h < 6 ? '夜深了' : h < 12 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好'; });
const isMember = computed(() => user.value?.role === 'MEMBER');
const canAudit = computed(() => isAdmin.value && storage.value === 'postgresql');
const canManageCustomers = computed(() => storage.value === 'postgresql' && (isAdmin.value || isMember.value));
const canManageAssets = computed(() => canManageCustomers.value);
const { assets, assetTotal, selectedAsset, pasteForm, uploadForm, uploadInputKey, revisionForm, showArchived, assetTypeFilter, assetSourceFilter, deleteConfirmTitle, showDeletePanel, legacyRoots, legacySubdirs, legacyIndexForm, legacyIndexResult, revisionFileForm, revisionFileInputKey, selectedGateReport, assetContentPreview, loadAssets, openAsset, createPasteAsset, selectUploadFile, createUploadAsset, validateAsset, saveRevision, archiveAsset, restoreAsset, isDocx, assetTypeLabel, assetFileUrl, canDeleteAsset, deleteAsset, selectRevisionFile, uploadFileRevision, runLegacyIndex, revisionGateStatus, revisionGateClass, assetSource, assetGateStatus, assetGateClass, loadLegacySubdirs, loadAssetsView } = useContentAssets({ feedback: { loading, error, success, handleError }, tenants, isAdmin, canManageAssets, user });
const { workers, visibleWorkers, showTestWorkers, capExpanded, toggleCap, workerBindings, bindingsByWorker, workerDetailOpen, toggleWorkerDetail, bindingResult, bindingForm, syntheticResult, syntheticForm, shunqiForm, shunqiResult, shunqiAssets, shunqiWorkers, bindingWorkers, bindingCapabilityOptions, eligibleWorkers, shunqiCapability, eligibleShunqiWorkers, onBindingWorkerChange, refreshBindings, assignShunqi, saveBinding, disableBinding, assignSynthetic, loadWorkersView } = useWorkers({ feedback: { loading, error, success, handleError }, tenants, platformCatalog, executionJobs, isAdmin, loadQueueStats });
const { publishDialogOpen, pubForm, pubAssets, pubAssetQuery, pubPreview, pubAssetsFiltered, pubTenants, pubPlatformItems, pubPlatforms, pubAccounts, pubItem, pubAssetsForTenant, pubCanSubmit, pubSubmitLabel, pubStep, pubStepValid, pubNext, pubPrev, startNewPublish, submitPublish, jobs, jobTotal, jobStatus, intents, attempts, deliveries, deliveryTotal, intentFor, loadJobsView } = usePublish({ feedback: { loading, error, success, handleError }, authContext, platformCatalog, workers, shunqiWorkers, shunqiForm, shunqiResult, assignShunqi, selectView });
const { memberships, accountGroups, accountGroupCustomerId, editingGroupId, agForm, customerForm, editingCustomerId, customerNameDraft, membershipCustomerId, grantUserId, activeMembers, selectedCustomer, selectedAccountGroupCustomer, eligibleGrantMembers, createCustomer, startRename, saveCustomerName, manageAccountGroups, startEditGroup, toggleAgPlatform, platformLabels, submitAccountGroup, archiveAccountGroup, manageMemberships, grantMembership, revokeMembership, archiveCustomer } = useCustomers({ feedback: { loading, error, success, handleError }, tenants, users, platformCatalog, loadTenants });
const titles: Record<View, string> = {
  overview: '工作首页', tenants: '客户与账号', assets: '内容资产', jobs: '发布管理',
  users: '用户与权限', workers: '执行电脑', auth: '授权中心', risk: '风控待办', reconciliation: '旧数据导入', audit: '操作日志', help: '帮助·术语',
};
const descriptions: Record<View, string> = {
  overview: '查看自己权限范围内的客户、最近任务和异常提醒。',
  tenants: '新增企业客户，查看客户资料；管理员可授权同事查看客户资料。',
  assets: '上传文档、DOCX 与图片，或粘贴正文；保留版本与哈希。文本由执行电脑做不发布的基础检查，图片做服务端基础检查。',
  jobs: '查看发布任务进度、执行记录与发布链接／访客检查。历史记录不会自动重新执行。',
  users: '创建一人一号的同事账号，停用账号或重置临时密码。',
  workers: '查看执行电脑在线状态，保存客户与账号组的分配规则。',
  auth: '先选企业客户，再看该企业已绑定平台的登录态；扫码类远程扫，密码类可用远程登录协助（试点顺企网）。',
  risk: '执行电脑遇到滑块/扫码/掉线时自动建单，按客户归属分派给负责同事；处理完点「我已处理」触发复核。',
  reconciliation: '盘点旧数据并核对导入数量与来源文件，不会直接导入生产库。',
  audit: '查看用户、客户、任务和系统操作记录。',
  help: '白话解释各栏目与术语，新手先看这里。',
};
const navs: { id: View; label: string; icon: IconName; adminOnly?: boolean; databaseOnly?: boolean; auditOnly?: boolean }[] = [
  { id: 'overview', label: '工作首页', icon: 'overview' },
  { id: 'tenants', label: '客户与账号', icon: 'building' },
  { id: 'assets', label: '内容资产', icon: 'package' },
  { id: 'auth', label: '授权中心', icon: 'auth', adminOnly: true },
  { id: 'risk', label: '风控待办', icon: 'risk', databaseOnly: true },
  { id: 'jobs', label: '发布管理', icon: 'briefcase' },
  { id: 'workers', label: '执行电脑', icon: 'server' },
  { id: 'users', label: '用户与权限', icon: 'shield', adminOnly: true, databaseOnly: true },
  { id: 'reconciliation', label: '旧数据导入', icon: 'reconcile', adminOnly: true },
  { id: 'audit', label: '操作日志', icon: 'layers', auditOnly: true },
  { id: 'help', label: '帮助', icon: 'overview' },
];
const visibleNavs = computed(() => navs.filter((nav) => (
  (!nav.adminOnly || isAdmin.value)
  && (!nav.databaseOnly || storage.value === 'postgresql')
  && (!nav.auditOnly || canAudit.value)
)));

async function loadTenants() {
  if (isAdmin.value && storage.value === 'postgresql') {
    const [tenantPage, userPage] = await Promise.all([
      api<{ items: Tenant[] }>('/tenants'), api<{ items: ManagedUser[] }>('/users'),
    ]);
    tenants.value = tenantPage.items;
    users.value = userPage.items;
  } else {
    tenants.value = (await api<{ items: Tenant[] }>('/tenants')).items;
  }
}

async function loadCurrent() {
  if (!user.value || user.value.must_change_password) return;
  loading.value = true;
  error.value = '';
  success.value = '';
  try {
    if (view.value === 'overview') await loadOverviewView();
        if (view.value === 'tenants') await loadTenants();
    if (view.value === 'assets') await loadAssetsView();
        if (view.value === 'jobs') await loadJobsView();
        if (view.value === 'auth') await loadAuth();
        if (view.value === 'users') await loadUsers();
    if (view.value === 'workers') {
      const [workerPage, tenantPage, shunqiWorkerPage, catalogPage] = await Promise.all([
        isAdmin.value ? api<{ items: Worker[] }>('/workers') : Promise.resolve({ items: [] as Worker[] }),
        api<{ items: Tenant[] }>('/tenants'),
        api<{ items: Worker[] }>('/shunqi-eligible-workers'),
        platformCatalog.value.length ? Promise.resolve({ items: platformCatalog.value }) : api<{ items: PlatformEntry[] }>('/platform-catalog'),
      ]);
      workers.value = workerPage.items;
      tenants.value = tenantPage.items;
      shunqiWorkers.value = shunqiWorkerPage.items;
      platformCatalog.value = catalogPage.items;
      const executionPage = await api<{ items: ExecutionJob[] }>('/execution-jobs?limit=20');
      executionJobs.value = executionPage.items;
      await loadQueueStats();
      if (isAdmin.value) {
        workerBindings.value = (await api<{ items: WorkerBinding[] }>('/worker-bindings')).items;
      } else {
        workerBindings.value = [];
      }
      try {
        const assetPage = await api<Page<ContentAsset>>('/content-assets?limit=100');
        shunqiAssets.value = assetPage.items
          .filter((item) => item.tenant_id === 'tenant-tenant_a-network' && item.status === 'ACTIVE' && item.asset_type !== 'IMAGE')
          .map((item) => ({ id: item.id, title: item.title }));
      } catch {
        shunqiAssets.value = [];
      }
    }
    if (view.value === 'risk' || view.value === 'overview') await loadRisk();
    if (view.value === 'reconciliation') await loadReconView();
        if (view.value === 'audit') {
      const result = await api<Page<AuditItem>>('/audit-logs?limit=100');
      audits.value = result.items;
      auditTotal.value = result.total;
    }
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function restore() {
  try {
    user.value = (await api<{ user: User }>('/auth/me')).user;
    await loadCurrent();
  } catch {
    user.value = null;
  }
}

async function login() {
  loading.value = true;
  error.value = '';
  try {
    user.value = (await api<{ user: User }>('/auth/login', { method: 'POST', body: JSON.stringify(loginForm) })).user;
    loginForm.password = '';
    view.value = 'overview';
    await loadCurrent();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function changePassword() {
  error.value = '';
  if (passwordForm.newPassword !== passwordForm.confirmation) {
    error.value = '两次输入的新密码不一致';
    return;
  }
  loading.value = true;
  try {
    const result = await api<{ user: User }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: passwordForm.currentPassword, newPassword: passwordForm.newPassword }),
    });
    user.value = result.user;
    passwordForm.currentPassword = '';
    passwordForm.newPassword = '';
    passwordForm.confirmation = '';
    view.value = 'overview';
    await loadCurrent();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

// 1128 r27 新建发布任务：企业→平台→内容 引导弹窗（替代旧的跳转执行电脑页）。
async function loadQueueStats() {
  try { queueStats.value = (await api<{ stats: any }>('/execution-jobs/stats')).stats; } catch { queueStats.value = null; }
}
async function openJob(job: any) {
  try { jobDetailOpen.value = await api<{ job: any; events: any[]; lease: any }>(`/execution-jobs/${job.id}`); } catch { jobDetailOpen.value = null; }
}
function closeJob() { jobDetailOpen.value = null; }
async function requeueJob() {
  if (!jobDetailOpen.value) return;
  const id = jobDetailOpen.value.job.id;
  await api(`/execution-jobs/${id}/requeue`, { method: 'POST' });
  jobDetailOpen.value = await api<{ job: any; events: any[]; lease: any }>(`/execution-jobs/${id}`);
  await refreshExecutionJobs();
  await loadQueueStats();
}
async function refreshExecutionJobs() {
  loading.value = true;
  try {
    executionJobs.value = (await api<{ items: ExecutionJob[] }>('/execution-jobs?limit=20')).items;
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

function targetWorkerLabel(job: ExecutionJob): string {
  return job.worker_label || workers.value.find((worker) => worker.id === job.target_worker_id)?.label || '未分配';
}

async function logout() {
  await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
  user.value = null;
  loginForm.password = '';
  overview.value = null;
  users.value = [];
  tenants.value = [];
  memberships.value = [];
  accountGroupCustomerId.value = '';
  accountGroups.value = [];
  editingGroupId.value = '';
  assets.value = [];
  selectedAsset.value = null;
  view.value = 'overview';
}

function selectView(next: View) {
  view.value = next;
  membershipCustomerId.value = '';
  accountGroupCustomerId.value = '';
  editingGroupId.value = '';
  editingCustomerId.value = '';
  if (next !== 'assets') selectedAsset.value = null;
  void loadCurrent();
}

function navigateTabs(event: KeyboardEvent, index: number) {
  let next = index;
  if (event.key === 'ArrowRight') next = (index + 1) % visibleNavs.value.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + visibleNavs.value.length) % visibleNavs.value.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = visibleNavs.value.length - 1;
  else return;
  event.preventDefault();
  const buttons = (event.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
  buttons?.[next]?.focus();
  buttons?.[next]?.click();
}

function roleLabel(role: Role): string { return role === 'ADMIN' ? '管理员' : role === 'MEMBER' ? '普通用户（同事）' : '历史只读账号'; }
onMounted(async () => {
  const health = await api<Health>('/health').catch(() => null);
  storage.value = health?.storage ?? 'unknown';
  healthFlags.value = { production_publishing: health?.production_publishing === true, dry_run_only: health?.dry_run_only === true };
  await restore();
});
</script>

<template>
  <div v-if="!user" class="login-page">
    <form class="login-card" @submit.prevent="login">
      <div class="login-brand"><span class="brand-emblem brand-emblem-large" aria-hidden="true"><img class="brand-image" src="/hub-icon.png" alt="" /></span><span>PublishCenter <b>Hub</b></span></div>
      <p class="eyebrow">CENTRALIZED PUBLISHING</p>
      <h1>欢迎回到发布中心</h1>
      <p class="login-intro">管理自己的企业客户，查看发布任务与结果。</p>
      <div v-if="error" class="notice error" role="alert">{{ error }}</div>
      <div class="field"><label for="login">登录名</label><input id="login" v-model="loginForm.login" autocomplete="username" placeholder="请输入登录名" required minlength="3" /></div>
      <div class="field"><label for="password">密码</label><input id="password" v-model="loginForm.password" type="password" autocomplete="current-password" placeholder="请输入密码" required /></div>
      <button class="primary login-submit" :disabled="loading"><span>{{ loading ? '正在安全登录…' : '登录发布中心' }}</span><svg v-if="!loading" class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.arrow" :key="index" :d="path" /></svg></button>
      <div class="login-note"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.lock" :key="index" :d="path" /></svg><span>一人一号，客户数据按权限隔离。支持 Markdown／文本上传与粘贴；扫码授权、草稿保存和真实发布尚未开放。</span></div>
    </form>
    <p class="login-footer">PublishCenter Hub · 内网管理工作台</p>
  </div>

  <div v-else-if="user.must_change_password" class="login-page">
    <form class="login-card" @submit.prevent="changePassword">
      <div class="login-brand"><span class="brand-emblem brand-emblem-large" aria-hidden="true"><img class="brand-image" src="/hub-icon.png" alt="" /></span><span>PublishCenter <b>Hub</b></span></div>
      <p class="eyebrow">ACCOUNT SECURITY</p>
      <h1>请先设置自己的密码</h1>
      <p class="login-intro">首次登录或管理员重置密码后，必须修改临时密码才能进入工作台。</p>
      <div v-if="error" class="notice error" role="alert">{{ error }}</div>
      <div class="field"><label for="current-password">当前临时密码</label><input id="current-password" v-model="passwordForm.currentPassword" type="password" autocomplete="current-password" required /></div>
      <div class="field"><label for="new-password">新密码（至少 12 位）</label><input id="new-password" v-model="passwordForm.newPassword" type="password" autocomplete="new-password" minlength="12" required /></div>
      <div class="field"><label for="confirm-password">再次输入新密码</label><input id="confirm-password" v-model="passwordForm.confirmation" type="password" autocomplete="new-password" minlength="12" required /></div>
      <button class="primary login-submit" :disabled="loading">{{ loading ? '正在保存…' : '保存新密码并进入' }}</button>
      <button class="ghost login-submit" type="button" @click="logout">退出登录</button>
    </form>
  </div>

  <div v-else class="shell">
    <aside class="side">
      <a class="brand" href="#workspace" aria-label="发布中心 主内容"><span class="brand-emblem" aria-hidden="true"><img class="brand-image" src="/hub-icon.png" alt="" /></span><span class="brand-copy"><strong>发布中心</strong><small>示例企业A · 发布工作台</small></span></a>
      <nav class="nav" aria-label="工作台栏目" role="tablist">
        <button v-for="(nav, index) in visibleNavs" :id="`tab-${nav.id}`" :key="nav.id" role="tab" :aria-selected="view === nav.id" :tabindex="view === nav.id ? 0 : -1" aria-controls="workspace-panel" :class="{ active: view === nav.id }" @click="selectView(nav.id)" @keydown="navigateTabs($event, index)"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, pathIndex) in iconPaths[nav.icon]" :key="pathIndex" :d="path" /></svg><span>{{ nav.label }}</span><span v-if="nav.id === 'risk' && riskTickets.length" class="nav-badge">{{ riskTickets.length }}</span></button>
      </nav>
      <div class="side-foot">
        <div class="userchip"><span class="user-avatar" aria-hidden="true">{{ user.display_name.slice(0, 1).toUpperCase() }}</span><span class="user-meta"><span class="uname" :title="user.display_name">{{ user.display_name }}</span><span class="badge role-badge">{{ roleLabel(user.role) }}</span></span><button class="icon-button" title="退出登录" aria-label="退出登录" @click="logout"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.logout" :key="index" :d="path" /></svg></button></div>
        <div class="ver"><span class="num">v0.1.0</span><span class="connection" :class="{ online: storage !== 'unknown' }"><i aria-hidden="true"></i>{{ storage === 'unknown' ? '正在连接' : '已连接' }}</span></div>
      </div>
    </aside>
    <div class="main">
    <main id="workspace">
      <div id="workspace-panel" role="tabpanel" :aria-labelledby="`tab-${view}`" class="page-title">
        <div><p class="eyebrow">发布中心 / {{ isAdmin ? '管理工作区' : '我的工作区' }}</p><h1>{{ titles[view] }}</h1><p class="page-description">{{ descriptions[view] }}</p></div>
        <div class="page-actions"><span class="scope-chip"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.shield" :key="index" :d="path" /></svg>{{ isAdmin ? '全部客户范围' : '我的客户范围' }}</span><button v-if="['overview', 'jobs', 'assets'].includes(view)" class="primary" @click="startNewPublish">＋ 新建发布任务</button><button class="refresh" :disabled="loading" @click="loadCurrent"><svg class="icon" :class="{ spinning: loading }" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.refresh" :key="index" :d="path" /></svg>{{ loading ? '读取中…' : '刷新数据' }}</button></div>
      </div>
      <div v-if="error" class="notice error" role="alert">{{ error }}</div>
      <div v-if="success" class="success-note" role="status">{{ success }}</div>
      <section v-if="importRequired && !loading && (view === 'overview' || view === 'reconciliation')" class="import-notice" role="status">
        <div><div class="tt">历史数据待导入评审</div><div class="ds">旧系统客户与任务需管理员评审导入后才会显示；当前统计不含历史数据，不影响新任务与内容资产。</div></div>
        <div class="acts"><button v-if="isAdmin" class="primary" @click="selectView('reconciliation')">查看导入状态</button><button class="ghost" @click="loadCurrent">刷新</button></div>
      </section>
      <div class="notice"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(path, index) in iconPaths.shield" :key="index" :d="path" /></svg><span>{{ isAdmin ? '真实发布与草稿保存继续关闭。授权同事不等于平台登录授权，任何旧数据导入都需另行评审。' : '你只能查看自己创建或管理员分配的客户。基础内容检查不代表可发布；平台扫码授权和真实发布尚未开放。' }}</span></div>
      <div v-if="loading && view === 'overview' && !overview && !importRequired" class="skeleton-wrap" aria-label="正在读取工作首页"><div class="sk sk-line" style="width:220px"></div><div class="sk-cards"><div class="sk sk-card"></div><div class="sk sk-card"></div><div class="sk sk-card"></div><div class="sk sk-card"></div></div><div class="sk sk-line" style="width:100%;height:120px;margin-top:18px"></div></div>
      <div v-if="loading && view !== 'overview'" class="loading" role="status"><span class="loading-dot" aria-hidden="true"></span>正在读取权限范围内的数据…</div>

      <template v-if="view === 'overview' && overview">
        <div class="home-greet"><h2>{{ greeting }}，{{ user.display_name }}。</h2><p>内容登记后可先做不发布的基础检查，真实发布始终需要人工确认。</p></div>
        <section class="statusbar" aria-label="系统状态">
          <span class="st"><span class="dot" :style="{ background: healthFlags?.production_publishing ? '#0E7C4A' : '#B58A2E' }"></span><b>真实发布</b>{{ healthFlags?.production_publishing ? '开放' : '关闭 · 仅演练' }}</span>
          <span class="st"><span class="dot" :style="{ background: (overview.workers.total ?? 0) > 0 ? '#0E7C4A' : '#B58A2E' }"></span><b>执行电脑</b>{{ overview.workers.total ?? 0 }} 台在线</span>
          <span class="st"><span class="dot" style="background:#7A8CA0"></span><b>内容检查</b>随 Worker 能力更新</span>
        </section>
        <section class="cards" aria-label="关键指标">
          <button type="button" class="card card-teal card-button" @click="selectView('tenants')"><span class="drill">↗</span><div class="card-heading"><div class="label">{{ isAdmin ? '全部企业客户' : '我的企业客户' }}</div><span class="metric-icon"><svg class="icon" viewBox="0 0 24 24" fill="none"><path v-for="(path, index) in iconPaths.building" :key="index" :d="path" /></svg></span></div><div class="value">{{ overview.tenants.total }}</div><div class="hint"><b>{{ overview.tenants.unreviewed }}</b> 个待核对</div></button>
          <button type="button" class="card card-blue card-button" @click="selectView('jobs')"><span class="drill">↗</span><div class="card-heading"><div class="label">发布任务</div><span class="metric-icon"><svg class="icon" viewBox="0 0 24 24" fill="none"><path v-for="(path, index) in iconPaths.briefcase" :key="index" :d="path" /></svg></span></div><div class="value">{{ overview.jobs.total }}</div><div class="hint">历史任务不会自动重新执行</div></button>
          <button type="button" class="card card-amber card-button" @click="selectView('jobs')"><span class="drill">↗</span><div class="card-heading"><div class="label">发布结果</div><span class="metric-icon"><svg class="icon" viewBox="0 0 24 24" fill="none"><path v-for="(path, index) in iconPaths.package" :key="index" :d="path" /></svg></span></div><div class="value">{{ overview.deliveries.total }}</div><div class="hint">{{ overview.deliveries.visitor_recheck_pending }} 条待访客机复核</div></button>
          <button type="button" class="card card-cyan card-button" @click="selectView('workers')"><span v-if="isAdmin" class="drill">↗</span><div class="card-heading"><div class="label">{{ isAdmin ? '执行电脑' : '真实发布' }}</div><span class="metric-icon"><svg class="icon" viewBox="0 0 24 24" fill="none"><path v-for="(path, index) in iconPaths.server" :key="index" :d="path" /></svg></span></div><div class="value">{{ isAdmin ? overview.workers.total ?? '—' : '—' }}</div><div class="hint">{{ isAdmin ? '在线状态来自执行电脑心跳' : '自助发布入口（须确认）' }}</div></button>
        </section>
        <section class="quick" aria-label="快捷入口">
          <button class="qk" @click="startNewPublish"><span class="mi mi-teal"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.arrow" :key="i" :d="p" /></svg></span>新建发布任务</button>
          <button class="qk" @click="selectView('assets')"><span class="mi mi-blue"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.package" :key="i" :d="p" /></svg></span>登记内容资产</button>
          <button class="qk" @click="selectView('jobs')"><span class="mi mi-idle"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.activity" :key="i" :d="p" /></svg></span>查看执行记录</button>
          <button class="qk" @click="selectView('workers')"><span class="mi mi-ok"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.server" :key="i" :d="p" /></svg></span>管理执行电脑</button>
        </section>
        <section class="panel"><h2>任务状态分布</h2><div class="table-wrap"><table><thead><tr><th>状态</th><th>数量</th></tr></thead><tbody><tr v-for="(count, state) in overview.jobs.by_state" :key="state"><td><span class="badge" :class="stateClass(state)">{{ displayState(state) }}</span></td><td>{{ count }}</td></tr></tbody></table></div><div v-if="!Object.keys(overview.jobs.by_state).length" class="empty"><svg class="empty-art" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 11.3 20.6 3.9l-4.3 16.2-4.5-6.2-2.9 3-.3-4.6z"/><path d="m11.8 13.9 8.8-10"/></svg>当前没有任务记录<br /><button class="ghost" style="margin-top:10px" @click="selectView('jobs')">查看发布任务</button></div></section>
        <section class="panel"><h2>最近任务动态 · 数据副本生成于 {{ date(overview.generated_at) }}</h2><div class="table-wrap"><table><thead><tr><th>时间</th><th>阶段</th><th>状态</th><th>平台</th></tr></thead><tbody><tr v-for="event in overview.recent_events" :key="event.id"><td>{{ date(event.occurred_at) }}</td><td>{{ phaseLabel(event.phase) }}</td><td>{{ displayState(event.status) }}</td><td>{{ platformLabel(event.platform) }}</td></tr></tbody></table></div><div v-if="!overview.recent_events.length" class="empty"><svg class="empty-art" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 11.3 20.6 3.9l-4.3 16.2-4.5-6.2-2.9 3-.3-4.6z"/><path d="m11.8 13.9 8.8-10"/></svg>当前没有任务动态<br /><button class="ghost" style="margin-top:10px" @click="selectView('jobs')">查看发布任务</button></div></section>
      </template>

      <template v-if="view === 'overview' && importRequired">
        <div class="home-greet"><h2>{{ greeting }}，{{ user.display_name }}。</h2><p>内容登记后可先做不发布的基础检查，真实发布始终需要人工确认。历史客户与任务待导入评审后显示完整指标卡。</p></div>
        <section class="quick" aria-label="快捷入口">
          <button class="qk" @click="startNewPublish"><span class="mi mi-teal"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.arrow" :key="i" :d="p" /></svg></span>新建发布任务</button>
          <button class="qk" @click="selectView('assets')"><span class="mi mi-blue"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.package" :key="i" :d="p" /></svg></span>登记内容资产</button>
          <button class="qk" @click="selectView('jobs')"><span class="mi mi-idle"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.activity" :key="i" :d="p" /></svg></span>查看执行记录</button>
          <button class="qk" @click="selectView('workers')"><span class="mi mi-ok"><svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path v-for="(p, i) in iconPaths.server" :key="i" :d="p" /></svg></span>管理执行电脑</button>
        </section>
        <div v-if="queueStats" class="kpi-strip" aria-label="队列概览"><div class="kpi"><span class="kpi-label">待执行</span><span class="kpi-value">{{ queueStats.pending }}</span></div><div class="kpi"><span class="kpi-label">进行中</span><span class="kpi-value">{{ queueStats.active }}</span></div><div class="kpi kpi-primary" :class="{ 'kpi-alert': queueStats.dead > 0 }"><span class="kpi-label">失败待处理</span><span class="kpi-value">{{ queueStats.dead }}</span></div><div class="kpi"><span class="kpi-label">成功率</span><span class="kpi-value">{{ queueStats.successRate === null ? '—' : queueStats.successRate + '%' }}</span></div></div><section class="panel"><h2>受控任务最近动态</h2><div class="panel-intro">历史数据待导入评审；以下为新中心已登记的新受控任务（连通性测试／登录态检查／基础内容检查），不含旧系统历史任务。</div><div class="table-wrap"><table><thead><tr><th>时间</th><th>类型</th><th>账号组</th><th>目标电脑</th><th>状态</th></tr></thead><tbody><tr v-for="job in overviewJobs" :key="job.id" class="row-link" @click="openJob(job)"><td>{{ date(job.created_at) }}</td><td class="title">{{ jobTypeLabel(job.job_type) }}</td><td :title="job.group_key">{{ groupKeyLabel(job.group_key) }}</td><td>{{ job.worker_label ?? '—' }}</td><td><span class="badge" :class="stateClass(job.status)" :title="job.status">{{ displayState(job.status) }}</span></td></tr></tbody></table></div><div v-if="!overviewJobs.length" class="empty"><svg class="empty-art" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 11.3 20.6 3.9l-4.3 16.2-4.5-6.2-2.9 3-.3-4.6z"/><path d="m11.8 13.9 8.8-10"/></svg>还没有受控任务<br /><button class="ghost" style="margin-top:10px" @click="selectView('jobs')">查看发布任务</button></div></section>
      </template>

      <template v-if="view === 'tenants'">
        <section v-if="canManageCustomers" class="panel"><h2>新增企业客户</h2><div class="panel-intro">新建客户默认只有创建者和管理员可见。这里只登记客户资料，不填写平台密码，也不代表平台账号已授权。</div><form class="assignment-form" @submit.prevent="createCustomer"><div class="field"><label for="customer-name">企业客户名称</label><input id="customer-name" v-model="customerForm.displayName" maxlength="120" placeholder="例如：某某科技有限公司" required /></div><button class="assign-button" :disabled="loading || !customerForm.displayName.trim()">新增客户</button></form></section>
        <section v-if="editingCustomerId" class="panel"><h2>修改客户名称</h2><form class="assignment-form" @submit.prevent="saveCustomerName"><div class="field"><label for="customer-name-edit">客户名称</label><input id="customer-name-edit" v-model="customerNameDraft" maxlength="120" required /></div><button class="assign-button" :disabled="loading">保存名称</button><button class="ghost" type="button" @click="editingCustomerId = ''">取消</button></form></section>
        <section class="panel"><h2>我可查看的企业客户</h2><div class="table-wrap"><table><thead><tr><th>客户名称</th><th>来源</th><th>创建者</th><th>资料状态</th><th>状态</th><th v-if="isAdmin">客户编号</th><th>操作</th></tr></thead><tbody><tr v-for="tenant in tenants" :key="tenant.id"><td class="title">{{ tenant.display_name }}</td><td>{{ tenant.customer_source === 'NEW' ? '工作台新建' : '旧系统导入' }}</td><td>{{ tenant.owner_display_name ?? '旧系统待分配' }}</td><td><span class="badge warning">{{ environmentLabel(tenant.environment) }} · {{ reviewLabel(tenant.review_status) }}</span></td><td><span class="badge" :class="tenant.customer_status === 'ACTIVE' ? 'success' : 'danger'">{{ tenant.customer_status === 'ACTIVE' ? '使用中' : '已归档' }}</span></td><td v-if="isAdmin" class="mono">{{ tenant.id }}</td><td><div class="row-actions"><button v-if="canManageCustomers && tenant.customer_status === 'ACTIVE'" class="ghost" @click="startRename(tenant)">修改名称</button><button v-if="isAdmin" class="ghost" @click="manageMemberships(tenant)">授权同事</button><button v-if="canManageCustomers" class="ghost" @click="manageAccountGroups(tenant)">账号组</button><button v-if="isAdmin && tenant.customer_status === 'ACTIVE'" class="danger-button" @click="archiveCustomer(tenant)">归档</button></div></td></tr></tbody></table></div><div v-if="!tenants.length" class="empty">{{ canManageCustomers ? '还没有可见客户，可使用上方表单新增。' : '当前账号没有可见客户。' }}</div></section>
        <section v-if="isAdmin && selectedCustomer" class="panel"><h2>授权同事查看 · {{ selectedCustomer.display_name }}</h2><div class="panel-intro">这里控制同事能否查看和修改客户资料，不是平台扫码授权。客户创建者的归属权限不能在这里移除。</div><form class="assignment-form" @submit.prevent="grantMembership"><div class="field"><label for="grant-user">选择同事</label><select id="grant-user" v-model="grantUserId" required><option value="" disabled>请选择用户</option><option v-for="member in eligibleGrantMembers" :key="member.id" :value="member.id">{{ member.display_name }} · {{ member.login }}</option></select></div><button class="assign-button" :disabled="loading || !grantUserId">确认授权</button></form><div class="table-wrap"><table><thead><tr><th>姓名</th><th>登录名</th><th>授权时间</th><th>操作</th></tr></thead><tbody><tr v-for="member in memberships" :key="member.user_id"><td>{{ member.display_name }}</td><td>{{ member.login }}</td><td>{{ date(member.granted_at) }}</td><td><button class="danger-button" @click="revokeMembership(member)">移除权限</button></td></tr></tbody></table></div><div v-if="!memberships.length" class="empty">除创建者和管理员外，尚未授权给其他同事。</div></section>
        <section v-if="canManageCustomers && selectedAccountGroupCustomer" class="panel"><h2>账号组与平台 · {{ selectedAccountGroupCustomer.display_name }}</h2><div class="panel-intro">账号组登记该客户要在哪些平台发布，供后续发布任务选择。平台扫码授权尚未开放；这里不保存任何密码、Cookie 或登录态。</div><form class="assignment-form" @submit.prevent="submitAccountGroup"><div class="field"><label for="ag-name">账号组名称</label><input id="ag-name" v-model="agForm.name" maxlength="80" placeholder="例如：主账号组" required /></div><div class="field"><label>选择平台（至少 1 个）</label><div class="platform-grid"><label v-for="entry in platformCatalog" :key="entry.key" class="platform-option"><input type="checkbox" :checked="agForm.platforms.includes(entry.key)" @change="toggleAgPlatform(entry.key)" />{{ entry.label }}</label></div></div><button class="assign-button" :disabled="loading || !agForm.name.trim() || !agForm.platforms.length">{{ editingGroupId ? '保存修改' : '新增账号组' }}</button><button v-if="editingGroupId" type="button" class="ghost" @click="editingGroupId = ''; agForm.name = ''; agForm.platforms = []">取消修改</button></form><div class="table-wrap"><table><thead><tr><th>名称</th><th>平台</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody><tr v-for="group in accountGroups" :key="group.id"><td class="title">{{ group.name }}</td><td>{{ platformLabels(group.platforms) }}</td><td><span class="badge" :class="group.status === 'ACTIVE' ? 'success' : 'danger'">{{ group.status === 'ACTIVE' ? '使用中' : '已归档' }}</span></td><td>{{ date(group.created_at) }}</td><td><div class="row-actions"><button v-if="group.status === 'ACTIVE'" class="ghost" @click="startEditGroup(group)">修改</button><button v-if="group.status === 'ACTIVE'" class="danger-button" @click="archiveAccountGroup(group)">归档</button></div></td></tr></tbody></table></div><div v-if="!accountGroups.length" class="empty">该客户还没有账号组，可使用上方表单新增。</div></section>
      </template>

      <template v-if="view === 'assets'">
        <details class="help"><summary>怎么看？白话解释</summary><ul><li><b>存在哪</b>：公司机数据库，不是你电脑磁盘；换台电脑登录也看得到。</li><li><b>粘贴</b>＝纯文字/Markdown；图片、DOCX 请用"上传"。</li><li><b>内容属于客户</b>：发布时选客户→选内容，执行电脑自动匹配，不用先选电脑。</li><li><b>版本</b>：每次保存追加新版本，旧的保留；相同内容不重复建档。</li></ul></details>
        <section v-if="canManageAssets" class="panel"><h2>粘贴正文</h2><div class="panel-intro">适合临时文案和同事编辑。只保存客户内容，不要粘贴平台密码、Cookie 或私钥。</div><form @submit.prevent="createPasteAsset"><div class="asset-form-grid"><div class="field"><label for="paste-tenant">企业客户</label><select id="paste-tenant" v-model="pasteForm.tenantId" required><option value="" disabled>请选择客户</option><option v-for="tenant in tenants.filter((item) => item.customer_status === 'ACTIVE')" :key="tenant.id" :value="tenant.id">{{ tenant.display_name }}</option></select></div><div class="field"><label for="paste-title">内容标题</label><input id="paste-title" v-model="pasteForm.title" maxlength="200" required /></div></div><div class="field"><label for="paste-content">正文（不超过 1 MiB）</label><textarea id="paste-content" v-model="pasteForm.content" class="content-editor" maxlength="1000000" placeholder="在这里粘贴或编辑正文……" required></textarea></div><button class="assign-button" :disabled="loading || !pasteForm.tenantId || !pasteForm.title.trim() || !pasteForm.content.trim()">保存到内容资产</button></form></section>
        <section v-if="canManageAssets" class="panel"><h2>上传文档或图片</h2><div class="panel-intro">支持 UTF-8 的 .md、.markdown、.txt（不超过 1 MiB）、.docx（不超过 8 MiB）与 PNG/JPEG/WebP/GIF 图片（不超过 5 MiB）。知识库与历史成稿批量索引见下方“旧文件索引”（管理员）。</div><form class="assignment-form" @submit.prevent="createUploadAsset"><div class="field"><label for="upload-tenant">企业客户</label><select id="upload-tenant" v-model="uploadForm.tenantId" required><option value="" disabled>请选择客户</option><option v-for="tenant in tenants.filter((item) => item.customer_status === 'ACTIVE')" :key="tenant.id" :value="tenant.id">{{ tenant.display_name }}</option></select></div><div class="field"><label for="upload-title">内容标题</label><input id="upload-title" v-model="uploadForm.title" maxlength="200" required /></div><div class="field"><label for="upload-file">选择文件</label><input id="upload-file" :key="uploadInputKey" type="file" accept=".md,.markdown,.txt,.docx,.png,.jpg,.jpeg,.gif,.webp" @change="selectUploadFile" required /></div><button class="assign-button" :disabled="loading || !uploadForm.tenantId || !uploadForm.title.trim() || !uploadForm.contentBase64">上传并保存</button></form><p v-if="uploadForm.filename" class="success-note">已读取：{{ uploadForm.filename }}</p></section>
        <section v-if="isAdmin && storage === 'postgresql'" class="panel"><h2>旧文件索引（只读登记，不复制原件）</h2><div class="panel-intro">把知识库、企业配图或历史成稿目录登记为客户内容资产：只记录路径与哈希，读取时回源复核；不会修改、移动或删除任何旧文件。隔离目录（_ 开头）与隐藏文件自动跳过，相同内容自动去重。子目录可下拉选择；也可在对话里让 agent 代为导入（说明客户与目录即可）。</div><form class="assignment-form" @submit.prevent="runLegacyIndex"><div class="field"><label for="index-tenant">企业客户</label><select id="index-tenant" v-model="legacyIndexForm.tenantId" required><option value="" disabled>请选择客户</option><option v-for="tenant in tenants.filter((item) => item.customer_status === 'ACTIVE')" :key="tenant.id" :value="tenant.id">{{ tenant.display_name }}</option></select></div><div class="field"><label for="index-root">资产类别</label><select id="index-root" v-model="legacyIndexForm.root" @change="loadLegacySubdirs"><option v-for="root in legacyRoots" :key="root.root" :value="root.root" :disabled="!root.exists">{{ root.label }}（{{ root.root }}）</option></select></div><div class="field"><label for="index-directory">客户子目录（相对路径）</label><input id="index-directory" v-model="legacyIndexForm.directory" maxlength="260" placeholder="例如：示例企业D知识库" required list="legacy-subdirs" /><datalist id="legacy-subdirs"><option v-for="d in legacySubdirs" :key="d" :value="d" /></datalist></div><button class="assign-button" :disabled="loading || !legacyIndexForm.tenantId || !legacyIndexForm.directory.trim()">开始只读索引</button></form><div v-if="legacyIndexResult" class="notice">目录 {{ legacyIndexResult.directory }}：扫描 {{ legacyIndexResult.scanned }} 个可用文件，新登记 {{ legacyIndexResult.registered }}，刷新 {{ legacyIndexResult.refreshed }}，未变化 {{ legacyIndexResult.unchanged }}，重复跳过 {{ legacyIndexResult.skipped_duplicate }}，不支持 {{ legacyIndexResult.skipped_unsupported }}，超大 {{ legacyIndexResult.skipped_too_large }}，原件缺失 {{ legacyIndexResult.missing }}。</div></section>
        <section class="panel"><h2>内容资产 · 共 {{ assetTotal }} 条</h2><div class="asset-list-tools"><label class="inline-toggle"><input v-model="showArchived" type="checkbox" @change="loadAssets" /> 显示已归档</label><label class="inline-toggle">类型<select v-model="assetTypeFilter" @change="loadAssets"><option value="">全部</option><option value="DOCUMENT">文档</option><option value="ARTICLE">文章</option><option value="IMAGE">图片</option></select></label><label class="inline-toggle">来源<select v-model="assetSourceFilter" @change="loadAssets"><option value="">全部</option><option value="UPLOAD">文件上传</option><option value="PASTE">粘贴创建</option><option value="LEGACY_IMPORT">旧文件／旧系统</option></select></label></div><div class="table-wrap"><table><thead><tr><th>标题</th><th>企业客户</th><th>类型</th><th>来源</th><th>当前版本</th><th>基础检查</th><th>创建时间</th><th>操作</th></tr></thead><tbody><tr v-for="asset in assets" :key="asset.id"><td class="title">{{ asset.title }}<span v-if="asset.status === 'ARCHIVED'" class="badge danger archived-badge">已归档</span></td><td>{{ asset.tenant_name }}</td><td>{{ assetTypeLabel(asset) }}</td><td>{{ assetSource(asset) }}</td><td>v{{ asset.current_revision.revision_number }}</td><td><span class="badge" :class="assetGateClass(asset)">{{ assetGateStatus(asset) }}</span></td><td>{{ date(asset.created_at) }}</td><td><button class="ghost" @click="openAsset(asset.id)">查看内容</button></td></tr></tbody></table></div><div v-if="!assets.length" class="empty">当前筛选下还没有内容资产</div></section>
        <section v-if="selectedAsset" class="panel"><h2>{{ selectedAsset.title }} · v{{ selectedAsset.current_revision.revision_number }}<span v-if="selectedAsset.status === 'ARCHIVED'" class="badge danger archived-badge">已归档</span></h2><div class="panel-intro">内容 SHA-256：{{ selectedAsset.current_revision.content_sha256 }}。相同内容在同一客户下只建立一份资产。<template v-if="selectedAsset.reuse_mode === 'REFERENCE'"> 本资产是旧文件只读索引，原件保存在服务器原位置<span v-if="isAdmin && selectedAsset.source_path">（{{ selectedAsset.source_path }}）</span>，不复制进系统。</template></div><div v-if="selectedAsset.reuse_mode === 'REFERENCE' && selectedAsset.source_status === 'CHANGED'" class="notice">原件内容已变化（哈希不一致），当前暂停读取；请管理员重建索引后恢复。</div><div v-if="selectedAsset.reuse_mode === 'REFERENCE' && selectedAsset.source_status === 'MISSING'" class="notice">原件已不在原位置；请管理员重建索引或归档该资产。</div><div class="page-actions asset-actions"><button class="refresh" @click="openAsset(selectedAsset.id, false)">刷新报告</button><button v-if="canManageAssets && selectedAsset.status === 'ACTIVE' && selectedAsset.asset_type !== 'IMAGE'" class="assign-button" :disabled="loading" @click="validateAsset">开始基础内容检查（不发布）</button><button v-if="canManageAssets && selectedAsset.status === 'ACTIVE'" class="danger-button" :disabled="loading" @click="archiveAsset">归档资产</button><button v-if="canManageAssets && selectedAsset.status === 'ARCHIVED'" class="assign-button" :disabled="loading" @click="restoreAsset">恢复资产</button><button v-if="canDeleteAsset(selectedAsset)" class="danger-button" :disabled="loading" @click="showDeletePanel = !showDeletePanel; deleteConfirmTitle = ''">彻底删除</button></div><div v-if="showDeletePanel" class="notice"><p>彻底删除会移除该资产的全部版本与入库文件，不可恢复{{ selectedAsset.reuse_mode === 'REFERENCE' ? '（旧文件索引只删除登记，原件保留）' : '' }}。请输入完整标题“{{ selectedAsset.title }}”确认：</p><div class="assignment-form"><div class="field"><label for="delete-confirm">资产标题</label><input id="delete-confirm" v-model="deleteConfirmTitle" maxlength="200" /></div><button class="danger-button" :disabled="loading || deleteConfirmTitle !== selectedAsset.title" @click="deleteAsset">确认彻底删除</button><button class="ghost" type="button" @click="showDeletePanel = false">取消</button></div></div><div v-if="selectedAsset.status === 'ARCHIVED'" class="notice">已归档（只读）：可以查看正文、历史版本和检查报告，不能追加版本或发起基础检查。历史数据会保留。</div><template v-if="selectedAsset.asset_type === 'IMAGE'"><div class="asset-image-preview"><img :src="assetFileUrl(selectedAsset)" :alt="selectedAsset.title" /></div><div class="page-actions"><a class="ghost" :href="assetFileUrl(selectedAsset)" :download="selectedAsset.current_revision.original_filename ?? 'image'">下载原图</a></div></template><pre v-else class="asset-preview">{{ assetContentPreview }}</pre>
          <p v-if="isDocx(selectedAsset) && selectedAsset.has_file" class="success-note"><a :href="assetFileUrl(selectedAsset)" :download="selectedAsset.current_revision.original_filename ?? 'document.docx'">下载当前 DOCX 原件</a>（下方正文为自动提取的文本，仅供检查与预览）</p><template v-if="canManageAssets && selectedAsset.status === 'ACTIVE' && selectedAsset.reuse_mode === 'STORED' && (selectedAsset.asset_type === 'IMAGE' || isDocx(selectedAsset))"><h3>上传新版本文件</h3><div class="panel-intro">{{ selectedAsset.asset_type === 'IMAGE' ? '选择新的 PNG/JPEG/WebP/GIF 图片（不超过 5 MiB）' : '选择新的 .docx 文件（不超过 8 MiB）' }}，保存后追加新版本，旧版本文件保留。</div><form class="assignment-form" @submit.prevent="uploadFileRevision"><div class="field"><label for="revision-file">选择文件</label><input id="revision-file" :key="revisionFileInputKey" type="file" :accept="selectedAsset.asset_type === 'IMAGE' ? '.png,.jpg,.jpeg,.gif,.webp' : '.docx'" @change="selectRevisionFile" required /></div><button class="assign-button" :disabled="loading || !revisionFileForm.contentBase64">上传为新版本</button></form><p v-if="revisionFileForm.filename" class="success-note">已读取：{{ revisionFileForm.filename }}</p></template><form v-if="canManageAssets && selectedAsset.status === 'ACTIVE' && selectedAsset.reuse_mode === 'STORED' && selectedAsset.asset_type !== 'IMAGE' && !isDocx(selectedAsset)" class="revision-editor" @submit.prevent="saveRevision"><div class="asset-form-grid"><div class="field"><label for="revision-title">资产标题</label><input id="revision-title" v-model="revisionForm.title" maxlength="200" required /></div><div class="field revision-note"><span>保存会追加新版本，不覆盖当前 v{{ selectedAsset.current_revision.revision_number }}</span></div></div><div class="field"><label for="revision-content">编辑正文并保存为新版本</label><textarea id="revision-content" v-model="revisionForm.content" class="content-editor" maxlength="1000000" required></textarea></div><button class="assign-button" :disabled="loading || !revisionForm.content.trim()">保存为新版本</button></form>
          <template v-if="selectedAsset.revisions?.length"><h3>版本历史</h3><div class="table-wrap"><table><thead><tr><th>版本</th><th>正文 SHA-256</th><th>来源文件</th><th>基础检查</th><th>保存时间</th></tr></thead><tbody><tr v-for="revision in selectedAsset.revisions" :key="revision.id"><td>v{{ revision.revision_number }}<span v-if="revision.id === selectedAsset.current_revision.id"> · 当前</span></td><td class="mono">{{ revision.content_sha256 }}</td><td>{{ revision.original_filename ?? '页面编辑' }}</td><td><span class="badge" :class="revisionGateClass(revision)">{{ revisionGateStatus(revision) }}</span></td><td>{{ date(revision.created_at) }}</td></tr></tbody></table></div></template>
          <template v-if="selectedGateReport"><h3>基础检查报告 · {{ selectedGateReport.status === 'PASS' ? '通过' : '未通过' }}</h3><div class="notice"><template v-if="selectedGateReport.mode === 'server-basic'">服务端基础检查（图片格式与大小），检查时间 {{ date(selectedGateReport.validated_at) }}。这里只证明基础技术检查结果，不代表任何平台可以发布。</template><template v-else>规则版本 {{ selectedGateReport.rule_pack?.version }}，执行包版本 {{ selectedGateReport.execution_package?.version }}，检查时间 {{ date(selectedGateReport.validated_at) }}。这里只证明基础技术检查结果，不代表任何平台可以发布。</template></div><div class="table-wrap"><table><thead><tr><th>检查项</th><th>结果</th><th>级别</th></tr></thead><tbody><tr v-for="check in selectedGateReport.checks" :key="check.rule_id"><td>{{ check.message }}</td><td><span class="badge" :class="check.status === 'PASS' ? 'success' : 'danger'">{{ check.status === 'PASS' ? '通过' : '未通过' }}</span></td><td>{{ check.severity === 'BLOCKER' ? '必须处理' : '提醒' }}</td></tr></tbody></table></div></template>
          <div v-else class="empty">当前版本还没有基础检查报告</div>
          <template v-if="selectedAsset.validations?.length"><h3>最近检查记录</h3><div class="table-wrap"><table><thead><tr><th>创建时间</th><th>完成时间</th><th>队列状态</th><th>错误</th></tr></thead><tbody><tr v-for="validation in selectedAsset.validations" :key="validation.id"><td>{{ date(validation.created_at) }}</td><td>{{ date(validation.completed_at) }}</td><td><span class="badge" :class="stateClass(validation.status)">{{ displayState(validation.status) }}</span></td><td>{{ validation.last_error ?? '—' }}</td></tr></tbody></table></div></template>
        </section>
      </template>

      <template v-if="view === 'jobs'">
        <div class="toolbar"><label for="job-status">任务状态筛选</label><select id="job-status" v-model="jobStatus" @change="loadCurrent"><option value="">全部</option><option value="done">已完成</option><option value="retry">等待重试</option><option value="blocked">已暂停</option><option value="failed">失败</option><option value="deleted">已删除</option></select><span>共 {{ jobTotal }} 条，最多显示 100 条</span></div>
        <section class="panel"><h2>发布任务</h2><div class="badge-legend" aria-label="状态图例"><span><i class="dot ok"></i>成功／已发布</span><span><i class="dot bad"></i>失败（不再重试）</span><span><i class="dot wait"></i>等待重试／进行中</span><span><i class="dot idle"></i>待确认／未执行</span></div><div class="table-wrap"><table><thead><tr><th>标题</th><th>平台</th><th>状态</th><th>任务时间</th></tr></thead><tbody><tr v-for="job in jobs" :key="job.id"><td class="title">{{ job.title }}</td><td>{{ platformLabel(job.platform) }}</td><td><span class="badge" :class="stateClass(job.state)">{{ displayState(job.state) }}</span></td><td>{{ date(job.scheduled_at) }}</td></tr></tbody></table></div><div v-if="!jobs.length" class="empty">没有符合条件的任务记录</div></section>
        <section class="panel"><h2>执行记录 · 最近 100 条</h2><div class="table-wrap"><table><thead><tr><th>标题</th><th>平台</th><th>执行状态</th><th>结果核对</th></tr></thead><tbody><tr v-for="attempt in attempts" :key="attempt.id"><td class="title">{{ intentFor(attempt)?.title ?? '未匹配到任务标题' }}</td><td>{{ platformLabel(attempt.platform) }}</td><td><span class="badge" :class="stateClass(attempt.state)">{{ displayState(attempt.state) }}</span></td><td>{{ displayState(attempt.submission_stage) }}</td></tr></tbody></table></div><div v-if="!attempts.length" class="empty">当前没有执行记录</div></section>
        <section class="panel"><h2>发布结果 · 共 {{ deliveryTotal }} 条，最多显示 100 条</h2><div class="badge-legend" aria-label="状态图例"><span><i class="dot ok"></i>成功／已发布</span><span><i class="dot bad"></i>失败（不再重试）</span><span><i class="dot wait"></i>等待重试／进行中</span><span><i class="dot idle"></i>待确认／未执行</span></div><div class="table-wrap"><table><thead><tr><th>标题</th><th>平台</th><th>平台链接</th><th>访客检查</th></tr></thead><tbody><tr v-for="item in deliveries" :key="item.id"><td class="title">{{ item.title }}</td><td>{{ platformLabel(item.platform) }}</td><td><a :href="item.url" target="_blank" rel="noopener noreferrer">打开发布链接</a></td><td><span v-if="item.visitor_visible === null" class="badge warning">待复核</span><span v-else class="badge" :class="item.visitor_visible ? 'success' : 'danger'">{{ item.visitor_visible ? '访客可见' : '访客不可见' }} · {{ date(item.verified_at) }}</span></td></tr></tbody></table></div><div v-if="!deliveries.length" class="empty">当前权限范围内没有发布链接</div></section>
      </template>


      <template v-if="view === 'users'">
        <section class="panel"><h2>创建用户</h2><div class="panel-intro">一人一号，不共用管理员账号。新账号首次登录必须修改临时密码；管理员不能查看或导出任何人的明文密码。</div><form class="assignment-form" @submit.prevent="createUser"><div class="field"><label for="new-user-login">登录名</label><input id="new-user-login" v-model="userForm.login" pattern="[a-zA-Z0-9_.\-]{3,64}" placeholder="3–64 位字母或数字" required /></div><div class="field"><label for="new-user-name">姓名</label><input id="new-user-name" v-model="userForm.displayName" maxlength="80" required /></div><div class="field"><label for="new-user-role">角色</label><select id="new-user-role" v-model="userForm.role"><option value="MEMBER">普通用户（同事）</option><option value="ADMIN">管理员</option></select></div><div class="field"><label for="temporary-password">临时密码（至少 12 位）</label><input id="temporary-password" v-model="userForm.password" type="password" autocomplete="new-password" minlength="12" required /></div><button class="assign-button" :disabled="loading">创建账号</button></form></section>
        <section v-if="resetTargetId" class="panel"><h2>重置临时密码</h2><form class="assignment-form" @submit.prevent="resetUserPassword"><div class="field"><label for="reset-password">新临时密码（至少 12 位）</label><input id="reset-password" v-model="resetPassword" type="password" autocomplete="new-password" minlength="12" required /></div><button class="assign-button" :disabled="loading">确认重置并撤销旧会话</button><button class="ghost" type="button" @click="resetTargetId = ''; resetPassword = ''">取消</button></form></section>
        <section class="panel"><h2>用户列表</h2><div class="table-wrap"><table><thead><tr><th>姓名</th><th>登录名</th><th>角色</th><th>状态</th><th>需要改密</th><th>最近登录</th><th>操作</th></tr></thead><tbody><tr v-for="item in users" :key="item.id"><td>{{ item.display_name }}</td><td>{{ item.login }}</td><td>{{ roleLabel(item.role) }}</td><td><span class="badge" :class="item.status === 'ACTIVE' ? 'success' : 'danger'">{{ item.status === 'ACTIVE' ? '正常使用' : '已停用' }}</span></td><td>{{ item.must_change_password ? '是' : '否' }}</td><td>{{ date(item.last_login_at) }}</td><td><div class="row-actions"><button v-if="item.status === 'ACTIVE'" class="ghost" @click="resetTargetId = item.id; resetPassword = ''">重置密码</button><button v-if="item.status === 'ACTIVE' && item.id !== user.id" class="danger-button" @click="disableUser(item)">停用</button></div></td></tr></tbody></table></div></section>
      </template>

      <template v-if="view === 'workers'">
        <section v-if="isAdmin" class="panel"><h2>执行电脑状态</h2><div class="panel-intro">「服务客户」按已启用的分配规则聚合：一台机可服务多个客户，任务仍按「可同时处理」串行执行。不要为并行调高并发——同平台跨企业的浏览器会互相重启，极端情况发错账号。能力列默认收起，点「展开」看全部。</div><div class="page-actions"><button class="ghost" @click="showTestWorkers = !showTestWorkers">{{ showTestWorkers ? '隐藏合成测试件' : '显示合成测试件' }}</button></div><details class="help"><summary>怎么看？白话解释</summary><ul><li><b>名称</b>：电脑名字，小字是编号。</li><li><b>状态</b>：在线＝能接任务；离线＝联系不上。</li><li><b>可用能力</b>：它能做的检查/发布，默认收起，点展开看全部。</li><li><b>可同时处理</b>：一次跑几个；1＝串行，跑完一个才下一个。</li><li><b>服务客户</b>：给哪几家干活，点开看明细。</li><li><b>最后在线</b>：最近心跳时间。</li></ul></details><div class="table-wrap"><table><thead><tr><th>名称</th><th>状态</th><th>可用能力</th><th>可同时处理</th><th>服务客户</th><th>最后在线时间</th></tr></thead><tbody><template v-for="worker in visibleWorkers" :key="worker.id"><tr><td class="w-name">{{ worker.label }}<br /><span class="mono w-id" :title="worker.id">{{ worker.id.slice(0, 13) }}…</span></td><td><span class="badge" :class="stateClass(worker.state)">{{ displayState(worker.state) }}</span></td><td class="w-caps"><template v-if="capExpanded === worker.id">{{ worker.capabilities.map(capabilityLabel).join('、') || '尚未上报' }} <button class="ghost" @click="toggleCap(worker.id)">收起</button></template><template v-else>{{ worker.capabilities.slice(0, 2).map(capabilityLabel).join('、') || '尚未上报' }}<template v-if="worker.capabilities.length > 2"> 等 {{ worker.capabilities.length }} 项</template> <button v-if="worker.capabilities.length > 2" class="ghost" @click="toggleCap(worker.id)">展开</button></template></td><td>{{ worker.max_concurrency }}</td><td><button v-if="bindingsByWorker[worker.id]" class="ghost" @click="toggleWorkerDetail(worker.id)">{{ bindingsByWorker[worker.id].tenantCount }} 客户 · {{ bindingsByWorker[worker.id].ruleCount }} 条规则 {{ workerDetailOpen === worker.id ? '▴' : '▾' }}</button><span v-else>—</span></td><td>{{ date(worker.last_heartbeat_at) }}</td></tr><tr v-if="workerDetailOpen === worker.id && bindingsByWorker[worker.id]"><td colspan="6"><div class="table-wrap"><table><thead><tr><th>客户</th><th>账号组</th><th>平台</th><th>允许能力</th></tr></thead><tbody><tr v-for="binding in bindingsByWorker[worker.id].bindings" :key="binding.id"><td>{{ binding.tenant_name }}</td><td><span :title="binding.group_key">{{ groupKeyLabel(binding.group_key) }}</span><br /><span class="mono w-id">{{ binding.group_key }}</span></td><td>{{ bindingPlatformLabel(binding.group_key) }}</td><td>{{ binding.capabilities.map(capabilityLabel).join('、') }}</td></tr></tbody></table></div></td></tr></template></tbody></table></div><div v-if="!visibleWorkers.length" class="empty">尚未登记执行电脑</div></section>
        <section v-if="isAdmin" class="panel"><h2>客户／账号组分配规则</h2><div class="panel-intro">具体账号组优先，* 表示该客户的默认规则。保存和改派只影响之后创建的任务；停用后新任务会停止，不会自动落到其他电脑。</div><div class="assignment-form"><div class="field"><label>企业客户</label><select v-model="bindingForm.tenantId"><option value="" disabled>请选择企业</option><option v-for="tenant in tenants" :key="tenant.id" :value="tenant.id">{{ tenant.display_name }}</option></select></div><div class="field"><label>账号组</label><input v-model="bindingForm.groupKey" maxlength="200" placeholder="* 或 tenant_a:a2:shunqi" list="groupkey-suggestions" /><datalist id="groupkey-suggestions"><option value="*"></option><option value="tenant_a:a2:shunqi"></option></datalist><div class="field-hint">不确定填 *；限定账号/平台才填具体组，点框选示例。</div></div><div class="field"><label>执行电脑</label><select v-model="bindingForm.workerId" @change="onBindingWorkerChange"><option value="" disabled>请选择在线电脑</option><option v-for="worker in bindingWorkers" :key="worker.id" :value="worker.id">{{ worker.label }}</option></select></div><div class="field"><label>允许的任务能力</label><div class="capability-list"><label v-for="capability in bindingCapabilityOptions" :key="capability" class="capability-option"><input v-model="bindingForm.capabilities" type="checkbox" :value="capability" />{{ capabilityLabel(capability) }}</label><span v-if="!bindingCapabilityOptions.length">先选择执行电脑</span></div></div><button class="assign-button" :disabled="loading || !bindingForm.tenantId || !bindingForm.groupKey.trim() || !bindingForm.workerId || !bindingForm.capabilities.length" @click="saveBinding">保存分配规则</button></div><div v-if="!bindingWorkers.length" class="empty">暂无可用执行电脑；已有分配规则和任务保持不变。</div><p v-if="bindingResult" class="success-note" role="status">{{ bindingResult }}</p><div class="table-wrap"><table><thead><tr><th>企业</th><th>账号组</th><th>执行电脑</th><th>允许能力</th><th>状态</th><th>更新</th><th>操作</th></tr></thead><tbody><tr v-for="binding in workerBindings" :key="binding.id"><td>{{ binding.tenant_name }}</td><td :title="binding.group_key">{{ groupKeyLabel(binding.group_key) }}</td><td>{{ binding.worker_label }}</td><td>{{ binding.capabilities.map(capabilityLabel).join('、') }}</td><td><span class="badge" :class="binding.enabled ? 'success' : 'danger'">{{ binding.enabled ? '已启用' : '已停用' }}</span></td><td>{{ binding.updated_by || '—' }}<br />{{ date(binding.updated_at) }}</td><td><button v-if="binding.enabled" class="danger-button" @click="disableBinding(binding)">停用</button><span v-else>重新保存可启用</span></td></tr></tbody></table></div></section>
        <section v-if="isAdmin" class="panel"><h2>连通性测试（不发布）</h2><div class="panel-intro">固定使用隔离测试客户，不读取企业发布任务。页面与服务端都会拒绝离线或能力不符的执行电脑。</div><div class="assignment-form"><div class="field"><label>目标执行电脑</label><select v-model="syntheticForm.targetWorkerId"><option value="" disabled>请选择电脑</option><option v-for="worker in eligibleWorkers" :key="worker.id" :value="worker.id">{{ worker.label }}</option></select></div><div class="field"><label>测试名称</label><input v-model="syntheticForm.title" maxlength="200" /></div><div class="field"><label>测试消息</label><input v-model="syntheticForm.message" maxlength="500" /></div><button class="assign-button" :disabled="loading || !syntheticForm.targetWorkerId || !syntheticForm.message.trim()" @click="assignSynthetic">开始连通性测试</button></div><div v-if="!eligibleWorkers.length" class="empty">暂无支持连通性测试的在线执行电脑。</div><p v-if="syntheticResult" class="success-note" role="status">{{ syntheticResult }}</p></section>
        <section id="shunqi-panel" class="panel"><h2>顺企网受控验收（E 登录态 / F 填表 / G 单链试切）</h2><div class="panel-intro">单链口径：示例企业A · 示例企业A2/a2 · 顺企网。E 仅探测登录态；F 填表后停在提交前（不提交、不传图、不存草稿）并回读比对字段；G 真实发布试切须输入确认短语，发布后实搜新增 ID＋对外链接回读。三模式均单次执行、旧链示例企业A2 保持暂停（防双跑）。</div><div class="assignment-form"><div class="field"><label>验收模式</label><select v-model="shunqiForm.mode"><option value="probe">E · 登录态检查（不发布）</option><option value="fill">F · 填表验收（不提交）</option><option value="publish">G · 真实发布试切（须确认）</option></select></div><div class="field"><label>目标执行电脑</label><select v-model="shunqiForm.targetWorkerId"><option value="" disabled>请选择电脑</option><option v-for="worker in eligibleShunqiWorkers" :key="worker.id" :value="worker.id">{{ worker.label }}</option></select></div><div v-if="shunqiForm.mode !== 'probe'" class="field"><label>内容资产（示例企业A）</label><select v-model="shunqiForm.assetId"><option value="" disabled>请选择资产</option><option v-for="asset in shunqiAssets" :key="asset.id" :value="asset.id">{{ asset.title }}</option></select></div><div v-if="shunqiForm.mode === 'publish'" class="field"><label>发布前人工确认</label><input v-model="shunqiForm.confirmPhrase" maxlength="40" placeholder="输入「示例企业A2 真实发布」" /></div><button class="assign-button" :disabled="loading || !shunqiForm.targetWorkerId || (shunqiForm.mode !== 'probe' && !shunqiForm.assetId) || (shunqiForm.mode === 'publish' && shunqiForm.confirmPhrase !== '示例企业A2 真实发布')" @click="assignShunqi">{{ shunqiForm.mode === 'probe' ? '开始登录态检查' : shunqiForm.mode === 'fill' ? '开始填表验收' : '确认真实发布试切' }}</button></div><div v-if="shunqiForm.mode === 'publish'" class="notice">G 闸门：账号组 ACTIVE＋测试租户 REVIEWED＋示例企业A2 旧链暂停（禁双跑）＋确认短语＋发布后链接核验；回退＝归档账号组或重装 1.1.0 包（摘 publish 能力），旧链恢复由人工解除暂停。</div><div v-if="!eligibleShunqiWorkers.length" class="empty">暂无上报该模式能力的在线执行电脑；待示例企业A机更新受控适配器后自动出现。</div><p v-if="shunqiResult" class="success-note" role="status">{{ shunqiResult }}</p></section>
        <div v-if="queueStats" class="kpi-strip" aria-label="队列概览"><div class="kpi"><span class="kpi-label">待执行</span><span class="kpi-value">{{ queueStats.pending }}</span></div><div class="kpi"><span class="kpi-label">进行中</span><span class="kpi-value">{{ queueStats.active }}</span></div><div class="kpi kpi-primary" :class="{ 'kpi-alert': queueStats.dead > 0 }"><span class="kpi-label">失败待处理</span><span class="kpi-value">{{ queueStats.dead }}</span></div><div class="kpi"><span class="kpi-label">成功率</span><span class="kpi-value">{{ queueStats.successRate === null ? '—' : queueStats.successRate + '%' }}</span></div></div><section class="panel"><h2>最近测试执行记录</h2><div class="badge-legend" aria-label="状态图例"><span><i class="dot ok"></i>成功／已发布</span><span><i class="dot bad"></i>失败（不再重试）</span><span><i class="dot wait"></i>等待重试／进行中</span><span><i class="dot idle"></i>待确认／未执行</span></div><div class="page-actions"><button class="refresh" :disabled="loading" @click="refreshExecutionJobs">刷新记录</button></div><div class="table-wrap"><table><thead><tr><th>测试名称 / 账号组</th><th>目标电脑</th><th>状态</th><th>尝试</th><th>外部提交</th><th>创建时间</th></tr></thead><tbody><tr v-for="job in executionJobs" :key="job.id" class="row-link" @click="openJob(job)"><td class="title">{{ job.payload?.title || jobTypeLabel(job.job_type) }}<br /><span :title="job.group_key">{{ groupKeyLabel(job.group_key) }}</span></td><td>{{ targetWorkerLabel(job) }}</td><td><span class="badge" :class="stateClass(job.status)" :title="job.status">{{ displayState(job.status) }}</span></td><td>{{ job.attempts }} / {{ job.max_attempts }}</td><td><a v-if="job.result?.publicUrl" :href="job.result.publicUrl" target="_blank" rel="noopener noreferrer">对外链接</a><template v-else>{{ job.submission_started_at ? '已提交·待核验' : '未执行' }}</template></td><td>{{ date(job.created_at) }}</td></tr></tbody></table></div><div v-if="!executionJobs.length" class="empty">暂无测试执行记录</div></section>
      </template>

      <template v-if="view === 'auth'">
        <section class="panel">
          <h2>授权中心 · 平台登录态（扫码授权＋远程登录协助）</h2>
          <div class="panel-intro">先选企业客户，再对该企业已绑定执行电脑的平台逐一看登录态（只读，不提交）。未授权时执行电脑把登录窗口置前保活并回传画面：扫码类可直接远程扫；账号密码类可用「远程登录协助」（试点顺企网）：凭据经加密通道一次性转发执行电脑内存、用完即焚。这里不保存任何密码、Cookie 或登录态。</div>
          <details class="help"><summary>怎么看？白话解释</summary><ul><li><b>授权</b>＝平台登录态（扫码/密码），与"授权同事看客户"是两回事。</li><li><b>检查登录态</b>＝只读看看掉没掉线，不发布。</li><li><b>掉线</b>时用远程接管/远程登录协助重登。</li></ul></details><div class="assignment-form">
            <div class="field"><label for="auth-tenant">企业客户</label>
              <select id="auth-tenant" v-model="authTenantId">
                <option v-for="t in authTenants" :key="t.id" :value="t.id">{{ t.display_name }}</option>
              </select>
            </div>
          </div>
          <div v-if="authItemsForTenant.length" class="platform-grid auth-grid">
            <div v-for="item in authItemsForTenant" :key="authKey(item)" class="auth-card" :class="[authCardClass(authKey(item)), { 'reauth-open': reauthForm(authKey(item)).open }]">
              <div class="auth-head"><span class="plat-badge" :style="{ background: platformGlyph(item.platform).color }">{{ platformGlyph(item.platform).code }}</span><span class="auth-title">{{ platformLabel(item.platform) }}</span><span class="badge" :class="authBadge(authKey(item))">{{ authBadgeLabel(authKey(item)) }}</span></div>
              <div class="auth-sub">{{ item.enterprise }} · {{ item.workerLabel }}</div>
              <div class="auth-line" :class="authLine(authKey(item)).tone">{{ authLine(authKey(item)).text }}</div>
              <div class="auth-ago">最后检测 {{ authAgo(authKey(item)) }}</div>
              <div class="auth-actions"><button class="soft soft-blue" :disabled="authState[authKey(item)]?.busy" @click="probePlatform(item)">{{ authState[authKey(item)]?.busy ? '探测中…' : '检查登录态' }}</button>
              <button class="soft soft-indigo" :disabled="item.workerState !== 'ONLINE'" @click="openRemote({ workerId: item.workerId, tenantId: item.tenantId, platform: item.platform, enterprise: item.enterprise, accountCode: item.accountCode, tenantName: item.tenantName, workerLabel: item.workerLabel, clipboardScope: remoteScopeFor(item.workerId) })">远程接管</button></div>
              <img v-if="authState[authKey(item)]?.shot" :src="authState[authKey(item)].shot" alt="登录授权画面" style="margin-top:8px;max-width:100%;border:1px solid var(--line);border-radius:8px" />
              <div v-if="authKindOf(item.platform) === 'password'" style="margin-top:8px;border-top:1px dashed var(--line);padding-top:8px">
                <button class="soft soft-wide" :disabled="authState[authKey(item)]?.busy || reauthForm(authKey(item)).busy" @click="toggleReauthForm(authKey(item))">{{ reauthForm(authKey(item)).open ? '收起远程登录协助' : '远程登录协助（试点）' }}</button>
                <div v-if="reauthForm(authKey(item)).open" style="margin-top:6px">
                  <div class="field"><label>账号</label><input v-model="reauthForm(authKey(item)).account" autocomplete="off" placeholder="平台登录账号" maxlength="128" /></div>
                  <div class="field"><label>密码</label><input v-model="reauthForm(authKey(item)).password" type="password" autocomplete="new-password" placeholder="仅本次内存转发，不保存" maxlength="256" /></div>
                  <button class="primary" :disabled="reauthForm(authKey(item)).busy || !reauthForm(authKey(item)).account.trim() || !reauthForm(authKey(item)).password" @click="submitReauth(item)">{{ reauthForm(authKey(item)).busy ? '远程登录中…' : '发起远程登录' }}</button>
                  <div v-if="reauthForm(authKey(item)).note" style="margin-top:6px"><span class="badge" :class="reauthForm(authKey(item)).ok ? 'success' : 'warning'">{{ reauthForm(authKey(item)).note }}</span></div>
                  <div style="margin-top:6px;font-size:12px;color:var(--muted)">凭据经加密通道一次性转发执行电脑内存，用完即焚，不落库、不保存。滑块/风控仍需在该电脑完成验证。</div>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="empty">该企业尚未绑定执行电脑与平台账号组。请先在「客户与账号」建账号组、在「执行电脑」保存分配规则，绑定后这里自动出现对应平台。</div>
        </section>
      </template>
      <template v-if="view === 'risk'">
        <section class="panel">
          <h2>风控待办 · 需人工验证（滑块/扫码/掉线）</h2>
          <div class="panel-intro">执行电脑遇到滑块、安全验证或登录态失效时自动建单，按客户归属分派给负责同事。完成验证后点「我已处理」，系统自动触发一次只读复核确认登录态恢复。这里只展示你负责或被授权客户的待办。</div>
          <div v-if="riskFlash" style="margin-bottom:10px"><span class="badge success">{{ riskFlash }}</span></div>
          <div class="acts" style="margin-bottom:10px"><button class="ghost" @click="loadRisk">刷新</button></div>
          <div v-if="riskTickets.length" class="platform-grid auth-grid">
            <div v-for="t in riskTickets" :key="t.id" class="auth-card">
              <div class="auth-name">{{ t.tenant_name }} · {{ platformLabel(t.platform) }}<span class="auth-sub">{{ t.enterprise ?? t.account_code ?? '—' }} · {{ t.worker_label }}<template v-if="t.worker_state !== 'ONLINE'">（离线）</template></span></div>
              <div style="margin-top:6px"><span class="badge warning">{{ t.note ?? '需人工验证' }}</span></div>
              <img v-if="t.screenshot" :src="t.screenshot" alt="风控画面" style="margin-top:8px;max-width:100%;border:1px solid var(--line);border-radius:8px" />
              <div style="margin-top:6px;font-size:12px;color:var(--muted)">{{ date(t.created_at) }}</div>
              <div class="acts" style="margin-top:8px">
                <button class="ghost" :disabled="t.worker_state !== 'ONLINE'" @click="openRemote({ workerId: t.worker_id, tenantId: t.tenant_id, platform: t.platform, enterprise: t.enterprise ?? undefined, accountCode: t.account_code ?? undefined, tenantName: t.tenant_name, workerLabel: t.worker_label })">远程处理</button>
                <button class="primary" :disabled="riskBusy[t.id]" @click="resolveRisk(t)">{{ riskBusy[t.id] ? '处理中…' : '我已处理' }}</button>
              </div>
            </div>
          </div>
          <div v-else class="empty">暂无风控待办——当前没有需要人工处理的验证，属正常状态。<br />执行电脑遇到滑块/扫码/掉线时会自动建单出现在这里；也可去「授权中心」主动检查登录态。</div>
        </section>
      </template>
      <template v-if="view === 'reconciliation' && reconImportRequired">
        <section class="panel"><h2>旧数据导入</h2><div class="panel-intro">这里导入的是<b>旧系统的客户与任务台账</b>（供发布管理/首页统计），与「内容资产」里的"旧文件索引"（把知识库/成稿登记为稿件）是两回事，不重复。旧台账需管理员评审后导入；未导入前首页只显示新中心受控任务。</div><div class="empty">旧系统台账尚未导入评审。如需导入，请管理员在服务器执行 db:import 评审流程；日常写稿/发布不受影响。</div></section>
      </template>
      <template v-if="view === 'reconciliation' && reconciliation"><section class="panel"><h2>旧数据导入计数 · {{ date(reconciliation.generated_at) }}</h2><div class="table-wrap"><table><thead><tr><th>项目</th><th>值</th></tr></thead><tbody><tr v-for="(value, key) in reconciliation.report" :key="key"><td class="mono">{{ key }}</td><td>{{ displayValue(value) }}</td></tr></tbody></table></div></section><section class="panel"><h2>来源文件校验值</h2><div class="table-wrap"><table><thead><tr><th>来源文件</th><th>SHA-256</th></tr></thead><tbody><tr v-for="(value, key) in reconciliation.source_hashes" :key="key"><td>{{ key }}</td><td class="mono">{{ value }}</td></tr></tbody></table></div></section></template>

      <section v-if="view === 'audit'" class="panel"><h2>操作日志 · 共 {{ auditTotal }} 条，最多显示 100 条</h2><div class="table-wrap"><table><thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>资源</th><th>详情</th></tr></thead><tbody><tr v-for="item in audits" :key="item.id"><td>{{ date(item.occurred_at) }}</td><td>{{ item.actor_login ?? '系统／未知用户' }}</td><td class="mono">{{ item.action }}</td><td>{{ item.resource_type ?? '—' }}</td><td class="mono">{{ displayValue(item.detail) }}</td></tr></tbody></table></div><div v-if="!audits.length" class="empty">当前数据库尚无操作日志</div></section>
      <template v-if="view === 'help'">
        <section class="panel"><h2>帮助 · 术语白话</h2><div class="panel-intro">把界面里的名词翻译成动作/后果。各栏目内也有"怎么看？白话解释"折叠提示。</div>
        <dl class="glossary">
          <dt>执行电脑（worker）</dt><dd>真正开浏览器干活的电脑。Hub 只派单，不碰浏览器。</dd>
          <dt>账号组 / 分组</dt><dd>限定"哪个账号的哪个平台"。*＝该客户默认全部；tenant_a:a2:shunqi＝示例企业A2的顺企网。</dd>
          <dt>内容资产</dt><dd>存在公司机数据库的客户稿件/图片，按客户归属，版本保留。不是存在某台电脑。</dd>
          <dt>授权（平台登录态）</dt><dd>让平台账号保持登录（扫码/密码）。与"授权同事看客户"不同。</dd>
          <dt>授权同事</dt><dd>让同事能查看/编辑某客户资料，不涉及平台密码。</dd>
          <dt>登录态检查</dt><dd>只读看看掉没掉线，不发布。</dd>
          <dt>填表验收</dt><dd>把内容填进平台表单但停在提交前，回读比对，不发布。</dd>
          <dt>真实发布</dt><dd>真正对外提交，须确认短语，单独授权。</dd>
          <dt>基础内容检查</dt><dd>标题/正文/字数等技术检查，不代表可发布。</dd>
          <dt>串行 / 可同时处理</dt><dd>一次跑几个任务；1＝跑完一个才下一个。</dd>
          <dt>风控待办</dt><dd>掉线/滑块/扫码需人工处理时自动建的单。</dd>
        </dl></section>
      </template>
    </main>
    </div>
    <div v-if="jobDetailOpen" class="drawer-overlay" @click.self="closeJob">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="任务检查器">
        <div class="drawer-head"><h3>{{ jobDetailOpen.job.payload?.title || jobTypeLabel(jobDetailOpen.job.job_type) }}</h3><button class="ghost" @click="closeJob">关闭</button></div>
        <div class="drawer-meta"><span class="badge" :class="stateClass(jobDetailOpen.job.status)">{{ displayState(jobDetailOpen.job.status) }}</span><span class="mono">{{ jobDetailOpen.job.id }}</span></div>
        <div v-if="jobDetailOpen.job.last_error" class="notice drawer-error">{{ jobDetailOpen.job.last_error }}</div>
        <div v-if="jobDetailOpen.job.result?.publicUrl" class="success-note"><a :href="jobDetailOpen.job.result.publicUrl" target="_blank" rel="noopener noreferrer">对外发布链接</a></div>
        <h4>执行时间线</h4>
        <ol class="timeline">
          <li v-for="(ev, i) in jobDetailOpen.events" :key="i"><span class="tl-dot" :class="ev.event_type.includes('expired') || ev.event_type.includes('failed') ? 'bad' : ev.event_type.includes('completed') || ev.event_type.includes('succeeded') ? 'ok' : 'idle'"></span><span class="tl-type mono">{{ ev.event_type }}</span><span class="tl-time">{{ date(ev.created_at) }}</span></li>
        </ol>
        <div v-if="!jobDetailOpen.events.length" class="empty">暂无事件</div>
        <div class="page-actions" v-if="isAdmin && ['legacy.shunqi.dry_run','content.validate'].includes(jobDetailOpen.job.job_type) && ['DEAD','UNKNOWN','CANCELLED'].includes(jobDetailOpen.job.status)">
          <button class="assign-button" :disabled="loading" @click="requeueJob">重跑只读检查（DLQ 处理）</button>
        </div>
        <p class="panel-intro">填表/发布 lane 不提供重跑，防止重复对外提交；如需重试请新建任务并走人工确认。</p>
      </aside>
    </div>
    <div v-if="publishDialogOpen" class="drawer-overlay" @click.self="publishDialogOpen = false">
      <aside class="drawer publish-dialog" role="dialog" aria-modal="true" aria-label="新建发布任务">
        <div class="drawer-head"><h3>新建发布任务</h3><button class="ghost" @click="publishDialogOpen = false">关闭</button></div>
        <p class="panel-intro">先选模式，再按「企业 → 平台 → 内容」三步创建任务：登录态检查只读不提交；填表验收停在提交前、不发布；真实发布须输入确认短语。仅授权中心已绑定执行电脑且在线的平台可发布。</p>
        <p class="panel-intro pub-model-note">内容属于客户；执行电脑由系统按绑定自动匹配，无需手选。下面三步：选模式→选企业/平台→选内容。</p>
        <div class="pub-modes" role="radiogroup" aria-label="任务模式">
          <button v-for="m in (['probe', 'fill', 'publish'] as const)" :key="m" type="button" class="pub-mode" :class="{ active: pubForm.mode === m, risk: m === 'publish' }" @click="pubForm.mode = m; pubForm.confirmPhrase = ''">
            <span>{{ m === 'probe' ? '登录态检查' : m === 'fill' ? '填表验收' : '真实发布' }}</span>
            <small>{{ m === 'probe' ? '只读·不提交' : m === 'fill' ? '停提交前·不发布' : '高风险·须确认' }}</small>
          </button>
        </div>
        <div class="pub-progress" aria-label="创建步骤">
          <span v-for="s in [1, 2, 3]" :key="s" class="pub-progress-item" :class="{ active: pubStep === s, done: (s === 1 && !!pubForm.tenantId) || (s === 2 && !!pubForm.platform) || (s === 3 && pubCanSubmit) }"><i>{{ s }}</i>{{ s === 1 ? '企业' : s === 2 ? '平台' : '内容/确认' }}</span>
        </div>
        <div class="pub-steps">
          <div class="pub-step" v-show="pubStep === 1">
            <div class="pub-step-head"><span class="pub-num">1</span><span>企业客户</span></div>
            <select id="pub-tenant" v-model="pubForm.tenantId" @change="pubForm.platform = ''; pubForm.assetId = ''"><option value="" disabled>请选择企业</option><option v-for="t in pubTenants" :key="t.id" :value="t.id">{{ t.display_name }}</option></select>
          </div>
          <div class="pub-step" v-show="pubStep === 2">
            <div class="pub-step-head"><span class="pub-num">2</span><span>发布平台</span></div>
            <div v-if="!pubPlatforms.length" class="empty">尚未绑定平台执行电脑，请先到「授权中心」完成绑定与授权。</div>
            <div v-else class="pub-platforms">
              <button v-for="p in pubPlatforms" :key="p.platform" type="button" class="pub-platform" :class="{ active: pubForm.platform === p.platform }" @click="pubForm.platform = p.platform; pubForm.assetId = ''; pubForm.accountCode = pubPlatformItems.find((i) => i.platform === p.platform)?.accountCode ?? ''">
                <span class="pub-platform-name">{{ platformLabel(p.platform) }}</span>
                <span class="pub-platform-sub">{{ p.enterprise }} · {{ p.workerLabel }}</span>
                <span class="badge" :class="p.workerState === 'ONLINE' ? 'success' : 'warning'">{{ p.workerState === 'ONLINE' ? '在线' : '离线' }}</span>
                <span v-if="p.platform !== 'shunqi'" class="badge warning">通道未接入</span>
              </button>
            </div>
            <div class="field" v-if="pubForm.platform" style="margin-top:8px"><label>账号</label><select v-model="pubForm.accountCode"><option v-for="a in pubAccounts" :key="a.accountCode" :value="a.accountCode">{{ a.enterprise }}（{{ a.accountCode }}）</option></select></div>
          </div>
          <div class="pub-step" v-if="pubStep === 3 && pubForm.platform === 'shunqi'">
            <div class="pub-step-head"><span class="pub-num">3</span><span>内容{{ pubForm.mode === 'probe' ? '（检查无需内容）' : '' }}</span></div>
            <template v-if="pubForm.mode !== 'probe'">
              <input v-model="pubAssetQuery" class="pub-search" placeholder="搜索内容标题…" />
              <select id="pub-asset" v-model="pubForm.assetId"><option value="" disabled>请选择资产</option><option v-for="a in pubAssetsFiltered" :key="a.id" :value="a.id">{{ a.title }}</option></select>
              <div v-if="!pubAssetsForTenant.length" class="empty">该企业暂无可用内容资产，请先到「内容资产」上传。</div>
              <div v-if="pubPreview" class="pub-preview">
                <div class="pub-preview-head"><strong>{{ pubPreview.title }}</strong><span class="badge" :class="pubPreview.gate === '基础检查通过' ? 'success' : pubPreview.gate === '基础检查未通过' ? 'danger' : 'warning'">{{ pubPreview.gate }}</span></div>
                <pre>{{ pubPreview.content }}{{ pubPreview.content.length >= 600 ? '…' : '' }}</pre>
              </div>
            </template>
            <div v-if="pubForm.mode === 'publish'" class="field"><label for="pub-confirm">人工确认</label><input id="pub-confirm" v-model="pubForm.confirmPhrase" maxlength="40" :placeholder="'输入「' + (pubItem?.enterprise ?? '示例企业A2') + ' 真实发布」'" /></div>
            <div v-if="pubItem" class="pub-summary">摘要：{{ pubItem.tenantName }} · {{ platformLabel(pubItem.platform) }} · {{ pubForm.mode === 'probe' ? '登录态检查' : pubForm.mode === 'fill' ? '填表验收' : '真实发布' }}<template v-if="pubForm.mode !== 'probe'"> · {{ pubAssets.find((a) => a.id === pubForm.assetId)?.title ?? '未选内容' }}</template></div>
            <div class="notice">闸门：账号组 ACTIVE＋测试租户 REVIEWED＋示例企业A2 旧链暂停（禁双跑）＋确认短语（真实发布）＋发布后实搜新增 ID 并回读对外链接。</div>
          </div>
          <div v-if="pubStep === 3 && pubForm.platform && pubForm.platform !== 'shunqi'" class="notice pub-channel-guide">
            <p>「{{ platformLabel(pubForm.platform) }}」的发布通道尚未接入，当前仅顺企网支持受控发布。你现在可以：</p>
            <div class="pub-guide-actions"><button class="ghost" @click="publishDialogOpen = false; authTenantId = pubForm.tenantId; selectView('auth')">去授权中心检查该平台登录态</button></div>
            <p class="pub-guide-doc">接入流程见 <span class="mono">规范/发布管线-平台定论.md</span>「新增平台接入规范」：补齐执行电脑适配器与闸门后才开放。</p>
          </div>
        </div>
        <div class="page-actions pub-actions">
          <button v-if="pubStep > 1" class="ghost" @click="pubPrev">上一步</button>
          <button v-if="pubStep < 3" class="assign-button" :disabled="!pubStepValid" @click="pubNext">下一步</button>
          <button v-if="pubStep === 3" class="assign-button" :disabled="loading || !pubCanSubmit" @click="submitPublish">{{ pubSubmitLabel }}</button>
          <button class="ghost" @click="publishDialogOpen = false">取消</button>
        </div>
        <p v-if="shunqiResult" class="success-note" role="status">{{ shunqiResult }}</p>
      </aside>
    </div>
    <div v-if="remoteSession" class="drawer-overlay remote-overlay" @click.self="stopRemote">
      <aside class="drawer remote-drawer" role="dialog" aria-modal="true" aria-label="远程接管执行电脑浏览器">
        <div class="drawer-head">
          <h3>远程接管 · {{ remoteSession.tenantName }} · {{ platformLabel(remoteSession.platform) }}</h3>
          <button class="ghost" @click="stopRemote">结束接管</button>
        </div>
        <div class="drawer-meta">
          <span class="badge" :class="remoteStatus === 'ACTIVE' ? 'success' : remoteStatus === 'STOPPED' ? 'danger' : 'warning'">{{ remoteStatus === 'ACTIVE' ? '已连接' : remoteStatus === 'STOPPED' ? '已结束' : '连接中…' }}</span>
          <span class="mono">{{ remoteSession.workerLabel ?? remoteSession.workerId }}</span>
        </div>
        <div class="remote-toolbar">
          <div class="rt-group">
            <button v-if="remoteCaps.includes('clipboard-watch')" class="ghost rt-toggle" :aria-pressed="remoteSyncOn" @click="remoteToggleSync">{{ remoteSyncOn ? '剪贴板同步·开' : '剪贴板同步·关' }}</button>
            <button class="ghost" @click="remoteCopyFromRemote">复制远端文本</button>
            <button class="ghost" @click="remoteSendText">送文本到远端</button>
            <button v-if="remoteClipboardPending" class="ghost rt-pending" @click="remoteCopyPending">远端剪贴板待复制</button>
          </div>
          <button class="ghost" :aria-pressed="remoteFilesOpen" @click="remoteOpenFiles">{{ remoteFilesOpen ? '收起文件' : '文件传输' }}</button>
        </div>
        <div v-if="remoteTextOpen" class="rt-textpop">
          <textarea v-model="remoteTextDraft" rows="3" placeholder="粘贴要送到执行电脑剪贴板的文本（手机号、商户号等），送达后远端直接 Ctrl+V"></textarea>
          <div class="rt-textpop-actions"><button class="assign-button" @click="remoteSendDraft">送到远端剪贴板</button><button class="ghost" @click="remoteTextOpen = false">取消</button></div>
        </div>
        <div v-if="remoteFilesOpen" class="remote-files">
          <div class="rt-head">
            <div class="rt-roots"><button v-for="r in remoteRoots" :key="r.path" class="ghost rt-root" :aria-pressed="remoteActiveRoot?.path === r.path" @click="remoteSelectRoot(r.path)">{{ r.label }}</button></div>
            <div class="rt-crumbs mono" :title="remoteFilesPath">{{ remoteFilesRel || '…' }}</div>
            <button class="ghost" @click="remoteRetryFiles">刷新</button>
          </div>
          <div class="rt-list">
            <div v-if="remoteFilesLoading" class="rt-empty">加载中…</div>
            <div v-else-if="remoteFilesError" class="rt-empty">目录读不了：{{ remoteFilesError }} <button class="ghost" @click="remoteRetryFiles">重试</button></div>
            <template v-else>
              <div v-if="remoteFilesUp" class="rt-row"><a href="#" class="rt-name" @click.prevent="remoteListDir(remoteFilesParent)">↑ 上一级</a><span></span><span></span><span></span></div>
              <div v-for="en in remoteFiles" :key="en.name" class="rt-row">
                <a href="#" class="rt-name" @click.prevent="en.isDir ? remoteListDir(joinRemote(en.name)) : remotePullFile(en)">{{ en.isDir ? '📁' : '📄' }} {{ en.name }}</a>
                <span class="mono rt-size">{{ en.isDir ? '' : fmtSize(en.size) }}</span>
                <span class="mono rt-mtime">{{ fmtTime(en.mtime) }}</span>
                <button v-if="!en.isDir" class="ghost rt-dl" @click="remotePullFile(en)">下载</button>
              </div>
              <div v-if="!remoteFiles.length" class="rt-empty">这个目录是空的。把文件拖到下面或点「选择文件」，即上传到示例企业A机交换目录。</div>
            </template>
          </div>
          <div v-if="remoteCaps.includes('file-push')" class="rt-drop" @dragover.prevent @drop.prevent="remoteUploadFiles($event.dataTransfer?.files)">
            拖文件到这里上传，或 <button class="ghost" @click="rtFileInput?.click()">选择文件</button>（单个≤50MB，落交换目录）
            <input ref="rtFileInput" type="file" multiple style="display:none" @change="remoteUploadFiles(rtFileInput?.files); if (rtFileInput) rtFileInput.value = ''" />
          </div>
          <div v-else class="rt-empty">执行电脑组件较旧：暂只支持下载；上传与剪贴板自动同步需更新 worker。</div>
          <div v-for="(t, tid) in remoteTransfers" :key="tid" class="rt-transfer">
            <span class="rt-name">{{ t.direction === 'up' ? '↑' : '↓' }} {{ t.name }}</span>
            <span class="mono rt-size">{{ t.error ? t.error : Math.min(100, Math.round(t.received / Math.max(1, t.total) * 100)) + '%' }}</span>
            <div class="rt-bar"><i :style="{ width: Math.min(100, Math.round(t.received / Math.max(1, t.total) * 100)) + '%' }"></i></div>
          </div>
        </div>
        <p class="panel-intro">画面来自该客户绑定的执行电脑浏览器（只读中继）。直接用鼠标点击拖动滑块、键盘输入、扫码；剪贴板同步开启后，任一边复制、另一边直接粘贴（仅文本；文件走「文件传输」面板）。完成后点「结束接管」，再回风控待办点「我已处理」触发复核。画面与按键只经加密通道内存中转，不保存。</p>
        <div class="remote-stage">
          <canvas ref="remoteCanvasRef" class="remote-canvas" tabindex="0" @mousedown="remoteMouse($event, 'mousePressed')" @mouseup="remoteMouse($event, 'mouseReleased')" @mousemove="remoteMove" @wheel.prevent="remoteWheel" @keydown="remoteKey" @click="focusRemoteCanvas"></canvas>
          <div v-if="!remoteFrame" class="remote-waiting">{{ remoteStatus === 'STOPPED' ? '会话已结束' : '正在等待执行电脑画面…' }}</div>
        </div>
        <div v-if="remoteNote" style="margin-top:8px"><span class="badge warning">{{ remoteNote }}</span></div>
      </aside>
    </div>
    <div v-if="glossaryOpen" class="drawer-overlay" @click.self="glossaryOpen = false">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="术语表">
        <div class="drawer-head"><h3>帮助 · 术语白话</h3><button class="ghost" @click="glossaryOpen = false">关闭</button></div>
        <dl class="glossary">
          <dt>执行电脑（worker）</dt><dd>真正开浏览器干活的电脑。Hub 只派单，不碰浏览器。</dd>
          <dt>账号组 / 分组</dt><dd>限定"哪个账号的哪个平台"。*＝该客户默认全部；tenant_a:a2:shunqi＝示例企业A2的顺企网。</dd>
          <dt>内容资产</dt><dd>存在公司机数据库的客户稿件/图片，按客户归属，版本保留。不是存在某台电脑。</dd>
          <dt>授权（平台登录态）</dt><dd>让平台账号保持登录（扫码/密码）。与"授权同事看客户"不同。</dd>
          <dt>授权同事</dt><dd>让同事能查看/编辑某客户资料，不涉及平台密码。</dd>
          <dt>登录态检查</dt><dd>只读看看掉没掉线，不发布。</dd>
          <dt>填表验收</dt><dd>把内容填进平台表单但停在提交前，回读比对，不发布。</dd>
          <dt>真实发布</dt><dd>真正对外提交，须确认短语，单独授权。</dd>
          <dt>基础内容检查</dt><dd>标题/正文/字数等技术检查，不代表可发布。</dd>
          <dt>串行 / 可同时处理</dt><dd>一次跑几个任务；1＝跑完一个才下一个。</dd>
          <dt>风控待办</dt><dd>掉线/滑块/扫码需人工处理时自动建的单。</dd>
        </dl>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.remote-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;align-items:center;justify-content:space-between}
.rt-group{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.rt-toggle[aria-pressed="true"]{border-color:#0f766e;color:#0f766e;box-shadow:0 0 0 1px #0f766e}
.rt-pending{border-color:#b45309;color:#b45309}
.rt-textpop{border:1px solid var(--line,#d0d7de);border-radius:10px;padding:10px;margin:0 0 8px;display:flex;flex-direction:column;gap:8px}
.rt-textpop textarea{width:100%;max-width:560px;resize:vertical;font:inherit;padding:6px 8px;border:1px solid var(--line,#d0d7de);border-radius:8px}
.rt-textpop-actions{display:flex;gap:8px;align-items:center}
.remote-files{border:1px solid var(--line,#d0d7de);border-radius:10px;padding:10px;margin-bottom:8px;display:flex;flex-direction:column;gap:8px}
.rt-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.rt-roots{display:flex;gap:6px}
.rt-root{padding:2px 10px}
.rt-root[aria-pressed="true"]{border-color:#0f766e;color:#0f766e}
.rt-crumbs{flex:1;min-width:120px;font-size:12px;color:var(--muted,#64748b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rt-list{max-height:220px;overflow:auto;display:flex;flex-direction:column}
.rt-row{display:grid;grid-template-columns:minmax(0,1fr) 80px 84px 60px;gap:8px;align-items:center;padding:3px 0;border-bottom:1px dashed var(--line,#e2e8f0)}
.rt-row:last-child{border-bottom:none}
.rt-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:inherit;text-decoration:none}
a.rt-name:hover{color:#0f766e}
.rt-size,.rt-mtime{font-size:12px;color:var(--muted,#64748b);text-align:right}
.rt-dl{padding:1px 8px;font-size:12px}
.rt-empty{font-size:12px;color:var(--muted,#64748b);padding:6px 0}
.rt-drop{border:1.5px dashed var(--line,#94a3b8);border-radius:10px;padding:10px;font-size:12px;color:var(--muted,#64748b);display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.rt-transfer{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 8px;font-size:12px;align-items:center}
.rt-bar{grid-column:1/-1;height:4px;border-radius:2px;background:var(--line,#e2e8f0);overflow:hidden}
.rt-bar i{display:block;height:100%;background:#0f766e;transition:width .2s}
.pub-modes{display:flex;gap:8px;margin:0 0 12px}
.pub-mode{flex:1;display:flex;flex-direction:column;gap:2px;padding:8px 10px;border:1px solid var(--line,#e2e8f0);border-radius:10px;background:var(--panel,#fff);cursor:pointer;text-align:left}
.pub-mode small{color:var(--muted,#64748b);font-size:11px}
.pub-mode.active{border-color:#0f766e;box-shadow:0 0 0 1px #0f766e}
.pub-mode.risk.active{border-color:#b91c1c;box-shadow:0 0 0 1px #b91c1c}
.pub-steps{display:flex;flex-direction:column;gap:10px}
.pub-step{margin:0;padding:10px;border:1px solid var(--line,#e2e8f0);border-radius:10px}
.pub-step-head{margin-bottom:6px}
.pub-platforms{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
.pub-platform{padding:8px;display:flex;flex-direction:column;gap:3px;align-items:flex-start}
.pub-search{margin-bottom:6px}
.pub-preview{margin-top:8px;border:1px dashed var(--line,#e2e8f0);border-radius:8px;padding:8px}
.pub-preview-head{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:4px}
.pub-preview pre{margin:0;max-height:140px;overflow:auto;white-space:pre-wrap;font-size:12px;color:var(--muted,#64748b)}
.pub-summary{margin-top:8px;font-size:12px;color:var(--muted,#64748b)}
.pub-channel-guide{flex-direction:column;gap:6px}
.pub-channel-guide p{margin:0}
.pub-guide-actions{display:flex;gap:8px}
.pub-guide-doc{font-size:12px;color:var(--muted,#64748b)}
.w-name{max-width:150px}
.w-id{font-size:11px;color:var(--muted,#64748b);display:inline-block;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.w-caps{max-width:360px;font-size:12px;line-height:1.6}
.w-caps .ghost{padding:2px 8px;font-size:11px}
.plat-badge{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;color:#fff;font-size:12px;font-weight:600;margin-right:8px;vertical-align:middle}
.auth-sub{font-size:13px !important;color:var(--muted,#475569) !important}
.auth-card .ghost{width:100%;box-sizing:border-box}
.field-hint{font-size:11px;color:var(--muted,#64748b);margin-top:4px;line-height:1.5}
.help{margin:0 0 12px;border:1px dashed var(--line,#cbd5e1);border-radius:8px;padding:8px 12px;background:var(--panel,#f8fafc)}
.help summary{cursor:pointer;font-size:12px;color:var(--muted,#475569);font-weight:600}
.help ul{margin:8px 0 0;padding-left:18px;font-size:12px;line-height:1.7;color:var(--muted,#475569)}
.help li{margin:2px 0}
.pub-model-note{margin-bottom:10px}
.pub-progress{display:flex;gap:6px;margin:0 0 12px}
.pub-progress-item{flex:1;display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted,#64748b);padding:6px 8px;border:1px solid var(--line,#e2e8f0);border-radius:8px}
.pub-progress-item i{font-style:normal;width:18px;height:18px;border-radius:50%;background:var(--line,#e2e8f0);color:var(--muted,#475569);display:inline-flex;align-items:center;justify-content:center;font-size:11px}
.pub-progress-item.active{border-color:#0f766e;color:#0f766e;font-weight:600}
.pub-progress-item.active i{background:#0f766e;color:#fff}
.pub-progress-item.done i{background:#0E7C4A;color:#fff}
.glossary{margin:0;font-size:13px;line-height:1.7}
.glossary dt{font-weight:600;margin-top:10px;color:var(--fg,#0f172a)}
.glossary dd{margin:2px 0 0;color:var(--muted,#475569)}
.assignment-form{align-items:end}
.asset-form-grid .field select,.asset-form-grid .field input{max-width:360px}
.assignment-form .field select,.assignment-form .field input{max-width:360px}
.help-link:hover{color:#d7e3ee;text-decoration:underline}
.auth-head{display:flex;align-items:center;gap:8px}
.auth-title{font-weight:600}
.auth-head .badge{margin-left:auto}
.auth-card .auth-sub{display:block;font-size:13px;color:var(--muted,#475569);margin:2px 0 8px}
.auth-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.auth-actions .ghost{width:100%}
.auth-card.st-ok{border-color:#4ade80;background:#f0fdf4}
.auth-card.st-bad{border-color:#f87171;background:#fef2f2}
.auth-card.st-wait{border-color:#fbbf24;background:#fffbeb}
.auth-card.st-idle{border-color:var(--line,#d0d7de)}
.auth-line{font-size:12px;margin:0 0 2px;line-height:1.5}
.auth-line.ok{color:#16a34a}
.auth-line.bad{color:#ea580c}
.auth-line.wait{color:#b45309}
.auth-line.idle{color:var(--muted,#64748b)}
.auth-ago{font-size:12px;color:var(--muted,#94a3b8);margin:0 0 8px}
.soft{border:none;border-radius:8px;padding:7px 10px;font-size:13px;cursor:pointer;width:100%;box-sizing:border-box}
.soft:disabled{opacity:.55;cursor:default}
.soft-blue{background:#dbeafe;color:#1d4ed8}
.soft-blue:hover:not(:disabled){background:#bfdbfe}
.soft-indigo{background:#e0e7ff;color:#4338ca}
.soft-indigo:hover:not(:disabled){background:#c7d2fe}
.soft-wide{background:#eef2ff;color:#4338ca;margin-top:8px}
.soft-wide:hover:not(:disabled){background:#e0e7ff}
</style>
