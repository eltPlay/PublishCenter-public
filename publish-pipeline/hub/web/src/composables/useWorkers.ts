import { computed, reactive, ref, type Ref, type ComputedRef } from 'vue';
import { api } from '../api';
import { type PlatformEntry } from '../labels';
import type { ContentAsset, ExecutionJob, Page, Tenant, Worker, WorkerBinding } from '../types';

export interface WorkersDeps {
  feedback: { loading: Ref<boolean>; error: Ref<string>; success: Ref<string>; handleError: (r: unknown) => void };
  tenants: Ref<Tenant[]>;
  platformCatalog: Ref<PlatformEntry[]>;
  executionJobs: Ref<ExecutionJob[]>;
  isAdmin: ComputedRef<boolean>;
  loadQueueStats: () => Promise<void>;
}

// 「一台机服务了谁」聚合结果：只统计已启用规则；数据复用 workerBindings，不加 API、不改库表。
export interface WorkerServiceSummary { tenantCount: number; ruleCount: number; bindings: WorkerBinding[] }

// 执行电脑视图（自 App.vue 搬入，行为不变）：在线状态/分配规则/连通性/顺企验收；共享态经 deps 注入。
export function useWorkers(deps: WorkersDeps) {
  const { loading, error, handleError } = deps.feedback;
  const { tenants, platformCatalog, executionJobs, isAdmin, loadQueueStats } = deps;
  const workers = ref<Worker[]>([]);
  const workerBindings = ref<WorkerBinding[]>([]);
const bindingResult = ref('');
const bindingForm = reactive({ tenantId: '', groupKey: '*', workerId: '', capabilities: [] as string[] });
const syntheticResult = ref('');
const syntheticForm = reactive({ targetWorkerId: '', title: '手动连通性验收', message: 'company-lan-controlled-worker-ok' });
const shunqiForm = reactive({ targetWorkerId: '', mode: 'probe' as 'probe' | 'fill' | 'publish', assetId: '', confirmPhrase: '', accountLabel: '' });
const shunqiResult = ref('');
const shunqiAssets = ref<{ id: string; title: string }[]>([]);
const shunqiWorkers = ref<Worker[]>([]);
const bindingWorkers = computed(() => workers.value.filter((worker) => worker.state === 'ONLINE' && worker.max_concurrency > 0));
const bindingCapabilityOptions = computed(() => bindingWorkers.value.find((worker) => worker.id === bindingForm.workerId)?.capabilities ?? []);
const eligibleWorkers = computed(() => workers.value.filter((worker) => (
  worker.state === 'ONLINE' && worker.max_concurrency > 0 && worker.capabilities.includes('synthetic.echo')
)));
const shunqiCapability = computed(() => (shunqiForm.mode === 'fill' ? 'legacy.shunqi.fill_only' : shunqiForm.mode === 'publish' ? 'legacy.shunqi.publish' : 'legacy.shunqi.dry_run'));
const eligibleShunqiWorkers = computed(() => shunqiWorkers.value.filter((worker) => (
  worker.state === 'ONLINE' && worker.max_concurrency > 0 && worker.capabilities.includes(shunqiCapability.value)
)));
// 并发边界（交接 20261130 §11）：一台机可绑多客户，但 claim 按 max_concurrency 串行领取、执行层单循环；
// 勿为并行调高并发——CDP 端口按平台固定、profile 按企业隔离，同平台跨企业会互相杀浏览器，极端情况发错账号。
const bindingsByWorker = computed<Record<string, WorkerServiceSummary>>(() => {
  const grouped: Record<string, WorkerBinding[]> = {};
  for (const binding of workerBindings.value) {
    if (!binding.enabled) continue;
    (grouped[binding.worker_id] ??= []).push(binding);
  }
  const summary: Record<string, WorkerServiceSummary> = {};
  for (const [workerId, bindings] of Object.entries(grouped)) {
    summary[workerId] = { tenantCount: new Set(bindings.map((b) => b.tenant_id)).size, ruleCount: bindings.length, bindings };
  }
  return summary;
});
const workerDetailOpen = ref('');
function toggleWorkerDetail(workerId: string) { workerDetailOpen.value = workerDetailOpen.value === workerId ? '' : workerId; }
// 合成测试件（仅 synthetic.echo 能力）默认隐藏，连通性验收完不再占主表；可手动显示。
const showTestWorkers = ref(false);
function isTestWorker(w: Worker) { return w.capabilities.length === 1 && w.capabilities[0] === 'synthetic.echo'; }
const visibleWorkers = computed(() => workers.value.filter((w) => showTestWorkers.value || !isTestWorker(w)));
const capExpanded = ref('');
function toggleCap(workerId: string) { capExpanded.value = capExpanded.value === workerId ? '' : workerId; }

function onBindingWorkerChange() { bindingForm.capabilities = []; }
async function refreshBindings() { workerBindings.value = (await api<{ items: WorkerBinding[] }>('/worker-bindings')).items; }
async function assignShunqi() {
  if (!eligibleShunqiWorkers.value.some((worker) => worker.id === shunqiForm.targetWorkerId)) {
    error.value = '请选择在线且支持该验收模式的执行电脑';
    return;
  }
  loading.value = true;
  error.value = '';
  shunqiResult.value = '';
  try {
    const route = shunqiForm.mode === 'fill' ? '/execution-jobs/shunqi-fill-only' : shunqiForm.mode === 'publish' ? '/execution-jobs/shunqi-publish' : '/execution-jobs/shunqi-dry-run';
    const body: Record<string, string> = { targetWorkerId: shunqiForm.targetWorkerId };
    if (shunqiForm.mode !== 'probe') body.assetId = shunqiForm.assetId;
    if (shunqiForm.mode === 'publish') body.confirmPhrase = shunqiForm.confirmPhrase;
if (shunqiForm.accountLabel) body.accountLabel = shunqiForm.accountLabel;
    const created = await api<{ id: string; groupKey: string }>(route, { method: 'POST', body: JSON.stringify(body) });
    shunqiResult.value = shunqiForm.mode === 'probe'
      ? `顺企登录态检查已分配，任务编号 ${created.id}（${created.groupKey}）。仅探测登录态，不提交、不存草稿、单次执行。`
      : shunqiForm.mode === 'fill'
        ? `顺企填表验收已分配，任务编号 ${created.id}。填表后停在提交前，回读比对标题与正文；不提交、不传图、不存草稿。`
        : `顺企真实发布试切已分配，任务编号 ${created.id}。发布后实搜新增 ID 并回读对外链接；结果见最近执行记录。`;
    shunqiForm.targetWorkerId = '';
    shunqiForm.confirmPhrase = '';
    executionJobs.value = (await api<{ items: ExecutionJob[] }>('/execution-jobs?limit=20')).items;
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function saveBinding() {
  if (!bindingForm.tenantId || !bindingForm.groupKey.trim() || !bindingForm.workerId || !bindingForm.capabilities.length) {
    error.value = '请完整选择企业、账号组、执行电脑和至少一项任务能力';
    return;
  }
  loading.value = true;
  error.value = '';
  bindingResult.value = '';
  try {
    const saved = await api<{ id: string; groupKey: string }>('/worker-bindings', {
      method: 'PUT',
      body: JSON.stringify({ tenantId: bindingForm.tenantId, groupKey: bindingForm.groupKey, workerId: bindingForm.workerId, capabilities: bindingForm.capabilities }),
    });
    bindingResult.value = `分配规则已保存：${saved.groupKey}，只影响之后创建的任务`;
    bindingForm.capabilities = [];
    await refreshBindings();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function disableBinding(binding: WorkerBinding) {
  if (!window.confirm(`停用 ${binding.tenant_name} / ${binding.group_key} 的分配规则后，该组新任务会停止。继续吗？`)) return;
  loading.value = true;
  error.value = '';
  try {
    await api(`/worker-bindings/${encodeURIComponent(binding.id)}/disable`, { method: 'POST' });
    bindingResult.value = `已停用 ${binding.group_key}；既有任务不变，新任务不会自动改派`;
    await refreshBindings();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function assignSynthetic() {
  if (!eligibleWorkers.value.some((worker) => worker.id === syntheticForm.targetWorkerId)) {
    error.value = '请选择在线且支持连通性测试的执行电脑';
    return;
  }
  loading.value = true;
  error.value = '';
  syntheticResult.value = '';
  try {
    const created = await api<{ id: string; targetWorkerId: string }>('/execution-jobs/synthetic', {
      method: 'POST',
      body: JSON.stringify({ targetWorkerId: syntheticForm.targetWorkerId, title: syntheticForm.title, message: syntheticForm.message }),
    });
    syntheticResult.value = `连通性测试已分配，任务编号 ${created.id}。本操作不会发布内容。`;
    syntheticForm.targetWorkerId = '';
    executionJobs.value = (await api<{ items: ExecutionJob[] }>('/execution-jobs?limit=20')).items;
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

  async function loadWorkersView() {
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
  return { workers, visibleWorkers, showTestWorkers, capExpanded, toggleCap, workerBindings, bindingsByWorker, workerDetailOpen, toggleWorkerDetail, bindingResult, bindingForm, syntheticResult, syntheticForm, shunqiForm, shunqiResult, shunqiAssets, shunqiWorkers, bindingWorkers, bindingCapabilityOptions, eligibleWorkers, shunqiCapability, eligibleShunqiWorkers, onBindingWorkerChange, refreshBindings, assignShunqi, saveBinding, disableBinding, assignSynthetic, loadWorkersView };
}
