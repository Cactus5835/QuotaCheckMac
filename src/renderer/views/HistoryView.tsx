import React, { useMemo, useState } from 'react';
import { formatResetClock, tr } from '@shared/i18n';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import { getQuotaStatusColor } from '@shared/status';
import type { AppStatePayload, ProviderId, QuotaHistoryEvent } from '@shared/types';
import { ProviderTile } from '../components/Icons';

interface ChartPoint {
  ts: number;
  remaining: number;
  isReset?: boolean;
  delta?: number;
}

const TimelineChart: React.FC<{
  provider: ProviderId;
  points: ChartPoint[];
  isDark: boolean;
  lang: AppStatePayload['resolvedLanguage'];
}> = ({ provider, points, isDark, lang }) => {
  const desc = PROVIDER_DESCRIPTORS[provider];
  const strokeColor = isDark ? desc.accentDark : desc.accentLight;
  const width = 620;
  const height = 160;
  const pad = { top: 14, right: 16, bottom: 24, left: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  if (points.length === 0) {
    return (
      <div
        style={{
          height: 130,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--text-tertiary)',
          fontSize: 12,
        }}
      >
        {tr(lang, 'No quota changes recorded in this window yet.', '该窗口暂无额度变动记录。')}
      </div>
    );
  }

  const minTs = points[0].ts;
  const maxTs = Math.max(points[points.length - 1].ts, minTs + 60_000);
  const span = maxTs - minTs;

  const toX = (ts: number) => pad.left + ((ts - minTs) / span) * plotW;
  const toY = (rem: number) => pad.top + ((100 - Math.max(0, Math.min(100, rem))) / 100) * plotH;

  // Build segments split at reset recovery points so lines break cleanly across resets
  const segments: ChartPoint[][] = [];
  let currentSeg: ChartPoint[] = [];
  for (const pt of points) {
    if (pt.isReset && currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [pt];
    } else {
      currentSeg.push(pt);
    }
  }
  if (currentSeg.length > 0) segments.push(currentSeg);

  const ticks = [100, 50, 20, 0];

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: '100%', height: 'auto', display: 'block' }}
    >
      {ticks.map((t) => {
        const y = toY(t);
        return (
          <g key={t}>
            <line
              x1={pad.left}
              y1={y}
              x2={width - pad.right}
              y2={y}
              stroke="var(--border-subtle)"
              strokeDasharray={t === 20 ? '3 3' : undefined}
              strokeWidth={1}
            />
            <text
              x={pad.left - 6}
              y={y + 3.5}
              textAnchor="end"
              fill="var(--text-tertiary)"
              fontSize={9.5}
              className="tabular"
            >
              {t}%
            </text>
          </g>
        );
      })}

      {segments.map((seg, sIdx) => {
        if (seg.length === 1) {
          const p = seg[0];
          return (
            <circle key={sIdx} cx={toX(p.ts)} cy={toY(p.remaining)} r={3.5} fill={strokeColor} />
          );
        }
        const pathD = seg
          .map(
            (p, i) =>
              `${i === 0 ? 'M' : 'L'} ${toX(p.ts).toFixed(1)} ${toY(p.remaining).toFixed(1)}`,
          )
          .join(' ');
        const areaD = `${pathD} L ${toX(seg[seg.length - 1].ts).toFixed(1)} ${toY(0).toFixed(1)} L ${toX(seg[0].ts).toFixed(1)} ${toY(0).toFixed(1)} Z`;

        return (
          <g key={sIdx}>
            <path d={areaD} fill={strokeColor} opacity={0.1} />
            <path
              d={pathD}
              fill="none"
              stroke={strokeColor}
              strokeWidth={2}
              strokeLinejoin="round"
            />
            {seg.map((p, i) => (
              <circle key={i} cx={toX(p.ts)} cy={toY(p.remaining)} r={2.8} fill={strokeColor}>
                <title>{`${p.remaining}% · ${new Date(p.ts).toLocaleTimeString()}`}</title>
              </circle>
            ))}
          </g>
        );
      })}

      {/* X axis start & end labels */}
      <text
        x={pad.left}
        y={height - 6}
        fill="var(--text-tertiary)"
        fontSize={9.5}
        className="tabular"
      >
        {new Date(minTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </text>
      <text
        x={width - pad.right}
        y={height - 6}
        textAnchor="end"
        fill="var(--text-tertiary)"
        fontSize={9.5}
        className="tabular"
      >
        {new Date(maxTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </text>
    </svg>
  );
};

export const HistoryView: React.FC<{
  state: AppStatePayload;
  nowMs: number;
}> = ({ state, nowMs }) => {
  const { settings, providers, history, resolvedLanguage: lang, resolvedTheme } = state;
  const isDark = resolvedTheme === 'dark';

  const enabledProviders = settings.serviceOrder.filter((id) => settings.providers[id]?.enabled);
  const [selectedProvider, setSelectedProvider] = useState<'all' | ProviderId>('all');
  const [windowKind, setWindowKind] = useState<'fiveHour' | 'weekly'>('fiveHour');

  const visibleProviders = useMemo(() => {
    if (selectedProvider === 'all') return enabledProviders;
    return enabledProviders.includes(selectedProvider) ? [selectedProvider] : enabledProviders;
  }, [enabledProviders, selectedProvider]);

  const startOfTodayMs = useMemo(() => {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }, [nowMs]);

  const cutoffMs = windowKind === 'fiveHour' ? startOfTodayMs : nowMs - 14 * 24 * 60 * 60 * 1000;

  return (
    <>
      <aside className="sidebar">
        <div className="sidebar-section-label">{tr(lang, 'Services', '服务筛选')}</div>
        <button
          className="sidebar-item"
          data-active={selectedProvider === 'all'}
          onClick={() => setSelectedProvider('all')}
        >
          <span>{tr(lang, 'All Services', '全部服务')}</span>
        </button>
        {enabledProviders.map((id) => (
          <button
            key={id}
            className="sidebar-item"
            data-active={selectedProvider === id}
            onClick={() => setSelectedProvider(id)}
          >
            <ProviderTile provider={id} isDark={isDark} size={16} />
            <span className="truncate">{PROVIDER_DESCRIPTORS[id].title}</span>
          </button>
        ))}
      </aside>

      <main className="content-pane">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div>
            <div className="page-title">{tr(lang, 'Quota History', '额度历史曲线')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'Tracks remaining quota changes and reset cycles locally for the past 15 days.',
                '本机记录近 15 天的剩余额度变动与重置周期，不上传任何数据。',
              )}
            </div>
          </div>

          <div className="segmented">
            <button
              className="segmented-item"
              data-active={windowKind === 'fiveHour'}
              onClick={() => setWindowKind('fiveHour')}
            >
              {tr(lang, '5H · Today', '5 小时 · 今日')}
            </button>
            <button
              className="segmented-item"
              data-active={windowKind === 'weekly'}
              onClick={() => setWindowKind('weekly')}
            >
              {tr(lang, 'Weekly / Cycle', '周 / 计费周期')}
            </button>
          </div>
        </div>

        {visibleProviders.length === 0 ? (
          <div
            className="prefs-card"
            style={{ padding: 28, textAlign: 'center', color: 'var(--text-secondary)' }}
          >
            {tr(lang, 'No services enabled yet.', '当前未启用任何服务。')}
          </div>
        ) : (
          visibleProviders.map((providerId) => {
            const desc = PROVIDER_DESCRIPTORS[providerId];
            const runtime = providers[providerId];
            const matchingEvents: QuotaHistoryEvent[] = history.events
              .filter(
                (e) =>
                  e.provider === providerId &&
                  e.limitKind === windowKind &&
                  Date.parse(e.sampledAt) >= cutoffMs,
              )
              .sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));

            const latestSamples = Object.values(history.lastSamples).filter(
              (s) =>
                s.provider === providerId &&
                s.limitKind === windowKind &&
                Date.parse(s.sampledAt) >= cutoffMs,
            );

            const points: ChartPoint[] = matchingEvents.map((e) => ({
              ts: Date.parse(e.sampledAt),
              remaining: e.remainingPercent,
              isReset: e.isResetRecovery,
              delta: e.deltaPercent,
            }));

            for (const s of latestSamples) {
              const ts = Date.parse(s.sampledAt);
              if (points.length === 0 || ts > points[points.length - 1].ts) {
                points.push({ ts, remaining: s.remainingPercent });
              }
            }

            const currentLimit =
              windowKind === 'fiveHour'
                ? runtime.snapshot?.primaryLimit?.kind === 'fiveHour'
                  ? runtime.snapshot.primaryLimit
                  : undefined
                : (runtime.snapshot?.secondaryLimit ?? runtime.snapshot?.primaryLimit);

            const currentRem = currentLimit
              ? Math.round(currentLimit.window.remainingPercent)
              : undefined;

            return (
              <div className="prefs-card" key={providerId} style={{ padding: '14px 16px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 10,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                    <ProviderTile provider={providerId} isDark={isDark} size={22} />
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13.5 }}>{desc.title}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {currentLimit?.window.resetsAt
                          ? `${tr(lang, 'Resets', '重置')}: ${formatResetClock(currentLimit.window.resetsAt, nowMs)}`
                          : desc.vendor}
                      </div>
                    </div>
                  </div>
                  <div
                    className="tabular"
                    style={{
                      fontSize: 22,
                      fontWeight: 600,
                      color:
                        currentRem !== undefined
                          ? getQuotaStatusColor(currentRem, isDark)
                          : 'var(--text-secondary)',
                    }}
                  >
                    {runtime.snapshot?.isUnlimited
                      ? '∞'
                      : currentRem !== undefined
                        ? `${currentRem}%`
                        : '--'}
                  </div>
                </div>

                <TimelineChart provider={providerId} points={points} isDark={isDark} lang={lang} />

                {matchingEvents.length > 0 && (
                  <div
                    style={{
                      marginTop: 10,
                      borderTop: '0.5px solid var(--border-subtle)',
                      paddingTop: 8,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    {matchingEvents
                      .slice(-6)
                      .reverse()
                      .map((ev) => (
                        <div
                          key={ev.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            fontSize: 11.5,
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span className="tabular mono" style={{ fontSize: 10.5 }}>
                            {new Date(ev.sampledAt).toLocaleString([], {
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          <span className="tabular">
                            {ev.isResetRecovery ? (
                              <span style={{ color: 'var(--status-live)' }}>
                                {tr(lang, 'Reset', '周期重置')} → {ev.remainingPercent}%
                              </span>
                            ) : (
                              <>
                                {ev.previousRemaining}% → <strong>{ev.remainingPercent}%</strong>{' '}
                                {ev.deltaPercent !== undefined && (
                                  <span style={{ color: 'var(--status-low)' }}>
                                    ({ev.deltaPercent}%)
                                  </span>
                                )}
                              </>
                            )}
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </main>
    </>
  );
};
