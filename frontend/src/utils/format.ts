export interface FeieQuote {
  key: string
  routeName: string
  routeCode: string
  chargeWeight: number
  fee: number
  otherFee: number
  currency: string
}

export function money(value: number): string {
  return `¥${value.toFixed(2)}`
}

export function usdMoney(value: number, usdToCnyRate: number | null): string {
  if (usdToCnyRate === null || !Number.isFinite(usdToCnyRate) || usdToCnyRate <= 0) return '—'
  return `$${(value / usdToCnyRate).toFixed(2)}`
}

export function feieMoney(value: number, currency: string): string {
  const normalizedCurrency = currency.toUpperCase()
  const prefix = normalizedCurrency === 'RMB' || normalizedCurrency === 'CNY' ? '¥' : `${currency} `
  return `${prefix}${value.toFixed(2)}`
}

export function feieUsdMoney(value: number, currency: string, usdToCnyRate: number | null): string {
  const normalizedCurrency = currency.toUpperCase()
  if (normalizedCurrency === 'USD') return `$${value.toFixed(2)}`
  if (normalizedCurrency === 'RMB' || normalizedCurrency === 'CNY') return usdMoney(value, usdToCnyRate)
  return '—'
}

export function amountInCny(value: number, currency: string, usdToCnyRate: number | null): number {
  const normalizedCurrency = currency.toUpperCase()
  if (normalizedCurrency === 'USD' && usdToCnyRate && usdToCnyRate > 0) {
    return value * usdToCnyRate
  }
  return value
}

export function inferFeieDestCode(country: string): string {
  const trimmed = country.trim()
  const codeInParens = trimmed.match(/\(([A-Za-z]{2})\)\s*$/)
  if (codeInParens) return codeInParens[1].toUpperCase()
  const normalized = trimmed.toLocaleLowerCase().replace(/[\s_-]/g, '')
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

export function parseFeieQuotes(payload: unknown): FeieQuote[] {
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

export function columnName(index: number): string {
  let name = ''
  while (index > 0) {
    const remainder = (index - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    index = Math.floor((index - 1) / 26)
  }
  return name
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function loadUsdToCnyRate(): number {
  try {
    const storedRate = Number(window.localStorage.getItem('price-calc:usd-to-cny-rate'))
    return Number.isFinite(storedRate) && storedRate > 0 ? storedRate : 6.7
  } catch {
    return 6.7
  }
}
