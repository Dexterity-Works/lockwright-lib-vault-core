import { redactArgs } from './redact.js'
import { API } from '../api.js'
import { sanitizeRequestDataForLog } from './sanitizeRequestDataForLog.js'

describe('sanitizeRequestDataForLog', () => {
  test('redacts record/ keyed payloads', () => {
    const result = sanitizeRequestDataForLog('ACTIVE_VAULT_ADD', {
      key: 'record/abc',
      data: { data: { password: 'x' }, folder: 'Secrets' }
    })
    expect(result.data.data).toBe('[REDACTED]')
    expect(result.data.folder).toBe('[REDACTED]')
  })

  test('redacts record-v2/ keyed payloads', () => {
    const result = sanitizeRequestDataForLog('ACTIVE_VAULT_ADD', {
      key: 'record-v2/abc',
      data: { data: { password: 'x', uris: [] }, folder: 'Secrets' }
    })
    expect(result.data.data).toBe('[REDACTED]')
    expect(result.data.folder).toBe('[REDACTED]')
  })

  test('an encrypted export does not log the plaintext vault', () => {
    const vault = JSON.stringify({
      records: [{ data: { title: 'Bank', password: 'hunter2' } }]
    })
    const result = sanitizeRequestDataForLog('ENCRYPTION_ENCRYPT_EXPORT_DATA', {
      data: vault,
      password: 'export-pw'
    })
    expect(JSON.stringify(redactArgs([result]))).not.toContain('hunter2')
  })

  // Every command, with a secret wherever the payload can carry user data.
  // A new command fails the coverage check until it gets a row here.
  const SECRET = 'S3CRET'
  const exportJson = JSON.stringify({
    records: [{ data: { title: SECRET, password: SECRET } }]
  })
  const PAYLOADS = {
    STORAGE_PATH_SET: { path: '/data' },
    MASTER_VAULT_INIT: { encryptionKey: SECRET, hashedPassword: SECRET },
    MASTER_VAULT_GET_STATUS: undefined,
    MASTER_VAULT_GET: { key: 'vault/1' },
    MASTER_VAULT_CLOSE: undefined,
    MASTER_VAULT_ADD: { key: 'vault/1', data: { id: '1', name: SECRET } },
    MASTER_VAULT_LIST: { filterKey: 'vault/' },
    ACTIVE_VAULT_FILE_ADD: undefined,
    ACTIVE_VAULT_FILE_REMOVE: { key: 'record/1/file' },
    ACTIVE_VAULT_FILE_GET: { key: 'record/1/file' },
    ACTIVE_VAULT_INIT: { id: '1', encryptionKey: SECRET },
    ACTIVE_VAULT_GET_STATUS: undefined,
    ACTIVE_VAULT_CLOSE: undefined,
    ACTIVE_VAULT_ADD: {
      key: 'record-v2/1',
      data: { data: { password: SECRET, note: SECRET }, folder: SECRET }
    },
    ACTIVE_VAULT_REMOVE: { key: 'record/1' },
    ACTIVE_VAULT_LIST: { filterKey: 'record/', includeOtpCodes: true },
    ACTIVE_VAULT_GET: { key: 'record/1' },
    ACTIVE_VAULT_CREATE_INVITE: undefined,
    ACTIVE_VAULT_DELETE_INVITE: undefined,
    PAIR_ACTIVE_VAULT: { inviteCode: SECRET },
    INIT_LISTENER: { vaultId: '1' },
    ON_UPDATE: undefined,
    ENCRYPTION_INIT: undefined,
    ENCRYPTION_GET_STATUS: undefined,
    ENCRYPTION_GET: { key: 'masterPassword' },
    ENCRYPTION_ADD: {
      key: 'masterPassword',
      data: { ciphertext: SECRET, nonce: SECRET, salt: 'salt' }
    },
    ENCRYPTION_CLOSE: undefined,
    ENCRYPTION_HASH_PASSWORD: { password: SECRET },
    ENCRYPTION_ENCRYPT_VAULT_KEY_WITH_HASHED_PASSWORD: {
      hashedPassword: SECRET
    },
    ENCRYPTION_ENCRYPT_VAULT_WITH_KEY: { hashedPassword: SECRET, key: SECRET },
    ENCRYPTION_DECRYPT_VAULT_KEY: {
      ciphertext: SECRET,
      nonce: SECRET,
      hashedPassword: SECRET
    },
    ENCRYPTION_GET_DECRYPTION_KEY: { salt: 'salt', password: SECRET },
    CLOSE_ALL_INSTANCES: undefined,
    CANCEL_PAIR_ACTIVE_VAULT: undefined,
    BLIND_MIRRORS_GET: undefined,
    BLIND_MIRRORS_ADD: { blindMirrors: [SECRET] },
    BLIND_MIRROR_REMOVE: { key: SECRET },
    BLIND_MIRRORS_ADD_DEFAULTS: undefined,
    BLIND_MIRRORS_REMOVE_ALL: undefined,
    MASTER_PASSWORD_STATUS: undefined,
    RECORD_FAILED_MASTER_PASSWORD: undefined,
    RESET_FAILED_ATTEMPTS: undefined,
    MASTER_PASSWORD_CREATE: { password: SECRET },
    MASTER_PASSWORD_INIT_WITH_PASSWORD: { password: SECRET },
    MASTER_PASSWORD_UPDATE: { currentPassword: SECRET, newPassword: SECRET },
    MASTER_PASSWORD_INIT_WITH_CREDENTIALS: {
      ciphertext: SECRET,
      nonce: SECRET,
      hashedPassword: SECRET
    },
    SET_CORE_STORE_OPTIONS: { coreStoreOptions: {} },
    SET_JOB_STORAGE_PATH: { path: '/jobs' },
    READ_JOB_QUEUE: undefined,
    WRITE_JOB_QUEUE: { jobs: [{ type: 'add', record: { title: SECRET } }] },
    FETCH_FAVICON: { url: `https://${SECRET}.example` },
    ENCRYPTION_ENCRYPT_EXPORT_DATA: { data: exportJson, password: SECRET },
    ENCRYPTION_DECRYPT_EXPORT_DATA: { encryptedData: SECRET, password: SECRET },
    GENERATE_OTP_CODES_BY_IDS: { recordIds: ['1'] },
    GENERATE_HOTP_NEXT: { recordId: '1' },
    ADD_OTP_TO_RECORD: { recordId: '1', otpInput: SECRET },
    REMOVE_OTP_FROM_RECORD: { recordId: '1' },
    SET_LOG_OPTIONS: { logFile: '/log', logLevel: 'info', sentryDsn: SECRET },
    ACTIVE_VAULT_FIND: { gte: 'record/', limit: 10 },
    ACTIVE_VAULT_GET_WRITER_KEY: undefined,
    ENCRYPTION_DECRYPT_BITWARDEN_EXPORT: {
      password: SECRET,
      salt: 'salt',
      kdfType: 0,
      data: SECRET,
      encKeyValidation_DO_NOT_EDIT: SECRET
    },
    REMOVE_VAULT: { vaultId: '1' },
    ON_MASTER_UPDATE: undefined,
    PERSONAL_SWARM_INIT: undefined,
    PERSONAL_SWARM_CLOSE: undefined,
    PERSONAL_SWARM_GET_TOPIC: undefined,
    PERSONAL_SWARM_SEND: { targetTopic: 'ab', envelope: 'cd' },
    ON_PERSONAL_SWARM_ENVELOPE: undefined,
    MASTER_VAULT_REMOVE: { key: 'vault/1' },
    MASTER_VAULT_FIND: { gte: 'vault/' },
    SIGN_MESSAGE: { message: 'ab' },
    VERIFY_SIGNATURE: { message: 'ab', signature: 'cd', publicKey: 'ef' },
    ON_PERSONAL_SWARM_ERROR: undefined,
    FIND_OTP_DUPLICATES: { secret: SECRET, excludeRecordId: '1' },
    EXPORT_OTP_RECORDS: undefined,
    ENCRYPTION_DECRYPT_PROTON_EXPORT: {
      version: 1,
      salt: 'salt',
      content: SECRET,
      password: SECRET
    },
    ENCRYPTION_KEEPASS_ARGON2: { password: SECRET, salt: SECRET },
    ENCRYPTION_DECRYPT_AEGIS_EXPORT: {
      slots: [{ type: 1, key: SECRET }],
      params: { nonce: SECRET },
      db: SECRET,
      password: SECRET
    },
    ACTIVE_VAULT_REMOVE_WRITER: { writerKey: 'ab' },
    GET_VAULT_MIGRATION_STATUS: undefined
  }

  test('every command has a row in the secrets table', () => {
    expect(Object.keys(PAYLOADS).sort()).toEqual(Object.keys(API).sort())
  })

  test.each(Object.keys(API))('%s logs no secret', (commandName) => {
    const logged = redactArgs([
      sanitizeRequestDataForLog(commandName, PAYLOADS[commandName])
    ])
    expect(JSON.stringify(logged) ?? '').not.toContain(SECRET)
  })

  test('an encrypted export logs only its size', () => {
    const payload = { data: exportJson, password: 'export-pw' }
    expect(
      sanitizeRequestDataForLog('ENCRYPTION_ENCRYPT_EXPORT_DATA', payload)
    ).toEqual({ data: '[REDACTED]', size: JSON.stringify(payload).length })
  })
})
