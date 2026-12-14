import type {
  AuthMode,
  AuthSource,
  AuthSourceCategory,
  LanguageMode,
  ResolvedLanguage,
} from './types';

export function resolveLanguage(mode: LanguageMode, systemLocale?: string): ResolvedLanguage {
  if (mode === 'zh' || mode === 'en') return mode;
  const locale = (systemLocale || '').toLowerCase();
  return locale.startsWith('zh') ? 'zh' : 'en';
}

export function tr(lang: ResolvedLanguage, en: string, zh: string): string {
  return lang === 'zh' ? zh : en;
}

export function formatRelativeAge(
  timestampMs: number | undefined,
  lang: ResolvedLanguage,
  nowMs = Date.now(),
): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) {
    return tr(lang, 'waiting…', '等待数据…');
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 5) return tr(lang, 'just now', '刚刚');
  if (diffSec < 60) return tr(lang, `${diffSec}s ago`, `${diffSec} 秒前`);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr(lang, `${diffMin}m ago`, `${diffMin} 分钟前`);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return tr(lang, `${diffHr}h ago`, `${diffHr} 小时前`);
  const diffDay = Math.floor(diffHr / 24);
  return tr(lang, `${diffDay}d ago`, `${diffDay} 天前`);
}

export function formatResetCountdown(
  resetsAtIso: string | undefined,
  lang: ResolvedLanguage,
  nowMs = Date.now(),
): string {
  if (!resetsAtIso) return '—';
  const targetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(targetMs)) return '—';
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return tr(lang, 'now', '即将重置');
  if (diffSec < 60) return '<1m';
  const totalMin = Math.floor(diffSec / 60);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h${String(mins).padStart(2, '0')}m` : `${hours}h`;
  }
  return `${mins}m`;
}

export function formatResetClock(resetsAtIso: string | undefined, nowMs = Date.now()): string {
  if (!resetsAtIso) return '—';
  const target = new Date(resetsAtIso);
  if (Number.isNaN(target.getTime())) return '—';
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${month}-${day} ${hh}:${mm}`;
}

export function authSourceCategory(source: AuthSource): AuthSourceCategory {
  switch (source) {
    case 'oauth':
      return 'oauth';
    case 'manual-key':
      return 'manual';
    case 'none':
      return 'none';
    default:
      return 'local';
  }
}

export function authSourceBadgeLabel(category: AuthSourceCategory, lang: ResolvedLanguage): string {
  switch (category) {
    case 'local':
      return tr(lang, 'Local', '本地');
    case 'oauth':
      return 'OAuth';
    case 'manual':
      return tr(lang, 'Key', '密钥');
    case 'none':
    default:
      return tr(lang, 'Unset', '未登录');
  }
}

export function authModeLabel(mode: AuthMode, lang: ResolvedLanguage): string {
  switch (mode) {
    case 'auto':
      return tr(lang, 'Auto (Local First)', '自动（本地优先）');
    case 'local':
      return tr(lang, 'Local Only', '仅本地');
    case 'oauth':
      return tr(lang, 'OAuth / App Only', '仅 OAuth / 应用内');
  }
}
