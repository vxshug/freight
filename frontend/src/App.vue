<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { message, type TableColumnsType, type UploadProps } from 'ant-design-vue'
import { calculateFreightQuote, extractYuntuServices as extractFreightServices, getWeightCalculationRule } from './yuntu'
import type { FreightQuote, FreightRateTier, FreightRuleSet, FreightService, GenericFreightRule } from './freight-types'
import { extractDingliServices } from './dingli'
import { extractLanjunServices } from './lanjun'
import { isoCountries } from './countries'

interface DestinationOption {
  value: string
  label: string
  code: string
}

interface Calculation {
  region: string
  weight: number
  price: number
  formula: string
  ruleSetName: string
}

interface NamedFreightService extends FreightService {
  ruleSetName: string
}

interface NamedGenericFreightRule extends GenericFreightRule {
  ruleSetName: string
}

interface LocalFreightQuote extends FreightQuote {
  ruleSetName: string
}

interface FeieQuote {
  key: string
  routeName: string
  routeCode: string
  chargeWeight: number
  fee: number
  otherFee: number
  currency: string
}

interface UnifiedQuoteRow {
  key: string
  source: string
  serviceName: string
  routeCode: string
  weightRange: string
  chargeableWeight: string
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
  totalUsd: string}

interface PreviewRow {
  row_number: number
  [key: string]: string | number
}

interface PreviewSheet {
  name: string
  rowCount: number
  columnCount: number
  rows: PreviewRow[]
}

const currentPage = ref<'calculator' | 'upload'>(window.location.pathname === '/upload-rules' ? 'upload' : 'calculator')
const ruleSets = ref<FreightRuleSet[]>([])
const uploadServices = ref<FreightService[]>([])
const uploadGenericRules = ref<GenericFreightRule[]>([])
const refreshingRules = ref(false)
const sheets = ref<PreviewSheet[]>([])
const activeSheetName = ref('')
const selectedFile = ref<File>()
const ruleSetName = ref('')
const loadedFileName = ref('')
const loadedRuleSetName = ref('')
const loadedRuleSetId = ref('')
const replacingRuleSetId = ref('')
const editingRuleSet = ref<FreightRuleSet>()
const editingRuleSetName = ref('')
const editRuleSetModalOpen = ref(false)
const savingRuleSetName = ref(false)
const deletingRuleSetId = ref('')
const rules = ref<NamedGenericFreightRule[]>([])
const rateServices = ref<NamedFreightService[]>([])
const selectedCountry = ref('')
const selectedZone = ref('')
const freightResults = ref<LocalFreightQuote[]>([])
const quoteSortField = ref<'freight' | 'total'>('total')
const quoteSortDirection = ref<'asc' | 'desc'>('asc')
const feieDestCode = ref('')
const feieQuoteLoading = ref(false)
const feieQuoteResults = ref<FeieQuote[]>([])
const feieQuoteError = ref('')
const quotesModalOpen = ref(false)
const length = ref<number>()
const width = ref<number>()
const height = ref<number>()
const declaredValue = ref<number>()
const usdToCnyRate = ref<number | null>(loadUsdToCnyRate())
const insure = ref(false)
const softPackaging = ref(false)
const importing = ref(false)
const remoteRulesStored = ref(false)
const calculating = ref(false)
const region = ref<string>()
const weight = ref<number>(1)
const result = ref<Calculation>()
const activeSheet = computed(() => sheets.value.find((sheet) => sheet.name === activeSheetName.value))
const unifiedQuoteResults = computed<UnifiedQuoteRow[]>(() => [
  ...freightResults.value.map((quote) => ({
    key: `local-${quote.ruleSetName}-${quote.serviceName}-${quote.country}-${quote.zone}-${quote.weightRange}`,
    source: quote.ruleSetName,
    serviceName: quote.serviceName,
    routeCode: '—',
    weightRange: quote.weightRange,
    chargeableWeight: `${quote.chargeableWeight.toFixed(3)} kg`,
    weightMethod: quote.weightMethod,
    freightFormula: quote.freightFormula,
    freight: money(quote.freight),
    freightAmount: quote.freight,
    extraFee: `${quote.feeName} ${money(quote.perPieceFee)}`,
    currency: 'CNY',
    insuranceDescription: quote.insuranceDescription,
    insuranceFee: money(quote.insuranceFee),
    total: money(quote.total),
    totalAmount: quote.total,
    totalUsd: usdMoney(quote.total),
  })),
  ...(result.value ? [{
    key: `generic-${result.value.ruleSetName}-${result.value.region}`,
    source: result.value.ruleSetName,
    serviceName: `通用规则 · ${result.value.region}`,
    routeCode: '—',
    weightRange: '—',
    chargeableWeight: `${result.value.weight.toFixed(3)} kg`,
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
    totalUsd: usdMoney(result.value.price),
  }] : []),
  ...feieQuoteResults.value.map((quote) => ({
    key: `feie-${quote.key}`,
    source: '飞鹅实时',
    serviceName: quote.routeName,
    routeCode: quote.routeCode || '—',
    weightRange: '—',
    chargeableWeight: `${quote.chargeWeight.toFixed(3)} kg`,
    weightMethod: '飞鹅接口报价',
    freightFormula: '—',
    freight: feieMoney(quote.fee, quote.currency),
    freightAmount: amountInCny(quote.fee, quote.currency),
    extraFee: `其他费用 ${feieMoney(quote.otherFee, quote.currency)}`,
    currency: quote.currency,
    insuranceDescription: '—',
    insuranceFee: '—',
    total: feieMoney(quote.fee + quote.otherFee, quote.currency),
    totalAmount: amountInCny(quote.fee + quote.otherFee, quote.currency),
    totalUsd: feieUsdMoney(quote.fee + quote.otherFee, quote.currency),
  })),
])
const sortedUnifiedQuoteResults = computed(() => {
  const amountKey = quoteSortField.value === 'freight' ? 'freightAmount' : 'totalAmount'
  const order = quoteSortDirection.value === 'asc' ? 1 : -1
  return [...unifiedQuoteResults.value].sort((left, right) =>
    (left[amountKey] - right[amountKey]) * order || left.serviceName.localeCompare(right.serviceName),
  )
})
const replacingRuleSet = computed(() => ruleSets.value.find((ruleSet) => ruleSet.id === replacingRuleSetId.value))
const availableCountries = computed(() => [...new Set(rateServices.value.flatMap((service) => service.bands.map((band) => band.country)))])
const destinationOptions = computed<DestinationOption[]>(() => {
  const options = new Map<string, DestinationOption>()
  const countriesByCode = new Map(isoCountries.map((country) => [country.code, country]))
  const countriesByName = new Map(isoCountries.map((country) => [country.name, country]))
  for (const country of isoCountries) {
    options.set(country.name, {
      value: country.name,
      label: `${country.name} (${country.code})`,
      code: country.code,
    })
  }
  for (const serviceCountry of availableCountries.value) {
    const byName = countriesByName.get(serviceCountry)
    const byCode = countriesByCode.get(serviceCountry.trim().toUpperCase())
    const matchedCountry = byName ?? byCode
    const code = matchedCountry?.code ?? inferFeieDestCode(serviceCountry)
    options.set(serviceCountry, {
      value: serviceCountry,
      label: `${matchedCountry?.name ?? serviceCountry}${code ? ` (${code})` : ''}`,
      code,
    })
  }
  return [...options.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'))
})
const destinationServices = computed(() => rateServices.value.filter((service) =>
  service.bands.some((band) => band.country === selectedCountry.value),
))
const destinationBands = computed(() => destinationServices.value.flatMap((service) =>
  service.bands.filter((band) => band.country === selectedCountry.value),
))
const availableZones = computed(() => [...new Set(destinationBands.value.map((band) => band.zone).filter(Boolean))])
const servicesForSelectedZone = computed(() => destinationServices.value.filter((service) => {
  const bands = service.bands.filter((band) => band.country === selectedCountry.value)
  return !bands.some((band) => band.zone) || bands.some((band) => band.zone === selectedZone.value)
}))
const availableRateBands = computed(() => servicesForSelectedZone.value.flatMap((service) => {
  const bands = service.bands.filter((band) =>
    band.country === selectedCountry.value && (!band.zone || band.zone === selectedZone.value),
  )
  const settings = getWeightCalculationRule(service, selectedCountry.value, bands)
  return bands.map((band) => ({
    ...band,
    id: `${service.id}-${band.id}`,
    serviceName: service.name,
    feeName: band.feeName ?? service.feeName ?? '挂号费',
    insuranceDescription: band.insuranceDescription || service.insuranceDescription || '报价表未列出保价服务',
    minimumWeight: band.minimumWeight ?? settings.minimumWeight,
  }))
}))
const selectedWeightSettings = computed(() => {
  const service = servicesForSelectedZone.value[0] ?? destinationServices.value[0]
  if (!service) return undefined
  const bands = service.bands.filter((band) =>
    band.country === selectedCountry.value && (!band.zone || band.zone === selectedZone.value),
  )
  return getWeightCalculationRule(service, selectedCountry.value, bands)
})
const softPackageCondition = computed(() => {
  for (const service of servicesForSelectedZone.value) {
    const bands = service.bands.filter((band) =>
      band.country === selectedCountry.value && (!band.zone || band.zone === selectedZone.value),
    )
    const condition = getWeightCalculationRule(service, selectedCountry.value, bands).actualWeightOnlyCondition
    if (condition) return condition
  }
  return undefined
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
    return '报价表注明部分服务暂不提供保险；其他服务按对应报价表说明'
  }
  return '报价表未列出保价费率，暂不计算保价费'
})
const rateBandColumns: TableColumnsType<FreightRateTier & { serviceName: string; feeName: string }> = [
  { title: '可达服务', dataIndex: 'serviceName', key: 'serviceName', width: 220, fixed: 'left', ellipsis: true },
  { title: '重量区间', dataIndex: 'weightRange', key: 'weightRange', width: 120 },
  { title: '进位制', key: 'weightIncrement', width: 95, customRender: ({ record }) => record.weightIncrement ? `${record.weightIncrement} kg` : '按计费重量' },
  { title: '最低计费重', key: 'minimumWeight', width: 105, customRender: ({ record }) => record.minimumWeight ? `${record.minimumWeight} kg` : '—' },
  { title: '运费', key: 'ratePerKg', width: 100, customRender: ({ record }) => `¥${record.ratePerKg.toFixed(2)}/kg` },
  { title: '票 / 件费用', key: 'perPieceFee', width: 155, customRender: ({ record }) => `${record.feeName}：¥${record.perPieceFee.toFixed(2)}` },
  { title: '保价服务', dataIndex: 'insuranceDescription', key: 'insuranceDescription', width: 150 },
]
const unifiedQuoteColumns: TableColumnsType<UnifiedQuoteRow> = [
  { title: '可达服务 / 运输方式', dataIndex: 'serviceName', key: 'serviceName', width: 220, fixed: 'left', ellipsis: true },
  { title: '来源', dataIndex: 'source', key: 'source', width: 90 },
  { title: '路线代码', dataIndex: 'routeCode', key: 'routeCode', width: 110 },
  { title: '重量区间', dataIndex: 'weightRange', key: 'weightRange', width: 115 },
  { title: '计费重量', dataIndex: 'chargeableWeight', key: 'chargeableWeight', width: 100 },
  { title: '计费重量规则', dataIndex: 'weightMethod', key: 'weightMethod', width: 180 },
  { title: '运费计算式', dataIndex: 'freightFormula', key: 'freightFormula', width: 260, ellipsis: true },
  { title: '运费', dataIndex: 'freight', key: 'freight', width: 105 },
  { title: '票 / 件 / 其他费用', dataIndex: 'extraFee', key: 'extraFee', width: 155 },
  { title: '币种', dataIndex: 'currency', key: 'currency', width: 75 },
  { title: '保价服务', dataIndex: 'insuranceDescription', key: 'insuranceDescription', width: 155 },
  { title: '保价费', dataIndex: 'insuranceFee', key: 'insuranceFee', width: 90 },
  { title: '预估总价', dataIndex: 'total', key: 'total', width: 110 },
  { title: '预估总价($)', dataIndex: 'totalUsd', key: 'totalUsd', width: 125 },
]
const ruleSetColumns: TableColumnsType<FreightRuleSet> = [
  { title: '规则集名称', dataIndex: 'name', key: 'name', width: 220, ellipsis: true },
  { title: '服务商', key: 'providers', width: 180, customRender: ({ record }) => record.providers?.map((provider) => provider.name).join('、') || '—' },
  { title: '可达服务', key: 'services', width: 100, customRender: ({ record }) => record.services?.length ?? 0 },
  { title: '通用规则', key: 'genericRules', width: 100, customRender: ({ record }) => record.genericRules?.length ?? 0 },
  { title: '操作', key: 'actions', width: 235 },
]
const uploadHint = computed(() => selectedFile.value
  ? `待上传：${selectedFile.value.name}`
  : sheets.value.length
    ? `${sheets.value.length} 个工作表 · ${loadedFileName.value}`
    : '选择文件后，点击下方按钮才会创建或更新规则集')

const previewColumns = computed<TableColumnsType<PreviewRow>>(() => {
  if (!activeSheet.value) return []
  return [
    { title: '行', dataIndex: 'row_number', key: 'row_number', fixed: 'left', width: 62 },
    ...Array.from({ length: activeSheet.value.columnCount }, (_, index) => {
      const column = index + 1
      return {
        title: columnName(column),
        dataIndex: `column_${column}`,
        key: `column_${column}`,
        width: 180,
        ellipsis: true,
      }
    }),
  ]
})

watch(usdToCnyRate, (rate) => {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return
  try {
    window.localStorage.setItem('price-calc:usd-to-cny-rate', String(rate))
  } catch {
    // Keep the calculator usable when browser storage is unavailable.
  }
}, { immediate: true })

watch(selectedCountry, (country) => {
  selectedZone.value = availableZones.value[0] ?? ''
  feieDestCode.value = destinationOptions.value.find((option) => option.value === country)?.code || inferFeieDestCode(country)
  feieQuoteResults.value = []
  feieQuoteError.value = ''
  freightResults.value = []
  quotesModalOpen.value = false
  insure.value = false
  softPackaging.value = false
})

watch(feieDestCode, () => {
  feieQuoteResults.value = []
  feieQuoteError.value = ''
})

watch(weight, () => {
  feieQuoteResults.value = []
  feieQuoteError.value = ''
})

watch(selectedZone, () => {
  freightResults.value = []
  quotesModalOpen.value = false
  insure.value = false
  softPackaging.value = false
})

async function refreshStoredRules(showFeedback = true) {
  refreshingRules.value = true
  try {
    const response = await fetch('/api/rules')
    if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`)
    const documents = await response.json() as FreightRuleSet[]
    if (!Array.isArray(documents)) throw new Error('服务器返回的规则集格式无效')
    ruleSets.value = documents
    rateServices.value = documents.flatMap((document) =>
      (document.services ?? []).map((service) => ({ ...service, ruleSetName: document.name })),
    )
    rules.value = documents.flatMap((document) =>
      (document.genericRules ?? []).map((rule) => ({ ...rule, ruleSetName: document.name })),
    )
    const countries = rateServices.value.flatMap((service) => service.bands.map((band) => band.country))
    if (!countries.includes(selectedCountry.value)) selectedCountry.value = countries[0] ?? ''
    freightResults.value = []
    quotesModalOpen.value = false
    if (showFeedback) message.success(`已从服务端加载 ${documents.length} 个规则集、${rateServices.value.length} 个可达服务`)
  } catch (error) {
    if (showFeedback) {
      message.error(`读取服务端规则失败：${error instanceof Error ? error.message : '请求失败'}`)
    } else {
      message.warning('暂时无法连接规则服务；请确认后端已启动后刷新规则')
    }
  } finally {
    refreshingRules.value = false
  }
}

async function openCalculator() {
  if (window.location.pathname !== '/') window.history.pushState({}, '', '/')
  currentPage.value = 'calculator'
  await refreshStoredRules(true)
}

function openUploadPage() {
  if (window.location.pathname !== '/upload-rules') window.history.pushState({}, '', '/upload-rules')
  currentPage.value = 'upload'
  quotesModalOpen.value = false
  void refreshStoredRules(false)
}

function syncPageFromPath() {
  currentPage.value = window.location.pathname === '/upload-rules' ? 'upload' : 'calculator'
  void refreshStoredRules(false)
  if (currentPage.value !== 'calculator') quotesModalOpen.value = false
}

onMounted(() => {
  window.addEventListener('popstate', syncPageFromPath)
  void refreshStoredRules(false)
})

function loadUsdToCnyRate() {
  try {
    const storedRate = Number(window.localStorage.getItem('price-calc:usd-to-cny-rate'))
    return Number.isFinite(storedRate) && storedRate > 0 ? storedRate : 6.7
  } catch {
    return 6.7
  }
}

function money(value: number) {
  return `¥${value.toFixed(2)}`
}

function usdMoney(value: number) {
  const rate = usdToCnyRate.value
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return '—'
  return `$${(value / rate).toFixed(2)}`
}

function feieMoney(value: number, currency: string) {
  const normalizedCurrency = currency.toUpperCase()
  return `${normalizedCurrency === 'RMB' || normalizedCurrency === 'CNY' ? '¥' : `${currency} `}${value.toFixed(2)}`
}

function feieUsdMoney(value: number, currency: string) {
  const normalizedCurrency = currency.toUpperCase()
  if (normalizedCurrency === 'USD') return `$${value.toFixed(2)}`
  if (normalizedCurrency === 'RMB' || normalizedCurrency === 'CNY') return usdMoney(value)
  return '—'
}

function amountInCny(value: number, currency: string) {
  const normalizedCurrency = currency.toUpperCase()
  if (normalizedCurrency === 'USD' && usdToCnyRate.value && usdToCnyRate.value > 0) {
    return value * usdToCnyRate.value
  }
  return value
}

function inferFeieDestCode(country: string) {
  const normalized = country.trim().toLocaleLowerCase().replace(/[\s_-]/g, '')
  if (/^[a-z]{2}$/.test(normalized)) return normalized.toUpperCase()
  const aliases: Array<[string, string]> = [
    ['unitedstates', 'US'], ['usa', 'US'], ['美国', 'US'], ['美國', 'US'],
    ['canada', 'CA'], ['加拿大', 'CA'], ['unitedkingdom', 'GB'], ['uk', 'GB'], ['英国', 'GB'], ['英國', 'GB'],
    ['australia', 'AU'], ['澳大利亚', 'AU'], ['澳洲', 'AU'], ['japan', 'JP'], ['日本', 'JP'],
    ['germany', 'DE'], ['德国', 'DE'], ['德國', 'DE'], ['france', 'FR'], ['法国', 'FR'], ['法國', 'FR'],
    ['italy', 'IT'], ['意大利', 'IT'], ['spain', 'ES'], ['西班牙', 'ES'], ['netherlands', 'NL'], ['荷兰', 'NL'],
    ['newzealand', 'NZ'], ['新西兰', 'NZ'], ['singapore', 'SG'], ['新加坡', 'SG'], ['southkorea', 'KR'], ['韩国', 'KR'],
    ['hongkong', 'HK'], ['香港', 'HK'], ['china', 'CN'], ['中国', 'CN'], ['中國', 'CN'],
  ]
  return aliases.find(([alias]) => normalized === alias || normalized.startsWith(alias))?.[1] ?? ''
}

function parseFeieQuotes(payload: unknown): FeieQuote[] {
  if (!payload || typeof payload !== 'object') return []
  const response = payload as Record<string, unknown>
  if (!Array.isArray(response.data)) return []
  return response.data.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return []
    const wrapper = item as Record<string, unknown>
    const rawTemp = wrapper.RecPriceTemp ?? wrapper.recPriceTemp ?? wrapper
    if (!rawTemp || typeof rawTemp !== 'object') return []
    const temp = rawTemp as Record<string, unknown>
    const rawCurrentFee = temp.CurrentFee ?? temp.currentFee
    const currentFee = rawCurrentFee && typeof rawCurrentFee === 'object'
      ? rawCurrentFee as Record<string, unknown>
      : {}
    const fee = Number(currentFee.Fee ?? currentFee.fee)
    if (!Number.isFinite(fee)) return []
    const otherFee = Number(currentFee.OtherFee ?? currentFee.otherFee ?? 0)
    const chargeWeight = Number(temp.ChargeWeight ?? temp.chargeWeight ?? 0)
    const routeName = String(temp.RouteName ?? temp.routeName ?? `飞鹅服务 ${index + 1}`)
    const routeCode = String(temp.RouteCode ?? temp.routeCode ?? '')
    const currency = String(currentFee.Currency ?? currentFee.currency ?? 'RMB')
    return [{
      key: `${routeCode}-${index}`,
      routeName,
      routeCode,
      chargeWeight: Number.isFinite(chargeWeight) ? chargeWeight : 0,
      fee,
      otherFee: Number.isFinite(otherFee) ? otherFee : 0,
      currency,
    }]
  })
}

function toggleQuoteSort(field: unknown) {
  if (field !== 'freight' && field !== 'total') return
  if (quoteSortField.value === field) {
    quoteSortDirection.value = quoteSortDirection.value === 'asc' ? 'desc' : 'asc'
  } else {
    quoteSortField.value = field
    quoteSortDirection.value = 'asc'
  }
}

function quoteSortIndicator(field: unknown) {
  if (quoteSortField.value !== field) return ''
  return quoteSortDirection.value === 'asc' ? '↑' : '↓'
}

function columnName(index: number) {
  let name = ''
  while (index > 0) {
    const remainder = (index - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    index = Math.floor((index - 1) / 26)
  }
  return name
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    const cell = value as Record<string, unknown>
    if (cell.result !== undefined && cell.result !== null) return cellText(cell.result)
    if (typeof cell.text === 'string') return cell.text
    if (Array.isArray(cell.richText)) return cell.richText.map((item) => cellText((item as Record<string, unknown>).text)).join('')
    if (cell.formula !== undefined) return `=${String(cell.formula)}`
    if (cell.error !== undefined) return String(cell.error)
  }
  return String(value)
}

function normalizeHeader(value: unknown) {
  return cellText(value).trim().toLowerCase().replace(/[\s()（）_\-/]/g, '')
}

function findColumn(headers: string[], aliases: string[]) {
  const normalizedAliases = aliases.map(normalizeHeader)
  return headers.findIndex((header) => normalizedAliases.includes(header))
}

function detectFreightRules(rows: PreviewRow[], columnCount: number): GenericFreightRule[] {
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

function readOptionalNumber(row: PreviewRow, column: number): number | undefined {
  const value = String(row[`column_${column}`] ?? '').trim().replace(/,/g, '')
  if (!value) return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

async function readWorkbook(file: File) {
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
    rateServices: [...extractFreightServices(previews), ...extractDingliServices(previews), ...extractLanjunServices(previews)],
  }
}

function newRuleSetId() {
  return `ruleset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

async function saveRulesToServer(ruleSetId: string, ruleSetName: string, services: FreightService[], genericRules: GenericFreightRule[]) {
  const providers = [...new Map(services.map((service) => [service.provider.key, service.provider])).values()]
  const ruleSet: FreightRuleSet = {
    id: ruleSetId,
    name: ruleSetName,
    providers,
    services,
    genericRules,
  }
  const response = await fetch(`/api/rules/${encodeURIComponent(ruleSetId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ruleSet),
  })
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`)
}

const beforeUpload: UploadProps['beforeUpload'] = (file) => {
  selectedFile.value = file
  return false
}

async function uploadSelectedFile() {
  const file = selectedFile.value
  if (!file) {
    message.warning('请先选择 Excel 文件')
    return
  }

  const replacementTarget = replacingRuleSetId.value
    ? ruleSets.value.find((item) => item.id === replacingRuleSetId.value)
    : undefined
  if (replacingRuleSetId.value && !replacementTarget) {
    message.error('所选规则集已不存在，请刷新规则集列表后重试')
    return
  }

  importing.value = true
  let saved = false
  const customRuleSetName = ruleSetName.value.trim()
  const effectiveRuleSetName = customRuleSetName || replacementTarget?.name || file.name.replace(/\.[^.]+$/, '').trim() || file.name
  const ruleSetId = replacementTarget?.id ?? newRuleSetId()
  try {
    // Parse the workbook locally; only normalized calculation rules are sent to the server.
    const parsed = await readWorkbook(file)
    sheets.value = parsed.sheets
    uploadGenericRules.value = parsed.rules
    uploadServices.value = parsed.rateServices
    activeSheetName.value = parsed.sheets[0]?.name ?? ''
    loadedFileName.value = file.name
    loadedRuleSetName.value = effectiveRuleSetName
    loadedRuleSetId.value = ruleSetId
    result.value = undefined
    freightResults.value = []
    remoteRulesStored.value = false
    const totalRows = parsed.sheets.reduce((total, sheet) => total + sheet.rowCount, 0)
    message.success(`已读取 ${parsed.sheets.length} 个工作表，共 ${totalRows} 行`)
    try {
      await saveRulesToServer(ruleSetId, effectiveRuleSetName, parsed.rateServices, parsed.rules)
      remoteRulesStored.value = true
      saved = true
      message.success(`规则集“${effectiveRuleSetName}”已保存到服务端内存`)
      await refreshStoredRules(false)
    } catch (error) {
      message.warning(`本地预览可用，但服务端规则保存失败：${error instanceof Error ? error.message : '请求失败'}`)
    }
  } catch (error) {
    message.error(error instanceof Error ? `Excel 读取失败：${error.message}` : 'Excel 读取失败')
  } finally {
    if (saved) {
      selectedFile.value = undefined
      replacingRuleSetId.value = ''
      ruleSetName.value = ''
    }
    importing.value = false
  }
}

function openRuleSetNameEditor(ruleSet: FreightRuleSet) {
  editingRuleSet.value = ruleSet
  editingRuleSetName.value = ruleSet.name
  editRuleSetModalOpen.value = true
}

async function saveRuleSetName() {
  const ruleSet = editingRuleSet.value
  const name = editingRuleSetName.value.trim()
  if (!ruleSet) return
  if (!name) {
    message.warning('请输入规则集名称')
    return
  }

  savingRuleSetName.value = true
  try {
    const response = await fetch(`/api/rules/${encodeURIComponent(ruleSet.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...ruleSet, name }),
    })
    if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`)
    if (loadedRuleSetId.value === ruleSet.id) loadedRuleSetName.value = name
    if (replacingRuleSetId.value === ruleSet.id) ruleSetName.value = name
    await refreshStoredRules(false)
    editRuleSetModalOpen.value = false
    editingRuleSet.value = undefined
    message.success(`规则集名称已修改为“${name}”`)
  } catch (error) {
    message.error(`修改规则集失败：${error instanceof Error ? error.message : '请求失败'}`)
  } finally {
    savingRuleSetName.value = false
  }
}

function beginRuleSetReplacement(ruleSet: FreightRuleSet) {
  replacingRuleSetId.value = ruleSet.id
  ruleSetName.value = ruleSet.name
  selectedFile.value = undefined
  document.querySelector('#rule-set-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function cancelRuleSetReplacement() {
  replacingRuleSetId.value = ''
  ruleSetName.value = ''
  selectedFile.value = undefined
}

async function deleteRuleSet(ruleSet: FreightRuleSet) {
  deletingRuleSetId.value = ruleSet.id
  try {
    const response = await fetch(`/api/rules/${encodeURIComponent(ruleSet.id)}`, { method: 'DELETE' })
    if (!response.ok && response.status !== 404) throw new Error((await response.text()) || `HTTP ${response.status}`)
    if (loadedRuleSetId.value === ruleSet.id) remoteRulesStored.value = false
    if (replacingRuleSetId.value === ruleSet.id) cancelRuleSetReplacement()
    await refreshStoredRules(false)
    message.success(`规则集“${ruleSet.name}”已删除`)
  } catch (error) {
    message.error(`删除规则集失败：${error instanceof Error ? error.message : '请求失败'}`)
  } finally {
    deletingRuleSetId.value = ''
  }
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
  const hasRateServices = rateServices.value.length > 0
  const hasGenericRules = rules.value.length > 0
  if (hasRateServices) {
    if (!selectedCountry.value) {
      message.warning('请选择目的国家 / 地区')
      return
    }
    if (insure.value && servicesForSelectedZone.value.length > 0 && (!declaredValue.value || declaredValue.value <= 0)) {
      message.warning('选择保价服务后，请输入大于 0 的申报价值')
      return
    }
  } else if (hasGenericRules && !selectedCountry.value) {
    message.warning('请选择目的国家 / 地区')
    return
  } else if (hasGenericRules && !region.value?.trim()) {
    message.warning('请输入目的地区域')
    return
  }
  if (!Number.isFinite(weight.value) || weight.value <= 0) {
    message.warning('请输入大于 0 的重量')
    return
  }

  calculating.value = true
  freightResults.value = []
  feieQuoteResults.value = []
  feieQuoteError.value = ''
  result.value = undefined
  quotesModalOpen.value = true

  const destCode = feieDestCode.value.trim().toUpperCase()
  const feieRequest = destCode ? requestFeieQuotes(destCode, weight.value) : undefined
  feieQuoteLoading.value = Boolean(feieRequest)
  if (!destCode) feieQuoteError.value = '无法从所选目的国家 / 地区识别飞鹅国家代码，本次未发起飞鹅询价。'

  const localFailures: string[] = []
  try {
    if (hasRateServices) {
      const quotes: LocalFreightQuote[] = []
      for (const service of servicesForSelectedZone.value) {
        try {
          const quote = calculateFreightQuote(service, {
            country: selectedCountry.value,
            zone: selectedZone.value,
            actualWeight: weight.value,
            length: length.value,
            width: width.value,
            height: height.value,
            declaredValue: declaredValue.value,
            insure: insure.value,
            softPackaging: softPackaging.value,
          })
          quotes.push({ ...quote, ruleSetName: service.ruleSetName })
        } catch (error) {
          localFailures.push(`${service.name}: ${error instanceof Error ? error.message : '无法计算'}`)
        }
      }
      freightResults.value = quotes
    } else if (hasGenericRules) {
      const rule = rules.value.find((item) => item.region.toLocaleLowerCase() === region.value?.trim().toLocaleLowerCase())
      if (!rule) {
        localFailures.push(`未找到目的地区域「${region.value}」的运费规则`)
      } else {
        let price = rule.first_price
        let formula = `首重 ${rule.first_weight.toFixed(3)} kg：${money(rule.first_price)}`
        if (weight.value > rule.first_weight) {
          const quotient = (weight.value - rule.first_weight) / rule.additional_weight
          const units = Math.max(1, Math.ceil(quotient - 1e-10))
          price += units * rule.additional_price
          formula = `首费 ${money(rule.first_price)} + ceil((${weight.value} - ${rule.first_weight}) / ${rule.additional_weight}) × ${money(rule.additional_price)}`
        }
        result.value = { region: rule.region, weight: weight.value, price, formula, ruleSetName: rule.ruleSetName }
      }
    }

    if (feieRequest) {
      try {
        feieQuoteResults.value = await feieRequest
      } catch (error) {
        feieQuoteError.value = error instanceof Error ? error.message : '飞鹅报价请求失败'
      }
    }
    if (localFailures.length > 0) {
      message.warning(localFailures[0])
    }
    if (unifiedQuoteResults.value.length === 0 && !feieQuoteError.value) {
      feieQuoteError.value = '本次计算没有可展示的报价。'
    }
  } finally {
    feieQuoteLoading.value = false
    calculating.value = false
  }
}

function clearWorkbook() {
  sheets.value = []
  activeSheetName.value = ''
  selectedFile.value = undefined
  loadedFileName.value = ''
  loadedRuleSetName.value = ''
  loadedRuleSetId.value = ''
  uploadGenericRules.value = []
  uploadServices.value = []
  remoteRulesStored.value = false
  message.info('已清除本地预览；服务端规则不受影响')
}
</script>

<template>
  <main class="page-shell">
    <header class="topbar">
      <a class="brand" href="/" aria-label="运费计算器首页">
        <span class="brand-mark">运</span>
        <span>Freight<span class="brand-light">Desk</span></span>
      </a>
      <nav class="page-nav" aria-label="主导航">
        <button type="button" :class="{ active: currentPage === 'calculator' }" @click="openCalculator">获取规则并计算</button>
        <button type="button" :class="{ active: currentPage === 'upload' }" @click="openUploadPage">管理规则集</button>
      </nav>
      <span class="service-status"><i></i> {{ currentPage === 'upload' ? '规则集管理' : '服务端内存规则' }}</span>
    </header>

    <section class="hero">
      <div class="hero-copy">
        <div class="eyebrow">FREIGHT RATE WORKSPACE</div>
        <h1>{{ currentPage === 'upload' ? '管理规则集' : '获取规则并计算' }}</h1>
        <p>{{ currentPage === 'upload' ? '创建规则集、修改名称或报价内容，并管理服务端保存的规则' : '从服务端加载规则集，按目的地比较所有可达服务' }}</p>
      </div>
      <div class="hero-badge"><span>规则集</span><strong>{{ ruleSets.length }}</strong><small>个</small></div>
    </section>

    <section class="workspace single-view">
      <a-card v-if="currentPage === 'upload'" class="panel rules-manager-panel" :bordered="false">
        <div class="rules-heading">
          <div class="section-heading compact-heading">
            <div class="step-number">01</div>
            <div><h2>已保存的规则集</h2><p>共 {{ ruleSets.length }} 个规则集，可修改名称、替换报价内容或删除</p></div>
          </div>
          <a-button :loading="refreshingRules" @click="refreshStoredRules()">刷新列表</a-button>
        </div>
        <a-table
          :columns="ruleSetColumns"
          :data-source="ruleSets"
          :pagination="false"
          :locale="{ emptyText: '暂无规则集，请在下方创建规则集' }"
          row-key="id"
          size="small"
        >
          <template #bodyCell="{ column, record }">
            <div v-if="column.key === 'actions'" class="ruleset-row-actions">
              <a-button type="link" size="small" @click="openRuleSetNameEditor(record)">改名称</a-button>
              <a-button type="link" size="small" @click="beginRuleSetReplacement(record)">更新规则</a-button>
              <a-popconfirm title="确定删除该规则集？此操作不可撤销。" ok-text="删除" cancel-text="取消" @confirm="deleteRuleSet(record)">
                <a-button type="link" danger size="small" :loading="deletingRuleSetId === record.id">删除</a-button>
              </a-popconfirm>
            </div>
          </template>
        </a-table>
      </a-card>

      <a-card v-if="currentPage === 'upload'" id="rule-set-editor" class="panel upload-panel" :bordered="false">
        <div class="section-heading">
          <div class="step-number">02</div>
          <div>
            <h2>{{ replacingRuleSet ? `更新规则集：${replacingRuleSet.name}` : '创建规则集' }}</h2>
            <p>{{ replacingRuleSet ? '选择新的 Excel 报价工作簿以替换该规则集的规则内容' : '从 Excel 提取报价规则；原始工作簿仅在浏览器中读取' }}</p>
          </div>
          <a-button v-if="replacingRuleSet" @click="cancelRuleSetReplacement">取消更新</a-button>
        </div>
        <a-form-item label="规则集名称">
          <a-input v-model:value="ruleSetName" :placeholder="replacingRuleSet ? replacingRuleSet.name : '可自定义；留空时使用 Excel 文件名'" size="large" allow-clear />
        </a-form-item>
        <a-upload-dragger
          name="file"
          :before-upload="beforeUpload"
          :show-upload-list="false"
          :disabled="importing"
          class="upload-zone"
        >
          <div class="upload-icon">↑</div>
          <p class="upload-title">{{ importing ? '正在读取并保存规则…' : selectedFile ? '已选择 Excel 文件' : '点击或拖拽 Excel 文件到此处' }}</p>
          <p class="upload-subtitle">{{ uploadHint }}</p>
        </a-upload-dragger>
        <div class="upload-actions">
          <a-button type="primary" :loading="importing" :disabled="!selectedFile" @click="uploadSelectedFile">
            {{ importing ? '正在处理…' : replacingRuleSet ? '保存规则修改' : '创建规则集' }}
          </a-button>
        </div>
        <div class="format-tip">
          <span class="tip-icon">i</span>
          <span>支持 .xls / .xlsx，不要求特定表头或运费规则格式</span>
          <a-tooltip title="可以切换工作表查看全部内容。识别到云途、鼎力通或澜钧报价表时会提取目的地、可达服务、重量区间、每公斤运费、挂号费/处理费、计费重量规则与保价说明；其他表格也会尝试通用规则识别，失败不影响预览。">
            <span class="help-link">说明</span>
          </a-tooltip>
        </div>
      </a-card>

      <a-card v-if="currentPage === 'calculator'" class="panel calculator-panel" :bordered="false">
        <div class="section-heading calculator-heading">
          <div class="step-number">01</div>
          <div><h2>计算预估运费</h2><p>{{ rateServices.length ? `已加载 ${ruleSets.length} 个服务端规则集；选择目的地后比较所有可达服务` : '从服务端规则集中加载报价' }}</p></div>
          <a-button :loading="refreshingRules" @click="refreshStoredRules()">刷新规则</a-button>
        </div>

        <template v-if="rateServices.length">
          <a-form layout="vertical" @finish="calculate">
            <a-form-item label="目的国家 / 地区">
              <a-select v-model:value="selectedCountry" size="large" show-search option-filter-prop="label" placeholder="搜索或选择国家 / 地区">
                <a-select-option v-for="country in destinationOptions" :key="country.value" :value="country.value" :label="country.label">{{ country.label }}</a-select-option>
              </a-select>
            </a-form-item>
            <a-form-item v-if="availableZones.length" label="分区">
              <a-select v-model:value="selectedZone" size="large">
                <a-select-option v-for="zone in availableZones" :key="zone" :value="zone">{{ zone }}</a-select-option>
              </a-select>
            </a-form-item>
            <a-form-item label="实际重量 (kg)">
              <a-input-number v-model:value="weight" :min="0.001" :step="0.01" :precision="3" size="large" class="weight-input" />
            </a-form-item>
            <a-form-item label="美元兑人民币汇率（CNY / USD）">
              <a-input-number v-model:value="usdToCnyRate" :min="0.0001" :step="0.1" :precision="4" size="large" class="weight-input" />
            </a-form-item>
            <div class="dimension-inputs">
              <a-form-item label="长 (cm)"><a-input-number v-model:value="length" :min="0.1" :precision="1" size="large" class="weight-input" /></a-form-item>
              <a-form-item label="宽 (cm)"><a-input-number v-model:value="width" :min="0.1" :precision="1" size="large" class="weight-input" /></a-form-item>
              <a-form-item label="高 (cm)"><a-input-number v-model:value="height" :min="0.1" :precision="1" size="large" class="weight-input" /></a-form-item>
            </div>
            <a-form-item v-if="softPackageCondition" label="包装类型">
              <a-checkbox v-model:checked="softPackaging">软性包装；实重≤{{ softPackageCondition.maximumActualWeight }} kg 且长宽高之和＜{{ softPackageCondition.maximumDimensionSum }} cm 时可按实重计费</a-checkbox>
            </a-form-item>
            <a-form-item label="保价服务">
              <a-checkbox v-model:checked="insure" :disabled="!insuranceSupported">{{ insuranceSupported ? '对支持保价的服务按报价规则计费；其他服务仍会列出' : insuranceUnavailableText }}</a-checkbox>
            </a-form-item>
            <a-form-item v-if="insure" label="申报价值 (RMB)">
              <a-input-number v-model:value="declaredValue" :min="0.01" :precision="2" size="large" class="weight-input" />
            </a-form-item>
            <a-button type="primary" html-type="button" size="large" :loading="calculating" :disabled="!selectedCountry" class="calculate-button" @click="calculate">
              {{ servicesForSelectedZone.length ? `比较 ${servicesForSelectedZone.length} 个可达服务并查询飞鹅报价` : '查询飞鹅报价' }} <span class="button-arrow">→</span>
            </a-button>
          </a-form>

          <div v-if="selectedWeightSettings" class="yuntu-weight-rule">
            <strong>计费重量规则</strong>
            <span>{{ currentWeightRuleSummary }}。</span>
            <template v-for="service in servicesForSelectedZone" :key="service.id">
              <details v-if="service.weightPolicy">
                <summary>{{ service.name }} 的报价表重量说明</summary>
                <p>{{ service.weightPolicy }}</p>
              </details>
            </template>
          </div>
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
            <div class="yuntu-rate-heading">{{ selectedCountry }}{{ selectedZone ? ` · ${selectedZone}` : '' }} 的全部可达服务费率（{{ servicesForSelectedZone.length }} 个服务）</div>
            <a-table
              class="yuntu-rates-table"
              :columns="rateBandColumns"
              :data-source="availableRateBands"
              :pagination="false"
              :scroll="{ x: 'max-content' }"
              row-key="id"
              size="small"
            />
          </template>
          <p v-else class="no-local-rates">该目的地没有本地规则集服务，计算时将仅查询飞鹅报价。</p>
        </template>

        <template v-else-if="rules.length > 0">
          <a-form layout="vertical" @finish="calculate">
            <a-form-item label="目的国家 / 地区">
              <a-select v-model:value="selectedCountry" size="large" show-search option-filter-prop="label" placeholder="搜索或选择国家 / 地区">
                <a-select-option v-for="country in destinationOptions" :key="country.value" :value="country.value" :label="country.label">{{ country.label }}</a-select-option>
              </a-select>
            </a-form-item>
            <a-form-item label="目的地区域">
              <a-input v-model:value="region" placeholder="例如：中国大陆" size="large" allow-clear />
            </a-form-item>
            <a-form-item label="包裹重量 (kg)">
              <a-input-number v-model:value="weight" :min="0.01" :step="0.1" :precision="3" size="large" class="weight-input" placeholder="输入包裹重量" />
            </a-form-item>
            <a-button type="primary" html-type="button" size="large" :loading="calculating" :disabled="!selectedCountry" class="calculate-button" @click="calculate">
              计算运费并查询飞鹅报价 <span class="button-arrow">→</span>
            </a-button>
          </a-form>
        </template>
        <template v-else>
          <a-empty description="服务端暂无本地规则；仍可选择目的国家并直接查询报价" />
          <a-form layout="vertical" @finish="calculate">
            <a-form-item label="目的国家 / 地区">
              <a-select v-model:value="selectedCountry" size="large" show-search option-filter-prop="label" placeholder="搜索或选择国家 / 地区">
                <a-select-option v-for="country in destinationOptions" :key="country.value" :value="country.value" :label="country.label">{{ country.label }}</a-select-option>
              </a-select>
            </a-form-item>
            <a-form-item label="实际重量 (kg)">
              <a-input-number v-model:value="weight" :min="0.001" :step="0.01" :precision="3" size="large" class="weight-input" />
            </a-form-item>
            <a-button type="primary" html-type="button" size="large" :loading="calculating" :disabled="!selectedCountry" class="calculate-button" @click="calculate">
              查询飞鹅报价 <span class="button-arrow">→</span>
            </a-button>
          </a-form>
          <a-button class="calculate-button" @click="openUploadPage">前往管理规则集</a-button>
        </template>
      </a-card>
    </section>

    <a-modal
      v-model:open="editRuleSetModalOpen"
      title="修改规则集名称"
      :confirm-loading="savingRuleSetName"
      @ok="saveRuleSetName"
    >
      <a-form-item label="规则集名称">
        <a-input v-model:value="editingRuleSetName" maxlength="120" allow-clear />
      </a-form-item>
      <p class="edit-rule-set-hint">名称修改后会立即更新规则集列表；规则内容保持不变。</p>
    </a-modal>

    <a-modal
      v-model:open="quotesModalOpen"
      :title="feieQuoteLoading ? '本地规则与飞鹅报价 · 加载飞鹅报价中' : '本地规则与飞鹅报价'"
      width="1180px"
      wrap-class-name="quote-results-modal"
      :footer="null"
      destroy-on-close
    >
      <div class="quote-modal-summary">
        {{ selectedCountry || result?.region || feieDestCode }}{{ selectedZone ? ` · ${selectedZone}` : '' }} · {{ freightResults.length + (result ? 1 : 0) }} 个本地规则报价 · {{ feieQuoteLoading ? '飞鹅报价加载中' : `${feieQuoteResults.length} 个飞鹅报价` }}
      </div>
      <a-alert v-if="feieQuoteError" class="quote-feie-error" type="warning" show-icon :message="feieQuoteError" />
      <a-table
        v-if="unifiedQuoteResults.length"
        class="yuntu-quotes-table"
        :columns="unifiedQuoteColumns"
        :data-source="sortedUnifiedQuoteResults"
        :pagination="false"
        :scroll="{ x: 'max-content' }"
        row-key="key"
        size="small"
      >
        <template #headerCell="{ column }">
          <button
            v-if="column.key === 'freight' || column.key === 'total'"
            type="button"
            class="quote-sort-button"
            @click.stop="toggleQuoteSort(column.key)"
          >
            {{ column.title }}<span class="quote-sort-indicator">{{ quoteSortIndicator(column.key) }}</span>
          </button>
          <span v-else>{{ column.title }}</span>
        </template>
      </a-table>
      <a-empty v-else-if="!feieQuoteLoading" description="暂无可展示的报价" />
      <div v-if="unifiedQuoteResults.length" class="result-formula">本地报价按规则集计费规则估算；飞鹅报价由接口实时返回，金额按对应币种展示。估算可能不包含税费、偏远及其他附加费。</div>
    </a-modal>

    <a-card v-if="currentPage === 'upload'" class="panel preview-panel" :bordered="false">
      <div class="rules-heading">
        <div class="section-heading compact-heading">
          <div class="step-number">03</div>
          <div>
            <h2>Excel 全表预览</h2>
            <p>{{ activeSheet ? `${activeSheet.name} · ${activeSheet.rowCount} 行 × ${activeSheet.columnCount} 列` : '选择文件后显示工作簿内容' }}</p>
          </div>
        </div>
        <div class="preview-actions">
          <span v-if="loadedFileName" class="file-name">{{ loadedFileName }}</span>
          <span v-if="loadedFileName" class="rule-sync-status">规则集：{{ loadedRuleSetName }} · {{ remoteRulesStored ? '已存入服务端内存' : '未保存到服务端' }}</span>
          <a-button :disabled="sheets.length === 0" @click="clearWorkbook">清空预览</a-button>
        </div>
      </div>

      <div v-if="sheets.length" class="sheet-tabs">
        <button
          v-for="sheet in sheets"
          :key="sheet.name"
          type="button"
          :class="['sheet-tab', { active: activeSheetName === sheet.name }]"
          @click="activeSheetName = sheet.name"
        >
          {{ sheet.name }} <span>{{ sheet.rowCount }}</span>
        </button>
      </div>
      <a-table
        v-if="activeSheet"
        class="workbook-table"
        :columns="previewColumns"
        :data-source="activeSheet.rows"
        :pagination="false"
        :scroll="{ x: 'max-content', y: 560 }"
        :locale="{ emptyText: '当前工作表为空' }"
        row-key="row_number"
        size="small"
      />
      <a-empty v-else description="暂无 Excel 内容，请选择一个工作簿" />
    </a-card>
    <footer>原始 Excel 在浏览器本地读取 · 计算规则通过 API 保存到服务端进程内存</footer>
  </main>
</template>
