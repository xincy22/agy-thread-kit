const SVG_NS = 'http://www.w3.org/2000/svg'

export type IconName =
  | 'fork'
  | 'splitElbow'
  | 'chevronRight'
  | 'bookmark'
  | 'bookmarkFilled'
  | 'edit'
  | 'unlink'
  | 'archive'
  | 'expandAll'
  | 'collapseAll'
  | 'arrowUpLeft'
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
  edit: [
    { tag: 'path', attrs: { d: 'M12 20h9' } },
    { tag: 'path', attrs: { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' } },
  ],
  unlink: [
    { tag: 'path', attrs: { d: 'm18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71' } },
    { tag: 'path', attrs: { d: 'm5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71' } },
    { tag: 'line', attrs: { x1: '8', y1: '2', x2: '8', y2: '5' } },
    { tag: 'line', attrs: { x1: '2', y1: '8', x2: '5', y2: '8' } },
    { tag: 'line', attrs: { x1: '16', y1: '19', x2: '16', y2: '22' } },
    { tag: 'line', attrs: { x1: '19', y1: '16', x2: '22', y2: '16' } },
  ],
  archive: [
    { tag: 'rect', attrs: { width: '20', height: '5', x: '2', y: '3', rx: '1' } },
    { tag: 'path', attrs: { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' } },
    { tag: 'path', attrs: { d: 'M10 12h4' } },
  ],
  expandAll: [
    { tag: 'path', attrs: { d: 'm7 15 5 5 5-5' } },
    { tag: 'path', attrs: { d: 'm7 9 5-5 5 5' } },
  ],
  collapseAll: [
    { tag: 'path', attrs: { d: 'm7 20 5-5 5 5' } },
    { tag: 'path', attrs: { d: 'm7 4 5 5 5-5' } },
  ],
  arrowUpLeft: [
    { tag: 'path', attrs: { d: 'M9 14 4 9l5-5' } },
    { tag: 'path', attrs: { d: 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11' } },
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
