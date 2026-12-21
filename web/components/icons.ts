import logo from '../../assets/icon.svg?no-inline'
import type * as Html from 'effect/ui/html/Html'

const svgBase = (size: number) => ({
  width: String(size),
  height: String(size),
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.75',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true' as const,
})

export const FlarehouseMark = <M>(h: Html.H<M>, size: number = 28) =>
  h.img.class('flarehouse-mark').attrs({ src: logo, width: String(size), height: String(size), alt: '' })

export const PackageIcon = <M>(h: Html.H<M>, size: number = 16) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M12 2.5L20.5 7.25V16.75L12 21.5L3.5 16.75V7.25L12 2.5Z'),
      h.path.attr('d', 'M12 12L20.5 7.25'),
      h.path.attr('d', 'M12 12V21.5'),
      h.path.attr('d', 'M12 12L3.5 7.25'),
    )

export const KeyIcon = <M>(h: Html.H<M>, size: number = 16) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.circle.attrs({ cx: '7.5', cy: '15.5', r: '4.5' }),
      h.path.attr('d', 'M11 12L21 2'),
      h.path.attr('d', 'M17 6L20 9'),
      h.path.attr('d', 'M14.5 8.5L17 11'),
    )

export const SearchIcon = <M>(h: Html.H<M>, size: number = 16) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(h.circle.attrs({ cx: '11', cy: '11', r: '7' }), h.path.attr('d', 'M20 20L16.2 16.2'))

export const CopyIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.rect.attrs({ x: '9', y: '9', width: '11', height: '11', rx: '2' }),
      h.path.attr('d', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'),
    )

export const CheckIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M5 12.5L9.5 17L19 7.5'))

export const DownloadIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M12 3V15'),
      h.path.attr('d', 'M7 10.5L12 15.5L17 10.5'),
      h.path.attr('d', 'M4 19H20'),
    )

export const ShieldCheckIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M12 2.5L19 5.5V11.5C19 16.3 15.9 20.1 12 21.5C8.1 20.1 5 16.3 5 11.5V5.5L12 2.5Z'),
      h.path.attr('d', 'M9 12L11 14L15.5 9.5'),
    )

export const TerminalIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(h.path.attr('d', 'M5 7L10 12L5 17'), h.path.attr('d', 'M12 17H19'))

export const SunIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.circle.attrs({ cx: '12', cy: '12', r: '4' }),
      h.path.attr(
        'd',
        'M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93',
      ),
    )

export const MoonIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(h.path.attr('d', 'M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5A8.5 8.5 0 1 0 20.5 14.5Z'))

export const MonitorIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.rect.attrs({ x: '3', y: '4', width: '18', height: '12', rx: '2' }),
      h.path.attr('d', 'M8 20H16M12 16V20'),
    )

export const LogOutIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'),
      h.path.attr('d', 'M16 17L21 12L16 7'),
      h.path.attr('d', 'M21 12H9'),
    )

export const PlusIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M12 5V19M5 12H19'))

export const TrashIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M3 6H21'),
      h.path.attr('d', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2'),
      h.path.attr('d', 'M6 6L7 20a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14'),
    )

export const RefreshIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(h.path.attr('d', 'M20 12A8 8 0 1 1 17.6 6.3'), h.path.attr('d', 'M20 4V9H15'))

export const ChevronDownIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M6 9L12 15L18 9'))

export const ChevronRightIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M9 6L15 12L9 18'))

export const AlertIcon = <M>(h: Html.H<M>, size: number = 16) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.circle.attrs({ cx: '12', cy: '12', r: '9' }),
      h.path.attr('d', 'M12 8V12.5'),
      h.path.attr('d', 'M12 16H12.01'),
    )

export const EyeIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M2.5 12S6 5.5 12 5.5S21.5 12 21.5 12S18 18.5 12 18.5S2.5 12 2.5 12Z'),
      h.circle.attrs({ cx: '12', cy: '12', r: '3' }),
    )

export const EyeOffIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M3 3L21 21'),
      h.path.attr('d', 'M10.6 10.6A3 3 0 0 0 13.4 13.4'),
      h.path.attr('d', 'M9.9 5.2A10 10 0 0 1 12 5.5C18 5.5 21.5 12 21.5 12A17 17 0 0 1 18.4 16.1'),
      h.path.attr('d', 'M6.3 6.3C3.9 8.1 2.5 12 2.5 12S6 18.5 12 18.5C13.6 18.5 15 18.1 16.3 17.5'),
    )

export const LockIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.rect.attrs({ x: '5', y: '11', width: '14', height: '10', rx: '2' }),
      h.path.attr('d', 'M8 11V7A4 4 0 0 1 16 7V11'),
    )

export const TagIcon = <M>(h: Html.H<M>, size: number = 14) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.path.attr('d', 'M12 2H2V12L11.3 21.3A2 2 0 0 0 14.1 21.3L21.3 14.1A2 2 0 0 0 21.3 11.3L12 2Z'),
      h.circle.attrs({ cx: '7', cy: '7', r: '1.2', fill: 'currentColor', stroke: 'none' }),
    )

export const CloseIcon = <M>(h: Html.H<M>, size: number = 16) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M6 6L18 18M18 6L6 18'))

export const KeyboardIcon = <M>(h: Html.H<M>, size: number = 15) =>
  h.svg
    .class('icon')
    .attrs(svgBase(size))
    .children(
      h.rect.attrs({ x: '2', y: '5', width: '20', height: '14', rx: '2' }),
      h.path.attr('d', 'M6 9H6.01M10 9H10.01M14 9H14.01M18 9H18.01M7 13H7.01M17 13H17.01M8 15H16'),
    )

export const MenuIcon = <M>(h: Html.H<M>, size: number = 18) =>
  h.svg.class('icon').attrs(svgBase(size)).children(h.path.attr('d', 'M4 7H20M4 12H20M4 17H20'))
