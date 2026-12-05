import type { NativeSearchTurn } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import { chatViaMessages } from './anthropicMessages/chat';
import {
  captureNativeSearch,
  nativeSearchScope,
  observeNativeSearch,
  restoreNativeSearch,
} from './nativeSearchReplay';
import { chatViaResponses } from './openaiResponses/chat';

const source = 'https://example.org/reference';
const urlCitation = {
  type: 'url_citation',
  title: 'Reference',
  url: source,
  start_index: 0,
  end_index: 5,
};
const citation = {
  type: 'web_search_result_location',
  cited_text: 'Fact.',
  encrypted_index: 'opaque-index',
  title: 'Reference',
  url: source,
};
const search = {
  type: 'server_tool_use',
  id: 'search',
  name: 'web_search',
  input: { query: 'sample' },
};
const result = {
  type: 'web_search_tool_result',
  tool_use_id: 'search',
  content: [
    {
      type: 'web_search_result',
      encrypted_content: 'opaque-result',
      title: 'Reference',
      url: source,
    },
  ],
};
const local = { type: 'tool_use', id: 'call', name: 'renderUI', input: { title: 'Card' } };
const textBlock = { type: 'text', text: 'Fact.', citations: [citation] };
const anthOutput = [search, result, textBlock, local];
const responseCall = {
  type: 'function_call',
  call_id: 'call',
  name: 'renderUI',
  arguments: '{"title":"Card"}',
};
const oaiOutput = [
  {
    type: 'web_search_call',
    id: 'search',
    status: 'completed',
    action: { type: 'search', query: 'sample', sources: [{ type: 'url', url: source }] },
  },
  {
    type: 'message',
    role: 'assistant',
    id: 'answer',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Fact.', annotations: [urlCitation] }],
  },
  responseCall,
];
const stream = (events: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(event);
      controller.close();
    },
  });
const blockEvents = anthOutput.flatMap((block, index) => {
  const start = { type: 'content_block_start', index, content_block: block };
  const stop = { type: 'content_block_stop', index };
  if (block === search)
    return [
      { ...start, content_block: { ...block, input: {} } },
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: '{"query":"sample"}' },
      },
      stop,
    ];
  if (block === textBlock)
    return [
      { ...start, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'Fact.' } },
      { type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } },
      stop,
    ];
  return [start, stop];
});
const options = () => ({
  history: [] as NativeSearchTurn[],
  captured: undefined as NativeSearchTurn | undefined,
});
const runtime = {
  id: 'test',
  baseURL: 'https://example.invalid',
  logPrefix: 'test',
  _options: { apiKey: 'fixture' },
  withMappedRequestModel: (payload: unknown) => payload,
  resolvePromptCacheKeyParams: () => ({}),
  prepareResponsesRequest: (payload: unknown) => ({ payload }),
  getSignatureScope: async () => ({ fingerprint: 'scope' }),
};
const payload = { model: 'fixture', messages: [] };
const observe = async (events: unknown[], replay: ReturnType<typeof options>, scope: string) => {
  await observeNativeSearch(stream(events), replay, scope, 'messages').pipeTo(new WritableStream());
};

describe('native search across a local tool step', () => {
  it('sends the original search, results, cited text, one local call and its receipt to Messages', async () => {
    const replay = options();
    const scope = await nativeSearchScope(
      replay,
      'messages',
      'test',
      'fixture',
      runtime.baseURL,
      'fixture',
    );
    await observe([...blockEvents, { type: 'message_stop' }], replay, scope!);
    expect(replay.captured?.calls).toEqual(['call']);
    replay.history.push(replay.captured!);
    let sent: any;
    const client = {
      messages: {
        create(req: any) {
          sent = req;
          throw new Error('captured request');
        },
      },
    };
    const receipt = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call', content: 'Card rendered' }],
    };
    const messages = [
      { role: 'assistant', content: [{ type: 'text', text: 'Fact.' }, local] },
      receipt,
    ];
    await expect(
      chatViaMessages(
        { ...runtime, client } as any,
        { chatCompletion: { handlePayload: () => ({ model: 'fixture', messages }) as any } },
        payload,
        { nativeSearchReplay: replay },
      ),
    ).rejects.toThrow('captured request');
    expect(sent.messages).toEqual([{ role: 'assistant', content: anthOutput }, receipt]);
  });

  it('keeps Responses search sources and annotations in a stateless continuation with just one receipt', async () => {
    const replay = options();
    await observeNativeSearch(
      stream([{ type: 'response.completed', response: { output: oaiOutput } }]),
      replay,
      'scope',
      'responses',
    ).pipeTo(new WritableStream());
    replay.history.push(replay.captured!);
    const messages = [
      {
        role: 'assistant',
        content: 'Fact.',
        tool_calls: [
          {
            id: 'call',
            type: 'function',
            function: { name: 'renderUI', arguments: '{"title":"Card"}' },
          },
        ],
      },
      { role: 'tool', content: 'Card rendered', tool_call_id: 'call' },
    ];
    let sent: any;
    const client = {
      responses: {
        create(req: any) {
          sent = req;
          throw new Error('captured request');
        },
      },
    };
    await expect(
      chatViaResponses(
        { ...runtime, client } as any,
        {},
        { ...payload, messages, responsesTools: [{ type: 'web_search' }] } as any,
        { nativeSearchReplay: replay },
      ),
    ).rejects.toThrow('captured request');
    expect(sent.input).toEqual([
      ...oaiOutput,
      { type: 'function_call_output', call_id: 'call', output: 'Card rendered' },
    ]);
    expect(sent.store).toBe(false);
    expect(sent.include).toContain('web_search_call.action.sources');
    replay.history = [];
    await expect(
      chatViaResponses({ ...runtime, client } as any, {}, { ...payload, messages } as any),
    ).rejects.toThrow('captured request');
    expect(sent.input[0]).toEqual({ role: 'assistant', content: 'Fact.' });
  });

  it('lets the normal context builder omit a signature after tool activation changes the tool list', () => {
    const replay = options();
    const thinking = { type: 'thinking', thinking: 'test', signature: 'fixture-signature' };
    captureNativeSearch(replay, 'scope', 'messages', [thinking, ...anthOutput]);
    expect(JSON.stringify(replay.captured)).not.toContain('fixture-signature');
    replay.history = [replay.captured!];
    const converted = [{ type: 'text', text: 'Fact.' }, local];
    expect(restoreNativeSearch(converted, replay, 'scope', 'messages')).toEqual(anthOutput);
    expect(restoreNativeSearch([thinking, ...converted], replay, 'scope', 'messages')).toEqual([
      thinking,
      ...anthOutput,
    ]);
  });

  it('projects an unmatched server search as a query, including when the local call comes first', () => {
    const replay = options();
    captureNativeSearch(replay, 'scope', 'messages', [local, search]);
    replay.history.push(replay.captured!);
    const next = restoreNativeSearch([local], replay, 'scope', 'messages');
    expect(next).toEqual([{ type: 'text', text: expect.stringContaining('"sample"') }, local]);
    captureNativeSearch(replay, 'scope', 'messages', [result, local]);
    replay.history = [replay.captured!];
    expect(restoreNativeSearch([local], replay, 'scope', 'messages')).toEqual([
      { type: 'text', text: expect.stringContaining(source) },
      local,
    ]);
  });

  it('omits aborted streams, missing calls, unsupported blocks and different credential scopes', async () => {
    const replay = options();
    await observe(blockEvents, replay, 'first');
    expect(replay.captured).toBeUndefined();
    captureNativeSearch(replay, 'first', 'messages', [...anthOutput, { type: 'unknown' }]);
    expect(replay.captured).toBeUndefined();
    captureNativeSearch(replay, 'first', 'messages', [...anthOutput, { ...local, id: 'second' }]);
    replay.history.push(replay.captured!);
    expect(restoreNativeSearch([local], replay, 'first', 'messages')).toEqual([local]);
    const calls = [local, { ...local, id: 'second' }];
    expect(restoreNativeSearch(calls, replay, 'other', 'messages')).toBe(calls);
    expect(restoreNativeSearch(calls, replay, 'first', 'responses')).toBe(calls);
    expect(replay.captured?.parts.some((p) => p.type === 'tool_use')).toBe(false);
  });
});
