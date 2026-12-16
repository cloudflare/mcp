/** Encodes `bytes` as a base64 string. */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  // Process in chunks so spreading large buffers does not overflow the call stack.
  for (let index = 0; index < bytes.length; index += 0x80_00) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x80_00))
  }
  return btoa(binary)
}

/**
 * Decodes a base64 string (ignoring whitespace) into raw bytes.
 *
 * @throws If `value` is not valid base64.
 */
export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll(/\s+/g, ''))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}
