import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

interface Definition {
  description?: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  name: string;
}

/** This producer has only the run's renewable token; never fall back to an enrolled user's login. */
export async function serveDeviceBuiltins(env: NodeJS.ProcessEnv) {
  const file = env.LOBEHUB_DEVICE_TOOL_JWT_FILE;
  const operationId = env.LOBEHUB_OPERATION_ID;
  if (!file || !operationId || !env.LOBEHUB_SERVER) throw new Error('Missing device run identity');
  const endpoint = new URL('/trpc/lambda/aiAgent.deviceBuiltinTools', env.LOBEHUB_SERVER);
  const request = async (call?: {
    arguments: Record<string, unknown>;
    callId: string;
    name: string;
  }) => {
    const token = (await readFile(file, 'utf8')).trim();
    const response = await fetch(endpoint, {
      body: JSON.stringify({ json: { call, operationId } }),
      headers: { 'content-type': 'application/json', 'oidc-auth': token },
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error('LobeHub tool request returned HTTP ' + response.status);
    const body = (await response.json()) as {
      result?: { data?: { json?: { content?: string; success?: boolean; tools?: Definition[] } } };
    };
    if (!body.result?.data?.json) throw new Error('Invalid LobeHub tool response');
    return body.result.data.json;
  };
  const server = new Server({ name: 'lobehub', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: (await request()).tools ?? [] }));
  server.setRequestHandler('tools/call', async (input) => {
    const result = await request({
      arguments: input.params.arguments ?? {},
      callId: randomUUID(),
      name: input.params.name,
    });
    return {
      content: [{ text: result.content ?? '', type: 'text' }],
      isError: result.success !== true,
    };
  });
  await server.connect(new StdioServerTransport());
}
