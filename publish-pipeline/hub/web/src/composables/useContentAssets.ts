import { computed, reactive, ref, type Ref, type ComputedRef } from 'vue';
import { api } from '../api';
import type { ContentAsset, ContentRevision, GateReport, LegacyIndexSummary, Page, Tenant, User } from '../types';

export interface AssetsDeps {
  feedback: { loading: Ref<boolean>; error: Ref<string>; success: Ref<string>; handleError: (r: unknown) => void };
  tenants: Ref<Tenant[]>;
  isAdmin: ComputedRef<boolean>;
  canManageAssets: ComputedRef<boolean>;
  user: Ref<User | null>;
}

// 内容资产视图（自 App.vue 搬入，行为不变）；共享反馈态与跨视图 ref 经 deps 注入。
export function useContentAssets(deps: AssetsDeps) {
  const { loading, error, success, handleError } = deps.feedback;
  const { tenants, isAdmin, canManageAssets, user } = deps;
const assets = ref<ContentAsset[]>([]);
const assetTotal = ref(0);
const selectedAsset = ref<ContentAsset | null>(null);
const pasteForm = reactive({ tenantId: '', title: '', content: '' });
const uploadForm = reactive({ tenantId: '', title: '', filename: '', contentBase64: '' });
const uploadInputKey = ref(0);
const revisionForm = reactive({ title: '', content: '' });
const showArchived = ref(false);
const assetTypeFilter = ref('');
const assetSourceFilter = ref('');
const deleteConfirmTitle = ref('');
const showDeletePanel = ref(false);
const legacyRoots = ref<{ root: string; label: string; exists: boolean }[]>([]);
const legacySubdirs = ref<string[]>([]);
const legacyIndexForm = reactive({ tenantId: '', root: '知识库', directory: '' });
const legacyIndexResult = ref<LegacyIndexSummary | null>(null);
const revisionFileForm = reactive({ filename: '', contentBase64: '' });
const revisionFileInputKey = ref(0);
const selectedGateReport = computed(() => {
  const report = selectedAsset.value?.current_revision.gate_result;
  return report && 'status' in report ? report as GateReport : null;
});
const assetContentPreview = computed(() => {
  const content = selectedAsset.value?.content ?? '';
  return content.length > 12000 ? `${content.slice(0, 12000)}\n\n……正文预览已截断，完整内容仍按原版本保存。` : content;
});
function assetListSuffix(): string {
  let suffix = showArchived.value ? '&status=ALL' : '';
  if (assetTypeFilter.value) suffix += `&asset_type=${assetTypeFilter.value}`;
  if (assetSourceFilter.value) suffix += `&source=${assetSourceFilter.value}`;
  return suffix;
}

async function loadAssets() {
  const result = await api<Page<ContentAsset>>(`/content-assets?limit=100${assetListSuffix()}`);
  assets.value = result.items;
  assetTotal.value = result.total;
}

async function openAsset(id: string, resetEditor = true) {
  loading.value = true;
  error.value = '';
  try {
    const previous = selectedAsset.value;
    const item = (await api<{ item: ContentAsset }>(`/content-assets/${encodeURIComponent(id)}`)).item;
    selectedAsset.value = item;
    if (resetEditor || !previous || previous.id !== item.id) {
      revisionForm.title = item.title;
      revisionForm.content = item.content ?? '';
    }
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function finishAssetCreate(result: { item: ContentAsset; duplicate: boolean }) {
  success.value = result.duplicate
    ? result.item.status === 'ARCHIVED'
      ? `相同内容位于已归档资产“${result.item.title}”，没有重复建档；如需继续使用，请在详情中恢复。`
      : '检测到相同内容，已返回原有资产，没有重复建档。'
    : `已保存“${result.item.title}”，内容版本为 v${result.item.current_revision.revision_number}。`;
  await loadAssets();
  await openAsset(result.item.id);
}

async function createPasteAsset() {
  if (!pasteForm.tenantId || !pasteForm.title.trim() || !pasteForm.content.trim()) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: ContentAsset; duplicate: boolean }>('/content-assets/paste', {
      method: 'POST', body: JSON.stringify(pasteForm),
    });
    pasteForm.title = '';
    pasteForm.content = '';
    await finishAssetCreate(result);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

function fileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.onload = () => {
      const value = String(reader.result ?? '');
      resolve(value.slice(value.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

const UPLOAD_KINDS: { pattern: RegExp; maxBytes: number; label: string }[] = [
  { pattern: /\.(?:md|markdown|txt)$/i, maxBytes: 1024 * 1024, label: '文本（不超过 1 MiB）' },
  { pattern: /\.docx$/i, maxBytes: 8 * 1024 * 1024, label: 'DOCX（不超过 8 MiB）' },
  { pattern: /\.(?:png|jpe?g|gif|webp)$/i, maxBytes: 5 * 1024 * 1024, label: '图片（不超过 5 MiB）' },
];
async function selectUploadFile(event: Event) {
  error.value = '';
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const kind = UPLOAD_KINDS.find((item) => item.pattern.test(file.name));
  if (!kind || file.size > kind.maxBytes) {
    uploadForm.filename = '';
    uploadForm.contentBase64 = '';
    error.value = kind ? `文件超过${kind.label}的大小限制` : '只支持 .md、.markdown、.txt、.docx 与 PNG/JPEG/WebP/GIF 图片';
    return;
  }
  try {
    uploadForm.contentBase64 = await fileBase64(file);
    uploadForm.filename = file.name;
    if (!uploadForm.title.trim()) uploadForm.title = file.name.replace(/\.[^.]+$/i, '');
  } catch (reason) {
    handleError(reason);
  }
}

async function createUploadAsset() {
  if (!uploadForm.tenantId || !uploadForm.title.trim() || !uploadForm.filename || !uploadForm.contentBase64) return;
  loading.value = true;
  error.value = '';
  try {
    const endpoint = /\.docx$/i.test(uploadForm.filename) ? '/content-assets/upload-docx'
      : /\.(?:png|jpe?g|gif|webp)$/i.test(uploadForm.filename) ? '/content-assets/upload-image'
      : '/content-assets/upload';
    const result = await api<{ item: ContentAsset; duplicate: boolean }>(endpoint, {
      method: 'POST', body: JSON.stringify(uploadForm),
    });
    uploadForm.title = '';
    uploadForm.filename = '';
    uploadForm.contentBase64 = '';
    uploadInputKey.value += 1;
    await finishAssetCreate(result);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function validateAsset() {
  if (!selectedAsset.value) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: { id: string; rulePack: { version: string } } }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/validate`,
      { method: 'POST', body: '{}' },
    );
    success.value = `基础内容检查已创建，规则版本 ${result.item.rulePack.version}。请稍后刷新查看报告；本操作不会发布。`;
    await openAsset(selectedAsset.value.id, false);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function saveRevision() {
  if (!selectedAsset.value || !revisionForm.content.trim()) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: ContentAsset; duplicate: boolean }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/revisions`,
      { method: 'POST', body: JSON.stringify({ title: revisionForm.title, content: revisionForm.content }) },
    );
    success.value = result.duplicate
      ? '正文与当前版本相同，没有新增版本。'
      : `已保存为新版本 v${result.item.current_revision.revision_number}，旧版本正文与检查报告仍保留。`;
    revisionForm.title = result.item.title;
    revisionForm.content = result.item.content ?? revisionForm.content;
    await loadAssets();
    await openAsset(result.item.id, false);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function archiveAsset() {
  if (!selectedAsset.value) return;
  if (!window.confirm('归档后该资产默认不出现在列表，不能追加版本或发起检查；历史版本和检查报告会保留。确定归档？')) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: ContentAsset; already: boolean }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/archive`,
      { method: 'POST', body: '{}' },
    );
    success.value = result.already ? '该资产已经是归档状态。' : '资产已归档：默认列表隐藏，历史版本与检查报告保留。';
    await loadAssets();
    await openAsset(result.item.id, false);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function restoreAsset() {
  if (!selectedAsset.value) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: ContentAsset; already: boolean }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/restore`,
      { method: 'POST', body: '{}' },
    );
    success.value = result.already ? '该资产已经是可用状态。' : '资产已恢复：可继续追加版本和发起基础检查。';
    await loadAssets();
    await openAsset(result.item.id, false);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

function isDocx(asset: ContentAsset): boolean {
  return asset.current_revision.media_type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
}
function assetTypeLabel(asset: ContentAsset): string {
  if (asset.asset_type === 'IMAGE') return '图片';
  if (isDocx(asset)) return 'DOCX 文档';
  return asset.asset_type === 'ARTICLE' ? '文章' : '文档';
}
function assetFileUrl(asset: ContentAsset): string {
  return `/api/v1/content-assets/${encodeURIComponent(asset.id)}/file?rev=${encodeURIComponent(asset.current_revision.id)}`;
}
function canDeleteAsset(asset: ContentAsset): boolean {
  return canManageAssets.value && (isAdmin.value || asset.created_by === user.value?.id);
}
async function deleteAsset() {
  if (!selectedAsset.value) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ deleted: { title: string; revisions: number } }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/delete`,
      { method: 'POST', body: JSON.stringify({ confirmTitle: deleteConfirmTitle.value }) },
    );
    success.value = `已彻底删除“${result.deleted.title}”及其 ${result.deleted.revisions} 个版本。${selectedAsset.value?.reuse_mode === 'REFERENCE' ? '旧文件索引的原件不受影响。' : ''}`;
    selectedAsset.value = null;
    showDeletePanel.value = false;
    deleteConfirmTitle.value = '';
    await loadAssets();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}
async function selectRevisionFile(event: Event) {
  error.value = '';
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file || !selectedAsset.value) return;
  const isImage = selectedAsset.value.asset_type === 'IMAGE';
  const pattern = isImage ? /\.(?:png|jpe?g|gif|webp)$/i : /\.docx$/i;
  const maxBytes = isImage ? 5 * 1024 * 1024 : 8 * 1024 * 1024;
  if (!pattern.test(file.name) || file.size > maxBytes) {
    revisionFileForm.filename = '';
    revisionFileForm.contentBase64 = '';
    error.value = isImage ? '请选择不超过 5 MiB 的 PNG/JPEG/WebP/GIF 图片' : '请选择不超过 8 MiB 的 .docx 文件';
    return;
  }
  try {
    revisionFileForm.contentBase64 = await fileBase64(file);
    revisionFileForm.filename = file.name;
  } catch (reason) {
    handleError(reason);
  }
}
async function uploadFileRevision() {
  if (!selectedAsset.value || !revisionFileForm.filename || !revisionFileForm.contentBase64) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ item: ContentAsset; duplicate: boolean }>(
      `/content-assets/${encodeURIComponent(selectedAsset.value.id)}/file-revision`,
      { method: 'POST', body: JSON.stringify(revisionFileForm) },
    );
    success.value = result.duplicate ? '相同文件已是当前版本，没有重复新增。' : `已上传新版本 v${result.item.current_revision.revision_number}，旧版本文件仍保留。`;
    revisionFileForm.filename = '';
    revisionFileForm.contentBase64 = '';
    revisionFileInputKey.value += 1;
    await loadAssets();
    await openAsset(result.item.id, false);
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}
async function runLegacyIndex() {
  if (!legacyIndexForm.tenantId || !legacyIndexForm.directory.trim()) return;
  loading.value = true;
  error.value = '';
  try {
    const directory = `${legacyIndexForm.root}/${legacyIndexForm.directory.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}`;
    const result = await api<{ item: LegacyIndexSummary }>('/content-assets/legacy-index', {
      method: 'POST', body: JSON.stringify({ tenantId: legacyIndexForm.tenantId, directory }),
    });
    legacyIndexResult.value = result.item;
    success.value = `索引完成：新登记 ${result.item.registered} 项，刷新 ${result.item.refreshed} 项，未变化 ${result.item.unchanged} 项。原件未被修改。`;
    await loadAssets();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}
function revisionGateStatus(item: ContentRevision): string {
  const status = item.gate_result && 'status' in item.gate_result ? item.gate_result.status : null;
  return status === 'PASS' ? '基础检查通过' : status === 'FAIL' ? '基础检查未通过' : '尚未检查';
}
function revisionGateClass(item: ContentRevision): string {
  const status = item.gate_result && 'status' in item.gate_result ? item.gate_result.status : null;
  return status === 'PASS' ? 'success' : status === 'FAIL' ? 'danger' : 'warning';
}

function assetSource(asset: ContentAsset): string {
  if (asset.source === 'PASTE') return '粘贴创建';
  if (asset.source === 'UPLOAD') return '文件上传';
  return asset.reuse_mode === 'REFERENCE' ? '旧文件索引' : '旧系统导入';
}
function assetGateStatus(asset: ContentAsset): string {
  const status = asset.current_revision.gate_result && 'status' in asset.current_revision.gate_result
    ? asset.current_revision.gate_result.status : null;
  return status === 'PASS' ? '基础检查通过' : status === 'FAIL' ? '基础检查未通过' : '尚未检查';
}
function assetGateClass(asset: ContentAsset): string {
  const status = asset.current_revision.gate_result && 'status' in asset.current_revision.gate_result
    ? asset.current_revision.gate_result.status : null;
  return status === 'PASS' ? 'success' : status === 'FAIL' ? 'danger' : 'warning';
}

async function loadLegacySubdirs() {
  try {
    legacySubdirs.value = (await api<{ items: string[] }>(`/content-assets/legacy-index/subdirs?root=${encodeURIComponent(legacyIndexForm.root)}`)).items;
  } catch {
    legacySubdirs.value = [];
  }
}

  async function loadAssetsView() {
    const [assetPage, tenantPage] = await Promise.all([
      api<Page<ContentAsset>>(`/content-assets?limit=100${assetListSuffix()}`), api<{ items: Tenant[] }>('/tenants'),
    ]);
    assets.value = assetPage.items;
    assetTotal.value = assetPage.total;
    tenants.value = tenantPage.items;
    if (isAdmin.value) {
      legacyRoots.value = (await api<{ items: { root: string; label: string; exists: boolean }[] }>('/content-assets/legacy-index/roots')).items;
      await loadLegacySubdirs();
    }
  }
  return { assets, assetTotal, selectedAsset, pasteForm, uploadForm, uploadInputKey, revisionForm, showArchived, assetTypeFilter, assetSourceFilter, deleteConfirmTitle, showDeletePanel, legacyRoots, legacySubdirs, legacyIndexForm, legacyIndexResult, revisionFileForm, revisionFileInputKey, selectedGateReport, assetContentPreview, loadAssets, openAsset, createPasteAsset, selectUploadFile, createUploadAsset, validateAsset, saveRevision, archiveAsset, restoreAsset, isDocx, assetTypeLabel, assetFileUrl, canDeleteAsset, deleteAsset, selectRevisionFile, uploadFileRevision, runLegacyIndex, revisionGateStatus, revisionGateClass, assetSource, assetGateStatus, assetGateClass, loadLegacySubdirs, loadAssetsView };
}
