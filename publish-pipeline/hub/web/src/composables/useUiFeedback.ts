import { ref } from 'vue';
import { ApiError } from '../api';

// 共享 UI 反馈态（loading/error/success/handleError），收口自 App.vue，供各视图 composable 注入复用。
export function useUiFeedback(onUnauthorized: () => void) {
  const loading = ref(false);
  const error = ref('');
  const success = ref('');
  function handleError(reason: unknown) {
    if (reason instanceof ApiError && reason.status === 401) onUnauthorized();
    error.value = reason instanceof Error ? reason.message : '加载失败';
  }
  return { loading, error, success, handleError };
}
