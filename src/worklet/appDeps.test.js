// bare-fs uses `using` declarations Jest's parser can't handle; stub the
// methods appDeps.js actually calls (mkdir, sync helpers, promises.mkdir).
jest.mock('bare-fs', () => ({
  __esModule: true,
  default: {
    mkdirSync: jest.fn(),
    readFileSync: jest.fn(),
    writeFileSync: jest.fn(),
    renameSync: jest.fn(),
    promises: {
      mkdir: jest.fn().mockResolvedValue(undefined),
      rm: jest.fn().mockResolvedValue(undefined)
    }
  }
}))

jest.mock('bare-crypto', () => ({
  randomBytes: (n) => Buffer.alloc(n),
  createCipheriv: () => ({
    update: (data) => data,
    final: () => Buffer.alloc(0),
    getAuthTag: () => Buffer.alloc(16)
  }),
  createDecipheriv: () => ({
    update: (data) => data,
    final: () => Buffer.alloc(0),
    setAuthTag: jest.fn()
  })
}))

function mockMakeKeyPairFromSeed(seed) {
  const publicKey = Buffer.alloc(mockSodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = Buffer.alloc(mockSodium.crypto_sign_SECRETKEYBYTES)
  mockSodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  return { publicKey, secretKey }
}

jest.mock('autopass', () => {
  const mockPair = {
    finished: jest.fn().mockResolvedValue({
      ready: jest.fn().mockResolvedValue(),
      close: jest.fn().mockResolvedValue(),
      add: jest.fn().mockResolvedValue(),
      remove: jest.fn().mockResolvedValue(),
      get: jest.fn().mockResolvedValue({
        value: JSON.stringify({ id: 'vault-id' }),
        file: Buffer.from('test file content')
      }),
      createInvite: jest.fn().mockResolvedValue('invite-code'),
      encryptionKey: {
        toString: jest.fn().mockReturnValue('encryption-key')
      },
      list: jest.fn().mockResolvedValue({
        on: (event, callback) => {
          if (event === 'data') {
            callback({ key: 'test1', value: 1 })
            callback({ key: 'filter_test', value: 2 })
            callback({ key: 'test2', value: 3 })
          }
          if (event === 'end') {
            callback()
          }
        }
      }),
      removeAllListeners: jest.fn(),
      on: jest.fn(),
      core: {
        ready: jest.fn().mockResolvedValue()
      }
    })
  }

  const mockAutopassUpdate = jest.fn().mockResolvedValue()
  globalThis.__mockAutopassUpdate = mockAutopassUpdate

  const mockAutopass = jest.fn().mockImplementation(() => ({
    ready: jest.fn().mockResolvedValue(),
    close: jest.fn().mockResolvedValue(),
    suspend: jest.fn().mockResolvedValue(),
    resume: jest.fn().mockResolvedValue(),
    add: jest.fn().mockResolvedValue(),
    remove: jest.fn().mockResolvedValue(),
    removeWriter: jest.fn().mockResolvedValue(),
    get: jest.fn().mockResolvedValue({
      value: JSON.stringify({ id: 'vault-id' }),
      file: Buffer.from('test file content')
    }),
    createInvite: jest.fn().mockResolvedValue('invite-code'),
    deleteInvite: jest.fn().mockResolvedValue(),
    encryptionKey: {
      toString: jest.fn().mockReturnValue('encryption-key')
    },
    list: jest.fn().mockResolvedValue({
      on: (event, callback) => {
        if (event === 'data') {
          callback({ key: 'test1', value: 1 })
          callback({ key: 'filter_test', value: 2 })
          callback({ key: 'test2', value: 3 })
        }
        if (event === 'end') {
          callback()
        }
      }
    }),
    removeAllListeners: jest.fn(),
    on: jest.fn(),
    pairInstance: jest.fn().mockResolvedValue(),
    core: {
      ready: jest.fn().mockResolvedValue()
    },
    base: Object.assign(new (require('events').EventEmitter)(), {
      update: (...args) => globalThis.__mockAutopassUpdate(...args),
      view: {
        flush: jest.fn().mockResolvedValue(),
        find: jest.fn().mockReturnValue({
          async *[Symbol.asyncIterator]() {}
        })
      },
      local: {
        keyPair: mockMakeKeyPairFromSeed(Buffer.alloc(32, 0x11))
      }
    }),
    store: {
      createKeyPair: jest.fn(async (name) => {
        const seed = Buffer.alloc(32)
        Buffer.from(`mock-store:${name}`).copy(seed)
        return mockMakeKeyPairFromSeed(seed)
      })
    },
    writerKey: Buffer.from(
      'aabbccddeeff0011223344556677889900aabbccddeeff00112233445566778899',
      'hex'
    ),
    getMirror: jest.fn().mockResolvedValue([]),
    addMirror: jest.fn().mockResolvedValue(),
    removeMirror: jest.fn().mockResolvedValue()
  }))

  mockAutopass.pair = jest.fn().mockReturnValue(mockPair)

  return mockAutopass
})

jest.mock('corestore', () =>
  jest.fn().mockImplementation(() => ({
    ready: jest.fn().mockResolvedValue(),
    close: jest.fn().mockResolvedValue(),
    add: jest.fn().mockResolvedValue(),
    remove: jest.fn().mockResolvedValue(),
    // The pairer reads the local writer core: empty on a fresh store.
    get: jest.fn(() => ({
      ready: jest.fn().mockResolvedValue(),
      close: jest.fn().mockResolvedValue(),
      getUserData: jest.fn().mockResolvedValue(null),
      length: 0
    })),
    pairInstance: jest.fn().mockResolvedValue(),
    list: jest.fn().mockResolvedValue({
      on: (event, callback) => {
        if (event === 'data') {
          callback({ key: 'test1', value: 1 })
          callback({ key: 'other', value: 2 })
          callback({ key: 'test2', value: 3 })
        }
        if (event === 'end') {
          callback()
        }
      }
    })
  }))
)

jest.mock('bare-rpc', () =>
  jest.fn().mockImplementation(() => ({
    request: jest.fn().mockReturnValue({
      send: jest.fn().mockResolvedValue(),
      reply: jest.fn().mockResolvedValue('{}')
    })
  }))
)

jest.mock('bare-path', () => ({
  sep: '/', // Unix path separator for tests
  join: (...args) => args.join('/'),
  normalize: (path) => {
    // Simple normalization: remove trailing slashes and redundant slashes
    const result = path.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
    // Handle .. for normalization
    const parts = result.split('/')
    const normalized = []
    for (const part of parts) {
      if (part === '..') {
        normalized.pop()
      } else if (part !== '.' && part !== '') {
        normalized.push(part)
      }
    }
    return '/' + normalized.join('/')
  },
  resolve: (...paths) => {
    // Simple resolve: join paths and make absolute, handle ..
    let joined = paths.join('/').replace(/\/+/g, '/')
    if (!joined.startsWith('/')) {
      joined = '/' + joined
    }
    // Handle .. for resolution
    const parts = joined.split('/')
    const resolved = []
    for (const part of parts) {
      if (part === '..') {
        resolved.pop()
      } else if (part !== '.' && part !== '') {
        resolved.push(part)
      }
    }
    return '/' + resolved.join('/')
  }
}))

// blind-encryption-sodium pulls sodium-universal native bindings; stub it.
jest.mock('blind-encryption-sodium', () =>
  jest.fn().mockImplementation(() => ({}))
)

jest.mock('./utils/isPearWorker', () => ({
  isPearWorker: jest.fn().mockReturnValue(false)
}))

jest.mock('./validateAndSanitizePath', () => ({
  validateAndSanitizePath: jest.fn().mockImplementation((path) => path)
}))

jest.mock('./getForbiddenRoots', () => ({
  getForbiddenRoots: jest.fn().mockReturnValue(['/etc', '/bin', '/tmp', '/var'])
}))

jest.mock('./utils/workletLogger', () => ({
  workletLogger: {
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    configure: jest.fn()
  },
  WorkletLogger: jest.fn()
}))

// Mock Bare global for platform detection
global.Bare = {
  platform: 'posix' // Unix-like for tests
}

import { EventEmitter } from 'events'

import Autopass from 'autopass'
import bareFs from 'bare-fs'
import Corestore from 'corestore'

import * as appDeps from './appDeps'

const mockSodium = require('sodium-native')

describe('appDeps module functions (excluding encryption)', () => {
  beforeEach(async () => {
    jest.resetModules()
  })

  describe('setStoragePath and buildPath', () => {
    test('buildPath should throw if STORAGE_PATH is not set', async () => {
      expect(() => appDeps.buildPath('vault/test')).toThrow(
        'Storage path not set'
      )
    })

    test('buildPath returns expected path after setStoragePath', async () => {
      await appDeps.setStoragePath('/home/user/data')
      const result = appDeps.buildPath('vault/test')
      expect(result).toBe('/home/user/data/vault/test')
    })

    test('setStoragePath should reject paths to restricted system directories', async () => {
      await expect(appDeps.setStoragePath('/etc')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      await expect(appDeps.setStoragePath('/etc/config')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      await expect(appDeps.setStoragePath('/bin/sh')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      // /tmp is inappropriate for permanent vault storage (files deleted on reboot)
      await expect(appDeps.setStoragePath('/tmp')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      await expect(appDeps.setStoragePath('/tmp/vaults')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      // /var is a system directory with critical subdirectories
      await expect(appDeps.setStoragePath('/var')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
      await expect(appDeps.setStoragePath('/var/data')).rejects.toThrow(
        'Storage path points to a restricted system directory'
      )
    })

    test('buildPath should prevent path traversal outside storage root', async () => {
      await appDeps.setStoragePath('/home/user/data')
      // This should throw because the resolved path would escape the storage root
      expect(() => appDeps.buildPath('../../../etc/passwd')).toThrow(
        'Resolved path escapes storage root'
      )
    })

    test('buildPath should allow normal subdirectories', async () => {
      await appDeps.setStoragePath('/home/user/data')
      const result = appDeps.buildPath('vault/subfolder/file')
      expect(result).toBe('/home/user/data/vault/subfolder/file')
    })
  })

  describe('State getters', () => {
    test('initially vaults, encryption, and active vault are not initialized', () => {
      expect(appDeps.getIsVaultsInitialized()).toBe(false)
      expect(appDeps.getIsEncryptionInitialized()).toBe(false)
      expect(appDeps.getIsActiveVaultInitialized()).toBe(false)
    })
  })

  describe('Vaults initialization and closing', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('masterVaultInit sets vaultsInitialized to true', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      expect(appDeps.getIsVaultsInitialized()).toBe(true)
    })

    test('closeVaultsInstance resets vaultsInitialized to false', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      expect(appDeps.getIsVaultsInitialized()).toBe(true)
      await appDeps.closeVaultsInstance()
      expect(appDeps.getIsVaultsInitialized()).toBe(false)
    })
  })

  describe('Active vault functions', () => {
    beforeEach(async () => {
      globalThis.__mockAutopassUpdate.mockReset()
      globalThis.__mockAutopassUpdate.mockResolvedValue()
      // initActiveVaultInstance calls getHashedPassword → vaultsGet,
      // so vaults must be initialized first.
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
    })

    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('initActiveVaultInstance sets active vault as initialized', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      expect(appDeps.getIsActiveVaultInitialized()).toBe(true)
    })

    test('initActiveVaultInstance returns while Autobase update is still pending', async () => {
      expect(appDeps.getIsActiveVaultInitialized()).toBe(false)
      globalThis.__mockAutopassUpdate.mockReturnValue(new Promise(() => {}))

      const opened = appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      const blocked = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('blocked on Autobase update')), 200)
      })
      await Promise.race([opened, blocked])
      expect(appDeps.getIsActiveVaultInitialized()).toBe(true)
    })

    test('closeActiveVaultInstance resets active vault initialization', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      expect(appDeps.getIsActiveVaultInitialized()).toBe(true)
      await appDeps.closeActiveVaultInstance()
      expect(appDeps.getIsActiveVaultInitialized()).toBe(false)
    })

    test('activeVaultAdd calls add on activeVaultInstance', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const mockInstance = appDeps.getActiveVaultInstance()
      mockInstance.add = jest.fn().mockResolvedValue()

      await appDeps.activeVaultAdd('key1', { data: 'test' })
      expect(mockInstance.add).toHaveBeenCalledWith(
        'key1',
        JSON.stringify({ data: 'test' }),
        undefined
      )
    })

    test('activeVaultAdd writes no record/ twin for an envFile', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const mockInstance = appDeps.getActiveVaultInstance()
      mockInstance.add = jest.fn().mockResolvedValue()
      mockInstance.get = jest.fn().mockResolvedValue(null)

      await appDeps.activeVaultAdd('record-v2/env1', {
        id: 'env1',
        schema: 2,
        type: 'envFile',
        updatedAt: 1,
        data: { title: 't', variables: [{ key: 'A', value: '1' }] }
      })

      expect(mockInstance.add.mock.calls.map(([key]) => key)).toEqual([
        'record-v2/env1'
      ])
    })

    test('vaultsGet calls get on vaultsInstance and returns result', async () => {
      const result = await appDeps.vaultsGet('key4')
      expect(result.id).toEqual('vault-id')
      expect(result.file).toEqual(Buffer.from('test file content'))
    })

    test('vaultsAdd calls add on vaultsInstance', async () => {
      const mockInstance = appDeps.getVaultsInstance()
      mockInstance.add = jest.fn().mockResolvedValue()

      await appDeps.vaultsAdd('key2', { data: 'test' })
      expect(mockInstance.add).toHaveBeenCalledWith(
        'key2',
        JSON.stringify({ data: 'test' })
      )
    })

    test('removeVault throws when vaultId is missing', async () => {
      await expect(appDeps.removeVault()).rejects.toThrow('vaultId is required')
    })

    test('removeVault drops the master entry and wipes disk for an inactive vault', async () => {
      bareFs.promises.rm.mockClear()

      const mockInstance = appDeps.getVaultsInstance()
      mockInstance.remove = jest.fn().mockResolvedValue()

      await appDeps.removeVault('vault-x')

      expect(mockInstance.remove).toHaveBeenCalledWith('vault/vault-x')
      expect(bareFs.promises.rm).toHaveBeenCalledWith(
        expect.stringContaining('vault/vault-x'),
        { recursive: true, force: true }
      )
    })

    test('removeVault closes the active instance first when it owns the vault', async () => {
      bareFs.promises.rm.mockClear()

      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      expect(appDeps.getIsActiveVaultInitialized()).toBe(true)

      const vaultsInstance = appDeps.getVaultsInstance()
      vaultsInstance.remove = jest.fn().mockResolvedValue()

      await appDeps.removeVault('vault1')

      expect(appDeps.getIsActiveVaultInitialized()).toBe(false)
      expect(vaultsInstance.remove).toHaveBeenCalledWith('vault/vault1')
      expect(bareFs.promises.rm).toHaveBeenCalledWith(
        expect.stringContaining('vault/vault1'),
        { recursive: true, force: true }
      )
    })

    test('vaultRemove calls remove on activeVaultInstance', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const mockInstance = appDeps.getActiveVaultInstance()
      mockInstance.remove = jest.fn().mockResolvedValue()

      await appDeps.vaultRemove('key3')
      expect(mockInstance.remove).toHaveBeenCalledWith('key3')
    })

    test('vaultRemoveWriter calls removeWriter with the hex key decoded to bytes', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const mockInstance = appDeps.getActiveVaultInstance()
      mockInstance.removeWriter = jest.fn().mockResolvedValue()

      await appDeps.vaultRemoveWriter('abc123')

      const calledWith = mockInstance.removeWriter.mock.calls[0][0]
      expect(Buffer.isBuffer(calledWith)).toBe(true)
      expect(Buffer.compare(calledWith, Buffer.from('abc123', 'hex'))).toBe(0)
    })

    test('vaultRemoveWriter throws when writerKey is missing', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      await expect(appDeps.vaultRemoveWriter()).rejects.toThrow(
        'writerKey is required'
      )
    })

    test('signMessage uses the personal-identity keypair, not the autobase writer keypair', async () => {
      // Regression guard: if this flips, signMessage is back to being a
      // hypercore block-signature oracle.
      const sodium = require('sodium-native')

      const message = Buffer.from('arbitrary attacker-supplied bytes', 'utf-8')
      const messageHex = message.toString('hex')

      const signatureHex = await appDeps.signMessage(messageHex)
      const signature = Buffer.from(signatureHex, 'hex')

      const { publicKey: personalPub } = await appDeps.getPersonalKeyPair()
      const writerPub = appDeps.getVaultsInstance().base.local.keyPair.publicKey

      expect(Buffer.compare(personalPub, writerPub)).not.toBe(0)
      expect(
        sodium.crypto_sign_verify_detached(signature, message, personalPub)
      ).toBe(true)
      expect(
        sodium.crypto_sign_verify_detached(signature, message, writerPub)
      ).toBe(false)
    })

    test('activeVaultGet calls get on activeVaultInstance and returns result', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      const result = await appDeps.activeVaultGet('key4')
      expect(result.id).toEqual('vault-id')
      expect(result.file).toEqual(Buffer.from('test file content'))
    })

    test('createInvite returns correct invite string', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      const result = await appDeps.createInvite()
      expect(result).toBe('vault-id/invite-code')
    })
  })

  describe('List functions (vaultsList and activeVaultList)', () => {
    beforeEach(async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
    })

    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    // The autopass mock's list emits keys ['test1', 'filter_test', 'test2']
    // with values [1, 2, 3]. Filtering by 'test' matches the keys that
    // start with 'test' → values 1 and 3.
    test('vaultsList returns filtered values based on filterKey', async () => {
      const result = await appDeps.vaultsList('test')
      expect(result).toEqual([1, 3])
    })

    test('activeVaultList returns filtered values based on filterKey', async () => {
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      const result = await appDeps.activeVaultList('test')
      expect(result).toEqual([1, 3])
    })
  })

  describe('exportOtpRecords', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('throws if vault not initialised', async () => {
      await expect(appDeps.exportOtpRecords()).rejects.toThrow(
        'Vault not initialised'
      )
    })
  })

  describe('activeVaultGetWriterKey', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('throws if vault not initialised', () => {
      expect(() => appDeps.activeVaultGetWriterKey()).toThrow(
        'Vault not initialised'
      )
    })

    test('returns the writer key as a hex string', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const result = appDeps.activeVaultGetWriterKey()

      expect(typeof result).toBe('string')
      expect(result).toMatch(/^[0-9a-f]+$/)
    })
  })

  describe('activeVaultFind', () => {
    const initVault = async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
    }

    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('throws if vault not initialised', async () => {
      await expect(
        appDeps.activeVaultFind({ gte: { key: 'a' }, lt: { key: 'b' } })
      ).rejects.toThrow('Vault not initialised')
    })

    test('forwards range bounds to view.find and returns parsed { key, value } pairs', async () => {
      await initVault()
      const instance = appDeps.getActiveVaultInstance()

      instance.base.view.find.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield {
            key: 'actions/queue/AAA/1',
            value: JSON.stringify({ type: 'x' })
          }
          yield {
            key: 'actions/queue/AAA/2',
            value: JSON.stringify({ type: 'y' })
          }
        }
      })

      const result = await appDeps.activeVaultFind({
        gte: { key: 'actions/queue/AAA/' },
        lt: { key: 'actions/queue/AAA0' },
        limit: 50,
        reverse: false
      })

      expect(instance.base.view.find).toHaveBeenCalledWith(
        '@autopass/records',
        {
          gte: { key: 'actions/queue/AAA/' },
          lte: undefined,
          gt: undefined,
          lt: { key: 'actions/queue/AAA0' },
          limit: 50,
          reverse: false
        }
      )
      expect(result).toEqual([
        { key: 'actions/queue/AAA/1', value: { type: 'x' } },
        { key: 'actions/queue/AAA/2', value: { type: 'y' } }
      ])
    })

    test('skips entries with empty value', async () => {
      await initVault()
      const instance = appDeps.getActiveVaultInstance()

      instance.base.view.find.mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield { key: 'a', value: JSON.stringify({ ok: true }) }
          yield { key: 'b', value: null }
          yield { key: 'c', value: undefined }
        }
      })

      const result = await appDeps.activeVaultFind({
        gte: { key: 'a' },
        lt: { key: 'z' }
      })

      expect(result).toEqual([{ key: 'a', value: { ok: true } }])
    })

    test('returns empty array when no records match', async () => {
      await initVault()
      const result = await appDeps.activeVaultFind({
        gte: { key: 'nope/' },
        lt: { key: 'nope0' }
      })
      expect(result).toEqual([])
    })
  })

  describe('Pairing functions', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('pair calls pair with invite code and returns vault id', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      // PearPassPairer.pairInstance reads hashedPassword via vaultsGet.
      const vaultsInst = appDeps.getVaultsInstance()
      vaultsInst.get = jest.fn().mockResolvedValue({
        value: JSON.stringify({ hashedPassword: 'hashed-pw' })
      })

      const { vaultId, encryptionKey } = await appDeps.pairActiveVault(
        'vault-id/invite-code'
      )
      expect(vaultId).toBe('vault-id')
      expect(encryptionKey).toBe('encryption-key')
    })

    test('a failed pairing says "Pairing failed:" once (#82)', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      appDeps.getVaultsInstance().get = jest.fn().mockResolvedValue({
        value: JSON.stringify({ hashedPassword: 'hashed-pw' })
      })
      Autopass.pair.mockReturnValueOnce({
        finished: jest.fn().mockRejectedValue(new Error('Pairing closed')),
        close: jest.fn().mockResolvedValue()
      })

      await expect(
        appDeps.pairActiveVault('vault-id/invite-code')
      ).rejects.toThrow(/^Pairing failed: Pairing closed$/)
    })

    test('a store that holds the vault is refused with VaultStoreNotEmptyError (#82)', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      Corestore.mockImplementationOnce(() => ({
        ready: jest.fn().mockResolvedValue(),
        close: jest.fn().mockResolvedValue(),
        get: jest.fn(() => ({
          ready: jest.fn().mockResolvedValue(),
          close: jest.fn().mockResolvedValue(),
          getUserData: jest.fn().mockResolvedValue(Buffer.alloc(32, 1)),
          length: 5
        }))
      }))

      const pairsBefore = Autopass.pair.mock.calls.length

      await expect(
        appDeps.pairActiveVault('vault-id/invite-code')
      ).rejects.toMatchObject({ name: 'VaultStoreNotEmptyError' })
      expect(Autopass.pair.mock.calls.length).toBe(pairsBefore)
    })
  })

  describe('Blind mirrors management', () => {
    beforeEach(async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const inst = appDeps.getActiveVaultInstance()
      inst.getMirror = jest.fn().mockResolvedValue([{ key: 'a' }, { key: 'b' }])
      inst.addMirror = jest.fn().mockResolvedValue()
      inst.removeMirror = jest.fn().mockResolvedValue()
    })

    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('getBlindMirrors returns mirrors from instance', async () => {
      const res = await appDeps.getBlindMirrors()
      expect(res).toEqual([
        { key: 'a', isDefault: false },
        { key: 'b', isDefault: false }
      ])
    })

    test('addBlindMirrors adds provided keys', async () => {
      const inst = appDeps.getActiveVaultInstance()
      await appDeps.addBlindMirrors(['k1', 'k2'])
      expect(inst.addMirror).toHaveBeenCalledWith('k1')
      expect(inst.addMirror).toHaveBeenCalledWith('k2')
    })

    test('removeBlindMirror removes key', async () => {
      const inst = appDeps.getActiveVaultInstance()
      await appDeps.removeBlindMirror('k1')
      expect(inst.removeMirror).toHaveBeenCalledWith('k1')
    })

    test('addDefaultBlindMirrors adds defaults', async () => {
      const inst = appDeps.getActiveVaultInstance()
      await appDeps.addDefaultBlindMirrors()
      expect(inst.addMirror).toHaveBeenCalled()
    })

    test('removeAllBlindMirrors removes all current mirrors', async () => {
      const inst = appDeps.getActiveVaultInstance()
      inst.getMirror = jest
        .fn()
        .mockResolvedValue([{ key: 'a' }, { key: 'b' }, { key: 'c' }])

      await appDeps.removeAllBlindMirrors()
      expect(inst.removeMirror).toHaveBeenCalledWith('a')
      expect(inst.removeMirror).toHaveBeenCalledWith('b')
      expect(inst.removeMirror).toHaveBeenCalledWith('c')
    })
  })

  describe('restartActiveVault', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('restarts instance when same vault is active', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vaultX',
        encryptionKey: 'encKey'
      })

      const onUpdate = jest.fn()
      await appDeps.initListener({ vaultId: 'vaultX', onUpdate })

      await appDeps.restartActiveVault()
      expect(appDeps.getIsActiveVaultInitialized()).toBe(true)
    })

    test('throws if no previous vault to restart', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.closeAllInstances()
      await expect(appDeps.restartActiveVault()).rejects.toThrow(
        '[restartActiveVault]: No previous active vault to restart'
      )
    })
  })
  describe('initListener', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('initListener should not reinitialize if vaultId matches previous value', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })

      const active = appDeps.getActiveVaultInstance()
      const removeAllListenersSpy = jest.spyOn(active, 'removeAllListeners')

      const onUpdate = jest.fn()
      await appDeps.initListener({ vaultId: 'vault1', onUpdate })

      removeAllListenersSpy.mockClear()

      await appDeps.initListener({ vaultId: 'vault1', onUpdate })
      expect(removeAllListenersSpy).not.toHaveBeenCalled()
    })
  })

  describe('closeAllInstances', () => {
    test('closeAllInstances closes all initialized instances and clears restart cache', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      await appDeps.encryptionInit()

      const activeVault = appDeps.getActiveVaultInstance()
      const vaults = appDeps.getVaultsInstance()
      const encryption = appDeps.getEncryptionInstance()

      const closeSpy1 = jest.spyOn(activeVault, 'close')
      const closeSpy2 = jest.spyOn(vaults, 'close')
      const closeSpy3 = jest.spyOn(encryption, 'close')

      await appDeps.closeAllInstances()

      expect(closeSpy1).toHaveBeenCalled()
      expect(closeSpy2).toHaveBeenCalled()
      expect(closeSpy3).toHaveBeenCalled()

      expect(appDeps.getIsActiveVaultInitialized()).toBe(false)
      expect(appDeps.getIsVaultsInitialized()).toBe(false)
      expect(appDeps.getIsEncryptionInitialized()).toBe(false)

      await expect(appDeps.restartActiveVault()).rejects.toThrow(
        '[restartActiveVault]: No previous active vault to restart'
      )
    })
  })

  describe('suspendAllInstances/resumeAllInstances', () => {
    afterEach(async () => {
      await appDeps.closeAllInstances()
    })

    test('suspendAllInstances calls suspend on all instances', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      await appDeps.encryptionInit()

      const activeVault = appDeps.getActiveVaultInstance()
      const vaults = appDeps.getVaultsInstance()
      const encryption = appDeps.getEncryptionInstance()

      await appDeps.suspendAllInstances()

      expect(activeVault.suspend).toHaveBeenCalled()
      expect(vaults.suspend).toHaveBeenCalled()
      expect(encryption.suspend).toHaveBeenCalled()
    })

    test('resumeAllInstances calls resume on all instances', async () => {
      await appDeps.setStoragePath('/home/testuser/vaultdata')
      await appDeps.masterVaultInit({
        encryptionKey: 'key',
        hashedPassword: 'pw'
      })
      await appDeps.initActiveVaultInstance({
        id: 'vault1',
        encryptionKey: 'key'
      })
      await appDeps.encryptionInit()

      const activeVault = appDeps.getActiveVaultInstance()
      const vaults = appDeps.getVaultsInstance()
      const encryption = appDeps.getEncryptionInstance()

      await appDeps.resumeAllInstances()

      expect(activeVault.resume).toHaveBeenCalled()
      expect(vaults.resume).toHaveBeenCalled()
      expect(encryption.resume).toHaveBeenCalled()
    })

    describe('discovery refresh after resume', () => {
      const fakeSwarm = () => {
        const discovery = { refresh: jest.fn().mockResolvedValue() }
        return {
          destroyed: false,
          suspended: false,
          discovery,
          topics: () => [discovery].values()
        }
      }

      const resumed = async () => {
        await appDeps.setStoragePath('/home/testuser/vaultdata')
        await appDeps.masterVaultInit({
          encryptionKey: 'key',
          hashedPassword: 'pw'
        })
        await appDeps.initActiveVaultInstance({
          id: 'vault1',
          encryptionKey: 'key'
        })
        await appDeps.encryptionInit()
        const swarms = [
          appDeps.getActiveVaultInstance(),
          appDeps.getVaultsInstance(),
          appDeps.getEncryptionInstance()
        ].map((instance) => {
          instance.swarm = fakeSwarm()
          return instance.swarm
        })
        jest.useFakeTimers()
        await appDeps.resumeAllInstances()
        return swarms
      }

      afterEach(() => {
        jest.useRealTimers()
      })

      test('looks up every topic again a few seconds after resume', async () => {
        const swarms = await resumed()

        jest.advanceTimersByTime(appDeps.RESUME_REFRESH_MS - 1)
        for (const swarm of swarms) {
          expect(swarm.discovery.refresh).not.toHaveBeenCalled()
        }
        jest.advanceTimersByTime(1)
        for (const swarm of swarms) {
          expect(swarm.discovery.refresh).toHaveBeenCalledTimes(1)
        }
      })

      test('does not refresh a swarm suspended before the timer fires', async () => {
        const swarms = await resumed()

        await appDeps.suspendAllInstances()
        for (const swarm of swarms) swarm.suspended = true
        expect(jest.getTimerCount()).toBe(0)
        jest.advanceTimersByTime(appDeps.RESUME_REFRESH_MS)
        for (const swarm of swarms) {
          expect(swarm.discovery.refresh).not.toHaveBeenCalled()
        }
      })

      test('leaves no timer once the instances close', async () => {
        const swarms = await resumed()

        await appDeps.closeAllInstances()
        expect(jest.getTimerCount()).toBe(0)
        jest.advanceTimersByTime(appDeps.RESUME_REFRESH_MS)
        for (const swarm of swarms) {
          expect(swarm.discovery.refresh).not.toHaveBeenCalled()
        }
      })
    })
  })

  describe('enrichRecordForClient', () => {
    const totpLogin = () => ({
      id: 'rec-1',
      type: 'login',
      data: {
        title: 'GitHub',
        otp: {
          type: 'TOTP',
          secret: 'JBSWY3DPEHPK3PXP',
          digits: 6,
          period: 30,
          issuer: 'GitHub',
          label: 'user'
        }
      }
    })

    test('default list still attaches a current TOTP code', () => {
      const enriched = appDeps.enrichRecordForClient(totpLogin())
      expect(enriched.data.otp).toBeUndefined()
      expect(enriched.otpPublic.type).toBe('TOTP')
      expect(enriched.otpPublic.currentCode).toMatch(/^\d{6}$/)
    })

    test('includeOtpCodes false strips the secret and skips code generation', () => {
      const enriched = appDeps.enrichRecordForClient(totpLogin(), {
        includeOtpCodes: false
      })
      expect(enriched.data.otp).toBeUndefined()
      expect(enriched.otpPublic.type).toBe('TOTP')
      expect(enriched.otpPublic).not.toHaveProperty('currentCode')
      expect(enriched.otpPublic).not.toHaveProperty('timeRemaining')
    })
  })
})

// #54: Autobase's drain loop sends every error to _onError. With no 'error'
// listener on the Autobase it throws on a microtask (autobase 7.28.1
// index.js:832-853, crashSoon at :2229), which lands in the worklet's
// uncaughtException handler and aborts. A RocksDB write that fails on a
// corrupt block takes that path. Model the base as Autobase does it.
describe('a storage error inside Autobase (#54)', () => {
  let autopassImpl

  const rocksError = () => {
    const cause = new Error(
      'block checksum mismatch: stored = 143101270, computed = 1849269408, type = 4 in vaults/db/000439.sst offset 32683'
    )
    cause.code = 'EIO'
    return new Error('Batch was not applied', { cause })
  }

  beforeEach(async () => {
    autopassImpl = Autopass.getMockImplementation()
    Autopass.mockImplementation((store, opts) => {
      const instance = autopassImpl(store, opts)
      const base = Object.assign(new EventEmitter(), instance.base)
      base._onError = (err) => {
        if (base.listenerCount('error') === 0) throw err
        base.emit('error', err)
      }
      instance.base = base
      return instance
    })
    await appDeps.setStoragePath('/home/testuser/vaultdata')
    await appDeps.masterVaultInit({
      encryptionKey: 'key',
      hashedPassword: 'pw'
    })
  })

  afterEach(async () => {
    await appDeps.closeAllInstances().catch(() => {})
    Autopass.mockImplementation(autopassImpl)
  })

  test('the active vault handles it instead of crashing the worklet', async () => {
    const vault = await appDeps.initActiveVaultInstance({
      id: 'vault1',
      encryptionKey: 'key'
    })

    expect(() => vault.base._onError(rocksError())).not.toThrow()
  })

  test('the master vaults store handles it too', () => {
    const vaults = appDeps.getVaultsInstance()

    expect(() => vaults.base._onError(rocksError())).not.toThrow()
  })

  test('the encryption store handles it too', async () => {
    await appDeps.encryptionInit()
    const encryption = appDeps.getEncryptionInstance()

    expect(() => encryption.base._onError(rocksError())).not.toThrow()
  })

  test('the failed store reports STORAGE_CORRUPT once, rejects calls, and the others keep working', async () => {
    const listener = jest.fn()
    appDeps.setStorageErrorListener(listener)
    const vault = await appDeps.initActiveVaultInstance({
      id: 'vault1',
      encryptionKey: 'key'
    })

    vault.base._onError(rocksError())
    vault.base._onError(rocksError())
    await new Promise((resolve) => setImmediate(resolve))

    expect(appDeps.getStorageError('active')).toEqual({
      code: 'STORAGE_CORRUPT',
      message: expect.stringContaining('block checksum mismatch')
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({
      store: 'active',
      code: 'STORAGE_CORRUPT',
      message: expect.stringContaining('block checksum mismatch')
    })
    await expect(
      appDeps.activeVaultAdd('record/1', { id: '1' })
    ).rejects.toMatchObject({ code: 'STORAGE_CORRUPT' })
    expect(appDeps.getStorageError('vaults')).toBeNull()
    await expect(appDeps.vaultsGet('vault/1')).resolves.toBeDefined()

    appDeps.setStorageErrorListener(null)
  })

  test('another error is STORAGE_ERROR, and reopening the store clears it', async () => {
    const vaults = appDeps.getVaultsInstance()

    vaults.base._onError(new Error('something else'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(appDeps.getStorageError('vaults')).toEqual({
      code: 'STORAGE_ERROR',
      message: 'something else'
    })
    expect(appDeps.getIsVaultsInitialized()).toBe(false)

    await appDeps.masterVaultInit({
      encryptionKey: 'key',
      hashedPassword: 'pw'
    })
    expect(appDeps.getStorageError('vaults')).toBeNull()
  })
})

// #67: Corestore holds an exclusive file lock on its directory. Model it:
// a second open of a held path fails in ready(), as corestore 7.12 does.
describe('encryptionInit while the encryption store is already open (#67)', () => {
  const held = new Set()
  let autopassImpl
  let corestoreImpl

  beforeEach(async () => {
    autopassImpl = Autopass.getMockImplementation()
    corestoreImpl = Corestore.getMockImplementation()
    Corestore.mockImplementation((path, opts) => ({
      ...corestoreImpl(path, opts),
      __path: path
    }))
    Autopass.mockImplementation((store, opts) => {
      const instance = autopassImpl(store, opts)
      const path = store.__path
      instance.ready = jest.fn(async () => {
        await new Promise((resolve) => setImmediate(resolve))
        if (held.has(path)) {
          throw new Error('File descriptor could not be locked')
        }
        held.add(path)
      })
      instance.close = jest.fn(async () => {
        held.delete(path)
      })
      return instance
    })
    await appDeps.setStoragePath('/home/testuser/vaultdata')
  })

  afterEach(async () => {
    await appDeps.closeAllInstances().catch(() => {})
    held.clear()
    Autopass.mockImplementation(autopassImpl)
    Corestore.mockImplementation(corestoreImpl)
  })

  const encryptionOpens = () =>
    Corestore.mock.calls.filter(([path]) => path.endsWith('/encryption')).length

  test('a second call keeps the open store usable', async () => {
    await appDeps.encryptionInit()

    await expect(appDeps.encryptionInit()).resolves.toBeUndefined()
    expect(appDeps.getIsEncryptionInitialized()).toBe(true)
    await expect(appDeps.encryptionGet('k')).resolves.toEqual({
      id: 'vault-id'
    })
  })

  test('concurrent callers share one open', async () => {
    const before = encryptionOpens()

    await Promise.all([appDeps.encryptionInit(), appDeps.encryptionInit()])

    expect(encryptionOpens() - before).toBe(1)
    expect(appDeps.getIsEncryptionInitialized()).toBe(true)
  })

  test('closeAllInstances releases the lock after a second call', async () => {
    await appDeps.encryptionInit()
    await appDeps.encryptionInit().catch(() => {})

    await appDeps.closeAllInstances()

    expect([...held].filter((p) => p.endsWith('/encryption'))).toEqual([])
  })

  test('a failed update during open closes the new store and leaves the flag false', async () => {
    const realImpl = Autopass.getMockImplementation()
    let opened
    Autopass.mockImplementationOnce((store, opts) => {
      opened = realImpl(store, opts)
      opened.base.update = jest.fn().mockRejectedValue(new Error('update'))
      return opened
    })

    await expect(appDeps.encryptionInit()).rejects.toThrow('update')

    expect(opened.close).toHaveBeenCalled()
    expect(appDeps.getIsEncryptionInitialized()).toBe(false)
    expect([...held].filter((p) => p.endsWith('/encryption'))).toEqual([])
    await expect(appDeps.encryptionInit()).resolves.toBeUndefined()
    expect(appDeps.getIsEncryptionInitialized()).toBe(true)
  })

  test('closeAllInstances during an open closes the store it opened', async () => {
    const init = appDeps.encryptionInit()
    await appDeps.closeAllInstances()
    await init

    expect([...held].filter((p) => p.endsWith('/encryption'))).toEqual([])
  })
})

// #79 (Finding S1): scheduleIncrementalReconcile starts a reconcile on every
// debounce tick without waiting for the one before it, and the last run to
// finish replaces previousV1RecordIds. Order forced here, on one peer:
//   1. vaultRemove('record-v2/r1') removes v2; its v1 removal is held.
//   2. Run W lists record/r1 alone and writes v2 again from it (held).
//   3. The v1 removal goes through. Run C lists neither row.
//   4. W's write lands; W sets previousV1RecordIds = {r1}.
//   5. C finishes last and sets previousV1RecordIds = {}.
//   6. Run D lists the rebuilt v2 alone and leaves it: r1 is back.
// Each hold gives up after HOLD_MS, so a reconcile that runs one run at a
// time does not deadlock here and deletes the rebuilt row.
describe('incremental reconciles that overlap a delete (#79)', () => {
  const HOLD_MS = 400
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const hold = (promise) => Promise.race([promise, sleep(HOLD_MS)])
  const deferred = () => {
    let resolve
    const promise = new Promise((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  let autopassImpl
  let corestoreImpl
  let rows
  let hooks
  let emitUpdate
  let updates

  beforeEach(async () => {
    rows = new Map()
    hooks = { list: null, add: null, remove: null }
    updates = 0
    autopassImpl = Autopass.getMockImplementation()
    corestoreImpl = Corestore.getMockImplementation()
    Corestore.mockImplementation((path, opts) => ({
      ...corestoreImpl(path, opts),
      __path: path
    }))
    Autopass.mockImplementation((store, opts) => {
      const instance = autopassImpl(store, opts)
      if (!store.__path.includes('/vault/')) return instance
      instance.get = jest.fn(async (key) =>
        rows.has(key) ? { value: rows.get(key) } : null
      )
      instance.add = jest.fn(async (key, value) => {
        await hooks.add?.(key)
        rows.set(key, value)
      })
      instance.remove = jest.fn(async (key) => {
        await hooks.remove?.(key)
        rows.delete(key)
      })
      instance.list = jest.fn(async () => {
        const snapshot = [...rows].map(([key, value]) => ({ key, value }))
        const deliver = (await hooks.list?.()) ?? Promise.resolve()
        const handlers = {}
        // collectEntriesByFilter attaches its handlers after list() resolves
        deliver.then(() =>
          setTimeout(() => {
            for (const entry of snapshot) handlers.data(entry)
            handlers.end()
          }, 0)
        )
        return {
          on: (event, fn) => {
            handlers[event] = fn
          }
        }
      })
      instance.on = jest.fn((event, fn) => {
        if (event === 'update') emitUpdate = fn
      })
      return instance
    })

    await appDeps.setStoragePath('/home/testuser/vaultdata')
    await appDeps.masterVaultInit({
      encryptionKey: 'key',
      hashedPassword: 'pw'
    })
  })

  afterEach(async () => {
    await appDeps.closeAllInstances().catch(() => {})
    Autopass.mockImplementation(autopassImpl)
    Corestore.mockImplementation(corestoreImpl)
  })

  const openVault = async () => {
    await appDeps.initActiveVaultInstance({
      id: 'shared',
      encryptionKey: 'key'
    })
    await appDeps.initListener({
      vaultId: 'shared',
      onUpdate: () => {
        updates++
      }
    })
  }

  test('two ticks during a held run make exactly one more run', async () => {
    await openVault()
    const release = deferred()
    let runs = 0
    hooks.list = async () => {
      runs++
      if (runs === 1) return release.promise
    }

    emitUpdate()
    await sleep(150) // run 1 starts and its listing is held
    emitUpdate()
    await sleep(150) // tick 2 queues run 2
    emitUpdate()
    await sleep(150) // tick 3 folds into run 2
    expect(runs).toBe(1)
    release.resolve()
    await sleep(300)

    expect(runs).toBe(2)
    expect(updates).toBe(3)
  })

  test("vaultRemove('record-v2/x') removes record/x before record-v2/x", async () => {
    await openVault()
    const removed = []
    hooks.remove = async (key) => {
      removed.push(key)
    }

    await appDeps.vaultRemove('record-v2/x')

    expect(removed.slice(0, 2)).toEqual(['record/x', 'record-v2/x'])
  })

  test('a deleted record stays deleted', async () => {
    const record = {
      id: 'r1',
      type: 'note',
      vaultId: 'shared',
      folder: null,
      isFavorite: false,
      createdAt: 1,
      updatedAt: 1,
      version: 1,
      data: { title: 'r1' }
    }
    rows.set('record/r1', JSON.stringify(record))

    await appDeps.initActiveVaultInstance({
      id: 'shared',
      encryptionKey: 'key'
    })
    await appDeps.initListener({
      vaultId: 'shared',
      onUpdate: () => {
        updates++
      }
    })
    expect(rows.has('record-v2/r1')).toBe(true)

    const wListed = deferred()
    const cListed = deferred()
    const wDone = deferred()
    let lists = 0
    let wWrite = false

    // 1. Hold the mirrored v1 removal until run W has listed.
    hooks.remove = async (key) => {
      if (key !== 'record/r1') return
      hooks.remove = null
      emitUpdate()
      await hold(wListed.promise)
    }
    // 2/3. W's listing goes through; C's is taken now, handed over after W.
    hooks.list = async () => {
      lists++
      if (lists === 1) {
        wListed.resolve()
        return
      }
      hooks.list = null
      cListed.resolve()
      return hold(wDone.promise)
    }
    // 4. W rewrites v2 from v1, held until C has listed.
    hooks.add = async (key) => {
      if (key !== 'record-v2/r1' || wWrite) return
      wWrite = true
      await hold(cListed.promise)
      const before = updates
      void (async () => {
        while (updates === before) await sleep(5)
        wDone.resolve()
      })()
    }

    await appDeps.vaultRemove('record-v2/r1')
    emitUpdate()
    await sleep(3 * HOLD_MS)
    hooks.list = hooks.add = hooks.remove = null

    // 6. Any later reconcile.
    emitUpdate()
    await sleep(300)

    expect(rows.has('record/r1')).toBe(false)
    expect(rows.has('record-v2/r1')).toBe(false)
  }, 15000)
})
