import path from 'node:path';

import { createCodexJwtFile } from '@lobechat/heterogeneous-agents/spawn';
import { isDeviceBuiltinEngineEnabled } from '@lobechat/types';

import { getTrpcClient } from '../../api/client';
import { createOperationTokenRenewal } from '../../utils/OperationTokenRenewal';

export async function prepareDeviceBuiltinProducer(
  agentType: string,
  operationId: string,
  serverIngest: boolean,
) {
  // An operation receives only a path to its short-lived credential, even when the engine
  // persists MCP configuration. The producer's existing renewal and exit hooks own this file.
  delete process.env.LOBEHUB_DEVICE_TOOL_CLI;
  delete process.env.LOBEHUB_DEVICE_TOOL_JWT_FILE;
  const builtinAgents = process.env.LOBEHUB_DEVICE_BUILTIN_AGENTS?.split(',') ?? [];
  if (
    serverIngest &&
    isDeviceBuiltinEngineEnabled(agentType, process.env.LOBEHUB_DEVICE_BUILTIN_ENGINES) &&
    (builtinAgents.includes('*') || builtinAgents.includes(process.env.LOBEHUB_AGENT_ID ?? '')) &&
    process.env.LOBEHUB_JWT &&
    process.env.LOBEHUB_OPERATION_ID === operationId
  ) {
    const credential = await createCodexJwtFile(process.env.LOBEHUB_JWT);
    process.env.LOBEHUB_DEVICE_TOOL_JWT_FILE = credential.path;
    process.env.LOBEHUB_DEVICE_TOOL_CLI = path.resolve(process.argv[1]);
  }
}

export const startTokenRenewal = (operationId: string) =>
  createOperationTokenRenewal({
    operationId,
    renew: async (id) =>
      (await getTrpcClient()).aiAgent.refreshHeteroOperationToken.mutate({ operationId: id }),
  });
