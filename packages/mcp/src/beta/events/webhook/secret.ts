import { decodeBase64, encodeBase64 } from '../../../openapi/bytes.js'
import type { SealedSecret, SecretAad, SecretCipher } from '../runtime.js'
import { toArrayBufferView } from '../shared.js'

/**
 * Required prefix for Standard Webhooks symmetric signing secrets (`whsec_...`).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const WEBHOOK_SECRET_PREFIX = 'whsec_'

/**
 * Minimum decoded byte length for a Standard Webhooks symmetric secret (24 bytes / 192 bits).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const MIN_WEBHOOK_SECRET_BYTES = 24

/**
 * Maximum decoded byte length for a Standard Webhooks symmetric secret (64 bytes / 512 bits).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export const MAX_WEBHOOK_SECRET_BYTES = 64

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const AES_GCM_IV_BYTES = 12
const AES_GCM_ALG = 'A256GCM' as const
const utf8Encoder = new TextEncoder()

/**
 * Result of validating a `delivery.secret` string.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export type WebhookSecretValidation =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly message: string }

/**
 * Validates that `secret` conforms to Standard Webhooks symmetric secret syntax:
 * literal `whsec_` prefix followed by canonical standard Base64 decoding to
 * 24–64 bytes.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function validateWebhookSecret(secret: unknown): WebhookSecretValidation {
  if (typeof secret !== 'string') {
    return { ok: false, message: 'delivery.secret must be a string' }
  }
  if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) {
    return { ok: false, message: 'delivery.secret must start with "whsec_"' }
  }
  const encoded = secret.slice(WEBHOOK_SECRET_PREFIX.length)
  if (encoded.length === 0 || !CANONICAL_BASE64.test(encoded)) {
    return { ok: false, message: 'delivery.secret must contain canonical Base64 after "whsec_"' }
  }
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = decodeBase64(encoded)
  } catch {
    return { ok: false, message: 'delivery.secret contains invalid Base64' }
  }
  if (encodeBase64(bytes) !== encoded) {
    return { ok: false, message: 'delivery.secret must use canonical Base64 encoding' }
  }
  if (bytes.byteLength < MIN_WEBHOOK_SECRET_BYTES || bytes.byteLength > MAX_WEBHOOK_SECRET_BYTES) {
    return {
      ok: false,
      message: `delivery.secret must decode to between ${MIN_WEBHOOK_SECRET_BYTES} and ${MAX_WEBHOOK_SECRET_BYTES} bytes`
    }
  }
  return { ok: true, bytes }
}

function encodeSecretAad(aad: SecretAad): Uint8Array<ArrayBuffer> {
  return toArrayBufferView(
    utf8Encoder.encode(JSON.stringify([aad.serverName, aad.subscriptionId, aad.kid ?? '']))
  )
}

/**
 * Imports a 32-byte (256-bit) raw key as a non-extractable Web Crypto AES-256-GCM
 * `CryptoKey` for use with {@link createAesGcmSecretCipher}.
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export async function importAesGcmSecretKey(rawKey: Uint8Array): Promise<CryptoKey> {
  if (rawKey.byteLength !== 32) {
    throw new RangeError('AES-256-GCM secret key must be exactly 32 bytes')
  }
  return crypto.subtle.importKey(
    'raw',
    toArrayBufferView(rawKey),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/**
 * Creates a Web Crypto AES-256-GCM {@link SecretCipher} with strict AAD binding
 * (`serverName`, `subscriptionId`, optional `kid`).
 *
 * When `key` is omitted, an ephemeral 256-bit non-extractable key is generated
 * once per cipher instance (suitable for in-memory runtimes and tests).
 *
 * @beta Both the MCP Events wire spec and this API are Beta and may change with breaking updates.
 */
export function createAesGcmSecretCipher(key?: CryptoKey | Promise<CryptoKey>): SecretCipher {
  let keyPromise: Promise<CryptoKey> | undefined =
    key !== undefined ? Promise.resolve(key) : undefined

  const resolveKey = (): Promise<CryptoKey> => {
    if (!keyPromise) {
      keyPromise = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt'
      ])
    }
    return keyPromise
  }

  return {
    async encrypt(plaintext: Uint8Array, aad: SecretAad): Promise<SealedSecret> {
      const cryptoKey = await resolveKey()
      const iv = new Uint8Array(AES_GCM_IV_BYTES)
      crypto.getRandomValues(iv)
      const additionalData = encodeSecretAad(aad)
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData },
        cryptoKey,
        toArrayBufferView(plaintext)
      )
      return {
        v: 1,
        alg: AES_GCM_ALG,
        iv: encodeBase64(iv),
        ciphertext: encodeBase64(new Uint8Array(encrypted)),
        ...(aad.kid !== undefined && { kid: aad.kid })
      }
    },

    async decrypt(sealed: SealedSecret, aad: SecretAad): Promise<Uint8Array> {
      if (sealed.v !== 1 || sealed.alg !== AES_GCM_ALG) {
        throw new Error(
          `Unsupported sealed secret format: v=${String(sealed.v)} alg=${String(sealed.alg)}`
        )
      }
      if (sealed.kid !== aad.kid) {
        throw new Error('Sealed secret key identifier mismatch')
      }
      const iv = decodeBase64(sealed.iv)
      if (iv.byteLength !== AES_GCM_IV_BYTES) {
        throw new Error('Invalid AES-GCM IV length')
      }
      const ciphertext = decodeBase64(sealed.ciphertext)
      const cryptoKey = await resolveKey()
      const additionalData = encodeSecretAad(aad)
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData },
        cryptoKey,
        ciphertext
      )
      return new Uint8Array(decrypted)
    }
  }
}
