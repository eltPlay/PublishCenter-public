import os from 'node:os';
import path from 'node:path';
import { WorkerAgent } from './agent.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`必须提供 ${name}`);
  return value;
}

const command = process.argv[2];
const stateFile = path.resolve(required('--state'));
const addresses = Object.values(os.networkInterfaces()).flat().filter((item) => item && item.family === 'IPv4' && !item.internal).map((item) => item!.address);
const context = {
  hostname: os.hostname(),
  capabilities: (argument('--capabilities') ?? 'synthetic.echo').split(',').map((item) => item.trim()).filter(Boolean),
  network: { ipv4: addresses },
  legacyWorkspace: argument('--legacy-workspace') ?? process.env.HUB_LEGACY_WORKSPACE,
  claimWaitSeconds: Number(argument('--wait-seconds') ?? 25),
};

if (command === 'init') {
  const result = await WorkerAgent.init({
    stateFile,
    hubUrl: required('--hub'),
    label: required('--label'),
    ...(argument('--ca') ? { caFile: path.resolve(argument('--ca')!) } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'once') {
  const agent = await WorkerAgent.load(stateFile, context);
  console.log(JSON.stringify(await agent.once(), null, 2));
} else if (command === 'run') {
  const agent = await WorkerAgent.load(stateFile, context);
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  await agent.run(controller.signal);
} else {
  throw new Error('命令：init | once | run');
}
