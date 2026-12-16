/** Tmux-style key sequence that cycles the sidebar's archived filter: hide, show, only archived. */
import type { Context } from '@deepseek-ai/cordis'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ArchivedFilter } from '../tree.ts'
import { FOLDER_NS } from './service.ts'

/** Banner text: the waiting prefix with the current filter, or the filter just chosen. */
export interface KeyHint {
  readonly seq: number
  readonly pending: boolean
  readonly text: string
}

const NEXT: Record<ArchivedFilter, ArchivedFilter> = { default: 'show', show: 'only', only: 'default' }
const LABEL = { default: 'viewOptions.hideArchived', show: 'viewOptions.showArchived', only: 'viewOptions.onlyArchived' } as const
const PREFIX = 'KeyB'
const ACTION = 'KeyA'
/** How long the prefix waits for the action key, like Vim's `timeoutlen`. */
const TIMEOUT_MS = 1000
const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'])

/**
 * Cycle the archived filter with ⌃B then A on macOS. A held Control on the
 * action key is accepted, which also gets past an input method in native mode.
 * Other platforms keep Ctrl+B for the sidebar toggle, so nothing is installed there.
 * @param ctx - plugin context with the shortcut and locale services.
 * @param view - the view store instance the sidebar renders from.
 * @param hint - banner source the folder browser renders.
 */
export function installArchivedFilterShortcut(ctx: Context, view: {
  getSnapshot(): { readonly archivedFilter?: ArchivedFilter }
  readonly actions: { setArchivedFilter(filter: ArchivedFilter): void }
}, hint: SnapshotStore<KeyHint | null>): void {
  const t = ctx.locale.bind(FOLDER_NS)
  const tw = ctx.locale.bind('workspace')
  const mode = (filter: ArchivedFilter): string => tw(LABEL[filter])
  // Fork features start with the fork's Remote, like the folder menus.
  ctx.inject(['remote.workspaceFolders'], (child) => {
    const shortcuts = child.shortcuts
    if (shortcuts.platform !== 'macos') return
    child.effect(() => shortcuts.registerFixed({
      id: 'workspaceFolders.cycleArchived' as ShortcutCommandId,
      label: () => t('shortcut.cycleArchived'),
      keys: ['⌃B', 'A'],
      bindings: [{ code: PREFIX, modifiers: ['control'] }, { code: ACTION, modifiers: [] }],
      group: 'application',
    }), 'workspace-folders: archived filter row')
    let seq = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const disarm = (): void => {
      clearTimeout(timer)
      timer = undefined
      if (hint.getSnapshot()?.pending === true) hint.set(null)
    }
    child.effect(() => {
      const off = shortcuts.observeFixedInput((input) => {
        if (input.type === 'reset') {
          disarm()
          return
        }
        const { gesture, context } = input
        if (gesture.composing || gesture.defaultPrevented || MODIFIER_CODES.has(gesture.code)) return
        // tmux inside the terminal panel keeps its own prefix.
        if (context.region === 'terminal' || (context.modal !== null && context.modal !== 'sidebar')) return
        const current = view.getSnapshot().archivedFilter ?? 'default'
        const plain = !gesture.meta && !gesture.alt && !gesture.shift
        if (gesture.code === PREFIX && gesture.control && plain) {
          input.consume()
          clearTimeout(timer)
          timer = setTimeout(disarm, TIMEOUT_MS)
          // A held prefix keeps the banner it already shows.
          if (hint.getSnapshot()?.pending !== true) {
            hint.set({ seq: ++seq, pending: true, text: t('keys.pending', { mode: mode(current) }) })
          }
          return
        }
        const armed = timer !== undefined
        disarm()
        if (!armed || gesture.code !== ACTION || !plain) return
        input.consume()
        if (gesture.repeat) return
        const next = NEXT[current]
        view.actions.setArchivedFilter(next)
        hint.set({ seq: ++seq, pending: false, text: t('keys.changed', { mode: mode(next) }) })
      })
      return () => {
        off()
        clearTimeout(timer)
        timer = undefined
        hint.set(null)
      }
    }, 'workspace-folders: archived filter keys')
  })
}
