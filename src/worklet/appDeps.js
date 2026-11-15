/** @typedef {import('bare')} */ /* global Bare */
import Autopass from 'autopass'
import b4a from 'b4a'
import fs from 'bare-fs'
import barePath from 'bare-path'
import BlindEncryptionSodium from 'blind-encryption-sodium'
import Corestore from 'corestore'
import sodium from 'sodium-native'

import { getForbiddenRoots } from './getForbiddenRoots'
import {
  generateTOTP,
  generateHOTP,
  parseOtpInput,
  filterDuplicateRecords,
  toExportableOtpRecords
} from './otp/index'
import { PearPassPairer, VaultStoreNotEmptyError } from './pearpassPairer'
import { RateLimiter } from './rateLimiter'
import { workletLogger } from './utils/workletLogger'
import { OTP_TYPE } from '../constants/otpType'
import { getConfig } from './utils/swarm'
import { validateAndSanitizePath } from './validateAndSanitizePath'
import { defaultMirrorKeys } from '../constants/defaultBlindMirrors'
import {
  VAULT_EXT_KEY,
  SCHEMA_V2,
  isV1RecordKey,
  isV2RecordKey,
  isV1FileKey,
  isV2FileKey,
  parseRecordIdFromKey,
  parseFileKey,
  recordKeyV1,
  recordKeyV2,
  fileKeyV1,
  v1FileKeyToV2,
  mergeV1IntoV2,
  convertV1RecordToV2,
  projectV2ToV1,
  migrateToSchema2,
  reconcileDualStore,
  writeRecordV2AndProjectV1,
  getRawRecordPreferV2,
  isV2OnlyRecord,
  deepEqualJson
} from './utils/recordNamespaces'

let STORAGE_PATH = null
let JOB_STORAGE_PATH = null

const JOB_FILE_NAME = 'jobs.enc'
const JOB_FILE_MAGIC = 'PPJQ'
const JOB_FILE_HEADER_SIZE = 16
const JOB_FILE_NONCE_SIZE = sodium.crypto_secretbox_NONCEBYTES

let CORE_STORE_OPTIONS = {
  readOnly: false,
  suspend: true
}

let encryptionInstance
let isEncryptionInitialized = false

let vaultsInstance
let isVaultsInitialized = false

// A storage failure inside Autobase, per store, until that store opens again.
/** @type {Record<'vaults' | 'encryption' | 'active', { code: string, message: string } | null>} */
const storageErrors = { vaults: null, encryption: null, active: null }
/** @type {((payload: { store: string, code: string, message: string }) => void) | null} */
let storageErrorListener = null

// Separate from the writer keypair so signMessage can't forge hypercore
// block signatures. Derived from the store so it persists across restarts.
let personalKeyPair = null

let activeVaultInstance
let isActiveVaultInitialized = false

let listeningVaultId = null
let lastActiveVaultId = null
let lastActiveVaultEncryptionKey = null
let lastOnUpdateCallback = null

/** @type {{ ready: boolean, inProgress: boolean, migratedToSchema: number|null, error: string|null, lastResult: object|null, progress: { done: number, total: number }|null }} */
let vaultMigrationStatus = {
  ready: false,
  inProgress: false,
  migratedToSchema: null,
  error: null,
  lastResult: null,
  progress: null
}

/** @type {Set<string>} */
let previousV1RecordIds = new Set()

/** @type {ReturnType<typeof setTimeout>|null} */
let reconcileDebounceTimer = null
const RECONCILE_DEBOUNCE_MS = 100

/** @type {Map<Autopass, ReturnType<typeof setTimeout>>} */
const resumeRefreshTimers = new Map()
export const RESUME_REFRESH_MS = 3000

const pearpassPairer = new PearPassPairer()
const rateLimiter = new RateLimiter()

/**
 * UI can wait on migrate completeness before listing records.
 * @returns {{ ready: boolean, inProgress: boolean, migratedToSchema: number|null, error: string|null, lastResult: object|null, progress: { done: number, total: number }|null }}
 */
export const getVaultMigrationStatus = () => ({ ...vaultMigrationStatus })

/**
 * @param {string} path
 * @returns {Promise<void>}
 * */
export const setStoragePath = async (path) => {
  const sanitizedPath = validateAndSanitizePath(path)

  // Block access to restricted system directories
  const forbiddenRoots = getForbiddenRoots()
  const isWindows = Bare.platform === 'win32'

  for (const root of forbiddenRoots) {
    // Windows paths are case-insensitive
    const normalizedRoot = isWindows ? root.toLowerCase() : root
    const normalizedPath = isWindows
      ? sanitizedPath.toLowerCase()
      : sanitizedPath
    const separator = isWindows ? '\\' : '/'

    if (
      normalizedPath === normalizedRoot ||
      normalizedPath.startsWith(normalizedRoot + separator)
    ) {
      throw new Error('Storage path points to a restricted system directory')
    }
  }

  STORAGE_PATH = sanitizedPath
}

export const setCoreStoreOptions = (coreStoreOptions) => {
  CORE_STORE_OPTIONS = {
    readOnly: false,
    ...coreStoreOptions
  }
}

/**
 * @returns {boolean}
 **/
export const getIsVaultsInitialized = () => isVaultsInitialized

/**
 * @returns {boolean}
 **/
export const getIsEncryptionInitialized = () => isEncryptionInitialized

/**
 * @returns {boolean}
 **/
export const getIsActiveVaultInitialized = () => isActiveVaultInitialized

/**
 * @returns {Autopass}
 */
export const getActiveVaultInstance = () => activeVaultInstance

/**
 * @returns {Autopass}
 **/
export const getVaultsInstance = () => vaultsInstance

/**
 * @returns {Autopass}
 **/
export const getEncryptionInstance = () => encryptionInstance

/**
 * Suspend all running Autopass instances to stop background I/O.
 * @returns {Promise<void>}
 */
export const suspendAllInstances = async () => {
  for (const instance of resumeRefreshTimers.keys()) {
    cancelRefreshDiscovery(instance)
  }
  if (activeVaultInstance) {
    workletLogger.log('Suspending active vault instance')
    await activeVaultInstance.suspend?.()
  }
  if (vaultsInstance) {
    workletLogger.log('Suspending vaults instance')
    await vaultsInstance.suspend?.()
  }
  if (encryptionInstance) {
    workletLogger.log('Suspending encryption instance')
    await encryptionInstance.suspend?.()
  }
}

/**
 * Look up each of the instance's swarm topics once more after `delayMs`.
 * Hyperswarm looks up each topic once on resume and then only on its
 * 10-minute timer, so devices that resume within one lookup of each other
 * can miss each other until then.
 * @param {Autopass} instance
 * @param {number} [delayMs]
 * @returns {void}
 */
export const refreshDiscoveryLater = (
  instance,
  delayMs = RESUME_REFRESH_MS
) => {
  const swarm = instance?.swarm
  if (!swarm) return
  cancelRefreshDiscovery(instance)
  const timer = setTimeout(() => {
    resumeRefreshTimers.delete(instance)
    if (swarm.destroyed || swarm.suspended) return
    for (const discovery of swarm.topics()) {
      discovery.refresh().catch(() => {})
    }
  }, delayMs)
  timer.unref?.()
  resumeRefreshTimers.set(instance, timer)
}

/**
 * @param {Autopass} instance
 * @returns {void}
 */
const cancelRefreshDiscovery = (instance) => {
  clearTimeout(resumeRefreshTimers.get(instance))
  resumeRefreshTimers.delete(instance)
}

/**
 * Resume all Autopass instances after background.
 * @returns {Promise<void>}
 */
export const resumeAllInstances = async () => {
  const instances = [activeVaultInstance, vaultsInstance, encryptionInstance]

  await Promise.allSettled(instances.map((instance) => instance?.resume?.()))

  for (const instance of instances) refreshDiscoveryLater(instance)
}

/**
 * @returns {void}
 */
const clearRestartCache = () => {
  lastActiveVaultId = null
  lastActiveVaultEncryptionKey = null
  lastOnUpdateCallback = null
}

/**
 * @param {{ clearRestartCache?: boolean }} [options]
 * @returns {Promise<void>}
 */
export const closeActiveVaultInstance = async (options) => {
  if (reconcileDebounceTimer) {
    clearTimeout(reconcileDebounceTimer)
    reconcileDebounceTimer = null
  }

  activeVaultInstance.removeAllListeners()
  cancelRefreshDiscovery(activeVaultInstance)

  await activeVaultInstance.close()

  activeVaultInstance = null
  isActiveVaultInitialized = false
  // reset listener marker so future initListener can rebind
  listeningVaultId = null
  previousV1RecordIds = new Set()
  vaultMigrationStatus = {
    ready: false,
    inProgress: false,
    migratedToSchema: null,
    error: null,
    lastResult: null,
    progress: null
  }

  if (options?.clearRestartCache) {
    clearRestartCache()
  }
}

/**
 *
 * @param {Autopass} instance
 * @param {Function} filterFn
 * @returns
 */
export const collectValuesByFilter = async (instance, filterFn) => {
  const stream = await instance.list()
  const results = []

  return new Promise((resolve, reject) => {
    stream.on('data', ({ key, value }) => {
      if (!value) {
        return
      }

      const parsedValue = JSON.parse(value)

      if (!parsedValue) {
        return
      }

      if (!filterFn) {
        results.push(parsedValue)
        return
      }

      if (filterFn(key)) {
        results.push(parsedValue)
      }
    })

    stream.on('end', () => resolve(results))

    stream.on('error', (error) => reject(error))
  })
}

/**
 * @param {Autopass} instance
 * @param {Function} [filterFn]
 * @returns {Promise<Array<{ key: string, value: any }>>}
 */
export const collectEntriesByFilter = async (instance, filterFn) => {
  const stream = await instance.list()
  const results = []

  return new Promise((resolve, reject) => {
    stream.on('data', ({ key, value }) => {
      if (!value) {
        return
      }

      let parsedValue
      try {
        parsedValue = JSON.parse(value)
      } catch (err) {
        workletLogger.error('collectEntriesByFilter: failed to parse record', {
          key,
          err
        })
        return
      }

      if (!parsedValue) {
        return
      }

      if (!filterFn || filterFn(key)) {
        results.push({ key, value: parsedValue })
      }
    })

    stream.on('end', () => resolve(results))

    stream.on('error', (error) => reject(error))
  })
}

/**
 * @returns {import('./utils/recordNamespaces.js').VaultAdapter}
 */
const createActiveVaultAdapter = () => ({
  getJson: activeVaultGetRaw,
  getWithFile: async (key) => {
    const res = await activeVaultInstance.get(key)
    if (!res) return { value: null, file: null }
    let value = null
    if (res.value) {
      try {
        value = JSON.parse(res.value)
      } catch {
        value = {}
      }
    }
    return { value, file: res.file || null }
  },
  addJson: async (key, data, file = null) => {
    await activeVaultInstance.add(key, JSON.stringify(data), file || undefined)
  },
  remove: async (key) => {
    await activeVaultInstance.remove(key)
  },
  listEntries: async () => collectEntriesByFilter(activeVaultInstance)
})

// Incremental reconciles and the refresh of previousV1RecordIds run one at
// a time, in order. Overlapping runs each replaced previousV1RecordIds, and a
// stale one could keep a deleted record as a lone record-v2 row (#79).
let reconcileChain = Promise.resolve()
// The afters of the run that is queued but not started yet. Ticks that
// arrive while it waits fold into it.
let queuedReconcileAfters = null

const inReconcileChain = (task) => {
  const run = reconcileChain.then(task)
  reconcileChain = run.catch(() => {})
  return run
}

const refreshPreviousV1RecordIds = async () => {
  const entries = await collectEntriesByFilter(
    activeVaultInstance,
    isV1RecordKey
  )
  previousV1RecordIds = new Set(
    entries.map(({ key }) => parseRecordIdFromKey(key)).filter(Boolean)
  )
}

const runVaultMigration = async () => {
  vaultMigrationStatus = {
    ...vaultMigrationStatus,
    ready: false,
    inProgress: true,
    error: null
  }

  try {
    const adapter = createActiveVaultAdapter()
    const result = await migrateToSchema2(adapter, {
      onProgress: (progress) => {
        vaultMigrationStatus = {
          ...vaultMigrationStatus,
          progress
        }
      }
    })
    await inReconcileChain(refreshPreviousV1RecordIds)

    const vaultExt = (await activeVaultGetRaw(VAULT_EXT_KEY)) || {}
    vaultMigrationStatus = {
      ready: result.complete || result.alreadyMigrated,
      inProgress: false,
      migratedToSchema:
        Number(vaultExt.migratedToSchema) >= SCHEMA_V2
          ? SCHEMA_V2
          : (vaultExt.migratedToSchema ?? null),
      error:
        result.complete || result.alreadyMigrated
          ? null
          : 'Migration incomplete',
      lastResult: result,
      progress: vaultMigrationStatus.progress
    }
  } catch (error) {
    workletLogger.error('runVaultMigration failed', error)
    vaultMigrationStatus = {
      ready: false,
      inProgress: false,
      migratedToSchema: null,
      error: error?.message || String(error),
      lastResult: null
    }
    throw error
  }
}

const runIncrementalReconcile = async () => {
  if (!isActiveVaultInitialized || !activeVaultInstance) return

  const vaultExt = (await activeVaultGetRaw(VAULT_EXT_KEY)) || {}
  const adapter = createActiveVaultAdapter()
  const result = await reconcileDualStore(adapter, {
    previousV1Ids: previousV1RecordIds,
    blockV1DeleteMirror: vaultExt.blockV1DeleteMirror === true
  })
  previousV1RecordIds = result.previousV1Ids
}

const scheduleIncrementalReconcile = (after) => {
  if (reconcileDebounceTimer) {
    clearTimeout(reconcileDebounceTimer)
  }

  reconcileDebounceTimer = setTimeout(() => {
    reconcileDebounceTimer = null
    if (queuedReconcileAfters) {
      queuedReconcileAfters.push(after)
      return
    }

    const afters = [after]
    queuedReconcileAfters = afters
    inReconcileChain(() => {
      queuedReconcileAfters = null
      return runIncrementalReconcile()
    })
      .catch((error) => {
        workletLogger.error('incremental reconcile failed', error)
      })
      .finally(() => {
        for (const fn of afters) fn?.()
      })
  }, RECONCILE_DEBOUNCE_MS)
}

/**
 * Remove v2 file keys for a record id.
 * @param {string} recordId
 * @returns {Promise<void>}
 */
const removeV2FilesForRecord = async (recordId) => {
  const entries = await collectEntriesByFilter(activeVaultInstance, (key) => {
    const parsed = parseFileKey(key)
    return parsed?.schema === 2 && parsed.recordId === recordId
  })
  for (const { key } of entries) {
    await activeVaultInstance.remove(key)
  }
}

/**
 * @param {string} path
 * @returns {string}
 */
export const buildPath = (path) => {
  if (!STORAGE_PATH) {
    throw new Error('Storage path not set')
  }

  // Join and resolve the path (handles traversal sequences like ..)
  const resolved = barePath.join(STORAGE_PATH, path)

  // Normalize both paths for comparison (handles trailing slashes, etc.)
  const normalizedRoot = barePath.normalize(STORAGE_PATH)
  const normalizedResolved = barePath.normalize(resolved)

  // Ensure the resolved path is within the storage root
  // Allow exact match or subdirectories
  if (
    normalizedResolved !== normalizedRoot &&
    !normalizedResolved.startsWith(normalizedRoot + barePath.sep)
  ) {
    throw new Error('Resolved path escapes storage root')
  }

  return normalizedResolved
}

/**
 * @param {(payload: { store: string, code: string, message: string }) => void} listener
 */
export const setStorageErrorListener = (listener) => {
  storageErrorListener = listener
}

/**
 * @param {'vaults' | 'encryption' | 'active'} store
 * @returns {{ code: string, message: string } | null}
 */
export const getStorageError = (store) => storageErrors[store]

const isCorruption = (error) =>
  [error, error?.cause].some(
    (e) =>
      e?.code === 'EIO' ||
      /corruption|checksum mismatch/i.test(String(e?.message))
  )

// The guard error for a store: its storage failure if it has one.
const notOpenError = (store, message) => {
  const failure = storageErrors[store]
  if (!failure) return new Error(message)
  const error = new Error(`${failure.code}: ${failure.message}`)
  error.code = failure.code
  return error
}

// Autobase throws on a microtask when its base has no 'error' listener,
// which aborts the worklet. Record the failure on the store that owns the
// instance, close that store and tell the clients, once.
const handleStorageError = (instance, error) => {
  const store =
    instance === vaultsInstance
      ? 'vaults'
      : instance === encryptionInstance
        ? 'encryption'
        : instance === activeVaultInstance
          ? 'active'
          : null

  if (!store) {
    workletLogger.error('Storage error on a store not in use', error)
    return
  }
  if (storageErrors[store]) return

  const failure = {
    code: isCorruption(error) ? 'STORAGE_CORRUPT' : 'STORAGE_ERROR',
    message: error?.cause?.message || error?.message || String(error)
  }
  storageErrors[store] = failure
  workletLogger.error(`Storage error on ${store}`, failure)

  const close = {
    vaults: closeVaultsInstance,
    encryption: encryptionClose,
    active: closeActiveVaultInstance
  }[store]
  close().catch((closeError) => {
    workletLogger.error(`Closing ${store} after a storage error`, closeError)
  })

  try {
    storageErrorListener?.({ store, ...failure })
  } catch {
    // a client listener must not break the handler
  }
}

/**
 * @param {Object} params
 * @param {string} params.path
 * @param {string | undefined} params.encryptionKey
 * @param {string | undefined} params.hashedPassword
 * @returns {Promise<Autopass>}
 */
export const initInstance = async ({ path, hashedPassword, encryptionKey }) => {
  let store
  try {
    const fullPath = buildPath(path)

    // Pre-create the directory tree Corestore needs. Without this there's a
    // race during Corestore.ready() on cold installs (notably on iOS App Group
    // containers): RocksDB's non-recursive mkdir on `db/` can run before
    // DeviceFile's recursive mkdir creates the parent, causing ENOENT with
    // "While mkdir if missing: <path>/db: No such file or directory".
    await fs.promises.mkdir(barePath.join(fullPath, 'db'), { recursive: true })

    store = new Corestore(fullPath, CORE_STORE_OPTIONS)

    if (!store) {
      throw new Error('Error creating store')
    }

    const conf = await getConfig(store)

    const instance = new Autopass(store, {
      encryptionKey: encryptionKey
        ? Buffer.from(encryptionKey, 'base64')
        : undefined,
      blindEncryption: hashedPassword
        ? new BlindEncryptionSodium(b4a.alloc(32, hashedPassword, 'utf-8'))
        : undefined,
      relayThrough: conf.current.blindRelays
    })
    instance.base.on('error', (error) => handleStorageError(instance, error))

    await instance.ready()

    return instance
  } catch (error) {
    // Release the store's file lock so a retry can open it.
    await closeQuietly(store)
    throw new Error(`Error initializing instance: ${error.message}`)
  }
}

const closeQuietly = async (store) => {
  try {
    await store?.close()
  } catch {
    // already closed or never opened
  }
}

/**
 * @param {Object} params
 * @param {string} params.path
 * @param {string | undefined} params.encryptionKey
 * @param {string} params.newHashedPassword
 * @param {string} params.currentHashedPassword
 * @returns {Promise<Autopass>}
 */
export const initInstanceWithNewBlindEncryption = async ({
  path,
  encryptionKey,
  newHashedPassword,
  currentHashedPassword
}) => {
  let store
  try {
    if (!currentHashedPassword || !newHashedPassword) {
      throw new Error('Old and new hashed passwords are required')
    }

    const fullPath = buildPath(path)

    // Same rationale as initInstance — pre-create Corestore's directory tree
    // to avoid an ENOENT race during Corestore.ready() on cold installs.
    await fs.promises.mkdir(barePath.join(fullPath, 'db'), { recursive: true })

    store = new Corestore(fullPath, CORE_STORE_OPTIONS)

    if (!store) {
      throw new Error('Error creating store')
    }

    const conf = await getConfig(store)

    const instance = new Autopass(store, {
      encryptionKey: encryptionKey
        ? Buffer.from(encryptionKey, 'base64')
        : undefined,
      blindEncryption: new BlindEncryptionSodium(
        b4a.alloc(32, newHashedPassword, 'utf-8'),
        b4a.alloc(32, currentHashedPassword, 'utf-8')
      ),
      relayThrough: conf.current.blindRelays
    })
    instance.base.on('error', (error) => handleStorageError(instance, error))

    try {
      await instance.ready()
    } catch (error) {
      await closeQuietly(store)
      store = null
      if (!String(error?.message).includes('failed to rotate')) throw error
      // An earlier, interrupted change already re-wrapped this store.
      return await initInstance({
        path,
        encryptionKey,
        hashedPassword: newHashedPassword
      })
    }

    return instance
  } catch (error) {
    await closeQuietly(store)
    throw new Error(
      `Error initializing instance with new blind encryption: ${error.message}`
    )
  }
}

// Serialise concurrent activeVaultInit calls. Without this, two callers
// targeting the same vault (e.g. the desktop renderer and the extension both
// auto-switching after a delete) race on the Corestore lock and the loser
// gets "File descriptor could not be locked".
/** @type {Promise<Autopass> | null} */
let activeVaultInitInFlight = null

/**
 * @param {Object} params
 * @param {string} params.id
 * @param {string | undefined} params.encryptionKey
 * @returns {Promise<Autopass>}
 */
export const initActiveVaultInstance = async ({ id, encryptionKey }) => {
  if (
    isActiveVaultInitialized &&
    lastActiveVaultId === id &&
    activeVaultInstance
  ) {
    return activeVaultInstance
  }

  if (activeVaultInitInFlight) {
    await activeVaultInitInFlight.catch(() => {})
    if (
      isActiveVaultInitialized &&
      lastActiveVaultId === id &&
      activeVaultInstance
    ) {
      return activeVaultInstance
    }
  }

  activeVaultInitInFlight = (async () => {
    if (activeVaultInstance) {
      await closeActiveVaultInstance()
    }

    isActiveVaultInitialized = false

    const hashedPassword = await getHashedPassword()

    activeVaultInstance = await initInstance({
      path: `vault/${id}`,
      encryptionKey,
      hashedPassword
    })

    isActiveVaultInitialized = true
    storageErrors.active = null

    // cache last init params for restart
    lastActiveVaultId = id
    lastActiveVaultEncryptionKey = encryptionKey

    // First launch (no watermark): convert records + copy files once; later opens no-op.
    await runVaultMigration()

    if (lastOnUpdateCallback) {
      lastOnUpdateCallback()
    }

    // Autobase.update() waits on missing writer cores over Hyperswarm.
    // Unlock must not. Flush in background so autofill still sees disk.
    void activeVaultInstance.base.update().catch((error) => {
      workletLogger.error('activeVault Autobase update failed', error)
    })

    return activeVaultInstance
  })()

  try {
    return await activeVaultInitInFlight
  } finally {
    activeVaultInitInFlight = null
  }
}

/**
 * @returns {Promise<void>}
 */
export const rateLimitInit = async () => {
  if (!isEncryptionInitialized) {
    return
  }

  await rateLimiter.setStorage({
    get: encryptionGet,
    add: encryptionAdd
  })
}

/**
 * @returns {Promise<void>}
 */
export const rateLimitRecordFailure = async () => {
  await rateLimiter.recordFailure()
}

/**
 * @returns {Promise<{ isLocked: boolean, lockoutRemainingMs: number, remainingAttempts: number }>}
 */
export const getRateLimitStatus = async () => {
  await rateLimitInit()
  return await rateLimiter.getStatus()
}

/**
 * * @returns {Promise<void>}
 */
export const resetRateLimit = async () => {
  await rateLimiter.reset()
}

/**
 * @param {Object} params
 * @param {string | undefined} params.encryptionKey
 * @param {string | undefined} params.hashedPassword
 * @returns {Promise<void>}
 */
export const masterVaultInit = async ({ encryptionKey, hashedPassword }) => {
  isVaultsInitialized = false

  vaultsInstance = await initInstance({
    path: 'vaults',
    encryptionKey,
    hashedPassword
  })

  isVaultsInitialized = true
  storageErrors.vaults = null
}

/**
 * @param {Object} params
 * @param {string | undefined} params.encryptionKey
 * @param {string} params.newHashedPassword
 * @param {string} params.currentHashedPassword
 * @returns {Promise<void>}
 */
export const masterVaultInitWithNewBlindEncryption = async ({
  encryptionKey,
  newHashedPassword,
  currentHashedPassword
}) => {
  isVaultsInitialized = false

  vaultsInstance = await initInstanceWithNewBlindEncryption({
    path: 'vaults',
    encryptionKey,
    newHashedPassword,
    currentHashedPassword
  })

  isVaultsInitialized = true
  storageErrors.vaults = null
}

// Shared by concurrent encryptionInit calls, like activeVaultInitInFlight.
// A second open of `encryption/` would fail on the Corestore lock.
/** @type {Promise<void> | null} */
let encryptionInitInFlight = null

/**
 * @returns {Promise<void>}
 */
export const encryptionInit = async () => {
  if (isEncryptionInitialized && encryptionInstance) return
  if (encryptionInitInFlight) return encryptionInitInFlight

  encryptionInitInFlight = (async () => {
    const instance = await initInstance({
      path: 'encryption'
    })

    try {
      await instance.base.update()
    } catch (error) {
      await instance.close().catch(() => {})
      throw error
    }

    encryptionInstance = instance
    isEncryptionInitialized = true
    storageErrors.encryption = null
  })()

  try {
    await encryptionInitInFlight
  } finally {
    encryptionInitInFlight = null
  }
}

/**
 * @param {string} key
 * @returns {Promise<any>}
 */
export const encryptionGet = async (key) => {
  if (!isEncryptionInitialized) {
    throw notOpenError('encryption', 'Encryption not initialised')
  }

  const res = await encryptionInstance.get(key)
  const { value } = res || {}
  const parsedRes = value ? JSON.parse(value) : null

  return parsedRes
}

/**
 * @param {string} key
 * @param {any} data
 * @returns {Promise<void>}
 */
export const encryptionAdd = async (key, data) => {
  if (!isEncryptionInitialized) {
    throw notOpenError('encryption', 'Encryption not initialised')
  }

  await encryptionInstance.add(key, JSON.stringify(data))
  await encryptionInstance.base.update()
  await encryptionInstance.base.view.flush()

  const storage = encryptionInstance.store?.storage

  if (storage?.db?.flush) {
    await storage.db.flush()
  }

  if (storage?.flush) {
    await storage.flush()
  }
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
export const encryptionRemove = async (key) => {
  if (!isEncryptionInitialized) {
    throw new Error('Encryption not initialised')
  }

  await encryptionInstance.remove(key)
  await encryptionInstance.base.update()
  await encryptionInstance.base.view.flush()
}

/**
 * @returns {Promise<void>}
 */
export const encryptionClose = async () => {
  await encryptionInitInFlight?.catch(() => {})
  if (!encryptionInstance) return

  cancelRefreshDiscovery(encryptionInstance)
  await encryptionInstance.close()

  encryptionInstance = null
  isEncryptionInitialized = false
}

/**
 * @returns {Promise<void>}
 */
export const closeVaultsInstance = async () => {
  cancelRefreshDiscovery(vaultsInstance)
  await vaultsInstance.close()

  vaultsInstance = null
  isVaultsInitialized = false
  personalKeyPair = null
}

/**
 * @returns {Promise<{ publicKey: Buffer, secretKey: Buffer }>}
 */
export const getPersonalKeyPair = async () => {
  if (personalKeyPair) return personalKeyPair
  if (!isVaultsInitialized) {
    throw notOpenError(
      'vaults',
      'getPersonalKeyPair: master vault not initialised'
    )
  }
  personalKeyPair = await vaultsInstance.store.createKeyPair(
    'pearpass-personal-id'
  )
  return personalKeyPair
}

/**
 * @param {string} key
 * @param {any} data
 * @param {Buffer} file
 * @returns {Promise<void>}
 */
export const activeVaultAdd = async (key, data, file, fileName) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }
  try {
    await activeVaultInstance.add(key, JSON.stringify(data), file)

    // Local dual-write / projection (companion namespace). Uses raw add to avoid recursion.
    if (isV1RecordKey(key)) {
      const id = parseRecordIdFromKey(key)
      if (id) {
        const existingV2 = await activeVaultGetRaw(recordKeyV2(id))
        const nextV2 =
          mergeV1IntoV2(data, existingV2) ||
          (!existingV2 ? convertV1RecordToV2(data) : null)
        if (nextV2 && !deepEqualJson(nextV2, existingV2)) {
          await activeVaultInstance.add(recordKeyV2(id), JSON.stringify(nextV2))
        }
      }
    } else if (isV2RecordKey(key)) {
      const id = parseRecordIdFromKey(key)
      if (id) {
        const asV2 =
          data?.schema === SCHEMA_V2 ? data : convertV1RecordToV2(data)
        if (asV2 !== data) {
          await activeVaultInstance.add(key, JSON.stringify(asV2), file)
        }
        if (isV2OnlyRecord(asV2)) return
        const projected = projectV2ToV1(asV2)
        const existingV1 = await activeVaultGetRaw(recordKeyV1(id))
        if (!existingV1 || !deepEqualJson(existingV1, projected)) {
          await activeVaultInstance.add(
            recordKeyV1(id),
            JSON.stringify(projected)
          )
        }
      }
    } else if (isV1FileKey(key)) {
      const v2Key = v1FileKeyToV2(key)
      if (v2Key) {
        const existing = await activeVaultInstance.get(v2Key)
        if (!existing?.file) {
          await activeVaultInstance.add(
            v2Key,
            JSON.stringify(data && typeof data === 'object' ? data : {}),
            file
          )
        }
      }
    } else if (isV2FileKey(key)) {
      const parsed = parseFileKey(key)
      if (parsed) {
        const v1Key = fileKeyV1(parsed.recordId, parsed.fileId)
        const existing = await activeVaultInstance.get(v1Key)
        if (!existing?.file) {
          await activeVaultInstance.add(
            v1Key,
            JSON.stringify(data && typeof data === 'object' ? data : {}),
            file
          )
        }
      }
    }
  } catch (error) {
    const err = new Error(error.message)
    if (fileName) {
      err.details = { fileName }
    }
    throw err
  }
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
export const vaultsGet = async (key) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }

  const res = await vaultsInstance.get(key)

  const { value, file } = res || {}
  const parsedValue = JSON.parse(value)

  if (file) {
    Object.defineProperty(parsedValue, 'file', {
      value: file,
      enumerable: true
    })
  }
  return parsedValue
}

/**
 * @param {string} key
 * @param {any} data
 * @returns {Promise<void>}
 */
export const vaultsAdd = async (key, data) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vault not initialised')
  }

  await vaultsInstance.add(key, JSON.stringify(data))
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
export const vaultsRemove = async (key) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }
  if (!key) throw new Error('vaultsRemove: key is required')

  await vaultsInstance.remove(key)
}

/**
 * @param {string} messageHex
 * @returns {Promise<string>} hex signature
 */
export const signMessage = async (messageHex) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }
  const { secretKey } = await getPersonalKeyPair()
  const message = b4a.from(messageHex, 'hex')
  const signature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(signature, message, secretKey)
  return b4a.toString(signature, 'hex')
}

/**
 * @param {string} messageHex
 * @param {string} signatureHex
 * @param {string} publicKeyHex
 * @returns {boolean}
 */
export const verifySignature = (messageHex, signatureHex, publicKeyHex) => {
  try {
    const message = b4a.from(messageHex, 'hex')
    const signature = b4a.from(signatureHex, 'hex')
    const publicKey = b4a.from(publicKeyHex, 'hex')
    return sodium.crypto_sign_verify_detached(signature, message, publicKey)
  } catch {
    return false
  }
}

/**
 * @param {{ gte?: { key: string }, lt?: { key: string } }} options
 * @returns {Promise<Array<{ key: string, value: any }>>}
 */
export const vaultsFind = async (options = {}) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }

  const stream = await vaultsInstance.list()
  const gteKey = options?.gte?.key
  const ltKey = options?.lt?.key

  return new Promise((resolve, reject) => {
    const results = []
    stream.on('data', ({ key, value }) => {
      if (!value) return
      if (gteKey && key < gteKey) return
      if (ltKey && key >= ltKey) return
      try {
        const parsedValue = JSON.parse(value)
        results.push({ key, value: parsedValue })
      } catch (err) {
        workletLogger.error('vaultsFind: failed to parse record', { key, err })
      }
    })
    stream.on('end', () => resolve(results))
    stream.on('error', (err) => reject(err))
  })
}

/**
 * Removes a vault from this device: closes the active instance if it owns the
 * vault, drops the master entry, and wipes the on-disk autobase directory.
 * Departure announcements to peers are handled by the lib-vault leave-vault
 * action (personal-swarm) before this is called.
 *
 * @param {string} vaultId
 * @returns {Promise<void>}
 */
export const removeVault = async (vaultId) => {
  if (!vaultId) {
    throw new Error('vaultId is required')
  }
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }

  if (lastActiveVaultId === vaultId) {
    if (isActiveVaultInitialized) {
      // Close before wipe — Windows file locks would otherwise block rm.
      await closeActiveVaultInstance({ clearRestartCache: true })
    } else {
      clearRestartCache()
    }
  }

  // Wipe disk first, with retries. Only drop the master entry once the files
  // are gone, so a partial failure leaves the vault re-openable. The backoff
  // is sized for Windows: handle release after close() can take 100+ ms,
  // longer with Defender or indexer activity touching the autobase dir.
  const fullPath = buildPath(`vault/${vaultId}`)
  const RETRY_DELAYS_MS = [250, 500, 1000]
  let lastErr
  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length + 1; attempt++) {
    try {
      await fs.promises.rm(fullPath, { recursive: true, force: true })
      lastErr = null
      break
    } catch (err) {
      lastErr = err
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }
  if (lastErr) throw lastErr

  await vaultsInstance.remove(`vault/${vaultId}`)
}

/**
 * @param {string} key
 * @returns {Promise<Buffer|null>}
 */
export const activeVaultGetFile = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const res = await activeVaultInstance.get(key)
  return res?.file || null
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
export const activeVaultRemoveFile = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  await activeVaultInstance.remove(key)
}

/**
 * @param {string} recordId
 * @returns {Promise<void>}
 */
export const vaultRemove = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  // A v2 delete removes v1 first. A reconcile in between then sees v2
  // without v1, which it mirrors as a delete; v1 without v2 it would
  // rebuild as a missing twin.
  if (isV2RecordKey(key)) {
    const id = parseRecordIdFromKey(key)
    if (id) {
      await activeVaultInstance.remove(recordKeyV1(id))
    }
  }

  await activeVaultInstance.remove(key)

  const vaultExt = (await activeVaultGetRaw(VAULT_EXT_KEY)) || {}
  const blockV1DeleteMirror = vaultExt.blockV1DeleteMirror === true

  if (isV1RecordKey(key)) {
    if (!blockV1DeleteMirror) {
      const id = parseRecordIdFromKey(key)
      if (id) {
        await activeVaultInstance.remove(recordKeyV2(id))
        await removeV2FilesForRecord(id)
      }
    }
  } else if (isV1FileKey(key)) {
    if (!blockV1DeleteMirror) {
      const v2Key = v1FileKeyToV2(key)
      if (v2Key) {
        await activeVaultInstance.remove(v2Key)
      }
    }
  } else if (isV2FileKey(key)) {
    const parsed = parseFileKey(key)
    if (parsed) {
      await activeVaultInstance.remove(
        fileKeyV1(parsed.recordId, parsed.fileId)
      )
    }
  }
}

/**
 * Drops a writer from the active vault's autobase. After replication, the
 * removed writer can no longer append to the vault.
 * @param {string} writerKey - hex writer key of the peer to remove
 * @returns {Promise<void>}
 */
export const vaultRemoveWriter = async (writerKey) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }
  if (!writerKey) {
    throw new Error('writerKey is required')
  }

  // autopass.removeWriter passes the key straight to b4a.from(), which
  // defaults to UTF-8 for strings. We store/transport writerKey as hex,
  // so decode here to the raw 32-byte ed25519 public key autobase needs.
  await activeVaultInstance.removeWriter(b4a.from(writerKey, 'hex'))
}

/**
 * @returns {Promise<Array<any>>}
 */
export const vaultsList = async (filterKey) => {
  if (!isVaultsInitialized) {
    throw notOpenError('vaults', 'Vaults not initialised')
  }

  return collectValuesByFilter(
    vaultsInstance,
    filterKey ? (key) => key?.startsWith(filterKey) : undefined
  )
}

/**
 * @returns {Promise<Array<any>>}
 */
export const activeVaultList = async (filterKey, options = {}) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const includeOtpCodes = options.includeOtpCodes !== false
  const enrich = (record) => enrichRecordForClient(record, { includeOtpCodes })

  // App login list: prefer v2 when present (merge namespaces by id).
  if (filterKey === 'record/' || filterKey === 'record-v2/') {
    const entries = await collectEntriesByFilter(
      activeVaultInstance,
      (key) => isV1RecordKey(key) || isV2RecordKey(key)
    )
    const byId = new Map()
    for (const { key, value } of entries) {
      if (isV1RecordKey(key)) {
        const id = parseRecordIdFromKey(key)
        if (id && !byId.has(id)) byId.set(id, value)
      }
    }
    for (const { key, value } of entries) {
      if (isV2RecordKey(key)) {
        const id = parseRecordIdFromKey(key)
        if (id) byId.set(id, value)
      }
    }
    return [...byId.values()].map(enrich)
  }

  const results = await collectValuesByFilter(
    activeVaultInstance,
    filterKey ? (key) => key?.startsWith(filterKey) : undefined
  )

  if (filterKey?.startsWith('record/') || filterKey?.startsWith('record-v2/')) {
    return results.map(enrich)
  }

  return results
}

/**
 * @returns {string}
 */
export const activeVaultGetWriterKey = () => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }
  return b4a.toString(activeVaultInstance.writerKey, 'hex')
}

/**
 * @param {{
 *   gte?: { key: string },
 *   lte?: { key: string },
 *   gt?:  { key: string },
 *   lt?:  { key: string },
 *   limit?: number,
 *   reverse?: boolean
 * }} options
 * @returns {Promise<Array<{ key: string, value: any }>>}
 */
export const activeVaultFind = async ({
  gte,
  lte,
  gt,
  lt,
  limit = 1000,
  reverse
} = {}) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const stream = activeVaultInstance.base.view.find('@autopass/records', {
    gte,
    lte,
    gt,
    lt,
    limit,
    reverse
  })

  const results = []
  for await (const record of stream) {
    if (!record?.value) continue
    let value
    try {
      value = JSON.parse(record.value)
    } catch (err) {
      workletLogger.error('activeVaultFind: failed to parse record', {
        key: record.key,
        err
      })
      continue
    }
    if (
      record.key?.startsWith('record/') ||
      record.key?.startsWith('record-v2/')
    ) {
      results.push({ key: record.key, value: enrichRecordForClient(value) })
    } else {
      results.push({ key: record.key, value })
    }
  }
  return results
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
export const activeVaultGet = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const recordId = parseRecordIdFromKey(key)
  if (recordId) {
    const found = await getRawRecordPreferV2(
      createActiveVaultAdapter(),
      recordId
    )
    if (!found) {
      return null
    }
    return enrichRecordForClient(found.record)
  }

  const res = await activeVaultInstance.get(key)

  if (!res || !res.value) {
    return null
  }

  const { value, file } = res || {}
  const parsedValue = JSON.parse(value)

  if (file) {
    Object.defineProperty(parsedValue, 'file', {
      value: file,
      enumerable: true
    })
  }

  return parsedValue
}

/**
 * @returns {Promise<string>}
 */
export const createInvite = async () => {
  await activeVaultInstance.deleteInvite()
  const inviteCode = await activeVaultInstance.createInvite()

  const response = await activeVaultInstance.get('vault')
  const { value: vault } = response || {}
  if (!vault) {
    throw new Error('Vault not found')
  }

  const parsedVault = JSON.parse(vault)

  const vaultId = parsedVault.id

  return `${vaultId}/${inviteCode}`
}

/**
 * @returns {Promise<void>}
 */
export const deleteInvite = async () => {
  await activeVaultInstance.deleteInvite()

  const response = await activeVaultInstance.get('vault')
  const { value: vault } = response || {}

  if (!vault) {
    throw new Error('Vault not found')
  }
}

/**
 * @param {string} inviteCode
 * @returns {Promise<{ vaultId: string, encryptionKey: string }>}
 */
export const pairActiveVault = async (inviteCode) => {
  const wasActive = isActiveVaultInitialized

  try {
    const [vaultId, inviteKey] = inviteCode.split('/')
    if (isActiveVaultInitialized) {
      await closeActiveVaultInstance()
    }

    const encryptionKey = await pearpassPairer.pairInstance(
      buildPath(`vault/${vaultId}`),
      inviteKey
    )
    return { vaultId, encryptionKey }
  } catch (error) {
    if (wasActive) {
      try {
        await restartActiveVault()
      } catch {
        // report the pairing error, not the restart's
      }
    }
    if (error instanceof VaultStoreNotEmptyError) throw error
    // The pairer's own errors already carry the prefix.
    throw new Error(
      error.message.startsWith('Pairing failed: ')
        ? error.message
        : `Pairing failed: ${error.message}`
    )
  }
}

export const cancelPairActiveVault = async () => {
  await pearpassPairer.cancelPairing()
}

/**
 * @param {{
 *  vaultId: string
 *   onUpdate: () => void
 * }} options
 */
export const initListener = async ({ vaultId, onUpdate }) => {
  if (vaultId === listeningVaultId) {
    return
  }

  activeVaultInstance.removeAllListeners()

  activeVaultInstance.on('update', () => {
    // Peer/echo updates: incremental reconcile before UI refetch (no full remigrate).
    scheduleIncrementalReconcile(() => {
      onUpdate?.()
    })
  })

  listeningVaultId = vaultId
  lastOnUpdateCallback = onUpdate
}

/**
 * @returns {Promise<void>}
 */
export const restartActiveVault = async () => {
  if (!lastActiveVaultId) {
    throw new Error('[restartActiveVault]: No previous active vault to restart')
  }

  if (isActiveVaultInitialized) {
    await closeActiveVaultInstance()
  }

  await initActiveVaultInstance({
    id: lastActiveVaultId,
    encryptionKey: lastActiveVaultEncryptionKey
  })

  if (lastOnUpdateCallback) {
    await initListener({
      vaultId: lastActiveVaultId,
      onUpdate: lastOnUpdateCallback
    })
  }
}

/**
 * @returns {Promise<void>}
 */
export const closeAllInstances = async () => {
  if (isActiveVaultInitialized) {
    await closeActiveVaultInstance()
  }

  if (isVaultsInitialized) {
    await closeVaultsInstance()
  }

  if (isEncryptionInitialized || encryptionInitInFlight) {
    await encryptionClose()
  }

  clearRestartCache()
}

/**
 * Blind mirrors management
 */

/**
 * @returns {Promise<Array<{key: string, isDefault: boolean}>>}
 */
export const getBlindMirrors = async () => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', '[getBlindMirrors]: Vault not initialised')
  }

  const mirrors = await activeVaultInstance.getMirror()
  const mirrorsArray = Array.isArray(mirrors) ? mirrors : []

  try {
    const metadata = await activeVaultGet('mirror-metadata')

    const isDefault = metadata?.isDefault ?? false

    const enrichedMirrors = mirrorsArray.map((mirror) => ({
      ...mirror,
      isDefault
    }))

    return enrichedMirrors
  } catch (error) {
    throw new Error(
      `[getBlindMirrors]: Failed to get mirror metadata: ${error?.message || 'Unexpected error'}`
    )
  }
}

/**
 * @param {boolean} isDefault
 * @returns {Promise<void>}
 */
const setMirrorMetadata = async (isDefault) => {
  await activeVaultAdd('mirror-metadata', { isDefault })
}

/**
 * @param {Array<string>} mirrors
 * @returns {Promise<void>}
 */
export const addBlindMirrors = async (mirrors) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', '[addBlindMirrors]: Vault not initialised')
  }

  if (!Array.isArray(mirrors) || mirrors.length === 0) {
    throw new Error('[addBlindMirrors]: No mirrors provided')
  }

  await Promise.all(
    mirrors.map((mirror) => activeVaultInstance.addMirror(mirror))
  )

  await setMirrorMetadata(false)
}

/**
 * @returns {Promise<void>}
 */
export const removeBlindMirror = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', '[removeBlindMirror]: Vault not initialised')
  }

  if (!key) {
    throw new Error('[removeBlindMirror]: mirror key not provided!')
  }

  await activeVaultInstance.removeMirror(key)
}

/**
 * @returns {Promise<void>}
 */
export const addDefaultBlindMirrors = async () => {
  if (!isActiveVaultInitialized) {
    throw notOpenError(
      'active',
      '[addDefaultBlindMirrors]: Vault not initialised'
    )
  }

  await Promise.all(
    defaultMirrorKeys.map((key) => activeVaultInstance.addMirror(key))
  )

  await setMirrorMetadata(true)
}

/**
 * Remove all blind mirrors from the active vault
 * @returns {Promise<void>}
 */
export const removeAllBlindMirrors = async () => {
  if (!isActiveVaultInitialized) {
    throw notOpenError(
      'active',
      '[removeAllBlindMirrors]: Vault not initialised'
    )
  }

  const currentMirrors = await activeVaultInstance.getMirror()
  const currentKeys = (Array.isArray(currentMirrors) ? currentMirrors : []).map(
    (m) => m?.key
  )

  await Promise.all(
    currentKeys.map((key) => activeVaultInstance.removeMirror(key))
  )

  await vaultRemove('mirror-metadata')
}

export const getHashedPassword = async () => {
  const masterEncryption = await vaultsGet('masterEncryption')
  return masterEncryption?.hashedPassword
}

/**
 * Job queue storage path management
 * @param {string} path
 * @returns {void}
 */
export const setJobStoragePath = (path) => {
  const sanitizedPath = validateAndSanitizePath(path)
  JOB_STORAGE_PATH = sanitizedPath
}

/**
 * @param {string} relativePath
 * @returns {string}
 */
export const buildJobPath = (relativePath) => {
  if (!JOB_STORAGE_PATH) {
    throw new Error('JOB_STORAGE_PATH not set')
  }

  const resolved = barePath.join(JOB_STORAGE_PATH, relativePath)

  const normalizedRoot = barePath.normalize(JOB_STORAGE_PATH)
  const normalizedResolved = barePath.normalize(resolved)

  if (
    normalizedResolved !== normalizedRoot &&
    !normalizedResolved.startsWith(normalizedRoot + barePath.sep)
  ) {
    throw new Error('Path traversal detected')
  }

  return normalizedResolved
}

/**
 * Reads and decrypts the job queue file.
 * @returns {Promise<Array>}
 */
export const readAndDecryptJobFile = async () => {
  const hashedPasswordHex = await getHashedPassword()
  if (!hashedPasswordHex) {
    return []
  }

  const filePath = buildJobPath(JOB_FILE_NAME)

  let fileData
  try {
    fileData = fs.readFileSync(filePath)
  } catch (err) {
    if (err.code === 'ENOENT') {
      return []
    }
    throw err
  }

  if (fileData.length < JOB_FILE_HEADER_SIZE + JOB_FILE_NONCE_SIZE) {
    throw new Error('Job file too small')
  }

  const magic = fileData.slice(0, 4).toString('utf-8')
  if (magic !== JOB_FILE_MAGIC) {
    throw new Error('Invalid job file magic bytes')
  }

  const version = fileData.readUInt16LE(4)
  if (version !== 1) {
    throw new Error(`Unsupported job file version: ${version}`)
  }

  const nonce = fileData.slice(
    JOB_FILE_HEADER_SIZE,
    JOB_FILE_HEADER_SIZE + JOB_FILE_NONCE_SIZE
  )
  const ciphertext = fileData.slice(JOB_FILE_HEADER_SIZE + JOB_FILE_NONCE_SIZE)

  if (ciphertext.length < sodium.crypto_secretbox_MACBYTES) {
    throw new Error('Job file ciphertext too small')
  }

  const key = sodium.sodium_malloc(sodium.crypto_secretbox_KEYBYTES)
  const plaintext = sodium.sodium_malloc(
    ciphertext.length - sodium.crypto_secretbox_MACBYTES
  )

  try {
    key.write(hashedPasswordHex, 'hex')

    const opened = sodium.crypto_secretbox_open_easy(
      plaintext,
      ciphertext,
      nonce,
      key
    )

    if (!opened) {
      throw new Error('Failed to decrypt job file: authentication failed')
    }

    const json = plaintext.toString('utf-8')
    const parsed = JSON.parse(json)
    return parsed
  } finally {
    sodium.sodium_memzero(key)
    sodium.sodium_memzero(plaintext)
    sodium.sodium_free(key)
    sodium.sodium_free(plaintext)
  }
}

/**
 * Encrypts and writes the job queue file atomically.
 * @param {Array} jobs
 * @returns {Promise<void>}
 */
export const writeAndEncryptJobFile = async (jobs) => {
  const hashedPasswordHex = await getHashedPassword()
  if (!hashedPasswordHex) {
    throw new Error('Not authenticated')
  }

  const filePath = buildJobPath(JOB_FILE_NAME)
  const tempPath = filePath + '.tmp'

  const dirPath = barePath.dirname(filePath)
  try {
    fs.mkdirSync(dirPath, { recursive: true })
  } catch (err) {
    if (err.code !== 'EEXIST') {
      throw err
    }
  }

  const jsonBuffer = Buffer.from(JSON.stringify(jobs), 'utf-8')

  const nonce = sodium.sodium_malloc(JOB_FILE_NONCE_SIZE)
  const key = sodium.sodium_malloc(sodium.crypto_secretbox_KEYBYTES)
  const ciphertext = sodium.sodium_malloc(
    jsonBuffer.length + sodium.crypto_secretbox_MACBYTES
  )

  try {
    sodium.randombytes_buf(nonce)
    key.write(hashedPasswordHex, 'hex')

    sodium.crypto_secretbox_easy(ciphertext, jsonBuffer, nonce, key)

    const header = Buffer.alloc(JOB_FILE_HEADER_SIZE)
    header.write(JOB_FILE_MAGIC, 0, 4, 'utf-8')
    header.writeUInt16LE(1, 4)
    header.writeUInt16LE(jobs.length, 6)

    const output = Buffer.concat([
      header,
      Buffer.from(nonce),
      Buffer.from(ciphertext)
    ])

    fs.writeFileSync(tempPath, output)
    fs.renameSync(tempPath, filePath)
  } finally {
    sodium.sodium_memzero(nonce)
    sodium.sodium_memzero(key)
    sodium.sodium_memzero(ciphertext)
    sodium.sodium_free(nonce)
    sodium.sodium_free(key)
    sodium.sodium_free(ciphertext)
  }
}

/**
 * Reads a raw record from the active vault by key without enrichment.
 * @param {string} key
 * @returns {Promise<object|null>}
 */
const activeVaultGetRaw = async (key) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const res = await activeVaultInstance.get(key)
  if (!res || !res.value) return null
  return JSON.parse(res.value)
}

/**
 * Enriches a record for client consumption.
 * If the record has an OTP config, strips the secret and attaches
 * `otpPublic`. Current codes are generated unless
 * `options.includeOtpCodes` is false (autofill list).
 * The original record in storage is never mutated.
 * @param {object} record
 * @param {{ includeOtpCodes?: boolean }} [options]
 * @returns {object}
 */
export const enrichRecordForClient = (record, options = {}) => {
  if (!record?.data?.otp) {
    return record
  }

  const includeOtpCodes = options.includeOtpCodes !== false
  const otp = record.data.otp
  const enriched = {
    ...record,
    data: { ...record.data }
  }

  try {
    const otpPublic = {
      type: otp.type,
      digits: otp.digits,
      issuer: otp.issuer,
      label: otp.label
    }

    if (otp.type === OTP_TYPE.TOTP) {
      otpPublic.period = otp.period
      if (includeOtpCodes) {
        const { code, timeRemaining } = generateTOTP(otp)
        otpPublic.currentCode = code
        otpPublic.timeRemaining = timeRemaining
      }
    } else if (otp.type === OTP_TYPE.HOTP && includeOtpCodes) {
      const { code } = generateHOTP(otp)
      otpPublic.currentCode = code
    }

    delete enriched.data.otp
    enriched.otpPublic = otpPublic
  } catch (error) {
    workletLogger.error('Failed to enrich record with OTP data:', error)
    delete enriched.data.otp
  }

  return enriched
}

/**
 * Generates OTP codes for a list of record IDs.
 * @param {string[]} recordIds
 * @returns {Promise<Array<{ recordId: string, code: string, timeRemaining?: number }>>}
 */
export const generateOtpCodesByIds = async (recordIds) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const results = []

  for (const recordId of recordIds) {
    try {
      const v2 = await activeVaultGetRaw(recordKeyV2(recordId))
      const record = v2 || (await activeVaultGetRaw(recordKeyV1(recordId)))
      if (!record?.data?.otp) continue

      const otp = record.data.otp
      if (otp.type === OTP_TYPE.TOTP) {
        const { code, timeRemaining } = generateTOTP(otp)
        results.push({ recordId, code, timeRemaining })
      } else if (otp.type === OTP_TYPE.HOTP) {
        const { code } = generateHOTP(otp)
        results.push({ recordId, code })
      }
    } catch (error) {
      workletLogger.error(
        `Failed to generate OTP code for record ${recordId}:`,
        error
      )
    }
  }

  return results
}

/**
 * Generates the next HOTP code for a record and increments the counter.
 * @param {string} recordId
 * @returns {Promise<{ code: string, counter: number }>}
 */
export const generateHotpNext = async (recordId) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const v2 = await activeVaultGetRaw(recordKeyV2(recordId))
  const record = v2 || (await activeVaultGetRaw(recordKeyV1(recordId)))
  if (!record) {
    throw new Error('Record not found')
  }
  if (!record.data?.otp || record.data.otp.type !== OTP_TYPE.HOTP) {
    throw new Error('Record does not have HOTP configuration')
  }

  const otp = record.data.otp
  const newCounter = (otp.counter || 0) + 1

  const { code } = generateHOTP({ ...otp, counter: newCounter })

  record.data.otp = { ...otp, counter: newCounter }
  record.updatedAt = Date.now()
  await writeRecordV2AndProjectV1(createActiveVaultAdapter(), recordId, record)

  return { code, counter: newCounter }
}

/**
 * Adds an OTP configuration to a record.
 * @param {string} recordId
 * @param {string} otpInput - otpauth:// URI or raw Base32 secret
 * @returns {Promise<void>}
 */
export const addOtpToRecord = async (recordId, otpInput) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const v2 = await activeVaultGetRaw(recordKeyV2(recordId))
  const record = v2 || (await activeVaultGetRaw(recordKeyV1(recordId)))
  if (!record?.data) {
    throw new Error('Record not found')
  }

  const otpConfig = parseOtpInput(otpInput)
  record.data.otp = otpConfig
  record.updatedAt = Date.now()
  await writeRecordV2AndProjectV1(createActiveVaultAdapter(), recordId, record)
}

/**
 * Removes OTP configuration from a record.
 * @param {string} recordId
 * @returns {Promise<void>}
 */
export const removeOtpFromRecord = async (recordId) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const v2 = await activeVaultGetRaw(recordKeyV2(recordId))
  const record = v2 || (await activeVaultGetRaw(recordKeyV1(recordId)))
  if (!record?.data) {
    throw new Error('Record not found')
  }

  delete record.data.otp
  record.updatedAt = Date.now()
  await writeRecordV2AndProjectV1(createActiveVaultAdapter(), recordId, record)
}

/**
 * Finds records whose stored OTP secret matches the given one.
 * @param {{ secret?: string, excludeRecordId?: string }} params
 * @returns {Promise<Array<{ id: string, title: string }>>}
 */
export const findOtpDuplicates = async ({ secret, excludeRecordId } = {}) => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  if (!secret) return []

  const entries = await collectEntriesByFilter(
    activeVaultInstance,
    (key) => isV1RecordKey(key) || isV2RecordKey(key)
  )
  const byId = new Map()
  for (const { key, value } of entries) {
    const id = parseRecordIdFromKey(key)
    if (!id) continue
    if (isV2RecordKey(key) || !byId.has(id)) {
      byId.set(id, value)
    }
  }

  return filterDuplicateRecords(secret, [...byId.values()], {
    excludeRecordId
  })
}

/**
 * @returns {Promise<Array<{
 *   id: string,
 *   type: string,
 *   data: { title?: string, username?: string, otp: object }
 * }>>}
 */
export const exportOtpRecords = async () => {
  if (!isActiveVaultInitialized) {
    throw notOpenError('active', 'Vault not initialised')
  }

  const entries = await collectEntriesByFilter(
    activeVaultInstance,
    (key) => isV1RecordKey(key) || isV2RecordKey(key)
  )
  const byId = new Map()
  for (const { key, value } of entries) {
    const id = parseRecordIdFromKey(key)
    if (!id) continue
    if (isV2RecordKey(key) || !byId.has(id)) {
      byId.set(id, value)
    }
  }

  return toExportableOtpRecords([...byId.values()])
}
