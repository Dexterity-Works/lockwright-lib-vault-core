// Real Corestore, Autopass and blind encryption on disk. Only the Bare
// builtins and the swarm config are swapped for Node equivalents.
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

import * as appDeps from './appDeps'
import { masterPasswordManager } from './masterPasswordManager'

jest.mock('bare-fs', () => require('fs'))
jest.mock('bare-path', () => require('path'))
jest.mock('./utils/swarm', () => ({
  getConfig: async () => ({ current: { blindRelays: [] } })
}))
jest.mock('./utils/workletLogger', () => ({
  workletLogger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() }
}))
jest.mock('./validateAndSanitizePath', () => ({
  validateAndSanitizePath: (p) => p
}))
// The package ships untranspiled ESM; plain equality is enough here.
jest.mock('lockwright-lib-utils/password-check', () => ({
  constantTimeHashCompare: (a, b) => a === b
}))
jest.mock('./getForbiddenRoots', () => ({ getForbiddenRoots: () => [] }))

// Each test opens real Corestores and runs the KDF six to eight times: 35-60 s
// on a loaded machine.
jest.setTimeout(180000)

const b64 = (s) => Buffer.from(s).toString('base64')
const OLD = b64('old password')
const NEW = b64('new password')

let dir
let vaultKeys

const lock = async () => {
  await appDeps.closeAllInstances()
}

// What a client does at the lock screen: rate-limit status, then the password.
const unlock = async (passwordBase64) => {
  if (!appDeps.getIsEncryptionInitialized()) await appDeps.encryptionInit()
  await appDeps.getRateLimitStatus()
  await masterPasswordManager.initWithPassword({ passwordBase64 })
  await appDeps.initActiveVaultInstance({
    id: 'v1',
    encryptionKey: vaultKeys.v1
  })
}

// A master password and `count` vaults, each with one record, then locked.
const setUp = async (count) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpw-rotation-'))
  await appDeps.setStoragePath(dir)
  const { hashedPassword, ciphertext, nonce } =
    await masterPasswordManager.createMasterPassword({ passwordBase64: OLD })
  await masterPasswordManager.initWithCredentials({
    ciphertext,
    nonce,
    hashedPassword
  })
  const ids = []
  vaultKeys = {}
  for (let i = 1; i <= count; i++) {
    const id = `v${i}`
    await appDeps.vaultsAdd(`vault/${id}`, { id })
    const vault = await appDeps.initInstance({
      path: `vault/${id}`,
      hashedPassword,
      encryptionKey: (vaultKeys[id] = crypto.randomBytes(32).toString('base64'))
    })
    await vault.add('record/1', 'secret')
    await vault.close()
    ids.push(id)
  }
  await lock()
  return ids
}

// Every vault store opens under the hashed password the catalog now holds.
const expectAllVaultsOpen = async (ids) => {
  const hashedPassword = await appDeps.getHashedPassword()
  if (appDeps.getIsActiveVaultInitialized()) {
    await appDeps.closeActiveVaultInstance()
  }
  for (const id of ids) {
    const vault = await appDeps.initInstance({
      path: `vault/${id}`,
      hashedPassword
    })
    expect((await vault.get('record/1'))?.value).toBe('secret')
    await vault.close()
  }
}

// Stop the change at the n-th vault re-wrap (1-based).
const failAtVault = (n) => {
  const real = appDeps.initInstanceWithNewBlindEncryption
  let calls = 0
  return jest
    .spyOn(appDeps, 'initInstanceWithNewBlindEncryption')
    .mockImplementation(async (opts) => {
      if (opts.path.startsWith('vault/') && ++calls === n) {
        throw new Error('stopped')
      }
      return real(opts)
    })
}

afterEach(async () => {
  jest.restoreAllMocks()
  await lock().catch(() => {})
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('#132 an interrupted master-password change', () => {
  test('stopped after vault A: the new password opens both vaults', async () => {
    const ids = await setUp(2)
    await unlock(OLD)
    failAtVault(2)

    await expect(
      masterPasswordManager.updateMasterPassword({
        currentPassword: OLD,
        newPassword: NEW
      })
    ).rejects.toThrow()
    jest.restoreAllMocks()
    await lock()

    await unlock(NEW)
    await expectAllVaultsOpen(ids)
  })

  test('stopped between the catalog re-wrap and the salt write: the old password unlocks and the change completes', async () => {
    const ids = await setUp(2)
    await unlock(OLD)
    const real = appDeps.encryptionAdd
    jest
      .spyOn(appDeps, 'encryptionAdd')
      .mockImplementation(async (key, data) => {
        if (key === 'masterPassword') throw new Error('stopped')
        return real(key, data)
      })

    await expect(
      masterPasswordManager.updateMasterPassword({
        currentPassword: OLD,
        newPassword: NEW
      })
    ).rejects.toThrow()
    jest.restoreAllMocks()
    await lock()

    await unlock(OLD)
    await expectAllVaultsOpen(ids)
    await lock()

    // The change completed: the new password is now the one that unlocks.
    await unlock(NEW)
    await expectAllVaultsOpen(ids)
  })

  test('vault 2 of 3 throws: the call rejects and the next unlock recovers all three', async () => {
    const ids = await setUp(3)
    await unlock(OLD)
    failAtVault(2)

    await expect(
      masterPasswordManager.updateMasterPassword({
        currentPassword: OLD,
        newPassword: NEW
      })
    ).rejects.toThrow('stopped')
    jest.restoreAllMocks()
    await lock()

    await unlock(NEW)
    await expectAllVaultsOpen(ids)
  })

  test('a resumed change that stops again leaves the catalog closed for the next unlock', async () => {
    const ids = await setUp(3)
    await unlock(OLD)
    failAtVault(2)
    await expect(
      masterPasswordManager.updateMasterPassword({
        currentPassword: OLD,
        newPassword: NEW
      })
    ).rejects.toThrow('stopped')
    jest.restoreAllMocks()
    await lock()

    failAtVault(2)
    await expect(unlock(NEW)).rejects.toThrow('stopped')
    expect(appDeps.getIsVaultsInitialized()).toBe(false)
    jest.restoreAllMocks()

    await unlock(NEW)
    await expectAllVaultsOpen(ids)
    expect(await appDeps.encryptionGet('masterPasswordRotation')).toBeNull()
  })

  test('an uninterrupted change leaves no pending record', async () => {
    const ids = await setUp(2)
    await unlock(OLD)
    await masterPasswordManager.updateMasterPassword({
      currentPassword: OLD,
      newPassword: NEW
    })
    await expectAllVaultsOpen(ids)
    expect(await appDeps.encryptionGet('masterPasswordRotation')).toBeNull()
    await lock()

    await expect(unlock(OLD)).rejects.toThrow()
    await unlock(NEW)
    await expectAllVaultsOpen(ids)
  })
})
