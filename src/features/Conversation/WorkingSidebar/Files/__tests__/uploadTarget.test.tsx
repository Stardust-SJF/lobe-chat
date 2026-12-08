import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, DragEvent } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import type { ExplorerTreeNode } from '@/features/ExplorerTree';

import { explorerTreeProps, handleSpies } from './harness';

let Files: ComponentType<{ deviceId: string; workingDirectory: string }>;
beforeAll(async () => {
  Files = (await import('../index')).default;
});

const prepare = vi.hoisted(() => vi.fn().mockResolvedValue({ ticket: 'example' }));
vi.mock('@/libs/trpc/client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  lambdaClient: { device: { prepareFileUpload: { mutate: prepare } } },
}));
vi.mock('@/libs/swr', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useClientDataSWR: () => ({ data: true }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  prepare.mockClear();
});

function mounted() {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 201 }));
  const view = render(<Files deviceId="device" workingDirectory="/repo" />);
  const tree = explorerTreeProps.current as {
    nodes: ExplorerTreeNode[];
    onNodePress: (node: ExplorerTreeNode) => void;
    onExternalDrop: (event: {
      nativeEvent: DragEvent<HTMLElement>;
      targetNode: ExplorerTreeNode;
    }) => void;
  };
  const folder = tree.nodes.find((node) => node.isFolder && node.data)!;
  const relative = folder.id.replace(/\/$/, '');
  expect(relative.length).toBeGreaterThan(0);
  return { view, tree, folder, path: '/repo/' + relative };
}

it('keeps the pressed folder through the toolbar menu and file picker even after tree focus leaves', async () => {
  const { view, tree, folder, path } = mounted();
  act(() => tree.onNodePress(folder));
  handleSpies.getSelectedIds.mockReturnValue([]);
  const button = screen.getByRole('button', { name: /workingPanel.files.upload.toDirectory/ });
  expect(button.textContent).toContain(path);
  fireEvent.click(button);
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['abc'], 'example.zip')] },
  });
  await waitFor(() =>
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: expect.stringMatching(new RegExp('^' + path + '/?$')),
        name: 'example.zip',
      }),
    ),
  );
});

it('consumes an OS file drop on the target row and submits its directory', async () => {
  const { tree, folder, path } = mounted();
  const preventDefault = vi.fn();
  const nativeEvent = {
    dataTransfer: { types: ['Files'], files: [new File(['abc'], 'drop.zip')] },
    preventDefault,
    stopPropagation: vi.fn(),
  } as unknown as DragEvent<HTMLElement>;
  act(() => tree.onExternalDrop({ nativeEvent, targetNode: folder }));
  expect(preventDefault).toHaveBeenCalled();
  await waitFor(() =>
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: expect.stringMatching(new RegExp('^' + path + '/?$')),
        name: 'drop.zip',
      }),
    ),
  );
});
