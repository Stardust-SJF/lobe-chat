import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExecRunContext } from '../../types';
import { dispatchToWakingCliDevice } from './device';
import { resolveDeviceMessageAttachments } from './deviceMessageAttachments';
import type { PreparedHeteroRun } from './prepare';
import type { HeteroDispatchDeps, HeteroRun } from './types';

const mocks = vi.hoisted(() => ({
  afterWork: [] as (() => Promise<unknown> | unknown)[],
  dispatchAgentRun: vi.fn(),
  finalizeHeteroDispatchError: vi.fn(),
  isRunningOnTopic: vi.fn(),
  readDeviceSystemInfo: vi.fn(),
  resolveAttachmentMetadata: vi.fn(),
  resolveDeviceAgentRunCredential: vi.fn(),
  resolveDeviceDispatchAuthorizationFailure: vi.fn(),
  selectCodexDeviceDispatch: vi.fn(),
  waitForManagedDeviceOnline: vi.fn(),
  wakeManagedDevice: vi.fn(),
}));

vi.mock('@/server/utils/scheduleAfterResponse', () => ({
  afterUnscoped: (work: () => Promise<unknown> | unknown) => {
    mocks.afterWork.push(work);
  },
}));

vi.mock('@/business/server/deviceAgentRunCredential', () => ({
  resolveDeviceAgentRunCredential: mocks.resolveDeviceAgentRunCredential,
}));

vi.mock('@/server/services/deviceGateway/managedDeviceWake', () => ({
  waitForManagedDeviceOnline: mocks.waitForManagedDeviceOnline,
  wakeManagedDevice: mocks.wakeManagedDevice,
}));

vi.mock('@/database/models/agentOperation', () => ({
  AgentOperationModel: vi.fn().mockImplementation(function () {
    return { isRunningOnTopic: mocks.isRunningOnTopic };
  }),
}));

vi.mock('@/database/models/device', () => ({
  DeviceModel: vi.fn().mockImplementation(function () {
    return {
      findByDeviceId: vi.fn().mockResolvedValue(undefined),
      findWorkspaceDeviceById: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock('@/server/services/deviceGateway', () => ({
  deviceGateway: {
    dispatchAgentRun: mocks.dispatchAgentRun,
    readDeviceSystemInfo: mocks.readDeviceSystemInfo,
  },
}));

vi.mock('@/server/services/deviceGateway/dispatchAuthorization', () => ({
  resolveDeviceDispatchAuthorizationFailure: mocks.resolveDeviceDispatchAuthorizationFailure,
}));

vi.mock('@/server/services/agentQuota', () => ({
  AgentQuotaService: vi.fn(function () {
    return {
      planDeviceRouting: vi.fn().mockResolvedValue(null),
      resolveDeviceRowId: async (id?: string) => id,
    };
  }),
}));

vi.mock('../codexDeviceRuntime', () => ({
  selectCodexDeviceDispatch: mocks.selectCodexDeviceDispatch,
}));

vi.mock('../finalizeHeteroDispatchError', () => ({
  finalizeHeteroDispatchError: mocks.finalizeHeteroDispatchError,
}));

vi.mock('@/server/services/file', () => ({
  getFileProxyUrl: (id: string) => 'https://app.example/f/' + id,
}));
vi.mock('@/server/services/file/resolveAttachments', () => ({
  resolveAttachmentMetadata: mocks.resolveAttachmentMetadata,
}));

const device = { deviceId: 'managed-a', scope: 'personal' as const };
const run: HeteroRun = {
  agentId: 'agent-1',
  assistantMessageId: 'asst-1',
  operationId: 'op-1',
  topicId: 'topic-1',
  userMessageId: 'user-msg-1',
};

const createDeps = () => {
  const topicModel = {
    patchRunningOperation: vi.fn().mockResolvedValue(true),
  };
  const deps = {
    bindTopicWorkingDirectory: vi.fn().mockResolvedValue(undefined),
    db: {} as any,
    getMarketService: vi.fn(),
    messageModel: {} as any,
    resolveDeviceWorkspaceId: vi.fn().mockResolvedValue(undefined),
    topicModel: topicModel as any,
    userId: 'user-1',
    withholdGatewayToken: false,
  } satisfies HeteroDispatchDeps;
  return { deps, topicModel };
};

const dispatch = (
  deps: HeteroDispatchDeps,
  heteroParams: Partial<PreparedHeteroRun['heteroParams']> = {},
  botFiles?: { ids: string[]; prompt: string },
) =>
  dispatchToWakingCliDevice(deps, run, {
    agentConfig: { agencyConfig: {}, id: 'agent-1' } as unknown as ExecRunContext['agentConfig'],
    appContext: undefined,
    device,
    heteroPlan: { deviceId: 'managed-a', kind: 'device-wakeable', target: 'device' },
    heteroType: 'claude-code',
    heterogeneousProvider: { type: 'claude-code' },
    prepared: { botFiles, heteroParams } as unknown as PreparedHeteroRun,
  });

const runScheduledWork = async () => {
  const work = mocks.afterWork.splice(0);
  for (const item of work) await item();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.afterWork.length = 0;
  mocks.dispatchAgentRun.mockResolvedValue({ success: true });
  mocks.finalizeHeteroDispatchError.mockResolvedValue(true);
  mocks.isRunningOnTopic.mockResolvedValue(true);
  mocks.resolveDeviceAgentRunCredential.mockResolvedValue(undefined);
  mocks.resolveDeviceDispatchAuthorizationFailure.mockResolvedValue(undefined);
  mocks.selectCodexDeviceDispatch.mockResolvedValue({ kind: 'exec' });
  mocks.waitForManagedDeviceOnline.mockResolvedValue(true);
  mocks.wakeManagedDevice.mockResolvedValue(true);
});

describe('dispatchToWakingCliDevice', () => {
  it('builds device links from the current bot message for archives, video and audio', async () => {
    vi.stubEnv('DEVICE_MESSAGE_IMAGE_TARGET', device.deviceId);
    try {
      const { deps } = createDeps();
      const ids = ['zip', 'video', 'voice'];
      deps.messageModel.queryByIds = vi.fn().mockResolvedValue([
        {
          id: run.userMessageId,
          role: 'user',
          topicId: run.topicId,
          fileList: [{ id: 'zip', url: '' }],
          audioList: [{ id: 'voice' }],
          videoList: [{ id: 'video' }],
        },
      ]);
      mocks.resolveAttachmentMetadata.mockResolvedValue(
        ids.map((id) => ({
          id,
          name: id,
          size: 10,
          url: 'https://storage.example/' + id,
        })),
      );
      await dispatch(deps, { prompt: 'old proxy links' }, { ids, prompt: 'Look at these' });
      await runScheduledWork();
      const [{ prompt }] = mocks.dispatchAgentRun.mock.calls[0];
      expect(prompt).toContain('Look at these');
      expect(prompt).not.toContain('old proxy');
      for (const id of ids) expect(prompt).toContain('https://storage.example/' + id);
      expect(mocks.resolveAttachmentMetadata).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resolves an ingested bot image by its message-bound ID before device dispatch', async () => {
    vi.stubEnv('DEVICE_MESSAGE_IMAGE_TARGET', device.deviceId);
    try {
      const { deps } = createDeps();
      deps.messageModel.queryByIds = vi.fn().mockResolvedValue([
        {
          id: run.userMessageId,
          imageList: [{ id: 'image-1' }],
          role: 'user',
          topicId: run.topicId,
        },
      ]);
      mocks.resolveAttachmentMetadata.mockResolvedValue([
        { id: 'image-1', url: 'https://storage.example/signed' },
      ]);
      const alreadySigned = { id: 'web-image', url: 'https://storage.example/already-signed' };
      await dispatch(deps, {
        imageList: [{ id: 'image-1', url: 'https://app.example/f/image-1' }, alreadySigned],
      });
      await runScheduledWork();
      expect(mocks.dispatchAgentRun).toHaveBeenCalledWith(
        expect.objectContaining({
          imageList: [{ id: 'image-1', url: 'https://storage.example/signed' }, alreadySigned],
        }),
      );
      expect(mocks.resolveAttachmentMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          db: deps.db,
          fileIds: ['image-1'],
          userId: deps.userId,
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not sign a different message’s image or widen the device scope', async () => {
    vi.stubEnv('DEVICE_MESSAGE_IMAGE_TARGET', device.deviceId);
    try {
      const { deps } = createDeps();
      const images = [{ id: 'unattached', url: 'https://app.example/f/unattached' }];
      deps.messageModel.queryByIds = vi
        .fn()
        .mockResolvedValue([
          { imageList: [{ id: 'different-image' }], role: 'user', topicId: run.topicId },
        ]);
      await expect(
        resolveDeviceMessageAttachments(deps, run, 'other-device', images),
      ).resolves.toEqual({ imageList: images });
      await expect(
        resolveDeviceMessageAttachments(
          { ...deps, includeShareVisitor: true },
          run,
          device.deviceId,
          images,
        ),
      ).resolves.toEqual({ imageList: images });
      expect(deps.messageModel.queryByIds).not.toHaveBeenCalled();
      await expect(
        resolveDeviceMessageAttachments(deps, run, device.deviceId, images),
      ).rejects.toThrow('not attached');
      expect(mocks.resolveAttachmentMetadata).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects missing, unrelated or inaccessible files before dispatch', async () => {
    vi.stubEnv('DEVICE_MESSAGE_IMAGE_TARGET', device.deviceId);
    try {
      const { deps } = createDeps();
      const botFiles = { ids: ['archive'], prompt: 'A user-supplied file URL' };
      const message = {
        id: run.userMessageId,
        topicId: run.topicId,
        role: 'user',
        fileList: [{ id: 'archive' }],
      };
      const resolve = () =>
        resolveDeviceMessageAttachments(deps, run, device.deviceId, undefined, botFiles);
      for (const invalid of [
        { ...message, id: 'other' },
        { ...message, role: 'assistant' },
        { ...message, topicId: 'other' },
        { ...message, fileList: [] },
        { ...message, fileList: [{ id: 'archive', inaccessible: true }] },
      ]) {
        deps.messageModel.queryByIds = vi.fn().mockResolvedValue([invalid]);
        await expect(resolve()).rejects.toThrow('not attached');
      }
      expect(mocks.resolveAttachmentMetadata).not.toHaveBeenCalled();
      deps.messageModel.queryByIds = vi.fn().mockResolvedValue([message]);
      mocks.resolveAttachmentMetadata.mockResolvedValue([]);
      await expect(resolve()).rejects.toThrow('no longer accessible');
      for (const [currentDeps, target] of [
        [deps, 'other'],
        [{ ...deps, includeShareVisitor: true }, device.deviceId],
      ] as const)
        await expect(
          resolveDeviceMessageAttachments(currentDeps, run, target, undefined, botFiles),
        ).resolves.toEqual({ imageList: undefined });
      expect(deps.messageModel.queryByIds).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('wakes the device before returning and dispatches only after the response', async () => {
    const { deps, topicModel } = createDeps();

    await expect(dispatch(deps)).resolves.toBeUndefined();

    expect(mocks.wakeManagedDevice).toHaveBeenCalledWith('user-1', device);
    expect(mocks.waitForManagedDeviceOnline).not.toHaveBeenCalled();
    expect(mocks.dispatchAgentRun).not.toHaveBeenCalled();

    await runScheduledWork();

    expect(mocks.waitForManagedDeviceOnline).toHaveBeenCalledWith(
      'user-1',
      device,
      expect.objectContaining({ shouldStop: expect.any(Function) }),
    );
    expect(mocks.dispatchAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'managed-a' }),
    );
    expect(topicModel.patchRunningOperation).toHaveBeenCalledWith(
      'topic-1',
      'op-1',
      expect.objectContaining({ deviceId: 'managed-a' }),
    );
  });

  it('dispatches after a timed-out wait so the offline handling takes over', async () => {
    mocks.waitForManagedDeviceOnline.mockResolvedValue(false);
    mocks.dispatchAgentRun.mockResolvedValue({ error: 'DEVICE_OFFLINE', success: false });
    const { deps } = createDeps();

    await dispatch(deps);
    await runScheduledWork();

    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeHeteroDispatchError).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({
        deviceRoute: expect.objectContaining({ deviceId: 'managed-a' }),
        operationId: 'op-1',
      }),
    );
  });

  it('dispatches at once without waiting when the provider refuses the wake', async () => {
    mocks.wakeManagedDevice.mockResolvedValue(false);
    mocks.dispatchAgentRun.mockResolvedValue({ error: 'DEVICE_OFFLINE', success: false });
    const { deps } = createDeps();

    await dispatch(deps);

    expect(mocks.afterWork).toHaveLength(0);
    expect(mocks.waitForManagedDeviceOnline).not.toHaveBeenCalled();
    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'managed-a' }),
    );
    expect(mocks.finalizeHeteroDispatchError).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({
        deviceRoute: expect.objectContaining({ deviceId: 'managed-a' }),
        operationId: 'op-1',
      }),
    );
  });

  it('does not dispatch a run that was stopped while the device woke', async () => {
    mocks.isRunningOnTopic.mockResolvedValue(false);
    const { deps } = createDeps();

    await dispatch(deps);
    await runScheduledWork();

    expect(mocks.isRunningOnTopic).toHaveBeenCalledWith('op-1', 'topic-1');
    expect(mocks.dispatchAgentRun).not.toHaveBeenCalled();
    expect(mocks.finalizeHeteroDispatchError).not.toHaveBeenCalled();
  });

  it('never sends the resolved GitHub credential to the device', async () => {
    const { deps } = createDeps();

    await dispatch(deps, { githubToken: 'gh-org-token', jwt: 'operation-jwt' });
    await runScheduledWork();

    expect(mocks.dispatchAgentRun).toHaveBeenCalledTimes(1);
    const params = mocks.dispatchAgentRun.mock.calls[0][0];
    expect(params).toMatchObject({ jwt: 'operation-jwt' });
    expect(params).not.toHaveProperty('githubToken');
  });

  it('settles the run when the background dispatch throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.selectCodexDeviceDispatch.mockRejectedValue(new Error('db down'));
    const { deps } = createDeps();

    await dispatch(deps);
    await runScheduledWork();

    expect(mocks.finalizeHeteroDispatchError).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ detail: 'db down', operationId: 'op-1' }),
    );
    error.mockRestore();
  });
});

describe('run credential', () => {
  const runCredential = {
    provider: 'claude-code' as const,
    secret: { expiresAt: '2027-01-01', token: 'tok', type: 'claude-oauth-token' as const },
  };

  it('sends the credential the deployment supplies with the run request', async () => {
    mocks.resolveDeviceAgentRunCredential.mockResolvedValue(runCredential);
    const { deps } = createDeps();

    await dispatch(deps, { agentType: 'claude-code' });
    await runScheduledWork();

    expect(mocks.resolveDeviceAgentRunCredential).toHaveBeenCalledWith({
      agentId: 'agent-1',
      agentType: 'claude-code',
      deviceId: 'managed-a',
      operationId: 'op-1',
      userId: 'user-1',
    });
    expect(mocks.dispatchAgentRun).toHaveBeenCalledWith(expect.objectContaining({ runCredential }));
  });

  it('sends no credential field when the deployment supplies none', async () => {
    const { deps } = createDeps();

    await dispatch(deps, { agentType: 'claude-code' });
    await runScheduledWork();

    expect(mocks.dispatchAgentRun.mock.calls[0][0]).not.toHaveProperty('runCredential');
  });

  it('does not fetch a credential for a run the device is not authorized for', async () => {
    mocks.resolveDeviceDispatchAuthorizationFailure.mockResolvedValue({ reason: 'not-found' });
    const { deps } = createDeps();

    await dispatch(deps, { agentType: 'claude-code' });
    await runScheduledWork();

    expect(mocks.resolveDeviceAgentRunCredential).not.toHaveBeenCalled();
  });
});
