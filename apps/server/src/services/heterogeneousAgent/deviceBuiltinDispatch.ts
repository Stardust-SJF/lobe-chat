import { createHash } from 'node:crypto';

import { resolveAppToolCallPolicy } from '@lobechat/agent-runtime/src/core/appToolCallPolicy';
import type { ChatToolPayload } from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import Ajv from 'ajv';

import { AgentModel } from '@/database/models/agent';
import { AgentOperationModel } from '@/database/models/agentOperation';
import { ConnectorToolPermission } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import { getConnectorToolPermission } from '@/libs/mcp/connectorPermissionCheck';
import type { HeteroOperationJwtClaims } from '@/libs/trpc/utils/internalJwt';
import { mcpService } from '@/server/services/mcp';
import { ToolExecutionService } from '@/server/services/toolExecution';
import { BuiltinToolsExecutor } from '@/server/services/toolExecution/builtin';

import {
  deviceBuiltinDefinitions,
  type DeviceBuiltinGrant,
  usesDeviceBuiltins,
} from './deviceBuiltinTools';
import {
  HeteroOperationPrincipalError,
  resolveActiveHeteroOperationPrincipal,
} from './operationPrincipal';

export interface DeviceBuiltinRequest {
  arguments: Record<string, unknown>;
  callId: string;
  name: string;
}

type Result = { content: string; success: boolean };

export async function dispatchDeviceBuiltin(
  db: LobeChatDatabase,
  claims: HeteroOperationJwtClaims,
  operationId: string,
  call?: DeviceBuiltinRequest,
) {
  if (claims.operation_id !== operationId) throw new TRPCError({ code: 'FORBIDDEN' });
  const principal = await resolveActiveHeteroOperationPrincipal({
    claims,
    db,
    operationId,
    capability: 'caller:act',
  }).catch((error: unknown) => {
    if (!(error instanceof HeteroOperationPrincipalError)) throw error;
    throw new TRPCError({
      code: error.status === 409 ? 'CONFLICT' : error.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
      message: error.message,
    });
  });
  const { userId, workspaceId } = principal;
  const operations = new AgentOperationModel(db, userId, workspaceId);
  const operation = await operations.findById(operationId);
  const grant = operation?.metadata?.deviceBuiltinGrant as DeviceBuiltinGrant | undefined;
  if (
    !operation?.agentId ||
    !operation.topicId ||
    !grant ||
    operation.metadata?.agentShareVisitor ||
    !usesDeviceBuiltins(operation.agentId, operation.provider ?? undefined)
  ) {
    if (!call) return { tools: [] };
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  const tools = deviceBuiltinDefinitions(grant);
  if (!call)
    return {
      tools: tools.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    };
  const tool = tools.find((item) => item.name === call.name);
  if (!tool) throw new TRPCError({ code: 'FORBIDDEN' });
  // The schema and operation context come exclusively from the server.
  const ajv = new Ajv({ strict: false, validateFormats: false });
  if (!ajv.validate(tool.inputSchema, call.arguments))
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid tool arguments' });
  const { apiName, identifier } = tool;
  const approvals = grant.userInterventionConfig;
  // A native tool call has no foreground approval UI. Only execute calls a chat
  // could run immediately. None of the supported builtins needs a dynamic audit.
  const policy = tool.intervention;
  if (
    !approvals ||
    (policy && typeof policy === 'object' && 'dynamic' in policy) ||
    resolveAppToolCallPolicy({
      approvalMode: approvals.approvalMode,
      allowList: approvals.allowList ?? [],
      toolKey: identifier + '/' + apiName,
      toolArgs: call.arguments,
      intervention: policy,
    }) !== 'allow'
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This tool call requires approval.' });
  const permission = await getConnectorToolPermission(
    db,
    userId,
    identifier,
    apiName,
    workspaceId,
    { agentId: operation.agentId, topicId: operation.topicId },
  );
  if (
    permission === ConnectorToolPermission.disabled ||
    permission === ConnectorToolPermission.needs_approval
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Tool unavailable or waiting for approval' });
  const key = 'deviceBuiltinCall:' + call.callId;
  const digest = createHash('sha256')
    .update(JSON.stringify([call.name, call.arguments]))
    .digest('hex');
  if (!(await operations.reserveDeviceBuiltinCall(operationId, key, digest))) {
    const previous = (await operations.findById(operationId))?.metadata?.[key] as
      { digest?: string; result?: Result } | undefined;
    if (previous?.digest === digest && previous.result) return previous.result;
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Call already submitted. Check the original result before repeating.',
    });
  }
  const service = new ToolExecutionService({
    builtinToolsExecutor: new BuiltinToolsExecutor(db, userId),
    mcpService,
  });
  const toolCallId = 'device_' + call.callId;
  const payload: ChatToolPayload = {
    apiName,
    arguments: JSON.stringify(call.arguments),
    id: toolCallId,
    identifier,
    type: 'builtin',
  };
  const response = await service.executeTool(payload, {
    agentId: operation.agentId,
    agentVisibility: await new AgentModel(db, userId, workspaceId).getAgentVisibility(
      operation.agentId,
    ),
    assistantMessageId: operation.metadata?.assistantMessageId as string | undefined,
    botContext: grant.botContext,
    operationId,
    projectId: grant.projectId,
    scope: grant.scope,
    grantedToolIds: Object.keys(grant.manifests),
    serverDB: db,
    taskId: operation.taskId ?? undefined,
    threadId: operation.threadId,
    toolCallId,
    toolManifestMap: grant.manifests,
    topicId: operation.topicId,
    userId,
    workspaceId,
  });
  const result = { content: response.content, success: response.success };
  await operations.mergeMetadata(operationId, { [key]: { digest, result } });
  return result;
}
