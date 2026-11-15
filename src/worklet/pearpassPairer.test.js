import { randomBytes } from 'crypto'

import { jest } from '@jest/globals'
import Swarmconf from '@tetherto/swarmconf'
import Autopass from 'autopass'
import Corestore from 'corestore'

import { PearPassPairer } from './pearpassPairer'

// Mock the native modules before importing anything that depends on them
jest.mock('autopass', () => ({
  __esModule: true,
  default: {
    pair: jest.fn()
  }
}))

jest.mock('corestore', () => jest.fn())

jest.mock('@tetherto/swarmconf', () =>
  jest.fn().mockImplementation(() => ({
    ready: jest.fn().mockResolvedValue(undefined),
    current: {
      blindRelays: []
    }
  }))
)

// appDeps transitively imports bare-fs (uses `using` syntax Jest can't parse),
// so we mock the only export pearpassPairer needs from it.
jest.mock('./appDeps', () => ({
  __esModule: true,
  getHashedPassword: jest.fn().mockResolvedValue('hashed-password')
}))

// blind-encryption-sodium pulls in sodium-universal native bindings; mock it.
jest.mock('blind-encryption-sodium', () =>
  jest.fn().mockImplementation(() => ({}))
)

describe('PearPassPairer', () => {
  let pairer
  let mockStore
  let mockInstance
  let mockPair
  let mockSwarmconf
  let mockLocalCore

  beforeEach(() => {
    jest.clearAllMocks()

    mockInstance = {
      ready: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      encryptionKey: randomBytes(32)
    }

    mockPair = {
      finished: jest.fn().mockResolvedValue(mockInstance),
      close: jest.fn().mockResolvedValue(undefined)
    }

    Autopass.pair.mockReturnValue(mockPair)

    // A fresh store: the local writer core is empty and has no referrer.
    mockLocalCore = {
      ready: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      getUserData: jest.fn().mockResolvedValue(null),
      length: 0
    }

    mockStore = {
      close: jest.fn().mockResolvedValue(undefined),
      get: jest.fn(() => mockLocalCore)
    }
    Corestore.mockImplementation(() => mockStore)

    mockSwarmconf = {
      ready: jest.fn().mockResolvedValue(undefined),
      current: {
        blindRelays: []
      }
    }
    Swarmconf.mockImplementation(() => mockSwarmconf)

    pairer = new PearPassPairer()
  })

  describe('pairInstance', () => {
    const path = '/fake/path'
    const invite = 'test-invite'

    it('should successfully pair an instance and return the base64 encryption key', async () => {
      const expectedKey = mockInstance.encryptionKey.toString('base64')

      const result = await pairer.pairInstance(path, invite)

      expect(Corestore).toHaveBeenCalledWith(path)
      expect(Autopass.pair).toHaveBeenCalledWith(
        mockStore,
        invite,
        expect.objectContaining({
          relayThrough: [],
          blindEncryption: expect.anything()
        })
      )
      expect(mockPair.finished).toHaveBeenCalled()
      expect(mockInstance.ready).toHaveBeenCalled()
      expect(mockInstance.close).toHaveBeenCalled()
      expect(mockPair.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
      expect(pairer.store).toBeNull()
      expect(pairer.pair).toBeNull()
      expect(result).toBe(expectedKey)
    })

    it('should throw an error if the store fails to create', async () => {
      Corestore.mockImplementation(() => {
        throw new Error('Error creating store')
      })

      await expect(pairer.pairInstance(path, invite)).rejects.toThrow(
        'Error creating store'
      )
    })

    it('should propagate errors from pair.finished()', async () => {
      const pairingError = new Error('Pairing failed')
      mockPair.finished.mockRejectedValue(pairingError)

      await expect(pairer.pairInstance(path, invite)).rejects.toThrow(
        'Pairing failed'
      )
      expect(mockPair.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
    })

    it('should propagate errors from instance.ready()', async () => {
      const readyError = new Error('Instance not ready')
      mockInstance.ready.mockRejectedValue(readyError)

      await expect(pairer.pairInstance(path, invite)).rejects.toThrow(
        'Instance not ready'
      )
      expect(mockPair.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
    })

    it('should propagate errors from instance.close()', async () => {
      const closeError = new Error('Failed to close instance')
      mockInstance.close.mockRejectedValue(closeError)

      await expect(pairer.pairInstance(path, invite)).rejects.toThrow(
        'Failed to close instance'
      )
      expect(mockPair.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
    })
  })

  describe('pairInstance on a store that already holds a vault (#82)', () => {
    it('refuses a store whose local core has blocks, without pairing', async () => {
      mockLocalCore.length = 3

      await expect(
        pairer.pairInstance('/fake/path', 'test-invite')
      ).rejects.toMatchObject({ name: 'VaultStoreNotEmptyError' })
      expect(Autopass.pair).not.toHaveBeenCalled()
      expect(mockLocalCore.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
      expect(pairer.store).toBeNull()
    })

    it('refuses a store that an Autobase has opened before', async () => {
      mockLocalCore.getUserData.mockImplementation(async (key) =>
        key === 'referrer' ? Buffer.alloc(32, 1) : null
      )

      await expect(
        pairer.pairInstance('/fake/path', 'test-invite')
      ).rejects.toMatchObject({ name: 'VaultStoreNotEmptyError' })
      expect(Autopass.pair).not.toHaveBeenCalled()
    })
  })

  describe('cancelPairing', () => {
    // #81: Autopass's pairer closes this.base, which it never sets, and onadd
    // has already nulled its swarm and store. The Autopass that onadd built,
    // and its swarm, stay open unless the cancel closes them.
    it('closes the Autopass and swarm that onadd built, before the store', async () => {
      const order = []
      const swarm = {
        destroy: jest.fn(async () => {
          order.push('swarm')
        })
      }
      mockPair.pass = {
        swarm,
        close: jest.fn(async () => {
          order.push('pass')
        })
      }
      mockStore.close.mockImplementation(async () => {
        order.push('store')
      })
      pairer.store = mockStore
      pairer.pair = mockPair

      await pairer.cancelPairing()

      expect(swarm.destroy).toHaveBeenCalled()
      expect(mockPair.pass.close).toHaveBeenCalled()
      expect(order).toEqual(['swarm', 'pass', 'store'])
    })

    it('still closes the store when closing the Autopass throws', async () => {
      mockPair.pass = {
        swarm: { destroy: jest.fn().mockRejectedValue(new Error('x')) },
        close: jest.fn().mockRejectedValue(new Error('SESSION_CLOSED'))
      }
      pairer.store = mockStore
      pairer.pair = mockPair

      await expect(pairer.cancelPairing()).resolves.toBeUndefined()
      expect(mockStore.close).toHaveBeenCalled()
    })

    it('should still close the store even if pair.close throws', async () => {
      mockPair.close.mockRejectedValue(new Error('Pairing closed'))

      pairer.store = mockStore
      pairer.pair = mockPair

      await expect(pairer.cancelPairing()).resolves.toBeUndefined()

      expect(mockPair.close).toHaveBeenCalled()
      expect(mockStore.close).toHaveBeenCalled()
      expect(pairer.store).toBeNull()
      expect(pairer.pair).toBeNull()
    })
  })
})
