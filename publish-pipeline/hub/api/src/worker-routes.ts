import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WorkerControl, WorkerControlError } from './worker-control.js';
import { RemoteControl } from './remote-control.js';

function bearerToken(request: FastifyRequest): string {
  const authorization = request.headers.authorization ?? '';
  const [scheme, token] = authorization.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) throw new WorkerControlError('WORKER_UNAUTHORIZED', '缺少 Bearer 会话', 401);
  return token;
}

function body(request: FastifyRequest): Record<string, unknown> {
  return (request.body ?? {}) as Record<string, unknown>;
}

export async function registerWorkerRoutes(app: FastifyInstance, control: WorkerControl, remote: RemoteControl) {
  await app.register(async (workerApp) => {
    workerApp.addHook('onSend', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });

    workerApp.post('/api/v1/worker/enroll', async (request) => {
      const input = body(request);
      return control.enroll({
        token: String(input.token ?? ''),
        hostname: String(input.hostname ?? ''),
        version: String(input.version ?? ''),
        capabilities: Array.isArray(input.capabilities) ? input.capabilities as string[] : [],
        network: (input.network ?? {}) as Record<string, unknown>,
      });
    });

    workerApp.post('/api/v1/worker/resume', async (request) => {
      const input = body(request);
      return control.resume({
        token: String(input.token ?? ''),
        workerId: String(input.workerId ?? ''),
        hostname: String(input.hostname ?? ''),
        version: String(input.version ?? ''),
        capabilities: Array.isArray(input.capabilities) ? input.capabilities as string[] : [],
        network: (input.network ?? {}) as Record<string, unknown>,
      });
    });

    const authenticate = async (request: FastifyRequest) => control.authenticate(bearerToken(request));

    workerApp.post('/api/v1/worker/heartbeat', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      return control.heartbeat(identity, {
        version: String(input.version ?? ''),
        capabilities: input.capabilities,
        network: input.network,
      });
    });

    workerApp.post('/api/v1/worker/ops/wait', async (request, reply) => {
      const identity = await authenticate(request);
      const input = body(request);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      reply.raw.once('close', onClose);
      try {
        return await control.opsWait(identity, Number(input.waitSeconds ?? 25), controller.signal);
      } finally {
        reply.raw.off('close', onClose);
      }
    });

    workerApp.post('/api/v1/worker/ops/receipt', async (request) => {
      const identity = await authenticate(request);
      return control.opsReceipt(identity, body(request));
    });

    workerApp.post('/api/v1/worker/jobs/claim', async (request) => {
      const identity = await authenticate(request);
      return control.claim(identity);
    });

    workerApp.post('/api/v1/worker/jobs/wait', async (request, reply) => {
      const identity = await authenticate(request);
      const input = body(request);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      reply.raw.once('close', onClose);
      try {
        return await control.waitForJob(identity, Number(input.waitSeconds ?? 25), controller.signal);
      } finally {
        reply.raw.off('close', onClose);
      }
    });

    workerApp.post('/api/v1/worker/jobs/:id/heartbeat', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return control.heartbeatJob(identity, params.id, String(input.leaseToken ?? ''));
    });

    workerApp.post('/api/v1/worker/jobs/:id/submission-started', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return control.markSubmissionStarted(identity, params.id, String(input.leaseToken ?? ''));
    });

    // 1128 r26 凭据中转：worker 声明等待短信验证码 / 一次性领取前端回传的验证码（内存中转，不落库）。
    workerApp.post('/api/v1/worker/jobs/:id/reauth-awaiting', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return control.markReauthAwaiting(identity, params.id, String(input.leaseToken ?? ''), String(input.awaiting ?? ''));
    });

    workerApp.post('/api/v1/worker/jobs/:id/reauth-code', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return control.takeReauthCode(identity, params.id, String(input.leaseToken ?? ''));
    });

    workerApp.post('/api/v1/worker/jobs/:id/complete', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return control.complete(
        identity,
        params.id,
        String(input.leaseToken ?? ''),
        String(input.outcome ?? '') as 'SUCCEEDED' | 'RETRYABLE_FAILED' | 'UNKNOWN',
        (input.result ?? {}) as Record<string, unknown>,
        typeof input.error === 'string' ? input.error : undefined,
      );
    });

    // 1128 r29 M1：远程接管 worker 侧——推帧 / 长轮询取输入（bearer 鉴权＋会话归属校验，画面/输入只内存中转）。
    workerApp.post('/api/v1/worker/remote/:id/frame', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return remote.workerPushFrame(identity, params.id, { jpeg: String(input.jpeg ?? ''), width: Number(input.width ?? 0), height: Number(input.height ?? 0) });
    });
    workerApp.post('/api/v1/worker/remote/:id/input', async (request, reply) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      const controller = new AbortController();
      const onClose = () => controller.abort();
      reply.raw.once('close', onClose);
      try {
        return await remote.workerPollInput(identity, params.id, Number(input.waitSeconds ?? 2), controller.signal);
      } finally {
        reply.raw.off('close', onClose);
      }
    });

    // 1128 r30 F1/F2：worker 回传远程数据（剪贴板/文件列表/文件分块），内存中继。
    workerApp.post('/api/v1/worker/remote/:id/data', async (request) => {
      const identity = await authenticate(request);
      const input = body(request);
      const params = request.params as { id: string };
      return remote.workerPushData(identity, params.id, (input.event ?? input) as Record<string, unknown>);
    });

    workerApp.setErrorHandler((error, request: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof WorkerControlError) {
        const origin = request.headers.origin;
        if (typeof origin === 'string') reply.header('Access-Control-Allow-Origin', origin);
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    });
  });
}
