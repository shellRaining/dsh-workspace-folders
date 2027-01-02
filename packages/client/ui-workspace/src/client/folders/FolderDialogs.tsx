/** Folder create, rename, and delete dialogs, keyed by their captured request, and the key-sequence banner. */
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FOLDER_NAME_MAX_LENGTH, type WorkspaceFolder } from '../../folders/types.ts'
import { FolderCallError, foldersOf, type FolderBrowserShare, type FolderDialogRequest } from './service.ts'
import css from '../rows/WorkspaceBrowser.module.css'

/**
 * Render the requested folder dialog and the key-sequence banner, each when present.
 * @param props.share - the folder share holding the request, the banner, and the Host changes.
 * @returns the open dialog and banner, or nothing.
 */
export function FolderDialogs({ share }: { share: FolderBrowserShare }) {
  const request = useSyncExternalStore(fn => share.dialog.subscribe(fn), () => share.dialog.getSnapshot())
  const key = request === null ? ''
    : request.kind === 'create' ? `create/${request.workspaceId}/${request.sessionId ?? ''}` : `${request.kind}/${request.folder.id}`
  return (
    <>
      {request !== null && (request.kind === 'delete'
        ? <DeleteFolder key={key} folder={request.folder} share={share} />
        : <NameFolder key={key} request={request} share={share} />)}
      <KeyHintBanner share={share} />
    </>
  )
}

/** Banner held while the archived-filter prefix waits, or briefly after the filter changes. */
function KeyHintBanner({ share }: { share: FolderBrowserShare }) {
  const hint = useSyncExternalStore(fn => share.keyHint.subscribe(fn), () => share.keyHint.getSnapshot())
  const seq = hint?.seq
  const done = useCallback((): void => {
    if (share.keyHint.getSnapshot()?.seq === seq) share.keyHint.set(null)
  }, [seq, share])
  if (hint === null) return null
  return hint.pending
    ? <Toast key={hint.seq} text={hint.text} holdMs={60_000} onDone={done} />
    : <Toast key={hint.seq} text={hint.text} tone="success" holdMs={1200} onDone={done} />
}

/** Message of a refused change, with the duplicate-name refusal in the reader's language. */
function failureText(share: FolderBrowserShare, reason: unknown, name: string): string {
  console.warn('workspace folders: change rejected', reason)
  if (!(reason instanceof FolderCallError)) return share.t('notice.failed')
  switch (reason.code) {
    case 'workspaceFolders/duplicate': return share.t('folder.duplicate', { name })
    case 'workspaceFolders/not-found': return share.t('notice.notFound')
    case 'workspaceFolders/invalid': return share.t('notice.invalid')
    case 'workspaceFolders/unavailable': return share.t('notice.unavailable')
    default: return share.t('notice.failed')
  }
}

/** Create or rename: one name field, checked against the Workspace's other folders. */
function NameFolder({ request, share }: {
  request: Exclude<FolderDialogRequest, { kind: 'delete' }>
  share: FolderBrowserShare
}) {
  const { t } = share
  const renaming = request.kind === 'rename'
  const [draft, setDraft] = useState(renaming ? request.folder.name : '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const composing = useRef(false)
  const state = useSyncExternalStore(fn => share.state.subscribe(fn), () => share.state.getSnapshot())
  const workspaceId = renaming ? request.folder.workspaceId : request.workspaceId
  const name = draft.trim()
  const duplicate = name !== '' && foldersOf(state.folders, workspaceId)
    .some(folder => folder.name === name && (!renaming || folder.id !== request.folder.id))
  const tooLong = name.length > FOLDER_NAME_MAX_LENGTH
  const blocked = pending || name === '' || duplicate || tooLong || (renaming && name === request.folder.name)
  const close = useCallback((): void => {
    if (!pending) share.settleDialog()
  }, [pending, share])
  const confirm = useCallback((): void => {
    if (blocked) return
    setPending(true)
    setError(null)
    const change = renaming
      ? share.rename(request.folder.id, name)
      : share.create(request, name)
    change.then(() => {
      setPending(false)
      share.settleDialog()
    }).catch((reason: unknown) => {
      setPending(false)
      setError(failureText(share, reason, name))
    })
  }, [blocked, name, renaming, request, share])
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={renaming ? t('folder.rename.title') : t('folder.new')}
      {...renaming ? {} : { description: t('folder.create.desc') }}
      footer={(
        <>
          <Button variant="outline" disabled={pending} onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={blocked} onClick={confirm}>
            {renaming ? t('folder.rename') : t('folder.create')}
          </Button>
        </>
      )}
    >
      <input
        className={css.renameInput}
        value={draft}
        aria-label={t('folder.field')}
        data-modal-autofocus
        disabled={pending}
        onFocus={(e) => { e.target.select() }}
        onChange={(e) => { setDraft(e.target.value); setError(null) }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing.current) {
            e.preventDefault()
            confirm()
          }
        }}
      />
      {duplicate && <div className={css.renameError} role="alert">{t('folder.duplicate', { name })}</div>}
      {tooLong && <div className={css.renameError} role="alert">{t('folder.tooLong', { n: FOLDER_NAME_MAX_LENGTH })}</div>}
      {error !== null && <div className={css.renameError} role="alert">{error}</div>}
    </Modal>
  )
}

/** Delete confirmation; the folder's Sessions stay in the Workspace. */
function DeleteFolder({ folder, share }: { folder: WorkspaceFolder; share: FolderBrowserShare }) {
  const { t } = share
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = useCallback((): void => {
    if (!pending) share.settleDialog()
  }, [pending, share])
  const confirm = useCallback((): void => {
    if (pending) return
    setPending(true)
    setError(null)
    share.remove(folder.id).then(() => {
      setPending(false)
      share.settleDialog()
    }).catch((reason: unknown) => {
      setPending(false)
      setError(failureText(share, reason, folder.name))
    })
  }, [folder, pending, share])
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      tone="warning"
      title={t('folder.delete')}
      description={t('folder.delete.desc', { name: folder.name })}
      footer={(
        <>
          <Button variant="outline" disabled={pending} onClick={close}>{t('cancel')}</Button>
          <Button variant="outline" className={css.deleteAction} disabled={pending} onClick={confirm}>
            {t('folder.delete')}
          </Button>
        </>
      )}
    >
      {error !== null && <div className={css.renameError} role="alert">{error}</div>}
    </Modal>
  )
}
