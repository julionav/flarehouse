import { Option, Schema } from 'effect'
import * as AsyncResult from 'effect/reactivity/AsyncResult'
import * as Command from 'effect/ui/Command'
import * as Head from 'effect/ui/Head'
import * as Router from 'effect/ui/Router'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { makeTabs } from 'effect/ui/kit/Tabs'
import { ToastProvider } from 'effect/ui/kit/Toast'
import {
  fileDownloadUrl,
  FORMAT_META,
  formatBytes,
  formatDateTimeUtc,
  formatRelativeTime,
  hexToSriSha256,
  latestReleaseOf,
  metadataEntries,
  shortDigest,
  tagsForVersion,
  totalReleaseBytes,
} from '../domain/formatters.ts'
import { effectiveActionsForPackage } from '../domain/permissions.ts'
import { type PackageInfo, type Release, SessionInfoSchema } from '../domain/schemas.ts'
import { buildInstallSnippets, packageCoordinate } from '../domain/snippets.ts'
import { AppRoute } from '../routes.ts'
import { CopyText, RefreshPackages } from '../services/commands.ts'
import { GetPackage } from '../services/queries.ts'
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  RefreshIcon,
  ShieldCheckIcon,
  TagIcon,
  TerminalIcon,
} from './icons.ts'
import { ReleaseActions } from './ReleaseActions'
import { StyledSelect } from './kit.ts'
import { ActionBadge, ErrorPanel, FormatBadge, LoadingListSkeleton } from './ui.ts'

const PackageRoute = AppRoute.subset(['Package'])
const DetailTabSchema = Schema.Literals(['overview', 'files', 'versions'])
type DetailTab = typeof DetailTabSchema.Type
const DigestFormatSchema = Schema.Literals(['hex', 'sri'])

const DetailTabs = makeTabs({ value: DetailTabSchema })

export const PackageDetailMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: DetailTabSchema },
  SelectedVersion: { version: Schema.String },
  ToggledVersionOpen: { open: Schema.Boolean },
  SelectedDigestFormat: { format: DigestFormatSchema },
  ClickedCopy: { id: Schema.String, label: Schema.String, text: Schema.String },
  CompletedCopy: { id: Schema.String, label: Schema.String, ok: Schema.Boolean },
  ClickedRefresh: {},
  SessionExpired: {},
})

export const PackageDetailEvents = UiSchema.TaggedEnum({
  SessionExpired: {},
})

const resolveSelectedRelease = (
  pkg: PackageInfo,
  requestedVersion: string | undefined,
): Release | undefined => {
  if (requestedVersion !== undefined) {
    const exact = pkg.releases.find((r) => r.version === requestedVersion)
    if (exact !== undefined) return exact
  }
  return latestReleaseOf(pkg)
}

export const PackageDetailView = Html.component({
  name: 'PackageDetailView',
  props: Schema.Struct({
    route: PackageRoute,
    session: SessionInfoSchema,
    origin: Schema.String,
  }),
  model: Schema.Struct({
    tab: DetailTabSchema,
    versionOpen: Schema.Boolean,
    digestFormat: DigestFormatSchema,
    lastCopiedId: Schema.NullOr(Schema.String),
  }),
  message: PackageDetailMessage,
  events: PackageDetailEvents,
  queries: {
    pkg: {
      query: GetPackage,
      args: ({ props }) => ({
        actor: props.session.id,
        format: props.route.search.format,
        name: props.route.search.name,
      }),
      onChange: (result) =>
        Option.exists(AsyncResult.error(result), (err) => err._tag === 'UnauthorizedError')
          ? PackageDetailMessage.SessionExpired()
          : undefined,
    },
  },
}).make({
  init: () => ({
    tab: 'overview' as const,
    versionOpen: false,
    digestFormat: 'hex' as const,
    lastCopiedId: null,
  }),
  head: ({ props }) => [Head.title(`${props.route.search.name} (${props.route.search.format})`)],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ tab }),
    SelectedVersion: ($, { version }) =>
      $.evolve({ versionOpen: false }).run(
        Router.patchSearch(AppRoute, $.props.route, { version }).pipe(Command.asNoop),
      ),
    ToggledVersionOpen: ($, { open }) => $.evolve({ versionOpen: open }),
    SelectedDigestFormat: ($, { format }) => $.evolve({ digestFormat: format }),
    ClickedCopy: ($, { id, label, text }) =>
      $.run(
        CopyText.make({ text }).pipe(
          Command.map((ok) => PackageDetailMessage.CompletedCopy({ id, label, ok })),
        ),
      ),
    CompletedCopy: ($, { id, label, ok }) =>
      $.evolve({ lastCopiedId: ok ? id : null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `copy-${id}`,
          title: ok ? `Copied ${label}` : 'Clipboard unavailable',
          description: ok ? undefined : 'Copy the highlighted value manually.',
          type: ok ? 'success' : 'error',
        },
      }),
    ClickedRefresh: ($) => $.run(RefreshPackages.make().pipe(Command.asNoop)),
    SessionExpired: ($) => $.emit(PackageDetailEvents.SessionExpired()),
  },
  view: (h, model) => {
    const { format, name, version: requestedVersion } = h.props.route.search
    const actions = effectiveActionsForPackage(h.props.session, format, name)
    const canPublish = actions.includes('publish')

    const copyBtn = (id: string, label: string, text: string, compact = false) => {
      const copied = model.lastCopiedId === id
      return h.button
        .class(compact ? 'btn btn-ghost btn-icon-sm' : 'btn btn-sm')
        .attrs({
          type: 'button',
          'aria-label': `Copy ${label}`,
          title: `Copy ${label}`,
        })
        .on('click', PackageDetailMessage.ClickedCopy({ id, label, text }))
        .children(copied ? CheckIcon(h, 14) : CopyIcon(h, 14), compact ? null : copied ? 'Copied' : 'Copy')
    }

    const renderLoaded = (pkg: PackageInfo) => {
      const releasesNewestFirst = [...pkg.releases].reverse()
      const selected = resolveSelectedRelease(pkg, requestedVersion)
      const versionItems = releasesNewestFirst.map((rel) => {
        const tags = tagsForVersion(pkg, rel.version)
        const suffix = [tags.length > 0 ? tags.join(', ') : null, rel.yanked ? 'yanked' : null]
          .filter(Boolean)
          .join(' · ')
        return {
          value: rel.version,
          label: suffix ? `${rel.version} (${suffix})` : rel.version,
        }
      })

      const tabs: ReadonlyArray<{
        readonly value: DetailTab
        readonly label: string
        readonly count?: number
      }> = [
        { value: 'overview', label: 'Install & Overview' },
        { value: 'files', label: 'Files & Integrity', count: selected?.files.length ?? 0 },
        { value: 'versions', label: 'Versions', count: pkg.releases.length },
      ]

      const tagEntries = Object.entries(pkg.tags).sort(([a], [b]) =>
        a === 'latest' ? -1 : b === 'latest' ? 1 : a.localeCompare(b),
      )

      return h.div(
        h.div.class('detail-header').children(
          h.div(
            h.div
              .class('detail-title-row')
              .children(
                FormatBadge(h, pkg.format),
                h.h1.class('detail-name').children(pkg.name),
                copyBtn('pkg-name', 'package name', pkg.name, true),
                selected !== undefined
                  ? copyBtn('pkg-coord', 'coordinate', packageCoordinate(pkg, selected))
                  : null,
              ),
            h.div
              .class('detail-meta-row tabular')
              .children(
                h.span(`${pkg.releases.length} ${pkg.releases.length === 1 ? 'release' : 'releases'}`),
                h.span(`Updated ${formatRelativeTime(pkg.updatedAt)} (${formatDateTimeUtc(pkg.updatedAt)})`),
                ...actions.map((action) => ActionBadge(h, action)),
              ),
          ),
          h.div.class('detail-controls').children(
            selected !== undefined
              ? StyledSelect(h, {
                  key: 'version-select',
                  ariaLabel: 'Select version',
                  open: model.versionOpen,
                  value: selected.version,
                  items: versionItems,
                  triggerClass: 'select-trigger mono',
                  itemClass: 'select-item mono',
                  onPick: (version) => PackageDetailMessage.SelectedVersion({ version }),
                  onOpenChange: (open) => PackageDetailMessage.ToggledVersionOpen({ open }),
                })
              : null,
            h.button
              .class('btn btn-sm')
              .attr('type', 'button')
              .on('click', PackageDetailMessage.ClickedRefresh())
              .children(RefreshIcon(h, 14), 'Refresh'),
          ),
        ),
        actions.includes('manage') &&
          selected &&
          (format !== 'oci' || selected.files.some((f) => f.name === 'manifest'))
          ? ReleaseActions(h, {
              key: JSON.stringify([format, name, selected.version]),
              props: { format, name, version: selected.version, yanked: !!selected.yanked, tags: pkg.tags },
              onEmit: { SessionExpired: () => PackageDetailMessage.SessionExpired() },
            })
          : null,
        tagEntries.length > 0
          ? h.div
              .class('tags-strip')
              .attr('aria-label', 'Distribution tags')
              .children(
                tagEntries.map(([tag, targetVersion]) =>
                  h.button
                    .key(tag)
                    .class('tag-chip')
                    .attrs({
                      type: 'button',
                      'data-active': selected?.version === targetVersion ? 'true' : 'false',
                    })
                    .on('click', PackageDetailMessage.SelectedVersion({ version: targetVersion }))
                    .children(TagIcon(h, 13), `${tag} → ${targetVersion}`),
                ),
              )
          : null,
        selected?.yanked
          ? h.div
              .class('alert alert-warn mb-16')
              .attr('role', 'status')
              .children(
                AlertIcon(h, 17),
                h.div
                  .class('alert-body')
                  .children(
                    h.p.class('alert-title').children(`Version ${selected.version} is yanked`),
                    h.p
                      .class('alert-text')
                      .children(
                        'Immutable files remain available for existing lockfiles, but new installs should choose another version.',
                      ),
                  ),
              )
          : null,
        DetailTabs(h, {
          key: 'detail-tabs',
          props: {
            value: model.tab,
            tabs: tabs.map((t) => ({ value: t.value })),
          },
          onEmit: {
            Selected: ({ value }) => PackageDetailMessage.SelectedTab({ tab: value }),
          },
          view: (parts) =>
            parts.root(h.div).children(
              parts
                .list(h.div.class('tabs-list'))
                .children(
                  tabs.map((t) =>
                    parts
                      .tab({ element: h.button.class('tab-btn'), value: t.value })
                      .children(
                        t.label,
                        t.count !== undefined
                          ? h.span.class('tab-count tabular').children(String(t.count))
                          : null,
                      ),
                  ),
                ),
              parts.panel({ element: h.div.class('tab-panel'), value: 'overview' })?.children(
                selected === undefined
                  ? h.div
                      .class('empty-box')
                      .children(
                        h.h2.class('empty-title').children('No releases published yet'),
                        h.p.class('empty-text').children('This package record currently has no releases.'),
                      )
                  : h.div.class('detail-grid').children(
                      h.div.class('snippet-stack').children(
                        buildInstallSnippets(pkg, selected, h.props.origin, canPublish).map((snippet) =>
                          h.div
                            .key(snippet.id)
                            .class('snippet-card')
                            .children(
                              h.div
                                .class('snippet-head')
                                .children(
                                  h.span.class('snippet-title').children(TerminalIcon(h, 14), snippet.title),
                                  copyBtn(snippet.id, snippet.title, snippet.code),
                                ),
                              h.pre.class('snippet-pre').children(snippet.code),
                              snippet.note !== undefined
                                ? h.p.class('snippet-note').children(snippet.note)
                                : null,
                            ),
                        ),
                      ),
                      h.aside.class('snippet-stack').children(
                        h.div
                          .class('info-card')
                          .children(
                            h.h2.class('info-card-title').children('Release summary'),
                            h.dl
                              .class('kv-list tabular')
                              .children(
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Version'),
                                    h.dd.class('kv-val mono').children(selected.version),
                                  ),
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Protocol'),
                                    h.dd
                                      .class('kv-val')
                                      .children(
                                        `${FORMAT_META[pkg.format].label} (${FORMAT_META[pkg.format].mount})`,
                                      ),
                                  ),
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Published'),
                                    h.dd.class('kv-val').children(formatDateTimeUtc(selected.createdAt)),
                                  ),
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Publisher'),
                                    h.dd.class('kv-val mono').children(selected.publisher),
                                  ),
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Files'),
                                    h.dd
                                      .class('kv-val')
                                      .children(
                                        `${selected.files.length} · ${formatBytes(totalReleaseBytes(selected))}`,
                                      ),
                                  ),
                                h.div
                                  .class('kv-row')
                                  .children(
                                    h.dt.class('kv-key').children('Status'),
                                    h.dd
                                      .class('kv-val')
                                      .children(
                                        selected.yanked
                                          ? h.span.class('badge badge-warn').children('Yanked')
                                          : h.span.class('badge badge-green').children('Active'),
                                      ),
                                  ),
                              ),
                          ),
                        metadataEntries(selected.metadata).length > 0
                          ? h.div.class('info-card').children(
                              h.h2.class('info-card-title').children('Metadata'),
                              h.dl.class('kv-list').children(
                                metadataEntries(selected.metadata)
                                  .slice(0, 12)
                                  .map((entry) =>
                                    h.div
                                      .key(entry.key)
                                      .class('kv-row')
                                      .children(
                                        h.dt.class('kv-key').children(entry.key),
                                        h.dd.class('kv-val').children(entry.value),
                                      ),
                                  ),
                              ),
                            )
                          : null,
                      ),
                    ),
              ),
              parts.panel({ element: h.div.class('tab-panel'), value: 'files' })?.children(
                selected === undefined || selected.files.length === 0
                  ? h.div
                      .class('empty-box')
                      .children(h.h2.class('empty-title').children('No files in this release'))
                  : h.div(
                      h.div.class('files-toolbar').children(
                        h.span
                          .class('field-hint')
                          .children('All artifact blobs are content-addressed and verified with SHA-256.'),
                        h.div
                          .class('segmented')
                          .attrs({ role: 'group', 'aria-label': 'Digest format' })
                          .children(
                            h.button
                              .class('segmented-btn')
                              .attrs({
                                type: 'button',
                                'aria-pressed': model.digestFormat === 'hex' ? 'true' : 'false',
                              })
                              .on('click', PackageDetailMessage.SelectedDigestFormat({ format: 'hex' }))
                              .children('SHA-256 hex'),
                            h.button
                              .class('segmented-btn')
                              .attrs({
                                type: 'button',
                                'aria-pressed': model.digestFormat === 'sri' ? 'true' : 'false',
                              })
                              .on('click', PackageDetailMessage.SelectedDigestFormat({ format: 'sri' }))
                              .children('SRI base64'),
                          ),
                      ),
                      h.div.class('table-wrap').children(
                        h.table.class('data-table').children(
                          h.thead(
                            h.tr(
                              h.th('File'),
                              h.th('Content-Type'),
                              h.th('Size'),
                              h.th(model.digestFormat === 'sri' ? 'SRI Integrity' : 'SHA-256 Integrity'),
                              h.th('Download'),
                            ),
                          ),
                          h.tbody(
                            selected.files.map((file) => {
                              const sri = hexToSriSha256(file.sha256)
                              const digestValue = model.digestFormat === 'sri' ? sri : file.sha256
                              const digestDisplay =
                                model.digestFormat === 'sri'
                                  ? `${sri.slice(0, 19)}…${sri.slice(-4)}`
                                  : shortDigest(file.sha256)
                              return h.tr.key(file.name).children(
                                h.td.class('mono').children(file.name),
                                h.td.class('mono').children(file.contentType),
                                h.td.class('tabular').children(formatBytes(file.size)),
                                h.td(
                                  h.div
                                    .class('digest-cell')
                                    .children(
                                      ShieldCheckIcon(h, 14),
                                      h.span
                                        .class('digest-code')
                                        .attr('title', `sha256:${file.sha256}\n${sri}`)
                                        .children(digestDisplay),
                                      copyBtn(
                                        `sha-${model.digestFormat}-${file.name}`,
                                        model.digestFormat === 'sri' ? 'SRI integrity' : 'SHA-256 hex',
                                        digestValue,
                                        true,
                                      ),
                                    ),
                                ),
                                h.td(
                                  h.a
                                    .class('btn btn-sm')
                                    .attrs({
                                      href: fileDownloadUrl(
                                        pkg.format,
                                        pkg.name,
                                        selected.version,
                                        file.name,
                                      ),
                                      download: file.name,
                                    })
                                    .children(DownloadIcon(h, 14), 'Download'),
                                ),
                              )
                            }),
                          ),
                        ),
                      ),
                    ),
              ),
              parts.panel({ element: h.div.class('tab-panel'), value: 'versions' })?.children(
                h.div.class('table-wrap').children(
                  h.table.class('data-table tabular').children(
                    h.thead(
                      h.tr(
                        h.th('Version'),
                        h.th('Tags & Status'),
                        h.th('Files'),
                        h.th('Size'),
                        h.th('Publisher'),
                        h.th('Published'),
                        h.th('Inspect'),
                      ),
                    ),
                    h.tbody(
                      releasesNewestFirst.map((rel) => {
                        const relTags = tagsForVersion(pkg, rel.version)
                        const isSelected = selected?.version === rel.version
                        return h.tr.key(rel.version).children(
                          h.td.class('mono').children(rel.version),
                          h.td(
                            h.div.class('grants-list').children(
                              relTags.map((tag) =>
                                h.span.key(tag).class('badge badge-accent mono').children(tag),
                              ),
                              rel.yanked ? h.span.class('badge badge-warn').children('yanked') : null,
                              relTags.length === 0 && !rel.yanked
                                ? h.span.class('badge').children('release')
                                : null,
                            ),
                          ),
                          h.td(String(rel.files.length)),
                          h.td(formatBytes(totalReleaseBytes(rel))),
                          h.td.class('mono').children(rel.publisher),
                          h.td
                            .attr('title', formatDateTimeUtc(rel.createdAt))
                            .children(formatRelativeTime(rel.createdAt)),
                          h.td(
                            h.button
                              .class(isSelected ? 'btn btn-primary btn-sm' : 'btn btn-sm')
                              .attr('type', 'button')
                              .on('click', PackageDetailMessage.SelectedVersion({ version: rel.version }))
                              .children(isSelected ? 'Selected' : 'View'),
                          ),
                        )
                      }),
                    ),
                  ),
                ),
              ),
            ),
        }),
      )
    }

    return h.section(
      h.nav
        .class('breadcrumb')
        .attr('aria-label', 'Breadcrumb')
        .children(
          h.a.attr('href', AppRoute.Packages.href()).children('Packages'),
          ChevronRightIcon(h, 13),
          h.a
            .attr('href', AppRoute.Packages.href({ search: { format } }))
            .children(FORMAT_META[format].label),
          ChevronRightIcon(h, 13),
          h.span.class('mono').children(name),
        ),
      AsyncResult.match(h.queries.pkg, {
        onInitial: () => LoadingListSkeleton(h, 3),
        onFailure: ({ cause }) => {
          const err = AsyncResult.error(h.queries.pkg)
          const tag = Option.isSome(err) ? err.value._tag : 'ApiError'
          const msg = Option.isSome(err) ? err.value.message : String(cause)
          const title =
            tag === 'NotFoundError'
              ? 'Package not found'
              : tag === 'ForbiddenError'
                ? 'Access denied'
                : 'Could not load package'
          return h.div(
            ErrorPanel(h, {
              title,
              message: msg,
              onRetry:
                tag === 'NotFoundError' || tag === 'ForbiddenError'
                  ? undefined
                  : PackageDetailMessage.ClickedRefresh(),
            }),
            h.div
              .class('mt-16')
              .children(h.a.class('btn').attr('href', AppRoute.Packages.href()).children('Back to packages')),
          )
        },
        onSuccess: ({ value }) => renderLoaded(value),
      }),
    )
  },
})
