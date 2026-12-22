import type * as Html from 'effect/ui/html/Html'
import type { Action, Format, Grant, ThemeMode } from '../domain/schemas.ts'
import { FORMAT_META } from '../domain/formatters.ts'
import { AlertIcon, MonitorIcon, MoonIcon, RefreshIcon, SunIcon } from './icons.ts'

// If you modify Flarehouse, point this at your own source. AGPL-3.0 requires offering it to network users.
const SOURCE_URL = 'https://github.com/julionav/flarehouse'

export const SourceLink = <M>(h: Html.H<M>, className: string) =>
  h.a
    .class(className)
    .attrs({ href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer' })
    .children('Source code')

export const FormatBadge = <M>(h: Html.H<M>, format: Format | '*') =>
  h.span
    .class('format-badge')
    .attr('data-format', format)
    .children(format === '*' ? 'all formats' : FORMAT_META[format].label)

export const ActionBadge = <M>(h: Html.H<M>, action: Action) => {
  const tone = action === 'manage' ? 'badge-warn' : action === 'publish' ? 'badge-accent' : 'badge-green'
  return h.span.class(`badge ${tone}`).children(action)
}

export const GrantChip = <M>(h: Html.H<M>, grant: Grant) =>
  h.span
    .class('grant-chip')
    .children(
      FormatBadge(h, grant.format),
      h.span.class('grant-pattern').children(grant.pattern),
      h.span.class('grant-actions').children(grant.actions.map((action) => ActionBadge(h, action))),
    )

export const ErrorPanel = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string
    readonly message: string
    readonly onRetry?: M
    readonly retryLabel?: string
  },
) =>
  h.div
    .class('alert alert-danger')
    .attr('role', 'alert')
    .children(
      AlertIcon(h, 18),
      h.div
        .class('alert-body')
        .children(
          h.p.class('alert-title').children(options.title),
          h.p.class('alert-text').children(options.message),
        ),
      options.onRetry !== undefined
        ? h.button
            .class('btn btn-sm')
            .attr('type', 'button')
            .on('click', options.onRetry)
            .children(RefreshIcon(h, 14), options.retryLabel ?? 'Retry')
        : null,
    )

export const LoadingListSkeleton = <M>(h: Html.H<M>, rows: number = 4) =>
  h.div
    .class('pkg-list')
    .attrs({ 'aria-busy': 'true', 'aria-label': 'Loading content' })
    .children(
      Array.from({ length: rows }, (_, i) =>
        h.div
          .key(`skel-${i}`)
          .class('pkg-row')
          .children(
            h.div
              .class('pkg-row-main')
              .children(h.div.class('skeleton skel-title'), h.div.class('skeleton skel-sub')),
            h.div.class('skeleton skel-meta'),
          ),
      ),
    )

export const nextThemeMode = (current: ThemeMode): ThemeMode =>
  current === 'system' ? 'light' : current === 'light' ? 'dark' : 'system'

export const themeModeLabel = (mode: ThemeMode): string =>
  mode === 'system' ? 'Theme: System' : mode === 'light' ? 'Theme: Light' : 'Theme: Dark'

export const ThemeButton = <M>(
  h: Html.H<M>,
  options: {
    readonly mode: ThemeMode
    readonly onCycle: M
    readonly compact?: boolean
  },
) => {
  const icon =
    options.mode === 'light' ? SunIcon(h, 15) : options.mode === 'dark' ? MoonIcon(h, 15) : MonitorIcon(h, 15)
  const label = themeModeLabel(options.mode)
  return h.button
    .class(options.compact ? 'btn btn-ghost btn-icon' : 'btn btn-ghost btn-sm')
    .attrs({ type: 'button', 'aria-label': `${label}. Click to switch.`, title: label })
    .on('click', options.onCycle)
    .children(icon, options.compact ? null : h.span.children(options.mode))
}
