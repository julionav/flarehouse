import type * as Html from 'effect/ui/html/Html'
import { Select } from 'effect/ui/kit/Select'
import { CheckIcon, ChevronDownIcon } from './icons.ts'

export interface SelectOption<V extends string> {
  readonly value: V
  readonly label: string
}

export const StyledSelect = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key: string
    readonly ariaLabel: string
    readonly open: boolean
    readonly value: V
    readonly items: ReadonlyArray<SelectOption<V>>
    readonly disabled?: boolean
    readonly triggerClass?: string
    readonly itemClass?: string
    readonly onPick: (value: V) => M
    readonly onOpenChange: (open: boolean) => M
  },
) =>
  Select(h, {
    key: options.key,
    props: {
      open: options.open,
      value: options.value,
      items: options.items,
      disabled: options.disabled,
    },
    onEmit: {
      Picked: ({ value }) =>
        typeof value === 'string' && options.items.some((i) => i.value === value)
          ? options.onPick(value as V)
          : undefined,
      RequestedOpen: () => options.onOpenChange(true),
      RequestedClose: () => options.onOpenChange(false),
      Settled: () => undefined,
    },
    view: (select) =>
      h.div.class('display-contents').children(
        select
          .trigger(
            h.button.class(options.triggerClass ?? 'select-trigger').attr('aria-label', options.ariaLabel),
          )
          .children(select.value(h.span), select.icon(h.span).children(ChevronDownIcon(h, 14))),
        select.mounted
          ? select.positioner(h.div.class('select-positioner')).children(
              select.popup(h.div.class('select-popup')).children(
                options.items.map((item) =>
                  select
                    .item({
                      element: h.div.key(item.value).class(options.itemClass ?? 'select-item'),
                      value: item.value,
                    })
                    .children(
                      select.itemText(h.div).children(item.label),
                      select
                        .itemIndicator({ element: h.span, value: item.value })
                        ?.children(CheckIcon(h, 14)),
                    ),
                ),
              ),
            )
          : null,
      ),
  })
