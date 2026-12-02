import { reactive, ref } from 'vue';
import { api } from '../api';
import { platformLabel } from '../labels';

// 风控待办：按客户归属分派同事；「我已处理」触发只读复核闭环（自 App.vue 搬入，行为不变）。
export function useRiskTickets() {
// 1128 r29 M0：风控待办——按客户归属分派同事；「我已处理」触发只读复核闭环。
interface RiskTicket { id: string; tenant_id: string; tenant_name: string; platform: string; enterprise: string | null; account_code: string | null; worker_id: string; worker_label: string; worker_state: string; job_id: string | null; screenshot: string | null; note: string | null; status: string; created_at: string; }
const riskTickets = ref<RiskTicket[]>([]);
const riskBusy = reactive<Record<string, boolean>>({});
const riskFlash = ref('');
async function loadRisk() {
  try { riskTickets.value = (await api<{ items: RiskTicket[] }>('/risk-tickets')).items; }
  catch { riskTickets.value = []; }
}
async function resolveRisk(t: RiskTicket) {
  riskBusy[t.id] = true;
  try {
    const r = await api<{ ok: boolean; probeJobId: string | null }>(`/risk-tickets/${t.id}/resolve`, { method: 'POST', body: '{}' });
    riskFlash.value = r.probeJobId ? `已处理「${t.tenant_name} · ${platformLabel(t.platform)}」，复核任务已排队，可在授权中心查看结果` : `已处理「${t.tenant_name} · ${platformLabel(t.platform)}」`;
    await loadRisk();
  } catch (e) { riskFlash.value = String((e as Error).message).slice(0, 100); }
  finally { riskBusy[t.id] = false; }
}
  return { riskTickets, riskBusy, riskFlash, loadRisk, resolveRisk };
}
