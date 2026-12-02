# 发布中心集中控制面 · Phase 3／首个非提交 lane

当前版本在 Phase 2 的 PostgreSQL 控制面上增加 **Worker 出站登记、能力上报、合成定时任务、租约互斥、断线恢复和 UNKNOWN 防重放**，并新增示例企业A2顺企的独立非提交 `legacy.shunqi.dry_run` 能力。文件模式仍保留用于 Phase 1 回退验证，但不能启用 Worker 控制面。

## 当前边界

- Phase 2 已提供：迁移、旧数据事务化导入、只读查询、租户级 RBAC、数据库会话、共享登录限流和只读审计。
- Phase 3 已提供：一次性 Worker 登记、哈希会话、心跳与能力上报、`synthetic.echo` 合成文档、`availableAt` 定时领取、账号组互斥、提交前重派、提交后 UNKNOWN、完成后 Worker／租户／结果归属查询。首个真实 lane 另提供示例企业A五标签映射、指定示例企业A机绑定、旧顺企 `probe()` 包装和旧文件哈希守护。
- 2026-11-19 本机真实 PostgreSQL 17.6 + 私有 CA HTTPS + 两个独立 Worker 进程验收通过；2026-11-20 公司机＋示例企业D机跨物理机出站 HTTPS 验收也已通过。2026-11-23 示例企业A2顺企非提交 dry-run 复验最终通过：`SUCCEEDED`、`authorized=true`、提交事件为 0；早期 `AUTH_REQUIRED` 已证伪为 `probe()` 返回对象的包装器误判，详见示例企业A dry-run 报告。
- 仍未提供：真实新发布／重试、外部平台授权、媒体建单、旧企业配置批量导入、生产计划任务接入或 Worker 真实产物写入。2026-11-25 新增的客户登记、文本内容资产和基础内容检查不等于旧配置或旧平台门禁已迁移。
- Worker 只执行合成回声、显式非提交探测或纯文本内容检查；三者都不保存草稿或发布。健康接口中的 `read_only=false` 表示允许控制面任务写入，`business_read_only=true` 与 `production_publishing=false` 不变。启用 dry-run 控制面时另显示 `synthetic_only=false`、`dry_run_only=true`。
- 历史 `done/retry/blocked/failed/deleted` 不会变成新执行命令；旧 9876/8443、平台账号、生产适配器调用和定时任务保持不动。只有显式 dry-run 可在示例企业A机桌面用户上下文复用示例企业A2现有 profile 与旧顺企 `probe()`，不进入 `publish()` 或草稿保存路径。
- 未评审租户不会被导入器擅自改成生产租户。重复导入不会覆盖人工评审、home worker、Worker 心跳／并发和交付访客复核字段。
- 不提供默认数据库、默认管理员或默认密码。数据库 URL、Worker state 和用户口令必须显式提供或由命令随机生成。

## 环境

- Node.js 22+（公司机／示例企业A机现役 24 LTS；版本以 runtime 现读为准）
- 外部 PostgreSQL 16／17（生产建议由独立数据库服务或云数据库承载）
- Windows、Linux 均可运行 API；现有 Chrome、Playwright、profiles 和平台适配器仍留在原发布 Worker 侧，不搬迁到 Hub。真实浏览器只在经预检的显式 dry-run 中由 Windows 桌面用户启动。

## 安装

```powershell
Set-Location -LiteralPath '.\publish-pipeline\hub'
npm ci
npm run build
```

## PostgreSQL 初始化顺序

数据库管理员先创建一个空数据库和最小权限应用账号。不要把数据库超级用户口令交给 API，也不要把 PostgreSQL 端口暴露到公网。

以下 PowerShell 示例中的连接串只是占位符，必须替换：

```powershell
$env:HUB_DATABASE_URL = 'postgresql://hub_app:REPLACE_WITH_SECRET@127.0.0.1:5432/publishcenter_hub'
$env:HUB_DATABASE_SSL = '0'
```

执行迁移并导入旧证据：

```powershell
npm run db:migrate
npm run db:import -- --root '.'
```

迁移按文件名顺序执行，使用 PostgreSQL advisory lock 和 `schema_migrations` 防止重复执行。导入在一个事务中批量 upsert；不写旧 JSON／JSONL，不执行长期双写。

创建管理员和单租户查看者：

```powershell
npm run create-user:db -- --login admin --role ADMIN --tenant '*' --display '管理员'
npm run create-user:db -- --login viewer --role VIEWER --tenant 'tenant_请替换' --display '客户查看者'
npm run create-user:db -- --login member --role MEMBER --display '普通业务员'
```

每条命令只在终端显示一次随机密码。数据库仅保存 scrypt 哈希；只有 ADMIN 可以使用 `--tenant '*'`。VIEWER 的租户 ID 必须已经由导入产生。MEMBER 不接受 `--tenant`，其客户范围只来自客户归属和管理员分配；命令创建的 MEMBER 首次登录必须改密。

## 启动

```powershell
$env:HUB_HOST = '127.0.0.1'
$env:HUB_PORT = '9890'
$env:HUB_ALLOWED_ORIGINS = 'http://127.0.0.1:9890'
$env:HUB_SECURE_COOKIES = '0'
npm run start -w @publishcenter/hub-api
```

开发模式可使用 `npm run dev:api`。生产模式先执行 `npm run build`，API 会同时提供 `web/dist` 静态页面和 `/api/v1`。

### 局域网／公网边界

- 仅本机验证时使用 `127.0.0.1` 和非 Secure Cookie。
- 局域网可使用内置 `HUB_TLS_KEY_FILE`／`HUB_TLS_CERT_FILE` 启动 HTTPS；公网生产仍建议由受信任 HTTPS 反向代理终止 TLS。两种模式都必须设置实际 HTTPS Origin 和 `HUB_SECURE_COOKIES=1`，再按网络范围绑定 API。
- 不要把 9876、CDP、Chrome profile 或 PostgreSQL 直接暴露给多人；本阶段没有开放这些端口。
- 当前没有配置可信代理链、HTTPS 证书自动化、备份恢复或高可用；正式公网生产上线前必须另行验收这些项目。

## 会话与审计

- 会话 Cookie：随机 32 字节、HttpOnly、SameSite=Strict、8 小时；HTTPS 部署时启用 Secure。
- 数据库只保存会话 SHA-256，不保存原始令牌；API 重启后有效会话仍可恢复。
- 退出会写入 `revoked_at`；禁用用户的会话会被拒绝。
- PostgreSQL 模式的 `auth_configured` 和登录前配置检查实时读取用户表：空库启动后创建首个用户无需重启 API；删空用户会立即关闭新登录并使既有会话因用户不存在而失效。
- 登录失败窗口：同一来源 IP＋登录名，15 分钟 5 次；窗口存数据库，可跨 API 实例共享。
- 审计记录登录成功／失败、退出和旧数据导入；只读接口 `/api/v1/audit-logs` 仅管理员可用，普通查看者收到 403。

## 双角色与客户协作权限（2026-11-25）

数据库迁移 `006_member_customers` 增加 `MEMBER`、首登改密字段、客户归属／来源／归档状态和 `customer_memberships`。现有 `tenants` 继续作为客户实体，任务、交付、Worker 绑定和审计不另换一套客户 ID。数据库迁移 `009_account_groups` 增加客户账号组（名称＋平台多选＋归档）；平台目录 `GET /platform-catalog` 与旧管线 15 个平台适配器一一对应，账号组只登记配置，不保存密码或登录态。

- ADMIN 创建一人一号的管理员或同事账号，可停用、重置临时密码、分配／移除客户协作权限和归档客户。
- MEMBER 是普通用户（同事），可以自己新增客户，并修改自己创建或管理员分配客户的名称；不能管理用户、执行电脑、旧数据导入或操作日志。
- 新 MEMBER 不接受静态租户范围。每次请求重新计算“自己创建＋已授权且未归档”的客户集合，撤权、归档和停用即时生效。
- 管理台创建的账号首次登录必须改密。改密撤销该用户其他会话；管理员重置密码或停用账号撤销全部会话。
- 客户详情对不存在和未授权统一返回相同 404。任务、执行记录、事件和交付继续由 SQL 按客户范围过滤。
- `VIEWER` 仅为历史只读兼容角色，不能新增或修改客户，新业务账号使用 `MEMBER`。
- 前端栏目改为通俗文案；发布尝试并入发布任务的执行记录。普通用户只显示工作首页、客户与账号、内容资产、发布任务、发布结果。
- 已提供 UTF-8 Markdown／文本上传、粘贴、DOCX 上传、图片上传与旧文件只读索引（2026-11-26）；扫码授权、受控浏览器代理、保存草稿和真实发布仍未实现，页面没有这些功能的假按钮。

推荐管理员在“用户与权限”页面创建账号。命令行创建的 MEMBER 由命令随机生成一次性临时密码，也只显示一次。所有密码仍以 scrypt 哈希保存，接口和审计不返回明文。

文件模式没有用户管理、客户分配或内容资产写接口；双角色和内容资产持久化只在 PostgreSQL 模式提供。006 迁移由 `Start-HubService.ps1` 在 API 启动前自动执行，失败则中止启动。不要把此迁移步骤理解为旧数据导入，`db:import` 仍需独立评审。

术语以用户 2026-11-25 订正为准：**“分配客户”指管理员让客户可被某位同事处理；“授权”只用于平台账号登录授权，例如扫码授权。** API 的 `memberships`、`granted_by` 等字段仅为兼容标识，不作为页面术语。

管理员和同事的发布口径：当前真实发布继续关闭。以后经阶段 G 单独开放时，ADMIN 可以在全部客户范围发布，MEMBER 可以在自己创建或获分配的客户范围发布；两者必须使用同一套内容门禁、Worker 绑定、账号组互斥、人工确认和发布后回读，管理员没有绕过分支。

详细设计、现场核对和测试边界见 `产物库/文档/发布中心-Hub双角色权限与数据模型设计-20261125.md`。

## 内容资产与只读内容检查（2026-11-25）

迁移 `007_content_assets` 新增 `content_assets` 并扩展既有 `content_revisions`，不另建一套与 `publish_intents` 脱节的内容模型。

- 支持“内容资产”页面粘贴正文，或上传 UTF-8 `.md`、`.markdown`、`.txt`。
- 文本单篇／单文件上限 1 MiB；DOCX（≤8 MiB）、图片（≤5 MiB）与旧文件只读索引见“阶段 C 第二轮”节。
- 同一客户、相同正文 SHA-256 返回原有资产，不重复建档。
- 资产与正文版本分离，保存版本号、内容哈希、来源文件名和最新门禁结果。
- 可在内容详情追加新版本；旧正文和旧检查报告保留，当前版本回到“未检查”，不覆盖历史。
- 资产可归档为只读并随时恢复；归档后默认列表隐藏，不能追加版本或发起检查，历史版本和报告保留。
- ADMIN 可访问全部客户内容；MEMBER 只访问自己创建或管理员分配的客户；VIEWER 只读。
- 列表、详情、创建和检查全部服务端校验客户范围；未授权详情与不存在统一 404。
- 正文和门禁报告写审计时不包含正文；私钥和 NUL 字符在入库前拒绝。

`content.validate` 复用现有 Worker 租约、账号组互斥、心跳和长轮询。它只执行基础技术检查：

- 标题／正文非空。
- 标题最多 200 字符、正文最多 1,000,000 字符。
- 正文不含非法控制字符。
- 报告固定 `publish_eligibility=NOT_EVALUATED`，执行成功不代表内容可发布。

执行包正本为 `worker/execution-package.json`（包版本与规则包版本现读该文件，勿手抄；1130 起为 1.2.x）。Hub 与 Worker 对整包及规则包计算相同语义 SHA-256；版本不一致失败关闭。Worker 回报必须只读、无外部提交且不含正文，Hub 拒绝其他形状。

客户必须已有匹配的 Worker 分配规则；没有规则时在入队前拒绝，不会自动把某客户内容发给任意在线电脑。管理员显式指定的隔离验收也必须满足在线、会话和能力。

示例企业A机交接包用以下命令生成，不含 state、令牌、Cookie、密码、私钥或客户正文：

```powershell
runtime\python\python.exe publish-pipeline\hub\deploy\make_worker_package.py --hub-runtime-root 'C:\ProgramData\PublishCenter\Hub' --output '产物库\文件\HubWorker-只读内容检查-1.0.0-20261125.zip'
```

1.1.0 起同包附带 shunqi 只读 lane（`legacy.shunqi.dry_run`，仅登录态探测）；1.2.0 增 `legacy.shunqi.fill_only`（F 填表不提交不传图不存草稿，回读比对字段）与 `legacy.shunqi.publish`（G 单链试切，须确认短语「示例企业A2 真实发布」＋发布后实搜新增 ID＋对外链接回读）；manifest 的 `worker_lanes` 显式声明五 lane，content.validate 执行包门禁不变。迁移 `010_shunqi_fill_publish` 把两新类型加入 `execution_jobs_job_type_check`，`claim()` 的 supportedTypes 白名单同步含五类型（漏加会导致新任务永远 PENDING）。1.2.1 起 runner 在 probe 后加 URL＋页面文本双重登录校验：旧适配器 `checkLogin` 正则漏裸 `/login`（1126 实测假阳性），Hub lane 不改旧适配器、登录页一律失败关闭 `AUTH_REQUIRED`：

```powershell
runtime\python\python.exe publish-pipeline\hub\deploy\make_worker_package.py --hub-runtime-root 'C:\ProgramData\PublishCenter\Hub' --output '产物库\文件\HubWorker-顺企只读适配器-1.1.0-20261126.zip'
```

含任一 `legacy.shunqi.*` 能力时安装必须加 `-InteractiveUser`（可再 `-RunAs` 指定桌面用户）：顺企 profile 的登录态受桌面用户 DPAPI 保护，NETWORK SERVICE 读不到，客户侧 SYSTEM 道也硬拒浏览器类命令；安装脚本对此有硬闸，`deployment.json` 登记 `interactiveUser/runAs`，`Test-WorkerDeployment.ps1` 按登记值断言任务身份（未登记时仍断言 NETWORK SERVICE）。Interactive 任务仅在该用户登录期间运行（客户机保持控制台登录的既有约定）。

第七轮起 MEMBER 可自助发起 `legacy.shunqi.fill_only`/`legacy.shunqi.publish`（普通用户自助发布），前提＝管理员经「客户与账号·分配客户」授予 `customer_memberships` ACTIVE 范围；未授权客户 403。G 确认短语、账号组/租户/资产归属/哈希/旧链 paused 防双跑与审计闸门不变，`confirm.by` 记真实发起人。成员可见执行电脑经 `GET /api/v1/shunqi-eligible-workers`（无范围返回空），UI 对成员隐藏管理段。顺企 lane 自第十二轮起为示例企业A机**有头**浏览器（1.2.3 修 headless 假阴性）；登录态过期时把真实窗口拉回屏内置前保活、留给人工登录（1.2.3/1.2.6 修「重登没弹出来」），不再是不弹窗的无头实例。

第九轮（自主加固）补前后端闭环与隐患预修：① 迁移 `011_job_requested_by` 为 `execution_jobs` 登记 `requested_by_user_id`；`GET /api/v1/execution-jobs` 对 ADMIN 全量、MEMBER 仅本人发起、VIEWER 403，成员「最近测试执行记录」与首页受控动态不再为空假面板。② MEMBER 获授权后亦可发起 E 登录态探测（`legacy.shunqi.dry_run`，只读不提交）。③ 示例企业A租户补 `content.validate` 执行电脑绑定（`tenant_worker_bindings`），成员/管理员「开始基础内容检查」不再 409 假按钮。④ Worker agent 在长任务执行期间按租约 TTL/3 周期续租＋会话心跳（1.2.2 包），修复 F/G/内容检查超过 30s 租约中途过期被判 UNKNOWN／丢回报的隐患。⑤ 顶栏口径改为「全量真实发布未开放」，与 G 单链受控试切不矛盾。

第十轮（外部优秀设计/架构参考驱动）：参考 Vercel 部署检查器、Stripe 语义状态、Linear 行级交互、Strapi 草稿/评审/历史与队列可靠性文献（at-least-once＋幂等键＋DLQ＋背压指标）。落地：① 迁移 `012_idempotency_dlq` 增 `idempotency_key`＋活跃态唯一索引，填表/发布按「租户+账号组+资产+版本+模式+发起人」去重，重复入队 409 `IDEMPOTENT_DUPLICATE` 防双发。② `GET /execution-jobs/stats` 队列背压/成功率 KPI，首页与执行记录页顶部 KPI 条（失败待处理为主指标放大）。③ `GET /execution-jobs/:id` 任务检查器（事件时间线＋租约＋结果＋对外链接），表格行点击开抽屉，失败错误置顶。④ `POST /execution-jobs/:id/requeue` 仅 ADMIN 且仅只读 lane（dry_run/content.validate）的 DEAD/UNKNOWN/CANCELLED 可重跑（DLQ 处理），填表/发布禁止重跑防双发。

第十一轮（UX 根因修复：跳顶＋旧 bundle）：① 跳顶根因＝`loading` 期间 `v-if/v-else-if` 把整块内容卸载成一行提示，文档高度骤缩→浏览器把滚动钳回顶部；改为加载提示与内容并存（各视图 `v-if` 独立、首页骨架仅在无数据时出现），刷新/切换不再丢滚动位置（实测底部刷新后 scrollY 不变）。② 静态资源缓存策略对齐业界（MDN/web.dev/Vercel）：`index.html` 一律 `no-store`（setHeaders＋onSend 双保险），哈希 `/assets/` 用 `max-age=31536000, immutable`，杜绝客户端滞留旧 bundle 导致的"假权限/假界面"。③ 成员视角 `/jobs`、`/publish-intents`、`/publish-attempts`、`/delivery-items` 实测均 200（成员范围过滤），截图红条系旧 bundle 残留，no-store 后不再复现。构建注意：`tsc -p tsconfig.json` 仅类型检查，产出须 `tsconfig.build.json`。

第十二轮（「重登没弹出来」四层根因修复）：示例企业A2 顺企 AUTH_REQUIRED 实为四层缺陷叠加——①Hub lane 强制 headless 被顺企反无头识别成假阴性（1.2.3 改有头）；②重登链路窗口放屏外不拉回（1.2.3 补 restoreWindowOnScreen＋watch 保活）；③保活时子进程不退出、worker 只认 close 事件吞掉结果行报 DRY_RUN_TIMEOUT（1.2.5 打印结果后强制退出）；④newPage 临时标签随 CDP 断开被回收、置前作用错窗口、原窗口仍最小化（1.2.6 复用窗口内既有页面＋置前后读回 bounds 断言 normal 且在屏内）。1.2.6 实测：探测 `job_7e761aaf` SUCCEEDED、`authorized=true`、`pageReused=true`，登录态已于本轮恢复。F fill-only 单链先暴露正文回读假阴性（1.2.7 补 fields 落盘取证，真因＝期望串用原始 bodyText 归一化残留 `#` 标题标记、与注入 HTML 不同源，141 vs 139 差两个 #），1.2.8 改期望串与注入同源后 `job_f1bb781c` **SUCCEEDED**（bodyMatch=true、安全闸保持）；G 真实发布仍须用户逐项授权后加 `legacy.shunqi.publish` 能力。详见 `产物库/文档/发布中心-Hub第十二轮-L4窗口修复与验收-20261127.md`。

示例企业A机实装、执行电脑分配和单客户只读验收仍独立待办；公司机现役 Worker 在安装前继续只有 `synthetic.echo`。实施与交接边界见 `产物库/文档/发布中心-Hub内容资产与只读执行包-实施验收-20261125.md` 和 `产物库/文档/发布中心-示例企业A机只读内容检查Worker-交接任务书-20261125.md`。

## 阶段 C 第二轮：DOCX、图片与旧文件只读索引（2026-11-26）

迁移 `008_content_media_and_reference` 扩展 `content_assets`（`IMAGE` 类型、`reuse_mode`、`source_path`、`source_size`、`source_mtime`）与 `content_revisions`（`content_bytes`、`byte_size`），不新建平行内容模型。

- DOCX 上传：服务端只读解析 ZIP 内 `word/document.xml` 提取正文（支持 stored/deflate），原始文件以 bytea 保存可下载；单文件 ≤8 MiB，提取正文 ≤1 MiB。损坏、缺部件、空正文、非 DOCX 一律拒绝。
- 图片上传：按文件头识别 PNG/JPEG/WebP/GIF，扩展名与内容必须一致；SVG 等可执行格式拒绝；单张 ≤5 MiB。图片只做服务端基础技术检查（格式/大小/非空，`mode=server-basic`），不经过执行电脑，也不评估发布资格。
- 旧文件只读索引（仅管理员）：把 `知识库/`、`企业配图/`、`产物库/文档/` 下的客户子目录登记为 `reuse_mode=REFERENCE` 资产；只记录相对路径、大小、mtime 与 SHA-256，不复制、不修改、不删除原件。读取时回源并复核哈希：不一致返回 `CONTENT_SOURCE_CHANGED`，缺失返回 `CONTENT_SOURCE_MISSING`；重建索引幂等，原件变化追加新版本。根目录本身、`..` 穿越、白名单外目录、隐藏与 `_` 开头隔离目录一律拒绝；同客户相同内容哈希自动去重（`skipped_duplicate`）。
- 普通用户看不到 `source_path`；索引资产对授权同事可见正文/图片，但不能手工追加版本（`REFERENCE_ASSET_READ_ONLY`）。
- 彻底删除：`POST /content-assets/:id/delete` 需输入完整标题确认；仅创建者或管理员；有排队/执行中检查时拒绝；删除资产与全部版本（含入库字节），审计保留标题、类型、版本哈希清单；REFERENCE 资产只删登记，原件不动。
- DOCX/图片新版本走 `POST /content-assets/:id/file-revision`；文本资产仍走正文编辑。跨资产重复文件哈希拒绝重复建档。
- 账号组：`GET/POST /tenants/:id/account-groups`、`PATCH /tenants/:id/account-groups/:groupId`、`POST /tenants/:id/account-groups/:groupId/archive`。客户可见即可读；ADMIN/MEMBER 且客户 ACTIVE 才能写；同客户同名（不区分大小写）ACTIVE 组冲突 409；平台必须在目录内、去重后 1-15 个；写操作全部入审计（resource_type=account_group）。
- 真实发布、草稿保存、扫码授权、受控浏览器代理继续关闭；本轮没有新增任何外部副作用。

测试：`media-assets.test.ts`（DOCX/图片上传、原始文件、文件新版本、彻底删除、负向权限）与 `legacy-index.test.ts`（登记、幂等、哈希复核、路径安全、客户隔离、原件保护）。当前测试数量以 `npm test` 实时输出为准。

## 文件模式回退

不设置 `HUB_DATABASE_URL` 时，仍使用 Phase 1 文件模型和内存会话：

```powershell
npm run import:legacy -- --root '.'
npm run create-user -- --login admin --role ADMIN --tenant '*'
npm run dev:api
```

默认读取：

- `临时文件/phase1-hub/read-model.json`
- `临时文件/phase1-hub/users.json`

文件模式重启后会话失效，不支持跨实例共享会话；它不是 Phase 2 的多人持久化目标模式。

## Phase 3 Worker 操作顺序

```powershell
# 管理员：只创建合成租户，不接入真实企业
npm run worker:control -- synthetic-setup

# Worker：生成一次性登记 hash；原始 token 只保存在受限 state 文件中
npm run worker -- init --state /secure/path/worker.json --hub https://127.0.0.1:54443 --label worker-a --ca /secure/path/hub-ca.crt

# 管理员：批准登记；最终 label 以管理员批准值为准
npm run worker:control -- approve --hash <登记hash> --label worker-a

# Worker：登记并立即上报心跳；无任务时返回 job=null
npm run worker -- once --state /secure/path/worker.json

# Worker：只读内容检查能力（可与 synthetic.echo 同时启用；不得借此开放发布）
npm run worker -- once --state /secure/path/worker.json --capabilities synthetic.echo,content.validate

# 管理员：创建合成文档；--available-at 与 --target 可省略
npm run worker:control -- enqueue --group synthetic:account-a --title "合成文档" --message "仅隔离试验" --available-at <ISO时间>

# 排障：核销过期租约、查看最近一次租约和结果归属
npm run worker:control -- reap
npm run worker:control -- list
```

生产态 HTTPS 使用 `HUB_TLS_KEY_FILE`、`HUB_TLS_CERT_FILE`；Worker 在 `init` 时通过 `--ca <CA文件>` 保存信任配置，也可由运行环境使用 `NODE_EXTRA_CA_CERTS` 提供 CA。不得用 `NODE_TLS_REJECT_UNAUTHORIZED=0` 跳过校验。提交后断线的任务转为 `UNKNOWN`，同账号组后续任务保持冻结，必须人工核验，不能自动重放。

## 示例企业A2顺企非提交 dry-run

首个真实 lane 固定为“示例企业A（TEST）→ 示例企业A2／a2 → 顺企网 → 示例企业A机”，不是通用发布命令。示例企业A2在旧 `tenant_a-shunqi-daily-target.json` 中必须继续保持 `paused=true`；该文件、旧别名和 scope 只读，不由 Hub 自动修改。

```powershell
# 管理员：创建五标签测试映射，不导入旧文章或账号会话
npm run worker:control -- tenant_a-setup

# 示例企业A机：生成登记 hash；真实浏览器只能由桌面用户上下文运行
npm run worker -- init --state /secure/path/tenant_a-worker.json --hub https://<Hub地址>:54443 --label 示例企业A机 --ca /secure/path/hub-ca.crt

# 管理员：批准，再让 Worker 首次登记并取得 workerId；此时不得已有 dry-run 任务
npm run worker:control -- approve --hash <登记hash> --label 示例企业A机
npm run worker -- once --state /secure/path/tenant_a-worker.json --capabilities legacy.shunqi.dry_run

# 管理员：绑定首次登记返回的 workerId，然后只入队一次、不可自动重试
npm run worker:control -- tenant_a-bind --worker <首次登记workerId>
npm run worker:control -- enqueue-tenant_a-shunqi-dry-run --target <首次登记workerId> --confirm-no-submit PROBE_ONLY --max-attempts 1

# 示例企业A机桌面用户：legacy-workspace 指向只读旧工作空间，不接收文章、发布或草稿参数
npm run worker -- once --state /secure/path/tenant_a-worker.json --capabilities legacy.shunqi.dry_run --legacy-workspace '.'
```

2026-11-23 复验最终通过：任务状态 `SUCCEEDED`、`authorized=true`，且旧进度与映射配置未变化、提交事件为 0。早期 `AUTH_REQUIRED` 的根因是旧 `probe()` 返回 `{ authorized: boolean, url }`，包装器却误把对象整体与 `true` 比较；现由 `legacyProbeAuthorized()` 显式校验对象契约，非法返回失败关闭。该能力只检查登录态，不是完整填表演练，也不允许真实发布。

## Windows 公司机隔离常驻部署

2026-11-23 新增 `deploy/windows/`，用于一台独立 Windows 主机上的长期隔离 Hub；不是旧 9876／8443 服务的升级器，也不会导入真实企业数据或启动真实发布。

| 脚本 | 用途 |
|---|---|
| `Install-Hub.ps1` | 初始化 PostgreSQL、迁移、私有 CA／TLS、受限任务及健康验收 |
| `Start-HubService.ps1` | 计划任务托管的数据库／API 前台进程 |
| `Backup-HubDatabase.ps1` | `pg_dump`、SHA-256、归档可读检查及 14 天保留 |
| `Test-HubDeployment.ps1` | CA 健康、API 重启、回环监听和独立临时库恢复 |
| `Uninstall-Hub.ps1` | 卸载任务；默认保留数据，删除需显式开关 |
| `Install-Worker.ps1` | 安装独立 Worker 运行时、私有 CA、受限任务和注册状态，不自动启动 |
| `Start-Worker.ps1` | 计划任务托管的 Worker 前台进程，默认 25 秒长轮询 |
| `Test-WorkerDeployment.ps1` | 校验 NetworkService、AtStartup、Node、状态和 CA，不打印凭据 |
| `Uninstall-Worker.ps1` | 停止并删除 Worker 任务；默认保留 state 和日志 |
| `Initialize-HubAdministrator.ps1` | 仅在空用户表创建首个 ADMIN；一次性密码写入本机受限文件，不打印到日志 |
| `Install-HubCaTrust.ps1` | 只向当前 Windows 用户导入公开私有 CA，并用系统默认证书校验验证 HTTPS |
| `Install-HubMonitoring.ps1` | 安装每分钟 NetworkService 健康监控，复用现有告警日志，不自动重启服务 |
| `Watch-HubDeployment.ps1` | 检查 API／CA、数据库任务、绑定 Worker、UNKNOWN 和备份，写入去重状态与恢复告警 |

管理员 PowerShell 示例：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\publish-pipeline\hub\deploy\windows\Install-Hub.ps1 -WorkspaceRoot '.' -RuntimeRoot 'C:\ProgramData\PublishCenter\Hub' -SeedSynthetic
powershell -NoProfile -ExecutionPolicy Bypass -File .\publish-pipeline\hub\deploy\windows\Test-HubDeployment.ps1 -WorkspaceRoot '.' -RuntimeRoot 'C:\ProgramData\PublishCenter\Hub' -RestartApi
powershell -NoProfile -ExecutionPolicy Bypass -File .\publish-pipeline\hub\deploy\windows\Backup-HubDatabase.ps1 -WorkspaceRoot '.' -RuntimeRoot 'C:\ProgramData\PublishCenter\Hub'
powershell -NoProfile -ExecutionPolicy Bypass -File .\publish-pipeline\hub\deploy\windows\Install-HubMonitoring.ps1 -WorkspaceRoot '.' -RuntimeRoot 'C:\ProgramData\PublishCenter\Hub'
```

安装器拒绝端口冲突、非空且无 `PG_VERSION` 的数据目录和参数不一致；PostgreSQL 仅绑回环，Hub 默认绑安装主机的内网 IPv4。数据库通过 ASCII 联接访问，运行正本可含中文。服务以 `NT AUTHORITY\NETWORK SERVICE` 计划任务运行，口令和私钥仅在受限目录；数据库应用使用独立非超级用户。`Uninstall-Hub.ps1` 默认只停止并删除任务，数据和备份由显式删除开关分别控制。`Start-HubService.ps1` 在每次 API 启动前先执行幂等 `db:migrate`，迁移失败则中止 API 启动，避免新接口先于表结构上线。

当前实测拓扑为公司机 Hub＋示例企业A机 Worker。Hub `https://10.7.11.208:54443`，数据库 `127.0.0.1:55433`；两台物理机的真实整机重启均已验收，Hub／PostgreSQL／Worker AtStartup、旧服务恢复和重启后合成任务通过。每日 02:00 本地备份已完成独立库恢复，当前备份受 ACL 保护，**不等于加密或异机备份**。

内网形态不使用公网域名或公网 SSL。公司机当前用户已导入公开私有 CA，系统默认证书校验通过；其他授权电脑可用 `Install-HubCaTrust.ps1 -CaFile <hub-ca.crt路径>` 做同样配置。只分发公开 CA，不分发 CA 私钥。当前仅有 `ui-admin` 一个 ADMIN，初始密码位于本机受限 `secrets/initial-admin.json`，未进入日志或 Git；用户应先保存到私人密码管理器再删除该文件。

Worker 页提供定向合成验收：下拉框只显示在线、并发大于 0 且具备 `synthetic.echo` 的 Worker，服务端再次校验有效会话和能力，并固定使用 `tenant-phase3-synthetic`、服务端生成账号组、`maxAttempts=1`。普通账号、离线／能力不符 Worker 和跨来源请求均不能创建任务。该入口不读取或执行真实企业发布任务。

Worker 页另提供企业／账号组绑定：`tenant_worker_bindings` 以具体账号组优先、`*` 为企业默认。管理员保存或改派时，API 要求 Worker 在线、会话有效、并发大于 0 且覆盖全部能力；新任务入队时解析绑定并固定 `target_worker_id`，既有任务不变。具体组停用后即使存在企业默认也失败关闭，能力不符或指定 Worker 冲突同样拒绝。`worker.binding.upserted/disabled` 事件记录操作者；示例企业A2顺企专用 lane 仍受既有 home worker 与映射守卫，不被通用绑定绕过。

示例企业A常驻 Worker 使用独立 `C:\ProgramData\PublishCenter\Worker`，由 `PublishCenter-Hub-Worker` 以 `NETWORK SERVICE` AtStartup 运行。安装器只生成注册哈希，不自动启动；Hub 管理员审批后再启动任务。state 只保存在 ACL 受限目录。`/worker/resume` 只允许原注册凭证恢复同一个 Worker，换发时撤销旧会话，不能注册新身份。普通心跳只更新内存中的到期时间，不重复写 state。

即时领取使用 PostgreSQL `LISTEN/NOTIFY` 和 `POST /api/v1/worker/jobs/wait`：默认等待 25 秒，新任务通知后立即执行原有事务领取；`/jobs/claim` 保留兼容。Worker 请求超时为等待时间加 10 秒，错误按 1、2、4…30 秒退避，长轮询空返回后不再额外等待。通知发送必须等待完成，避免 CLI 关闭数据库连接时丢失通知。`worker-control-cli` 退出时先调用 `WorkerControl.close()` 清理本地未来通知定时器，再关闭数据库；延迟入队不会让 CLI 空等到可用时间。

跨机验收仍只允许 `synthetic.echo`：示例企业A常驻 Worker 已绑定唯一隔离账号组，绑定驱动任务和强制过期后的身份恢复均通过。最终三次 PostgreSQL 通知实测的“入队事件→领取事件”为 1.873／2.158／1.618ms，全部 `attempts=1`、提交事件 0。监控已实测 API 与 Worker 离线／恢复告警；（截至 2026-11-23）Worker 尚未开放 `legacy.shunqi.dry_run` 能力；其后已开放 legacy.shunqi.* 与远程接管（见 产物库/文档/Hub发布系统-阶段性交接-20261128.md）。异机加密备份、UNKNOWN 人工对账仍是独立后续工作。

## 验证

```powershell
npm run typecheck
npm test
npm run build
npm run test:smoke -w @publishcenter/hub-api
npm run test:phase3-staging -w @publishcenter/hub-api
npm run test:tenant_a-dry-run -w @publishcenter/hub-api
```

2026-11-23 历史回归结果为类型检查、构建和 26 项测试通过；2026-11-25 双角色扩展新增首登改密、会话撤销、客户归属、授权撤权、归档停用和负向 API 隔离测试；同日内容资产扩展新增上传／粘贴、版本去重、只读门禁、执行包一致性、伪造回报拒绝和禁止外部提交测试。当前测试数量以 `npm test` 实时输出为准。`database.test.ts` 覆盖空库启动后动态建用户、API 重启会话恢复及删空用户收紧；`worker-admin.test.ts` 覆盖管理员定向分配、离线／能力不符拒绝、普通账号与来源隔离；`worker-binding.test.ts` 覆盖企业默认、组覆盖、改派只影响新任务、停用失败关闭与审计；`worker-long-poll.test.ts` 覆盖即时唤醒、互斥领取和短轮询兼容；`worker-staging.test.ts` 覆盖定时竞争、归属及断线场景，`tenant_a-shunqi-dry-run.test.ts` 覆盖五标签映射、定向 Worker、授权失败关闭、零提交事件和旧 Chrome 返回契约。

PGlite 测试只用于 SQL／事务回归，不能替代外部 PostgreSQL 验收。

真实数据库联调脚本会写入测试数据，因此同时使用连接串和数据库名双重保护；只允许连接名为 `publishcenter_hub_smoke` 的专用空库：

```powershell
$env:HUB_DATABASE_URL = 'postgresql://hub_app:REPLACE_WITH_SECRET@127.0.0.1:5432/publishcenter_hub_smoke'
$env:HUB_DATABASE_SMOKE = '1'
npm run test:database-smoke -w @publishcenter/hub-api
Remove-Item Env:HUB_DATABASE_SMOKE
```

该脚本验证两个用户同时登录、SQL 租户隔离、随机端口首页、API 重启后会话、审计与迁移幂等；结束后不会留下 API 常驻服务。专用测试库仍应由执行者按测试流程清理。

## 源码与敏感数据

源码包不应包含：`node_modules`、`.env`、数据库连接串、真实用户口令、Cookie、Worker state、原始 enrollment/session token、CA／TLS 私钥、`users.json`、`read-model.json`、旧文章正文、真实交付 URL、Chrome profiles 或 PostgreSQL 数据目录。交付源码包可包含已构建的 `dist`，便于隔离部署。
