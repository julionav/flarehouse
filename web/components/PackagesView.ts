import { Option, Schema } from 'effect'
import * as AsyncResult from 'effect/reactivity/AsyncResult'
import * as Command from 'effect/ui/Command'
import * as Head from 'effect/ui/Head'
import * as Router from 'effect/ui/Router'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import * as HtmlCommand from 'effect/ui/html/HtmlCommand'
import * as HtmlSubscription from 'effect/ui/html/HtmlSubscription'
import { ToastProvider } from 'effect/ui/kit/Toast'
import { formats } from '../../src/contract.ts'
import {
  FORMAT_META,
  formatBytes,
  formatDateTimeUtc,
  formatRelativeTime,
  latestReleaseOf,
  totalReleaseBytes,
} from '../domain/formatters.ts'
import {
  type FormatFilter,
  FormatFilterSchema,
  type PackageInfo,
  type PackageSort,
  PackageSortSchema,
  SessionInfoSchema,
} from '../domain/schemas.ts'
import { buildEmptyRegistryGuide } from '../domain/snippets.ts'
import { AppRoute } from '../routes.ts'
import { CopyText, RefreshPackages } from '../services/commands.ts'
import { ListPackages } from '../services/queries.ts'
import {
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  PackageIcon,
  RefreshIcon,
  SearchIcon,
} from './icons.ts'
import { StyledSelect } from './kit.ts'
import { ErrorPanel, FormatBadge, LoadingListSkeleton } from './ui.ts'

const PackagesRoute = AppRoute.subset(['Packages'])

const SORT_ITEMS: ReadonlyArray<{ readonly value: PackageSort; readonly label: string }> = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'releases', label: 'Most releases' },
]

const SearchInputRef = Html.ref('PackageSearchInput', 'input')

export const PackagesMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { q: Schema.String },
  SelectedFormat: { format: FormatFilterSchema },
  SelectedSort: { sort: PackageSortSchema },
  ToggledSortOpen: { open: Schema.Boolean },
  ClickedResetFilters: {},
  ClickedRefresh: {},
  ClickedCopyExample: { id: Schema.String, text: Schema.String },
  CompletedCopyExample: { id: Schema.String, ok: Schema.Boolean },
  PressedFocusSearch: {},
  CompletedFocusSearch: {},
  SessionExpired: {},
})

export const PackagesEvents = UiSchema.TaggedEnum({
  SessionExpired: {},
})

const filterAndSortPackages = (
  packages: ReadonlyArray<PackageInfo>,
  query: string,
  format: FormatFilter,
  sort: PackageSort,
): ReadonlyArray<PackageInfo> => {
  const needle = query.trim().toLowerCase()
  const filtered = packages.filter((pkg) => {
    if (format !== 'all' && pkg.format !== format) return false
    if (needle.length === 0) return true
    if (pkg.name.toLowerCase().includes(needle)) return true
    if (pkg.format.toLowerCase().includes(needle)) return true
    if (Object.keys(pkg.tags).some((tag) => tag.toLowerCase().includes(needle))) return true
    if (pkg.releases.some((rel) => rel.version.toLowerCase().includes(needle))) return true
    return false
  })

  return [...filtered].sort((a, b) => {
    if (sort === 'name') {
      const byName = a.name.localeCompare(b.name)
      return byName !== 0 ? byName : a.format.localeCompare(b.format)
    }
    if (sort === 'releases') {
      const byCount = b.releases.length - a.releases.length
      return byCount !== 0 ? byCount : b.updatedAt.localeCompare(a.updatedAt)
    }
    const byDate = b.updatedAt.localeCompare(a.updatedAt)
    return byDate !== 0 ? byDate : a.name.localeCompare(b.name)
  })
}

export const PackagesView = Html.component({
  name: 'PackagesView',
  props: Schema.Struct({
    route: PackagesRoute,
    session: SessionInfoSchema,
    origin: Schema.String,
  }),
  model: Schema.Struct({
    sortOpen: Schema.Boolean,
    copiedGuideId: Schema.NullOr(Schema.String),
  }),
  message: PackagesMessage,
  events: PackagesEvents,
  queries: {
    packages: {
      query: ListPackages,
      args: ({ props }) => ({ actor: props.session.id }),
      onChange: (result) =>
        Option.exists(AsyncResult.error(result), (err) => err._tag === 'UnauthorizedError')
          ? PackagesMessage.SessionExpired()
          : undefined,
    },
  },
}).make({
  init: () => ({ sortOpen: false, copiedGuideId: null }),
  head: () => [Head.title('Packages')],
  subscriptions: () => [
    HtmlSubscription.keySequences([{ key: '/', message: PackagesMessage.PressedFocusSearch() }]),
  ],
  update: {
    UpdatedQuery: ($, { q }) =>
      $.run(
        Router.patchSearch(AppRoute, $.props.route, {
          q: q.length > 0 ? q : undefined,
        }).pipe(Command.asNoop),
      ),
    SelectedFormat: ($, { format }) =>
      $.run(Router.patchSearch(AppRoute, $.props.route, { format }).pipe(Command.asNoop)),
    SelectedSort: ($, { sort }) =>
      $.evolve({ sortOpen: false }).run(
        Router.patchSearch(AppRoute, $.props.route, { sort }).pipe(Command.asNoop),
      ),
    ToggledSortOpen: ($, { open }) => $.evolve({ sortOpen: open }),
    ClickedResetFilters: ($) =>
      $.run(
        Router.patchSearch(AppRoute, $.props.route, {
          q: undefined,
          format: 'all',
          sort: 'updated',
        }).pipe(Command.asNoop),
      ),
    ClickedRefresh: ($) => $.run(RefreshPackages.make().pipe(Command.asNoop)),
    ClickedCopyExample: ($, { id, text }) =>
      $.run(
        CopyText.make({ text }).pipe(Command.map((ok) => PackagesMessage.CompletedCopyExample({ id, ok }))),
      ),
    CompletedCopyExample: ($, { id, ok }) =>
      $.evolve({ copiedGuideId: ok ? id : null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `guide-${id}`,
          title: ok ? 'Copied publish command' : 'Clipboard unavailable',
          type: ok ? 'success' : 'error',
        },
      }),
    PressedFocusSearch: ($) =>
      $.run(HtmlCommand.focus(SearchInputRef, () => PackagesMessage.CompletedFocusSearch())),
    CompletedFocusSearch: ($) => $.model,
    SessionExpired: ($) => $.emit(PackagesEvents.SessionExpired()),
  },
  view: (h, model) => {
    const query = h.props.route.search.q ?? ''
    const formatFilter = h.props.route.search.format
    const sort = h.props.route.search.sort
    const hasFilters = query.trim().length > 0 || formatFilter !== 'all'

    const renderPackageRow = (pkg: PackageInfo) => {
      const latest = latestReleaseOf(pkg)
      const latestSize = latest !== undefined ? totalReleaseBytes(latest) : 0
      const latestFileCount = latest !== undefined ? latest.files.length : 0
      const allYanked = pkg.releases.length > 0 && pkg.releases.every((r) => r.yanked === true)

      return h.a
        .key(`${pkg.format}/${pkg.name}`)
        .class('pkg-row')
        .attr(
          'href',
          AppRoute.Package.href({
            search: {
              format: pkg.format,
              name: pkg.name,
              version: latest?.version,
            },
          }),
        )
        .children(
          h.div.class('pkg-row-main').children(
            h.div.class('pkg-row-top').children(
              FormatBadge(h, pkg.format),
              h.span.class('pkg-name').children(pkg.name),
              latest !== undefined
                ? h.span
                    .class('pkg-version tabular')
                    .attr('title', latest.version)
                    .children(
                      latest.version.startsWith('sha256:')
                        ? latest.version.slice(0, 19) + '…'
                        : /^\d/.test(latest.version) && pkg.format !== 'generic'
                          ? 'v' + latest.version
                          : latest.version,
                    )
                : null,
              allYanked ? h.span.class('badge badge-warn').children('yanked') : null,
            ),
            h.div
              .class('pkg-row-meta tabular')
              .children(
                h.span(`${pkg.releases.length} ${pkg.releases.length === 1 ? 'release' : 'releases'}`),
                latest !== undefined
                  ? h.span(
                      `${latestFileCount} ${latestFileCount === 1 ? 'file' : 'files'} · ${formatBytes(latestSize)}`,
                    )
                  : null,
                Object.keys(pkg.tags).length > 0
                  ? h.span(`tags: ${Object.keys(pkg.tags).slice(0, 3).join(', ')}`)
                  : null,
              ),
          ),
          h.div
            .class('pkg-row-right tabular')
            .children(
              h.span
                .attr('title', formatDateTimeUtc(pkg.updatedAt))
                .children(`Updated ${formatRelativeTime(pkg.updatedAt)}`),
              ChevronRightIcon(h, 15),
            ),
        )
    }

    const renderLoaded = (packages: ReadonlyArray<PackageInfo>, waiting: boolean) => {
      const countsByFormat = new Map<string, number>()
      let totalReleases = 0
      let totalFiles = 0
      for (const pkg of packages) {
        countsByFormat.set(pkg.format, (countsByFormat.get(pkg.format) ?? 0) + 1)
        totalReleases += pkg.releases.length
        for (const rel of pkg.releases) {
          totalFiles += rel.files.length
        }
      }
      const visible = filterAndSortPackages(packages, query, formatFilter, sort)

      return h.div.attr('aria-busy', waiting ? 'true' : 'false').children(
        h.div
          .class('stats-strip tabular')
          .children(
            h.div
              .class('stat-card')
              .children(
                h.div.class('stat-label').children('Packages'),
                h.div.class('stat-value').children(String(packages.length)),
              ),
            h.div
              .class('stat-card')
              .children(
                h.div.class('stat-label').children('Releases'),
                h.div.class('stat-value').children(String(totalReleases)),
              ),
            h.div
              .class('stat-card')
              .children(
                h.div.class('stat-label').children('Artifact files'),
                h.div.class('stat-value').children(String(totalFiles)),
              ),
            h.div
              .class('stat-card')
              .children(
                h.div.class('stat-label').children('Active formats'),
                h.div.class('stat-value').children(String(countsByFormat.size)),
              ),
          ),
        packages.length === 0
          ? h.section.class('empty-box').children(
              h.div.class('empty-icon').children(PackageIcon(h, 22)),
              h.h2.class('empty-title').children('Your registry is ready for its first package'),
              h.p
                .class('empty-text')
                .children(
                  h.props.session.owner
                    ? 'No artifacts have been published yet. Publish from any supported client using one of the endpoints below.'
                    : 'No readable packages match your token grants yet. Once a package within your scope is published, it will appear here.',
                ),
              h.div.class('guide-grid').children(
                buildEmptyRegistryGuide(h.props.origin).map((item) => {
                  const copied = model.copiedGuideId === item.format
                  return h.div
                    .key(item.format)
                    .class('guide-card')
                    .children(
                      h.div.class('guide-card-head').children(
                        h.div
                          .class('guide-card-id')
                          .children(
                            FormatBadge(h, item.format),
                            h.span.class('guide-endpoint').children(item.endpoint),
                          ),
                        h.button
                          .class('btn btn-ghost btn-icon-sm')
                          .attrs({
                            type: 'button',
                            'aria-label': `Copy ${FORMAT_META[item.format].label} publish command`,
                          })
                          .on(
                            'click',
                            PackagesMessage.ClickedCopyExample({
                              id: item.format,
                              text: item.example,
                            }),
                          )
                          .children(copied ? CheckIcon(h, 13) : CopyIcon(h, 13)),
                      ),
                      h.pre.class('guide-code').children(item.example),
                    )
                }),
              ),
            )
          : h.div(
              h.div.class('toolbar').children(
                h.div.class('toolbar-row').children(
                  h.div.class('input-wrap search-box').children(
                    h.span.class('input-icon-left').children(SearchIcon(h, 15)),
                    h.input
                      .ref(SearchInputRef)
                      .class('input input-has-left input-has-right')
                      .attrs({
                        type: 'search',
                        'aria-label': 'Search packages',
                        placeholder: 'Search packages, versions or tags… (/)',
                      })
                      .value(query)
                      .on('input', ({ value }) => PackagesMessage.UpdatedQuery({ q: value }))
                      .on('keydown', ({ key }) =>
                        key === 'Escape' && query.length > 0
                          ? PackagesMessage.UpdatedQuery({ q: '' })
                          : undefined,
                      ),
                    query.length > 0
                      ? h.div.class('input-action-right').children(
                          h.button
                            .class('btn btn-ghost btn-icon-sm')
                            .attrs({ type: 'button', 'aria-label': 'Clear search' })
                            .on('click', PackagesMessage.UpdatedQuery({ q: '' }))
                            .children(CloseIcon(h, 14)),
                        )
                      : null,
                  ),
                  StyledSelect(h, {
                    key: 'package-sort',
                    ariaLabel: 'Sort packages',
                    open: model.sortOpen,
                    value: sort,
                    items: SORT_ITEMS,
                    onPick: (nextSort) => PackagesMessage.SelectedSort({ sort: nextSort }),
                    onOpenChange: (open) => PackagesMessage.ToggledSortOpen({ open }),
                  }),
                ),
                h.div.class('filter-row').children(
                  h.div
                    .class('filter-pills')
                    .attrs({ role: 'group', 'aria-label': 'Filter by format' })
                    .children(
                      h.button
                        .key('all')
                        .class('filter-pill')
                        .attrs({
                          type: 'button',
                          'aria-pressed': formatFilter === 'all' ? 'true' : 'false',
                        })
                        .on('click', PackagesMessage.SelectedFormat({ format: 'all' }))
                        .children('All', h.span.class('filter-pill-count').children(String(packages.length))),
                      formats.map((fmt) => {
                        const count = countsByFormat.get(fmt) ?? 0
                        return h.button
                          .key(fmt)
                          .class(count === 0 ? 'filter-pill filter-pill-empty' : 'filter-pill')
                          .attrs({
                            type: 'button',
                            'aria-pressed': formatFilter === fmt ? 'true' : 'false',
                          })
                          .on('click', PackagesMessage.SelectedFormat({ format: fmt }))
                          .children(
                            FORMAT_META[fmt].label,
                            h.span.class('filter-pill-count').children(String(count)),
                          )
                      }),
                    ),
                  hasFilters
                    ? h.span
                        .class('result-count tabular')
                        .children(`Showing ${visible.length} of ${packages.length}`)
                    : null,
                ),
              ),
              visible.length === 0
                ? h.section
                    .class('empty-box')
                    .children(
                      h.div.class('empty-icon').children(SearchIcon(h, 20)),
                      h.h2.class('empty-title').children('No matching packages'),
                      h.p
                        .class('empty-text')
                        .children(
                          `No packages matched ${query.trim() ? `"${query.trim()}"` : 'the active filters'}${formatFilter !== 'all' ? ` in ${FORMAT_META[formatFilter].label}` : ''}.`,
                        ),
                      hasFilters
                        ? h.div
                            .class('empty-actions')
                            .children(
                              h.button
                                .class('btn')
                                .attr('type', 'button')
                                .on('click', PackagesMessage.ClickedResetFilters())
                                .children('Reset filters'),
                            )
                        : null,
                    )
                : h.div
                    .class('pkg-list')
                    .attr('aria-label', 'Packages')
                    .children(visible.map(renderPackageRow)),
            ),
      )
    }

    return h.section(
      h.div
        .class('page-head')
        .children(
          h.div(
            h.h1.class('page-title').children('Packages'),
            h.p
              .class('page-subtitle')
              .children(
                h.props.session.owner
                  ? 'Private artifacts across npm, Cargo, PyPI, OCI, Maven, NuGet, Go, and Generic endpoints.'
                  : 'Showing packages permitted by your active access token.',
              ),
          ),
          h.div
            .class('page-actions')
            .children(
              h.button
                .class('btn btn-sm')
                .attr('type', 'button')
                .on('click', PackagesMessage.ClickedRefresh())
                .children(RefreshIcon(h, 14), 'Refresh'),
            ),
        ),
      AsyncResult.match(h.queries.packages, {
        onInitial: () => LoadingListSkeleton(h, 5),
        onFailure: ({ cause }) => {
          const err = AsyncResult.error(h.queries.packages)
          const msg = Option.isSome(err) ? err.value.message : String(cause)
          return ErrorPanel(h, {
            title: 'Could not load packages',
            message: msg,
            onRetry: PackagesMessage.ClickedRefresh(),
          })
        },
        onSuccess: ({ value, waiting }) => renderLoaded(value, waiting),
      }),
    )
  },
})
