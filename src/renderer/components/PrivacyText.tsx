import React from 'react';

/**
 * In privacy mode renders a fixed neutral bar with NO plaintext text in the DOM
 * (mirroring cc-bar's PrivacySensitiveText guarantee).
 */
export const PrivacyText: React.FC<{
  text?: string;
  privacyMode: boolean;
  className?: string;
}> = ({ text, privacyMode, className }) => {
  if (!text) return null;
  if (privacyMode) {
    return (
      <span
        aria-label="Hidden in privacy mode"
        style={{
          display: 'inline-block',
          width: 64,
          height: 9,
          borderRadius: 4,
          backgroundColor: 'var(--bg-track)',
          verticalAlign: 'middle',
        }}
      />
    );
  }
  return <span className={className}>{text}</span>;
};
