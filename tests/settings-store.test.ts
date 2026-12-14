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

  it('persists email visibility changes across restarts', () => {
    new SettingsStore(dir).update({ popoverShowsEmail: false });
    const store = new SettingsStore(dir);
    expect(store.get().popoverShowsEmail).toBe(false);

    store.update({ popoverShowsEmail: true });
    expect(new SettingsStore(dir).get().popoverShowsEmail).toBe(true);
  });
});
