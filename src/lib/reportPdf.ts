import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib'
import type { Company } from './company'
import { cellText, isNumeric, totalText, type ReportBlock } from './reportFormat'

/** Letter, landscape (most report tables are wide). */
const W = 792
const H = 612
const M = 36
const INK = rgb(0.1, 0.12, 0.16)
const GREY = rgb(0.4, 0.43, 0.48)
const LINE = rgb(0.82, 0.84, 0.87)

/** The standard PDF fonts only know Western characters: swap or drop the others. */
function safe(s: string) {
  return s
    .replace(/[→]/g, '->')
    .replace(/[−]/g, '-')
    .replace(/[✓]/g, 'x')
    .replace(/[^\x20-\x7E -ÿ–—‘’“”•…€]/g, '')
}

function fit(text: string, font: PDFFont, size: number, width: number) {
  let t = safe(text)
  if (font.widthOfTextAtSize(t, size) <= width) return t
  while (t.length > 1 && font.widthOfTextAtSize(`${t}…`, size) > width) t = t.slice(0, -1)
  return `${t}…`
}

function wrap(text: string, font: PDFFont, size: number, width: number) {
  const out: string[] = []
  let line = ''
  for (const word of safe(text).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(next, size) > width && line) {
      out.push(line)
      line = word
    } else line = next
  }
  if (line) out.push(line)
  return out
}

async function embed(pdf: PDFDocument, dataUrl: string | null | undefined): Promise<PDFImage | null> {
  if (!dataUrl) return null
  try {
    if (dataUrl.startsWith('data:image/png')) return await pdf.embedPng(dataUrl)
    if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) return await pdf.embedJpg(dataUrl)
  } catch {
    return null
  }
  return null
}

/** A custom report as a PDF: letterhead, title and period, then each block's summary, tables and notes. Nothing is stored. */
export async function buildReportPdf(o: { title: string; period: string; printedBy: string; company: Company; blocks: ReportBlock[] }) {
  const pdf = await PDFDocument.create()
  pdf.setTitle(safe(o.title))
  const f = await pdf.embedFont(StandardFonts.Helvetica)
  const b = await pdf.embedFont(StandardFonts.HelveticaBold)
  const logo = await embed(pdf, o.company.logo)
  let page: PDFPage = pdf.addPage([W, H])
  let y = H - M

  const newPage = () => {
    page = pdf.addPage([W, H])
    y = H - M
  }
  const need = (h: number) => {
    if (y - h < M + 16) newPage()
  }
  const text = (s: string, x: number, size: number, font = f, color = INK) => page.drawText(safe(s), { x, y, size, font, color })

  // Letterhead
  let x = M
  if (logo) {
    const s = Math.min(110 / logo.width, 40 / logo.height, 1)
    page.drawImage(logo, { x: M, y: y - logo.height * s, width: logo.width * s, height: logo.height * s })
    x = M + logo.width * s + 12
  }
  y -= 12
  text(o.company.name, x, 12, b)
  const contact = [o.company.address.replace(/\n/g, ', '), o.company.phone, o.company.email, o.company.website].filter(Boolean).join(' · ')
  if (contact) {
    y -= 12
    text(fit(contact, f, 8, W - x - M), x, 8, f, GREY)
  }
  y = Math.min(y, H - M - 44) - 18
  text(o.title, M, 18, b)
  y -= 16
  text(`${o.period} · printed by ${o.printedBy}`, M, 9, f, GREY)
  y -= 10
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: LINE })
  y -= 18

  for (const block of o.blocks) {
    need(40)
    text(block.title, M, 13, b)
    y -= 15
    if (block.denied) {
      text('You do not have access to this part.', M, 9, f, GREY)
      y -= 18
      continue
    }
    if (block.summary?.length) {
      const items = block.summary.map((s) => `${s.label}: ${cellText(s.value, s.type)}`)
      for (const line of wrap(items.join('   ·   '), f, 9, W - 2 * M)) {
        need(12)
        text(line, M, 9)
        y -= 12
      }
      y -= 4
    }
    for (const t of block.tables ?? []) {
      need(34)
      text(t.title, M, 10, b)
      y -= 13
      if (!t.rows.length) {
        text(t.empty, M, 9, f, GREY)
        y -= 16
        continue
      }
      // Column widths: wider for text, narrower for numbers.
      const weights = t.columns.map((c) => (isNumeric(c.type) ? 1 : c.type === 'date' ? 1.2 : 2))
      const sum = weights.reduce((a, c) => a + c, 0)
      const widths = weights.map((w) => ((W - 2 * M) * w) / sum)
      const drawRow = (cells: string[], font: PDFFont, color = INK) => {
        need(13)
        let cx = M
        cells.forEach((c, i) => {
          const w = widths[i] - 6
          const s = fit(c, font, 8, w)
          const right = isNumeric(t.columns[i]?.type ?? 'text')
          page.drawText(s, { x: right ? cx + w - font.widthOfTextAtSize(s, 8) : cx, y, size: 8, font, color })
          cx += widths[i]
        })
        y -= 12
      }
      const header = () => {
        drawRow(t.columns.map((c) => c.label), b, GREY)
        page.drawLine({ start: { x: M, y: y + 9 }, end: { x: W - M, y: y + 9 }, thickness: 0.5, color: LINE })
      }
      header()
      for (const r of t.rows) {
        if (y - 13 < M + 16) {
          newPage()
          header()
        }
        drawRow(r.map((v, i) => cellText(v, t.columns[i]?.type ?? 'text')), f)
      }
      if (t.total) {
        page.drawLine({ start: { x: M, y: y + 9 }, end: { x: W - M, y: y + 9 }, thickness: 0.5, color: LINE })
        drawRow(t.columns.map((_, i) => (t.total?.[i] == null && i > 0 ? '' : totalText(t, i))), b)
      }
      y -= 6
    }
    for (const x of block.texts ?? []) {
      need(30)
      for (const line of wrap(x.title, b, 10, W - 2 * M)) {
        need(13)
        text(line, M, 10, b)
        y -= 13
      }
      for (const item of x.items) {
        need(24)
        text(item.label, M + 8, 8, b, GREY)
        y -= 11
        for (const para of item.text.split(/\n+/)) {
          for (const line of wrap(para, f, 9, W - 2 * M - 8)) {
            need(12)
            text(line, M + 8, 9)
            y -= 12
          }
        }
        y -= 3
      }
      y -= 6
    }
    for (const n of block.notes ?? []) {
      for (const line of wrap(n, f, 8, W - 2 * M)) {
        need(11)
        text(line, M, 8, f, GREY)
        y -= 11
      }
    }
    y -= 12
  }

  const pages = pdf.getPages()
  pages.forEach((p, i) => p.drawText(`${safe(o.title)} · page ${i + 1} of ${pages.length}`, { x: M, y: M - 14, size: 7, font: f, color: GREY }))
  return pdf.save()
}
