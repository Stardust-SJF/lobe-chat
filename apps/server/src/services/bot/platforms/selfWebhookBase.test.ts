import { afterEach, expect, it, vi } from 'vitest';

import { selfWebhookBase } from './selfWebhookBase';

afterEach(() => vi.unstubAllEnvs());
it('prefers the configured internal listener and falls back to the public base', () => {
  vi.stubEnv('INTERNAL_APP_URL', '  http://localhost/  ');
  expect(selfWebhookBase('https://example.test')).toBe('http://localhost');
  vi.stubEnv('INTERNAL_APP_URL', ' ');
  expect(selfWebhookBase(' https://example.test/ ')).toBe('https://example.test');
});
