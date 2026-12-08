import { Button, createModal, ModalFooter } from '@lobehub/ui';
import type { TFunction } from 'i18next';
import { createRef } from 'react';

export const confirmPermanentFileDeletion = (
  path: string,
  t: TFunction<'chat'>,
  onConfirm: () => Promise<void>,
  kind: 'file' | 'directory' = 'file',
) => {
  const cancel = createRef<HTMLButtonElement>();
  let submitted = false;
  const dialog = createModal({
    content: (
      <div style={{ padding: '12px 16px' }}>
        <code
          dir="ltr"
          style={{ display: 'block', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}
        >
          {path}
        </code>
        <p>
          {t(
            kind === 'directory'
              ? 'workingPanel.files.permanent.folderDescription'
              : 'workingPanel.files.permanent.description',
          )}
        </p>
      </div>
    ),
    footer: (
      <ModalFooter style={{ flexWrap: 'wrap' }}>
        <Button ref={cancel} onClick={() => dialog.close()}>
          {t('workingPanel.files.permanent.cancel')}
        </Button>
        <Button
          variant="destructive"
          onClick={() => {
            if (submitted) return;
            submitted = true;
            dialog.close();
            void onConfirm();
          }}
        >
          {t('workingPanel.files.permanent.confirm')}
        </Button>
      </ModalFooter>
    ),
    initialFocus: cancel,
    title: t(
      kind === 'directory'
        ? 'workingPanel.files.permanent.folderTitle'
        : 'workingPanel.files.permanent.title',
    ),
    width: 'min(480px, calc(100vw - 32px))',
  });
  return dialog;
};
