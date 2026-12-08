import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LobeChatDatabase } from '@/database/type';
import type { HeteroOperationJwtClaims } from '@/libs/trpc/utils/internalJwt';

import { dispatchDeviceBuiltin } from './deviceBuiltinDispatch';

const hooks = vi.hoisted(() => ({
  check: vi.fn(),
  execute: vi.fn(),
  find: vi.fn(),
  permission: vi.fn(),
  reserve: vi.fn(),
  save: vi.fn(),
}));
vi.mock('./operationPrincipal', () => ({
  HeteroOperationPrincipalError: class extends Error {},
  resolveActiveHeteroOperationPrincipal: hooks.check,
}));
vi.mock('@/database/models/agentOperation', () => ({
  AgentOperationModel: class {
    findById = hooks.find;
    reserveDeviceBuiltinCall = hooks.reserve;
    mergeMetadata = hooks.save;
  },
}));
vi.mock('@/database/models/agent', () => ({
  AgentModel: class {
    getAgentVisibility = async () => 'private';
  },
}));
vi.mock('@/libs/mcp/connectorPermissionCheck', () => ({
  getConnectorToolPermission: hooks.permission,
}));
vi.mock('@/server/services/toolExecution', () => ({
  ToolExecutionService: class {
    executeTool = hooks.execute;
  },
}));
vi.mock('@/server/services/toolExecution/builtin', () => ({ BuiltinToolsExecutor: class {} }));
vi.mock('@/server/services/mcp', () => ({ mcpService: {} }));

describe('operation-scoped native builtin dispatch', () => {
  const db = {} as LobeChatDatabase;
  const claims = { operation_id: 'op', sub: 'owner' } as HeteroOperationJwtClaims;
  const invocation = {
    arguments: { limit: 1 },
    callId: '5ea0ea70-7d1e-4f99-8682-cf72ec9ce9ab',
    name: 'task__listTasks',
  };
  let metadata: Record<string, unknown>;
  beforeEach(() => {
    vi.stubEnv('DEVICE_BUILTIN_TOOL_ENGINES', 'antigravity');
    vi.stubEnv('DEVICE_BUILTIN_TOOL_AGENTS', 'agent');
    vi.clearAllMocks();
    metadata = {
      deviceBuiltinGrant: {
        userInterventionConfig: { approvalMode: 'manual' },
        botContext: { isOwner: false, platform: 'qq' },
        manifests: {
          'lobe-task': {
            api: [
              {
                name: 'listTasks',
                description: 'List tasks',
                parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
              },
            ],
          },
        },
      },
    };
    hooks.check.mockResolvedValue({ userId: 'owner', workspaceId: undefined });
    hooks.permission.mockResolvedValue('auto');
    hooks.find.mockImplementation(async () => ({
      agentId: 'agent',
      metadata,
      provider: 'antigravity',
      topicId: 'topic',
    }));
    hooks.reserve.mockImplementation(async (_op, k, digest) => {
      if (Object.hasOwn(metadata, k)) return false;
      metadata[k] = { digest };
      return true;
    });
    hooks.save.mockImplementation(async (_op, patch) => Object.assign(metadata, patch));
    hooks.execute.mockResolvedValue({ content: 'receipt', success: true });
  });
  afterEach(() => vi.unstubAllEnvs());
  it('rechecks the active operation and retains the original QQ sender on dispatch', async () => {
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).resolves.toEqual({
      content: 'receipt',
      success: true,
    });
    expect(hooks.check).toHaveBeenCalledWith({
      capability: 'caller:act',
      claims,
      db,
      operationId: 'op',
    });
    expect(hooks.execute.mock.calls[0][1]).toMatchObject({
      agentId: 'agent',
      botContext: { isOwner: false, platform: 'qq' },
      operationId: 'op',
      topicId: 'topic',
      userId: 'owner',
    });
    await dispatchDeviceBuiltin(db, claims, 'op', invocation);
    expect(hooks.execute).toHaveBeenCalledTimes(1);
    await expect(
      dispatchDeviceBuiltin(db, claims, 'op', { ...invocation, arguments: { limit: 2 } }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('does not execute outside this run, without a grant, or through a share visitor', async () => {
    await expect(dispatchDeviceBuiltin(db, claims, 'other', invocation)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    metadata.agentShareVisitor = {};
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    delete metadata.deviceBuiltinGrant;
    await expect(dispatchDeviceBuiltin(db, claims, 'op')).resolves.toEqual({ tools: [] });
    expect(hooks.execute).not.toHaveBeenCalled();
  });
  it('withholds discovery and execution for an engine outside the rollout', async () => {
    hooks.find.mockResolvedValue({
      agentId: 'agent',
      topicId: 'topic',
      provider: 'codex',
      metadata,
    });
    await expect(dispatchDeviceBuiltin(db, claims, 'op')).resolves.toEqual({ tools: [] });
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(hooks.execute).not.toHaveBeenCalled();
  });
  it('honors the same foreground allow-list before reserving a call', async () => {
    const grant = metadata.deviceBuiltinGrant as { userInterventionConfig: object };
    grant.userInterventionConfig = { approvalMode: 'allow-list', allowList: [] };
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    grant.userInterventionConfig = {
      approvalMode: 'allow-list',
      allowList: ['lobe-task/listTasks'],
    };
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).resolves.toMatchObject({
      success: true,
    });
  });
  it('checks the method, its arguments and a later permission revocation before writes', async () => {
    await expect(
      dispatchDeviceBuiltin(db, claims, 'op', { ...invocation, name: 'task__deleteTask' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      dispatchDeviceBuiltin(db, claims, 'op', { ...invocation, arguments: { limit: 'bad' } }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    hooks.permission.mockResolvedValue('disabled');
    await expect(dispatchDeviceBuiltin(db, claims, 'op', invocation)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(hooks.reserve).not.toHaveBeenCalled();
    expect(hooks.execute).not.toHaveBeenCalled();
  });
});
