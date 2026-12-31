import { readOffice } from './office.js'
import { readPdf } from './pdf.js'

export class Unreadable extends Error {}

export function weigh(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 1024))
  if (head.includes('%PDF-')) {
    const report = readPdf(bytes)
    if (report) return report
    throw new Unreadable('This PDF is damaged, so its contents can’t be read.')
  }
  if (head.startsWith('PK')) {
    const report = readOffice(bytes)
    if (report) return report
    throw new Unreadable('This is a zip, but not a PowerPoint, Word or Excel file.')
  }
  if (head.startsWith('\xd0\xcf\x11\xe0')) {
    throw new Unreadable('This is either the old format from before 2007 (.ppt, .doc, .xls) or a password-protected file. Open it, save a copy as .pptx, .docx or .xlsx without a password, and drop that in.')
  }
  throw new Unreadable('Heft reads PDF, PowerPoint, Word and Excel files. This is something else.')
}
