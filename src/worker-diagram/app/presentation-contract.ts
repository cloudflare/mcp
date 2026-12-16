import { z } from 'zod'

export const PRESENTATION_VERSION = 'diagram-presentation/1'
const text = z.string().max(65_536)
const field = z.strictObject({ label: text, value: text })
const subjectField = field.extend({ status: z.enum(['success', 'neutral']).optional() })
const detail = field.extend({ display: z.enum(['lead', 'note', 'summary', 'metadata']) })
const row = z.strictObject({
  ref: text,
  from: text,
  to: text,
  action: text,
  label: text,
  section: text,
  note: text,
  bindingName: text.optional(),
  qualifierText: text,
  summary: text,
  fields: z.array(field).max(64)
})
/** The view model the App renders, built in the browser from the tool's structuredContent. */
export const PresentationSchema = z
  .strictObject({
    version: z.literal(PRESENTATION_VERSION),
    title: text,
    connectionsLabel: text,
    subject: z.strictObject({ ref: text, label: text, fields: z.array(subjectField).max(32) }),
    groups: z
      .array(
        z.strictObject({
          label: text,
          placement: z.enum(['before-subject', 'connections', 'after-subject']),
          rows: z.array(row).max(512)
        })
      )
      .max(32),
    resources: z.array(z.strictObject({ ref: text, label: text, identity: text })).max(1024),
    coverage: z
      .array(z.strictObject({ key: text, label: text, text, state: text, detail: text }))
      .max(128),
    details: z.array(detail).max(128)
  })
  .superRefine((view, ctx) => {
    const refs = new Set(view.resources.map((node) => node.ref))
    const rows = view.groups.flatMap((group) => group.rows)
    if (
      rows.length > 512 ||
      refs.size !== view.resources.length ||
      !refs.has(view.subject.ref) ||
      new Set(rows.map((item) => item.ref)).size !== rows.length ||
      rows.some((item) => !refs.has(item.from) || !refs.has(item.to))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid presentation references' })
    }
  })
export type Presentation = z.infer<typeof PresentationSchema>
export type PresentationRow = Presentation['groups'][number]['rows'][number]
export type PresentationGroup = Presentation['groups'][number]

/** One semantic field sequence used in both adapters, including compact-row qualifiers. */
export function presentationRowFields(item: PresentationRow) {
  return [
    { label: 'Section', value: item.section },
    { label: 'Note', value: item.note },
    ...(item.bindingName === undefined
      ? []
      : [{ label: 'Connection name', value: item.bindingName }]),
    { label: 'Qualifiers', value: item.qualifierText },
    ...item.fields
  ]
}

/** Reversible data display; apply before layout so data newlines cannot become layout. */
export function presentationValue(value: string): string {
  return escapeControls(value.replaceAll('\\', String.raw`\\`))
}

function escapeControls(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0)
    return code < 32 ||
      (code >= 127 && code <= 159) ||
      code === 0x06_1c ||
      code === 0x20_0e ||
      code === 0x20_0f ||
      (code >= 0x20_28 && code <= 0x20_2e) ||
      (code >= 0x20_66 && code <= 0x20_69)
      ? `\\u${code.toString(16).padStart(4, '0')}`
      : character
  }).join('')
}

export function presentationKnowledge(view: Presentation): string {
  const count = view.groups.reduce((sum, group) => sum + group.rows.length, 0)
  const complete = view.coverage.length && view.coverage.every((row) => row.state === 'complete')
  return `${count} ${count ? 'returned relationships' : 'returned'} · ${complete ? 'complete within enumerated scope' : 'coverage incomplete or unknown; not absence'}`
}
