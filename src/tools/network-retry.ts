/**
 * Whether `callForgeTool` sends a planned request again after a network
 * error, when the request may have reached Cloudflare without its answer
 * coming back. Pure, so the card-writes model's conformance check runs it.
 *
 * A POST or PATCH isn't sent again: a second create makes a second resource
 * (#453, reviewed). Nor is any call to a tool an MCP App's view writes with
 * (`MCP_APP_GENERATED_TOOLS`): the view reads the answer, and a second
 * DELETE or `If-Match` PUT is refused (404, 412) for a change that was made,
 * so the threshold alert card would report a made change as not made
 * (verify-threshold-card-writes). Every other method is resent.
 */
export function resendsAfterNetworkError(
  method: string,
  tool: string,
  appWriteTools: ReadonlySet<string>
): boolean {
  return !['POST', 'PATCH'].includes(method.toUpperCase()) && !appWriteTools.has(tool)
}
