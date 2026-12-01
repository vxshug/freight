export interface FreightProvider {
  key: string
  name: string
}

/** A normalized row of a provider's rate table. Weight intervals are stored in kg. */
export interface FreightRateTier {
  id: string
  rowNumber: number
  country: string
  transitTime: string
  zone: string
  weightRange: string
  lowerWeight: number
  upperWeight: number
  weightIncrement?: number
  minimumWeight?: number
  ratePerKg: number
  perPieceFee: number
  feeName?: string
  insuranceDescription: string
  insuranceRate?: number
  insuranceMinimum?: number
}

export interface FirstAdditionalPricing {
  kind: 'first-additional'
  thresholdWeight: number
  firstWeight: number
  firstFee: number
  additionalRate: number
  increment: number
  label: string
}

/** Service pricing is either weight-tier × unit-rate, or first-weight plus continuation. */
export type FreightPricingModel =
  | { kind: 'per-kg-tier' }
  | FirstAdditionalPricing

export type VolumeWeightMode =
  | 'actual'
  | 'max'
  | 'threshold'
  | 'dimension-trigger'
  | 'half-volume'
  | 'half-volume-above'

/** Provider-specific rules used to derive billable weight from actual weight and dimensions. */
export interface WeightCalculationRule {
  volumetricDivisor: number
  volumeThresholdMultiplier?: number
  minimumWeight: number
  volumeWeightMode?: VolumeWeightMode
  dimensionTrigger?: {
    singleSideAbove?: number
    dimensionSumAbove?: number
  }
  volumeHalfWeightThreshold?: number
  actualWeightOnlyCondition?: {
    maximumActualWeight: number
    maximumDimensionSum: number
  }
}

/** Common service model used to normalize Yuntu, Dingli Tong, and Lanjun sheets. */
export interface FreightService {
  id: string
  provider: FreightProvider
  name: string
  weightPolicy: string
  bands: FreightRateTier[]
  feeName: string
  insuranceDescription?: string
  weightSettings?: Partial<WeightCalculationRule>
  pricingModel: FreightPricingModel
}

export interface GenericFreightRule {
  region: string
  first_weight: number
  first_price: number
  additional_weight: number
  additional_price: number
}

/** One parsed workbook's normalized calculation data; raw workbook cells are never included. */
export interface FreightRuleSet {
  id: string
  name: string
  version?: number
  providers: FreightProvider[]
  services: FreightService[]
  genericRules: GenericFreightRule[]
}

export interface FreightCalculationInput {
  country: string
  zone?: string
  actualWeight: number
  length?: number
  width?: number
  height?: number
  declaredValue?: number
  insure?: boolean
  softPackaging?: boolean
}

export interface FreightQuote {
  serviceName: string
  country: string
  zone: string
  weightRange: string
  actualWeight: number
  volumetricWeight?: number
  chargeableWeight: number
  volumetricDivisor: number
  weightIncrement?: number
  ratePerKg: number
  freight: number
  perPieceFee: number
  insuranceFee: number
  total: number
  insuranceDescription: string
  insuranceSupported: boolean
  feeName: string
  freightFormula: string
  weightMethod: string
}
