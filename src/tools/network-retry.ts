/**
 * Whether `callForgeTool` sends a planned request again after a network
 * error, when the request may have reached Cloudflare without its answer
 * coming back. Pure, so the card-writes model's conformance check runs it.
 *
 * A POST or PATCH isn't sent again: a second create makes a second resource
 * (#453, reviewed). Nor is any call to a tool an MCP App's view writes with
 * (`MCP_APP_GENERATED_TOOLS`): a view's click is one request, and a write
 * with no answer is reported as maybe made, so the user decides whether to
 * send it again (threshold alert card: "May have saved", in create.ts and
 * verify-threshold-card-writes). A resend would be answered truthfully too
 * (alerting sends no If-Match, so a resent PUT succeeds; a resent DELETE
 * answers 404, read as already deleted), but the card's model and copy rest
 * on one answer per click. Every other method is resent.
 */
export function resendsAfterNetworkError(
  method: string,
  tool: string,
  appWriteTools: ReadonlySet<string>
): boolean {
  return !['POST', 'PATCH'].includes(method.toUpperCase()) && !appWriteTools.has(tool)
}
