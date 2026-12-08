import type { LobeToolManifest } from '@lobechat/context-engine';
import {
  type ChatTopicBotContext,
  isDeviceBuiltinEngineEnabled,
  type UserInterventionConfig,
} from '@lobechat/types';

import type { ToolDiscoveryResult } from '../aiAgent/pipeline/toolDiscovery';

const groups = [
  {
    apis: [
      'listTasks',
      'viewTask',
      'createTask',
      'createTasks',
      'editTask',
      'setTaskSchedule',
      'updateTaskStatus',
      'addTaskComment',
    ],
    identifier: 'lobe-task',
    prefix: 'task',
  },
  {
    apis: ['listBots', 'getBotDetail', 'sendMessage'],
    identifier: 'lobe-message',
    prefix: 'message',
  },
  {
    apis: ['listDocuments', 'createFolder', 'createDocument', 'readDocument', 'modifyNodes'],
    identifier: 'lobe-agent-documents',
    prefix: 'documents',
  },
];

export interface DeviceBuiltinGrant {
  botContext?: ChatTopicBotContext;
  manifests: Record<string, LobeToolManifest>;
  projectId?: string;
  scope?: string;
  userInterventionConfig?: UserInterventionConfig;
}

export const usesDeviceBuiltins = (agentId: string, engine?: string) => {
  const enabled = process.env.DEVICE_BUILTIN_TOOL_AGENTS?.split(',').map((id) => id.trim());
  return (
    isDeviceBuiltinEngineEnabled(engine, process.env.DEVICE_BUILTIN_TOOL_ENGINES) &&
    !!(enabled?.includes('*') || enabled?.includes(agentId))
  );
};

/** Only expose APIs that survived the ordinary run's tool mode, manifest and activation gates. */
export function deviceBuiltinManifests(
  discovery: ToolDiscoveryResult,
  model: string,
  provider: string,
) {
  const manifests: Record<string, LobeToolManifest> = {};
  const enabled = new Set(discovery.toolsResult.enabledToolIds);
  const candidates = groups.filter(
    ({ identifier }) =>
      discovery.toolManifestMap[identifier] &&
      (discovery.toolSourceMap[identifier] ?? 'builtin') === 'builtin' &&
      discovery.toolExecutorMap[identifier] !== 'client',
  );
  const activated =
    enabled.has('lobe-activator') && discovery.toolsEngine
      ? discovery.toolsEngine.generateToolsDetailed({
          context: { isExplicitActivation: true },
          model,
          provider,
          skipDefaultTools: true,
          toolIds: candidates.map(({ identifier }) => identifier),
        }).enabledToolIds
      : [];
  for (const { apis, identifier } of candidates) {
    if (!enabled.has(identifier) && !activated.includes(identifier)) continue;
    const manifest: LobeToolManifest = discovery.toolManifestMap[identifier];
    const api = manifest.api.filter((item) => apis.includes(item.name));
    if (api.length) manifests[identifier] = { ...manifest, api };
  }
  return manifests;
}

export function deviceBuiltinDefinitions(grant: DeviceBuiltinGrant) {
  return groups.flatMap(({ apis, identifier, prefix }) =>
    (grant.manifests[identifier]?.api ?? [])
      .filter((api) => apis.includes(api.name))
      .map((api) => ({
        apiName: api.name,
        description: api.description,
        identifier,
        intervention:
          api.humanIntervention ??
          (
            grant.manifests[identifier] as LobeToolManifest & {
              humanIntervention?: typeof api.humanIntervention;
            }
          ).humanIntervention,
        inputSchema: api.parameters,
        name: prefix + '__' + api.name,
      })),
  );
}
