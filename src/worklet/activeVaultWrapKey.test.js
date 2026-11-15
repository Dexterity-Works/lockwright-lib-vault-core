import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

import Autopass from 'autopass'
import BlindEncryptionSodium from 'blind-encryption-sodium'
import Corestore from 'corestore'

import * as appDeps from './appDeps'
import { decryptVaultKey } from './decryptVaultKey'
import { encryptVaultKeyWithHashedPassword } from './encryptVaultKeyWithHashedPassword'

jest.mock('bare-fs', () => ({
  __esModule: true,
  default: jest.requireActual('fs')
}))
jest.mock('bare-path', () => ({
  __esModule: true,
  default: jest.requireActual('path')
}))
// The stores live under os.tmpdir(), which the worklet refuses on purpose.
jest.mock('./getForbiddenRoots', () => ({ getForbiddenRoots: () => [] }))
jest.mock('./utils/workletLogger', () => ({
  workletLogger: {
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
  }
}))

// Real Autopass and Corestore, but no Hyperswarm: stores replicate over a
// local stream in this test only.
jest.mock('autopass', () => {
  const Real = jest.requireActual('autopass')
  return class extends Real {
    constructor(store, opts) {
      super(store, { ...opts, replicate: false })
    }
  }
})

const randomHash = () => crypto.randomBytes(32).toString('hex')

describe('activeVaultWrapKey (real stores)', () => {
  let dir
  const masterHash = randomHash()
  const blind = () =>
    new BlindEncryptionSodium(Buffer.alloc(32, masterHash, 'utf-8'))

  const openVault = async (encryptionKey) => {
    const instance = await appDeps.initActiveVaultInstance({
      id: 'v1',
      encryptionKey
    })
    return instance
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapkey-'))
    await appDeps.setStoragePath(dir)
    await appDeps.masterVaultInit({ hashedPassword: masterHash })
    await appDeps.vaultsAdd('masterEncryption', { hashedPassword: masterHash })
  })

  afterEach(async () => {
    await appDeps.closeAllInstances()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('a password change wraps the key the vault uses', async () => {
    const oldHash = randomHash()
    const created = encryptVaultKeyWithHashedPassword(oldHash)
    const K = decryptVaultKey({ ...created, hashedPassword: oldHash })

    const vault = await openVault(K)
    await appDeps.activeVaultAdd('record/r', { secret: 'kept' })

    const newHash = randomHash()
    const wrap = appDeps.activeVaultWrapKey({ hashedPassword: newHash })

    const unwrapped = decryptVaultKey({ ...wrap, hashedPassword: newHash })
    expect(unwrapped).toBe(vault.encryptionKey.toString('base64'))
    expect(unwrapped).toBe(K)
    expect(decryptVaultKey({ ...wrap, hashedPassword: oldHash })).toBe(
      undefined
    )

    // A fresh store with no stored key, opened from the new wrap and
    // replicated from the original, reads the vault's records.
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapkey-fresh-'))
    const fresh = new Autopass(new Corestore(freshDir), {
      key: vault.key,
      encryptionKey: Buffer.from(unwrapped, 'base64'),
      blindEncryption: blind()
    })
    await fresh.ready()
    const s1 = vault.base.replicate(true)
    const s2 = fresh.base.replicate(false)
    s1.pipe(s2).pipe(s1)
    s1.on('error', () => {})
    s2.on('error', () => {})
    try {
      for (let i = 0; i < 100 && fresh.base.length < vault.base.length; i++) {
        await fresh.base.update()
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const record = await fresh.get('record/r')
      expect(JSON.parse(record.value)).toEqual({ secret: 'kept' })
    } finally {
      s1.destroy()
      s2.destroy()
      await fresh.close()
      fs.rmSync(freshDir, { recursive: true, force: true })
    }
  }, 60000)

  test('opening with a stale random-key wrap reports the mismatch, and a rewrap fixes it', async () => {
    const createdHash = randomHash()
    const created = encryptVaultKeyWithHashedPassword(createdHash)
    const K = decryptVaultKey({ ...created, hashedPassword: createdHash })
    await openVault(K)
    await appDeps.activeVaultAdd('record/r', { secret: 'kept' })
    await appDeps.closeActiveVaultInstance()

    // What a password change stored before the fix: a random key under the
    // new password's hash.
    const currentHash = randomHash()
    const stale = encryptVaultKeyWithHashedPassword(currentHash)
    const R = decryptVaultKey({ ...stale, hashedPassword: currentHash })
    expect(R).not.toBe(K)

    const reopened = await openVault(R)
    expect(appDeps.activeVaultKeyMismatch(R)).toBe(true)
    expect(appDeps.activeVaultKeyMismatch(K)).toBe(false)
    expect(reopened.encryptionKey.toString('base64')).toBe(K)

    const repaired = appDeps.activeVaultWrapKey({ hashedPassword: currentHash })
    expect(decryptVaultKey({ ...repaired, hashedPassword: currentHash })).toBe(
      K
    )
    expect(decryptVaultKey({ ...repaired, hashedPassword: createdHash })).toBe(
      undefined
    )
  }, 60000)

  test('throws when no vault is open', () => {
    expect(() =>
      appDeps.activeVaultWrapKey({ hashedPassword: randomHash() })
    ).toThrow('Vault not initialised')
  })
})
