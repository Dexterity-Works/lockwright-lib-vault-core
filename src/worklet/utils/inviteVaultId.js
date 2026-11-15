// An invite is `<vaultId>/<autopassInvite>` and the inviter picks the id. The
// id names the store dir vault/<id>, so only the forms this app generates are
// accepted: 32 lowercase hex, or a lowercase UUID for older vaults. An
// upper-case copy of a local id is the same dir on NTFS and APFS, and Win32
// drops trailing dots and spaces.
const VAULT_ID =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export class InvalidInviteVaultIdError extends Error {
  constructor() {
    super('Pairing refused: the invite has an invalid vault id')
    this.name = 'InvalidInviteVaultIdError'
  }
}

/**
 * @param {unknown} id
 * @returns {boolean}
 */
export const isValidVaultId = (id) =>
  typeof id === 'string' && VAULT_ID.test(id)
