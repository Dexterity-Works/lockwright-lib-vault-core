const KEYED_PAYLOAD_COMMANDS = new Set(['MASTER_VAULT_ADD', 'ACTIVE_VAULT_ADD'])

const BLIND_MIRROR_COMMANDS = new Set([
  'BLIND_MIRRORS_ADD',
  'BLIND_MIRROR_REMOVE'
])

// Fields ./redact.js doesn't catch by name.
const COMMAND_SENSITIVE_FIELDS = {
  ENCRYPTION_ENCRYPT_VAULT_WITH_KEY: ['key'],
  ADD_OTP_TO_RECORD: ['otpInput']
}

// Payloads that are whole vaults, imports or queued writes. Only their size
// is logged.
const SIZE_ONLY_COMMANDS = new Set([
  'ENCRYPTION_ENCRYPT_EXPORT_DATA',
  'ENCRYPTION_DECRYPT_EXPORT_DATA',
  'ENCRYPTION_DECRYPT_BITWARDEN_EXPORT',
  'ENCRYPTION_DECRYPT_PROTON_EXPORT',
  'ENCRYPTION_DECRYPT_AEGIS_EXPORT',
  'ENCRYPTION_KEEPASS_ARGON2',
  'WRITE_JOB_QUEUE'
])

const REDACTED = '[REDACTED]'

const payloadSize = (requestData) => {
  try {
    return JSON.stringify(requestData).length
  } catch {
    return undefined
  }
}

const redactKeyedPayload = (requestData) => {
  if (typeof requestData.key !== 'string') return requestData
  const data = requestData.data
  if (!data || typeof data !== 'object') return requestData

  if (requestData.key === 'vault' || requestData.key.startsWith('vault/')) {
    if (data.name === undefined) return requestData
    return {
      ...requestData,
      data: { ...data, name: REDACTED }
    }
  }

  if (
    requestData.key.startsWith('record/') ||
    requestData.key.startsWith('record-v2/')
  ) {
    const next = { ...data }
    let changed = false
    if (next.data !== undefined) {
      next.data = REDACTED
      changed = true
    }
    if (typeof next.folder === 'string' && next.folder.length > 0) {
      next.folder = REDACTED
      changed = true
    }
    if (!changed) return requestData
    return { ...requestData, data: next }
  }

  return requestData
}

const redactFaviconUrl = (requestData) => {
  if (typeof requestData.url !== 'string') return requestData
  return { ...requestData, url: REDACTED }
}

const redactBlindMirrorCommand = (requestData) => {
  const next = { ...requestData }
  let changed = false

  if (Array.isArray(next.blindMirrors)) {
    next.blindMirrors = next.blindMirrors.map(() => REDACTED)
    changed = true
  }

  if (typeof next.key === 'string') {
    next.key = REDACTED
    changed = true
  }

  return changed ? next : requestData
}

const redactSensitiveFields = (requestData, fields) => {
  const next = { ...requestData }
  let changed = false
  for (const field of fields) {
    if (next[field] !== undefined) {
      next[field] = REDACTED
      changed = true
    }
  }
  return changed ? next : requestData
}

// Strips PII from a command payload before it hits the shared diagnostic log.
export const sanitizeRequestDataForLog = (commandName, requestData) => {
  if (!requestData || typeof requestData !== 'object') return requestData

  if (SIZE_ONLY_COMMANDS.has(commandName)) {
    return { data: REDACTED, size: payloadSize(requestData) }
  }

  if (KEYED_PAYLOAD_COMMANDS.has(commandName)) {
    return redactKeyedPayload(requestData)
  }

  if (commandName === 'FETCH_FAVICON') {
    return redactFaviconUrl(requestData)
  }

  if (BLIND_MIRROR_COMMANDS.has(commandName)) {
    return redactBlindMirrorCommand(requestData)
  }

  const sensitiveFields = COMMAND_SENSITIVE_FIELDS[commandName]
  if (sensitiveFields) {
    return redactSensitiveFields(requestData, sensitiveFields)
  }

  return requestData
}
