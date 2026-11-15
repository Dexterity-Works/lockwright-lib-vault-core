import Autopass from 'autopass'
import b4a from 'b4a'
import BlindEncryptionSodium from 'blind-encryption-sodium'
import Corestore from 'corestore'

import { getHashedPassword } from './appDeps'
import { getConfig } from './utils/swarm'

export class VaultStoreNotEmptyError extends Error {
  constructor() {
    super('Pairing refused: the vault store already holds a vault')
    this.name = 'VaultStoreNotEmptyError'
  }
}

// Autobase sets `referrer` on its local core when it opens a store, and a
// writer's local core has blocks. Autopass.pair on such a store never
// resolves.
const holdsVault = async (store) => {
  const core = store.get({ name: 'local', active: false })
  try {
    await core.ready()
    return core.length > 0 || !!(await core.getUserData('referrer'))
  } finally {
    await core.close()
  }
}

export class PearPassPairer {
  constructor() {
    /**
     * @type {Corestore | null}
     */
    this.store = null
    /**
     * @type {any | null}
     */
    this.pair = null
    /**
     * Used to serialize cleanup so we don't leave partially-closed resources around.
     * @type {Promise<void>}
     */
    this._cleanupInFlight = Promise.resolve()
  }

  async pairInstance(path, invite) {
    // We start from a clean state (important after timeouts / expired invites).
    await this.cancelPairing()

    const store = new Corestore(path)
    this.store = store

    if (!store) {
      throw new Error('Error creating store')
    }

    if (await holdsVault(store)) {
      await this.cancelPairing()
      throw new VaultStoreNotEmptyError()
    }

    const conf = await getConfig(store)

    const hashedPassword = await getHashedPassword()

    if (!hashedPassword) {
      throw new Error('Hashed password not found')
    }

    const pair = Autopass.pair(store, invite, {
      relayThrough: conf.current.blindRelays,
      blindEncryption: new BlindEncryptionSodium(
        b4a.alloc(32, hashedPassword, 'utf-8')
      )
    })
    this.pair = pair

    try {
      const instance = await pair.finished()
      await instance.ready()

      const encryptionKey = instance.encryptionKey.toString('base64')

      await instance.close()
      return encryptionKey
    } catch (error) {
      throw new Error(`Pairing failed: ${error.message}`)
    } finally {
      await this.cancelPairing()
    }
  }

  async cancelPairing() {
    // Serialize cleanup to avoid races between pairInstance() finally and an explicit cancel RPC.
    this._cleanupInFlight = this._cleanupInFlight.then(async () => {
      const pair = this.pair
      const store = this.store

      // Clear references first so concurrent callers won't try to reuse half-closed resources.
      this.pair = null
      this.store = null

      try {
        await pair?.close()
      } catch {
        // Ignore close errors
      }

      // After onadd, the pairer's close does not reach the Autopass it built
      // or its swarm (Autopass 3.3 closes this.base, which it never sets).
      // Close them before the store they run on.
      try {
        await pair?.pass?.swarm?.destroy()
      } catch {
        // Ignore close errors
      }

      try {
        await pair?.pass?.close()
      } catch {
        // Ignore close errors
      }

      try {
        await store?.close()
      } catch {
        // Ignore close errors
      }
    })

    await this._cleanupInFlight
  }
}
