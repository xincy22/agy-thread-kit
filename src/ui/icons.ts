const SVG_NS = 'http://www.w3.org/2000/svg'

export type IconName =
  | 'fork'
  | 'splitElbow'
  | 'chevronRight'
  | 'bookmark'
  | 'bookmarkFilled'
  | 'archive'
  | 'externalLink'
  | 'more'

interface PathSpec {
  readonly tag: 'path' | 'circle' | 'polyline' | 'rect' | 'line'
  readonly attrs: Record<string, string>
}

const ICON_PATHS: Record<IconName, readonly PathSpec[]> = {
  fork: [
    { tag: 'circle', attrs: { cx: '12', cy: '18', r: '3' } },
    { tag: 'circle', attrs: { cx: '6', cy: '6', r: '3' } },
    { tag: 'circle', attrs: { cx: '18', cy: '6', r: '3' } },
    { tag: 'path', attrs: { d: 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9' } },
    { tag: 'path', attrs: { d: 'M12 12v3' } },
  ],
  splitElbow: [
    { tag: 'circle', attrs: { cx: '6', cy: '5.5', r: '2', fill: 'currentColor', stroke: 'none' } },
    { tag: 'path', attrs: { d: 'M6 7.5v5.5a5 5 0 0 0 5 5h8' } },
  ],
  chevronRight: [{ tag: 'polyline', attrs: { points: '9 6 15 12 9 18' } }],
  bookmark: [
    { tag: 'path', attrs: { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' } },
  ],
  bookmarkFilled: [
    {
      tag: 'path',
      attrs: {
        d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z',
        fill: 'currentColor',
      },
    },
  ],
  archive: [
    { tag: 'rect', attrs: { width: '20', height: '5', x: '2', y: '3', rx: '1' } },
    { tag: 'path', attrs: { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' } },
    { tag: 'path', attrs: { d: 'M10 12h4' } },
  ],
  externalLink: [
    { tag: 'path', attrs: { d: 'M15 3h6v6' } },
    { tag: 'path', attrs: { d: 'M10 14 21 3' } },
    { tag: 'path', attrs: { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' } },
  ],
  more: [
    { tag: 'circle', attrs: { cx: '6', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '18', cy: '12', r: '1.3', fill: 'currentColor', stroke: 'none' } },
  ],
}

/** 创建 14–16px 线性 SVG 图标（不使用 innerHTML）。 */
export function createIcon(doc: Document, name: IconName, size = 14): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('atk-icon')

  for (const spec of ICON_PATHS[name]) {
    const node = doc.createElementNS(SVG_NS, spec.tag)
    for (const [k, v] of Object.entries(spec.attrs)) {
      node.setAttribute(k, v)
    }
    svg.appendChild(node)
  }
  return svg
}
