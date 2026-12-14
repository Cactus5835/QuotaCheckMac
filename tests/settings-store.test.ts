import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../src/main/storage/settings-store';

describe('Popover email visibility', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotacheck-settings-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to visible on a fresh install', () => {
    expect(new SettingsStore(dir).get().popoverShowsEmail).toBe(true);
  });

  it.each([
    [true, true, false],
    [true, false, false],
    [false, true, true],
    [false, false, false],
  ])('migrates privacyMode=%s and popoverShowsEmail=%s to %s once', (privacyMode, popoverShowsEmail, expected) => {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ privacyMode, popoverShowsEmail, language: 'zh' }));

    const store = new SettingsStore(dir);
    expect(store.get().popoverShowsEmail).toBe(expected);
    expect(store.get()).not.toHaveProperty('privacyMode');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).not.toHaveProperty('privacyMode');
    expect(saved).toMatchObject({ popoverShowsEmail: expected, language: 'zh' });

    store.update({ popoverShowsEmail: !expected });
    expect(new SettingsStore(dir).get().popoverShowsEmail).toBe(!expected);
  });
});
