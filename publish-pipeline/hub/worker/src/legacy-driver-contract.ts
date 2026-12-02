export function legacyChromePort(instance: unknown, requestedPort: number): number {
  if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
    throw new Error('LEGACY_CHROME_PORT_INVALID');
  }
  if (!instance || typeof instance !== 'object') throw new Error('LEGACY_CHROME_INSTANCE_INVALID');
  const wsUrl = (instance as { wsUrl?: unknown }).wsUrl;
  if (wsUrl !== `http://127.0.0.1:${requestedPort}`) throw new Error('LEGACY_CHROME_INSTANCE_MISMATCH');
  return requestedPort;
}

export function legacyProbeAuthorized(probeResult: unknown): boolean {
  if (!probeResult || typeof probeResult !== 'object' || Array.isArray(probeResult)) {
    throw new Error('LEGACY_PROBE_RESULT_INVALID');
  }
  const authorized = (probeResult as { authorized?: unknown }).authorized;
  if (typeof authorized !== 'boolean') throw new Error('LEGACY_PROBE_RESULT_INVALID');
  return authorized;
}
