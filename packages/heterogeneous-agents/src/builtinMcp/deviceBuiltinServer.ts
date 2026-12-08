export function deviceBuiltinServer(env: Record<string, string | undefined>) {
  if (
    !env.LOBEHUB_DEVICE_TOOL_CLI ||
    !env.LOBEHUB_DEVICE_TOOL_JWT_FILE ||
    !env.LOBEHUB_OPERATION_ID ||
    !env.LOBEHUB_SERVER
  )
    return;
  return {
    args: [env.LOBEHUB_DEVICE_TOOL_CLI, 'hetero', 'builtin-mcp'],
    command: process.execPath,
    env: {
      LOBEHUB_DEVICE_TOOL_JWT_FILE: env.LOBEHUB_DEVICE_TOOL_JWT_FILE,
      LOBEHUB_OPERATION_ID: env.LOBEHUB_OPERATION_ID,
      LOBEHUB_SERVER: env.LOBEHUB_SERVER,
    },
    name: 'lobehub',
  };
}
