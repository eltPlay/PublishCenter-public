// 1128 r26：远程登录协助·密码类填表自动化（移植旧中心 publish-pipeline/lib/login.js 的 passwordLogin 积累）。
// 与旧版同源的选择器与流程：「密码登录」Tab → 账号框宽扫 → 密码框 → 协议勾选 → 「登 录」宽扫 /登\s*录|log\s*in/i
// ＋Enter 兜底（1008b 实测：顺企按钮文字中间带空格，:has-text("登录") 不匹配）。
// 差异（远程协助语义）：
//   ① 凭据只经参数传入内存，不读盘不写盘不打日志（log 只收静态串，禁止把 account/password 拼进任何消息）；
//   ② 检测到滑块/风控不再原地等人工（旧版等 loginTimeoutSec），立即返回 captcha 由 runner 截图转人工；
//   ③ 登录成功判据复用旧 lib/login.js checkLogin（页面层＋凭证 Cookie 层，注入调用），不另起判据。
export interface ReauthCredentials {
  account: string;
  password: string;
}

export interface PasswordReauthOutcome {
  status: 'ok' | 'captcha' | 'failed';
  message: string;
}

const CAPTCHA_HINTS = ['滑块', '安全验证', '图形验证', '拖动滑块', '请拖动', 'captcha', 'geetest', '请输入短信验证码', '请输入验证码', '获取验证码', '收不到验证码', '请完成验证', '异常登录', '异地登录', '账号或密码错误', '密码错误'];

async function hasCaptcha(page: any): Promise<boolean> {
  try {
    const r = await page.evaluate((words: string[]) => {
      const t = document.body.innerText.slice(0, 8000).toLowerCase();
      const hit = words.find((w) => t.includes(w.toLowerCase()));
      const el = document.querySelector('[class*=captcha], [class*=geetest], [class*=slider], [class*=verify]');
      return { textHit: hit || null, elFound: !!el };
    }, CAPTCHA_HINTS);
    return !!(r.textHit || r.elFound);
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function passwordReauth(
  page: any,
  cfg: { loginUrl: string },
  creds: ReauthCredentials,
  checkLogin: () => Promise<boolean>,
  log: (message: string) => void,
): Promise<PasswordReauthOutcome> {
  if (!creds.account || !creds.password) return { status: 'failed', message: '凭据不完整' };

  log('reauth: 打开登录页，走账号密码登录');
  await page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(6000);

  // 1. 「密码登录」Tab（SPA 需要真实 mouse 事件）
  const pwdTab = page.getByText('密码登录', { exact: true }).first();
  if (await pwdTab.count().catch(() => 0) > 0) {
    await pwdTab.click({ timeout: 8000 }).catch(() => {});
    log('reauth: 点「密码登录」Tab ok');
  }
  // 等密码输入框渲染（最长 12s）
  let pwdReady = false;
  for (let i = 0; i < 6; i++) {
    await sleep(2000);
    if (await page.locator('input[type=password]').count().catch(() => 0) > 0) { pwdReady = true; break; }
  }
  if (!pwdReady) log('reauth: 密码输入框 12s 内未出现（继续尝试填表）');

  // 2. 填账号（宽扫选择器，与旧版一致）
  const accSel = [
    'input[name=phone]', 'input[name=account]', 'input[name=username]', 'input[type=tel]',
    'input[placeholder*="手机号"]', 'input[placeholder*="账号"]', 'input[placeholder*="手机"]',
    'input[placeholder*="邮箱"]', 'input[name=userName]', 'input[name=passport]',
  ].join(', ');
  const acc = page.locator(accSel).first();
  if (await acc.count().catch(() => 0) === 0) return { status: 'failed', message: '找不到账号输入框（登录页可能改版）' };
  await acc.fill(creds.account).catch(async () => { await acc.pressSequentially(creds.account, { delay: 80 }); });
  await sleep(1500);

  // 3. 填密码
  const pwd = page.locator('input[type=password]').first();
  if (await pwd.count().catch(() => 0) === 0) return { status: 'failed', message: '找不到密码输入框（登录页可能改版）' };
  await pwd.fill(creds.password).catch(async () => { await pwd.pressSequentially(creds.password, { delay: 80 }); });
  await sleep(1500);

  // 4. 勾选协议
  try {
    const cbs = page.locator('input[type=checkbox]');
    const cnt = await cbs.count();
    for (let i = 0; i < cnt; i++) {
      const cb = cbs.nth(i);
      const vis = await cb.isVisible().catch(() => false);
      const chk = await cb.isChecked().catch(() => false);
      if (vis && !chk) await cb.check({ force: true }).catch(() => {});
    }
  } catch { /* 勾选异常不阻断 */ }

  // 5. 点登录（排除「注册」）＋Enter 兜底
  let sub = page.locator('button[type=submit], input[type=submit], button:has-text("登录"), .btn.login, [class*=submit], [class*=loginBtn]')
    .filter({ hasNotText: '注册' }).first();
  if (await sub.count().catch(() => 0) === 0) {
    sub = page.locator('button, [role=button], a').filter({ hasText: /登\s*录|log\s*in/i }).filter({ hasNotText: '注册' }).first();
  }
  if (await sub.count().catch(() => 0) === 0) {
    log('reauth: 找不到登录按钮，回退密码框 Enter 提交');
    await page.locator('input[type=password]').first().press('Enter').catch(() => {});
  } else {
    await sub.scrollIntoViewIfNeeded().catch(() => {});
    const clicked = await sub.click({ timeout: 8000, force: true }).then(() => true).catch(() => false);
    if (!clicked) {
      log('reauth: click 失败，回退 Enter');
      await page.locator('input[type=password]').first().press('Enter').catch(() => {});
    }
  }
  await sleep(5000);

  // 6. 验证码/风控 → 立即转人工（远程协助不在 worker 原地等）
  if (await hasCaptcha(page)) {
    log('reauth: 检测到滑块/安全验证，转人工');
    return { status: 'captcha', message: '检测到滑块/安全验证' };
  }

  // 7. 轮询登录成功（判据＝旧 checkLogin：页面层＋凭证 Cookie 层）
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (await checkLogin().catch(() => false)) {
      log('reauth: 登录成功（checkLogin 通过）');
      return { status: 'ok', message: '登录成功' };
    }
    if (await hasCaptcha(page)) {
      log('reauth: 轮询中出现滑块/安全验证，转人工');
      return { status: 'captcha', message: '检测到滑块/安全验证' };
    }
  }
  return { status: 'failed', message: '账号密码登录未成功（可能凭据错误或风控），请核对后重试或转人工' };
}