import { ref } from 'vue';
import { api } from '../api';
import type { AuditItem, Page } from '../types';

// 操作日志视图（自 App.vue 搬入）。
export function useAudit() {
  const audits = ref<AuditItem[]>([]);
  const auditTotal = ref(0);
  async function loadAuditView() {
    const result = await api<Page<AuditItem>>('/audit-logs?limit=100');
    audits.value = result.items;
    auditTotal.value = result.total;
  }
  return { audits, auditTotal, loadAuditView };
}
