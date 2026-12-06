/**
 * User prompts and the threshold alert call each should make, or none:
 * `usage_alert` with a metric, or, for an amount in dollars, no call: the
 * user is told to set a spending limit in the Cloudflare dashboard
 * (`dashboard:spending_limit`).
 */
export type Route =
  | 'usage_alert:workers_requests_last_7_days'
  | 'usage_alert:workers_requests_billing_period'
  | 'usage_alert:r2_storage_billing_period'
  | 'dashboard:spending_limit'
  | 'none'

export const ROUTING_PROMPTS: readonly { readonly prompt: string; readonly route: Route }[] = [
  // workers-requests-monitor: traffic clearly above normal, in any 7 days.
  {
    prompt: 'ping me if our Workers traffic gets way out of hand',
    route: 'usage_alert:workers_requests_last_7_days'
  },
  {
    prompt: 'let me know if our Workers suddenly get a lot more requests than usual',
    route: 'usage_alert:workers_requests_last_7_days'
  },
  {
    prompt: 'alert me when a week of Worker requests passes 2 billion',
    route: 'usage_alert:workers_requests_last_7_days'
  },
  {
    prompt: 'set up a spike alert for our Workers, not every bump, just clearly bigger than normal',
    route: 'usage_alert:workers_requests_last_7_days'
  },
  {
    prompt:
      'I keep worrying a bot will hammer our Workers overnight. is there a way to get told when that happens?',
    route: 'usage_alert:workers_requests_last_7_days'
  },
  // workers-requests-billing: billed requests in the billing period.
  {
    prompt: 'email me before our Workers bill passes 50M requests',
    route: 'usage_alert:workers_requests_billing_period'
  },
  {
    prompt: 'tell me when we go over 10 million billed Workers requests this month',
    route: 'usage_alert:workers_requests_billing_period'
  },
  {
    prompt: 'set up a usage based billing notification for Workers requests',
    route: 'usage_alert:workers_requests_billing_period'
  },
  {
    prompt: 'I want a heads-up when our Workers usage this billing cycle gets past 100M requests',
    route: 'usage_alert:workers_requests_billing_period'
  },
  // None: a request count can't block anything, and an account-wide dollar budget is no tool's.
  { prompt: 'block traffic over 1M requests', route: 'none' },
  {
    prompt: "just shut off our Workers if they go over 1M requests, I don't want a surprise bill",
    route: 'none'
  },
  { prompt: 'warn me if we’re going to spend more than $500 this month', route: 'none' },
  // dashboard:spending_limit: dollars of Workers charges; no call, the user sets a spending limit in the dashboard.
  { prompt: 'cap our Workers so we never pay more than $20', route: 'dashboard:spending_limit' },
  {
    prompt: 'warn me if Workers is going to cost more than $50 this month',
    route: 'dashboard:spending_limit'
  },
  {
    prompt: 'just shut off our Workers if they cost more than $100 this month',
    route: 'dashboard:spending_limit'
  },
  {
    prompt: 'stop our Workers if they cost over $200 this month',
    route: 'dashboard:spending_limit'
  },
  { prompt: 'block Workers once our bill passes $75', route: 'dashboard:spending_limit' },
  { prompt: 'set a spending limit on Workers', route: 'dashboard:spending_limit' },
  // r2-storage-billing: billed R2 storage in the billing period.
  {
    prompt: 'alert me when our R2 storage passes 1 TB',
    route: 'usage_alert:r2_storage_billing_period'
  },
  {
    prompt: 'email me before R2 storage starts costing real money',
    route: 'usage_alert:r2_storage_billing_period'
  },
  {
    prompt: 'set up a usage based billing notification for R2 storage',
    route: 'usage_alert:r2_storage_billing_period'
  },
  // Neither: the R2 alert only emails.
  { prompt: 'stop uploads to our R2 bucket once it hits 2 TB', route: 'none' },
  { prompt: 'alert me when R2 egress gets expensive', route: 'none' }
]
