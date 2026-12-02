import { ref } from 'vue';
import { api, ApiError } from '../api';
import type { ExecutionJob, Overview } from '../types';

// 工作首页视图（自 App.vue 搬入）；含 DATABASE_IMPORT_REQUIRED 降级分支。
export function useOverview(deps: { loadQueueStats: () => Promise<void> }) {
  const overview = ref<Overview | null>(null);
  const importRequired = ref(false);
  const overviewJobs = ref<ExecutionJob[]>([]);
  async function loadOverviewView() {
    try {
      overview.value = await api<Overview>('/overview');
      await deps.loadQueueStats();
      importRequired.value = false;
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'DATABASE_IMPORT_REQUIRED') {
        importRequired.value = true;
        overview.value = null;
        try {
          overviewJobs.value = (await api<{ items: ExecutionJob[] }>('/execution-jobs?limit=8')).items;
          await deps.loadQueueStats();
        } catch {
          overviewJobs.value = [];
        }
      } else throw reason;
    }
  }
  return { overview, importRequired, overviewJobs, loadOverviewView };
}
