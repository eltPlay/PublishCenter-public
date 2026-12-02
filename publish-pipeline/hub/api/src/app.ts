import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { AuthService, LoginRateLimitError } from './auth.js';
import type { AuthProvider } from './auth-contract.js';
import { PgDatabase, type HubDatabase } from './database.js';
import { DatabaseAuthService } from './database-auth.js';
import { CustomerService } from './customer-service.js';
import { AccountGroupService } from './account-groups.js';
import { PLATFORM_CATALOG } from './platforms.js';
import { ContentAssetService } from './content-assets.js';
import { LegacyIndexService } from './legacy-index.js';
import { UserAdminService } from './user-admin.js';
import { HubHttpError } from './http-error.js';
import { WorkerControl, WorkerControlError } from './worker-control.js';
import { registerWorkerRoutes } from './worker-routes.js';
import { RemoteControl } from './remote-control.js';
import { PostgresReadRepository } from './postgres-repository.js';
import { ForbiddenError, ReadRepository } from './repository.js';
import type { ListQuery } from './types.js';

const SESSION_COOKIE = 'pc_hub_session';

export interface AppOptions {
  readModelPath?: string;
  usersFile?: string;
  database?: HubDatabase;
  databaseUrl?: string;
  closeDatabaseOnClose?: boolean;
  workerControl?: WorkerControl;
  webDist?: string;
  workspaceRoot?: string;
  allowedOrigins: string[];
  secureCookies?: boolean;
  logger?: boolean;
  https?: { key: string; cert: string };
}

function listQuery(request: FastifyRequest): ListQuery {
  const query = request.query as Record<string, string | undefined>;
  return {
    tenant_id: query.tenant_id,
    platform: query.platform,
    status: query.status,
    limit: Math.min(100, Math.max(1, Number(query.limit ?? 50) || 50)),
    offset: Math.max(0, Number(query.offset ?? 0) || 0),
  };
}

async function exists(directory: string | undefined): Promise<boolean> {
  if (!directory) return false;
  try {
    await access(directory);
    return true;
  } catch {
    return false;
  }
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const ownsDatabase = !options.database && Boolean(options.databaseUrl);
  const database = options.database ?? (options.databaseUrl ? new PgDatabase(options.databaseUrl) : undefined);
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
    ...(options.https ? { https: options.https } : {}),
  });
  let databaseClosed = false;
  const closeDatabase = async () => {
    if (database && !databaseClosed) {
      databaseClosed = true;
      await database.close();
    }
  };
  try {
    const repository = database
      ? await PostgresReadRepository.load(database)
      : await ReadRepository.load(options.readModelPath ?? '');
    const auth: AuthProvider = database
      ? await DatabaseAuthService.load(database)
      : await AuthService.load(options.usersFile ?? '');
    const userAdmin = database ? new UserAdminService(database) : null;
    const customers = database ? new CustomerService(database) : null;
    const accountGroups = database && customers ? new AccountGroupService(database, customers) : null;
    const workerControl = options.workerControl ?? (database && (await database.query("SELECT version FROM schema_migrations WHERE version = '003_worker_control'")).rowCount === 1
      ? new WorkerControl(database)
      : null);
    const remoteControl = workerControl && database ? new RemoteControl(database, workerControl) : null;
    const contentAssets = database ? new ContentAssetService(database, workerControl, options.workspaceRoot ?? '') : null;
    const legacyIndex = database && options.workspaceRoot ? new LegacyIndexService(database, options.workspaceRoot) : null;
    if (workerControl && database?.listenForJobNotifications) {
      await database.listenForJobNotifications((payload) => {
        try {
          const notification = JSON.parse(payload) as { availableAt?: string };
          workerControl.notifyJobAvailable(notification.availableAt);
        } catch {
          workerControl.notifyJobAvailable();
        }
      });
    }
    if (workerControl) app.addHook('onClose', async () => workerControl.close());
    if (remoteControl) app.addHook('onClose', async () => remoteControl.close());
    if (database && (ownsDatabase || options.closeDatabaseOnClose)) {
      app.addHook('onClose', closeDatabase);
    }
    const allowedOrigins = new Set(options.allowedOrigins);
    await app.register(fastifyCookie);
    app.decorateRequest('auth', null);

    app.addHook('onSend', async (request, reply) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      if (request.url.startsWith('/api/')) {
        reply.header('Cache-Control', 'no-store');
        reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      } else {
        reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
      }
    });

    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ForbiddenError) return reply.code(403).send({ error: 'FORBIDDEN', message: error.message });
      if (error instanceof HubHttpError) return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      if (error instanceof WorkerControlError) return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      if (error instanceof LoginRateLimitError) return reply.code(429).send({ error: 'LOGIN_RATE_LIMITED', message: error.message });
      if (error instanceof Error && error.message === 'AUTH_NOT_CONFIGURED') {
        return reply.code(503).send({ error: 'AUTH_NOT_CONFIGURED', message: '尚未创建用户，请先运行用户创建命令' });
      }
      const candidate = error as { statusCode?: number | string; message?: string };
      const statusCode = Number(candidate.statusCode) >= 400 ? Number(candidate.statusCode) : 500;
      if (statusCode >= 500) app.log.error(error);
      return reply.code(statusCode).send({
        error: statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
        message: statusCode >= 500 ? '服务器内部错误' : candidate.message ?? '请求处理失败',
      });
    });

    const checkOrigin = async (request: FastifyRequest, reply: FastifyReply) => {
      const origin = request.headers.origin;
      if (origin && !allowedOrigins.has(origin)) {
        return reply.code(403).send({ error: 'ORIGIN_REJECTED', message: '请求来源不在允许列表中' });
      }
    };

    const requireAdmin = async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.auth!.user.role !== 'ADMIN') {
        return reply.code(403).send({ error: 'FORBIDDEN', message: '需要管理员权限' });
      }
    };

    app.get('/api/v1/health', async () => ({
      ok: true,
      phase: workerControl ? 'phase3-worker-synthetic-isolated' : database ? 'phase2-postgresql-read-only' : 'phase1-file-read-only',
      storage: database ? 'postgresql' : 'file',
      read_only: workerControl === null,
      business_read_only: true,
      production_publishing: false,
      synthetic_only: false,
      dry_run_only: workerControl !== null,
      auth_configured: await auth.isConfigured(),
      worker_control: workerControl !== null,
      worker_long_polling: workerControl !== null,
      worker_job_notifications: database?.listenForJobNotifications ? 'postgresql' : workerControl ? 'local' : null,
      model_generated_at: await repository.generatedAt().catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith('DATABASE_IMPORT_REQUIRED')) return null;
        throw error;
      }),
    }));

    app.post('/api/v1/auth/login', {
      preHandler: checkOrigin,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['login', 'password'],
          properties: {
            login: { type: 'string', minLength: 3, maxLength: 64 },
            password: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
      },
    }, async (request, reply) => {
      const body = request.body as { login: string; password: string };
      const result = await auth.login(body.login, body.password, request.ip);
      if (!result) return reply.code(401).send({ error: 'LOGIN_FAILED', message: '登录名或密码错误' });
      reply.setCookie(SESSION_COOKIE, result.session_id, {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: options.secureCookies ?? false,
        maxAge: 8 * 60 * 60,
      });
      return { user: result.user };
    });

    app.post('/api/v1/auth/logout', { preHandler: checkOrigin }, async (request, reply) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      if (sessionId) await auth.logout(sessionId);
      reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict' });
      return { ok: true };
    });

    if (workerControl && remoteControl) await registerWorkerRoutes(app, workerControl, remoteControl);

    await app.register(async (protectedRoutes) => {
      protectedRoutes.addHook('preHandler', async (request, reply) => {
        const session = await auth.authenticate(request.cookies[SESSION_COOKIE]);
        if (!session) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: '请先登录' });
        request.auth = session;
        const routePath = request.url.split('?', 1)[0] ?? '';
        if (session.user.must_change_password && !['/api/v1/auth/me', '/api/v1/auth/change-password'].includes(routePath)) {
          return reply.code(403).send({ error: 'PASSWORD_CHANGE_REQUIRED', message: '首次登录或密码重置后，请先修改密码' });
        }
      });

      protectedRoutes.get('/api/v1/auth/me', async (request) => ({ user: request.auth!.user }));
      protectedRoutes.post('/api/v1/auth/change-password', {
        preHandler: checkOrigin,
        schema: {
          body: {
            type: 'object', additionalProperties: false, required: ['currentPassword', 'newPassword'],
            properties: {
              currentPassword: { type: 'string', minLength: 1, maxLength: 256 },
              newPassword: { type: 'string', minLength: 12, maxLength: 256 },
            },
          },
        },
      }, async (request, reply) => {
        const body = request.body as { currentPassword: string; newPassword: string };
        const updated = await auth.changePassword(request.auth!.session_id, body.currentPassword, body.newPassword);
        if (!updated) return reply.code(400).send({ error: 'PASSWORD_CHANGE_FAILED', message: '当前密码不正确，请重试' });
        return { user: updated };
      });
      protectedRoutes.get('/api/v1/overview', async (request) => {
        try {
          return await repository.overview(request.auth!.user);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('DATABASE_IMPORT_REQUIRED')) {
            throw new HubHttpError('DATABASE_IMPORT_REQUIRED', '历史数据待导入评审：旧系统客户与任务需管理员评审导入后才会显示。', 409);
          }
          throw error;
        }
      });
      protectedRoutes.get('/api/v1/tenants', async (request) => ({ items: await repository.tenants(request.auth!.user) }));
      if (database && customers && userAdmin) {
        const tenantParams = {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 200 } },
        };
        protectedRoutes.get('/api/v1/tenants/:id', { schema: { params: tenantParams } }, async (request) => ({
          item: await customers.get(request.auth!.user, (request.params as { id: string }).id),
        }));
        protectedRoutes.post('/api/v1/tenants', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object', additionalProperties: false, required: ['displayName'],
              properties: { displayName: { type: 'string', minLength: 1, maxLength: 120 } },
            },
          },
        }, async (request, reply) => {
          const body = request.body as { displayName: string };
          if (!body.displayName.trim()) return reply.code(400).send({ error: 'INVALID_CUSTOMER_NAME', message: '客户名称不能为空' });
          const item = await customers.create(request.auth!.user, body.displayName);
          return reply.code(201).send({ item });
        });
        protectedRoutes.patch('/api/v1/tenants/:id', {
          preHandler: checkOrigin,
          schema: {
            params: tenantParams,
            body: {
              type: 'object', additionalProperties: false, required: ['displayName'],
              properties: { displayName: { type: 'string', minLength: 1, maxLength: 120 } },
            },
          },
        }, async (request, reply) => {
          const body = request.body as { displayName: string };
          if (!body.displayName.trim()) return reply.code(400).send({ error: 'INVALID_CUSTOMER_NAME', message: '客户名称不能为空' });
          return { item: await customers.rename(request.auth!.user, (request.params as { id: string }).id, body.displayName) };
        });
        protectedRoutes.post('/api/v1/tenants/:id/archive', {
          preHandler: [checkOrigin, requireAdmin], schema: { params: tenantParams },
        }, async (request) => {
          await customers.archive(request.auth!.user, (request.params as { id: string }).id);
          return { ok: true };
        });
        protectedRoutes.get('/api/v1/tenants/:id/memberships', {
          preHandler: requireAdmin, schema: { params: tenantParams },
        }, async (request) => ({
          items: await customers.memberships(request.auth!.user, (request.params as { id: string }).id),
        }));
        protectedRoutes.put('/api/v1/tenants/:id/memberships', {
          preHandler: [checkOrigin, requireAdmin],
          schema: {
            params: tenantParams,
            body: {
              type: 'object', additionalProperties: false, required: ['userId'],
              properties: { userId: { type: 'string', minLength: 8, maxLength: 80 } },
            },
          },
        }, async (request) => {
          await customers.grant(
            request.auth!.user,
            (request.params as { id: string }).id,
            (request.body as { userId: string }).userId,
          );
          return { ok: true };
        });
        protectedRoutes.delete('/api/v1/tenants/:id/memberships/:userId', {
          preHandler: [checkOrigin, requireAdmin],
          schema: {
            params: {
              type: 'object', additionalProperties: false, required: ['id', 'userId'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 200 },
                userId: { type: 'string', minLength: 8, maxLength: 80 },
              },
            },
          },
        }, async (request) => {
          const params = request.params as { id: string; userId: string };
          await customers.revoke(request.auth!.user, params.id, params.userId);
          return { ok: true };
        });

        protectedRoutes.get('/api/v1/platform-catalog', async () => ({ items: PLATFORM_CATALOG }));
        // 1128 r26c 授权中心企业优先：返回每企业已绑定平台的授权上下文（企业别名读 enterprise-aliases.json 正本，代码不写死企业名）。
        protectedRoutes.get('/api/v1/auth-context', { preHandler: requireAdmin }, async () => {
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          let aliases: Record<string, { of?: string; platforms?: string[] }> = {};
          if (options.workspaceRoot) {
            try {
              const raw = await readFile(path.join(options.workspaceRoot, 'publish-pipeline', 'auth-manager', 'enterprise-aliases.json'), 'utf8');
              aliases = JSON.parse(raw).accounts ?? {};
            } catch { aliases = {}; }
          }
          const tenantRows = (await database.query<{ id: string; display_name: string }>(`SELECT id, display_name FROM tenants WHERE customer_status = 'ACTIVE' ORDER BY display_name`)).rows;
          const bindRows = (await database.query<{ tenant_id: string; group_key: string; worker_id: string; capabilities: string[]; worker_label: string; worker_state: string }>(
            `SELECT b.tenant_id, b.group_key, b.worker_id, b.capabilities, w.label AS worker_label, w.state AS worker_state
             FROM tenant_worker_bindings b JOIN workers w ON w.id = b.worker_id WHERE b.enabled = true`)).rows;
          const aliasRows = (await database.query<{ tenant_id: string; source_label: string; account_code: string }>(
            `SELECT tenant_id, source_label, account_code FROM tenant_aliases`)).rows;
          const codeLabel = new Map(aliasRows.map((r) => [r.tenant_id + '|' + r.account_code, r.source_label]));
          // 1202 r32：授权中心卡片学老版——带每账号组最近一次探测（时间/结果），供"最后检测"与状态色卡片。
          const probeRows = (await database.query<{ group_key: string; status: string; created_at: string; released_at: string | null; last_error: string | null; result: Record<string, unknown> | null }>(
            `SELECT DISTINCT ON (j.group_key) j.group_key, j.status, j.created_at, l.released_at, j.last_error, l.result
             FROM execution_jobs j
             LEFT JOIN execution_leases l ON l.id = (SELECT latest.id FROM execution_leases latest WHERE latest.job_id = j.id ORDER BY latest.acquired_at DESC LIMIT 1)
             WHERE j.payload->>'mode' = 'probe' AND j.job_type LIKE 'legacy.%.dry_run'
             ORDER BY j.group_key, j.created_at DESC`)).rows;
          const probeMap = new Map(probeRows.map((r) => [r.group_key, { at: r.released_at ?? r.created_at, ok: r.status === 'SUCCEEDED' && r.result?.authorized === true, status: r.status, code: String(r.result?.code ?? ''), message: String(r.result?.message ?? r.last_error ?? '') }]));
          const items: { tenantId: string; tenantName: string; enterprise: string; accountCode: string; platform: string; workerId: string; workerLabel: string; workerState: string; resolved: boolean; lastProbe: { at: string; ok: boolean; status: string; code: string; message: string } | null }[] = [];
          for (const b of bindRows) {
            const m = /^tenant_a:([a-z0-9]+):([a-z]+)$/.exec(b.group_key);
            if (!m || !b.capabilities.some((c) => c.startsWith('legacy.'))) continue;
            const accountCode = m[1]; const platform = m[2];
            if (!accountCode || !platform) continue;
            const tenant = tenantRows.find((t) => t.id === b.tenant_id);
            const digit = (accountCode.match(/(\d+)$/) || [])[1];
            // 账号位 a<N> ↔ 别名尾号 N 对应（现行示例企业A约定；多企业接入后改为绑定显式字段，届时删此匹配）。
            const aliasKey = Object.keys(aliases).find((k) => { const al = aliases[k]; return !!al && al.of === tenant?.display_name && Array.isArray(al.platforms) && al.platforms.includes(platform) && (digit == null || k.endsWith(digit)); });
            const enterprise = codeLabel.get(b.tenant_id + '|' + accountCode) ?? aliasKey ?? accountCode;
            items.push({ tenantId: b.tenant_id, tenantName: tenant?.display_name ?? b.tenant_id, enterprise, accountCode, platform, workerId: b.worker_id, workerLabel: b.worker_label, workerState: b.worker_state, resolved: !!codeLabel.get(b.tenant_id + '|' + accountCode) || !!aliasKey, lastProbe: probeMap.get(b.group_key) ?? null });
          }
          return { tenants: tenantRows, items };
        });
        const groupParams = {
          type: 'object', additionalProperties: false, required: ['id', 'groupId'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 200 },
            groupId: { type: 'string', minLength: 8, maxLength: 100 },
          },
        };
        const platformsSchema = { type: 'array', items: { type: 'string', minLength: 1, maxLength: 40 } };
        protectedRoutes.get('/api/v1/tenants/:id/account-groups', { schema: { params: tenantParams } }, async (request) => ({
          items: await accountGroups!.list(request.auth!.user, (request.params as { id: string }).id),
        }));
        protectedRoutes.post('/api/v1/tenants/:id/account-groups', {
          preHandler: checkOrigin,
          schema: {
            params: tenantParams,
            body: {
              type: 'object', additionalProperties: false, required: ['name', 'platforms'],
              properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, platforms: platformsSchema },
            },
          },
        }, async (request, reply) => {
          const body = request.body as { name: string; platforms: string[] };
          const item = await accountGroups!.create(request.auth!.user, (request.params as { id: string }).id, body.name, body.platforms);
          return reply.code(201).send({ item });
        });
        protectedRoutes.patch('/api/v1/tenants/:id/account-groups/:groupId', {
          preHandler: checkOrigin,
          schema: {
            params: groupParams,
            body: {
              type: 'object', additionalProperties: false,
              properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, platforms: platformsSchema },
            },
          },
        }, async (request) => {
          const params = request.params as { id: string; groupId: string };
          const body = request.body as { name?: string; platforms?: string[] };
          return { item: await accountGroups!.update(request.auth!.user, params.id, params.groupId, body) };
        });
        protectedRoutes.post('/api/v1/tenants/:id/account-groups/:groupId/archive', {
          preHandler: checkOrigin, schema: { params: groupParams },
        }, async (request) => {
          const params = request.params as { id: string; groupId: string };
          await accountGroups!.archive(request.auth!.user, params.id, params.groupId);
          return { ok: true };
        });

        protectedRoutes.get('/api/v1/users', { preHandler: requireAdmin }, async () => ({ items: await userAdmin.list() }));
        protectedRoutes.post('/api/v1/users', {
          preHandler: [checkOrigin, requireAdmin],
          schema: {
            body: {
              type: 'object', additionalProperties: false,
              required: ['login', 'displayName', 'role', 'password'],
              properties: {
                login: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{3,64}$' },
                displayName: { type: 'string', minLength: 1, maxLength: 80 },
                role: { type: 'string', enum: ['ADMIN', 'MEMBER'] },
                password: { type: 'string', minLength: 12, maxLength: 256 },
              },
            },
          },
        }, async (request, reply) => {
          const body = request.body as { login: string; displayName: string; role: 'ADMIN' | 'MEMBER'; password: string };
          if (!body.displayName.trim()) return reply.code(400).send({ error: 'INVALID_DISPLAY_NAME', message: '姓名不能为空' });
          return reply.code(201).send({ item: await userAdmin.create(request.auth!.user, body) });
        });
        protectedRoutes.post('/api/v1/users/:id/disable', {
          preHandler: [checkOrigin, requireAdmin],
          schema: { params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 8, maxLength: 80 } } } },
        }, async (request) => {
          await userAdmin.disable(request.auth!.user, (request.params as { id: string }).id);
          return { ok: true };
        });
        protectedRoutes.post('/api/v1/users/:id/reset-password', {
          preHandler: [checkOrigin, requireAdmin],
          schema: {
            params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 8, maxLength: 80 } } },
            body: {
              type: 'object', additionalProperties: false, required: ['newPassword'],
              properties: { newPassword: { type: 'string', minLength: 12, maxLength: 256 } },
            },
          },
        }, async (request) => {
          await userAdmin.resetPassword(
            request.auth!.user,
            (request.params as { id: string }).id,
            (request.body as { newPassword: string }).newPassword,
          );
          return { ok: true };
        });
      }

      if (database && contentAssets) {
        const assetParams = {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string', minLength: 8, maxLength: 100 } },
        };
        protectedRoutes.get('/api/v1/content-assets', {
          schema: {
            querystring: {
              type: 'object', additionalProperties: false,
              properties: {
                tenant_id: { type: 'string', maxLength: 200 },
                status: { type: 'string', pattern: '^(ACTIVE|ARCHIVED|ALL)$' },
                asset_type: { type: 'string', pattern: '^(DOCUMENT|ARTICLE|IMAGE)$' },
                source: { type: 'string', pattern: '^(UPLOAD|PASTE|LEGACY_IMPORT)$' },
                limit: { type: 'string', pattern: '^[0-9]{1,3}$' },
                offset: { type: 'string', pattern: '^[0-9]{1,9}$' },
              },
            },
          },
        }, async (request) => {
          const query = request.query as { tenant_id?: string; status?: 'ACTIVE' | 'ARCHIVED' | 'ALL'; asset_type?: 'DOCUMENT' | 'ARTICLE' | 'IMAGE'; source?: 'UPLOAD' | 'PASTE' | 'LEGACY_IMPORT'; limit?: string; offset?: string };
          return contentAssets.list(request.auth!.user, {
            tenant_id: query.tenant_id,
            status: query.status,
            asset_type: query.asset_type,
            source: query.source,
            limit: Math.min(100, Math.max(1, Number(query.limit ?? 50) || 50)),
            offset: Math.max(0, Number(query.offset ?? 0) || 0),
          });
        });
        protectedRoutes.post('/api/v1/content-assets/paste', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object', additionalProperties: false, required: ['tenantId', 'title', 'content'],
              properties: {
                tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
                content: { type: 'string', minLength: 1, maxLength: 1000000 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.createFromPaste(request.auth!.user, request.body as { tenantId: string; title: string; content: string });
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.post('/api/v1/content-assets/upload', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object', additionalProperties: false, required: ['tenantId', 'title', 'filename', 'contentBase64'],
              properties: {
                tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
                filename: { type: 'string', minLength: 1, maxLength: 200 },
                contentBase64: { type: 'string', minLength: 4, maxLength: 1500000 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.createFromUpload(
            request.auth!.user,
            request.body as { tenantId: string; title: string; filename: string; contentBase64: string },
          );
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.post('/api/v1/content-assets/upload-docx', {
          preHandler: checkOrigin,
          bodyLimit: 12 * 1024 * 1024,
          schema: {
            body: {
              type: 'object', additionalProperties: false, required: ['tenantId', 'title', 'filename', 'contentBase64'],
              properties: {
                tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
                filename: { type: 'string', minLength: 1, maxLength: 200 },
                contentBase64: { type: 'string', minLength: 4, maxLength: 11200000 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.createFromDocxUpload(
            request.auth!.user,
            request.body as { tenantId: string; title: string; filename: string; contentBase64: string },
          );
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.post('/api/v1/content-assets/upload-image', {
          preHandler: checkOrigin,
          bodyLimit: 8 * 1024 * 1024,
          schema: {
            body: {
              type: 'object', additionalProperties: false, required: ['tenantId', 'title', 'filename', 'contentBase64'],
              properties: {
                tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
                filename: { type: 'string', minLength: 1, maxLength: 200 },
                contentBase64: { type: 'string', minLength: 4, maxLength: 7000000 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.createFromImageUpload(
            request.auth!.user,
            request.body as { tenantId: string; title: string; filename: string; contentBase64: string },
          );
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.get('/api/v1/content-assets/:id', { schema: { params: assetParams } }, async (request) => ({
          item: await contentAssets.get(request.auth!.user, (request.params as { id: string }).id),
        }));
        protectedRoutes.post('/api/v1/content-assets/:id/revisions', {
          preHandler: checkOrigin,
          schema: {
            params: assetParams,
            body: {
              type: 'object', additionalProperties: false, required: ['content'],
              properties: {
                content: { type: 'string', minLength: 1, maxLength: 1000000 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.addRevision(
            request.auth!.user,
            (request.params as { id: string }).id,
            request.body as { content: string; title?: string },
          );
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.post('/api/v1/content-assets/:id/archive', {
          preHandler: checkOrigin,
          schema: { params: assetParams },
        }, async (request) => contentAssets.archive(request.auth!.user, (request.params as { id: string }).id));
        protectedRoutes.post('/api/v1/content-assets/:id/restore', {
          preHandler: checkOrigin,
          schema: { params: assetParams },
        }, async (request) => contentAssets.restore(request.auth!.user, (request.params as { id: string }).id));
        protectedRoutes.post('/api/v1/content-assets/:id/validate', {
          preHandler: checkOrigin,
          schema: {
            params: assetParams,
            body: {
              type: 'object', additionalProperties: false,
              properties: { targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 } },
            },
          },
        }, async (request, reply) => {
          const body = (request.body ?? {}) as { targetWorkerId?: string };
          const item = await contentAssets.validate(request.auth!.user, (request.params as { id: string }).id, body.targetWorkerId);
          return reply.code(202).send({ item });
        });
        protectedRoutes.get('/api/v1/content-assets/:id/file', { schema: { params: assetParams } }, async (request, reply) => {
          const file = await contentAssets.getFile(request.auth!.user, (request.params as { id: string }).id);
          reply.header('Content-Type', file.mediaType);
          reply.header('Content-Disposition', `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
          return reply.send(file.bytes);
        });
        protectedRoutes.post('/api/v1/content-assets/:id/file-revision', {
          preHandler: checkOrigin,
          bodyLimit: 12 * 1024 * 1024,
          schema: {
            params: assetParams,
            body: {
              type: 'object', additionalProperties: false, required: ['filename', 'contentBase64'],
              properties: {
                filename: { type: 'string', minLength: 1, maxLength: 200 },
                contentBase64: { type: 'string', minLength: 4, maxLength: 11200000 },
              },
            },
          },
        }, async (request, reply) => {
          const result = await contentAssets.addFileRevision(
            request.auth!.user,
            (request.params as { id: string }).id,
            request.body as { filename: string; contentBase64: string },
          );
          return reply.code(result.duplicate ? 200 : 201).send(result);
        });
        protectedRoutes.post('/api/v1/content-assets/:id/delete', {
          preHandler: checkOrigin,
          schema: {
            params: assetParams,
            body: {
              type: 'object', additionalProperties: false, required: ['confirmTitle'],
              properties: { confirmTitle: { type: 'string', minLength: 1, maxLength: 200 } },
            },
          },
        }, async (request) => contentAssets.delete(
          request.auth!.user,
          (request.params as { id: string }).id,
          (request.body as { confirmTitle: string }).confirmTitle,
        ));
        if (legacyIndex) {
          protectedRoutes.get('/api/v1/content-assets/legacy-index/roots', { preHandler: requireAdmin }, async (request) => legacyIndex.roots(request.auth!.user));
          protectedRoutes.get('/api/v1/content-assets/legacy-index/subdirs', {
            preHandler: requireAdmin,
            schema: { querystring: { type: 'object', additionalProperties: false, required: ['root'], properties: { root: { type: 'string', minLength: 1, maxLength: 100 } } } },
          }, async (request) => legacyIndex.subdirs(request.auth!.user, (request.query as { root: string }).root));
          protectedRoutes.post('/api/v1/content-assets/legacy-index', {
            preHandler: [checkOrigin, requireAdmin],
            schema: {
              body: {
                type: 'object', additionalProperties: false, required: ['tenantId', 'directory'],
                properties: {
                  tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                  directory: { type: 'string', minLength: 1, maxLength: 300 },
                },
              },
            },
          }, async (request) => {
            const body = request.body as { tenantId: string; directory: string };
            return { item: await legacyIndex.run(request.auth!.user, body) };
          });
        }
      }

      const listOptions = {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tenant_id: { type: 'string', maxLength: 80 },
              platform: { type: 'string', maxLength: 40 },
              status: { type: 'string', maxLength: 40 },
              limit: { type: 'string', pattern: '^[0-9]{1,3}$' },
              offset: { type: 'string', pattern: '^[0-9]{1,9}$' },
            },
          },
        },
      };
      protectedRoutes.get('/api/v1/publish-intents', listOptions, async (request) =>
        await repository.intents(request.auth!.user, listQuery(request)),
      );
      protectedRoutes.get('/api/v1/publish-attempts', listOptions, async (request) =>
        await repository.attempts(request.auth!.user, listQuery(request)),
      );
      protectedRoutes.get('/api/v1/jobs', listOptions, async (request) =>
        await repository.jobs(request.auth!.user, listQuery(request)),
      );
      protectedRoutes.get('/api/v1/events', listOptions, async (request) =>
        await repository.events(request.auth!.user, listQuery(request)),
      );
      protectedRoutes.get('/api/v1/delivery-items', listOptions, async (request) =>
        await repository.deliveries(request.auth!.user, listQuery(request)),
      );
      protectedRoutes.get('/api/v1/workers', async (request) => ({ items: await repository.workers(request.auth!.user) }));
      if (workerControl) {
        protectedRoutes.get('/api/v1/worker-bindings', async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          return { items: await workerControl.listWorkerBindings() };
        });
        protectedRoutes.put('/api/v1/worker-bindings', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['tenantId', 'groupKey', 'workerId', 'capabilities'],
              properties: {
                tenantId: { type: 'string', minLength: 1, maxLength: 200 },
                groupKey: { type: 'string', minLength: 1, maxLength: 200 },
                workerId: { type: 'string', minLength: 8, maxLength: 80 },
                capabilities: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 80 } },
              },
            },
          },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          const body = request.body as { tenantId: string; groupKey: string; workerId: string; capabilities: string[] };
          return await workerControl.upsertWorkerBinding({ ...body, actor: request.auth!.user.login });
        });
        protectedRoutes.post('/api/v1/worker-bindings/:id/disable', {
          preHandler: checkOrigin,
          schema: { params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 8, maxLength: 80 } } } },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          return await workerControl.disableWorkerBinding((request.params as { id: string }).id, request.auth!.user.login);
        });
        protectedRoutes.post('/api/v1/execution-jobs/synthetic', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId', 'message'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
                message: { type: 'string', minLength: 1, maxLength: 500 },
                title: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
          },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          const body = request.body as { targetWorkerId: string; message: string; title?: string };
          return await workerControl.enqueueSyntheticForAdmin(body);
        });
        protectedRoutes.post('/api/v1/execution-jobs/shunqi-dry-run', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
              },
            },
          },
        }, async (request, reply) => {
          const probeUser = request.auth!.user;
          const probeScoped = probeUser.role === 'MEMBER' && (probeUser.tenant_ids as string[]).includes('tenant-tenant_a-network');
          if (probeUser.role !== 'ADMIN' && !probeScoped) return reply.code(403).send({ error: 'FORBIDDEN', message: '需要管理员权限，或普通用户被授权示例企业A客户范围' });
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const group = await database.query<{ id: string }>(
            `SELECT id FROM account_groups
             WHERE tenant_id = 'tenant-tenant_a-network' AND status = 'ACTIVE' AND 'shunqi' = ANY(platforms) LIMIT 1`,
          );
          if (!group.rows.length) {
            throw new HubHttpError('ACCOUNT_GROUP_REQUIRED', '请先在「客户与账号」为示例企业A创建包含顺企网的 ACTIVE 账号组', 409);
          }
          const body = request.body as { targetWorkerId: string };
          return await workerControl.enqueueLegacyShunqiDryRun({ targetWorkerId: body.targetWorkerId, actorUserId: request.auth!.user.id });
        });
        protectedRoutes.post('/api/v1/execution-jobs/platform-probe', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId', 'platform', 'enterprise', 'accountCode'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
                platform: { type: 'string', minLength: 2, maxLength: 40 },
                enterprise: { type: 'string', minLength: 1, maxLength: 80 },
                accountCode: { type: 'string', minLength: 1, maxLength: 40 },
              },
            },
          },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '授权中心需要管理员权限' });
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const body = request.body as { targetWorkerId: string; platform: string; enterprise: string; accountCode: string };
          return await workerControl.enqueuePlatformProbe({ ...body, actorUserId: request.auth!.user.id });
        });
        // 1128 r29 M0：风控待办——按客户归属分派同事（与授权同事同一可见性口径）；「我已处理」触发只读复核闭环。
        protectedRoutes.get('/api/v1/risk-tickets', async (request) => {
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          return await workerControl.listRiskTickets(request.auth!.user);
        });
        protectedRoutes.post('/api/v1/risk-tickets/:id/resolve', {
          preHandler: checkOrigin,
          schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 8, maxLength: 80 } } } },
        }, async (request) => {
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          return await workerControl.resolveRiskTicket(id, request.auth!.user);
        });
        // 1128 r29 M1：远程接管浏览器侧——建会话/取帧（长轮询）/送输入/停止。画面与输入只 Hub 内存中转，不落库。
        protectedRoutes.post('/api/v1/remote/sessions', {
          preHandler: checkOrigin,
          schema: { body: { type: 'object', additionalProperties: false, required: ['workerId', 'tenantId', 'platform'], properties: {
            workerId: { type: 'string', minLength: 8, maxLength: 80 }, tenantId: { type: 'string', minLength: 4, maxLength: 80 },
            platform: { type: 'string', minLength: 2, maxLength: 40 }, enterprise: { type: 'string', maxLength: 80 }, accountCode: { type: 'string', maxLength: 40 },
          } } },
        }, async (request) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          return await remoteControl.createSession(request.auth!.user, request.body as { workerId: string; tenantId: string; platform: string; enterprise?: string; accountCode?: string });
        });
        protectedRoutes.get('/api/v1/remote/sessions/:id', async (request) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          return await remoteControl.getSession(request.auth!.user, id);
        });
        protectedRoutes.get('/api/v1/remote/sessions/:id/frame', async (request, reply) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          const q = request.query as { after?: string; wait?: string };
          const controller = new AbortController();
          const onClose = () => controller.abort();
          reply.raw.once('close', onClose);
          try {
            return await remoteControl.browserPollFrame(request.auth!.user, id, Number(q.after ?? 0), Number(q.wait ?? 25), controller.signal);
          } finally { reply.raw.off('close', onClose); }
        });
        protectedRoutes.get('/api/v1/remote/sessions/:id/data', async (request, reply) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          const q = request.query as { after?: string; wait?: string };
          const controller = new AbortController();
          const onClose = () => controller.abort();
          reply.raw.once('close', onClose);
          try {
            return await remoteControl.browserPollData(request.auth!.user, id, Number(q.after ?? 0), Number(q.wait ?? 25), controller.signal);
          } finally { reply.raw.off('close', onClose); }
        });
        protectedRoutes.post('/api/v1/remote/sessions/:id/input', {
          preHandler: checkOrigin,
          schema: { body: { type: 'object', required: ['events'], properties: { events: { type: 'array', maxItems: 64, items: { type: 'object' } } } } },
        }, async (request) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          const { events } = request.body as { events: Record<string, unknown>[] };
          return await remoteControl.browserPushInput(request.auth!.user, id, events);
        });
        protectedRoutes.post('/api/v1/remote/sessions/:id/stop', { preHandler: checkOrigin }, async (request) => {
          if (!remoteControl) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const { id } = request.params as { id: string };
          return await remoteControl.stopSession(request.auth!.user, id);
        });
        // 1202 r33：ops 命令经 worker TLS 投递（ADMIN），取代已接 Hub 机器的共享收件箱；回执内存可查。
        protectedRoutes.post('/api/v1/ops/:workerId', {
          preHandler: checkOrigin,
          schema: { body: { type: 'object', additionalProperties: false, required: ['script'], properties: { script: { type: 'string', minLength: 1, maxLength: 200000 }, timeoutSec: { type: 'number' } } } },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          const { workerId } = request.params as { workerId: string };
          const b = request.body as { script: string; timeoutSec?: number };
          return await workerControl.opsEnqueue(workerId, b.script, Number(b.timeoutSec ?? 120));
        });
        protectedRoutes.get('/api/v1/ops/:workerId/:id', async (request) => {
          const { workerId, id } = request.params as { workerId: string; id: string };
          return await workerControl.opsGet(workerId, id);
        });
        // 1128 r26 凭据中转（远程登录协助，试点顺企）：凭据仅内存一次性转发 worker，不落库/不打日志/不进 result。
        protectedRoutes.post('/api/v1/execution-jobs/reauth-input', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId', 'platform', 'enterprise', 'accountCode', 'authKind'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
                platform: { type: 'string', minLength: 2, maxLength: 40 },
                enterprise: { type: 'string', minLength: 1, maxLength: 80 },
                accountCode: { type: 'string', minLength: 1, maxLength: 40 },
                authKind: { type: 'string', enum: ['password', 'sms'] },
                account: { type: 'string', minLength: 1, maxLength: 128 },
                password: { type: 'string', minLength: 1, maxLength: 256 },
                phone: { type: 'string', minLength: 5, maxLength: 32 },
              },
            },
          },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '远程登录协助需要管理员权限' });
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const body = request.body as { targetWorkerId: string; platform: string; enterprise: string; accountCode: string; authKind: 'password' | 'sms'; account?: string; password?: string; phone?: string };
          return await workerControl.enqueueReauthInput({ ...body, actorUserId: request.auth!.user.id, actorLogin: request.auth!.user.login });
        });
        protectedRoutes.post('/api/v1/execution-jobs/:id/reauth-code', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['code'],
              properties: { code: { type: 'string', minLength: 4, maxLength: 8 } },
            },
          },
        }, async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '远程登录协助需要管理员权限' });
          const params = request.params as { id: string };
          const body = request.body as { code: string };
          return await workerControl.submitReauthCode(params.id, body.code, request.auth!.user.id, request.auth!.user.login);
        });
        protectedRoutes.post('/api/v1/execution-jobs/shunqi-fill-only', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId', 'assetId'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
                assetId: { type: 'string', minLength: 8, maxLength: 80 },
                accountLabel: { type: 'string', minLength: 1, maxLength: 40 },
              },
            },
          },
        }, async (request, reply) => {
          const actor = request.auth!.user;
          if (actor.role !== 'ADMIN' && !((actor.tenant_ids ?? []) as string[]).includes('tenant-tenant_a-network')) {
            return reply.code(403).send({ error: 'FORBIDDEN', message: '普通用户自助发布仅限已授权客户；请管理员在「客户与账号·分配客户」授予该客户范围' });
          }
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const group = await database.query<{ id: string }>(
            `SELECT id FROM account_groups
             WHERE tenant_id = 'tenant-tenant_a-network' AND status = 'ACTIVE' AND 'shunqi' = ANY(platforms) LIMIT 1`,
          );
          if (!group.rows.length) {
            throw new HubHttpError('ACCOUNT_GROUP_REQUIRED', '请先在「客户与账号」为示例企业A创建包含顺企网的 ACTIVE 账号组', 409);
          }
          const body = request.body as { targetWorkerId: string; assetId: string; accountLabel?: string };
          const asset = await database.query<{ title: string; revision_id: string; content_text: string; content_sha256: string }>(
            `SELECT a.title, r.id AS revision_id, r.content_text, r.content_sha256
             FROM content_assets a JOIN content_revisions r ON r.id = a.current_revision_id
             WHERE a.id = $1 AND a.tenant_id = 'tenant-tenant_a-network' AND a.status = 'ACTIVE' AND a.asset_type <> 'IMAGE'`,
            [body.assetId],
          );
          const row = asset.rows[0];
          if (!row) throw new HubHttpError('ASSET_REQUIRED', '请选择示例企业A名下的非图片 ACTIVE 内容资产', 409);
          return await workerControl.enqueueLegacyShunqiLane({
            targetWorkerId: body.targetWorkerId, mode: 'fill', assetId: body.assetId, revisionId: row.revision_id, accountLabel: body.accountLabel,
            title: row.title, content: row.content_text, contentSha256: row.content_sha256,
            actorUserId: request.auth!.user.id, actorLogin: request.auth!.user.login,
          });
        });
        protectedRoutes.post('/api/v1/execution-jobs/shunqi-publish', {
          preHandler: checkOrigin,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['targetWorkerId', 'assetId', 'confirmPhrase'],
              properties: {
                targetWorkerId: { type: 'string', minLength: 8, maxLength: 80 },
                assetId: { type: 'string', minLength: 8, maxLength: 80 },
                confirmPhrase: { type: 'string', minLength: 1, maxLength: 40 },
                accountLabel: { type: 'string', minLength: 1, maxLength: 40 },
              },
            },
          },
        }, async (request, reply) => {
          const actor = request.auth!.user;
          if (actor.role !== 'ADMIN' && !((actor.tenant_ids ?? []) as string[]).includes('tenant-tenant_a-network')) {
            return reply.code(403).send({ error: 'FORBIDDEN', message: '普通用户自助发布仅限已授权客户；请管理员在「客户与账号·分配客户」授予该客户范围' });
          }
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const group = await database.query<{ id: string }>(
            `SELECT id FROM account_groups
             WHERE tenant_id = 'tenant-tenant_a-network' AND status = 'ACTIVE' AND 'shunqi' = ANY(platforms) LIMIT 1`,
          );
          if (!group.rows.length) {
            throw new HubHttpError('ACCOUNT_GROUP_REQUIRED', '请先在「客户与账号」为示例企业A创建包含顺企网的 ACTIVE 账号组', 409);
          }
          const body = request.body as { targetWorkerId: string; assetId: string; confirmPhrase: string; accountLabel?: string };
          const asset = await database.query<{ title: string; revision_id: string; content_text: string; content_sha256: string }>(
            `SELECT a.title, r.id AS revision_id, r.content_text, r.content_sha256
             FROM content_assets a JOIN content_revisions r ON r.id = a.current_revision_id
             WHERE a.id = $1 AND a.tenant_id = 'tenant-tenant_a-network' AND a.status = 'ACTIVE' AND a.asset_type <> 'IMAGE'`,
            [body.assetId],
          );
          const row = asset.rows[0];
          if (!row) throw new HubHttpError('ASSET_REQUIRED', '请选择示例企业A名下的非图片 ACTIVE 内容资产', 409);
          return await workerControl.enqueueLegacyShunqiLane({
            targetWorkerId: body.targetWorkerId, mode: 'publish', assetId: body.assetId, revisionId: row.revision_id,
            title: row.title, content: row.content_text, contentSha256: row.content_sha256,
            actorUserId: request.auth!.user.id, actorLogin: request.auth!.user.login, confirmPhrase: body.confirmPhrase, accountLabel: body.accountLabel,
          });
        });
        protectedRoutes.get('/api/v1/shunqi-eligible-workers', async (request) => {
          if (!database) throw new HubHttpError('DATABASE_REQUIRED', '数据库未连接', 503);
          const actor = request.auth!.user;
          if (actor.role !== 'ADMIN' && !((actor.tenant_ids ?? []) as string[]).includes('tenant-tenant_a-network')) return { items: [] };
          const rows = await database.query<{ id: string; label: string; state: string; capabilities: string[]; max_concurrency: number }>(
            `SELECT id, label, state, capabilities, max_concurrency FROM workers WHERE state = 'ONLINE' AND max_concurrency > 0 ORDER BY label`,
          );
          const items = rows.rows.filter((w) => (w.capabilities ?? []).some((c) => c.startsWith('legacy.shunqi.')));
          return { items };
        });
        protectedRoutes.get('/api/v1/execution-jobs', async (request, reply) => {
          const role = request.auth!.user.role;
          if (role !== 'ADMIN' && role !== 'MEMBER') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 或 MEMBER 权限' });
          const query = request.query as { limit?: string };
          return { items: await workerControl.listJobs(Number(query.limit ?? 100), request.auth!.user) };
        });
        protectedRoutes.get('/api/v1/execution-jobs/stats', async (request) => ({ stats: await workerControl.queueStats(request.auth!.user) }));
        protectedRoutes.get('/api/v1/execution-jobs/:id', async (request) => await workerControl.jobDetail((request.params as { id: string }).id, request.auth!.user));
        protectedRoutes.post('/api/v1/execution-jobs/:id/requeue', async (request, reply) => {
          if (request.auth!.user.role !== 'ADMIN') return reply.code(403).send({ error: 'FORBIDDEN', message: '需要 ADMIN 权限' });
          return await workerControl.requeueReadOnly((request.params as { id: string }).id, request.auth!.user.id, request.auth!.user.login);
        });
      }
      protectedRoutes.get('/api/v1/reconciliation', async (request) => {
        try {
          return await repository.reconciliation(request.auth!.user);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('DATABASE_IMPORT_REQUIRED')) {
            throw new HubHttpError('DATABASE_IMPORT_REQUIRED', '旧系统台账尚未导入评审；与内容资产的旧文件索引不同，日常写稿/发布不受影响。', 409);
          }
          throw error;
        }
      });
      if (repository instanceof PostgresReadRepository) {
        protectedRoutes.get('/api/v1/audit-logs', listOptions, async (request) =>
          await repository.auditLogs(request.auth!.user, listQuery(request)),
        );
      }
    });

    if (await exists(options.webDist)) {
      await app.register(fastifyStatic, {
        root: path.resolve(options.webDist!),
        prefix: '/',
        cacheControl: false,
        // index.html 不缓存（防旧 bundle 滞留）；哈希资源长缓存。
        setHeaders: (reply, filePath) => {
          if (filePath.replace(/\\/g, '/').includes('/assets/')) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
          else reply.header('Cache-Control', 'no-store');
        },
      });
      // 双保险：HTML 入口一律 no-store，避免客户端滞留旧 bundle。
      app.addHook('onSend', async (request, reply) => {
        const url = request.raw.url ?? '';
        if (url === '/' || url.endsWith('.html')) reply.header('Cache-Control', 'no-store');
      });
      app.setNotFoundHandler((request, reply) => {
        if (request.method === 'GET' && !request.url.startsWith('/api/') && request.headers.accept?.includes('text/html')) {
          return reply.sendFile('index.html');
        }
        return reply.code(404).send({
          error: 'NOT_FOUND',
          message: workerControl
            ? '资源不存在；Phase 3 仅提供合成 Worker 任务，不开放业务写入或真实发布'
            : '资源不存在；只读控制面不提供写入或发布接口',
        });
      });
    }
    return app;
  } catch (error) {
    await app.close();
    if (ownsDatabase) await closeDatabase();
    throw error;
  }
}
