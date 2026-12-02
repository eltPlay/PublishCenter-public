import { ref } from 'vue';
import { api, ApiError } from '../api';
import type { Reconciliation } from '../types';

// 旧数据导入视图（自 App.vue 搬入）。
export function useReconciliation() {
  const reconciliation = ref<Reconciliation | null>(null);
  const reconImportRequired = ref(false);
  async function loadReconView() {
    try {
      reconciliation.value = await api<Reconciliation>('/reconciliation');
      reconImportRequired.value = false;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DATABASE_IMPORT_REQUIRED') { reconImportRequired.value = true; reconciliation.value = null; }
      else throw e;
    }
  }
  return { reconciliation, reconImportRequired, loadReconView };
}
