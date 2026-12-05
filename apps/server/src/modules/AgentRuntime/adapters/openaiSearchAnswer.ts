import type { ModelRuntimeDiagnostics } from '@lobechat/model-runtime';
import type { GroundingSearch, NativeSearchTurn } from '@lobechat/types';

// Some Responses gateways return opaque ChatGPT citation handles in the answer.
// Only convert that exact syntax. A search result's position is not a handle-to-URL map.
const marker = /\uE200cite(?:\uE202turn\d+(?:search|view|news)\d+)+\uE201/gu;
type Item = Record<string, any>;

export function formatOpenAISearchAnswer(
  content: string,
  diagnostics: ModelRuntimeDiagnostics,
  grounding: GroundingSearch | null,
  history: NativeSearchTurn[],
): string {
  if (diagnostics.providerRequest?.apiMode !== 'responses' || !content.includes('\uE200cite'))
    return content;
  const clean = content.replaceAll(marker, '');
  if (clean === content) return content;

  const cited = new Set<string>();
  const opened = new Set<string>();
  const add = (set: Set<string>, raw: unknown) => {
    if (typeof raw !== 'string') return;
    try {
      const url = new URL(raw);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
        set.add(url.href);
    } catch {
      /* Gateways may send incomplete annotations. */
    }
  };
  const observe = (item?: Item) => {
    if (item?.type === 'web_search_call' && item.action?.type === 'open_page')
      add(opened, item.action.url);
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const text of item.content) {
        if (!Array.isArray(text?.annotations)) continue;
        for (const annotation of text.annotations)
          if (annotation?.type === 'url_citation') add(cited, annotation.url);
      }
    }
  };
  for (const c of grounding?.citations ?? []) add(cited, c.url);
  const payload = diagnostics.providerRequest.payload as { input?: Item[] };
  const retained = new Set(
    history
      .filter((h) => h.protocol === 'responses')
      .flatMap((h) => h.parts.filter((p) => p.type === 'web_search_call' && p.id).map((p) => p.id)),
  );
  if (Array.isArray(payload?.input)) {
    for (const item of payload.input)
      if (item?.type === 'web_search_call' && retained.has(item.id)) observe(item);
  }
  for (const raw of diagnostics.providerResponse?.rawEvents ?? []) {
    const e = raw as Item;
    if (
      e?.type === 'response.output_text.annotation.added' &&
      e.annotation?.type === 'url_citation'
    )
      add(cited, e.annotation.url);
    if (e?.type === 'response.output_item.done') observe(e.item);
    const output = e?.type === 'response.completed' ? e.response?.output : e?.output;
    if (Array.isArray(output)) for (const item of output) observe(item);
  }
  const links = [...(cited.size ? cited : opened)]
    .filter((url) => !clean.includes(url))
    .slice(0, 6);
  if (!links.length) return clean;
  const chinese = /\p{Script=Han}/u.test(clean);
  const label = cited.size
    ? chinese
      ? '来源'
      : 'Sources'
    : chinese
      ? '检索中打开的网页'
      : 'Pages opened during search';
  return clean.trimEnd() + '\n\n' + label + '\n' + links.map((url) => '- ' + url).join('\n');
}
