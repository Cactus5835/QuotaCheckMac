import React from 'react';
import { APP_PLACEHOLDER_LOGO, PROVIDER_LOGOS } from '@shared/logos';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import type { ProviderId } from '@shared/types';

export const ProviderLogoSvg: React.FC<{
  provider: ProviderId;
  size?: number;
  color?: string;
}> = ({ provider, size = 14, color = '#ffffff' }) => {
  const spec = PROVIDER_LOGOS[provider];
  return (
    <svg width={size} height={size} viewBox={spec.viewBox} fill="none" aria-hidden="true">
      {spec.paths.map((p, idx) => (
        <path
          key={idx}
          d={p.d}
          fill={color}
          fillRule={p.fillRule}
          clipRule={p.fillRule}
        />
      ))}
    </svg>
  );
};

export const AppLogoSvg: React.FC<{ size?: number; color?: string }> = ({
  size = 24,
  color = 'currentColor',
}) => (
  <svg width={size} height={size} viewBox={APP_PLACEHOLDER_LOGO.viewBox} fill="none" aria-hidden="true">
    {APP_PLACEHOLDER_LOGO.paths.map((p, idx) => (
      <path key={idx} d={p.d} fill={color} fillRule={p.fillRule} clipRule={p.fillRule} />
    ))}
  </svg>
);

export const ProviderTile: React.FC<{
  provider: ProviderId;
  isDark: boolean;
  size?: number;
}> = ({ provider, isDark, size = 22 }) => {
  const desc = PROVIDER_DESCRIPTORS[provider];
  const bg = isDark ? desc.accentDark : desc.accentLight;
  // Cursor uses near-white in dark mode, so invert glyph color for high contrast
  const iconColor = provider === 'cursor' && isDark ? '#1c1c1e' : '#ffffff';
  const radius = Math.round(size * 0.28);
  const iconSize = Math.round(size * 0.64);

  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: bg,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <ProviderLogoSvg provider={provider} size={iconSize} color={iconColor} />
    </div>
  );
};
