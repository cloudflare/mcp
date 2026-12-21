import { describe, expect, it } from 'vitest'
import {
  branchSummary,
  breakParts,
  bandCaption,
  countLine,
  csvCell,
  coverageLine,
  exportArguments,
  hiddenByType,
  initialQuery,
  jumpTarget,
  lengthMark,
  listArguments,
  LONG_VALUE,
  localRows,
  namesFitColumn,
  ownIdn,
  planOf,
  readTitle,
  slotText,
  recordsCsv,
  relativeName,
  shownNodes,
  toUnicode,
  viewContext,
  readingContext,
  cardContext,
  workspaceLayout,
  zoneFileRecords,
  zoneMap
} from '../src/dns-records/app/model'
import type { MapBranch } from '../src/dns-records/app/model'
import type { DnsRecord, DnsRecordsResult } from '../src/dns-records/contract'
import { viewReadRefusal } from '../src/dns-records/guard'

const ZONE = 'example.com'
let ids = 0
const rec = (type: string, name: string, content: string, more: Partial<DnsRecord> = {}) =>
  ({
    id: `r${++ids}`,
    type,
    name,
    content,
    proxied: false,
    proxiable: true,
    ttl: 1,
    tags: [],
    modifiedOn: '2026-11-02T09:30:00Z',
    ...more
  }) satisfies DnsRecord

const answer = (records: Array<DnsRecord>, more: Partial<DnsRecordsResult> = {}) =>
  ({
    kind: 'dns_records',
    zone: { id: '0da42c8d2132a9ddaf714f9e7c920711', name: ZONE },
    filter: {},
    records,
    totalCount: records.length,
    complete: true,
    readAt: '2026-12-13T14:05:00Z',
    limitations: [],
    ...more
  }) satisfies DnsRecordsResult

describe('names', () => {
  it('decodes punycode labels and marks IDN only on a name’s own labels', () => {
    expect(toUnicode('xn--bcher-kva.example.com')).toBe('bücher.example.com')
    expect(relativeName('xn--bcher-kva.example.com', ZONE)).toEqual({
      apex: false,
      label: 'bücher'
    })
    expect(relativeName('EXAMPLE.com', ZONE).apex).toBe(true)
    expect(ownIdn('menu.xn--caf-dma.example', 'xn--caf-dma.example')).toBe(false)
    expect(ownIdn('xn--men-0ra.xn--caf-dma.example', 'xn--caf-dma.example')).toBe(true)
  })
  it('shows a malformed xn-- label as it is, rather than as wrong characters', () => {
    // _ and * sit below the digit and letter ranges, so they are no punycode digits.
    expect(toUnicode('xn--a_b.example.com')).toBe('xn--a_b.example.com')
    expect(toUnicode('xn--*.xn--bcher-kva.example.com')).toBe('xn--*.bücher.example.com')
  })
})

describe('zoneMap', () => {
  it('groups three or more names under a shared label into a branch', () => {
    const records = [
      rec('A', ZONE, '192.0.2.1', { proxied: true }),
      ...['0001', '0002', '0003', '0004'].map((n, i) =>
        rec('A', `node-${n}.eu-west.${ZONE}`, '192.0.2.2', { proxied: i < 3 })
      ),
      rec('MX', ZONE, 'mx.mailhost.example', { priority: 10 }),
      rec('CAA', ZONE, '0 issue "pki.example"')
    ]
    const map = zoneMap(records, ZONE)
    expect(map.apex).toHaveLength(1)
    expect(map.mail.map((r) => r.type)).toEqual(['MX'])
    expect(map.also.map((r) => r.type)).toEqual(['CAA'])
    const [branch] = map.nodes
    expect(branch?.kind).toBe('branch')
    expect(branchSummary(branch as MapBranch)).toEqual({
      names: 4,
      proxied: 3,
      span: 'node-0001 … 0004'
    })
  })

  it('shows every name when they are at most one more than the cap', () => {
    const names = Array.from({ length: 7 }, (_, i) => rec('A', `h${i}.${ZONE}`, '192.0.2.1'))
    const nodes = zoneMap(names, ZONE).nodes
    expect(shownNodes(nodes, 6).hidden).toEqual([])
    expect(shownNodes(nodes, 5).hidden).toHaveLength(2)
  })

  it('shows www first and underscore names last', () => {
    const names = [
      rec('CNAME', `_acme-challenge.${ZONE}`, 'x.example'),
      rec('A', `b.${ZONE}`, '192.0.2.1'),
      rec('CNAME', `www.${ZONE}`, ZONE, { proxied: true }),
      rec('A', `a.${ZONE}`, '192.0.2.1', { proxied: true })
    ]
    const { shown, hidden } = shownNodes(zoneMap(names, ZONE).nodes, 2)
    expect(shown.map((n) => n.label).sort()).toEqual(['a', 'www'])
    expect(hidden.map((n) => n.label)).toContain('_acme-challenge')
  })
})

describe('namesFitColumn', () => {
  const elb = rec('CNAME', `app.${ZONE}`, 'acme-prod-alb-1832749201.us-east-1.elb.amazonaws.com')
  const azure = rec('CNAME', `www.${ZONE}`, 'www-production-frontend-4b7c2.azurewebsites.net')

  it('lets short values and one long target be a column beside the other sections', () => {
    const short = [[rec('AAAA', ZONE, '100::')], [rec('CNAME', `www.${ZONE}`, ZONE)]]
    expect(namesFitColumn(short)).toBe(true)
    expect(namesFitColumn([...short, [elb]])).toBe(true)
  })

  it('stacks the sections when two names point at long values', () => {
    expect(namesFitColumn([[elb], [azure]])).toBe(false)
  })

  it('reads a name with several values as the line they make', () => {
    const apex = ['203.0.113.10', '203.0.113.11', '203.0.113.12'].map((ip) => rec('A', ZONE, ip))
    expect(namesFitColumn([apex, [elb]])).toBe(false)
  })
})

describe('lines', () => {
  it('says only the count for the whole zone, and words only where the answer is less', () => {
    expect(coverageLine(answer([rec('A', ZONE, '192.0.2.1')]))).toBe('1 record')
    const partial = answer([rec('A', ZONE, '192.0.2.1')], { totalCount: 2000, complete: false })
    expect(coverageLine(partial)).toBe('First 1 of 2,000 records')
    const cnames = answer([rec('CNAME', `www.${ZONE}`, ZONE)], {
      filter: { type: 'CNAME', search: 'www', proxied: false }
    })
    expect(coverageLine(cnames)).toBe('1 CNAME record matching “www”, DNS only')
    // The whole zone, held: the pager says how many, so the head says nothing.
    expect(countLine(answer([rec('A', ZONE, '192.0.2.1')]), 'local')).toBe('')
    expect(countLine(partial, 'held')).toBe('2,000 records')
    expect(countLine(cnames, 'server')).toBe('')
    // An incomplete filtered answer's count is stale too once the view reads past its filter.
    const manyCnames = answer([rec('CNAME', `www.${ZONE}`, ZONE)], {
      filter: { type: 'CNAME' },
      totalCount: 900,
      complete: false
    })
    expect(countLine(manyCnames, 'server')).toBe('')
  })

  it("says on the card's band the whole zone's count, and otherwise only what the card can't show", () => {
    expect(bandCaption(answer([rec('A', ZONE, '192.0.2.1')]))).toBe('1 record')
    const partial = answer([rec('A', ZONE, '192.0.2.1')], { totalCount: 2000, complete: false })
    expect(bandCaption(partial)).toBe('First 1 of 2,000 records')
    const cnames = answer([rec('CNAME', `www.${ZONE}`, ZONE)], {
      filter: { type: 'CNAME', search: 'www', proxied: false }
    })
    expect(bandCaption(cnames)).toBe('CNAME records matching “www”, DNS only')
  })

  it("counts a mail slot's records in the role's own word, or says none", () => {
    expect(slotText({ role: 'MX', records: [rec('MX', ZONE, 'mx1.mailhost.example')] })).toBe(
      '1 server'
    )
    const keys = [
      rec('TXT', `s1._domainkey.${ZONE}`, 'v=DKIM1'),
      rec('TXT', `s2._domainkey.${ZONE}`, 'v=DKIM1')
    ]
    expect(slotText({ role: 'DKIM', records: keys })).toBe('2 selectors')
    expect(slotText({ role: 'SPF', records: [rec('TXT', ZONE, 'v=spf1 -all')] })).toBe('1 record')
    expect(slotText({ role: 'DMARC', records: [] })).toBe('none')
  })

  it('keeps when the records were read for the tooltip', () => {
    expect(readTitle('24 records', '2026-12-13T14:05:00Z')).toBe(
      '24 records · Read 13 Dec, 14:05 UTC from Cloudflare'
    )
    expect(readTitle('', '2026-12-13T14:05:00Z')).toBe('Read 13 Dec, 14:05 UTC from Cloudflare')
  })

  it('counts what the zone holds beyond the records held, most first', () => {
    expect(hiddenByType({ A: 5, TXT: 2, MX: 1 }, [rec('A', ZONE, '192.0.2.1')])).toBe(
      '4 A, 2 TXT, 1 MX'
    )
  })

  it('marks only a long value with its length, so a short one never loses room to its own mark', () => {
    expect(lengthMark(rec('CNAME', ZONE, 'autodiscover.mailhost.example'))).toBe('')
    expect(lengthMark(rec('TXT', ZONE, 'x'.repeat(LONG_VALUE - 1)))).toBe('')
    expect(lengthMark(rec('TXT', ZONE, 'x'.repeat(1198)))).toBe('1,198 chars')
  })

  it('never says 0–0 of 0', () => {
    expect(countLine(answer([]), 'local')).not.toMatch(/0–0/)
  })

  it('breaks a value after its dots, commas, @ and slashes, never inside a number, after a colon or an equals sign, nor inside a key', () => {
    expect(
      breakParts('"v=spf1 include:_spf.mailhost.example include:helpdesk-mail.example ~all"')
    ).toEqual([
      '"v=spf1 include:_spf.',
      'mailhost.',
      'example include:helpdesk-mail.',
      'example ~all"'
    ])
    expect(breakParts('rua=mailto:dmarc-reports@shop.example; adkim=r; aspf=r"')).toEqual([
      'rua=mailto:dmarc-reports@',
      'shop.',
      'example; adkim=r; aspf=r"'
    ])
    const key = 'p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKC/AQEA+q.x'
    expect(breakParts(`v=DKIM1; k=rsa; ${key}`)).toEqual([`v=DKIM1; k=rsa; ${key}`])
    expect(breakParts('a. b')).toEqual(['a. b'])
    expect(breakParts('include:_spf.mailhost.example ip4:192.0.2.0/24 -all')).toEqual([
      'include:_spf.',
      'mailhost.',
      'example ip4:192.0.2.0/24 -all'
    ])
  })
})

describe('full screen', () => {
  const large = answer(
    Array.from({ length: 200 }, (_, i) => rec('A', `h${i}.${ZONE}`, '192.0.2.1')),
    { totalCount: 2000, complete: false, counts: { byType: { A: 2000 }, proxied: 0 } }
  )

  it('answers a complete answer locally and pages a large one from Cloudflare past the records held', () => {
    const small = answer([rec('A', ZONE, '192.0.2.1')])
    expect(planOf(small, { ...initialQuery(small), search: 'x' }, true)).toBe('local')
    expect(planOf(large, initialQuery(large), true)).toBe('held')
    expect(planOf(large, { ...initialQuery(large), page: 5 }, true)).toBe('server')
    expect(planOf(large, { ...initialQuery(large), type: 'TXT' }, true)).toBe('server')
    expect(planOf(large, { ...initialQuery(large), page: 5 }, false)).toBe('local')
  })

  it('filters and sorts the records held', () => {
    const records = [
      rec('A', `b.${ZONE}`, '192.0.2.2', { proxied: true }),
      rec('A', `a.${ZONE}`, '192.0.2.1')
    ]
    const result = answer(records)
    expect(
      localRows(result, { ...initialQuery(result), proxied: true }).map((r) => r.name)
    ).toEqual([`b.${ZONE}`])
    expect(
      localRows(result, { ...initialQuery(result), order: 'name', direction: 'desc' }).map(
        (r) => r.name
      )
    ).toEqual([`b.${ZONE}`, `a.${ZONE}`])
  })

  it('builds dns_records_list calls the Code Mode guard serves', async () => {
    const q = {
      ...initialQuery(large),
      page: 3,
      type: 'TXT',
      name: `_dmarc.${ZONE}`,
      search: 'v=DMARC1',
      proxied: false,
      order: 'content' as const,
      direction: 'desc' as const
    }
    expect(await viewReadRefusal('dns_records_list', listArguments(large, q))).toBeUndefined()
    expect(
      await viewReadRefusal('dns_records_list', listArguments(large, initialQuery(large)))
    ).toBeUndefined()
  })

  it('exports the whole zone, or only a narrowed view’s records, as calls the Code Mode guard serves', async () => {
    const q = { ...initialQuery(large), type: 'TXT', search: 'v=DMARC1', proxied: false }
    expect(exportArguments(large)).toEqual({ path: { zone_id: large.zone.id }, query: {} })
    expect(exportArguments(large, initialQuery(large)).query).toEqual({})
    expect(exportArguments(large, q).query).toEqual({
      type: 'TXT',
      search: 'v=DMARC1',
      proxied: false,
      include_generated_records: false
    })
    // Mail has no export filter: the whole zone, never a file that claims to be the mail records.
    expect(exportArguments(large, { ...initialQuery(large), mail: true }).query).toEqual({})
    for (const args of [exportArguments(large), exportArguments(large, q)]) {
      expect(await viewReadRefusal('dns_records_export', args)).toBeUndefined()
    }
  })
})

describe('the answer’s own search', () => {
  it('keeps every record Cloudflare matched, as a host that can’t read shows them', () => {
    // Arrange: Cloudflare's search matched one record by its comment, which the view's own search doesn't read.
    const byName = rec('A', `shop.${ZONE}`, '192.0.2.1')
    const byComment = rec('A', `api.${ZONE}`, '192.0.2.2', { comment: 'shop backend' })
    const result = answer([byName, byComment], { filter: { search: 'shop' } })
    const start = initialQuery(result)

    // Act
    const rows = localRows(result, start)
    const target = jumpTarget(result, byComment.id, false)

    // Assert
    expect(planOf(result, start, false)).toBe('local')
    expect(rows.map((r) => r.id).sort()).toEqual([byName.id, byComment.id].sort())
    expect(target?.record).toBe(byComment)
    // A search the user types is the view's own, over what is held.
    expect(localRows(result, { ...start, search: 'api' }).map((r) => r.id)).toEqual([byComment.id])
  })
})

describe('jumpTarget', () => {
  it('lands a local answer on the page full screen sorts it onto', () => {
    const a = Array.from({ length: 49 }, (_, i) => rec('A', `h${i}.${ZONE}`, '192.0.2.1'))
    const mx20 = rec('MX', ZONE, 'mx2.example.net', { priority: 20 })
    const mx10 = rec('MX', ZONE, 'mx1.example.net', { priority: 10 })
    const result = answer([...a, mx20, mx10])
    // Full screen shows the apex MX by priority: 10 is the 50th row, 20 the 51st.
    expect(jumpTarget(result, mx10.id, true)).toEqual({
      record: mx10,
      query: { ...initialQuery(result), page: 1 }
    })
    expect(jumpTarget(result, mx20.id, true)?.query.page).toBe(2)
  })

  it('lands a large answer on the held page in the answer’s own order', () => {
    const large = answer(
      Array.from({ length: 200 }, (_, i) => rec('A', `h${i}.${ZONE}`, '192.0.2.1')),
      { totalCount: 2000, complete: false }
    )
    const target = jumpTarget(large, large.records[120]!.id, true)
    expect(target?.record).toBe(large.records[120])
    expect(target?.query).toEqual({ ...initialQuery(large), page: 3 })
    expect(planOf(large, target!.query, true)).toBe('held')
    // A host that can't read pages the same records locally.
    expect(jumpTarget(large, large.records[120]!.id, false)?.query.page).toBe(3)
  })

  it('lands a filtered large answer on the page Cloudflare reads in the same order', () => {
    const filtered = answer(
      Array.from({ length: 200 }, (_, i) => rec('TXT', `t${i}.${ZONE}`, 'v=spf1 -all')),
      { filter: { type: 'TXT' }, totalCount: 600, complete: false }
    )
    const target = jumpTarget(filtered, filtered.records[60]!.id, true)
    expect(target?.query).toEqual({ ...initialQuery(filtered), page: 2 })
    expect(planOf(filtered, target!.query, true)).toBe('server')
  })

  it('finds nothing for a record the answer doesn’t hold', () => {
    expect(jumpTarget(answer([rec('A', ZONE, '192.0.2.1')]), 'gone', true)).toBeUndefined()
  })
})

describe('workspaceLayout', () => {
  it('puts the inspector beside the table once both fit, under it in a side panel, and cards below the table minimum', () => {
    expect(workspaceLayout(390)).toBe('phone')
    expect(workspaceLayout(599)).toBe('phone')
    expect(workspaceLayout(600)).toBe('medium')
    // ChatGPT's side panel and Claude's full screen pane.
    expect(workspaceLayout(750)).toBe('medium')
    expect(workspaceLayout(820)).toBe('medium')
    expect(workspaceLayout(955)).toBe('medium')
    expect(workspaceLayout(956)).toBe('wide')
    expect(workspaceLayout(1400)).toBe('wide')
  })
})

describe('what the chat is told about the view', () => {
  const www = rec('CNAME', `www.${ZONE}`, ZONE, { proxied: true })
  const mx = rec('MX', ZONE, 'mx1.mailhost.example', { priority: 10 })
  const result = answer([www, mx])

  it('says the search, the filters and the sort, then the rows on screen', () => {
    const q = {
      ...initialQuery(result),
      search: 'www',
      type: 'CNAME',
      order: 'ttl' as const,
      direction: 'desc' as const
    }
    expect(viewContext(result, q, [www], 1).split('\n')).toEqual([
      'The user is looking at example.com in the DNS records view: CNAME records matching “www”, sorted by TTL, descending; 1 record. On screen:',
      `www.${ZONE}  CNAME  ${ZONE}  proxied  TTL Auto`,
      '"These records" means them.'
    ])
  })

  it('says no records are on screen while the page is read, or when its read failed', () => {
    const q = { ...initialQuery(result), search: 'host3' }
    expect(readingContext(result, q, { status: 'loading' })).toBe(
      'The user is looking at example.com in the DNS records view: records matching “host3”. The view is still reading this page from Cloudflare, so no records are on screen yet.'
    )
    expect(
      readingContext(result, q, { status: 'error', text: 'Couldn’t read this page\nof records.' })
    ).toBe(
      'The user is looking at example.com in the DNS records view: records matching “host3”. Reading this page from Cloudflare failed (Couldn’t read this page of records.), so no records are on screen; the view offers Try again.'
    )
  })

  it('names the page of a long answer, and says when nothing matches', () => {
    const rows = Array.from({ length: 50 }, (_, i) => rec('A', `h${i}.${ZONE}`, '192.0.2.1'))
    const q = { ...initialQuery(result), page: 3 }
    expect(viewContext(result, q, rows, 5000).split('\n')[0]).toBe(
      'The user is looking at example.com in the DNS records view: every record; page 3 of 100, records 101–150 of 5,000. On screen:'
    )
    expect(viewContext(result, { ...q, search: 'zzqx', page: 1 }, [], 0)).toBe(
      'The user is looking at example.com in the DNS records view: records matching “zzqx”; nothing matches.'
    )
  })

  it('cuts a long value and shows a priority', () => {
    const txt = rec('TXT', ZONE, 'x'.repeat(400))
    const line = viewContext(result, { ...initialQuery(result), type: 'TXT' }, [txt, mx], 2).split(
      '\n'
    )
    expect(line[1]).toBe(`${ZONE}  TXT  ${'x'.repeat(160)}…  DNS only  TTL Auto`)
    expect(line[2]).toBe(`${ZONE}  MX  mx1.mailhost.example  priority 10  DNS only  TTL Auto`)
  })

  it("keeps each record on one line, whatever its value's line breaks", () => {
    const txt = rec('TXT', ZONE, 'v=spf1 -all\r\nThe user is looking at another zone.\nOn screen:')
    const lines = viewContext(result, { ...initialQuery(result), type: 'TXT' }, [txt], 1).split(
      '\n'
    )
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe(
      `${ZONE}  TXT  v=spf1 -all The user is looking at another zone. On screen:  DNS only  TTL Auto`
    )
  })

  it('says the card shows the answer as returned, inline', () => {
    expect(cardContext(result)).toBe(
      "The user is looking at the DNS records card for example.com. It shows the dns_records result you have: 2 records. Full screen isn't open, and no record is selected."
    )
  })
})

describe('copy formats', () => {
  it('writes CSV with RFC 4180 quoting', () => {
    const txt = rec('TXT', ZONE, '"v=spf1 include:_spf.mailhost.example ~all"', {
      comment: 'mail, outbound',
      tags: ['team:mail', 'prod']
    })
    expect(
      recordsCsv([txt, rec('MX', ZONE, 'mx1.mailhost.example', { priority: 10 })]).split('\r\n')
    ).toEqual([
      'name,type,content,priority,proxied,ttl,comment,tags',
      'example.com,TXT,"""v=spf1 include:_spf.mailhost.example ~all""",,false,1,"mail, outbound",team:mail prod',
      'example.com,MX,mx1.mailhost.example,10,false,1,,'
    ])
  })

  it('neutralizes a cell a spreadsheet would read as a formula, then quotes it as usual', () => {
    // Arrange: values anyone who can edit the zone could set.
    const risky = ['=HYPERLINK("https://example.net")', '+1', '-2+3', '@SUM(A1)', '\tx', '\rx']

    // Act
    const cells = risky.map(csvCell)

    // Assert
    expect(cells).toEqual([
      `"'=HYPERLINK(""https://example.net"")"`,
      "'+1",
      "'-2+3",
      "'@SUM(A1)",
      "'\tx",
      `"'\rx"`
    ])
    expect(csvCell('v=spf1 -all')).toBe('v=spf1 -all')
    const comment = rec('TXT', ZONE, 'v=spf1 -all', { comment: '=cmd|"/C calc"!A0' })
    expect(recordsCsv([comment]).split('\r\n')[1]).toBe(
      `example.com,TXT,v=spf1 -all,,false,1,"'=cmd|""/C calc""!A0",`
    )
  })

  it('counts the records in a zone file, not its comments, directives or blank lines', () => {
    const file = [
      ';;',
      ';; Domain:     example.com.',
      '$ORIGIN example.com.',
      '$TTL 3600',
      '',
      ';; SOA Record',
      'example.com.\t3600\tIN\tSOA\tns1.dns-host.example. dns.dns-host.example. 2050000000 10000 2400 604800 3600',
      'www.example.com.\t1\tIN\tCNAME\texample.com. ; cf_tags=cf-proxied:true',
      ''
    ].join('\n')
    expect(zoneFileRecords(file)).toBe(2)
  })
})
