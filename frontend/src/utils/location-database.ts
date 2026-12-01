export type PostalDataSource = 'geonames-api' | 'local-file'

export interface LocationDatabaseStatus {
  imported: boolean
  version: number
  syncNeeded: boolean
  source?: PostalDataSource
  countryCount: number
  recordCount: number
  importedAt?: string
}

export interface ImportProgress {
  phase: 'download' | 'import'
  records: number
  bytesRead: number
  totalBytes: number
}

export interface PostalPlace {
  countryCode: string
  postalCode: string
  state: string
  city: string
  county: string
}

interface PostalRecord extends PostalPlace {
  normalizedPostalCode: string
  rowNumber: number
  adminCode1: string
  adminCode2: string
}

interface ImportMetadata extends LocationDatabaseStatus {
  key: 'import'
}

const DB_NAME = 'freight-desk-location-data'
const DB_VERSION = 3
const POSTAL_STORE = 'postal-codes'
const META_STORE = 'metadata'
const BATCH_SIZE = 10_000

function openDatabase(): Promise<IDBDatabase> {
  if (!('indexedDB' in window)) return Promise.reject(new Error('当前浏览器不支持 IndexedDB'))

  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const database = request.result
      const oldVersion = (event as IDBVersionChangeEvent).oldVersion
      // Drop the old nested country/city JSON store; allCountries.txt contains
      // the postal-code mappings needed by the calculator instead.
      if (database.objectStoreNames.contains('countries')) database.deleteObjectStore('countries')
      if (!database.objectStoreNames.contains(POSTAL_STORE)) {
        database.createObjectStore(POSTAL_STORE, {
          keyPath: ['countryCode', 'normalizedPostalCode', 'rowNumber'],
        })
      }
      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, { keyPath: 'key' })
      } else if (oldVersion < 2) {
        // The v1 import metadata described countries/states/cities JSON, not postal records.
        request.transaction?.objectStore(META_STORE).clear()
      } else {
        // v2 stored postal data but did not yet track its version or synchronization state.
        const metadataStore = request.transaction?.objectStore(META_STORE)
        const metadataRequest = metadataStore?.get('import')
        if (metadataStore && metadataRequest) {
          metadataRequest.onsuccess = () => {
            const metadata = metadataRequest.result as Partial<ImportMetadata> | undefined
            if (metadata?.imported && typeof metadata.version !== 'number') {
              metadataStore.put({
                ...metadata,
                version: 1,
                syncNeeded: true,
                source: 'local-file',
              })
            }
          }
        }
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('无法打开本地邮编数据库'))
    request.onblocked = () => reject(new Error('邮编数据库正在被其他页面占用，请关闭其他页面后重试'))
  })
}

function normalizePostalCode(value: string): string {
  return value.trim().toLocaleUpperCase().replace(/[\s-]/g, '')
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 操作失败'))
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 操作已取消'))
  })
}

function parsePostalRecord(line: string, rowNumber: number): PostalRecord {
  const fields = line.replace(/\r$/, '').replace(/^\uFEFF/, '').split('\t')
  if (fields.length !== 12) {
    throw new Error(`第 ${rowNumber} 行有 ${fields.length} 个字段，预期为 12 列制表符分隔数据`)
  }

  const countryCode = fields[0]?.trim().toUpperCase() ?? ''
  const postalCode = fields[1]?.trim() ?? ''
  const adminName1 = fields[3]?.trim() ?? ''
  const adminName2 = fields[5]?.trim() ?? ''
  // A small number of GeoNames rows have an empty place name. Keep their
  // postal entry by falling back to the available county/state name.
  const city = fields[2]?.trim() || adminName2 || adminName1
  if (!/^[A-Z]{2}$/.test(countryCode) || !postalCode || !city) {
    throw new Error(`第 ${rowNumber} 行缺少有效的国家代码、邮编或地点名称`)
  }

  return {
    countryCode,
    postalCode,
    normalizedPostalCode: normalizePostalCode(postalCode),
    city,
    state: adminName1 || adminName2,
    county: adminName2,
    adminCode1: fields[4]?.trim() || '',
    adminCode2: fields[6]?.trim() || '',
    rowNumber,
  }
}

async function readImportMetadata(database: IDBDatabase): Promise<ImportMetadata | undefined> {
  const transaction = database.transaction(META_STORE, 'readonly')
  const request = transaction.objectStore(META_STORE).get('import')
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as ImportMetadata | undefined)
    request.onerror = () => reject(request.error ?? new Error('读取邮编数据版本失败'))
  })
}

async function clearImportData(database: IDBDatabase, version: number, source: PostalDataSource) {
  const transaction = database.transaction([POSTAL_STORE, META_STORE], 'readwrite')
  transaction.objectStore(POSTAL_STORE).clear()
  transaction.objectStore(META_STORE).put({
    key: 'import',
    imported: false,
    version,
    syncNeeded: true,
    source,
    countryCount: 0,
    recordCount: 0,
  } satisfies ImportMetadata)
  await transactionDone(transaction)
}

async function writeBatch(database: IDBDatabase, records: PostalRecord[]) {
  if (records.length === 0) return
  const transaction = database.transaction(POSTAL_STORE, 'readwrite')
  const store = transaction.objectStore(POSTAL_STORE)
  for (const record of records) store.add(record)
  await transactionDone(transaction)
}

async function saveImportMetadata(database: IDBDatabase, metadata: ImportMetadata) {
  const transaction = database.transaction(META_STORE, 'readwrite')
  transaction.objectStore(META_STORE).put(metadata)
  await transactionDone(transaction)
}

async function importPostalCodeStream(
  stream: ReadableStream<Uint8Array>,
  totalBytes: number,
  source: PostalDataSource,
  onProgress?: (progress: ImportProgress) => void,
): Promise<LocationDatabaseStatus> {
  const database = await openDatabase()
  const previousMetadata = await readImportMetadata(database)
  const baseVersion = previousMetadata?.version ?? 0
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const batch: PostalRecord[] = []
  const countries = new Set<string>()
  let carry = ''
  let rowNumber = 0
  let recordCount = 0
  let bytesRead = 0
  let started = false

  const flushBatch = async () => {
    if (batch.length === 0) return
    const records = batch.splice(0, batch.length)
    await writeBatch(database, records)
    onProgress?.({ phase: 'import', records: recordCount, bytesRead, totalBytes })
  }

  const consumeLine = async (line: string) => {
    rowNumber += 1
    if (!line.trim()) return
    const record = parsePostalRecord(line, rowNumber)
    if (!started) {
      await clearImportData(database, baseVersion, source)
      started = true
    }
    batch.push(record)
    countries.add(record.countryCode)
    recordCount += 1
    if (batch.length >= BATCH_SIZE) await flushBatch()
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) bytesRead += value.byteLength
      carry += decoder.decode(value, { stream: !done })

      let newline = carry.indexOf('\n')
      while (newline >= 0) {
        const line = carry.slice(0, newline)
        carry = carry.slice(newline + 1)
        await consumeLine(line)
        newline = carry.indexOf('\n')
      }

      if (done) {
        if (carry.length > 0) await consumeLine(carry)
        break
      }
    }

    if (!started || recordCount === 0) {
      throw new Error('文件中没有有效邮编记录；请确认选择的是 assets/allCountries.txt')
    }

    await flushBatch()
    const metadata: ImportMetadata = {
      key: 'import',
      imported: true,
      version: baseVersion + 1,
      syncNeeded: source === 'local-file',
      source,
      countryCount: countries.size,
      recordCount,
      importedAt: new Date().toISOString(),
    }
    await saveImportMetadata(database, metadata)
    onProgress?.({ phase: 'import', records: recordCount, bytesRead: totalBytes, totalBytes })
    return metadata
  } catch (error) {
    try {
      await reader.cancel()
    } catch {
      // The stream may already be closed.
    }
    if (started) {
      try {
        await clearImportData(database, baseVersion, source)
      } catch {
        // Keep the original parse/storage error for the user.
      }
    }
    throw error instanceof Error ? error : new Error('导入邮编数据失败')
  } finally {
    reader.releaseLock()
    database.close()
  }
}

export async function importPostalCodeFile(
  file: File,
  onProgress?: (progress: ImportProgress) => void,
): Promise<LocationDatabaseStatus> {
  if (typeof file.stream !== 'function') {
    throw new Error('当前浏览器不支持流式读取大文件，请升级浏览器后重试')
  }
  return importPostalCodeStream(file.stream(), file.size, 'local-file', onProgress)
}

function extractAllCountriesStream(archive: Uint8Array): { stream: ReadableStream<Uint8Array>; size: number } {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  const minEocdOffset = Math.max(0, archive.byteLength - 22 - 0xffff)
  let eocdOffset = -1
  for (let offset = archive.byteLength - 22; offset >= minEocdOffset; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset < 0) throw new Error('GeoNames API 返回的 ZIP 文件不完整或格式无效')

  const entryCount = view.getUint16(eocdOffset + 10, true)
  let centralOffset = view.getUint32(eocdOffset + 16, true)
  const decoder = new TextDecoder('utf-8')
  for (let index = 0; index < entryCount; index += 1) {
    if (centralOffset + 46 > archive.byteLength || view.getUint32(centralOffset, true) !== 0x02014b50) {
      throw new Error('GeoNames ZIP 中央目录格式无效')
    }
    const flags = view.getUint16(centralOffset + 8, true)
    const method = view.getUint16(centralOffset + 10, true)
    const compressedSize = view.getUint32(centralOffset + 20, true)
    const uncompressedSize = view.getUint32(centralOffset + 24, true)
    const fileNameLength = view.getUint16(centralOffset + 28, true)
    const extraLength = view.getUint16(centralOffset + 30, true)
    const commentLength = view.getUint16(centralOffset + 32, true)
    const localHeaderOffset = view.getUint32(centralOffset + 42, true)
    const nameStart = centralOffset + 46
    const fileName = decoder.decode(archive.subarray(nameStart, nameStart + fileNameLength))

    if (fileName === 'allCountries.txt') {
      if ((flags & 1) !== 0) throw new Error('GeoNames ZIP 中的文件被加密，无法导入')
      if (localHeaderOffset + 30 > archive.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
        throw new Error('GeoNames ZIP 中的 allCountries.txt 文件头无效')
      }
      const localNameLength = view.getUint16(localHeaderOffset + 26, true)
      const localExtraLength = view.getUint16(localHeaderOffset + 28, true)
      const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength
      const dataEnd = dataStart + compressedSize
      if (dataEnd > archive.byteLength) throw new Error('GeoNames ZIP 中的 allCountries.txt 数据不完整')

      const compressed = archive.slice(dataStart, dataEnd)
      const compressedStream = new Blob([compressed.buffer]).stream() as ReadableStream<Uint8Array>
      if (method === 0) return { stream: compressedStream, size: uncompressedSize }
      if (method !== 8) throw new Error(`不支持 GeoNames ZIP 压缩格式（${method}）`)
      if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持 ZIP 解压，请改用本地 TXT 导入')
      try {
        const decompressor = new DecompressionStream('deflate-raw')
        return { stream: compressedStream.pipeThrough(decompressor), size: uncompressedSize }
      } catch {
        throw new Error('当前浏览器不支持 ZIP 解压，请改用本地 TXT 导入')
      }
    }

    centralOffset += 46 + fileNameLength + extraLength + commentLength
  }
  throw new Error('GeoNames ZIP 中未找到 allCountries.txt')
}

async function fetchGeoNamesArchive(onProgress?: (progress: ImportProgress) => void): Promise<Uint8Array> {
  let response: Response
  try {
    response = await fetch('/api/postal-codes/archive')
  } catch {
    throw new Error('无法连接邮编数据 API，请确认后端服务已启动')
  }
  if (!response.ok) {
    let details = `HTTP ${response.status}`
    try {
      const payload = await response.json() as { error?: string }
      details = payload.error || details
    } catch {
      // Keep the HTTP status if the API did not return JSON.
    }
    throw new Error(`GeoNames 数据获取失败：${details}`)
  }

  const totalBytes = Number(response.headers.get('content-length')) || 0
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    onProgress?.({ phase: 'download', records: 0, bytesRead: bytes.byteLength, totalBytes: totalBytes || bytes.byteLength })
    return bytes
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytesRead = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      bytesRead += value.byteLength
      onProgress?.({ phase: 'download', records: 0, bytesRead, totalBytes })
    }
  } finally {
    reader.releaseLock()
  }

  const archive = new Uint8Array(bytesRead)
  let offset = 0
  for (const chunk of chunks) {
    archive.set(chunk, offset)
    offset += chunk.byteLength
  }
  return archive
}

export async function importPostalCodeFromApi(
  onProgress?: (progress: ImportProgress) => void,
): Promise<LocationDatabaseStatus> {
  const archive = await fetchGeoNamesArchive(onProgress)
  const data = extractAllCountriesStream(archive)
  return importPostalCodeStream(data.stream, data.size, 'geonames-api', onProgress)
}

export async function getLocationDatabaseStatus(): Promise<LocationDatabaseStatus> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction([POSTAL_STORE, META_STORE], 'readonly')
    const metadataRequest = transaction.objectStore(META_STORE).get('import')
    const metadata = await new Promise<ImportMetadata | undefined>((resolve, reject) => {
      metadataRequest.onsuccess = () => resolve(metadataRequest.result as ImportMetadata | undefined)
      metadataRequest.onerror = () => reject(metadataRequest.error ?? new Error('读取导入状态失败'))
    })
    return {
      imported: Boolean(metadata?.imported),
      version: metadata?.version ?? 0,
      syncNeeded: metadata?.syncNeeded ?? false,
      source: metadata?.source,
      countryCount: metadata?.countryCount ?? 0,
      recordCount: metadata?.recordCount ?? 0,
      importedAt: metadata?.importedAt,
    }
  } finally {
    database.close()
  }
}

export async function lookupPostalLocation(countryCode: string, postalCode: string): Promise<PostalPlace[]> {
  const normalizedCountry = countryCode.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(normalizedCountry)) throw new Error('无法识别所选国家的 ISO 二字码')
  const normalizedPostal = normalizePostalCode(postalCode)
  if (!normalizedPostal) throw new Error('请输入邮编')

  const database = await openDatabase()
  try {
    const transaction = database.transaction([POSTAL_STORE, META_STORE], 'readonly')
    const metadataRequest = transaction.objectStore(META_STORE).get('import')
    const keyRange = IDBKeyRange.bound(
      [normalizedCountry, normalizedPostal, 0],
      [normalizedCountry, normalizedPostal, Number.MAX_SAFE_INTEGER],
    )
    const placesRequest = transaction.objectStore(POSTAL_STORE).getAll(keyRange, 20)
    const [metadata, records] = await Promise.all([
      new Promise<ImportMetadata | undefined>((resolve, reject) => {
        metadataRequest.onsuccess = () => resolve(metadataRequest.result as ImportMetadata | undefined)
        metadataRequest.onerror = () => reject(metadataRequest.error ?? new Error('读取导入状态失败'))
      }),
      new Promise<PostalRecord[]>((resolve, reject) => {
        placesRequest.onsuccess = () => resolve(placesRequest.result as PostalRecord[])
        placesRequest.onerror = () => reject(placesRequest.error ?? new Error('查询本地邮编数据失败'))
      }),
    ])

    if (!metadata?.imported) throw new Error('请先在“管理规则集”页面导入 assets/allCountries.txt')
    if (records.length === 0) throw new Error('本地邮编数据中没有该国家和邮编的匹配记录')
    return records.map(({ countryCode: code, postalCode: zip, state, city, county }) => ({
      countryCode: code,
      postalCode: zip,
      state,
      city,
      county,
    }))
  } finally {
    database.close()
  }
}
