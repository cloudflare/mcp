import { z } from 'zod'

/** The App's HTML resource, served as `text/html;profile=mcp-app`. */
export const DNS_RECORDS_RESOURCE_URI = 'ui://cloudflare/dns-records.html'

/** The tool name. A permanent contract. */
export const DNS_RECORDS_TOOL = 'dns_records'

/** The generated tool the view reads further pages, filters and searches with, app-only in Code Mode. */
export const DNS_RECORDS_LIST_TOOL = 'dns_records_list'

/** The generated tool the view copies a zone file with (Cloudflare's BIND export), app-only in Code Mode. */
export const DNS_RECORDS_EXPORT_TOOL = 'dns_records_export'

/**
 * The most records one result holds, and the page size of its read: Cloudflare's
 * `per_page` goes up to 5,000,000, so a zone or filter of up to 200 records is
 * one request. 200 records stay well under an App read's 1 MB
 * (`MAX_READ_BYTES`) even with long TXT values: a record is about 0.5 KB, and
 * 4 KB with a 2,048-character TXT value, a 500-character comment and tags.
 */
export const MAX_RECORDS = 200

/** The record types Cloudflare's DNS records API lists and filters by (`type`). */
export const DNS_RECORD_TYPES = [
  'A',
  'AAAA',
  'CAA',
  'CERT',
  'CNAME',
  'DNSKEY',
  'DS',
  'HTTPS',
  'LOC',
  'MX',
  'NAPTR',
  'NS',
  'OPENPGPKEY',
  'PTR',
  'SMIMEA',
  'SRV',
  'SSHFP',
  'SVCB',
  'TLSA',
  'TXT',
  'URI'
] as const
export const DnsRecordTypeSchema = z.enum(DNS_RECORD_TYPES)
export type DnsRecordType = z.infer<typeof DnsRecordTypeSchema>

/** The mail roles mail mode reads, in the order the result lists them. */
export const MAIL_ROLES = ['MX', 'SPF', 'DMARC', 'DKIM'] as const
export const MailRoleSchema = z.enum(MAIL_ROLES)
export type MailRole = z.infer<typeof MailRoleSchema>

export const DnsRecordsInputSchema = z.strictObject({
  zone: z
    .string()
    .min(1)
    .max(253)
    .describe(
      'The zone: its domain name, such as example.com (Unicode or punycode), or its 32-character zone ID.'
    ),
  account_id: z
    .string()
    .optional()
    .describe('Account identifier, for a zone name that is in more than one account.'),
  type: DnsRecordTypeSchema.optional().describe('Only records of this type.'),
  name: z
    .string()
    .min(1)
    .max(253)
    .optional()
    .describe(
      'Only records with exactly this name: a label such as shop (or @ for the zone apex), or the full name such as shop.example.com.'
    ),
  search: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Cloudflare's own search, which matches across several of a record's fields."),
  proxied: z
    .boolean()
    .optional()
    .describe('true for only proxied records, false for only DNS-only records.'),
  mail: z
    .boolean()
    .optional()
    .describe(
      "true to read the zone's mail records instead: MX, SPF, DMARC and DKIM. Not combined with type, name, search or proxied."
    )
})
export type DnsRecordsInput = z.infer<typeof DnsRecordsInputSchema>

/** A value in a record's `data`, as Cloudflare gives it; anything that isn't a scalar arrives as JSON text. */
export const DnsDataValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

/** One DNS record, whole. */
export const DnsRecordSchema = z.object({
  id: z.string(),
  type: z.string(),
  /** The full name, ASCII as Cloudflare stores it. */
  name: z.string(),
  content: z.string(),
  proxied: z.boolean(),
  proxiable: z.boolean(),
  /** Seconds; 1 is Auto. */
  ttl: z.number(),
  priority: z.number().optional(),
  /** The parts of an SRV, CAA, LOC, HTTPS or similar record, as Cloudflare gives them. */
  data: z.record(z.string(), DnsDataValueSchema).optional(),
  comment: z.string().optional(),
  tags: z.array(z.string()),
  modifiedOn: z.string()
})
export type DnsRecord = z.infer<typeof DnsRecordSchema>

/** How a read that began stopped before it held every record. */
export const DnsReadStopSchema = z.object({
  reason: z.enum(['rate_limited', 'failed']),
  /** How long Cloudflare asked to wait, when it said. */
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  /** What happened, in a sentence. */
  text: z.string()
})
export type DnsReadStop = z.infer<typeof DnsReadStopSchema>

/** What the view and the model get: the zone, the records held and what is known about the rest. */
export const DnsRecordsResultSchema = z.object({
  kind: z.literal('dns_records'),
  zone: z.object({
    id: z.string(),
    /** ASCII, as Cloudflare stores it. */
    name: z.string()
  }),
  /** The filters the records were read with (names in full ASCII), or `mail: true`. */
  filter: z.object({
    type: DnsRecordTypeSchema.optional(),
    name: z.string().optional(),
    search: z.string().optional(),
    proxied: z.boolean().optional(),
    mail: z.boolean().optional()
  }),
  /** In Cloudflare's order; in mail mode by role (MX by priority, then SPF, DMARC, DKIM). At most 200. */
  records: z.array(DnsRecordSchema),
  /** How many records match, as Cloudflare counted them. */
  totalCount: z.number().int().nonnegative(),
  /** Every matching record is held, and the read did not stop. */
  complete: z.boolean(),
  /**
   * The whole zone's records by type and how many are proxied, for an
   * unfiltered read. Types not listed have none. Absent when not every count
   * was read: never partial.
   */
  counts: z
    .object({
      byType: z.record(z.string(), z.number().int().nonnegative()),
      proxied: z.number().int().nonnegative()
    })
    .optional(),
  stopped: DnsReadStopSchema.optional(),
  /** Mail mode only. */
  mail: z
    .object({
      /** Roles that were read and that the zone holds no record for. */
      missing: z.array(MailRoleSchema),
      /** Roles that weren't read, because the read stopped. */
      unread: z.array(MailRoleSchema),
      /** The ids of the records held for each role, in order. */
      roles: z.object({
        MX: z.array(z.string()),
        SPF: z.array(z.string()),
        DMARC: z.array(z.string()),
        DKIM: z.array(z.string())
      })
    })
    .optional(),
  /** When Cloudflare answered, as an ISO 8601 time. */
  readAt: z.string(),
  /** What the result doesn't establish, in sentences. */
  limitations: z.array(z.string())
})
export type DnsRecordsResult = z.infer<typeof DnsRecordsResultSchema>

const DESCRIPTION_HEAD =
  'Use this when the user asks to see, list or check DNS records, what a hostname points to, or a domain\'s mail records (MX, SPF, DKIM, DMARC), such as "show me all the DNS records for example.com", "what does shop.example.com point to" or "what are the mail records for example.com". It reads the records Cloudflare holds for the zone, which is what Cloudflare answers with. A dig or nslookup from this machine shows what a resolver has cached, and for a proxied name shows Cloudflare\'s addresses rather than the record. Pass zone as the domain name (Unicode or punycode) or its zone ID; account_id matters just for a name that is a zone in more than one account. Narrow with type, name (a label such as shop, or the full name), search or proxied. Set mail to read the zone\'s MX records, the SPF TXT at the apex, the DMARC record at _dmarc and DKIM records under _domainkey instead; the result lists each of those roles the zone holds no record for.'

const DESCRIPTION_TAIL = `The result holds at most ${MAX_RECORDS} records in Cloudflare's order, with how many match, whether all are held and, for a whole zone, its counts by type and proxied. Read-only: adding, changing or deleting a record is the DNS records API (execute in Code Mode), after the user agrees.`

export const DNS_RECORDS_TOOL_CONFIG = {
  title: 'DNS records',
  description: `${DESCRIPTION_HEAD} In MCP Apps-capable chat it shows the records as a list the user can open full screen to page through and search every record in the zone. The list is the answer: the reply gives the takeaway in a sentence or two rather than the records again. ${DESCRIPTION_TAIL}`,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
} as const

/** The description for a client without MCP Apps, which draws nothing: the same routing, and the result as text. */
export const DNS_RECORDS_DESCRIPTION_WITHOUT_VIEW = `${DESCRIPTION_HEAD} It returns the records as plain text, one per line, with the full result as JSON. ${DESCRIPTION_TAIL}`
