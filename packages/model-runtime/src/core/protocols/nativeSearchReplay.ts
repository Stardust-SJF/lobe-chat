import type { NativeSearchTurn } from '@lobechat/types';

import type { ChatMethodOptions } from '../../types';
import { createSignatureChannelId } from '../../utils/signatureScope';

type Part = NativeSearchTurn['parts'][number];
type Protocol = NativeSearchTurn['protocol'];
type Replay = NonNullable<ChatMethodOptions['nativeSearchReplay']>;
const maxBytes = 512 * 1024;

const localId = (part: Part) => {
  if (part.type === 'tool_use') return part.id;
  if (part.type === 'function_call' || part.type === 'custom_tool_call') return part.call_id;
};
const isSearch = (part: Part) =>
  part.type === 'web_search_call' ||
  part.type === 'web_search_tool_result' ||
  (part.type === 'server_tool_use' && part.name === 'web_search');

const isReasoning = (part: Part) =>
  ['thinking', 'redacted_thinking', 'reasoning'].includes(part.type);

function hasCitation(part: Part): boolean {
  if (part.type === 'text')
    return part.citations?.some((c: Part) => c.type === 'web_search_result_location');
  return (
    part.type === 'message' &&
    part.content?.some((block: Part) =>
      block.annotations?.some((annotation: Part) => annotation.type === 'url_citation'),
    )
  );
}

export async function nativeSearchScope(
  replay: Replay | undefined,
  protocol: Protocol,
  provider: string,
  model: string,
  endpoint: string,
  credential?: string | null,
) {
  if (replay && credential)
    return createSignatureChannelId(protocol, provider, model, endpoint, credential);
}

/** Save evidence only on completion. A local call is represented by a reference to the
 * already paired call in history, so replay can never dispatch an additional tool. */
export function captureNativeSearch(
  replay: Replay | undefined,
  scope: string | undefined,
  protocol: Protocol,
  output?: Part[],
) {
  if (!replay || !scope || !Array.isArray(output)) return;
  const calls = output.map(localId).filter(Boolean);
  if (!calls.length || !(output.some(isSearch) || output.some(hasCitation))) return;
  // A new provider item may have replay constraints of its own. Preserve the ordinary
  // conversion of the whole turn until that item is supported.
  const allowed =
    protocol === 'messages'
      ? [
          'server_tool_use',
          'web_search_tool_result',
          'text',
          'thinking',
          'redacted_thinking',
          'tool_use',
        ]
      : ['web_search_call', 'message', 'reasoning', 'function_call', 'custom_tool_call'];
  if (
    output.some(
      (part) =>
        !allowed.includes(part.type) ||
        (part.type === 'server_tool_use' && part.name !== 'web_search'),
    )
  )
    return;
  const parts = output.map((part) => {
    if (localId(part)) return { id: localId(part), name: part.name, type: 'local_call' };
    // Signed thinking can be bound to the previous tool list and conversation prefix.
    // Only the ordinary reasoning converter may decide whether it is still replayable.
    if (isReasoning(part)) return { type: 'reasoning_slot' };
    return part;
  });
  if (new TextEncoder().encode(JSON.stringify(parts)).length <= maxBytes) {
    replay.captured = { calls, parts: structuredClone(parts), protocol, scope };
  }
}

/** Messages rejects even a genuine server_tool_use if the relay omitted its result.
 * Preserve incomplete evidence as plain assistant context; never manufacture a result. */
function pairAnthropicSearch(parts: Part[]): Part[] {
  const pending = new Set<string>();
  const paired = new Set<string>();
  for (const part of parts) {
    if (part.type === 'server_tool_use') pending.add(part.id);
    if (part.type === 'web_search_tool_result' && pending.delete(part.tool_use_id))
      paired.add(part.tool_use_id);
  }
  const notes: string[] = [];
  const valid = parts.filter((part) => {
    if (part.type === 'server_tool_use' && !paired.has(part.id)) {
      notes.push(
        'Web search query with no matching result available: ' +
          JSON.stringify(part.input?.query ?? ''),
      );
      return false;
    }
    if (part.type === 'web_search_tool_result' && !paired.has(part.tool_use_id)) {
      const sources = Array.isArray(part.content)
        ? part.content
            .filter(
              (source: Part) =>
                source.type === 'web_search_result' && typeof source.url === 'string',
            )
            .map(({ title, url }: Part) => ({ title, url }))
        : [];
      if (sources.length) notes.push('Web search sources: ' + JSON.stringify(sources));
      return false;
    }
    return true;
  });
  if (notes.length) {
    const firstCall = valid.findIndex((part) => part.type === 'local_call');
    valid.splice(firstCall, 0, { type: 'text', text: notes.join('\n') });
  }
  return valid;
}

/** Operate on exactly one converted assistant turn, after normal tool pairing and
 * before the existing tool receipts. Foreign channels and trimmed calls fail closed. */
export function restoreNativeSearch<T>(
  items: T[],
  replay: Replay | undefined,
  scope: string | undefined,
  protocol: Protocol,
): T[] {
  if (!scope || !replay?.history.length) return items;
  const converted = items as Part[];
  const locals = converted.filter((part) => localId(part));
  if (!locals.length) return items;
  const saved = replay.history.find(
    (turn) =>
      turn.scope === scope &&
      turn.protocol === protocol &&
      turn.calls.length === locals.length &&
      turn.calls.every((id, index) => id === localId(locals[index])),
  );
  if (
    !saved ||
    saved.parts
      .filter((part) => part.type === 'local_call')
      .some((part, index) => part.name !== locals[index]?.name)
  )
    return items;
  // A context edit can summarize a message while retaining its tool receipts. Never
  // undo that edit by replacing the summary with the original assistant output.
  const visibleText = (parts: Part[]) =>
    parts
      .flatMap((part) => {
        if (part.type === 'text') return [part.text];
        if (part.role !== 'assistant') return [];
        if (typeof part.content === 'string') return [part.content];
        return (part.content ?? [])
          .filter((block: Part) => block.type === 'output_text')
          .map((block: Part) => block.text);
      })
      .join('')
      .replaceAll(/\s+/g, '');
  if (visibleText(converted) !== visibleText(saved.parts)) return items;
  const restored: Part[] = [];
  let callIndex = 0;
  const parts = protocol === 'messages' ? pairAnthropicSearch(saved.parts) : saved.parts;
  const reasoning = converted.filter(isReasoning);
  let reasoningIndex = 0;
  for (const part of parts) {
    if (part.type === 'local_call') restored.push(locals[callIndex++]);
    else if (part.type === 'reasoning_slot' || isReasoning(part)) {
      const allowed = reasoning[reasoningIndex++];
      if (allowed) restored.push(allowed);
    } else restored.push(part);
  }
  return restored as T[];
}

/** Mirror completed provider events without buffering or consuming a second stream.
 * An incomplete, oversized or unknown Messages delta leaves the ordinary history intact. */
export function observeNativeSearch<T>(
  input: AsyncIterable<T> | ReadableStream<T>,
  replay: Replay,
  scope: string,
  protocol: Protocol,
): ReadableStream<T> {
  const iterator = (input as AsyncIterable<T>)[Symbol.asyncIterator]();
  const blocks = new Map<number, { block: Part; json: string; open: boolean }>();
  let size = 0;
  let valid = true;
  function record(event: Part) {
    if (protocol === 'responses') {
      if (event.type === 'response.completed')
        captureNativeSearch(replay, scope, protocol, event.response?.output);
      return;
    }
    if (!valid) return;
    if (
      event.type === 'message_stop' &&
      blocks.size &&
      [...blocks.values()].every((b) => !b.open)
    ) {
      captureNativeSearch(
        replay,
        scope,
        protocol,
        [...blocks.values()].map((b) => b.block),
      );
      return;
    }
    if (!event.type?.startsWith('content_block_')) return;
    size += JSON.stringify(event.content_block ?? event.delta ?? '').length;
    if (size > maxBytes) {
      valid = false;
      blocks.clear();
      return;
    }
    if (event.type === 'content_block_start') {
      if (event.index !== blocks.size) {
        valid = false;
        return;
      }
      blocks.set(event.index, {
        block: structuredClone(event.content_block),
        json: '',
        open: true,
      });
      return;
    }
    const current = blocks.get(event.index);
    if (!current?.open) {
      valid = false;
      return;
    }
    const { block } = current;
    if (event.type === 'content_block_stop') {
      current.open = false;
      if (current.json) block.input = JSON.parse(current.json);
      return;
    }
    const delta = event.delta;
    switch (delta?.type) {
      case 'text_delta': {
        block.text = (block.text ?? '') + delta.text;
        break;
      }
      case 'input_json_delta': {
        current.json += delta.partial_json;
        break;
      }
      case 'thinking_delta': {
        block.thinking = (block.thinking ?? '') + delta.thinking;
        break;
      }
      case 'signature_delta': {
        block.signature = (block.signature ?? '') + delta.signature;
        break;
      }
      case 'citations_delta': {
        (block.citations ??= []).push(delta.citation);
        break;
      }
      default: {
        valid = false;
      }
    }
  }
  return new ReadableStream({
    async cancel(reason) {
      await iterator.return?.(reason);
    },
    async pull(controller) {
      const result = await iterator.next();
      if (result.done) {
        controller.close();
        return;
      }
      try {
        record(result.value as Part);
      } catch {
        valid = false;
        blocks.clear();
      }
      controller.enqueue(result.value);
    },
  });
}
