import { constantTimeHashCompare } from 'lockwright-lib-utils/password-check'

import {
  encryptionAdd,
  encryptionGet,
  encryptionRemove,
  getIsEncryptionInitialized,
  encryptionInit,
  rateLimitRecordFailure,
  vaultsAdd,
  closeVaultsInstance,
  vaultsGet,
  getIsVaultsInitialized,
  masterVaultInit,
  masterVaultInitWithNewBlindEncryption,
  vaultsList,
  closeActiveVaultInstance,
  initActiveVaultInstance,
  getIsActiveVaultInitialized,
  activeVaultGet,
  initInstanceWithNewBlindEncryption
} from './appDeps'
import { decryptVaultKey } from './decryptVaultKey'
import { encryptVaultKeyWithHashedPassword } from './encryptVaultKeyWithHashedPassword'
import { encryptVaultWithKey } from './encryptVaultWithKey'
import { getDecryptionKey } from './getDecryptionKey'
import { hashPassword } from './hashPassword'

// Written before a password change touches any store, removed when every
// store is re-wrapped. Holds the new salt and vault-key ciphertext, and each
// hashed password wrapped under the other, so either password can finish an
// interrupted change at the next unlock.
const ROTATION_KEY = 'masterPasswordRotation'

const wrapHash = (wrappingHash, hash) =>
  encryptVaultWithKey(wrappingHash, Buffer.from(hash, 'hex').toString('base64'))

const unwrapHash = (wrappingHash, box) => {
  if (!box?.ciphertext || !box?.nonce) return undefined
  const hash = decryptVaultKey({ ...box, hashedPassword: wrappingHash })
  return hash ? Buffer.from(hash, 'base64').toString('hex') : undefined
}

class MasterPasswordManager {
  async ensureEncryptionInitialized() {
    if (!getIsEncryptionInitialized()) {
      await encryptionInit()
    }
  }

  async ensureVaultsInitialized({ encryptionKey, hashedPassword }) {
    if (!getIsVaultsInitialized()) {
      await masterVaultInit({ encryptionKey, hashedPassword })
    }
  }

  async getExistingMasterEncryption() {
    if (getIsVaultsInitialized()) {
      const masterEnc = await vaultsGet('masterEncryption')
      if (masterEnc) {
        return masterEnc
      }
    }

    await this.ensureEncryptionInitialized()
    const enc = await encryptionGet('masterPassword')
    return enc
  }

  async createMasterPassword({ passwordBase64 }) {
    if (!passwordBase64) {
      throw new Error('Password is required')
    }

    await this.ensureEncryptionInitialized()

    const existing = await encryptionGet('masterPassword')
    if (existing) {
      throw new Error('Master password already exists')
    }

    const { hashedPassword, salt } = hashPassword(passwordBase64)
    const { ciphertext, nonce } =
      encryptVaultKeyWithHashedPassword(hashedPassword)

    const decryptedKey = decryptVaultKey({
      ciphertext,
      nonce,
      hashedPassword
    })

    if (!decryptedKey) {
      throw new Error('Error decrypting vault key')
    }

    await this.ensureVaultsInitialized({
      encryptionKey: decryptedKey,
      hashedPassword
    })

    await vaultsAdd('masterEncryption', {
      ciphertext,
      nonce,
      salt,
      hashedPassword
    })

    await closeVaultsInstance()

    await encryptionAdd('masterPassword', {
      ciphertext,
      nonce,
      salt
    })

    return { hashedPassword, salt, ciphertext, nonce }
  }

  async initWithPassword({ passwordBase64 }) {
    if (!passwordBase64) {
      throw new Error('Password is required')
    }

    if (getIsVaultsInitialized()) {
      const masterEncryption = await vaultsGet('masterEncryption')

      if (!masterEncryption) {
        throw new Error('Master encryption not found')
      }

      const derived = getDecryptionKey({
        salt: masterEncryption.salt,
        password: passwordBase64
      })

      if (!constantTimeHashCompare(masterEncryption.hashedPassword, derived)) {
        throw new Error(
          'Provided credentials do not match existing master encryption'
        )
      }

      return { success: true }
    }

    await this.ensureEncryptionInitialized()

    const encryptionGetRes = await encryptionGet('masterPassword')
    if (!encryptionGetRes) {
      throw new Error('Master password not set')
    }

    const { ciphertext, nonce, salt } = encryptionGetRes

    let hashedPassword = getDecryptionKey({
      salt,
      password: passwordBase64
    })

    let decryptVaultKeyRes = decryptVaultKey({
      ciphertext,
      nonce,
      hashedPassword
    })

    const rotation = await this.getPendingRotation()

    if (!decryptVaultKeyRes && rotation) {
      hashedPassword = getDecryptionKey({
        salt: rotation.salt,
        password: passwordBase64
      })
      decryptVaultKeyRes = decryptVaultKey({
        ciphertext: rotation.ciphertext,
        nonce: rotation.nonce,
        hashedPassword
      })
    }

    if (!decryptVaultKeyRes) {
      await rateLimitRecordFailure()
      throw new Error('Error decrypting vault key')
    }

    if (rotation) {
      await this.resumeRotation({
        rotation,
        hashedPassword,
        vaultKey: decryptVaultKeyRes
      })
      return { success: true }
    }

    await masterVaultInit({
      encryptionKey: decryptVaultKeyRes,
      hashedPassword
    })

    return { success: true }
  }

  async updateMasterPassword({ newPassword, currentPassword }) {
    if (!newPassword || !currentPassword) {
      throw new Error('New and current passwords are required')
    }

    await this.ensureEncryptionInitialized()

    const masterEncryption = await this.getExistingMasterEncryption()

    if (!masterEncryption) {
      throw new Error('Master password not found')
    }

    const {
      ciphertext: currentCiphertext,
      nonce: currentNonce,
      salt: currentSalt,
      hashedPassword: currentHashedPassword
    } = masterEncryption

    const derivedCurrent = getDecryptionKey({
      salt: currentSalt,
      password: currentPassword
    })

    if (
      currentHashedPassword &&
      !constantTimeHashCompare(currentHashedPassword, derivedCurrent)
    ) {
      throw new Error('Invalid password')
    }

    const currentVaultKey = decryptVaultKey({
      ciphertext: currentCiphertext,
      nonce: currentNonce,
      hashedPassword: currentHashedPassword || derivedCurrent
    })

    if (!currentVaultKey) {
      throw new Error('Error decrypting vault key')
    }

    const { hashedPassword: newHashedPassword, salt: newSalt } =
      hashPassword(newPassword)

    const { ciphertext, nonce } = encryptVaultWithKey(
      newHashedPassword,
      currentVaultKey
    )

    const verifyKey = decryptVaultKey({
      ciphertext,
      nonce,
      hashedPassword: newHashedPassword
    })

    if (!constantTimeHashCompare(verifyKey, currentVaultKey, 'base64')) {
      throw new Error('Failed to verify new password encryption')
    }

    // Get active vault info before closing anything
    const activeVault = await activeVaultGet('vault')
    const activeVaultId = activeVault?.id

    const rotation = {
      ciphertext,
      nonce,
      salt: newSalt,
      oldHash: wrapHash(newHashedPassword, currentHashedPassword),
      newHash: wrapHash(currentHashedPassword, newHashedPassword)
    }
    await encryptionAdd(ROTATION_KEY, rotation)

    await this.completeRotation({
      rotation,
      vaultKey: currentVaultKey,
      newHashedPassword,
      currentHashedPassword,
      activeVaultId
    })

    return {
      hashedPassword: newHashedPassword,
      salt: newSalt,
      ciphertext,
      nonce
    }
  }

  async initWithCredentials({ ciphertext, nonce, hashedPassword }) {
    if (!ciphertext || !nonce || !hashedPassword) {
      throw new Error('Missing required parameters')
    }

    await this.ensureEncryptionInitialized()

    const decryptVaultKeyRes = decryptVaultKey({
      ciphertext,
      nonce,
      hashedPassword
    })

    if (!decryptVaultKeyRes) {
      throw new Error('Error decrypting vault key')
    }

    const rotation = await this.getPendingRotation()
    if (rotation) {
      await this.resumeRotation({
        rotation,
        hashedPassword,
        vaultKey: decryptVaultKeyRes
      })
      return { success: true }
    }

    await masterVaultInit({
      encryptionKey: decryptVaultKeyRes,
      hashedPassword
    })

    return { success: true }
  }

  async getPendingRotation() {
    const rotation = await encryptionGet(ROTATION_KEY)
    return rotation?.oldHash && rotation?.newHash ? rotation : null
  }

  // Finish a change that stopped partway, with whichever of the two
  // passwords the user gave. Leaves the catalog open under the new one.
  async resumeRotation({ rotation, hashedPassword, vaultKey }) {
    const oldHashedPassword = unwrapHash(hashedPassword, rotation.oldHash)
    const newHashedPassword = oldHashedPassword
      ? hashedPassword
      : unwrapHash(hashedPassword, rotation.newHash)

    if (!newHashedPassword) {
      throw new Error('Error decrypting vault key')
    }

    await this.completeRotation({
      rotation,
      vaultKey,
      newHashedPassword,
      currentHashedPassword: oldHashedPassword || hashedPassword
    })
  }

  // Every step is safe to repeat: a store already under the new password
  // opens as it is. On a throw the catalog is closed, so the next unlock
  // takes the path that finishes the change instead of finding it open.
  async completeRotation(params) {
    try {
      await this.rewrapEverything(params)
    } catch (error) {
      if (getIsVaultsInitialized()) {
        try {
          await closeVaultsInstance()
        } catch {
          // the change's error is the one to report
        }
      }
      throw error
    }
  }

  async rewrapEverything({
    rotation,
    vaultKey,
    newHashedPassword,
    currentHashedPassword,
    activeVaultId
  }) {
    if (getIsVaultsInitialized()) {
      await closeVaultsInstance()
    }

    await masterVaultInitWithNewBlindEncryption({
      encryptionKey: vaultKey,
      newHashedPassword,
      currentHashedPassword
    })

    await vaultsAdd('masterEncryption', {
      ciphertext: rotation.ciphertext,
      nonce: rotation.nonce,
      salt: rotation.salt,
      hashedPassword: newHashedPassword
    })

    await this.updateAllVaultsBlindEncryption({
      currentHashedPassword,
      newHashedPassword,
      activeVaultId,
      masterEncryptionKey: vaultKey
    })

    await encryptionAdd('masterPassword', {
      ciphertext: rotation.ciphertext,
      nonce: rotation.nonce,
      salt: rotation.salt
    })

    await encryptionRemove(ROTATION_KEY)
  }

  async updateAllVaultsBlindEncryption({
    currentHashedPassword,
    newHashedPassword,
    activeVaultId,
    masterEncryptionKey
  }) {
    if (getIsActiveVaultInitialized()) {
      await closeActiveVaultInstance()
    }

    const allVaults = await vaultsList('vault/')

    // Update blind encryption for each vault
    // Note: Blind encryption uses master password's hashedPassword for all vaults
    // The vault's encryption key is only for encrypting vault data, not blind encryption
    for (const vault of allVaults) {
      if (!vault?.id) {
        continue
      }

      // Reinitialize vault storage with new blind encryption
      // Blind encryption is always based on master password, so we can update all vaults
      const vaultInstance = await initInstanceWithNewBlindEncryption({
        path: `vault/${vault.id}`,
        encryptionKey: masterEncryptionKey,
        newHashedPassword,
        currentHashedPassword
      })

      await vaultInstance.close()
    }

    // Reopen the previously active vault if it was open
    if (activeVaultId && masterEncryptionKey) {
      await initActiveVaultInstance({
        id: activeVaultId,
        encryptionKey: masterEncryptionKey
      })
    }

    return { success: true }
  }
}

export const masterPasswordManager = new MasterPasswordManager()
