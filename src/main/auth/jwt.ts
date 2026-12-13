export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  if (!token || typeof token !== 'string') return undefined;
  const parts = token.trim().split('.');
  if (parts.length < 2) return undefined;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function getJwtExpMs(token: string): number | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const exp = payload.exp;
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    return exp > 1e12 ? exp : exp * 1000;
  }
  if (typeof exp === 'string' && /^\d+(\.\d+)?$/.test(exp)) {
    const n = Number(exp);
    return n > 1e12 ? n : n * 1000;
  }
  return undefined;
}

export function isJwtExpired(token: string, skewSeconds = 60, nowMs = Date.now()): boolean {
  const expMs = getJwtExpMs(token);
  if (expMs === undefined) return false;
  return expMs - nowMs < skewSeconds * 1000;
}
