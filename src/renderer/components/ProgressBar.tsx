import React from 'react';
import { getQuotaStatusColor } from '@shared/status';

export const ProgressBar: React.FC<{
  remainingPercent: number;
  isDark: boolean;
  height?: number;
}> = ({ remainingPercent, isDark, height = 7 }) => {
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const color = getQuotaStatusColor(clamped, isDark);
  const radius = height / 2;

  return (
    <div
      style={{
        width: '100%',
        height,
        borderRadius: radius,
        backgroundColor: 'var(--bg-track)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          width: `${clamped}%`,
          height: '100%',
          borderRadius: radius,
          backgroundColor: color,
          transition: 'width 260ms ease, background-color 200ms ease',
        }}
      />
    </div>
  );
};
