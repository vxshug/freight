import { extractYuntuServices as extractFreightServices } from '../yuntu'
import { extractDingliServices } from '../dingli'
import { extractLanjunServices } from '../lanjun'
import type { FreightService, GenericFreightRule } from '../freight-types'

export interface PreviewRow {
  row_number: number
  [key: string]: string | number
}

export interface PreviewSheet {
  name: string
  rowCount: number
  columnCount: number
  rows: PreviewRow[]
}

export interface ParsedWorkbookResult {
  sheets: PreviewSheet[]
  rules: GenericFreightRule[]
  rateServices: FreightService[]
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    const cell = value as Record<string, unknown>
    if (cell.result !== undefined && cell.result !== null) return cellText(cell.result)
    if (typeof cell.text === 'string') return cell.text
    if (Array.isArray(cell.richText)) {
      return cell.richText.map((item) => cellText((item as Record<string, unknown>).text)).join('')
    }
    if (cell.formula !== undefined) return `=${String(cell.formula)}`
    if (cell.error !== undefined) return String(cell.error)
  }
  return String(value)
}

function normalizeHeader(value: unknown): string {
  return cellText(value).trim().toLowerCase().replace(/[\s()（）_\-/]/g, '')
}

function findColumn(headers: string[], aliases: string[]): number {
  const normalizedAliases = aliases.map(normalizeHeader)
  return headers.findIndex((header) => normalizedAliases.includes(header))
}

function readOptionalNumber(row: PreviewRow, column: number): number | undefined {
  const value = String(row[`column_${column}`] ?? '').trim().replace(/,/g, '')
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function detectFreightRules(rows: PreviewRow[], columnCount: number): GenericFreightRule[] {
  const headers = Array.from({ length: columnCount }, (_, index) =>
    normalizeHeader(rows[0]?.[`column_${index + 1}`]),
  )

  // Rule detection is optional: an arbitrary workbook remains previewable even if
  // it does not contain the columns used by the calculator.
  const regionColumn = findColumn(headers, ['region', '地区', '区域', '目的地', '国家', '国家地区']) + 1
  const firstWeightColumn = findColumn(headers, ['first_weight', '首重', '首重kg', '首重重量']) + 1
  const firstPriceColumn = findColumn(headers, ['first_price', '首费', '首重价格', '首重运费']) + 1
  const additionalWeightColumn = findColumn(headers, ['additional_weight', '续重', '续重kg', '续重重量', '续重单位']) + 1
  const additionalPriceColumn = findColumn(headers, ['additional_price', '续费', '续重价格', '续重运费', '续重单价']) + 1
  if ([regionColumn, firstWeightColumn, firstPriceColumn, additionalWeightColumn, additionalPriceColumn].some((column) => column === 0)) {
    return []
  }

  const parsed: GenericFreightRule[] = []
  for (const row of rows) {
    if (row.row_number === 1) continue
    const regionName = String(row[`column_${regionColumn}`] ?? '').trim()
    if (!regionName) continue
    const firstWeight = readOptionalNumber(row, firstWeightColumn)
    const firstPrice = readOptionalNumber(row, firstPriceColumn)
    const additionalWeight = readOptionalNumber(row, additionalWeightColumn)
    const additionalPrice = readOptionalNumber(row, additionalPriceColumn)
    if (firstWeight === undefined || firstPrice === undefined || additionalWeight === undefined || additionalPrice === undefined) continue
    if (firstWeight < 0 || firstPrice < 0 || additionalWeight <= 0 || additionalPrice < 0) continue
    parsed.push({
      region: regionName,
      first_weight: firstWeight,
      first_price: firstPrice,
      additional_weight: additionalWeight,
      additional_price: additionalPrice,
    })
  }
  return parsed
}

export async function readWorkbook(file: File): Promise<ParsedWorkbookResult> {
  const XLSX = await import('@e965/xlsx')
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true })

  const previews: PreviewSheet[] = workbook.SheetNames.map((name) => {
    const worksheet = workbook.Sheets[name]
    // Some vendor workbooks format whole rows/columns (e.g. A:XFD), inflating !ref.
    // Build the preview range from actual non-empty cells to avoid huge blank tables.
    const coordinates = Object.keys(worksheet)
      .filter((address) => !address.startsWith('!'))
      .filter((address) => {
        const cell = worksheet[address]
        return cell?.f !== undefined || (cell?.v !== undefined && cell.v !== null && cell.v !== '')
      })
      .map((address) => XLSX.utils.decode_cell(address))
    const range = coordinates.length
      ? {
          s: {
            r: Math.min(...coordinates.map((coordinate) => coordinate.r)),
            c: Math.min(...coordinates.map((coordinate) => coordinate.c)),
          },
          e: {
            r: Math.max(...coordinates.map((coordinate) => coordinate.r)),
            c: Math.max(...coordinates.map((coordinate) => coordinate.c)),
          },
        }
      : null
    const rowCount = range ? range.e.r + 1 : 0
    const columnCount = range ? range.e.c + 1 : 0
    const rows: PreviewRow[] = []
    for (let rowNumber = 1; rowNumber <= rowCount; rowNumber += 1) {
      const previewRow: PreviewRow = { row_number: rowNumber }
      for (let column = 1; column <= columnCount; column += 1) {
        const address = XLSX.utils.encode_cell({ r: rowNumber - 1, c: column - 1 })
        const cell = worksheet[address]
        const value = cell?.w ?? cell?.v
        previewRow[`column_${column}`] = cellText(value ?? (cell?.f ? `=${cell.f}` : ''))
      }
      rows.push(previewRow)
    }
    return { name, rowCount, columnCount, rows }
  })

  const firstSheet = previews[0]
  return {
    sheets: previews,
    rules: firstSheet ? detectFreightRules(firstSheet.rows, firstSheet.columnCount) : [],
    rateServices: [
      ...extractFreightServices(previews),
      ...extractDingliServices(previews),
      ...extractLanjunServices(previews),
    ],
  }
}
