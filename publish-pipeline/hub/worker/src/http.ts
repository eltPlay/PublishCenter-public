import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';

export class HubHttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = 'HubHttpError';
  }
}

export class HubHttpClient {
  private constructor(private readonly baseUrl: URL, private readonly ca?: string) {}

  static async create(baseUrl: string, caFile?: string): Promise<HubHttpClient> {
    const parsed = new URL(baseUrl);
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
    if (parsed.protocol === 'http:' && !loopback) {
      throw new Error('非回环 Hub 必须使用 HTTPS；不会关闭证书校验');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Hub URL 只支持 HTTP(S)');
    const ca = caFile ? await readFile(caFile, 'utf8') : undefined;
    return new HubHttpClient(parsed, ca);
  }

  async post<T>(path: string, body: Record<string, unknown>, bearer?: string, timeoutMs = 12_000): Promise<T> {
    const target = new URL(path, this.baseUrl);
    const payload = JSON.stringify(body);
    const transport = target.protocol === 'https:' ? https : http;
    return new Promise<T>((resolve, reject) => {
      const request = transport.request(target, {
        method: 'POST',
        timeout: timeoutMs,
        ...(this.ca ? { ca: this.ca } : {}),
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          accept: 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) {
            request.destroy(new Error('Hub 响应超过 1 MiB'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            const parsed = text ? JSON.parse(text) : {};
            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new HubHttpError(status, String(parsed.error ?? 'HTTP_ERROR'), String(parsed.message ?? `Hub 返回 ${status}`)));
              return;
            }
            resolve(parsed as T);
          } catch (error) {
            reject(error);
          }
        });
      });
      request.on('timeout', () => request.destroy(new Error('Hub 请求超时')));
      request.on('error', reject);
      request.end(payload);
    });
  }
}
