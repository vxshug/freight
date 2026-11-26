import type {
  FreightCalculationInput,
  FreightQuote,
  FreightRateTier,
  FreightService,
  WeightCalculationRule,
} from './freight-types'

export type {
  FirstAdditionalPricing,
  FreightCalculationInput,
  FreightPricingModel,
  FreightProvider,
  FreightQuote,
  FreightRateTier,
  FreightService,
  WeightCalculationRule,
} from './freight-types'

// Compatibility aliases while provider-specific import code is being normalized.
export type YuntuRateBand = FreightRateTier
export type YuntuService = FreightService
export type YuntuWeightSettings = WeightCalculationRule
export type YuntuQuoteInput = FreightCalculationInput
export type YuntuQuote = FreightQuote

export interface WorkbookPreviewRow {
  row_number: number
  [key: string]: string | number
}

export interface WorkbookPreviewSheet {
  name: string
  rowCount: number
  columnCount: number
  rows: WorkbookPreviewRow[]
}

function cell(row: WorkbookPreviewRow | undefined, column: number): string {
  return String(row?.[`column_${column}`] ?? '').trim()
}

function numericValue(value: string): number | undefined {
  const normalized = value.replace(/,/g, '').trim()
  if (!normalized) return undefined
  const number = Number(normalized)
  return Number.isFinite(number) ? number : undefined
}

function parseWeightRange(value: string) {
  const normalized = value
    .replace(/[\s]/g, '')
    .replace(/[＜<]/g, '<')
    .replace(/[≤≦]/g, '<=')
    .replace(/Ｗ/gi, 'W')
  const match = normalized.match(/^(\d+(?:\.\d+)?)<W<=(\d+(?:\.\d+)?)$/i)
  if (!match) return undefined
  return { lowerWeight: Number(match[1]), upperWeight: Number(match[2]) }
}

function extractWeightPolicy(rows: WorkbookPreviewRow[], lastRateRow: number): string {
  const noteText = rows
    .filter((row) => row.row_number > lastRateRow)
    .map((row) => cell(row, 2))
    .filter(Boolean)
    .join('\n')
  const start = noteText.indexOf('一、计费重量')
  if (start < 0) return ''
  const end = noteText.indexOf('二、是否包油', start)
  return noteText.slice(start, end >= 0 ? end : undefined).trim()
}

function parseInsurance(description: string) {
  const normalized = description.replace(/\s/g, '')
  const match = normalized.match(/费率(\d+(?:\.\d+)?)%.*?最低收费(\d+(?:\.\d+)?)元/)
  if (!match) return {}
  return {
    insuranceRate: Number(match[1]) / 100,
    insuranceMinimum: Number(match[2]),
  }
}

function parseBand(row: WorkbookPreviewRow): FreightRateTier | undefined {
  const country = cell(row, 2)
  const weightRange = cell(row, 5)
  const bounds = parseWeightRange(weightRange)
  const ratePerKg = numericValue(cell(row, 8))
  const perPieceFee = numericValue(cell(row, 9))
  if (!country || !bounds || ratePerKg === undefined || perPieceFee === undefined) return undefined

  const insuranceDescription = cell(row, 10)
  const increment = numericValue(cell(row, 6))
  const minimumWeight = numericValue(cell(row, 7))
  return {
    id: `${row.row_number}-${country}-${cell(row, 4)}`,
    rowNumber: row.row_number,
    country,
    transitTime: cell(row, 3),
    zone: cell(row, 4),
    weightRange,
    ...bounds,
    ...(increment !== undefined && increment > 0 ? { weightIncrement: increment } : {}),
    ...(minimumWeight !== undefined && minimumWeight > 0 ? { minimumWeight } : {}),
    ratePerKg,
    perPieceFee,
    insuranceDescription,
    ...parseInsurance(insuranceDescription),
  }
}

export function extractYuntuServices(sheets: WorkbookPreviewSheet[]): FreightService[] {
  return sheets.flatMap((sheet) => {
    const bands: FreightRateTier[] = []
    for (const row of sheet.rows) {
      const band = parseBand(row)
      if (band) bands.push(band)
    }
    if (bands.length === 0) return []

    return [{
      id: sheet.name,
      provider: { key: 'yuntu', name: '云途' },
      name: cell(sheet.rows.find((row) => row.row_number === 2), 4) || sheet.name,
      weightPolicy: extractWeightPolicy(sheet.rows, Math.max(...bands.map((band) => band.rowNumber))),
      bands,
      feeName: '挂号费',
      pricingModel: { kind: 'per-kg-tier' },
    }]
  })
}

function clausesForCountry(policy: string, country: string): string[] {
  return policy
    .replace(/\r/g, '')
    .split(/[；;\n]+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.includes(country))
}

function noteMinimumWeight(clauses: string[]): number | undefined {
  for (const clause of clauses) {
    const match = clause.match(/(\d+(?:\.\d+)?)\s*(kg|g|克)\s*起重/i)
    if (!match) continue
    const value = Number(match[1])
    return /^(g|克)$/i.test(match[2]) ? value / 1000 : value
  }
  return undefined
}

export function getWeightCalculationRule(
  service: FreightService,
  country: string,
  bands = service.bands.filter((band) => band.country === country),
): WeightCalculationRule {
  const clauses = clausesForCountry(service.weightPolicy, country)
  // Some source notes put a condition after a semicolon without repeating the destination.
  const countryLines = service.weightPolicy.split(/\n/).filter((line) => line.includes(country))
  const countryRules = [...clauses, ...countryLines]
  const dimensionalClause = countryRules.find((clause) => /(?:长\s*[*x×]|体积重|材积重)/i.test(clause) && /\d{4,5}/.test(clause))
  const divisorMatch = (dimensionalClause ?? '').match(/(?:\/|÷)\s*(\d{4,5})/)
    ?? service.weightPolicy.match(/(?:\/|÷)\s*(\d{4,5})/)
  const thresholdClause = countryRules.find((clause) => /体积重低于实际重量|材积重低于实重/.test(clause))
  const thresholdMatch = thresholdClause?.match(/实际重量\s*(\d+(?:\.\d+)?)\s*倍/)
  const tableMinimum = bands.find((band) => band.minimumWeight !== undefined)?.minimumWeight
  const softPackageRule = countryRules.join('\n').match(/重量[≤<]=?\s*(\d+(?:\.\d+)?)\s*kg[\s\S]*?三边长之和\s*<\s*(\d+(?:\.\d+)?)\s*cm[\s\S]*?软性包装/i)

  const inferred: WeightCalculationRule = {
    volumetricDivisor: divisorMatch ? Number(divisorMatch[1]) : 8000,
    volumeWeightMode: thresholdMatch ? 'threshold' : 'max',
    ...(thresholdMatch ? { volumeThresholdMultiplier: Number(thresholdMatch[1]) } : {}),
    minimumWeight: tableMinimum ?? noteMinimumWeight(countryRules) ?? 0,
    ...(softPackageRule ? {
      actualWeightOnlyCondition: {
        maximumActualWeight: Number(softPackageRule[1]),
        maximumDimensionSum: Number(softPackageRule[2]),
      },
    } : {}),
  }
  return { ...inferred, ...service.weightSettings }
}

export const getYuntuWeightSettings = getWeightCalculationRule

function findBand(bands: FreightRateTier[], weight: number): FreightRateTier | undefined {
  return bands.find((band) => weight > band.lowerWeight - 1e-10 && weight <= band.upperWeight + 1e-10)
}

function roundUpToIncrement(weight: number, increment?: number): number {
  if (!increment || increment <= 0) return weight
  const units = Math.ceil((weight - 1e-10) / increment)
  return Number((units * increment).toFixed(6))
}

export function calculateFreightQuote(service: FreightService, input: FreightCalculationInput): FreightQuote {
  if (!Number.isFinite(input.actualWeight) || input.actualWeight <= 0) {
    throw new Error('请输入大于 0 的实际重量')
  }

  const bands = service.bands.filter((band) =>
    band.country === input.country && (!band.zone || band.zone === (input.zone ?? '')),
  )
  if (bands.length === 0) throw new Error(`报价表中没有「${input.country}」的可用规则`)

  const dimensions = [input.length, input.width, input.height]
  const hasAnyDimension = dimensions.some((value) => value !== undefined && value > 0)
  const hasAllDimensions = dimensions.every((value) => value !== undefined && value > 0)
  if (hasAnyDimension && !hasAllDimensions) {
    throw new Error('长、宽、高请全部填写，或全部留空')
  }

  const settings = getWeightCalculationRule(service, input.country, bands)
  const volumetricWeight = hasAllDimensions
    ? (input.length! * input.width! * input.height!) / settings.volumetricDivisor
    : undefined
  const isSoftPackageActualWeight = Boolean(
    settings.actualWeightOnlyCondition
      && input.softPackaging
      && hasAllDimensions
      && input.actualWeight <= settings.actualWeightOnlyCondition.maximumActualWeight
      && input.length! + input.width! + input.height! < settings.actualWeightOnlyCondition.maximumDimensionSum,
  )
  const dimensionTrigger = settings.dimensionTrigger
  const dimensionsTriggerVolumetric = hasAllDimensions && Boolean(
    (dimensionTrigger?.singleSideAbove !== undefined && Math.max(input.length!, input.width!, input.height!) > dimensionTrigger.singleSideAbove)
      || (dimensionTrigger?.dimensionSumAbove !== undefined && input.length! + input.width! + input.height! > dimensionTrigger.dimensionSumAbove),
  )
  let chargeableWeight = input.actualWeight
  if (!isSoftPackageActualWeight && volumetricWeight !== undefined) {
    if (settings.volumeWeightMode === 'max') {
      chargeableWeight = Math.max(input.actualWeight, volumetricWeight)
    } else if (settings.volumeWeightMode === 'threshold') {
      chargeableWeight = volumetricWeight >= input.actualWeight * (settings.volumeThresholdMultiplier ?? 1)
        ? volumetricWeight
        : input.actualWeight
    } else if (settings.volumeWeightMode === 'dimension-trigger') {
      chargeableWeight = dimensionsTriggerVolumetric ? Math.max(input.actualWeight, volumetricWeight) : input.actualWeight
    } else if (settings.volumeWeightMode === 'half-volume') {
      chargeableWeight = volumetricWeight > input.actualWeight ? (input.actualWeight + volumetricWeight) / 2 : input.actualWeight
    } else if (settings.volumeWeightMode === 'half-volume-above') {
      const useHalfVolume = input.actualWeight >= (settings.volumeHalfWeightThreshold ?? 0) && volumetricWeight > input.actualWeight
      chargeableWeight = useHalfVolume ? (input.actualWeight + volumetricWeight) / 2 : Math.max(input.actualWeight, volumetricWeight)
    }
  }
  chargeableWeight = Math.max(chargeableWeight, settings.minimumWeight)

  let band: FreightRateTier | undefined
  for (let attempt = 0; attempt < 4; attempt += 1) {
    band = findBand(bands, chargeableWeight)
    if (!band) {
      const maximumWeight = Math.max(...bands.map((item) => item.upperWeight))
      throw new Error(`计费重量超出报价范围（最高 ${maximumWeight} kg）`)
    }
    const minimumWeight = Math.max(settings.minimumWeight, band.minimumWeight ?? 0)
    const roundedWeight = roundUpToIncrement(Math.max(chargeableWeight, minimumWeight), band.weightIncrement)
    if (Math.abs(roundedWeight - chargeableWeight) < 1e-9) break
    chargeableWeight = roundedWeight
  }
  band = findBand(bands, chargeableWeight)
  if (!band) throw new Error('无法匹配当前重量区间，请检查计费重量规则')

  let insuranceFee = 0
  if (input.insure && band.insuranceRate !== undefined && band.insuranceMinimum !== undefined) {
    if (!input.declaredValue || input.declaredValue <= 0) {
      throw new Error('使用保价服务时请输入大于 0 的申报价值')
    }
    insuranceFee = Math.max(input.declaredValue * band.insuranceRate, band.insuranceMinimum)
  }

  const firstPricing = service.pricingModel.kind === 'first-additional' ? service.pricingModel : undefined
  const usesFirstAdditional = Boolean(firstPricing && chargeableWeight < firstPricing.thresholdWeight)
  const freight = usesFirstAdditional && firstPricing
    ? firstPricing.firstFee + Math.max(0, chargeableWeight - firstPricing.firstWeight) * firstPricing.additionalRate
    : chargeableWeight * band.ratePerKg
  const feeName = usesFirstAdditional
    ? band.feeName ?? service.feeName ?? '票 / 件费用'
    : band.feeName ?? service.feeName ?? '挂号费'
  const ticketFee = band.perPieceFee
  const additionalUnits = firstPricing
    ? Math.max(0, Math.ceil((chargeableWeight - firstPricing.firstWeight - 1e-10) / firstPricing.increment))
    : 0
  const freightFormula = usesFirstAdditional && firstPricing
    ? additionalUnits > 0
      ? `首重 ${firstPricing.firstFee} 元 + ${additionalUnits} × ${firstPricing.increment} kg × ${firstPricing.additionalRate} 元/kg`
      : `首重费用 ${firstPricing.firstFee} 元`
    : `${chargeableWeight.toFixed(3)} kg × ${band.ratePerKg} 元/kg`
  return {
    serviceName: service.name,
    country: input.country,
    zone: band.zone,
    weightRange: usesFirstAdditional && firstPricing ? firstPricing.label : band.weightRange,
    actualWeight: input.actualWeight,
    ...(volumetricWeight !== undefined ? { volumetricWeight } : {}),
    chargeableWeight,
    volumetricDivisor: settings.volumetricDivisor,
    ...(band.weightIncrement ? { weightIncrement: band.weightIncrement } : {}),
    ratePerKg: usesFirstAdditional && firstPricing ? firstPricing.additionalRate : band.ratePerKg,
    freight,
    perPieceFee: ticketFee,
    insuranceFee,
    total: freight + ticketFee + insuranceFee,
    insuranceDescription: band.insuranceDescription && band.insuranceDescription !== '/'
      ? band.insuranceDescription
      : service.insuranceDescription ?? (band.insuranceDescription === '/' ? '不支持保价服务' : '报价表未列出保价服务'),
    insuranceSupported: band.insuranceRate !== undefined,
    feeName,
    freightFormula,
    weightMethod: usesFirstAdditional && firstPricing
      ? `首重 ${firstPricing.firstWeight} kg + 续重按 ${firstPricing.increment} kg 进位`
      : isSoftPackageActualWeight
        ? '软性包装且实重及尺寸符合报价表条件，按实际重量计费'
        : settings.volumeWeightMode === 'actual'
          ? '按实际重量计费'
          : settings.volumeWeightMode === 'threshold'
            ? `体积重达到实重 ${settings.volumeThresholdMultiplier} 倍时采用体积重，否则按实重`
            : settings.volumeWeightMode === 'dimension-trigger'
              ? '尺寸达到计泡条件时，实重与体积重取大值；否则按实重'
              : settings.volumeWeightMode === 'half-volume'
                ? '泡货按（实重 + 体积重）÷ 2 计费'
                : settings.volumeWeightMode === 'half-volume-above'
                  ? `实际重量达到 ${settings.volumeHalfWeightThreshold} kg 后分一半泡`
                  : '实重与体积重取较大值，再按最低计费重和进位制计算',
  }
}

export const calculateYuntuQuote = calculateFreightQuote
