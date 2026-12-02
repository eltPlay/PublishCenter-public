import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';

const workspaceRoot = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const webDist = path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
const keyFile = process.env.HUB_TLS_KEY_FILE;
const certFile = process.env.HUB_TLS_CERT_FILE;
if (Boolean(keyFile) !== Boolean(certFile)) throw new Error('HUB_TLS_KEY_FILE 与 HUB_TLS_CERT_FILE 必须同时设置');
const https = keyFile && certFile
  ? { key: await readFile(keyFile, 'utf8'), cert: await readFile(certFile, 'utf8') }
  : undefined;
const app = await buildApp({
  databaseUrl: process.env.HUB_DATABASE_URL || undefined,
  readModelPath: process.env.HUB_READ_MODEL ?? path.join(workspaceRoot, '临时文件', 'phase1-hub', 'read-model.json'),
  usersFile: process.env.HUB_USERS_FILE ?? path.join(workspaceRoot, '临时文件', 'phase1-hub', 'users.json'),
  webDist: process.env.HUB_WEB_DIST ?? webDist,
  workspaceRoot: process.env.HUB_WORKSPACE_ROOT ?? workspaceRoot,
  allowedOrigins: (process.env.HUB_ALLOWED_ORIGINS ?? [
    'http://127.0.0.1:5173',
    'http://localhost:5173',
    'http://127.0.0.1:9890',
    'http://localhost:9890',
  ].join(',')).split(',').map((origin) => origin.trim()).filter(Boolean),
  secureCookies: process.env.HUB_SECURE_COOKIES === '1',
  logger: true,
  ...(https ? { https } : {}),
});

const port = Number(process.env.HUB_PORT ?? 9890);
const host = process.env.HUB_HOST ?? '127.0.0.1';
await app.listen({ port, host });
