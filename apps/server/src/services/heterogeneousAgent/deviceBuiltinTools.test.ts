import { describe, expect, it, vi } from 'vitest';

import type { ToolDiscoveryResult } from '../aiAgent/pipeline/toolDiscovery';
import { deviceBuiltinDefinitions, deviceBuiltinManifests } from './deviceBuiltinTools';

const tool = (name: string) => ({ description: name, name, parameters: { type: 'object' } });
const manifests = {
  'lobe-message': { api: [tool('sendMessage'), tool('createBot')], identifier: 'lobe-message' },
  'lobe-task': { api: [tool('listTasks'), tool('deleteTask')], identifier: 'lobe-task' },
};
function discovery(enabled: string[], activated: string[] = []) {
  return {
    toolExecutorMap: {},
    toolManifestMap: manifests,
    toolSourceMap: {},
    toolsEngine: { generateToolsDetailed: vi.fn(() => ({ enabledToolIds: activated })) },
    toolsResult: { enabledToolIds: enabled },
  } as unknown as ToolDiscoveryResult;
}
describe('device native tools', () => {
  it('exposes only the selected server APIs from an eligible run', () => {
    const input = discovery(['lobe-task']);
    const result = deviceBuiltinManifests(input, 'model', 'provider');
    expect(deviceBuiltinDefinitions({ manifests: result }).map((t) => t.name)).toEqual([
      'task__listTasks',
    ]);
  });
  it('uses the ordinary explicit activation gate only when the run has the activator', () => {
    const hidden = discovery([], ['lobe-task']);
    expect(deviceBuiltinManifests(hidden, 'm', 'p')).toEqual({});
    const active = discovery(['lobe-activator'], ['lobe-message']);
    expect(Object.keys(deviceBuiltinManifests(active, 'm', 'p'))).toEqual(['lobe-message']);
    expect(active.toolsEngine!.generateToolsDetailed).toHaveBeenCalledWith(
      expect.objectContaining({ context: { isExplicitActivation: true } }),
    );
  });
  it('does not borrow the identity of a same-name connector or client tool', () => {
    const input = discovery(['lobe-message', 'lobe-task']);
    input.toolSourceMap['lobe-task'] = 'mcp';
    input.toolExecutorMap['lobe-message'] = 'client';
    expect(deviceBuiltinManifests(input, 'm', 'p')).toEqual({});
  });
});
