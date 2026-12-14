import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/global.css';
import { FloatingHudView } from './views/FloatingHudView';
import { MainWindowView } from './views/MainWindowView';
import { OnboardingView } from './views/OnboardingView';
import { PopoverView } from './views/PopoverView';

function resolveRoute(): 'popover' | 'main' | 'hud' | 'onboarding' {
  const hash = window.location.hash.replace(/^#/, '').toLowerCase();
  if (hash === 'main' || hash === 'hud' || hash === 'onboarding') {
    return hash;
  }
  return 'popover';
}

const route = resolveRoute();
document.body.setAttribute('data-route', route);

const RootApp: React.FC = () => {
  switch (route) {
    case 'main':
      return <MainWindowView />;
    case 'hud':
      return <FloatingHudView />;
    case 'onboarding':
      return <OnboardingView />;
    case 'popover':
    default:
      return <PopoverView />;
  }
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootApp />
  </React.StrictMode>,
);
