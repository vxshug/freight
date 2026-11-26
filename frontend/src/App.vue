<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { message } from 'ant-design-vue'
import zhCN from 'ant-design-vue/es/locale/zh_CN'
import type { FreightRuleSet } from './freight-types'
import { loadUsdToCnyRate } from './utils/format'
import CalculatorWorkspace, {
  type NamedFreightService,
  type NamedGenericFreightRule,
} from './components/CalculatorWorkspace.vue'
import RuleManagerWorkspace from './components/RuleManagerWorkspace.vue'

const antdTheme = {
  token: {
    colorPrimary: '#1d6b53',
    colorInfo: '#1d6b53',
    colorLink: '#1d6b53',
    colorLinkHover: '#165743',
    borderRadius: 8,
    fontFamily:
      "'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, sans-serif",
  },
}

const currentPage = ref<'calculator' | 'upload'>(
  window.location.pathname === '/upload-rules' ? 'upload' : 'calculator',
)
const ruleSets = ref<FreightRuleSet[]>([])
const refreshingRules = ref(false)
const backendStatus = ref<'loading' | 'connected' | 'error'>('loading')
const usdToCnyRate = ref<number | null>(loadUsdToCnyRate())

const rateServices = computed<NamedFreightService[]>(() =>
  ruleSets.value.flatMap((document) =>
    (document.services ?? []).map((service) => ({ ...service, ruleSetName: document.name })),
  ),
)

const rules = computed<NamedGenericFreightRule[]>(() =>
  ruleSets.value.flatMap((document) =>
    (document.genericRules ?? []).map((rule) => ({ ...rule, ruleSetName: document.name })),
  ),
)

const coveredCountryCount = computed(() => {
  const countries = new Set<string>()
  for (const service of rateServices.value) {
    for (const band of service.bands) {
      countries.add(band.country)
    }
  }
  return countries.size
})

watch(
  usdToCnyRate,
  (rate) => {
    if (rate === null || !Number.isFinite(rate) || rate <= 0) return
    try {
      window.localStorage.setItem('price-calc:usd-to-cny-rate', String(rate))
    } catch {
      // Keep the calculator usable when browser storage is unavailable.
    }
  },
  { immediate: true },
)

async function refreshStoredRules(showFeedback = true) {
  refreshingRules.value = true
  if (backendStatus.value === 'error') backendStatus.value = 'loading'
  try {
    const response = await fetch('/api/rules')
    if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`)
    const documents = (await response.json()) as FreightRuleSet[]
    if (!Array.isArray(documents)) throw new Error('服务器返回的规则集格式无效')
    ruleSets.value = documents
    backendStatus.value = 'connected'
    if (showFeedback) {
      message.success(`已同步 ${documents.length} 个规则集、${rateServices.value.length} 个可达服务`)
    }
  } catch (error) {
    backendStatus.value = 'error'
    if (showFeedback) {
      message.error(`读取服务端规则失败：${error instanceof Error ? error.message : '请求失败'}`)
    } else {
      message.warning('暂时无法连接规则服务；请确认后端已启动后刷新规则')
    }
  } finally {
    refreshingRules.value = false
  }
}

function openCalculator() {
  if (window.location.pathname !== '/') window.history.pushState({}, '', '/')
  currentPage.value = 'calculator'
}

function openUploadPage() {
  if (window.location.pathname !== '/upload-rules') window.history.pushState({}, '', '/upload-rules')
  currentPage.value = 'upload'
}

function syncPageFromPath() {
  currentPage.value = window.location.pathname === '/upload-rules' ? 'upload' : 'calculator'
}

onMounted(() => {
  window.addEventListener('popstate', syncPageFromPath)
  void refreshStoredRules(false)
})

onUnmounted(() => {
  window.removeEventListener('popstate', syncPageFromPath)
})
</script>

<template>
  <a-config-provider :locale="zhCN" :theme="antdTheme">
    <main class="page-shell">
      <header class="topbar">
        <a class="brand" href="/" aria-label="运费计算器首页" @click.prevent="openCalculator">
          <span class="brand-mark">运</span>
          <span>Freight<span class="brand-light">Desk</span></span>
        </a>

        <nav class="page-nav" aria-label="主导航">
          <button
            type="button"
            :class="{ active: currentPage === 'calculator' }"
            @click="openCalculator"
          >
            运费计算与比价
          </button>
          <button
            type="button"
            :class="{ active: currentPage === 'upload' }"
            @click="openUploadPage"
          >
            管理规则集
            <span class="nav-count">{{ ruleSets.length }}</span>
          </button>
        </nav>

        <button
          type="button"
          :class="['service-status', backendStatus]"
          :title="backendStatus === 'error' ? '点击重试连接' : '点击刷新规则集'"
          @click="refreshStoredRules(true)"
        >
          <i></i>
          <span v-if="refreshingRules || backendStatus === 'loading'">规则同步中…</span>
          <span v-else-if="backendStatus === 'error'">规则服务未连接 · 重试</span>
          <span v-else>已连接 · {{ rateServices.length }} 项服务</span>
        </button>
      </header>

      <section class="hero">
        <div class="hero-copy">
          <div class="eyebrow">FREIGHT RATE WORKSPACE</div>
          <h1>{{ currentPage === 'upload' ? '规则集与工作簿管理' : '国际运费计算与比价' }}</h1>
          <p>
            {{
              currentPage === 'upload'
                ? '在浏览器本地解析与预览 Excel 报价表，将归一化规则同步至服务端'
                : '按目的地与包裹参数，同时对比本地报价表与飞蛾实时接口报价'
            }}
          </p>
        </div>

        <div class="hero-stats" aria-label="规则库概览">
          <div class="hero-stat-item">
            <span>规则集</span>
            <strong>{{ ruleSets.length }}</strong>
          </div>
          <div class="hero-stat-divider"></div>
          <div class="hero-stat-item">
            <span>可达服务</span>
            <strong>{{ rateServices.length }}</strong>
          </div>
          <div class="hero-stat-divider"></div>
          <div class="hero-stat-item">
            <span>覆盖国家</span>
            <strong>{{ coveredCountryCount }}</strong>
          </div>
        </div>
      </section>

      <CalculatorWorkspace
        v-show="currentPage === 'calculator'"
        :rule-sets="ruleSets"
        :rate-services="rateServices"
        :rules="rules"
        :refreshing-rules="refreshingRules"
        :usd-to-cny-rate="usdToCnyRate"
        @refresh="refreshStoredRules(true)"
        @open-upload="openUploadPage"
        @update:usd-to-cny-rate="usdToCnyRate = $event"
      />

      <RuleManagerWorkspace
        v-show="currentPage === 'upload'"
        :rule-sets="ruleSets"
        :refreshing-rules="refreshingRules"
        @refresh="refreshStoredRules($event ?? false)"
        @open-calculator="openCalculator"
      />

      <footer>
        原始 Excel 仅在浏览器本地读取与预览 · 归一化计算规则通过 API 保存在服务端进程内存或指定数据目录
      </footer>
    </main>
  </a-config-provider>
</template>
