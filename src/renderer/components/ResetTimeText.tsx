import React, { useState } from 'react';
import { formatResetClock, formatResetCountdown } from '@shared/i18n';
import type { ResolvedLanguage } from '@shared/types';

export const ResetTimeText: React.FC<{
  resetsAt?: string;
  lang: ResolvedLanguage;
  nowMs: number;
  className?: string;
}> = ({ resetsAt, lang, nowMs, className }) => {
  const [showClock, setShowClock] = useState(false);

  if (!resetsAt) {
    return <span className={className}>—</span>;
  }

  const text = showClock
    ? formatResetClock(resetsAt, nowMs)
    : formatResetCountdown(resetsAt, lang, nowMs);

  const altText = showClock
    ? formatResetCountdown(resetsAt, lang, nowMs)
    : formatResetClock(resetsAt, nowMs);

  return (
    <span
      className={`tabular ${className ?? ''}`}
      title={altText}
      onMouseEnter={() => setShowClock(true)}
      onMouseLeave={() => setShowClock(false)}
      onClick={() => setShowClock((prev) => !prev)}
    >
      {text}
    </span>
  );
};
