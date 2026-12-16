/** Write text that may still be on its way. False when the host's sandbox refuses the clipboard. */
export async function writeClipboard(text: Promise<string>): Promise<boolean> {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })
    ])
    return true
  } catch {
    // Older sandboxes allow the selection-based copy when the async API is blocked.
    const value = await text.catch(() => undefined)
    if (value === undefined) {
      return false
    }
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      const area = document.createElement('textarea')
      area.value = value
      area.setAttribute('readonly', '')
      area.style.cssText = 'position:fixed;opacity:0'
      document.body.append(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    }
  }
}
