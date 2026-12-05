import { describe, expect, it } from 'vitest';

import { formatOpenAISearchAnswer } from './openaiSearchAnswer';

const raw = '中文回答。\uE200cite\uE202turn1search0\uE202turn21view2\uE201';
const action = {
  id: 'w',
  type: 'web_search_call',
  action: { type: 'open_page', url: 'https://example.org/menu' },
};
const history = [
  { calls: ['tool'], protocol: 'responses' as const, scope: 'test', parts: [action] },
];
const diag = (input: any[] = [], rawEvents: any[] = []) =>
  ({
    providerRequest: { apiMode: 'responses', payload: { input } },
    providerResponse: { rawEvents },
  }) as any;
describe('gateway search citations in plain-text replies', () => {
  it('retains Unicode and labels actually opened pages without guessing inline sources', () => {
    expect(formatOpenAISearchAnswer(raw, diag([action]), null, history)).toBe(
      '中文回答。\n\n检索中打开的网页\n- https://example.org/menu',
    );
    expect(formatOpenAISearchAnswer(raw, diag([action]), null, [])).toBe('中文回答。');
  });
  it('prefers real final annotations, deduplicates them, and ignores non-web URLs', () => {
    const annotations = [
      'https://example.org/reference',
      'https://example.org/reference',
      'file:///local',
    ].map((url) => ({ type: 'url_citation', url }));
    const output = [{ type: 'message', content: [{ annotations, type: 'output_text' }] }];
    expect(
      formatOpenAISearchAnswer(
        raw,
        diag([action], [{ type: 'response.completed', response: { output } }]),
        null,
        history,
      ),
    ).toBe('中文回答。\n\n来源\n- https://example.org/reference');
  });
  it('preserves normal text, markdown links and other protocols', () => {
    const ordinary = 'turn1search0 [source](https://example.org)';
    expect(formatOpenAISearchAnswer(ordinary, diag(), null, [])).toBe(ordinary);
    expect(formatOpenAISearchAnswer(raw, {}, null, [])).toBe(raw);
  });
});
