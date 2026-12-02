# PublishCenter

多平台内容发布自动化的公开脱敏快照。原项目是一个本地运行的发布工作空间：用 Playwright 驱动多套独立 Chrome 实例，完成登录态维护、批量填表、草稿/正式发布、结果回传与任务编排；同时提供一个基于 Fastify + PostgreSQL + Vue 3 的发布任务中心（Hub）与 Worker。

> 这是**脱敏后的代码子集**，不是可直接用于生产的环境。客户资料、平台账号、Cookie/Token、浏览器 profile、日志、内部运维脚本与定时任务均已剔除或替换为占位符，原始 git 历史未包含。

## 目录结构

```
publish-pipeline/
  index.js                 # 发布编排入口（批次、草稿/正式发布、断点续跑）
  config.example.json      # 配置模板
  credentials.example.json # 平台账号模板（真实文件不入库）
  lib/                     # 编排、锁、状态、节奏、配图、去重等基础模块
  platforms/               # 15 个平台的 Playwright 适配器（*.v4.js）
  plugins/                 # 规则/上下文/表格预览等插件
  rules/                   # 规则片段与别名表
  auth-manager/            # 本地授权中心（9876）：Chrome 实例、登录态检测、端口分配
  scripts/                 # 校验、打包、迁移、回归与运维辅助脚本
  hub/                     # 发布任务中心
    api/                   # Fastify + PostgreSQL 后端
    web/                   # Vue 3 前端
    worker/                # 任务执行端
    deploy/                # Windows 部署脚本
  sites/                   # 官网内容发布辅助
```

## 架构概览

1. **auth-manager**：在本机启动带调试端口的 Chrome 实例，按「企业 × 平台」分配端口，检测登录态。只维护 Cookie 名称/域与到期判断，**不保存 Cookie 值**。
2. **index.js**：读取批次 JSON，按平台注册表加载适配器，逐篇填表、按节奏限速、记录断点；默认草稿，显式 `--publish` 才正式发布。
3. **hub**：多租户任务中心。API 负责任务、内容资产、Worker 控制与审计；Web 提供看板；Worker 领取任务并在执行机完成发布。
4. **platforms/**：每平台一个适配器，封装登录判据、页面选择器、填表与提交后的结果解析。

## 运行前提

- Node.js **>= 22**（Hub 的 `engines` 要求；管线主体在 Node 20+ 可运行）
- Playwright **1.62.1**（`publish-pipeline/package.json`）
- Python **3.10+**（部分校验/打包脚本）
- Chrome / Chromium（路径由 `config.json` 的 `chromePath` / `browser` 指定）
- PostgreSQL **14+**（仅 Hub 需要）
- 主要验证环境为 Windows

## 快速开始

```bash
cd publish-pipeline
npm install

# 复制模板并按本机环境修改
cp config.example.json config.json
cp credentials.example.json credentials.json
cp auth-manager/enterprises.example.json auth-manager/enterprises.json
```

准备一个批次文件（格式见 `lib/batch-contract.js`），先干跑验证字段：

```bash
node index.js --dry-run my-batch.json
node index.js --publish my-batch.json --max-items 10
```

Hub：

```bash
cd publish-pipeline/hub
npm install
npm run db:migrate
npm run dev:api
npm run dev:web
```

## 配置说明

| 文件 | 用途 | 是否入库 |
|---|---|---|
| `publish-pipeline/config.json` | 浏览器/Node 路径、平台 URL 与选择器、端口偏移 | 否（模板入库） |
| `publish-pipeline/credentials.json` | 各「企业:平台」账号口令或 accessToken | 否（模板入库） |
| `publish-pipeline/auth-manager/enterprises.json` | 企业清单、默认企业与端口偏移 | 否（模板入库） |
| `publish-pipeline/hub/.env` / 部署参数 | 数据库连接、管理员初始化 | 否 |

## 脱敏与裁剪说明

- 企业名统一替换为「示例企业A～G」，品牌/法人替换为「示例品牌」「示例法人」
- 手机号替换为 `13800000000`，身份证号替换为 `REDACTED_ID`
- 口令、Token、Cookie 值统一替换为 `REDACTED`
- 内部业务域名与公网 IP 替换为 `example.com` / `203.0.113.x`（RFC 5737 文档地址段）
- 未包含：客户稿件与产物、知识库、配图素材、浏览器 profile、`auth-state`、Cookie 文件、运行日志、进度台账、内部运维/备份/部署脚本、定时任务定义、原仓库提交历史
- 部分企业专属模块与数据基线被整体移除，因此**并非所有入口都能开箱运行**

## 安全

仓库在导出时执行了密钥/凭据扫描（私钥块、常见云厂商 Key、Token、口令字段、Cookie 值）与手机号/邮箱检查；未发现真实凭据。若你发现遗漏，请提交 issue，不要公开粘贴敏感值。

## 许可

本仓库未附开源许可证。代码与文档仅作技术参考，版权归原作者所有。