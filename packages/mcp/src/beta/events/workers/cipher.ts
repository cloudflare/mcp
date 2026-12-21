import { decodeBase64 } from '../../../openapi/bytes.js'
import type { SealedSecret, SecretAad, SecretCipher } from '../runtime.js'
import { createAesGcmSecretCipher, importAesGcmSecretKey } from '../webhook/index.js'

const AES_256_KEY_BYTES = 32
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/

export type WorkersSecretKeyMaterial = string | Uint8Array

export interface WorkersSecretCipherOptions {
  readonly key: WorkersSecretKeyMaterial
}

function decodeKeyMaterial(raw: unknown, label: string): Uint8Array<ArrayBuffer> {
  // oxlint-disable-next-line @nkzw/no-instanceof -- Use the platform class to distinguish Web API objects at runtime.
  if (raw instanceof Uint8Array) {
    if (raw.byteLength !== AES_256_KEY_BYTES) {
      throw new RangeError(
        `${label} must be exactly ${AES_256_KEY_BYTES} bytes (got ${raw.byteLength})`
      )
    }
    const copy = new Uint8Array(AES_256_KEY_BYTES)
    copy.set(raw)
    return copy
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || !BASE64_PATTERN.test(trimmed)) {
      throw new RangeError(
        `${label} must be a non-empty Base64 string encoding ${AES_256_KEY_BYTES} bytes`
      )
    }
    const standard = trimmed.replaceAll('-', '+').replaceAll('_', '/')
    const padLen = (4 - (standard.length % 4)) % 4
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = decodeBase64(standard + '='.repeat(padLen))
    } catch {
      throw new RangeError(`${label} contains invalid Base64 encoding`)
    }
    if (bytes.byteLength !== AES_256_KEY_BYTES) {
      throw new RangeError(
        `${label} must decode to exactly ${AES_256_KEY_BYTES} bytes (got ${bytes.byteLength})`
      )
    }
    return bytes
  }
  throw new TypeError(`${label} must be a 32-byte Uint8Array or Base64 string`)
}

export function workersSecretCipher(options: WorkersSecretCipherOptions): SecretCipher {
  const bytes = decodeKeyMaterial(options.key, 'workersSecretCipher key')
  let instance: SecretCipher | undefined
  const getCipher = (): SecretCipher =>
    (instance ??= createAesGcmSecretCipher(importAesGcmSecretKey(bytes)))

  return {
    encrypt(plaintext: Uint8Array, aad: SecretAad): Promise<SealedSecret> {
      return getCipher().encrypt(plaintext, {
        serverName: aad.serverName,
        subscriptionId: aad.subscriptionId
      })
    },

    decrypt(sealed: SealedSecret, aad: SecretAad): Promise<Uint8Array> {
      return getCipher().decrypt(sealed, {
        serverName: aad.serverName,
        subscriptionId: aad.subscriptionId
      })
    }
  }
}
