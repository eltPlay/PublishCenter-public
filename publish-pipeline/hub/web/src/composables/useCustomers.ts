import { computed, reactive, ref, type Ref } from 'vue';
import { api } from '../api';
import { platformLabel, type PlatformEntry } from '../labels';
import type { AccountGroup, ManagedUser, Membership, Tenant } from '../types';

export interface CustomersDeps {
  feedback: { loading: Ref<boolean>; error: Ref<string>; success: Ref<string>; handleError: (r: unknown) => void };
  tenants: Ref<Tenant[]>;
  users: Ref<ManagedUser[]>;
  platformCatalog: Ref<{ key: string; label: string }[]>;
  loadTenants: () => Promise<void>;
}

// 客户与账号视图（自 App.vue 搬入）：客户 CRUD/改名/归档、账号组、成员授权。跨视图态经 deps 注入。
export function useCustomers(deps: CustomersDeps) {
  const { loading, error, success, handleError } = deps.feedback;
  const { tenants, users, platformCatalog, loadTenants } = deps;
  const memberships = ref<Membership[]>([]);
  const accountGroups = ref<AccountGroup[]>([]);
  const accountGroupCustomerId = ref('');
  const editingGroupId = ref('');
  const agForm = reactive({ name: '', platforms: [] as string[] });
  const customerForm = reactive({ displayName: '' });
  const editingCustomerId = ref('');
  const customerNameDraft = ref('');
  const membershipCustomerId = ref('');
  const grantUserId = ref('');
  const activeMembers = computed(() => users.value.filter((item) => item.role === 'MEMBER' && item.status === 'ACTIVE'));
  const selectedCustomer = computed(() => tenants.value.find((item) => item.id === membershipCustomerId.value));
  const selectedAccountGroupCustomer = computed(() => tenants.value.find((item) => item.id === accountGroupCustomerId.value));
  const eligibleGrantMembers = computed(() => activeMembers.value.filter((item) => (
    item.id !== selectedCustomer.value?.owner_user_id && !memberships.value.some((member) => member.user_id === item.id)
  )));
  async function createCustomer() {
    if (!customerForm.displayName.trim()) return;
    loading.value = true;
    error.value = '';
    try {
      const result = await api<{ item: Tenant }>('/tenants', {
        method: 'POST', body: JSON.stringify({ displayName: customerForm.displayName }),
      });
      success.value = `已新增客户“${result.item.display_name}”。默认只有创建者和管理员可见。`;
      customerForm.displayName = '';
      await loadTenants();
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  function startRename(tenant: Tenant) {
    editingCustomerId.value = tenant.id;
    customerNameDraft.value = tenant.display_name;
  }
  
  async function saveCustomerName() {
    if (!editingCustomerId.value || !customerNameDraft.value.trim()) return;
    loading.value = true;
    error.value = '';
    try {
      await api(`/tenants/${encodeURIComponent(editingCustomerId.value)}`, {
        method: 'PATCH', body: JSON.stringify({ displayName: customerNameDraft.value }),
      });
      success.value = '客户名称已保存。';
      editingCustomerId.value = '';
      customerNameDraft.value = '';
      await loadTenants();
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  async function manageAccountGroups(tenant: Tenant) {
    accountGroupCustomerId.value = tenant.id;
    editingGroupId.value = '';
    agForm.name = '';
    agForm.platforms = [];
    error.value = '';
    try {
      if (!platformCatalog.value.length) {
        platformCatalog.value = (await api<{ items: PlatformEntry[] }>('/platform-catalog')).items;
      }
      accountGroups.value = (await api<{ items: AccountGroup[] }>(`/tenants/${encodeURIComponent(tenant.id)}/account-groups`)).items;
    } catch (reason) {
      handleError(reason);
    }
  }
  
  function startEditGroup(group: AccountGroup) {
    editingGroupId.value = group.id;
    agForm.name = group.name;
    agForm.platforms = [...group.platforms];
  }
  
  function toggleAgPlatform(key: string) {
    const index = agForm.platforms.indexOf(key);
    if (index >= 0) agForm.platforms.splice(index, 1);
    else agForm.platforms.push(key);
  }
  
  function platformLabels(keys: string[]): string {
    return keys.map((key) => platformCatalog.value.find((entry) => entry.key === key)?.label ?? key).join('、');
  }
  
  async function submitAccountGroup() {
    if (!accountGroupCustomerId.value) return;
    if (!agForm.name.trim() || !agForm.platforms.length) {
      error.value = '请填写账号组名称并至少选择一个平台';
      return;
    }
    loading.value = true;
    error.value = '';
    try {
      const base = `/tenants/${encodeURIComponent(accountGroupCustomerId.value)}/account-groups`;
      if (editingGroupId.value) {
        await api(`${base}/${encodeURIComponent(editingGroupId.value)}`, {
          method: 'PATCH', body: JSON.stringify({ name: agForm.name.trim(), platforms: agForm.platforms }),
        });
        success.value = '账号组已保存。平台选择只登记配置，不代表已授权或可发布。';
      } else {
        await api(base, { method: 'POST', body: JSON.stringify({ name: agForm.name.trim(), platforms: agForm.platforms }) });
        success.value = '账号组已创建。平台扫码授权尚未开放，这里不保存密码或登录态。';
      }
      editingGroupId.value = '';
      agForm.name = '';
      agForm.platforms = [];
      accountGroups.value = (await api<{ items: AccountGroup[] }>(base)).items;
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  async function archiveAccountGroup(group: AccountGroup) {
    if (!window.confirm(`归档账号组「${group.name}」后不能再修改或用于新任务。继续吗？`)) return;
    loading.value = true;
    error.value = '';
    try {
      await api(`/tenants/${encodeURIComponent(accountGroupCustomerId.value)}/account-groups/${encodeURIComponent(group.id)}/archive`, { method: 'POST' });
      success.value = `账号组「${group.name}」已归档。`;
      if (editingGroupId.value === group.id) { editingGroupId.value = ''; agForm.name = ''; agForm.platforms = []; }
      accountGroups.value = (await api<{ items: AccountGroup[] }>(`/tenants/${encodeURIComponent(accountGroupCustomerId.value)}/account-groups`)).items;
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  async function manageMemberships(tenant: Tenant) {
    membershipCustomerId.value = tenant.id;
    grantUserId.value = '';
    error.value = '';
    try {
      memberships.value = (await api<{ items: Membership[] }>(`/tenants/${encodeURIComponent(tenant.id)}/memberships`)).items;
    } catch (reason) {
      handleError(reason);
    }
  }
  
  async function grantMembership() {
    if (!membershipCustomerId.value || !grantUserId.value) return;
    loading.value = true;
    error.value = '';
    try {
      await api(`/tenants/${encodeURIComponent(membershipCustomerId.value)}/memberships`, {
        method: 'PUT', body: JSON.stringify({ userId: grantUserId.value }),
      });
      success.value = '客户已分配给该同事，对方无需重新登录即可看到。';
      grantUserId.value = '';
      await manageMemberships(selectedCustomer.value!);
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  async function revokeMembership(member: Membership) {
    if (!window.confirm(`确定移除 ${member.display_name} 对该客户的协作权限吗？`)) return;
    loading.value = true;
    error.value = '';
    try {
      await api(`/tenants/${encodeURIComponent(membershipCustomerId.value)}/memberships/${encodeURIComponent(member.user_id)}`, { method: 'DELETE' });
      success.value = `已移除 ${member.display_name} 的协作权限。`;
      await manageMemberships(selectedCustomer.value!);
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  
  async function archiveCustomer(tenant: Tenant) {
    if (!window.confirm(`归档 ${tenant.display_name} 后，同事将不能再访问该客户。历史记录不会删除。继续吗？`)) return;
    loading.value = true;
    error.value = '';
    try {
      await api(`/tenants/${encodeURIComponent(tenant.id)}/archive`, { method: 'POST' });
      success.value = `已归档 ${tenant.display_name}，历史记录仍保留。`;
      membershipCustomerId.value = '';
      memberships.value = [];
      accountGroupCustomerId.value = '';
      accountGroups.value = [];
      await loadTenants();
    } catch (reason) {
      handleError(reason);
    } finally {
      loading.value = false;
    }
  }
  return { memberships, accountGroups, accountGroupCustomerId, editingGroupId, agForm, customerForm, editingCustomerId, customerNameDraft, membershipCustomerId, grantUserId, activeMembers, selectedCustomer, selectedAccountGroupCustomer, eligibleGrantMembers, createCustomer, startRename, saveCustomerName, manageAccountGroups, startEditGroup, toggleAgPlatform, platformLabels, submitAccountGroup, archiveAccountGroup, manageMemberships, grantMembership, revokeMembership, archiveCustomer };
}
