/**
 * 轻量安全 Markdown DOM 渲染器（零 innerHTML、零外部依赖）。
 * 专用于分支继承历史中 AI 历史回复的结构化展示，自动适配原生与 Obsidian Prism 样式令牌。
 */

export interface RenderMarkdownOptions {
  readonly onNavigateConversation?: (conversationId: string) => void
  readonly onCopyText?: (text: string, kind: 'code' | 'path') => void
  readonly copyLabel?: string
  readonly copiedLabel?: string
}

function appendInlineMarkdown(
  doc: Document,
  parent: Node,
  text: string,
  opts: RenderMarkdownOptions,
): void {
  // 依次匹配：行内代码、链接、粗体、删除线、斜体
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)))
    }

    if (match[1]) {
      const code = doc.createElement('code')
      code.className = 'atk-md-inline-code'
      code.textContent = match[1].slice(1, -1)
      parent.appendChild(code)
    } else if (match[2]) {
      const label = match[3] || ''
      const href = match[4] || ''
      appendMarkdownLink(doc, parent, label, href, opts)
    } else if (match[5] || match[7]) {
      const strong = doc.createElement('strong')
      appendInlineMarkdown(doc, strong, match[6] ?? match[8] ?? '', opts)
      parent.appendChild(strong)
    } else if (match[9]) {
      const del = doc.createElement('del')
      appendInlineMarkdown(doc, del, match[10] ?? '', opts)
      parent.appendChild(del)
    } else if (match[11]) {
      const em = doc.createElement('em')
      appendInlineMarkdown(doc, em, match[12] ?? '', opts)
      parent.appendChild(em)
    }

    lastIndex = tokenRe.lastIndex
  }

  if (lastIndex < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(lastIndex)))
  }
}

function appendMarkdownLink(
  doc: Document,
  parent: Node,
  label: string,
  href: string,
  opts: RenderMarkdownOptions,
): void {
  const lower = href.toLowerCase()
  if (lower.startsWith('conversation://')) {
    const cid = href.slice('conversation://'.length).trim()
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'atk-md-conv-link'
    btn.textContent = label
    btn.title = cid
    btn.addEventListener('click', (evt) => {
      evt.stopPropagation()
      if (cid) opts.onNavigateConversation?.(cid)
    })
    parent.appendChild(btn)
    return
  }

  if (lower.startsWith('file://')) {
    const pill = doc.createElement('button')
    pill.type = 'button'
    pill.className = 'atk-md-file-pill'
    pill.textContent = label
    const displayPath = href.replace(/^file:\/\/\/?/i, '')
    pill.title = displayPath
    pill.addEventListener('click', (evt) => {
      evt.stopPropagation()
      opts.onCopyText?.(displayPath, 'path')
    })
    parent.appendChild(pill)
    return
  }

  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    const a = doc.createElement('a')
    a.className = 'atk-md-link'
    a.href = href
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    a.textContent = label
    parent.appendChild(a)
    return
  }

  parent.appendChild(doc.createTextNode(label))
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false
  const cells = splitTableRow(trimmed)
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()))
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((c) => c.trim())
}

function isBlockStarter(line: string, nextLine: string | undefined): boolean {
  const t = line.trim()
  if (!t) return true
  if (/^```/.test(t)) return true
  if (/^#{1,6}\s+/.test(t)) return true
  if (/^([-*_])\1{2,}\s*$/.test(t)) return true
  if (/^>\s?/.test(t)) return true
  if (/^[-*+]\s+/.test(t)) return true
  if (/^\d+[.)]\s+/.test(t)) return true
  if (t.includes('|') && nextLine !== undefined && isTableSeparatorLine(nextLine)) return true
  return false
}

export function renderMarkdownToFragment(
  doc: Document,
  markdown: string,
  opts: RenderMarkdownOptions = {},
): DocumentFragment {
  const frag = doc.createDocumentFragment()
  if (!markdown || !markdown.trim()) return frag

  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // 1. 围栏代码块
    const fenceMatch = /^```([^\s`]*)/.exec(trimmed)
    if (fenceMatch) {
      const lang = fenceMatch[1] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1

      const wrap = doc.createElement('div')
      wrap.className = 'atk-md-code-block'
      const header = doc.createElement('div')
      header.className = 'atk-md-code-header'
      const langEl = doc.createElement('span')
      langEl.className = 'atk-md-code-lang'
      langEl.textContent = lang || 'text'
      header.appendChild(langEl)

      const codeText = codeLines.join('\n')
      if (opts.onCopyText) {
        const copyBtn = doc.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'atk-md-code-copy'
        copyBtn.textContent = opts.copyLabel || 'Copy'
        copyBtn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          opts.onCopyText?.(codeText, 'code')
          const orig = copyBtn.textContent
          copyBtn.textContent = opts.copiedLabel || 'Copied'
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = orig
          }, 1400)
        })
        header.appendChild(copyBtn)
      }

      const pre = doc.createElement('pre')
      pre.className = 'atk-md-pre'
      const code = doc.createElement('code')
      code.textContent = codeText
      pre.appendChild(code)

      wrap.append(header, pre)
      frag.appendChild(wrap)
      continue
    }

    // 2. 分割线
    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
      const hr = doc.createElement('hr')
      hr.className = 'atk-md-hr'
      frag.appendChild(hr)
      i += 1
      continue
    }

    // 3. 标题
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length)
      const h = doc.createElement(`h${level}`)
      h.className = `atk-md-h atk-md-h${level}`
      appendInlineMarkdown(doc, h, headingMatch[2].trim(), opts)
      frag.appendChild(h)
      i += 1
      continue
    }

    // 4. GFM 表格
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = splitTableRow(trimmed)
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]))
        i += 1
      }

      const tableWrap = doc.createElement('div')
      tableWrap.className = 'atk-md-table-wrap'
      const table = doc.createElement('table')
      table.className = 'atk-md-table'
      const thead = doc.createElement('thead')
      const headTr = doc.createElement('tr')
      for (const cell of headerCells) {
        const th = doc.createElement('th')
        appendInlineMarkdown(doc, th, cell, opts)
        headTr.appendChild(th)
      }
      thead.appendChild(headTr)
      table.appendChild(thead)

      if (bodyRows.length > 0) {
        const tbody = doc.createElement('tbody')
        for (const row of bodyRows) {
          const tr = doc.createElement('tr')
          for (let c = 0; c < headerCells.length; c++) {
            const td = doc.createElement('td')
            appendInlineMarkdown(doc, td, row[c] ?? '', opts)
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        }
        table.appendChild(tbody)
      }
      tableWrap.appendChild(table)
      frag.appendChild(tableWrap)
      continue
    }

    // 5. 引用块
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      const bq = doc.createElement('blockquote')
      bq.className = 'atk-md-quote'
      bq.appendChild(renderMarkdownToFragment(doc, quoteLines.join('\n'), opts))
      frag.appendChild(bq)
      continue
    }

    // 6. 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const ul = doc.createElement('ul')
      ul.className = 'atk-md-list'
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const li = doc.createElement('li')
        appendInlineMarkdown(doc, li, lines[i].trim().replace(/^[-*+]\s+/, ''), opts)
        ul.appendChild(li)
        i += 1
      }
      frag.appendChild(ul)
      continue
    }

    // 7. 有序列表
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const ol = doc.createElement('ol')
      ol.className = 'atk-md-list'
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        const li = doc.createElement('li')
        appendInlineMarkdown(doc, li, lines[i].trim().replace(/^\d+[.)]\s+/, ''), opts)
        ol.appendChild(li)
        i += 1
      }
      frag.appendChild(ol)
      continue
    }

    // 8. 普通段落（合并连续非块起始行）
    const paraLines: string[] = [line.trim()]
    i += 1
    while (i < lines.length && !isBlockStarter(lines[i], lines[i + 1])) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    const p = doc.createElement('p')
    p.className = 'atk-md-p'
    for (let k = 0; k < paraLines.length; k++) {
      if (k > 0) p.appendChild(doc.createElement('br'))
      appendInlineMarkdown(doc, p, paraLines[k], opts)
    }
    frag.appendChild(p)
  }

  return frag
}
