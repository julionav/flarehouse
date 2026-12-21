import { Schema } from 'effect'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { Dialog } from 'effect/ui/kit/Dialog'
import { CloseIcon } from './icons.ts'

export const ShortcutsDialogMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
})

export const ShortcutsDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
})

const SHORTCUTS: ReadonlyArray<{
  readonly keys: ReadonlyArray<string>
  readonly label: string
}> = [
  { keys: ['/'], label: 'Focus package search' },
  { keys: ['g', 'p'], label: 'Go to Packages' },
  { keys: ['g', 't'], label: 'Go to Tokens / Session' },
  { keys: ['?'], label: 'Open keyboard shortcuts' },
  { keys: ['Esc'], label: 'Close open dialog or clear search' },
]

export const ShortcutsDialog = Html.component({
  name: 'ShortcutsDialog',
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Null,
  message: ShortcutsDialogMessage,
  events: ShortcutsDialogEvents,
}).make({
  init: () => null,
  update: {
    RequestedClose: ($) => $.emit(ShortcutsDialogEvents.Closed()),
  },
  view: (h) =>
    Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => ShortcutsDialogMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('display-contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dialog-backdrop')),
            dialog.viewport(h.div.class('dialog-viewport')).children(
              dialog.popup(h.div.class('dialog-popup dialog-popup-sm')).children(
                h.div
                  .class('dialog-header')
                  .children(
                    h.div(
                      dialog.title(h.h2.class('dialog-title')).children('Keyboard shortcuts'),
                      dialog
                        .description(h.p.class('dialog-desc'))
                        .children('Navigate Flarehouse quickly without leaving the keyboard.'),
                    ),
                    dialog
                      .close(h.button.class('btn btn-ghost btn-icon-sm').attr('aria-label', 'Close'))
                      .children(CloseIcon(h, 16)),
                  ),
                h.ul.class('shortcut-list').children(
                  SHORTCUTS.map((item) =>
                    h.li
                      .key(item.label)
                      .class('shortcut-row')
                      .children(
                        h.span(item.label),
                        h.span
                          .class('shortcut-keys')
                          .children(item.keys.map((key) => h.kbd.key(key).class('kbd').children(key))),
                      ),
                  ),
                ),
              ),
            ),
          ),
        ),
    }),
})
