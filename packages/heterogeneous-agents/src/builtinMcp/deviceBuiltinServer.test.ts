import { describe, expect, it } from 'vitest';

import { deviceBuiltinServer } from './deviceBuiltinServer';

describe('device engine MCP registration', () => {
  it('requires the actual run identity and advertises no bearer credentials', () => {
    const env = {
      LOBEHUB_DEVICE_TOOL_CLI: '/test/lh',
      LOBEHUB_DEVICE_TOOL_JWT_FILE: '/test/operation',
      LOBEHUB_JWT: 'never-in-the-engine-config',
      LOBEHUB_OPERATION_ID: 'op-test',
      LOBEHUB_SERVER: 'http://broker.test',
    };
    expect(deviceBuiltinServer({ ...env, LOBEHUB_OPERATION_ID: undefined })).toBeUndefined();
    const descriptor = deviceBuiltinServer(env)!;
    expect(descriptor.args).toEqual(['/test/lh', 'hetero', 'builtin-mcp']);
    expect(descriptor.env.LOBEHUB_OPERATION_ID).toBe('op-test');
    expect(JSON.stringify(descriptor)).not.toContain(env.LOBEHUB_JWT);
  });
});
