<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { message, type TableColumnsType, type UploadProps } from 'ant-design-vue'
import type { FreightRuleSet, FreightService, GenericFreightRule } from '../freight-types'
import {
  getLocationDatabaseStatus,
  importPostalCodeFile,
  importPostalCodeFromApi,
  type ImportProgress,
  type LocationDatabaseStatus,
} from '../utils/location-database'
import { columnName, formatFileSize } from '../utils/format'
import { readWorkbook, type PreviewRow, type PreviewSheet } from '../utils/workbook'

const props = defineProps<{
  ruleSets: FreightRuleSet[]
  refreshingRules: boolean
}>()

const emit = defineEmits<{
  refresh: [showFeedback?: boolean]
  openCalculator: []
}>()

const ruleSetFilter = ref('')
const editingRuleSet = ref<FreightRuleSet>()
const editingRuleSetName = ref('')
const editRuleSetModalOpen = ref(false)
const savingRuleSetName = ref(false)
const deletingRuleSetId = ref('')
const renameInputRef = ref<{ focus?: () => void }>()

const replacingRuleSetId = ref('')
const ruleSetName = ref('')
const selectedFile = ref<File>()
const parsingWorkbook = ref(false)
const importing = ref(false)
const importingLocations = ref(false)
const locationImportProgress = ref<ImportProgress>({ phase: 'download', records: 0, bytesRead: 0, totalBytes: 0 })
const locationImportPercent = computed(() => locationImportProgress.value.totalBytes > 0
  ? Math.min(100, Math.floor(locationImportProgress.value.bytesRead * 100 / locationImportProgress.value.totalBytes))
  : 0)
const locationDatabaseStatus = ref<LocationDatabaseStatus>({
  imported: false,
  version: 0,
  syncNeeded: false,
  countryCount: 0,
  recordCount: 0,
})

const sheets = ref<PreviewSheet[]>([])
const activeSheetName = ref('')
const loadedFileName = ref('')
const loadedRuleSetName = ref('')
const loadedRuleSetId = ref('')
const draftRuleSetId = ref('')
const loadedRuleSetVersion = ref(0)
const draftNeedsSync = ref(false)
const nextDraftVersion = computed(() => loadedRuleSetVersion.value + 1)
const uploadServices = ref<FreightService[]>([])
const uploadGenericRules = ref<GenericFreightRule[]>([])
const remoteRulesStored = ref(false)
const sheetSearchQuery = ref('')

const replacingRuleSet = computed(() =>
  props.ruleSets.find((ruleSet) => ruleSet.id === replacingRuleSetId.value),
)

const filteredRuleSets = computed(() => {
  const query = ruleSetFilter.value.trim().toLocaleLowerCase()
  if (!query) return props.ruleSets
  return props.ruleSets.filter((item) => {
    const providerMatch = item.providers?.some((p) => p.name.toLocaleLowerCase().includes(query))
    const serviceMatch = item.services?.some((s) => s.name.toLocaleLowerCase().includes(query))
    return item.name.toLocaleLowerCase().includes(query) || Boolean(providerMatch) || Boolean(serviceMatch)
  })
})

const activeSheet = computed(() =>
  sheets.value.find((sheet) => sheet.name === activeSheetName.value),
)

const filteredPreviewRows = computed<PreviewRow[]>(() => {
  const sheet = activeSheet.value
  if (!sheet) return []
  const query = sheetSearchQuery.value.trim().toLocaleLowerCase()
  if (!query) return sheet.rows
  return sheet.rows.filter((row) =>
    Object.entries(row).some(([key, val]) =>
      key !== 'row_number' && String(val ?? '').toLocaleLowerCase().includes(query),
    ),
  )
})

const detectedProvidersSummary = computed(() => {
  const providers = [...new Set(uploadServices.value.map((service) => service.provider.name))]
  const countries = new Set(uploadServices.value.flatMap((service) => service.bands.map((band) => band.country)))
  return {
    providers,
    serviceCount: uploadServices.value.length,
    countryCount: countries.size,
    genericCount: uploadGenericRules.value.length,
  }
})

const ruleSetColumns: TableColumnsType<FreightRuleSet> = [
  { title: '规则集名称', dataIndex: 'name', key: 'name', width: 240, ellipsis: true },
  { title: '服务商 / 类型', key: 'providers', width: 200 },
  { title: '可达服务', key: 'services', width: 95, customRender: ({ record }) => record.services?.length ?? 0 },
  { title: '通用规则', key: 'genericRules', width: 95, customRender: ({ record }) => record.genericRules?.length ?? 0 },
  { title: '版本 / 同步状态', key: 'versionSync', width: 170 },
  { title: '操作', key: 'actions', width: 220 },
]

async function refreshLocationDatabaseStatus() {
  try {
    locationDatabaseStatus.value = await getLocationDatabaseStatus()
  } catch (error) {
    message.warning(`读取本地国家地区库状态失败：${error instanceof Error ? error.message : 'IndexedDB 不可用'}`)
  }
}

async function runLocationDatabaseImport(
  runImport: (onProgress: (progress: ImportProgress) => void) => Promise<LocationDatabaseStatus>,
  initialProgress: ImportProgress,
) {
  importingLocations.value = true
  locationImportProgress.value = initialProgress
  try {
    locationDatabaseStatus.value = await runImport((progress) => {
      locationImportProgress.value = progress
    })
    message.success(`邮编数据已导入浏览器 IndexedDB：${locationDatabaseStatus.value.recordCount.toLocaleString()} 条记录，覆盖 ${locationDatabaseStatus.value.countryCount} 个国家 / 地区`)
  } catch (error) {
    message.error(`邮编数据导入失败：${error instanceof Error ? error.message : '未知错误'}`)
    try {
      locationDatabaseStatus.value = await getLocationDatabaseStatus()
    } catch {
      locationDatabaseStatus.value = {
        imported: false,
        version: 0,
        syncNeeded: false,
        countryCount: 0,
        recordCount: 0,
      }
    }
  } finally {
    importingLocations.value = false
  }
}

function importLocationDatabase(file: File) {
  void runLocationDatabaseImport(
    (onProgress) => importPostalCodeFile(file, onProgress),
    { phase: 'import', records: 0, bytesRead: 0, totalBytes: file.size },
  )
}

function importLocationDatabaseFromApi() {
  void runLocationDatabaseImport(importPostalCodeFromApi, {
    phase: 'download',
    records: 0,
    bytesRead: 0,
    totalBytes: 0,
  })
}

const beforeLocationUpload: UploadProps['beforeUpload'] = (file) => {
  importLocationDatabase(file as File)
  return false
}

const previewColumns = computed<TableColumnsType<PreviewRow>>(() => {
  if (!activeSheet.value) return []
  return [
    { title: '行', dataIndex: 'row_number', key: 'row_number', fixed: 'left', width: 64 },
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

function newRuleSetId() {
  return `ruleset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function countriesForRuleSet(ruleSet: FreightRuleSet): string[] {
  return [...new Set((ruleSet.services ?? []).flatMap((service) => service.bands.map((band) => band.country)))]
}

function providerTagClass(name: string) {
  if (name === '云途') return 'tag-yuntu'
  if (name === '鼎力通') return 'tag-dingli'
  if (name === '澜钧') return 'tag-lanjun'
  return 'tag-generic'
}

async function handleFileSelect(file: File) {
  selectedFile.value = file
  parsingWorkbook.value = true
  sheetSearchQuery.value = ''
  try {
    const parsed = await readWorkbook(file)
    sheets.value = parsed.sheets
    uploadGenericRules.value = parsed.rules
    uploadServices.value = parsed.rateServices
    activeSheetName.value = parsed.sheets[0]?.name ?? ''
    loadedFileName.value = file.name
    const replacementTarget = replacingRuleSet.value
    loadedRuleSetName.value = ruleSetName.value.trim() || replacementTarget?.name || file.name.replace(/\.[^.]+$/, '').trim() || file.name
    loadedRuleSetId.value = ''
    draftRuleSetId.value = replacementTarget?.id ?? newRuleSetId()
    loadedRuleSetVersion.value = replacementTarget?.version ?? 0
    draftNeedsSync.value = true
    remoteRulesStored.value = false

    const totalRows = parsed.sheets.reduce((total, sheet) => total + sheet.rowCount, 0)
    message.success(`已读取 ${parsed.sheets.length} 个工作表（共 ${totalRows} 行），可在下方预览`)
  } catch (error) {
    selectedFile.value = undefined
    message.error(error instanceof Error ? `Excel 读取失败：${error.message}` : 'Excel 读取失败')
  } finally {
    parsingWorkbook.value = false
  }
}

const beforeUpload: UploadProps['beforeUpload'] = (file) => {
  void handleFileSelect(file as File)
  return false
}

async function saveRulesToServer(
  id: string,
  name: string,
  services: FreightService[],
  genericRules: GenericFreightRule[],
): Promise<FreightRuleSet> {
  const providers = [...new Map(services.map((service) => [service.provider.key, service.provider])).values()]
  const ruleSet: FreightRuleSet = {
    id,
    name,
    providers,
    services,
    genericRules,
  }
  const response = await fetch(`/api/rules/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ruleSet),
  })
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`)
  return await response.json() as FreightRuleSet
}

async function uploadSelectedFile() {
  const file = selectedFile.value
  if (!file) {
    message.warning('请先选择 Excel 文件')
    return
  }

  const replacementTarget = replacingRuleSetId.value
    ? props.ruleSets.find((item) => item.id === replacingRuleSetId.value)
    : undefined
  if (replacingRuleSetId.value && !replacementTarget) {
    message.error('所选规则集已不存在，请刷新规则集列表后重试')
    return
  }

  importing.value = true
  const customRuleSetName = ruleSetName.value.trim()
  const effectiveRuleSetName =
    customRuleSetName || replacementTarget?.name || file.name.replace(/\.[^.]+$/, '').trim() || file.name
  const ruleSetId = replacementTarget?.id || draftRuleSetId.value || newRuleSetId()

  try {
    const savedRuleSet = await saveRulesToServer(ruleSetId, effectiveRuleSetName, uploadServices.value, uploadGenericRules.value)
    loadedRuleSetName.value = effectiveRuleSetName
    loadedRuleSetId.value = savedRuleSet.id
    draftRuleSetId.value = savedRuleSet.id
    loadedRuleSetVersion.value = savedRuleSet.version ?? loadedRuleSetVersion.value + 1
    draftNeedsSync.value = false
    remoteRulesStored.value = true
    selectedFile.value = undefined
    replacingRuleSetId.value = ''
    ruleSetName.value = ''
    message.success(`规则集“${effectiveRuleSetName}”已保存到服务端`)
    emit('refresh', false)
  } catch (error) {
    message.warning(`本地预览可用，但服务端规则保存失败：${error instanceof Error ? error.message : '请求失败'}`)
  } finally {
    importing.value = false
  }
}

async function openRuleSetNameEditor(ruleSet: FreightRuleSet) {
  editingRuleSet.value = ruleSet
  editingRuleSetName.value = ruleSet.name
  editRuleSetModalOpen.value = true
  await nextTick()
  renameInputRef.value?.focus?.()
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
    const updatedRuleSet = await response.json() as FreightRuleSet
    if (loadedRuleSetId.value === ruleSet.id) {
      loadedRuleSetName.value = name
      loadedRuleSetVersion.value = updatedRuleSet.version ?? ruleSet.version ?? 1
      remoteRulesStored.value = true
    }
    if (draftNeedsSync.value && draftRuleSetId.value === ruleSet.id) {
      loadedRuleSetVersion.value = updatedRuleSet.version ?? (ruleSet.version ?? 1) + 1
    }
    if (replacingRuleSetId.value === ruleSet.id) ruleSetName.value = name
    emit('refresh', false)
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
  document.querySelector('#rule-set-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function cancelRuleSetReplacement() {
  const cancelledId = replacingRuleSetId.value
  if (draftNeedsSync.value && draftRuleSetId.value === cancelledId) {
    // Keep the locally parsed workbook as a new rule set instead of overwriting the cancelled target.
    draftRuleSetId.value = newRuleSetId()
    loadedRuleSetVersion.value = 0
    loadedRuleSetName.value = loadedFileName.value.replace(/\.[^.]+$/, '').trim() || loadedFileName.value
  }
  replacingRuleSetId.value = ''
  ruleSetName.value = ''
}

async function deleteRuleSet(ruleSet: FreightRuleSet) {
  deletingRuleSetId.value = ruleSet.id
  try {
    const response = await fetch(`/api/rules/${encodeURIComponent(ruleSet.id)}`, { method: 'DELETE' })
    if (!response.ok && response.status !== 404) throw new Error((await response.text()) || `HTTP ${response.status}`)
    if (loadedRuleSetId.value === ruleSet.id) {
      remoteRulesStored.value = false
      loadedRuleSetId.value = ''
      loadedRuleSetVersion.value = 0
    }
    if (draftNeedsSync.value && draftRuleSetId.value === ruleSet.id) {
      draftRuleSetId.value = newRuleSetId()
      loadedRuleSetVersion.value = 0
    }
    if (replacingRuleSetId.value === ruleSet.id) cancelRuleSetReplacement()
    emit('refresh', false)
    message.success(`规则集“${ruleSet.name}”已删除`)
  } catch (error) {
    message.error(`删除规则集失败：${error instanceof Error ? error.message : '请求失败'}`)
  } finally {
    deletingRuleSetId.value = ''
  }
}

function clearSelection() {
  selectedFile.value = undefined
}

onMounted(() => {
  void refreshLocationDatabaseStatus()
})

function clearWorkbook() {
  sheets.value = []
  activeSheetName.value = ''
  selectedFile.value = undefined
  loadedFileName.value = ''
  loadedRuleSetName.value = ''
  loadedRuleSetId.value = ''
  draftRuleSetId.value = ''
  loadedRuleSetVersion.value = 0
  draftNeedsSync.value = false
  uploadGenericRules.value = []
  uploadServices.value = []
  remoteRulesStored.value = false
  sheetSearchQuery.value = ''
  message.info('已清除本地预览；服务端规则不受影响')
}
</script>

<template>
  <div class="manager-stack">
    <a-card class="panel location-import-panel" :bordered="false">
      <div class="location-import-content">
        <div class="location-import-copy">
          <div class="section-heading compact-heading">
            <div class="step-number">ZIP</div>
            <div>
              <h2>国家 / 邮编地址数据库</h2>
              <p>
                {{ locationDatabaseStatus.imported
                  ? `本机 IndexedDB v${locationDatabaseStatus.version}：${locationDatabaseStatus.recordCount.toLocaleString()} 条邮编记录，覆盖 ${locationDatabaseStatus.countryCount} 个国家 / 地区`
                  : '可从 GeoNames API 获取邮编数据，也可选择本地 allCountries.txt 文件导入' }}
              </p>
            </div>
          </div>
          <p class="location-import-note">
            可通过后端 API 从 GeoNames 下载最新数据包（压缩约 20 MB），也可选本地 TXT 文件。数据在浏览器中流式解压并分批写入 IndexedDB，不上传服务器；导入后查询可离线使用。每次成功导入版本号 +1；本地导入标记为待同步，通过 API 导入后标记为已同步。
          </p>
          <div class="location-data-version">
            <template v-if="locationDatabaseStatus.imported">
              <span class="version-label">数据库 v{{ locationDatabaseStatus.version }}</span>
              <span :class="['sync-status-pill', locationDatabaseStatus.syncNeeded ? 'pending' : 'synced']">
                {{ locationDatabaseStatus.syncNeeded ? '待通过 API 同步' : '已通过 API 同步' }}
              </span>
              <span class="location-data-source">
                来源：{{ locationDatabaseStatus.source === 'geonames-api' ? 'GeoNames API' : '本地 TXT' }}
              </span>
            </template>
            <span v-else class="location-data-source">邮编数据库尚未导入</span>
          </div>
          <div v-if="importingLocations" class="location-import-progress">
            <a-progress :percent="locationImportPercent" size="small" />
            <span>
              {{ locationImportProgress.phase === 'download' ? '下载 GeoNames 数据包' : '导入邮编记录' }} ·
              {{ locationImportProgress.records.toLocaleString() }} 条 ·
              {{ formatFileSize(locationImportProgress.bytesRead) }} / {{ formatFileSize(locationImportProgress.totalBytes) }}
            </span>
          </div>
        </div>
        <div class="location-import-action">
          <a-button
            type="primary"
            :loading="importingLocations"
            :disabled="importingLocations"
            @click="importLocationDatabaseFromApi"
          >
            {{ importingLocations
              ? locationImportProgress.phase === 'download' ? '正在从 API 下载…' : '正在导入…'
              : '从 GeoNames API 获取并导入' }}
          </a-button>
          <a-upload
            accept=".txt,text/plain"
            :before-upload="beforeLocationUpload"
            :show-upload-list="false"
            :disabled="importingLocations"
          >
            <a-button :disabled="importingLocations">从本地选择 TXT</a-button>
          </a-upload>
          <span v-if="locationDatabaseStatus.imported && locationDatabaseStatus.importedAt" class="location-import-date">
            导入时间：{{ new Date(locationDatabaseStatus.importedAt).toLocaleString() }}
          </span>
        </div>
      </div>
    </a-card>

    <a-card class="panel rules-manager-panel" :bordered="false">
      <div class="rules-heading">
        <div class="section-heading compact-heading">
          <div class="step-number">01</div>
          <div>
            <h2>已保存的规则集</h2>
            <p>共 {{ ruleSets.length }} 个规则集；保存修改或改名时版本号自动 +1，本地未同步草稿会标记“待同步”</p>
          </div>
        </div>
        <div class="rules-heading-actions">
          <a-input
            v-if="ruleSets.length > 3"
            v-model:value="ruleSetFilter"
            placeholder="筛选规则集…"
            size="small"
            allow-clear
            class="ruleset-filter-input"
          />
          <a-button size="small" :loading="refreshingRules" @click="emit('refresh', true)">刷新列表</a-button>
          <a-button v-if="ruleSets.length > 0" type="primary" ghost size="small" @click="emit('openCalculator')">
            前往比价 →
          </a-button>
        </div>
      </div>

      <a-table
        :columns="ruleSetColumns"
        :data-source="filteredRuleSets"
        :pagination="false"
        :locale="{ emptyText: '暂无已保存规则集，请在下方上传 Excel 创建' }"
        :scroll="{ x: 990 }"
        row-key="id"
        size="small"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div class="ruleset-name-cell">
              <span class="ruleset-title">{{ record.name }}</span>
              <span v-if="replacingRuleSetId === record.id" class="replacing-badge">更新中</span>
            </div>
          </template>

          <template v-else-if="column.key === 'providers'">
            <div class="provider-pills">
              <span
                v-for="provider in record.providers ?? []"
                :key="provider.key"
                :class="['source-pill', providerTagClass(provider.name)]"
              >
                {{ provider.name }}
              </span>
              <span v-if="!(record.providers?.length) && (record.genericRules?.length ?? 0) > 0" class="source-pill tag-generic">
                通用首续重
              </span>
              <span v-if="!(record.providers?.length) && !(record.genericRules?.length)" class="muted-dash">—</span>
            </div>
          </template>

          <div v-else-if="column.key === 'versionSync'" class="version-sync-cell">
            <span class="version-label">v{{ record.version ?? 1 }}</span>
            <span v-if="draftNeedsSync && draftRuleSetId === record.id" class="sync-status-pill pending">
              待同步 → v{{ nextDraftVersion }}
            </span>
            <span v-else class="sync-status-pill synced">已同步</span>
          </div>

          <div v-else-if="column.key === 'actions'" class="ruleset-row-actions">
            <a-button type="link" size="small" @click="openRuleSetNameEditor(record)">改名称</a-button>
            <a-button type="link" size="small" @click="beginRuleSetReplacement(record)">更新规则</a-button>
            <a-popconfirm
              title="确定删除该规则集？此操作不可撤销。"
              ok-text="删除"
              cancel-text="取消"
              @confirm="deleteRuleSet(record)"
            >
              <a-button type="link" danger size="small" :loading="deletingRuleSetId === record.id">删除</a-button>
            </a-popconfirm>
          </div>
        </template>

        <template #expandedRowRender="{ record }">
          <div class="ruleset-expand">
            <div v-if="(record.services?.length ?? 0) > 0" class="ruleset-expand-block">
              <span class="detail-label">包含可达服务 ({{ record.services.length }})</span>
              <div class="expand-tags">
                <a-tag v-for="service in record.services" :key="service.id" :bordered="false">
                  {{ service.name }}
                </a-tag>
              </div>
            </div>
            <div v-if="countriesForRuleSet(record).length > 0" class="ruleset-expand-block">
              <span class="detail-label">覆盖目的地 ({{ countriesForRuleSet(record).length }})</span>
              <div class="expand-tags">
                <a-tag v-for="country in countriesForRuleSet(record).slice(0, 24)" :key="country" color="green" :bordered="false">
                  {{ country }}
                </a-tag>
                <span v-if="countriesForRuleSet(record).length > 24" class="more-countries">
                  等共 {{ countriesForRuleSet(record).length }} 个国家 / 地区
                </span>
              </div>
            </div>
            <div v-if="(record.genericRules?.length ?? 0) > 0" class="ruleset-expand-block">
              <span class="detail-label">通用规则区域 ({{ record.genericRules.length }})</span>
              <div class="expand-tags">
                <a-tag v-for="rule in record.genericRules.slice(0, 20)" :key="rule.region" :bordered="false">
                  {{ rule.region }}
                </a-tag>
              </div>
            </div>
          </div>
        </template>
      </a-table>
    </a-card>

    <a-card id="rule-set-editor" class="panel upload-panel" :bordered="false">
      <div class="section-heading">
        <div class="step-number">02</div>
        <div class="heading-grow">
          <h2>{{ replacingRuleSet ? `更新规则集：${replacingRuleSet.name}` : '导入 Excel 创建规则集' }}</h2>
          <p>
            {{
              replacingRuleSet
                ? '选择新的 Excel 报价工作簿，在浏览器本地解析并替换该规则集'
                : '支持本地即时预览所有工作表；点击保存按钮后才会写入服务端规则库'
            }}
          </p>
        </div>
        <span v-if="draftNeedsSync" class="draft-sync-indicator">本地草稿 v{{ nextDraftVersion }} · 待同步</span>
        <a-button v-if="replacingRuleSet" size="small" @click="cancelRuleSetReplacement">取消更新</a-button>
      </div>

      <div class="upload-grid">
        <div class="upload-form-column">
          <a-form-item label="规则集名称">
            <a-input
              v-model:value="ruleSetName"
              :placeholder="replacingRuleSet ? replacingRuleSet.name : '可自定义；留空时自动使用 Excel 文件名'"
              size="large"
              allow-clear
            />
          </a-form-item>

          <a-upload-dragger
            name="file"
            accept=".xls,.xlsx,.xlsm"
            :before-upload="beforeUpload"
            :show-upload-list="false"
            :disabled="importing || parsingWorkbook"
            class="upload-zone"
          >
            <div class="upload-icon">{{ parsingWorkbook ? '…' : '↑' }}</div>
            <p class="upload-title">
              {{
                parsingWorkbook
                  ? '正在本地解析工作簿…'
                  : selectedFile
                    ? `已就绪：${selectedFile.name}`
                    : '点击或拖拽 Excel 文件 (.xls / .xlsx) 到此处'
              }}
            </p>
            <p class="upload-subtitle">
              {{
                selectedFile
                  ? `${formatFileSize(selectedFile.size)} · 已完成本地解析，点击右侧或下方按钮保存到服务端`
                  : '原始 Excel 文件仅在浏览器内存读取，不会上传原始表格'
              }}
            </p>
          </a-upload-dragger>
        </div>

        <div class="upload-summary-column">
          <div class="detection-box">
            <div class="detection-box-title">本地解析与规则识别</div>
            <template v-if="loadedFileName">
              <div class="detection-stats">
                <div class="detection-stat">
                  <span>工作表</span>
                  <strong>{{ sheets.length }} 个</strong>
                </div>
                <div class="detection-stat">
                  <span>识别服务</span>
                  <strong>{{ detectedProvidersSummary.serviceCount }} 项</strong>
                </div>
                <div class="detection-stat">
                  <span>覆盖国家</span>
                  <strong>{{ detectedProvidersSummary.countryCount }} 个</strong>
                </div>
                <div class="detection-stat">
                  <span>通用规则</span>
                  <strong>{{ detectedProvidersSummary.genericCount }} 条</strong>
                </div>
              </div>
              <div v-if="detectedProvidersSummary.providers.length" class="detected-provider-row">
                <span>已识别模板：</span>
                <span
                  v-for="provider in detectedProvidersSummary.providers"
                  :key="provider"
                  :class="['source-pill', providerTagClass(provider)]"
                >
                  {{ provider }}
                </span>
              </div>
              <p v-else-if="detectedProvidersSummary.genericCount === 0" class="detection-note">
                未识别到云途、鼎力通、澜钧或通用首续重表头，但仍可在下方完整预览全部工作表单元格。
              </p>
            </template>
            <p v-else class="detection-placeholder">
              选择 Excel 工作簿后，将立即在浏览器中展示工作表结构，并自动检测云途、鼎力通、澜钧及通用运费规则。
            </p>
          </div>

          <div class="upload-actions">
            <a-button v-if="selectedFile" :disabled="importing" @click="clearSelection">清除待传文件</a-button>
            <a-button
              type="primary"
              size="large"
              :loading="importing"
              :disabled="!selectedFile || parsingWorkbook"
              @click="uploadSelectedFile"
            >
              {{ importing ? '正在同步…' : draftNeedsSync ? `同步并保存 v${nextDraftVersion}` : replacingRuleSet ? '保存规则修改' : '保存为规则集' }}
            </a-button>
          </div>

          <div class="format-tip">
            <span class="tip-icon">i</span>
            <span>支持任意 .xls / .xlsx 预览，识别失败不影响预览</span>
            <a-tooltip title="识别到云途、鼎力通或澜钧报价表时会提取目的地、可达服务、重量区间、每公斤运费、挂号费/处理费、计费重量规则与保价说明；其他表格也会尝试首重/续重识别。">
              <span class="help-link">格式说明</span>
            </a-tooltip>
          </div>
        </div>
      </div>
    </a-card>

    <a-card class="panel preview-panel" :bordered="false">
      <div class="rules-heading">
        <div class="section-heading compact-heading">
          <div class="step-number">03</div>
          <div>
            <h2>Excel 全表预览</h2>
            <p>
              {{
                activeSheet
                  ? `${activeSheet.name} · ${activeSheet.rowCount} 行 × ${activeSheet.columnCount} 列${sheetSearchQuery.trim() ? `（匹配 ${filteredPreviewRows.length} 行）` : ''}`
                  : '选择文件后立即显示所有工作表内容'
              }}
            </p>
          </div>
        </div>
        <div class="preview-actions">
          <span v-if="loadedFileName" class="file-name" :title="loadedFileName">{{ loadedFileName }}</span>
          <span v-if="loadedFileName" :class="['sync-pill', remoteRulesStored ? 'synced' : 'local']">
            {{ remoteRulesStored
              ? `v${loadedRuleSetVersion} · 已同步：${loadedRuleSetName}`
              : draftNeedsSync ? `v${nextDraftVersion} · 待同步` : '仅本地预览' }}
          </span>
          <a-input
            v-if="activeSheet"
            v-model:value="sheetSearchQuery"
            placeholder="搜索当前工作表内容…"
            size="small"
            allow-clear
            class="sheet-search-input"
          />
          <a-button size="small" :disabled="sheets.length === 0" @click="clearWorkbook">清空预览</a-button>
        </div>
      </div>

      <div v-if="sheets.length" class="sheet-tabs" role="tablist" aria-label="工作表切换">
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
        :data-source="filteredPreviewRows"
        :pagination="filteredPreviewRows.length > 100 ? { pageSize: 100, showSizeChanger: true, pageSizeOptions: ['50', '100', '300'] } : false"
        :scroll="{ x: 'max-content', y: 540 }"
        :locale="{ emptyText: sheetSearchQuery.trim() ? '当前工作表中没有匹配该关键词的行' : '当前工作表为空' }"
        row-key="row_number"
        size="small"
      />
      <a-empty v-else description="暂无 Excel 内容，请在上方选择一个工作簿进行预览" />
    </a-card>

    <a-modal
      v-model:open="editRuleSetModalOpen"
      title="修改规则集名称"
      :confirm-loading="savingRuleSetName"
      @ok="saveRuleSetName"
    >
      <a-form-item label="规则集名称">
        <a-input
          ref="renameInputRef"
          v-model:value="editingRuleSetName"
          maxlength="120"
          allow-clear
          @press-enter="saveRuleSetName"
        />
      </a-form-item>
      <p class="edit-rule-set-hint">名称修改后会立即更新规则集列表；规则内容保持不变。</p>
    </a-modal>
  </div>
</template>
