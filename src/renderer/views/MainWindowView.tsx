import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, RefreshCw } from 'lucide-react';
import { tr } from '@shared/i18n';
import type { MainTab, SettingsSection } from '@shared/types';
import { useAppState } from '../hooks/useAppState';
import { HistoryView } from './HistoryView';
import { SettingsView } from './SettingsView';

export const MainWindowView: React.FC = () => {
  const { state, nowMs } = useAppState();
  const [activeTab, setActiveTab] = useState<MainTab>('history');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('services');

  useEffect(() => {
    if (!state) return;
    setActiveTab(state.mainTab);
    setSettingsSection(state.settingsSection);
  }, [state?.mainTab, state?.settingsSection]);

  if (!state) {
    return (
      <div className="main-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <span style={{ color: 'var(--text-secondary)' }}>Loading QuotaCheck…</span>
      </div>
    );
  }

  const lang = state.resolvedLanguage;

  return (
    <div className="main-shell">
      <div className="main-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontWeight: 700, fontSize: 13.5, letterSpacing: -0.2 }}>QuotaCheck</span>
        </div>

        <div className="segmented no-drag">
          <button
            className="segmented-item"
            data-active={activeTab === 'history'}
            onClick={() => setActiveTab('history')}
          >
            {tr(lang, 'Quota History', '额度历史')}
          </button>
          <button
            className="segmented-item"
            data-active={activeTab === 'settings'}
            onClick={() => setActiveTab('settings')}
          >
            {tr(lang, 'Settings', '设置')}
          </button>
        </div>

        <div className="no-drag" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            className="icon-btn"
            title={
              state.settings.privacyMode
                ? tr(lang, 'Privacy Mode On', '隐私模式已开启')
                : tr(lang, 'Privacy Mode Off', '隐私模式已关闭')
            }
            onClick={() =>
              void window.quotaCheck.updateSettings({
                privacyMode: !state.settings.privacyMode,
              })
            }
            style={{
              color: state.settings.privacyMode ? 'var(--accent)' : undefined,
            }}
          >
            {state.settings.privacyMode ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <button
            className="icon-btn"
            title={tr(lang, 'Refresh Now', '立即刷新')}
            onClick={() => void window.quotaCheck.refreshNow()}
          >
            <RefreshCw size={14} className={state.isRefreshing ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      <div className="main-body">
        {activeTab === 'history' ? (
          <HistoryView state={state} nowMs={nowMs} />
        ) : (
          <SettingsView
            state={state}
            section={settingsSection}
            onSelectSection={setSettingsSection}
            nowMs={nowMs}
          />
        )}
      </div>
    </div>
  );
};
