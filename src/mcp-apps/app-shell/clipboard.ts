/** The clipboard, from any App's view (D1 Studio, DNS records, Workers trace): text now, or text still on its way. */

/** Write to the clipboard; false when the host's sandbox refuses it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // A frame whose permissions policy blocks the Clipboard API may still allow the selection-based copy.
    // Selecting moves focus to the textarea, so it goes back to the control that copied, not to <body>.
    const focused = document.querySelector<HTMLElement>(':focus')
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    focused?.focus({ preventScroll: true })
    return ok
  }
}

/**
 * Copy text that is still on its way (D1 Studio's Copy all, a zone file being
 * read): a promise-backed ClipboardItem written from the click, so the
 * click's permission holds while Cloudflare answers; else, in a sandbox that
 * refuses it, the text once it arrives. False when the clipboard is refused or
 * the text never comes.
 */
export async function copyLater(text: Promise<string>): Promise<boolean> {
  const blob = text.then((t) => new Blob([t], { type: 'text/plain' }))
  // A clipboard that throws before reading the item leaves this promise unread: its rejection isn't unhandled.
  blob.catch(() => undefined)
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
    return true
  } catch {
    const value = await text.catch(() => undefined)
    return value !== undefined && copyText(value)
  }
}
