import type { ProviderId } from '../../shared/types';
import { antigravityProvider } from './antigravity';
import { claudeProvider } from './claude';
import { codexProvider } from './codex';
import { commandCodeProvider } from './command-code';
import { copilotProvider } from './copilot';
import { cursorProvider } from './cursor';
import { opencodeGoProvider } from './opencode-go';
import type { ProviderAdapter } from './types';

export const PROVIDER_ADAPTERS: Record<ProviderId, ProviderAdapter> = {
  codex: codexProvider,
  claude: claudeProvider,
  antigravity: antigravityProvider,
  cursor: cursorProvider,
  copilot: copilotProvider,
  commandCode: commandCodeProvider,
  opencodeGo: opencodeGoProvider,
};
