/**
 * ChatGPT reports itself as `chatgpt` in `ui/initialize`'s `hostInfo` (and its
 * Apps SDK bridge as `openai-mcp`); its user agent says so too.
 */
const CHATGPT_HOST = /chatgpt|openai/i

/** Whether the host is ChatGPT, from its `hostInfo.name` or its host context's `userAgent`. */
export function isChatGptHost(
  hostName: string | undefined,
  userAgent: string | undefined
): boolean {
  return [hostName, userAgent].some((name) => name !== undefined && CHATGPT_HOST.test(name))
}
