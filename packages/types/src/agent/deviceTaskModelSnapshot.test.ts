import { describe, expect, it } from 'vitest';

import { resolveDeviceTaskModelSnapshot } from './agencyConfig';

describe('inheriting native Task models', () => {
  const stale = { model: 'old-chat-model', provider: 'antigravity' };
  it('pins the selected AGY model even if the Agent row has an older chat model', () => {
    expect(
      resolveDeviceTaskModelSnapshot(
        { model: 'gemini-test', type: 'antigravity' },
        stale,
        'antigravity,codex',
      ),
    ).toEqual({ model: 'gemini-test', provider: 'antigravity' });
  });
  it('defers to Codex when no model is selected', () => {
    expect(resolveDeviceTaskModelSnapshot({ type: 'codex' }, stale, 'antigravity,codex')).toEqual({
      model: 'codex',
      provider: 'codex',
    });
  });
  it('keeps the prior task model when the engine is outside the rollout', () => {
    expect(
      resolveDeviceTaskModelSnapshot(
        { type: 'codex', model: 'native-model' },
        stale,
        'antigravity',
      ),
    ).toEqual(stale);
  });
  it('keeps existing runtime wrappers, API bindings and ordinary chat models', () => {
    const wrapper = { model: 'codex', provider: 'openai' };
    expect(resolveDeviceTaskModelSnapshot({ type: 'codex' }, wrapper, 'antigravity,codex')).toEqual(
      wrapper,
    );
    expect(
      resolveDeviceTaskModelSnapshot(
        { authMode: 'api', type: 'codex' },
        stale,
        'antigravity,codex',
      ),
    ).toEqual(stale);
    expect(resolveDeviceTaskModelSnapshot(undefined, stale, 'antigravity,codex')).toEqual(stale);
  });
});
