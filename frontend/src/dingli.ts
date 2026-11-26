import type { WorkbookPreviewRow, WorkbookPreviewSheet } from './yuntu'
import type { FreightRateTier, FreightService, WeightCalculationRule } from './freight-types'

function text(row: WorkbookPreviewRow | undefined, column: number): string {
  return String(row?.[`column_${column}`] ?? '').trim()
}

function number(value: string): number | undefined {
  if (!value) return undefined
  const parsed = Number(value.replace(/,/g, '').trim())
  return Number.isFinite(parsed) ? parsed : undefined
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[\s（）()]/g, '')
}

function findHeader(row: WorkbookPreviewRow, predicate: (value: string) => boolean, columnCount: number): number | undefined {
  for (let column = 1; column <= columnCount; column += 1) {
    if (predicate(normalized(text(row, column)))) return column
  }
  return undefined
}

function parseWeightRange(value: string): { lowerWeight: number; upperWeight: number } | undefined {
  const normalizedValue = value.replace(/,/g, '').replace(/[–—~至]/g, '-').replace(/\s/g, '')
  const numbers = [...normalizedValue.matchAll(/\d+(?:\.\d+)?/g)].map((match) => Number(match[0]))
  if (numbers.length >= 2 && /[-]/.test(normalizedValue)) {
    return { lowerWeight: numbers[0], upperWeight: numbers[1] }
  }
  if (numbers.length === 1 && /kg/i.test(normalizedValue)) {
    return { lowerWeight: 0, upperWeight: numbers[0] }
  }
  return undefined
}

function canonicalCountry(value: string): string {
  const country = value.trim()
  if (country === '澳洲') return '澳大利亚'
  if (country === '捷克共和国') return '捷克'
  return country
}

function serviceCountry(sheet: WorkbookPreviewSheet, title: string): string {
  const combined = `${sheet.name} ${title}`
  if (/澳洲|澳大利亚/.test(combined)) return '澳大利亚'
  return ''
}

function noteText(rows: WorkbookPreviewRow[], lastRateRow: number, columnCount: number): string {
  return rows
    .filter((row) => row.row_number > lastRateRow)
    .map((row) => Array.from({ length: columnCount }, (_, index) => text(row, index + 1)).filter(Boolean).join(' '))
    .filter((row) => /重量|材积|体积重|计泡|计费|起重/.test(row))
    .join('\n')
}

function minimumWeightFromNotes(policy: string): number | undefined {
  const unitMatch = policy.match(/(?:首重|起重|最低(?:计费)?重)\s*(\d+(?:\.\d+)?)\s*(kg|公斤|g|克)/i)
  if (unitMatch) {
    const value = Number(unitMatch[1])
    return /^(g|克)$/i.test(unitMatch[2]) ? value / 1000 : value
  }
  const boundMatch = policy.match(/(\d+(?:\.\d+)?)\s*kg\s*[≤<]/i)
  return boundMatch ? Number(boundMatch[1]) : undefined
}

function maxWeightFromNotes(policy: string): number | undefined {
  const matches = [
    ...policy.matchAll(/单票(?:限重|不超过)\s*(\d+(?:\.\d+)?)\s*(?:kg|公斤)/ig),
    ...policy.matchAll(/\bW\s*[≤<]=?\s*(\d+(?:\.\d+)?)\s*(?:kg|公斤)/ig),
    ...policy.matchAll(/重量\s*[≤<]=?\s*(\d+(?:\.\d+)?)\s*(?:kg|公斤)/ig),
  ].map((match) => Number(match[1]))
  return matches.length ? Math.min(...matches) : undefined
}

function extractWeightSettings(policy: string, firstBandMinimum: number): Partial<WeightCalculationRule> {
  const divisor = policy.match(/(?:长\s*[*x×]\s*宽\s*[*x×]\s*高|材积(?:重)?|体积重)[^\n]{0,80}?(?:\/|÷)\s*(\d{4,5})/i)
    ?? policy.match(/(?:\/|÷)\s*(\d{4,5})/)
  const threshold = policy.match(/(?:实际重量|实重)\s*[≥>=]+\s*(\d+(?:\.\d+)?)\s*[:：]\s*1/i)
  const dimensionTrigger = policy.match(/单边超过\s*(\d+(?:\.\d+)?)\s*cm[^\n]*?(?:三边之和|长\s*\+\s*宽\s*\+\s*高)超过\s*(\d+(?:\.\d+)?)\s*cm/i)
  let volumeWeightMode: WeightCalculationRule['volumeWeightMode'] = 'actual'
  if (dimensionTrigger) volumeWeightMode = 'dimension-trigger'
  else if (threshold) volumeWeightMode = 'threshold'
  else if (/实重(?:量)?(?:和|与)?[^\n]{0,12}(?:材积重|体积重)[^\n]{0,12}(?:取大|较大|最大)|实际重量和体积重量相比.*取较大/.test(policy)) volumeWeightMode = 'max'

  return {
    volumetricDivisor: divisor ? Number(divisor[1]) : 8000,
    volumeWeightMode,
    ...(threshold ? { volumeThresholdMultiplier: Number(threshold[1]) } : {}),
    ...(dimensionTrigger ? {
      dimensionTrigger: {
        singleSideAbove: Number(dimensionTrigger[1]),
        dimensionSumAbove: Number(dimensionTrigger[2]),
      },
    } : {}),
    minimumWeight: minimumWeightFromNotes(policy) ?? firstBandMinimum,
  }
}

function insuranceText(policy: string): string {
  const insuranceNote = policy.split('\n').find((line) => /保险服务|保险/.test(line))
  if (insuranceNote && /暂不提供|不提供/.test(insuranceNote)) return '暂不提供保险服务'
  return '报价表未列出保价服务'
}

function extractService(sheet: WorkbookPreviewSheet): FreightService | undefined {
  const titleRow = sheet.rows.find((row) => row.row_number === 1)
  const title = text(titleRow, 1) || sheet.name
  const headers = sheet.rows.find((row) => row.row_number >= 2 && row.row_number <= 4 && Array.from({ length: sheet.columnCount }, (_, index) => text(row, index + 1)).some((value) => /kg|公斤价|单价|运费/.test(normalized(value))) && Array.from({ length: sheet.columnCount }, (_, index) => text(row, index + 1)).some((value) => /挂号费|处理费/.test(normalized(value))))
  if (!headers) return undefined

  const countryColumn = findHeader(headers, (value) => /国家(?:名)?$/.test(value), sheet.columnCount)
  const weightColumn = findHeader(headers, (value) => value.includes('重量') && !value.includes('限制'), sheet.columnCount)
  const maxWeightColumn = findHeader(headers, (value) => value.includes('限重'), sheet.columnCount)
  const rateColumn = findHeader(headers, (value) => /(?:rmb|cny)\/?kg/.test(value) || /公斤价|单价|运费\/?kg|运费.*(?:rmb|cny).*kg/.test(value), sheet.columnCount)
  const feeColumn = findHeader(headers, (value) => /挂号费|处理费/.test(value), sheet.columnCount)
  const transitColumn = findHeader(headers, (value) => value.includes('时效'), sheet.columnCount)
  if (!rateColumn || !feeColumn || (!weightColumn && !maxWeightColumn)) return undefined

  const feeHeader = text(headers, feeColumn)
  const feeName = /处理费/.test(feeHeader) ? '处理费' : '挂号费'
  let fallbackCountry = serviceCountry(sheet, title)
  let currentCountry = fallbackCountry
  const bands: FreightRateTier[] = []
  let lastRateRow = headers.row_number

  for (const row of sheet.rows) {
    if (row.row_number <= headers.row_number) continue
    const ratePerKg = number(text(row, rateColumn))
    const perPieceFee = number(text(row, feeColumn))
    const weightText = text(row, weightColumn ?? maxWeightColumn!)
    const bounds = parseWeightRange(weightText)
    const countryValue = countryColumn ? canonicalCountry(text(row, countryColumn)) : fallbackCountry
    if (countryValue) currentCountry = countryValue
    const country = countryValue || currentCountry
    if (!country || !bounds || ratePerKg === undefined || perPieceFee === undefined || bounds.upperWeight <= bounds.lowerWeight) continue

    bands.push({
      id: `dingli-${sheet.name}-${row.row_number}`,
      rowNumber: row.row_number,
      country,
      transitTime: transitColumn ? text(row, transitColumn) : '',
      zone: '',
      weightRange: weightText,
      ...bounds,
      ratePerKg,
      perPieceFee,
      insuranceDescription: '',
    })
    lastRateRow = Math.max(lastRateRow, row.row_number)
  }

  if (bands.length === 0) return undefined
  const policy = noteText(sheet.rows, lastRateRow, sheet.columnCount)
  const cap = maxWeightFromNotes(policy)
  const cappedBands = bands
    .filter((band) => cap === undefined || band.lowerWeight < cap)
    .map((band) => ({
      ...band,
      upperWeight: cap === undefined ? band.upperWeight : Math.min(band.upperWeight, cap),
      weightRange: cap !== undefined && cap < band.upperWeight
        ? `${band.lowerWeight}–${cap} kg（渠道限重）`
        : band.weightRange,
    }))
    .filter((band) => band.upperWeight > band.lowerWeight)
  if (cappedBands.length === 0) return undefined

  const settings = extractWeightSettings(policy, cappedBands[0].lowerWeight)
  const allNotes = sheet.rows.map((row) => Array.from({ length: sheet.columnCount }, (_, index) => text(row, index + 1)).filter(Boolean).join(' ')).join('\n')
  const insuranceDescription = insuranceText(allNotes)
  for (const band of cappedBands) band.insuranceDescription = insuranceDescription

  return {
    id: `dingli-${sheet.name}`,
    provider: { key: 'dingli', name: '鼎力通' },
    name: title,
    weightPolicy: policy || '报价表未注明额外计费重量规则。',
    bands: cappedBands,
    feeName,
    insuranceDescription,
    weightSettings: settings,
    pricingModel: { kind: 'per-kg-tier' },
  }
}

export function extractDingliServices(sheets: WorkbookPreviewSheet[]): FreightService[] {
  return sheets.flatMap((sheet) => {
    const service = extractService(sheet)
    return service ? [service] : []
  })
}
