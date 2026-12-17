/**
 * Whether `callForgeTool` sends a planned request again after a network
 * error, when the request may have reached Cloudflare without its answer
 * coming back. Pure.
 *
 * A POST or PATCH isn't sent again: a second create makes a second resource
 * (#453, reviewed). Nor is any call to a tool an MCP App's view writes with
 * (`MCP_APP_WRITE_TOOL_NAMES`: any method but GET or HEAD): a view's click is one request, and a write
 * with no answer is reported as maybe made, so the user decides whether to
 * send it again. A resend would be answered truthfully too, but the view's
 * model and copy rest on one answer per click. Every other method is resent.
 */
export function resendsAfterNetworkError(
  method: string,
  tool: string,
  appWriteTools: ReadonlySet<string>
): boolean {
  return !['POST', 'PATCH'].includes(method.toUpperCase()) && !appWriteTools.has(tool)
}
