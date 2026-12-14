import type { ProviderId, ServiceStatusIndicator, ServiceStatusSnapshot } from '../../shared/types';
import type { UnifiedNetworkClient } from '../network';

const STATUS_ENDPOINTS: Partial<Record<ProviderId, string>> = {
  codex: 'https://status.openai.com/api/v2/status.json',
  claude: 'https://status.claude.com/api/v2/status.json',
  cursor: 'https://status.cursor.com/api/v2/status.json',
};

const VALID_INDICATORS = new Set<ServiceStatusIndicator>([
  'none',
  'minor',
  'major',
  'critical',
  'maintenance',
]);

export async function fetchServiceStatuses(
  network: UnifiedNetworkClient,
  previous: Partial<Record<ProviderId, ServiceStatusSnapshot>> = {},
  nowMs = Date.now(),
): Promise<Partial<Record<ProviderId, ServiceStatusSnapshot>>> {
  const entries = Object.entries(STATUS_ENDPOINTS) as Array<[ProviderId, string]>;
  const results = await Promise.all(
    entries.map(
      async ([provider, url]): Promise<[ProviderId, ServiceStatusSnapshot | undefined]> => {
        try {
          const res = await network.request({
            url,
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs: 10_000,
          });
          if (res.status < 200 || res.status >= 300) {
            throw new Error(`HTTP ${res.status}`);
          }
          const json = JSON.parse(res.bodyText) as Record<string, unknown>;
          const statusObj = (json.status as Record<string, unknown> | undefined) ?? {};
          const pageObj = (json.page as Record<string, unknown> | undefined) ?? {};
          const rawIndicator = String(
            statusObj.indicator ?? '',
          ).toLowerCase() as ServiceStatusIndicator;
          const indicator: ServiceStatusIndicator = VALID_INDICATORS.has(rawIndicator)
            ? rawIndicator
            : 'unknown';
          return [
            provider,
            {
              indicator,
              description:
                typeof statusObj.description === 'string' ? statusObj.description : undefined,
              updatedAt: typeof pageObj.updated_at === 'string' ? pageObj.updated_at : undefined,
              fetchedAt: new Date(nowMs).toISOString(),
              failed: false,
            },
          ];
        } catch {
          const prev = previous[provider];
          if (!prev) return [provider, undefined];
          return [
            provider,
            {
              ...prev,
              indicator: 'unknown',
              failed: true,
            },
          ];
        }
      },
    ),
  );

  const out: Partial<Record<ProviderId, ServiceStatusSnapshot>> = {};
  for (const [provider, snap] of results) {
    if (snap) out[provider] = snap;
  }
  return out;
}
