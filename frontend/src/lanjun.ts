import type { WorkbookPreviewRow, WorkbookPreviewSheet } from './yuntu'
import type { FreightRateTier, FreightService, WeightCalculationRule } from './freight-types'

const MAX_TARIFF_WEIGHT = 100000

function cell(row: WorkbookPreviewRow | undefined, column: number): string {
  return String(row?.[`column_${column}`] ?? '').trim()
}

function number(value: string): number | undefined {
  if (!value) return undefined
  const result = Number(value.replace(/,/g, '').trim())
  return Number.isFinite(result) ? result : undefined
}

function parsePositive(value: string): number | undefined {
  const match = value.match(/\d+(?:\.\d+)?/)
  return match ? Number(match[0]) : undefined
}

function canonicalCountry(country: string): string {
  return country.trim().replace(/[、，,]/g, ' ').replace(/\s+/g, ' ')
}

function splitCountries(value: string): string[] {
  return value
    .replace(/[、，,]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((country) => country && !/^(国家|国家\/重量区域)$/.test(country))
    .map(canonicalCountry)
}

function allRowText(row: WorkbookPreviewRow, columnCount: number): string {
  return Array.from({ length: columnCount }, (_, index) => cell(row, index + 1)).filter(Boolean).join(' ')
}

function ratePolicy(rows: WorkbookPreviewRow[], columnCount: number): string {
  const relevant = rows
    .map((row) => allRowText(row, columnCount))
    .filter((value) => /重量|材积|体积|计费|分泡|最低计费/.test(value))
  return [...new Set(relevant)].join('\n')
}

function serviceInsuranceDescription(policy: string): string {
  if (/可以另外购买保险|可另外购买保险/.test(policy)) return '可另外购买保险，费率需单独询价'
  if (/暂不提供保险|不提供保险/.test(policy)) return '暂不提供保险服务'
  return '报价表未列出保价服务'
}

function serviceWeightSettings(
  policy: string,
  options: Partial<WeightCalculationRule> = {},
): Partial<WeightCalculationRule> {
  const divisor = policy.match(/(?:长\s*[*x×]\s*宽\s*[*x×]\s*高|材积|体积重)[^\n]{0,100}?(?:\/|÷)\s*(\d{4,5})/i)
    ?? policy.match(/(?:\/|÷)\s*(\d{4,5})/)
  const inferred: Partial<WeightCalculationRule> = {
    volumetricDivisor: divisor ? Number(divisor[1]) : 8000,
    volumeWeightMode: /实重(?:量)?(?:和|与)?[^\n]{0,12}(?:材积重|体积重)[^\n]{0,16}(?:取大|较大|最大)|实际重量和体积重量相比.*取较大/.test(policy)
      ? 'max'
      : 'actual',
  }
  return { ...inferred, ...options }
}

function titleBefore(sheet: WorkbookPreviewSheet, beforeRow: number): string {
  for (let rowNumber = beforeRow - 1; rowNumber >= 1; rowNumber -= 1) {
    const value = cell(sheet.rows.find((row) => row.row_number === rowNumber), 1)
    if (!value || /不接带电|提前\d+天|国家\/重量区域|渠道\s*$/.test(value)) continue
    if (/专线|空派|海派|空运专线/.test(value)) return value
  }
  return sheet.name
}

function tiersFromHeaders(header: WorkbookPreviewRow, columns: number[], firstIsRange = false) {
  return columns.flatMap((column) => {
    const label = cell(header, column)
    if (!label) return []
    if (firstIsRange && /\d+(?:\.\d+)?\s*[-–~至]\s*\d/.test(label)) {
      const values = [...label.matchAll(/\d+(?:\.\d+)?/g)].map((match) => Number(match[0]))
      return values.length >= 2 ? [{ column, floor: values[0], label, upper: values[1] }] : []
    }
    const floor = parsePositive(label)
    return floor === undefined ? [] : [{ column, floor, label }]
  })
}

function createFloorBands(
  serviceId: string,
  country: string,
  zone: string,
  tiers: Array<{ column: number; floor: number; label: string }>,
  row: WorkbookPreviewRow,
  weightIncrement?: number,
): FreightRateTier[] {
  const numericTiers = tiers.flatMap((tier) => {
    const ratePerKg = number(cell(row, tier.column))
    return ratePerKg === undefined ? [] : [{ ...tier, ratePerKg }]
  }).sort((a, b) => a.floor - b.floor)

  return numericTiers.map((tier, index) => {
    const nextFloor = numericTiers[index + 1]?.floor
    const lowerWeight = index === 0 ? 0 : tier.floor - 1e-6
    const upperWeight = nextFloor === undefined ? MAX_TARIFF_WEIGHT : nextFloor - 1e-6
    return {
      id: `${serviceId}-${row.row_number}-${country}-${zone}-${tier.column}`,
      rowNumber: row.row_number,
      country,
      transitTime: '',
      zone,
      weightRange: tier.label,
      lowerWeight,
      upperWeight,
      ...(weightIncrement ? { weightIncrement } : {}),
      ratePerKg: tier.ratePerKg,
      perPieceFee: 0,
      insuranceDescription: '报价表未列出保价服务',
    }
  })
}

function createUpperBoundBands(
  serviceId: string,
  country: string,
  zone: string,
  columns: number[],
  thresholds: number[],
  row: WorkbookPreviewRow,
): FreightRateTier[] {
  let previousUpper = 0
  return columns.flatMap((column, index) => {
    const ratePerKg = number(cell(row, column))
    const upperWeight = thresholds[index]
    if (ratePerKg === undefined || upperWeight === undefined) return []
    const band: FreightRateTier = {
      id: `${serviceId}-${row.row_number}-${country}-${zone}-${column}`,
      rowNumber: row.row_number,
      country,
      transitTime: '',
      zone,
      weightRange: `${previousUpper || 0}–${upperWeight} kg`,
      lowerWeight: index === 0 ? 0 : previousUpper - 1e-6,
      upperWeight,
      ratePerKg,
      perPieceFee: 0,
      insuranceDescription: '报价表未列出保价服务',
    }
    previousUpper = upperWeight
    return [band]
  })
}

function policyForSheet(sheet: WorkbookPreviewSheet): string {
  return ratePolicy(sheet.rows, sheet.columnCount)
}

function createService(
  id: string,
  name: string,
  bands: FreightRateTier[],
  policy: string,
  weightSettings: Partial<WeightCalculationRule>,
  options: Partial<FreightService> = {},
): FreightService {
  const insuranceDescription = serviceInsuranceDescription(policy)
  for (const band of bands) band.insuranceDescription = insuranceDescription
  return {
    id,
    provider: { key: 'lanjun', name: '澜钧' },
    name,
    bands,
    weightPolicy: policy || '报价表未注明额外计费重量规则。',
    feeName: '无固定票 / 件费',
    insuranceDescription,
    weightSettings,
    pricingModel: { kind: 'per-kg-tier' },
    ...options,
  }
}

function extractUnitedStates(sheet: WorkbookPreviewSheet): FreightService[] {
  const headers = sheet.rows.filter((row) => /国家\s*\/\s*重量区域/.test(cell(row, 1)))
  const policy = policyForSheet(sheet)
  const weightSettings = serviceWeightSettings(policy, { volumetricDivisor: 6000, volumeWeightMode: 'max', minimumWeight: 12 })

  return headers.flatMap((header) => {
    const tiers = tiersFromHeaders(header, [4, 5, 6, 7])
    const dataRows: WorkbookPreviewRow[] = []
    for (const row of sheet.rows) {
      if (row.row_number <= header.row_number) continue
      const region = cell(row, 1)
      if (/国家\s*\/\s*重量区域/.test(region)) break
      if (/美(?:西|中|东)\s*\(/.test(region) && number(cell(row, 4)) !== undefined) dataRows.push(row)
    }
    const hasUnheadedExtraTier = dataRows.length > 0 && dataRows.every((row) => number(cell(row, 8)) !== undefined)
    const rowTiers = hasUnheadedExtraTier
      ? [...tiers, { column: 8, floor: 301, label: '301KG+（表头未标注，按价格档推断）' }]
      : tiers
    const sectionTitle = titleBefore(sheet, header.row_number)
    const serviceId = `lanjun-us-${header.row_number}`
    const sectionPolicy = hasUnheadedExtraTier
      ? `${policy}\n报价说明：末列含数值费率但原表未标出对应重量档，暂按301KG+档展示，请以业务确认结果为准。`
      : policy
    const bands = dataRows.flatMap((row) => {
      const regionText = cell(row, 1)
      const zone = regionText.match(/美(?:西|中|东)\s*\([^)]*\)\s*\d+\s*[-–~至]\s*\d+/)?.[0]?.trim()
        ?? regionText.match(/美(?:西|中|东)\s*\([^)]*\)/)?.[0]?.trim()
        ?? regionText
      return createFloorBands(serviceId, '美国', zone, rowTiers, row)
    })
    if (bands.length === 0) return []
    return [createService(serviceId, sectionTitle, bands, sectionPolicy, weightSettings)]
  })
}

function createTotalPriceBands(
  serviceId: string,
  country: string,
  tariffs: Array<{ weight: number; price: number; row: WorkbookPreviewRow }>,
): FreightRateTier[] {
  return tariffs.map((tariff, index) => {
    const nextWeight = tariffs[index + 1]?.weight
    return {
      id: `${serviceId}-${tariff.row.row_number}-${tariff.weight}`,
      rowNumber: tariff.row.row_number,
      country,
      transitTime: '',
      zone: '',
      weightRange: `${tariff.weight} kg`,
      lowerWeight: index === 0 ? 0 : tariff.weight - 0.5 - 1e-6,
      upperWeight: nextWeight === undefined ? tariff.weight : nextWeight - 1e-6,
      weightIncrement: 0.5,
      ratePerKg: tariff.price / tariff.weight,
      perPieceFee: 0,
      insuranceDescription: '报价表未列出保价服务',
    }
  })
}

function extractUnitedStatesSmallParcel(sheet: WorkbookPreviewSheet): FreightService[] {
  const header = sheet.rows.find((row) => /计算标准/.test(cell(row, 1)) && /重量/.test(cell(row, 2)) && /价格/.test(cell(row, 3)))
  if (!header) return []

  const weightColumn = 2
  const priceColumn = 3
  const pricesByWeight = new Map<number, { price: number; row: WorkbookPreviewRow }>()
  for (const row of sheet.rows) {
    if (row.row_number <= header.row_number) continue
    const weight = number(cell(row, weightColumn))
    const price = number(cell(row, priceColumn))
    if (weight !== undefined && weight > 0 && price !== undefined && price >= 0) {
      // The source repeats 9, 9.5, and 10 kg with revised prices; prefer the later rows.
      pricesByWeight.set(weight, { price, row })
    } else if (pricesByWeight.size > 0 && weight === undefined && price === undefined) {
      break
    }
  }

  const tariffs = [...pricesByWeight.entries()]
    .sort(([weightA], [weightB]) => weightA - weightB)
    .map(([weight, value]) => ({ weight, ...value }))
  if (tariffs.length === 0) return []

  const serviceId = 'lanjun-us-small-parcel'
  const bands = createTotalPriceBands(serviceId, '美国', tariffs)
  const duplicateWeights = tariffs.length < sheet.rows.filter((row) =>
    row.row_number > header.row_number && number(cell(row, weightColumn)) !== undefined && number(cell(row, priceColumn)) !== undefined,
  ).length
  const policy = [
    '体积重按长×宽×高÷6000计算，实重与体积重取较大值；1 kg起计，此后按0.5 kg进位。',
    '表内价格为对应计费重量的总运费，单票单件。',
    ...(duplicateWeights ? ['原表9、9.5、10 kg有重复价格行，按后出现的价格计。'] : []),
  ].join('\n')
  const weightSettings = serviceWeightSettings(policy, {
    volumetricDivisor: 6000,
    volumeWeightMode: 'max',
    minimumWeight: 1,
  })
  const sectionTitle = cell(sheet.rows.find((row) => row.row_number === 1), 1) || '空派小包专线'
  return [createService(serviceId, `${sheet.name} · ${sectionTitle}`, bands, policy, weightSettings)]
}

function extractUnitedStatesSmallCargo(sheet: WorkbookPreviewSheet): FreightService[] {
  const header = sheet.rows.find((row) =>
    /重量/.test(cell(row, 1)) && /普货/.test(cell(row, 2)) && /带电/.test(cell(row, 3)),
  )
  if (!header) return []

  const policy = '体积重按长×宽×高÷6000计算，实重与体积重取较大值，不分泡；0.5 kg起计，此后按0.5 kg进位。报价为含税单票运费，普货与带电渠道分开计价。'
  const services: FreightService[] = []
  for (const column of [2, 3]) {
    const tariffs: Array<{ weight: number; price: number; row: WorkbookPreviewRow }> = []
    for (const row of sheet.rows) {
      if (row.row_number <= header.row_number) continue
      const weight = number(cell(row, 1))
      const price = number(cell(row, column))
      if (weight !== undefined && weight > 0 && price !== undefined && price >= 0) {
        tariffs.push({ weight, price, row })
      } else if (tariffs.length > 0 && weight === undefined) {
        break
      }
    }
    if (tariffs.length === 0) continue

    const name = cell(header, column)
    const serviceId = `lanjun-us-small-cargo-${column}`
    const bands = createTotalPriceBands(serviceId, '美国', tariffs)
    const weightSettings = serviceWeightSettings(policy, {
      volumetricDivisor: 6000,
      volumeWeightMode: 'max',
      minimumWeight: tariffs[0].weight,
    })
    services.push(createService(serviceId, name, bands, policy, weightSettings))
  }
  return services
}

function extractCanada(sheet: WorkbookPreviewSheet): FreightService[] {
  const header = sheet.rows.find((row) => cell(row, 1) === '国家' && parsePositive(cell(row, 2)) !== undefined)
  if (!header) return []
  const tiers = tiersFromHeaders(header, [2, 3, 4, 5])
  const policy = policyForSheet(sheet)
  const weightSettings = serviceWeightSettings(policy, { volumetricDivisor: 6000, volumeWeightMode: 'max', minimumWeight: 12 })
  const serviceId = 'lanjun-canada-air'
  const bands = sheet.rows.flatMap((row) => {
    if (row.row_number <= header.row_number || !cell(row, 1)) return []
    const zone = cell(row, 1)
    return createFloorBands(serviceId, '加拿大', zone, tiers, row)
  })
  return bands.length ? [createService(serviceId, titleBefore(sheet, header.row_number), bands, policy, weightSettings)] : []
}

function extractEurope(sheet: WorkbookPreviewSheet): FreightService[] {
  const headers = sheet.rows.filter((row) => cell(row, 1) === '国家' && /首重/.test(cell(row, 2)))
  const services: FreightService[] = []
  const policy = policyForSheet(sheet)
  for (const header of headers) {
    const sectionTitle = titleBefore(sheet, header.row_number)
    const highWeightTiers = tiersFromHeaders(header, [4, 5, 6, 7])
    let continuedRate: number | undefined
    let tableRows: Array<{ row: WorkbookPreviewRow; countries: string[]; firstPrice: number; additionalRate: number; bands: FreightRateTier[] }> = []

    for (const row of sheet.rows) {
      if (row.row_number <= header.row_number) continue
      if (sheet.rows.some((candidate) => candidate.row_number === row.row_number && cell(candidate, 1) === '国家')) break
      const firstPrice = number(cell(row, 2))
      const parsedContinuation = number(cell(row, 3))
      if (parsedContinuation !== undefined) continuedRate = parsedContinuation
      const countries = firstPrice !== undefined ? splitCountries(cell(row, 1)) : []
      if (firstPrice === undefined || countries.length === 0 || continuedRate === undefined) {
        if (tableRows.length > 0) break
        continue
      }
      tableRows.push({ row, countries, firstPrice, additionalRate: continuedRate, bands: [] })
    }

    for (const tableRow of tableRows) {
      for (const country of tableRow.countries) {
        const serviceId = `lanjun-eu-${header.row_number}-${country}`
        const highBands = createFloorBands(serviceId, country, '', highWeightTiers, tableRow.row)
        const firstAdditionalLabel = '首重1KG + 续重（0.1KG进位）'
        const lowBand: FreightRateTier = {
          id: `${serviceId}-first-additional`,
          rowNumber: tableRow.row.row_number,
          country,
          transitTime: '',
          zone: '',
          weightRange: firstAdditionalLabel,
          lowerWeight: 0,
          upperWeight: 20.999999,
          weightIncrement: 0.1,
          ratePerKg: tableRow.additionalRate,
          perPieceFee: 200,
          feeName: '超轻费',
          insuranceDescription: '报价表未列出保价服务',
        }
        const weightSettings = serviceWeightSettings(policy, { volumetricDivisor: 6000, volumeWeightMode: 'max', minimumWeight: 11 })
        services.push(createService(serviceId, `${sectionTitle} · ${country}`, [lowBand, ...highBands], policy, weightSettings, {
          pricingModel: {
            kind: 'first-additional',
            thresholdWeight: 21,
            firstWeight: 1,
            firstFee: tableRow.firstPrice,
            additionalRate: tableRow.additionalRate,
            increment: 0.1,
            label: firstAdditionalLabel,
          },
          feeName: '挂号费',
        }))
      }
    }
  }
  return services
}

function extractUnitedKingdom(sheet: WorkbookPreviewSheet): FreightService[] {
  const headers = sheet.rows.filter((row) => /^(渠道|渠道代码)$/.test(cell(row, 1).trim()))
  const services: FreightService[] = []
  const commonPolicy = policyForSheet(sheet)
  for (const header of headers) {
    const sectionTitle = titleBefore(sheet, header.row_number)
    const tierHeaders = tiersFromHeaders(header, [2, 3, 4, 5, 6, 7], true)
    const sectionRows: WorkbookPreviewRow[] = []
    for (const row of sheet.rows) {
      if (row.row_number <= header.row_number) continue
      if (/^(渠道|渠道代码)$/.test(cell(row, 1).trim())) break
      const firstRate = number(cell(row, 2))
      if (firstRate !== undefined && cell(row, 1)) sectionRows.push(row)
      else if (sectionRows.length > 0 && cell(row, 1) && /重量|费用|空派|渠道/.test(cell(row, 1))) break
    }
    for (const row of sectionRows) {
      const tiers = tierHeaders.map((tier) => ({ ...tier, label: tier.label }))
      const courier = cell(row, 8)
      const channel = cell(row, 1)
      const serviceId = `lanjun-uk-${header.row_number}-${row.row_number}`
      const bands = createFloorBands(serviceId, '英国', '', tiers, row)
      if (bands.length === 0) continue
      const name = `${sectionTitle} · ${channel}${courier ? ` · ${courier}` : ''}`
      const sensitiveRoute = /敏感货/.test(sectionTitle)
      const policy = `${commonPolicy}\n计费重：计费重根据体积重跟毛重较大者，长×宽×高/6000；21KG以上分一半泡，21KG以下不分泡。${sensitiveRoute ? '敏感货渠道备注为不分泡。' : ''}`
      const weightSettings = serviceWeightSettings(policy, {
        volumetricDivisor: 6000,
        volumeWeightMode: sensitiveRoute ? 'max' : 'half-volume-above',
        volumeHalfWeightThreshold: 21,
        minimumWeight: Math.max(1, tiers[0]?.floor ?? 1),
      })
      services.push(createService(serviceId, name, bands, policy, weightSettings))
    }
  }
  return services
}

function extractAustralia(sheet: WorkbookPreviewSheet): FreightService[] {
  const headers = sheet.rows.filter((row) => /目的港邮编/.test(cell(row, 1)))
  const services: FreightService[] = []
  const policy = policyForSheet(sheet)
  const tierColumns = [2, 3, 4, 5, 6, 7]
  const thresholds = tierColumns.map((column) => parsePositive(cell(headers[0], column)) ?? 0)

  for (const header of headers) {
    const sectionTitle = titleBefore(sheet, header.row_number)
    const serviceId = `lanjun-au-${header.row_number}`
    const nextHeader = headers.find((candidate) => candidate.row_number > header.row_number)
    const bands = sheet.rows.flatMap((row) => {
      if (row.row_number <= header.row_number || (nextHeader && row.row_number >= nextHeader.row_number) || !cell(row, 1)) return []
      const zone = cell(row, 1)
      if (!tierColumns.some((column) => number(cell(row, column)) !== undefined)) return []
      return createUpperBoundBands(serviceId, '澳大利亚', zone, tierColumns, thresholds, row)
    })
    if (bands.length === 0) continue
    const weightSettings = serviceWeightSettings(policy, { volumetricDivisor: 6000, volumeWeightMode: 'max', minimumWeight: 0 })
    services.push(createService(serviceId, `${sheet.name} · ${sectionTitle}`, bands, policy, weightSettings))
  }
  return services
}

function extractJapan(sheet: WorkbookPreviewSheet): FreightService[] {
  const header = sheet.rows.find((row) => /国家\/分区/.test(cell(row, 1)) && parsePositive(cell(row, 2)) !== undefined)
  if (!header) return []
  const tiers = tiersFromHeaders(header, [2, 3, 4, 5])
  const row = sheet.rows.find((candidate) => candidate.row_number > header.row_number && number(cell(candidate, 2)) !== undefined)
  if (!row) return []
  const serviceId = 'lanjun-japan-air'
  const bands = createFloorBands(serviceId, '日本', '', tiers, row)
  if (bands.length === 0) return []
  const policy = policyForSheet(sheet)
  const weightSettings = serviceWeightSettings(policy, {
    volumetricDivisor: 6000,
    volumeWeightMode: 'half-volume',
    minimumWeight: 11,
  })
  return [createService(serviceId, '澜钧日本空运（佐川 / 乐天，包税）', bands, policy, weightSettings)]
}

export function extractLanjunServices(sheets: WorkbookPreviewSheet[]): FreightService[] {
  const services: FreightService[] = []
  for (const sheet of sheets) {
    if (sheet.name === '美国空派') services.push(...extractUnitedStates(sheet))
    else if (sheet.name === '美国空派小包') services.push(...extractUnitedStatesSmallParcel(sheet))
    else if (sheet.name === '美国空派小货') services.push(...extractUnitedStatesSmallCargo(sheet))
    else if (sheet.name === '加拿大空派') services.push(...extractCanada(sheet))
    else if (sheet.name === '欧洲空派UPS') services.push(...extractEurope(sheet))
    else if (sheet.name === '英国空运') services.push(...extractUnitedKingdom(sheet))
    else if (sheet.name === '澳洲空运') services.push(...extractAustralia(sheet))
    else if (sheet.name === '日本专线-空派') services.push(...extractJapan(sheet))
  }
  return services
}
