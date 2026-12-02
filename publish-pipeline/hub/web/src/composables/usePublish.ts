import { computed, reactive, ref, watch, type Ref } from 'vue';
import { api } from '../api';
import { type PlatformEntry } from '../labels';
import type { AuthItem } from './useAuthCenter';
import type { Attempt, ContentAsset, Delivery, Intent, Job, Page, Worker } from '../types';

export interface PublishDeps {
  feedback: { loading: Ref<boolean>; error: Ref<string>; success: Ref<string>; handleError: (r: unknown) => void };
  authContext: Ref<{ tenants: { id: string; display_name: string }[]; items: AuthItem[] }>;
  platformCatalog: Ref<PlatformEntry[]>;
  workers: Ref<any[]>;
  shunqiWorkers: Ref<Worker[]>;
  shunqiForm: { targetWorkerId: string; mode: 'probe' | 'fill' | 'publish'; assetId: string; confirmPhrase: string; accountLabel: string };
  shunqiResult: Ref<string>;
  assignShunqi: () => Promise<void>;
  selectView: (v: 'jobs') => void;
}

// 发布管理视图＋新建发布任务引导弹窗。弹窗为「模式→企业→平台→内容(搜索/预览)→摘要确认」向导；
// 真实发布闸门不变（仅顺企＋确认短语），探测/填表为只读/停提交前验收。跨视图态经 deps 注入。
export function usePublish(deps: PublishDeps) {
  const { loading, error, handleError } = deps.feedback;
  const { authContext, platformCatalog, workers, shunqiWorkers, shunqiForm, shunqiResult, assignShunqi, selectView } = deps;
  const jobs = ref<Job[]>([]);
  const jobTotal = ref(0);
  const jobStatus = ref('');
  const intents = ref<Intent[]>([]);
  const attempts = ref<Attempt[]>([]);
  const deliveries = ref<Delivery[]>([]);
  const deliveryTotal = ref(0);
  const publishDialogOpen = ref(false);
  const pubForm = reactive({ tenantId: '', platform: '', accountCode: '', mode: 'probe' as 'probe' | 'fill' | 'publish', assetId: '', confirmPhrase: '' });
  const pubAssets = ref<{ id: string; title: string; tenant_id: string }[]>([]);
  const pubAssetQuery = ref('');
  const pubPreview = ref<{ title: string; content: string; gate: string } | null>(null);
  const pubTenants = computed(() => authContext.value?.tenants ?? []);
  const pubPlatformItems = computed(() => (authContext.value?.items ?? []).filter((i) => i.tenantId === pubForm.tenantId));
  const pubPlatforms = computed(() => [...new Map(pubPlatformItems.value.map((i) => [i.platform, i])).values()]);
  const pubAccounts = computed(() => pubPlatformItems.value.filter((i) => i.platform === pubForm.platform));
const pubItem = computed(() => pubAccounts.value.find((i) => i.accountCode === pubForm.accountCode) ?? pubAccounts.value[0] ?? null);
  const pubAssetsForTenant = computed(() => pubAssets.value.filter((a) => a.tenant_id === pubForm.tenantId));
  const pubAssetsFiltered = computed(() => {
    const q = pubAssetQuery.value.trim();
    return q ? pubAssetsForTenant.value.filter((a) => a.title.includes(q)) : pubAssetsForTenant.value;
  });
  const pubCanSubmit = computed(() => {
    const base = !!pubItem.value && pubItem.value.platform === 'shunqi';
    if (pubForm.mode === 'probe') return base;
    if (pubForm.mode === 'fill') return base && !!pubForm.assetId;
    return base && !!pubForm.assetId && pubForm.confirmPhrase === (pubItem.value?.enterprise ?? '示例企业A2') + ' 真实发布';
  });
  const pubSubmitLabel = computed(() => (pubForm.mode === 'probe' ? '确认分配登录态检查' : pubForm.mode === 'fill' ? '确认分配填表验收' : '确认真实发布试切'));
// 引导式分步：1 企业 → 2 平台 → 3 内容/确认；按步校验，未满足不能下一步。
const pubStep = ref(1);
const pubStepValid = computed(() => (pubStep.value === 1 ? !!pubForm.tenantId : pubStep.value === 2 ? !!pubForm.platform : pubCanSubmit.value));
function pubNext() { if (pubStepValid.value && pubStep.value < 3) pubStep.value += 1; }
function pubPrev() { if (pubStep.value > 1) pubStep.value -= 1; }

  watch(() => pubForm.assetId, async (id) => {
    if (!id) { pubPreview.value = null; return; }
    try {
      const r = await api<{ item: ContentAsset }>(`/content-assets/${encodeURIComponent(id)}`);
      const g = r.item.current_revision.gate_result;
      const status = g && 'status' in g ? g.status : null;
      pubPreview.value = {
        title: r.item.title,
        content: (r.item.content ?? '').slice(0, 600),
        gate: status === 'PASS' ? '基础检查通过' : status === 'FAIL' ? '基础检查未通过' : '尚未检查',
      };
    } catch { pubPreview.value = null; }
  });

  async function startNewPublish() {
    pubForm.tenantId = ''; pubForm.platform = ''; pubForm.accountCode = ''; pubForm.mode = 'probe'; pubForm.assetId = ''; pubForm.confirmPhrase = ''; pubStep.value = 1;
    pubAssetQuery.value = ''; pubPreview.value = null;
    shunqiResult.value = '';
    publishDialogOpen.value = true;
    try {
      const [ctx, assetPage, workerPage, catalogPage, shunqiWorkerPage] = await Promise.all([
        api<{ tenants: { id: string; display_name: string }[]; items: AuthItem[] }>('/auth-context'),
        api<Page<ContentAsset>>('/content-assets?limit=200'),
        api<{ items: any }>('/workers'),
        platformCatalog.value.length ? Promise.resolve({ items: platformCatalog.value }) : api<{ items: PlatformEntry[] }>('/platform-catalog'),
        api<{ items: Worker[] }>('/shunqi-eligible-workers'),
      ]);
      authContext.value = ctx;
      pubAssets.value = assetPage.items.filter((a) => a.status === 'ACTIVE' && a.asset_type !== 'IMAGE').map((a) => ({ id: a.id, title: a.title, tenant_id: a.tenant_id }));
      workers.value = workerPage.items;
      shunqiWorkers.value = shunqiWorkerPage.items;
      platformCatalog.value = catalogPage.items;
      const withItems = ctx.tenants.find((t) => ctx.items.some((i) => i.tenantId === t.id));
      pubForm.tenantId = (withItems ?? ctx.tenants[0])?.id ?? '';
    } catch (reason) { handleError(reason); }
  }

  async function submitPublish() {
    const item = pubItem.value;
    if (!item || item.platform !== 'shunqi') { error.value = '该平台发布通道尚未接入，当前仅顺企网支持受控发布'; return; }
    shunqiForm.mode = pubForm.mode;
    shunqiForm.targetWorkerId = item.workerId;
shunqiForm.accountLabel = item.enterprise;
    shunqiForm.assetId = pubForm.mode === 'probe' ? '' : pubForm.assetId;
    shunqiForm.confirmPhrase = pubForm.mode === 'publish' ? pubForm.confirmPhrase : '';
    await assignShunqi();
    if (!error.value) { publishDialogOpen.value = false; selectView('jobs'); }
  }
  function intentFor(attempt: Attempt): Intent | undefined { return intents.value.find((intent) => intent.id === attempt.intent_id); }
  async function loadJobsView() {
    const suffix = jobStatus.value ? `&status=${encodeURIComponent(jobStatus.value)}` : '';
    const [jobPage, intentPage, attemptPage, deliveryPage] = await Promise.all([
      api<Page<Job>>(`/jobs?limit=100${suffix}`),
      api<Page<Intent>>('/publish-intents?limit=100'),
      api<Page<Attempt>>('/publish-attempts?limit=100'),
      api<Page<Delivery>>('/delivery-items?limit=100'),
    ]);
    jobs.value = jobPage.items;
    jobTotal.value = jobPage.total;
    intents.value = intentPage.items;
    attempts.value = attemptPage.items;
    deliveries.value = deliveryPage.items;
    deliveryTotal.value = deliveryPage.total;
  }
  return { publishDialogOpen, pubForm, pubAssets, pubAssetQuery, pubPreview, pubTenants, pubPlatformItems, pubPlatforms, pubAccounts, pubItem, pubAssetsForTenant, pubAssetsFiltered, pubCanSubmit, pubSubmitLabel, pubStep, pubStepValid, pubNext, pubPrev, startNewPublish, submitPublish, jobs, jobTotal, jobStatus, intents, attempts, deliveries, deliveryTotal, intentFor, loadJobsView };
}