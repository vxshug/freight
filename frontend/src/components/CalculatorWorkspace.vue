<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { message, type TableColumnsType } from 'ant-design-vue'
import { calculateFreightQuote, getWeightCalculationRule } from '../yuntu'
import type { FreightQuote, FreightRateTier, FreightRuleSet, FreightService, GenericFreightRule } from '../freight-types'
import { isoCountries } from '../countries'
import { lookupPostalLocation, type PostalPlace } from '../utils/location-database'
import {
  amountInCny,
  feieMoney,
  feieUsdMoney,
  inferFeieDestCode,
  money,
  parseFeieQuotes,
  usdMoney,
  type FeieQuote,
} from '../utils/format'

export interface NamedFreightService extends FreightService {
  ruleSetName: string
}

export interface NamedGenericFreightRule extends GenericFreightRule {
  ruleSetName: string
}

interface DestinationOption {
  value: string
  label: string
  code: string
  serviceCount: number
}

interface Calculation {
  region: string
  weight: number
  price: number
  formula: string
  ruleSetName: string
}

interface LocalFreightQuote extends FreightQuote {
  ruleSetName: string
  providerName: string
}

interface UnifiedQuoteRow {
  key: string
  kind: 'local' | 'generic' | 'feie'
  source: string
  providerName: string
  serviceName: string
  routeCode: string
  weightRange: string
  chargeableWeight: string
  chargeableWeightNum: number
  weightMethod: string
  freightFormula: string
  freight: string
  freightAmount: number
  extraFee: string
  currency: string
  insuranceDescription: string
  insuranceFee: string
  total: string
  totalAmount: number
  totalUsd: string
}

interface RateBandRow extends FreightRateTier {
  serviceName: string
  providerName: string
  feeName: string
}

const props = defineProps<{
  ruleSets: FreightRuleSet[]
  rateServices: NamedFreightService[]
  rules: NamedGenericFreightRule[]
  refreshingRules: boolean
  usdToCnyRate: number | null
}>()

const emit = defineEmits<{
  refresh: []
  openUpload: []
  'update:usdToCnyRate': [rate: number | null]
}>()

const WEIGHT_PRESETS = [0.5, 1, 2, 5, 10, 25]

const selectedCountry = ref('')
const selectedZone = ref('')
const postalCode = ref('')
const postalLocations = ref<PostalPlace[]>([])
const postalLookupError = ref('')
const lookingUpPostalCode = ref(false)
let postalLookupGeneration = 0
let postalLookupTimer: number | undefined
const region = ref('')
const weight = ref<number>(1)
const length = ref<number>()
const width = ref<number>()
const height = ref<number>()
const declaredValue = ref<number>()
const insure = ref(false)
const softPackaging = ref(false)

const calculating = ref(false)
const hasCalculated = ref(false)
const lastCalculatedSignature = ref('')
const freightResults = ref<LocalFreightQuote[]>([])
const result = ref<Calculation>()
const localFailures = ref<string[]>([])

const feieDestCode = computed(() => {
  const country = selectedCountry.value
  if (!country) return ''
  return destinationOptions.value.find((option) => option.value === country)?.code || inferFeieDestCode(country)
})
const feieQuoteLoading = ref(false)
const feieQuoteResults = ref<FeieQuote[]>([])
const feieQuoteError = ref('')

const quoteSourceFilter = ref<'all' | 'local' | 'feie'>('all')
const quoteSearchQuery = ref('')
const quoteSortKey = ref<'total-asc' | 'total-desc' | 'freight-asc' | 'weight-asc'>('total-asc')
const wideModalOpen = ref(false)
const rateServiceFilter = ref<string>('all')
const rateReferenceExpanded = ref(false)

const declaredValueInputRef = ref<{ focus?: () => void }>()
const resultsSectionRef = ref<HTMLElement>()

const localUsdRate = computed({
  get: () => props.usdToCnyRate,
  set: (value: number | null) => emit('update:usdToCnyRate', value),
})

const availableCountryServiceCounts = computed(() => {
  const counts = new Map<string, Set<string>>()
  for (const service of props.rateServices) {
    for (const band of service.bands) {
      if (!counts.has(band.country)) counts.set(band.country, new Set())
      counts.get(band.country)!.add(service.id)
    }
  }
  return counts
})

const destinationOptions = computed<DestinationOption[]>(() => {
  const options = new Map<string, DestinationOption>()
  const countriesByCode = new Map(isoCountries.map((country) => [country.code, country]))
  const countriesByName = new Map(isoCountries.map((country) => [country.name, country]))

  for (const country of isoCountries) {
    options.set(country.name, {
      value: country.name,
      label: `${country.name} (${country.code})`,
      code: country.code,
      serviceCount: availableCountryServiceCounts.value.get(country.name)?.size ?? 0,
    })
  }

  for (const [serviceCountry, servicesSet] of availableCountryServiceCounts.value.entries()) {
    const byName = countriesByName.get(serviceCountry)
    const byCode = countriesByCode.get(serviceCountry.trim().toUpperCase())
    const matchedCountry = byName ?? byCode
    const code = matchedCountry?.code ?? inferFeieDestCode(serviceCountry)
    options.set(serviceCountry, {
      value: serviceCountry,
      label: `${matchedCountry?.name ?? serviceCountry}${code ? ` (${code})` : ''}`,
      code,
      serviceCount: servicesSet.size,
    })
  }

  return [...options.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'))
})

const coveredDestinationOptions = computed(() =>
  destinationOptions.value.filter((option) => option.serviceCount > 0),
)

const otherDestinationOptions = computed(() =>
  destinationOptions.value.filter((option) => option.serviceCount === 0),
)

const genericRegionOptions = computed(() =>
  [...new Set(props.rules.map((rule) => rule.region))].map((item) => ({ value: item })),
)

const destinationServices = computed(() =>
  props.rateServices.filter((service) => service.bands.some((band) => band.country === selectedCountry.value)),
)

const destinationBands = computed(() =>
  destinationServices.value.flatMap((service) =>
    service.bands.filter((band) => band.country === selectedCountry.value),
  ),
)

const availableZones = computed(() =>
  [...new Set(destinationBands.value.map((band) => band.zone).filter(Boolean))],
)

function postcodePrefixesForZone(zone: string, country: string): string[] | undefined {
  // Explicit postcode-leading-digit labels, e.g. Australia: "2、3开头".
  const leadingDigits = zone.match(/^\s*([\d、，,\s]+)\s*开头\s*$/)
  if (leadingDigits) {
    const prefixes = leadingDigits[1].match(/\d/g) ?? []
    return prefixes.length > 0 ? prefixes : undefined
  }

  // The Lanjun US table labels its ZIP first-digit ranges beside the region code:
  // USW 8-9, USM 4-7, USE 0-3.
  if (country === '美国') {
    const range = zone.match(/\(US[WME]\)\s*(\d)\s*[-–~至]\s*(\d)\s*$/i)
    if (range) {
      const start = Number(range[1])
      const end = Number(range[2])
      if (end >= start) return Array.from({ length: end - start + 1 }, (_, index) => String(start + index))
    }
  }

  return undefined
}

const postcodeZoneRules = computed(() => availableZones.value.flatMap((zone) => {
  const prefixes = postcodePrefixesForZone(zone, selectedCountry.value)
  return prefixes ? [{ zone, prefixes }] : []
}))

const usesPostcodeZones = computed(() => postcodeZoneRules.value.length > 0)

const postalCodeLength = computed(() => selectedCountry.value === '美国' ? 5 : 4)

const postcodeFormatValid = computed(() => {
  const code = postalCode.value.trim()
  return new RegExp(`^\\d{${postalCodeLength.value}}$`).test(code)
})

const matchedPostcodeZone = computed(() => {
  const code = postalCode.value.trim()
  if (!postcodeFormatValid.value) return ''
  return postcodeZoneRules.value.find(({ prefixes }) => prefixes.includes(code[0]))?.zone ?? ''
})

const resolvedZone = computed(() =>
  usesPostcodeZones.value ? matchedPostcodeZone.value : selectedZone.value,
)

watch([selectedCountry, postalCode], ([country, code]) => {
  postalLookupGeneration += 1
  const generation = postalLookupGeneration
  if (postalLookupTimer) window.clearTimeout(postalLookupTimer)
  lookingUpPostalCode.value = false
  postalLocations.value = []
  postalLookupError.value = ''

  if (!country || !code.trim()) return
  // Wait until the user pauses typing so incomplete prefixes do not fire a lookup per keystroke.
  postalLookupTimer = window.setTimeout(() => {
    if (generation === postalLookupGeneration) void lookupAddressByPostalCode()
  }, 500)
})

async function lookupAddressByPostalCode() {
  const countryCode = feieDestCode.value
  if (!countryCode) {
    postalLookupError.value = '无法识别所选国家的 ISO 二字码'
    return
  }
  if (!postalCode.value.trim()) {
    postalLookupError.value = '请输入邮编'
    return
  }

  const generation = ++postalLookupGeneration
  lookingUpPostalCode.value = true
  postalLocations.value = []
  postalLookupError.value = ''
  try {
    const locations = await lookupPostalLocation(countryCode, postalCode.value)
    if (generation === postalLookupGeneration) postalLocations.value = locations
  } catch (error) {
    if (generation === postalLookupGeneration) {
      postalLookupError.value = error instanceof Error ? error.message : '邮编地址查询失败'
    }
  } finally {
    if (generation === postalLookupGeneration) lookingUpPostalCode.value = false
  }
}

const servicesForSelectedZone = computed(() =>
  destinationServices.value.filter((service) => {
    const bands = service.bands.filter((band) => band.country === selectedCountry.value)
    return !bands.some((band) => band.zone) || bands.some((band) => band.zone === resolvedZone.value)
  }),
)

const availableRateBands = computed<RateBandRow[]>(() =>
  servicesForSelectedZone.value.flatMap((service) => {
    const bands = service.bands.filter((band) =>
      band.country === selectedCountry.value && (!band.zone || band.zone === resolvedZone.value),
    )
    const settings = getWeightCalculationRule(service, selectedCountry.value, bands)
    return bands.map((band) => ({
      ...band,
      id: `${service.id}-${band.id}`,
      serviceName: service.name,
      providerName: service.provider.name,
      feeName: band.feeName ?? service.feeName ?? '挂号费',
      insuranceDescription: band.insuranceDescription || service.insuranceDescription || '报价表未列出保价服务',
      minimumWeight: band.minimumWeight ?? settings.minimumWeight,
    }))
  }),
)

const filteredRateBands = computed(() => {
  if (rateServiceFilter.value === 'all') return availableRateBands.value
  return availableRateBands.value.filter((band) => band.serviceName === rateServiceFilter.value)
})

const hasTransitTimeColumn = computed(() =>
  availableRateBands.value.some((band) => Boolean(band.transitTime?.trim())),
)

const selectedWeightSettings = computed(() => {
  const service = servicesForSelectedZone.value[0] ?? destinationServices.value[0]
  if (!service) return undefined
  const bands = service.bands.filter((band) =>
    band.country === selectedCountry.value && (!band.zone || band.zone === resolvedZone.value),
  )
  return getWeightCalculationRule(service, selectedCountry.value, bands)
})

const softPackageCondition = computed(() => {
  for (const service of servicesForSelectedZone.value) {
    const bands = service.bands.filter((band) =>
      band.country === selectedCountry.value && (!band.zone || band.zone === resolvedZone.value),
    )
    const condition = getWeightCalculationRule(service, selectedCountry.value, bands).actualWeightOnlyCondition
    if (condition) return condition
  }
  return undefined
})

const hasAnyDimension = computed(() =>
  [length.value, width.value, height.value].some((val) => val !== undefined && val > 0),
)

const hasAllDimensions = computed(() =>
  [length.value, width.value, height.value].every((val) => val !== undefined && val > 0),
)

const partialDimensions = computed(() => hasAnyDimension.value && !hasAllDimensions.value)

const dimensionSum = computed(() => {
  if (!hasAllDimensions.value) return undefined
  return Number(((length.value ?? 0) + (width.value ?? 0) + (height.value ?? 0)).toFixed(1))
})

const volumetricPreview = computed(() => {
  if (!hasAllDimensions.value) return undefined
  const volume = (length.value ?? 0) * (width.value ?? 0) * (height.value ?? 0)
  const activeDivisor = selectedWeightSettings.value?.volumetricDivisor
  return {
    div6000: volume / 6000,
    div8000: volume / 8000,
    activeDivisor,
    activeWeight: activeDivisor ? volume / activeDivisor : undefined,
  }
})

const softPackageEligibility = computed(() => {
  const condition = softPackageCondition.value
  if (!condition || !softPackaging.value) return undefined
  if (weight.value > condition.maximumActualWeight) {
    return { eligible: false, text: `实重超过 ${condition.maximumActualWeight} kg，将按规则计泡` }
  }
  if (dimensionSum.value !== undefined && dimensionSum.value >= condition.maximumDimensionSum) {
    return { eligible: false, text: `三边和达到 ${condition.maximumDimensionSum} cm，将按规则计泡` }
  }
  if (!hasAllDimensions.value) {
    return { eligible: true, text: '填写完整尺寸后将校验三边和条件' }
  }
  return { eligible: true, text: '符合软性包装豁免条件，将按实重计费' }
})

const currentWeightRuleSummary = computed(() => {
  const settings = selectedWeightSettings.value
  if (!settings) return ''
  let comparison = settings.volumeWeightMode === 'actual'
    ? '按实际重量计费'
    : settings.volumeWeightMode === 'threshold'
      ? `体积重达到实重 ${settings.volumeThresholdMultiplier} 倍时按体积重计费，否则按实重`
      : settings.volumeWeightMode === 'dimension-trigger'
        ? '达到报价表尺寸条件时计泡，并取实重与体积重较大值'
        : settings.volumeWeightMode === 'half-volume'
          ? '泡货按（实重 + 体积重）÷ 2 计费'
          : settings.volumeWeightMode === 'half-volume-above'
            ? `实际重量达到 ${settings.volumeHalfWeightThreshold} kg 后分一半泡`
            : '实重与体积重取较大值'
  if (settings.actualWeightOnlyCondition) {
    comparison += `；软性包装且实重≤${settings.actualWeightOnlyCondition.maximumActualWeight} kg、三边和<${settings.actualWeightOnlyCondition.maximumDimensionSum} cm 时按实重`
  }
  return `体积重 = 长 × 宽 × 高 ÷ ${settings.volumetricDivisor}；${comparison}；最低计费重 ${settings.minimumWeight || 0} kg`
})

const insuranceSupported = computed(() => availableRateBands.value.some((band) => band.insuranceRate !== undefined))

const insuranceUnavailableText = computed(() => {
  if (servicesForSelectedZone.value.some((service) => service.insuranceDescription?.includes('单独询价'))) {
    return '部分服务可另购保险，但费率需单独询价，暂不计入报价'
  }
  if (servicesForSelectedZone.value.some((service) => service.insuranceDescription === '暂不提供保险服务')) {
    return '报价表注明部分服务暂不提供保险'
  }
  return '报价表未列出保价费率，暂不计算保价费'
})

const inputSignature = computed(() => JSON.stringify({
  country: selectedCountry.value,
  zone: resolvedZone.value,
  postalCode: postalCode.value,
  region: region.value,
  weight: weight.value,
  length: length.value ?? null,
  width: width.value ?? null,
  height: height.value ?? null,
  insure: insure.value,
  declaredValue: insure.value ? (declaredValue.value ?? null) : null,
  softPackaging: softPackaging.value,
}))

const isResultStale = computed(() =>
  hasCalculated.value && !calculating.value && lastCalculatedSignature.value !== inputSignature.value,
)

const unifiedQuoteResults = computed<UnifiedQuoteRow[]>(() => [
  ...freightResults.value.map((quote) => ({
    key: `local-${quote.ruleSetName}-${quote.serviceName}-${quote.country}-${quote.zone}-${quote.weightRange}`,
    kind: 'local' as const,
    source: quote.ruleSetName,
    providerName: quote.providerName,
    serviceName: quote.serviceName,
    routeCode: '—',
    weightRange: quote.weightRange,
    chargeableWeight: `${quote.chargeableWeight.toFixed(3)} kg`,
    chargeableWeightNum: quote.chargeableWeight,
    weightMethod: quote.weightMethod,
    freightFormula: quote.freightFormula,
    freight: money(quote.freight),
    freightAmount: quote.freight,
    extraFee: `${quote.feeName} ${money(quote.perPieceFee)}`,
    currency: 'CNY',
    insuranceDescription: quote.insuranceDescription,
    insuranceFee: quote.insuranceFee > 0 ? money(quote.insuranceFee) : '—',
    total: money(quote.total),
    totalAmount: quote.total,
    totalUsd: usdMoney(quote.total, props.usdToCnyRate),
  })),
  ...(result.value ? [{
    key: `generic-${result.value.ruleSetName}-${result.value.region}`,
    kind: 'generic' as const,
    source: result.value.ruleSetName,
    providerName: '通用规则',
    serviceName: `通用规则 · ${result.value.region}`,
    routeCode: '—',
    weightRange: '—',
    chargeableWeight: `${result.value.weight.toFixed(3)} kg`,
    chargeableWeightNum: result.value.weight,
    weightMethod: '首重 / 续重规则',
    freightFormula: result.value.formula,
    freight: money(result.value.price),
    freightAmount: result.value.price,
    extraFee: '—',
    currency: 'CNY',
    insuranceDescription: '—',
    insuranceFee: '—',
    total: money(result.value.price),
    totalAmount: result.value.price,
    totalUsd: usdMoney(result.value.price, props.usdToCnyRate),
  }] : []),
  ...feieQuoteResults.value.map((quote) => ({
    key: `feie-${quote.key}`,
    kind: 'feie' as const,
    source: '飞蛾实时',
    providerName: '飞蛾实时',
    serviceName: quote.routeName,
    routeCode: quote.routeCode || '—',
    weightRange: '—',
    chargeableWeight: `${quote.chargeWeight.toFixed(3)} kg`,
    chargeableWeightNum: quote.chargeWeight,
    weightMethod: '飞蛾接口报价',
    freightFormula: '实时接口返回',
    freight: feieMoney(quote.fee, quote.currency),
    freightAmount: amountInCny(quote.fee, quote.currency, props.usdToCnyRate),
    extraFee: quote.otherFee > 0 ? `其他费用 ${feieMoney(quote.otherFee, quote.currency)}` : '¥0.00',
    currency: quote.currency,
    insuranceDescription: '—',
    insuranceFee: '—',
    total: feieMoney(quote.fee + quote.otherFee, quote.currency),
    totalAmount: amountInCny(quote.fee + quote.otherFee, quote.currency, props.usdToCnyRate),
    totalUsd: feieUsdMoney(quote.fee + quote.otherFee, quote.currency, props.usdToCnyRate),
  })),
])

const lowestTotalAmount = computed(() => {
  if (unifiedQuoteResults.value.length === 0) return undefined
  return Math.min(...unifiedQuoteResults.value.map((row) => row.totalAmount))
})

const lowestTotalQuote = computed(() => {
  if (unifiedQuoteResults.value.length === 0) return undefined
  return [...unifiedQuoteResults.value].sort((a, b) => a.totalAmount - b.totalAmount)[0]
})

const localQuotesCount = computed(() => freightResults.value.length + (result.value ? 1 : 0))

const filteredSortedQuotes = computed(() => {
  const query = quoteSearchQuery.value.trim().toLocaleLowerCase()
  const filtered = unifiedQuoteResults.value.filter((row) => {
    if (quoteSourceFilter.value === 'local' && row.kind === 'feie') return false
    if (quoteSourceFilter.value === 'feie' && row.kind !== 'feie') return false
    if (!query) return true
    return (
      row.serviceName.toLocaleLowerCase().includes(query)
      || row.source.toLocaleLowerCase().includes(query)
      || row.routeCode.toLocaleLowerCase().includes(query)
      || row.providerName.toLocaleLowerCase().includes(query)
    )
  })

  return [...filtered].sort((left, right) => {
    if (quoteSortKey.value === 'total-asc') return left.totalAmount - right.totalAmount || left.serviceName.localeCompare(right.serviceName)
    if (quoteSortKey.value === 'total-desc') return right.totalAmount - left.totalAmount || left.serviceName.localeCompare(right.serviceName)
    if (quoteSortKey.value === 'freight-asc') return left.freightAmount - right.freightAmount || left.totalAmount - right.totalAmount
    return left.chargeableWeightNum - right.chargeableWeightNum || left.totalAmount - right.totalAmount
  })
})

const quoteColumns = computed<TableColumnsType<UnifiedQuoteRow>>(() => [
  { title: '可达服务 / 渠道', dataIndex: 'serviceName', key: 'serviceName', width: 250, fixed: 'left' },
  { title: '重量区间', dataIndex: 'weightRange', key: 'weightRange', width: 120 },
  { title: '计费重量', dataIndex: 'chargeableWeight', key: 'chargeableWeight', width: 105 },
  { title: '运费', dataIndex: 'freight', key: 'freight', width: 100 },
  { title: '票 / 件 / 其他', dataIndex: 'extraFee', key: 'extraFee', width: 140 },
  { title: '保价费', dataIndex: 'insuranceFee', key: 'insuranceFee', width: 90 },
  { title: '预估总价', dataIndex: 'total', key: 'total', width: 130, fixed: 'right' },
])

const wideQuoteColumns: TableColumnsType<UnifiedQuoteRow> = [
  { title: '可达服务 / 运输方式', dataIndex: 'serviceName', key: 'serviceName', width: 230, fixed: 'left', ellipsis: true },
  { title: '来源', dataIndex: 'source', key: 'source', width: 110 },
  { title: '路线代码', dataIndex: 'routeCode', key: 'routeCode', width: 100 },
  { title: '重量区间', dataIndex: 'weightRange', key: 'weightRange', width: 115 },
  { title: '计费重量', dataIndex: 'chargeableWeight', key: 'chargeableWeight', width: 100 },
  { title: '计费重量规则', dataIndex: 'weightMethod', key: 'weightMethod', width: 190 },
  { title: '运费计算式', dataIndex: 'freightFormula', key: 'freightFormula', width: 250, ellipsis: true },
  { title: '运费', dataIndex: 'freight', key: 'freight', width: 100 },
  { title: '票 / 件 / 其他费用', dataIndex: 'extraFee', key: 'extraFee', width: 150 },
  { title: '币种', dataIndex: 'currency', key: 'currency', width: 70 },
  { title: '保价费', dataIndex: 'insuranceFee', key: 'insuranceFee', width: 90 },
  { title: '预估总价', dataIndex: 'total', key: 'total', width: 110 },
  { title: '预估总价 ($)', dataIndex: 'totalUsd', key: 'totalUsd', width: 115 },
]

const rateBandColumns = computed<TableColumnsType<RateBandRow>>(() => [
  { title: '可达服务', dataIndex: 'serviceName', key: 'serviceName', width: 220, fixed: 'left', ellipsis: true },
  ...(hasTransitTimeColumn.value ? [{ title: '参考时效', dataIndex: 'transitTime', key: 'transitTime', width: 120, customRender: ({ text }: { text: string }) => text || '—' }] : []),
  { title: '重量区间', dataIndex: 'weightRange', key: 'weightRange', width: 120 },
  { title: '进位制', key: 'weightIncrement', width: 95, customRender: ({ record }: { record: RateBandRow }) => record.weightIncrement ? `${record.weightIncrement} kg` : '按计费重' },
  { title: '最低计费重', key: 'minimumWeight', width: 105, customRender: ({ record }: { record: RateBandRow }) => record.minimumWeight ? `${record.minimumWeight} kg` : '—' },
  { title: '运费单价', key: 'ratePerKg', width: 100, customRender: ({ record }: { record: RateBandRow }) => `¥${record.ratePerKg.toFixed(2)}/kg` },
  { title: '票 / 件费用', key: 'perPieceFee', width: 150, customRender: ({ record }: { record: RateBandRow }) => `${record.feeName}：¥${record.perPieceFee.toFixed(2)}` },
  { title: '保价服务', dataIndex: 'insuranceDescription', key: 'insuranceDescription', width: 160 },
])

watch(
  () => props.rateServices,
  (services) => {
    const countries = services.flatMap((service) => service.bands.map((band) => band.country))
    if (countries.length > 0 && !countries.includes(selectedCountry.value)) {
      selectedCountry.value = countries[0] ?? ''
    } else if (countries.length === 0 && !selectedCountry.value) {
      selectedCountry.value = '美国'
    }
  },
  { immediate: true },
)

watch(availableZones, (zones) => {
  if (!zones.includes(selectedZone.value)) {
    selectedZone.value = zones[0] ?? ''
  }
}, { immediate: true })

watch(selectedCountry, () => {
  selectedZone.value = availableZones.value[0] ?? ''
  postalCode.value = ''
  rateServiceFilter.value = 'all'
  insure.value = false
  softPackaging.value = false
})

watch(resolvedZone, () => {
  rateServiceFilter.value = 'all'
  insure.value = false
  softPackaging.value = false
})

watch(insure, async (checked) => {
  if (checked) {
    await nextTick()
    declaredValueInputRef.value?.focus?.()
  }
})

function clearDimensions() {
  length.value = undefined
  width.value = undefined
  height.value = undefined
}

function toggleColumnSort(columnKey: unknown) {
  if (columnKey === 'total') {
    quoteSortKey.value = quoteSortKey.value === 'total-asc' ? 'total-desc' : 'total-asc'
  } else if (columnKey === 'freight') {
    quoteSortKey.value = 'freight-asc'
  } else if (columnKey === 'chargeableWeight') {
    quoteSortKey.value = 'weight-asc'
  }
}

function columnSortMark(columnKey: unknown) {
  if (columnKey === 'total') {
    if (quoteSortKey.value === 'total-asc') return '↑'
    if (quoteSortKey.value === 'total-desc') return '↓'
  }
  if (columnKey === 'freight' && quoteSortKey.value === 'freight-asc') return '↑'
  if (columnKey === 'chargeableWeight' && quoteSortKey.value === 'weight-asc') return '↑'
  return ''
}

function sourceBadgeClass(row: UnifiedQuoteRow) {
  if (row.kind === 'feie') return 'tag-feie'
  if (row.providerName === '云途') return 'tag-yuntu'
  if (row.providerName === '鼎力通') return 'tag-dingli'
  if (row.providerName === '澜钧') return 'tag-lanjun'
  return 'tag-generic'
}

function isLowestRow(row: UnifiedQuoteRow) {
  return lowestTotalAmount.value !== undefined
    && unifiedQuoteResults.value.length > 1
    && Math.abs(row.totalAmount - lowestTotalAmount.value) < 0.005
}

async function copyText(content: string, feedbackText: string) {
  try {
    await navigator.clipboard.writeText(content)
    message.success(feedbackText)
  } catch {
    message.warning('当前浏览器不支持自动剪贴板写入')
  }
}

function copyQuoteSummary() {
  const top = filteredSortedQuotes.value.slice(0, 8)
  if (top.length === 0) return
  const dims = hasAllDimensions.value ? ` | 尺寸 ${length.value}×${width.value}×${height.value} cm` : ''
  const header = `目的地：${selectedCountry.value}${resolvedZone.value ? ` (${resolvedZone.value})` : ''}${postalCode.value ? ` · 邮编 ${postalCode.value}` : ''} | 实重：${weight.value.toFixed(3)} kg${dims}`
  const lines = top.map((row, idx) =>
    `${idx + 1}. ${row.serviceName} [${row.source}] · 计费重 ${row.chargeableWeight} · 预估总价 ${row.total} (${row.totalUsd})`,
  )
  void copyText(`${header}\n${lines.join('\n')}`, '已复制报价对比摘要到剪贴板')
}

function copySingleQuote(row: UnifiedQuoteRow) {
  const text = `${row.serviceName}（${row.source}）：计费重 ${row.chargeableWeight}，运费 ${row.freight}，${row.extraFee}，预估总价 ${row.total}（${row.totalUsd}）｜ ${row.freightFormula}`
  void copyText(text, '已复制该条报价明细')
}

async function requestFeieQuotes(destCode: string, quoteWeight: number): Promise<FeieQuote[]> {
  const response = await fetch('/api/feie/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ destCode, likeWeight: quoteWeight }),
  })
  const payload = await response.json() as Record<string, unknown>
  if (!response.ok) {
    const details = [
      typeof payload.stage === 'string' ? `阶段：${payload.stage}` : undefined,
      typeof payload.error === 'string' ? payload.error : undefined,
      payload.upstreamCode !== undefined ? `上游代码：${String(payload.upstreamCode)}` : undefined,
    ].filter(Boolean)
    throw new Error(details.join('；') || `HTTP ${response.status}`)
  }
  const quotes = parseFeieQuotes(payload)
  if (quotes.length === 0) throw new Error('接口请求成功，但响应中没有可展示的报价')
  return quotes
}

async function calculate() {
  const hasRateServices = props.rateServices.length > 0
  const hasGenericRules = props.rules.length > 0
  if (hasRateServices) {
    if (!selectedCountry.value) {
      message.warning('请选择目的国家 / 地区')
      return
    }
    if (usesPostcodeZones.value && !matchedPostcodeZone.value) {
      message.warning(postcodeFormatValid.value
        ? '该邮编未匹配到报价表中的分区，请核对邮编'
        : `请输入 ${postalCodeLength.value} 位邮编以自动匹配分区`)
      return
    }
    if (partialDimensions.value) {
      message.warning('长、宽、高请全部填写，或全部留空')
      return
    }
    if (insure.value && servicesForSelectedZone.value.length > 0 && (!declaredValue.value || declaredValue.value <= 0)) {
      message.warning('选择保价服务后，请输入大于 0 的申报价值')
      declaredValueInputRef.value?.focus?.()
      return
    }
  } else if (hasGenericRules && !selectedCountry.value) {
    message.warning('请选择目的国家 / 地区')
    return
  } else if (hasGenericRules && !region.value?.trim()) {
    message.warning('请输入或选择目的地区域')
    return
  }

  if (!Number.isFinite(weight.value) || weight.value <= 0) {
    message.warning('请输入大于 0 的重量')
    return
  }

  calculating.value = true
  hasCalculated.value = true
  lastCalculatedSignature.value = inputSignature.value
  freightResults.value = []
  feieQuoteResults.value = []
  feieQuoteError.value = ''
  result.value = undefined
  localFailures.value = []
  quoteSourceFilter.value = 'all'

  const destCode = feieDestCode.value.trim().toUpperCase()
  const feieRequest = destCode ? requestFeieQuotes(destCode, weight.value) : undefined
  feieQuoteLoading.value = Boolean(feieRequest)
  if (!destCode) {
    feieQuoteError.value = '无法从所选目的国家 / 地区识别飞蛾国家代码，本次仅计算本地规则。'
  }

  const failures: string[] = []
  try {
    if (hasRateServices) {
      const quotes: LocalFreightQuote[] = []
      for (const service of servicesForSelectedZone.value) {
        try {
          const quote = calculateFreightQuote(service, {
            country: selectedCountry.value,
            zone: resolvedZone.value,
            actualWeight: weight.value,
            length: length.value,
            width: width.value,
            height: height.value,
            declaredValue: declaredValue.value,
            insure: insure.value,
            softPackaging: softPackaging.value,
          })
          quotes.push({
            ...quote,
            ruleSetName: service.ruleSetName,
            providerName: service.provider.name,
          })
        } catch (error) {
          failures.push(`${service.name}：${error instanceof Error ? error.message : '无法计算'}`)
        }
      }
      freightResults.value = quotes
    } else if (hasGenericRules) {
      const matched = props.rules.find((item) => item.region.toLocaleLowerCase() === region.value?.trim().toLocaleLowerCase())
      if (!matched) {
        failures.push(`未找到目的地区域「${region.value}」的运费规则`)
      } else {
        let price = matched.first_price
        let formula = `首重 ${matched.first_weight.toFixed(3)} kg：${money(matched.first_price)}`
        if (weight.value > matched.first_weight) {
          const quotient = (weight.value - matched.first_weight) / matched.additional_weight
          const units = Math.max(1, Math.ceil(quotient - 1e-10))
          price += units * matched.additional_price
          formula = `首费 ${money(matched.first_price)} + ceil((${weight.value} - ${matched.first_weight}) / ${matched.additional_weight}) × ${money(matched.additional_price)}`
        }
        result.value = { region: matched.region, weight: weight.value, price, formula, ruleSetName: matched.ruleSetName }
      }
    }

    localFailures.value = failures

    if (window.innerWidth < 1024) {
      await nextTick()
      resultsSectionRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }

    if (feieRequest) {
      try {
        feieQuoteResults.value = await feieRequest
      } catch (error) {
        feieQuoteError.value = error instanceof Error ? error.message : '飞蛾报价请求失败'
      }
    }

    if (unifiedQuoteResults.value.length === 0 && !feieQuoteError.value && failures.length === 0) {
      feieQuoteError.value = '本次计算没有可展示的报价。'
    }
  } finally {
    feieQuoteLoading.value = false
    calculating.value = false
  }
}
</script>

<template>
  <section class="calc-layout">
    <a-card class="panel calc-form-panel" :bordered="false">
      <div class="section-heading calculator-heading">
        <div class="step-number">01</div>
        <div>
          <h2>包裹与目的地参数</h2>
          <p>{{ rateServices.length ? `已加载 ${ruleSets.length} 个规则集 · ${rateServices.length} 项服务` : '输入目的地与包裹重量发起询价' }}</p>
        </div>
        <a-button size="small" :loading="refreshingRules" @click="emit('refresh')">刷新规则</a-button>
      </div>

      <a-form layout="vertical" @finish="calculate">
        <a-form-item>
          <template #label>
            <div class="field-label-row">
              <span>目的国家 / 地区</span>
              <span v-if="feieDestCode" class="code-pill">飞蛾代码 {{ feieDestCode }}</span>
              <span v-else-if="selectedCountry" class="code-pill muted">未识别飞蛾代码</span>
            </div>
          </template>
          <a-select
            v-model:value="selectedCountry"
            size="large"
            show-search
            option-filter-prop="label"
            placeholder="输入中文名或二字码搜索国家 / 地区"
          >
            <a-select-opt-group v-if="coveredDestinationOptions.length" :label="`本地规则已覆盖 (${coveredDestinationOptions.length})`">
              <a-select-option
                v-for="country in coveredDestinationOptions"
                :key="`covered-${country.value}`"
                :value="country.value"
                :label="country.label"
              >
                <div class="country-option-row">
                  <span>{{ country.label }}</span>
                  <span class="country-service-badge">{{ country.serviceCount }} 服务</span>
                </div>
              </a-select-option>
            </a-select-opt-group>
            <a-select-opt-group label="其他国家 / 地区（仅飞蛾实时报价）">
              <a-select-option
                v-for="country in otherDestinationOptions"
                :key="`other-${country.value}`"
                :value="country.value"
                :label="country.label"
              >
                {{ country.label }}
              </a-select-option>
            </a-select-opt-group>
          </a-select>
        </a-form-item>

        <a-form-item v-if="usesPostcodeZones" label="邮编（匹配分区 / 查询州与城市）">
          <div class="postal-lookup-row">
            <a-input
              v-model:value="postalCode"
              size="large"
              :inputmode="selectedCountry === '美国' ? 'numeric' : 'text'"
              :maxlength="postalCodeLength"
              :placeholder="`输入 ${postalCodeLength} 位邮编`"
              allow-clear
              @press-enter.prevent="lookupAddressByPostalCode"
            />
            <span v-if="lookingUpPostalCode" class="postal-lookup-loading">正在查询…</span>
          </div>
          <div v-if="matchedPostcodeZone" class="eligibility-hint ok">匹配分区：{{ matchedPostcodeZone }}</div>
          <div v-else-if="postcodeFormatValid" class="eligibility-hint warn">该邮编未匹配到报价表中的邮编分区</div>
          <div v-else class="eligibility-hint">输入 {{ postalCodeLength }} 位邮编后，将按报价表中的邮编前缀自动选择分区</div>
          <div v-if="postalLookupError" class="postal-lookup-error">{{ postalLookupError }}</div>
          <div v-for="(place, index) in postalLocations" :key="`${place.state}-${place.city}-${index}`" class="postal-address-result">
            <span>{{ selectedCountry }}（{{ place.countryCode }}）</span>
            <strong>州 / 省：{{ place.state || '—' }}</strong>
            <strong>城市：{{ place.city || '—' }}</strong>
            <span v-if="place.county && place.county !== place.city && place.county !== place.state">区县：{{ place.county }}</span>
          </div>
        </a-form-item>
        <a-form-item v-else label="邮编（查询国家 / 州 / 城市）">
          <div class="postal-lookup-row">
            <a-input
              v-model:value="postalCode"
              size="large"
              placeholder="输入目的地邮编"
              allow-clear
              @press-enter.prevent="lookupAddressByPostalCode"
            />
            <span v-if="lookingUpPostalCode" class="postal-lookup-loading">正在查询…</span>
          </div>
          <div class="eligibility-hint">根据已导入的 allCountries.txt 在本地匹配，不依赖网络</div>
          <div v-if="postalLookupError" class="postal-lookup-error">{{ postalLookupError }}</div>
          <div v-for="(place, index) in postalLocations" :key="`${place.state}-${place.city}-${index}`" class="postal-address-result">
            <span>{{ selectedCountry }}（{{ place.countryCode }}）</span>
            <strong>州 / 省：{{ place.state || '—' }}</strong>
            <strong>城市：{{ place.city || '—' }}</strong>
            <span v-if="place.county && place.county !== place.city && place.county !== place.state">区县：{{ place.county }}</span>
          </div>
        </a-form-item>
        <a-form-item v-if="!usesPostcodeZones && availableZones.length" label="分区 / 邮编区域">
          <a-select v-model:value="selectedZone" size="large" show-search placeholder="选择分区">
            <a-select-option v-for="zone in availableZones" :key="zone" :value="zone">{{ zone }}</a-select-option>
          </a-select>
        </a-form-item>

        <a-form-item v-if="!rateServices.length && rules.length > 0" label="通用规则目的区域">
          <a-auto-complete
            v-model:value="region"
            :options="genericRegionOptions"
            :filter-option="(input: string, opt: any) => String(opt?.value ?? '').toLowerCase().includes(input.toLowerCase())"
            placeholder="选择或输入目的地区域（例如：中国大陆）"
            size="large"
            allow-clear
          />
        </a-form-item>

        <a-form-item label="实际重量 (kg)">
          <a-input-number
            v-model:value="weight"
            :min="0.001"
            :step="0.1"
            :precision="3"
            size="large"
            class="full-width"
            addon-after="kg"
          />
          <div class="weight-presets" aria-label="常用重量快捷选择">
            <button
              v-for="preset in WEIGHT_PRESETS"
              :key="preset"
              type="button"
              :class="['preset-chip', { active: Math.abs((weight ?? 0) - preset) < 1e-6 }]"
              @click="weight = preset"
            >
              {{ preset }} kg
            </button>
          </div>
        </a-form-item>

        <template v-if="rateServices.length">
          <div class="field-label-row dimensions-header">
            <span class="custom-label">包裹尺寸 (cm，可选)</span>
            <button v-if="hasAnyDimension" type="button" class="text-action-btn" @click="clearDimensions">清空尺寸</button>
          </div>
          <div class="dimension-inputs">
            <a-form-item label="长">
              <a-input-number v-model:value="length" :min="0.1" :precision="1" size="large" placeholder="cm" class="full-width" />
            </a-form-item>
            <a-form-item label="宽">
              <a-input-number v-model:value="width" :min="0.1" :precision="1" size="large" placeholder="cm" class="full-width" />
            </a-form-item>
            <a-form-item label="高">
              <a-input-number v-model:value="height" :min="0.1" :precision="1" size="large" placeholder="cm" class="full-width" />
            </a-form-item>
          </div>
          <p v-if="partialDimensions" class="inline-warning">请完整填写长、宽、高，或全部留空以仅按实重计算。</p>

          <div class="parcel-metrics-strip">
            <div class="metric-item">
              <span>实重</span>
              <strong>{{ Number.isFinite(weight) ? `${weight.toFixed(3)} kg` : '—' }}</strong>
            </div>
            <div class="metric-item">
              <span>三边和</span>
              <strong>{{ dimensionSum !== undefined ? `${dimensionSum} cm` : '未填' }}</strong>
            </div>
            <div class="metric-item">
              <span>{{ volumetricPreview?.activeDivisor ? `体积重 (÷${volumetricPreview.activeDivisor})` : '体积重 (÷6000 / ÷8000)' }}</span>
              <strong v-if="volumetricPreview">
                <template v-if="volumetricPreview.activeWeight !== undefined">
                  {{ volumetricPreview.activeWeight.toFixed(2) }} kg
                </template>
                <template v-else>
                  {{ volumetricPreview.div6000.toFixed(2) }} / {{ volumetricPreview.div8000.toFixed(2) }} kg
                </template>
              </strong>
              <strong v-else>—</strong>
            </div>
          </div>

          <a-form-item v-if="softPackageCondition" label="包装类型">
            <a-checkbox v-model:checked="softPackaging">
              软性包装（实重 ≤ {{ softPackageCondition.maximumActualWeight }} kg 且三边和 ＜ {{ softPackageCondition.maximumDimensionSum }} cm 按实重）
            </a-checkbox>
            <div v-if="softPackageEligibility" :class="['eligibility-hint', softPackageEligibility.eligible ? 'ok' : 'warn']">
              {{ softPackageEligibility.text }}
            </div>
          </a-form-item>

          <a-form-item label="保价服务">
            <a-checkbox v-model:checked="insure" :disabled="!insuranceSupported">
              {{ insuranceSupported ? '为支持保价的服务计算保价费' : insuranceUnavailableText }}
            </a-checkbox>
          </a-form-item>

          <a-form-item v-if="insure" label="申报价值 (RMB)">
            <div class="declared-value-row">
              <a-input-number
                ref="declaredValueInputRef"
                v-model:value="declaredValue"
                :min="0.01"
                :precision="2"
                size="large"
                placeholder="输入申报金额"
                class="full-width"
                addon-after="RMB"
              />
              <span v-if="declaredValue && declaredValue > 0" class="usd-equiv">
                ≈ {{ usdMoney(declaredValue, usdToCnyRate) }}
              </span>
            </div>
          </a-form-item>
        </template>

        <a-form-item>
          <template #label>
            <div class="field-label-row">
              <span>美元兑人民币汇率 (CNY / USD)</span>
              <button
                v-if="usdToCnyRate !== 6.7"
                type="button"
                class="text-action-btn"
                @click="localUsdRate = 6.7"
              >
                恢复 6.7
              </button>
            </div>
          </template>
          <a-input-number
            v-model:value="localUsdRate"
            :min="0.0001"
            :step="0.1"
            :precision="4"
            size="large"
            class="full-width"
          />
        </a-form-item>

        <a-button
          type="primary"
          html-type="button"
          size="large"
          :loading="calculating"
          :disabled="!selectedCountry || partialDimensions"
          @click="calculate"
          class="calculate-button"
        >
          {{
            servicesForSelectedZone.length
              ? `对比 ${servicesForSelectedZone.length} 个本地服务${feieDestCode ? ' + 飞蛾实时报价' : ''}`
              : !rateServices.length && rules.length
                ? '计算通用规则并查询飞蛾报价'
                : '查询飞蛾实时报价'
          }}
          <span class="button-arrow">→</span>
        </a-button>

        <div v-if="!rateServices.length && !rules.length" class="empty-rules-callout">
          <span>暂无本地 Excel 规则，当前仅发起飞蛾实时询价。</span>
          <a-button type="link" size="small" @click="emit('openUpload')">去上传规则集 →</a-button>
        </div>
      </a-form>
    </a-card>

    <div ref="resultsSectionRef" class="calc-results-column">
      <a-card class="panel results-panel" :bordered="false">
        <div class="results-header">
          <div class="section-heading compact-heading">
            <div class="step-number">02</div>
            <div>
              <h2>报价对比结果</h2>
              <p v-if="hasCalculated">
                {{ selectedCountry || result?.region || feieDestCode }}{{ resolvedZone ? ` · ${resolvedZone}` : '' }}{{ postalCode ? ` · 邮编 ${postalCode}` : '' }} ·
                本地 {{ localQuotesCount }} 项 ·
                {{ feieQuoteLoading ? '飞蛾报价加载中…' : `飞蛾 ${feieQuoteResults.length} 项` }}
              </p>
              <p v-else>在左侧确认包裹参数后，点击按钮即可同时比对本地规则与飞蛾报价</p>
            </div>
          </div>

          <div v-if="unifiedQuoteResults.length" class="results-header-actions">
            <a-button size="small" @click="copyQuoteSummary">复制摘要</a-button>
            <a-button size="small" @click="wideModalOpen = true">宽屏详情</a-button>
          </div>
        </div>

        <a-alert
          v-if="isResultStale"
          class="stale-alert"
          type="info"
          show-icon
          message="包裹或目的地参数已修改，当前显示的仍是上一次计算结果"
        >
          <template #action>
            <a-button type="primary" size="small" :disabled="partialDimensions" @click="calculate">立即重算</a-button>
          </template>
        </a-alert>

        <div v-if="!hasCalculated" class="ready-state-box">
          <div class="ready-state-grid">
            <div class="ready-stat">
              <span>当前目的地</span>
              <strong>{{ selectedCountry || '未选择' }}</strong>
              <small>{{ resolvedZone || (feieDestCode ? `飞蛾代码 ${feieDestCode}` : '—') }}</small>
            </div>
            <div class="ready-stat">
              <span>匹配本地服务</span>
              <strong>{{ servicesForSelectedZone.length }} 项</strong>
              <small>{{ servicesForSelectedZone.length ? `${availableRateBands.length} 个重量费率档` : '将使用飞蛾或通用规则' }}</small>
            </div>
            <div class="ready-stat">
              <span>飞蛾实时询价</span>
              <strong>{{ feieDestCode ? '就绪' : '跳过' }}</strong>
              <small>{{ feieDestCode ? `目标代码 ${feieDestCode}` : '未能识别二字码' }}</small>
            </div>
          </div>
        </div>

        <template v-else>
          <div v-if="unifiedQuoteResults.length" class="kpi-strip">
            <div class="kpi-card highlight">
              <span class="kpi-label">最低预估总价</span>
              <div class="kpi-main">
                <strong>{{ lowestTotalQuote?.total }}</strong>
                <span class="kpi-usd">{{ lowestTotalQuote?.totalUsd }}</span>
              </div>
              <span class="kpi-sub" :title="lowestTotalQuote?.serviceName">{{ lowestTotalQuote?.serviceName }}</span>
            </div>
            <div class="kpi-card">
              <span class="kpi-label">有效报价数</span>
              <div class="kpi-main">
                <strong>{{ unifiedQuoteResults.length }}</strong>
                <span class="kpi-unit">项</span>
              </div>
              <span class="kpi-sub">本地 {{ localQuotesCount }} 项 · 飞蛾 {{ feieQuoteResults.length }} 项</span>
            </div>
            <div class="kpi-card">
              <span class="kpi-label">询价包裹</span>
              <div class="kpi-main">
                <strong>{{ weight.toFixed(3) }}</strong>
                <span class="kpi-unit">kg</span>
              </div>
              <span class="kpi-sub">
                {{ hasAllDimensions ? `${length}×${width}×${height} cm` : '未输入尺寸（按实重）' }}
              </span>
            </div>
          </div>

          <div v-if="feieQuoteLoading" class="feie-loading-banner">
            <a-spin size="small" />
            <span>正在请求飞蛾实时报价，本地规则报价已先行展示…</span>
          </div>

          <a-alert v-if="feieQuoteError" class="quote-feie-error" type="warning" show-icon :message="feieQuoteError" />

          <div v-if="unifiedQuoteResults.length" class="quotes-toolbar">
            <div class="pill-tabs" role="tablist" aria-label="报价来源筛选">
              <button
                type="button"
                :class="['pill-tab', { active: quoteSourceFilter === 'all' }]"
                @click="quoteSourceFilter = 'all'"
              >
                全部 ({{ unifiedQuoteResults.length }})
              </button>
              <button
                type="button"
                :class="['pill-tab', { active: quoteSourceFilter === 'local' }]"
                @click="quoteSourceFilter = 'local'"
              >
                本地规则 ({{ localQuotesCount }})
              </button>
              <button
                type="button"
                :class="['pill-tab', { active: quoteSourceFilter === 'feie' }]"
                @click="quoteSourceFilter = 'feie'"
              >
                飞蛾实时 ({{ feieQuoteResults.length }})
              </button>
            </div>

            <div class="quotes-toolbar-right">
              <a-input
                v-model:value="quoteSearchQuery"
                placeholder="筛选服务或路线代码…"
                size="small"
                allow-clear
                class="quote-search-input"
              />
              <a-select v-model:value="quoteSortKey" size="small" class="quote-sort-select">
                <a-select-option value="total-asc">总价：从低到高</a-select-option>
                <a-select-option value="total-desc">总价：从高到低</a-select-option>
                <a-select-option value="freight-asc">运费：从低到高</a-select-option>
                <a-select-option value="weight-asc">计费重：从轻到重</a-select-option>
              </a-select>
            </div>
          </div>

          <a-table
            v-if="unifiedQuoteResults.length"
            class="quotes-table"
            :columns="quoteColumns"
            :data-source="filteredSortedQuotes"
            :pagination="false"
            :scroll="{ x: 860 }"
            :row-class-name="(record: UnifiedQuoteRow) => (isLowestRow(record) ? 'best-quote-row' : '')"
            expand-row-by-click
            row-key="key"
            size="small"
          >
            <template #headerCell="{ column }">
              <button
                v-if="column.key === 'total' || column.key === 'freight' || column.key === 'chargeableWeight'"
                type="button"
                class="quote-sort-button"
                @click.stop="toggleColumnSort(column.key)"
              >
                {{ column.title }}<span class="quote-sort-indicator">{{ columnSortMark(column.key) }}</span>
              </button>
              <span v-else>{{ column.title }}</span>
            </template>

            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'serviceName'">
                <div class="service-cell">
                  <div class="service-cell-title">
                    <span class="service-name-text" :title="record.serviceName">{{ record.serviceName }}</span>
                    <span v-if="isLowestRow(record)" class="best-badge">最低总价</span>
                  </div>
                  <div class="service-cell-meta">
                    <span :class="['source-pill', sourceBadgeClass(record)]">{{ record.source }}</span>
                    <span v-if="record.routeCode !== '—'" class="route-code-text">代码 {{ record.routeCode }}</span>
                  </div>
                </div>
              </template>

              <template v-else-if="column.key === 'chargeableWeight'">
                <span class="tabular-num">{{ record.chargeableWeight }}</span>
              </template>

              <template v-else-if="column.key === 'freight'">
                <span class="tabular-num">{{ record.freight }}</span>
              </template>

              <template v-else-if="column.key === 'total'">
                <div class="total-cell tabular-num">
                  <strong>{{ record.total }}</strong>
                  <small>{{ record.totalUsd }}</small>
                </div>
              </template>
            </template>

            <template #expandedRowRender="{ record }">
              <div class="quote-detail-drawer">
                <div class="detail-grid">
                  <div>
                    <span class="detail-label">计费重量规则</span>
                    <p>{{ record.weightMethod }}</p>
                  </div>
                  <div>
                    <span class="detail-label">运费计算式</span>
                    <p><code>{{ record.freightFormula }}</code></p>
                  </div>
                  <div>
                    <span class="detail-label">保价说明</span>
                    <p>{{ record.insuranceDescription }}</p>
                  </div>
                  <div>
                    <span class="detail-label">来源 / 币种</span>
                    <p>{{ record.source }} · {{ record.currency }}</p>
                  </div>
                </div>
                <a-button size="small" @click.stop="copySingleQuote(record)">复制明细</a-button>
              </div>
            </template>
          </a-table>

          <a-empty v-else-if="!feieQuoteLoading" description="暂无匹配的报价结果" />

          <details v-if="localFailures.length > 0" class="unmatched-services">
            <summary>{{ localFailures.length }} 个本地服务未参与本次比价（点击查看原因）</summary>
            <ul>
              <li v-for="(item, index) in localFailures" :key="index">{{ item }}</li>
            </ul>
          </details>

          <p v-if="unifiedQuoteResults.length" class="result-formula">
            提示：点击任意表格行可展开计算式与计重规则；估算未包含关税、偏远地区附加费及特殊尺寸附加费。
          </p>
        </template>
      </a-card>

      <a-card v-if="rateServices.length" class="panel reference-panel" :bordered="false">
        <div class="reference-header">
          <div class="section-heading compact-heading">
            <div class="step-number">03</div>
            <div>
              <h2>费率底表与计重说明</h2>
              <p>
                {{
                  servicesForSelectedZone.length
                    ? `${selectedCountry}${resolvedZone ? ` · ${resolvedZone}` : ''} · ${servicesForSelectedZone.length} 个服务 / ${availableRateBands.length} 条费率档`
                    : '当前目的地暂无本地费率表'
                }}
              </p>
            </div>
          </div>
          <a-button size="small" @click="rateReferenceExpanded = !rateReferenceExpanded">
            {{ rateReferenceExpanded ? '收起底表' : '展开底表与规则' }}
          </a-button>
        </div>

        <div v-if="selectedWeightSettings" class="yuntu-weight-rule">
          <strong>计费重量规则摘要</strong>
          <span>{{ currentWeightRuleSummary }}。</span>
          <div class="rule-notes-list">
            <template v-for="service in servicesForSelectedZone" :key="service.id">
              <details v-if="service.weightPolicy">
                <summary>{{ service.name }} · 报价表原文说明</summary>
                <p>{{ service.weightPolicy }}</p>
              </details>
            </template>
          </div>
        </div>

        <template v-if="rateReferenceExpanded">
          <details class="unified-calculation">
            <summary>统一运费计算方法</summary>
            <ol>
              <li>依所选服务的计费规则计算计费重量：实际重量与体积重量比较，并应用该服务的最低计费重、重量门槛或进位要求。</li>
              <li>公斤价档：<code>运费 = 计费重量 × 对应重量档单价</code>。</li>
              <li>首重/续重档：<code>运费 = 首重费 + ceil((计费重量 − 首重) ÷ 进位单位) × 进位单位 × 续重单价</code>。</li>
              <li>报价合计：<code>运费 + 挂号费/处理费/表内明确的票件费 + 可按表内费率计算的保价费</code>。</li>
            </ol>
            <p>具体计泡、分泡、最低重量和计价档以每项服务的报价表说明为准；偏远、地址、尺寸等需单独确认的附加费不一定包含在估算中。</p>
          </details>

          <template v-if="servicesForSelectedZone.length">
            <div class="rate-filter-bar">
              <span class="yuntu-rate-heading">全部可达服务费率明细</span>
              <a-select v-if="servicesForSelectedZone.length > 1" v-model:value="rateServiceFilter" size="small" class="rate-filter-select">
                <a-select-option value="all">全部服务 ({{ servicesForSelectedZone.length }})</a-select-option>
                <a-select-option v-for="service in servicesForSelectedZone" :key="service.id" :value="service.name">
                  {{ service.name }}
                </a-select-option>
              </a-select>
            </div>
            <a-table
              class="yuntu-rates-table"
              :columns="rateBandColumns"
              :data-source="filteredRateBands"
              :pagination="filteredRateBands.length > 12 ? { pageSize: 12, showSizeChanger: false } : false"
              :scroll="{ x: 'max-content' }"
              row-key="id"
              size="small"
            />
          </template>
          <p v-else class="no-local-rates">该目的地没有本地规则集服务，计算时将仅查询飞蛾报价。</p>
        </template>
      </a-card>
    </div>

    <a-modal
      v-model:open="wideModalOpen"
      :title="`报价完整对比 · ${selectedCountry || result?.region || feieDestCode}${resolvedZone ? ` (${resolvedZone})` : ''}`"
      width="1200px"
      wrap-class-name="quote-results-modal"
      :footer="null"
      destroy-on-close
    >
      <div class="quote-modal-summary">
        共 {{ filteredSortedQuotes.length }} 条匹配报价 · 汇率 1 USD = {{ usdToCnyRate ?? '—' }} CNY
      </div>
      <a-table
        class="yuntu-quotes-table"
        :columns="wideQuoteColumns"
        :data-source="filteredSortedQuotes"
        :pagination="false"
        :scroll="{ x: 'max-content' }"
        :row-class-name="(record: UnifiedQuoteRow) => (isLowestRow(record) ? 'best-quote-row' : '')"
        row-key="key"
        size="small"
      />
    </a-modal>
  </section>
</template>
