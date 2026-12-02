import { reactive, ref, type Ref } from 'vue';
import { api } from '../api';
import type { ManagedUser } from '../types';

export interface UsersDeps {
  feedback: { loading: Ref<boolean>; error: Ref<string>; success: Ref<string>; handleError: (r: unknown) => void };
  users: Ref<ManagedUser[]>;
}

// 用户与权限视图（自 App.vue 搬入）；users 列表为跨视图共享 ref 经 deps 注入。
export function useUsers(deps: UsersDeps) {
  const { loading, error, success, handleError } = deps.feedback;
  const { users } = deps;
const userForm = reactive({ login: '', displayName: '', role: 'MEMBER' as 'ADMIN' | 'MEMBER', password: '' });
const resetTargetId = ref('');
const resetPassword = ref('');
async function loadUsers() {
  users.value = (await api<{ items: ManagedUser[] }>('/users')).items;
}
async function createUser() {
  loading.value = true;
  error.value = '';
  success.value = '';
  try {
    await api('/users', { method: 'POST', body: JSON.stringify(userForm) });
    success.value = `已创建 ${userForm.displayName} 的账号。请把临时密码私下交给本人，首次登录必须修改。`;
    userForm.login = '';
    userForm.displayName = '';
    userForm.role = 'MEMBER';
    userForm.password = '';
    await loadUsers();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function disableUser(target: ManagedUser) {
  if (!window.confirm(`停用 ${target.display_name} 后，其所有登录会话会立即失效。继续吗？`)) return;
  loading.value = true;
  error.value = '';
  try {
    await api(`/users/${encodeURIComponent(target.id)}/disable`, { method: 'POST' });
    success.value = `已停用 ${target.display_name}，历史客户与操作记录仍保留。`;
    await loadUsers();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}

async function resetUserPassword() {
  if (!resetTargetId.value || resetPassword.value.length < 12) return;
  loading.value = true;
  error.value = '';
  try {
    await api(`/users/${encodeURIComponent(resetTargetId.value)}/reset-password`, {
      method: 'POST', body: JSON.stringify({ newPassword: resetPassword.value }),
    });
    success.value = '临时密码已重置，该用户原有登录会话已全部撤销。';
    resetTargetId.value = '';
    resetPassword.value = '';
    await loadUsers();
  } catch (reason) {
    handleError(reason);
  } finally {
    loading.value = false;
  }
}
  return { userForm, resetTargetId, resetPassword, createUser, disableUser, resetUserPassword, loadUsers };
}
