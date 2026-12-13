import React from 'react';
import { getQuotaStatusColor } from '@shared/status';
import { ProviderTile } from '../components/Icons';
import { ProgressBar } from '../components/ProgressBar';
import { useAppState } from '../hooks/useAppState';

export const FloatingHudView: React.FC = () => {
  const { state } = useAppState();
  if (!state) return null;

  const isDark = state.resolvedTheme === 'dark';
  const visibleIds = state.settings.serviceOrder.filter((id) => {
    const cfg = state.settings.providers[id];
    return Boolean(cfg?.enabled && cfg.floatingHud);
  });

  return (
    <div
      className="hud-shell"
      onDoubleClick={() => void window.quotaCheck.openMainWindow('history')}
    >
      {visibleIds.map((id) => {
        const snap = state.providers[id]?.snapshot;
        const isUnlimited = snap?.isUnlimited === true;
        const remaining = snap?.primaryLimit
          ? Math.round(Math.max(0, Math.min(100, snap.primaryLimit.window.remainingPercent)))
          : undefined;
        const color =
          remaining !== undefined
            ? getQuotaStatusColor(remaining, isDark)
            : 'var(--text-secondary)';

        return (
          <div className="hud-row" key={id}>
            <ProviderTile provider={id} isDark={isDark} size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              {isUnlimited ? (
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    letterSpacing: 0.4,
                    color: 'var(--text-tertiary)',
                  }}
                >
                  UNLIMITED
                </div>
              ) : (
                <ProgressBar remainingPercent={remaining ?? 0} isDark={isDark} height={5} />
              )}
            </div>
            <div className="hud-pct tabular" style={{ color }}>
              {isUnlimited ? '∞' : remaining !== undefined ? `${remaining}%` : '--'}
            </div>
          </div>
        );
      })}
    </div>
  );
};
