import { Badge } from '@cloudflare/kumo/components/badge'
import { LayerCard } from '@cloudflare/kumo/components/layer-card'
import {
  presentationKnowledge,
  presentationRowFields,
  presentationValue as displayFullValue,
  type Presentation,
  type PresentationRow,
  type PresentationGroup
} from './presentation-contract'

const Caret = () => (
  <svg className="caret" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    <path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
)
const Arrow = () => (
  <svg className="arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M2.5 8h11M9 3.5L13.5 8 9 12.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
  </svg>
)
const Count = ({ value }: { value: number }) => (
  <span className={value ? 'count count-some' : 'count'}>{value}</span>
)

const previewValue = (value: string, limit = 48) => {
  const display = displayFullValue(value)
  const characters = Array.from(display)
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : display
}

function FullValue({ value, limit = 48 }: { value: string; limit?: number }) {
  return previewValue(value, limit) !== displayFullValue(value) ? (
    <details className="full-value">
      <summary>
        Full value
        <Caret />
      </summary>
      <bdi>{displayFullValue(value)}</bdi>
    </details>
  ) : null
}

function CompactValue({ value }: { value: string }) {
  return (
    <div className="compact-value">
      <bdi>{previewValue(value, 24)}</bdi>
      <FullValue value={value} limit={24} />
    </div>
  )
}

function RelationshipDetail({ row }: { row: PresentationRow }) {
  return (
    <details
      className="relationship-detail"
      data-relationship={row.ref}
      data-from={row.from}
      data-to={row.to}
    >
      <summary>
        {displayFullValue(row.ref)} full relationship details
        <Caret />
      </summary>
      <p>{displayFullValue(row.summary)}</p>
      <p>
        {displayFullValue(row.from)} → {displayFullValue(row.to)} · {displayFullValue(row.action)}
      </p>
      {presentationRowFields(row)
        .slice(0, -row.fields.length || undefined)
        .map((field, index) => (
          <p className="row-field" key={index}>
            {displayFullValue(field.label)}: {displayFullValue(field.value)}
          </p>
        ))}
      <dl>
        {row.fields.map((field, index) => (
          <div key={index}>
            <dt>{displayFullValue(field.label)}</dt>
            <dd>
              <bdi>{displayFullValue(field.value)}</bdi>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

function Inputs({ group }: { group: PresentationGroup }) {
  return (
    <details className="group-card">
      <summary>
        {displayFullValue(group.label)} <Count value={group.rows.length} />
        <Caret />
      </summary>
      <div className="group-body">
        {group.rows.length ? (
          group.rows.map((row, index) => (
            <section className="card-section" key={row.ref}>
              {row.section && row.section !== group.rows[index - 1]?.section ? (
                <h3>{displayFullValue(row.section)}</h3>
              ) : null}
              <ul>
                <li>
                  <span className="row-label">
                    <bdi>{displayFullValue(row.label)}</bdi>
                  </span>
                  {row.note ? (
                    <Badge variant="secondary">{displayFullValue(row.note)}</Badge>
                  ) : null}
                  <RelationshipDetail row={row} />
                </li>
              </ul>
            </section>
          ))
        ) : (
          <section className="card-section">
            <p className="muted">0 returned; see coverage</p>
          </section>
        )}
      </div>
    </details>
  )
}

export function Diagram({ presentation: data }: { presentation: Presentation }) {
  const bindings = data.groups.filter(
    (group) => group.placement === 'connections' && group.rows.length
  )
  const outputs = data.groups.filter(
    (group) => group.placement === 'after-subject' && group.rows.length
  )
  const bindingCount = bindings.reduce((count, group) => count + group.rows.length, 0)
  return (
    <main className="diagram-shell">
      <LayerCard>
        <LayerCard.Secondary className="diagram-header">
          <h1>{previewValue(data.title)}</h1>
          <FullValue value={data.title} />
          <p role="status">{presentationKnowledge(data)}</p>
          <p className="muted">
            {bindingCount} {data.connectionsLabel.toLowerCase()}
            {bindingCount
              ? `: ${bindings.map((group) => `${group.label}${group.rows.length > 1 ? ` ×${group.rows.length}` : ''}`).join(' · ')}`
              : ''}
          </p>
        </LayerCard.Secondary>
        <LayerCard.Primary className="architecture">
          <div className="inputs">
            <span className="input-rail" aria-hidden="true" />
            {data.groups
              .filter((group) => group.placement === 'before-subject')
              .map((group) => (
                <div className="input-group" key={group.label}>
                  <Inputs group={group} />
                  <span className="input-stem" aria-hidden="true" />
                  <span className="input-bus" aria-hidden="true" />
                </div>
              ))}
          </div>
          {data.groups.some((group) => group.placement === 'before-subject') ? (
            <span className="input-subject-connector" aria-hidden="true" />
          ) : null}
          <section className="worker-card" aria-label={displayFullValue(data.subject.label)}>
            <div className="worker-card-inner">
              <h2>
                <span className="subject-icon" aria-hidden="true">
                  ◇
                </span>
                <span className="row-label">
                  <bdi>{previewValue(data.subject.label)}</bdi>
                </span>
                <span className="worker-dot" aria-hidden="true" />
              </h2>
              <FullValue value={data.subject.label} />
              <div className="card-section observability">
                {data.subject.fields.map((field) => (
                  <p key={field.label}>
                    {displayFullValue(field.label)} <span className="leader" />
                    {field.status ? (
                      <Badge appearance="dot" variant={field.status}>
                        {displayFullValue(field.value)}
                      </Badge>
                    ) : (
                      <bdi>{displayFullValue(field.value)}</bdi>
                    )}
                  </p>
                ))}
              </div>
            </div>
          </section>
          <span className="subject-bindings-connector" aria-hidden="true" />
          <details className="group-card bindings" open>
            <summary>
              {displayFullValue(data.connectionsLabel)} <Count value={bindingCount} />
              <Caret />
            </summary>
            <div className="group-body">
              {bindingCount ? null : (
                <section className="card-section">
                  <p className="muted">0 returned; see coverage</p>
                </section>
              )}
              {bindings.map((group) => (
                <section className="card-section binding-group" key={group.label}>
                  <h3>{displayFullValue(group.label)}</h3>
                  {group.rows.map((row) => (
                    <div className="binding-entry" key={row.ref}>
                      <div className="binding-row">
                        <div className="binding-name mono">
                          <CompactValue value={row.bindingName ?? ''} />
                        </div>
                        <Arrow />
                        <div className="binding-target">
                          <div className="row-label">
                            <CompactValue value={row.label} />
                          </div>
                          <div className="binding-qualifier muted">
                            <CompactValue value={row.qualifierText} />
                          </div>
                        </div>
                      </div>
                      <RelationshipDetail row={row} />
                    </div>
                  ))}
                </section>
              ))}
            </div>
          </details>
          {outputs.length ? (
            <div className="outputs">
              {outputs.map((group) => (
                <Inputs key={group.label} group={group} />
              ))}
            </div>
          ) : null}
          <details className="coverage">
            <summary>
              Coverage and details
              <Caret />
            </summary>
            {data.details
              .filter((field) => field.display === 'lead' || field.display === 'note')
              .map((field) => (
                <p
                  key={field.label}
                  className={field.display === 'lead' ? 'deployment-label' : undefined}
                >
                  {displayFullValue(field.value)}
                </p>
              ))}
            <dl>
              {data.coverage.map((row) => (
                <div key={row.key}>
                  <dt>{displayFullValue(row.label)}</dt>
                  <dd>
                    {displayFullValue(row.text)} · state {displayFullValue(row.state)}
                  </dd>
                </div>
              ))}
            </dl>
            {data.coverage.map((row) => (
              <p className="coverage-detail" key={row.key}>
                {displayFullValue(row.detail)}
              </p>
            ))}
            {data.details
              .filter((field) => field.display === 'summary')
              .map((field) => (
                <p key={field.label}>{displayFullValue(field.value)}</p>
              ))}
            <dl>
              {data.details
                .filter((field) => field.display === 'metadata')
                .map((field) => (
                  <div key={field.label}>
                    <dt>{displayFullValue(field.label)}</dt>
                    <dd>
                      <bdi>{displayFullValue(field.value)}</bdi>
                    </dd>
                  </div>
                ))}
            </dl>
            <p>
              Full values show control and bidirectional formatting characters as \uXXXX escapes.
              Literal backslashes are doubled.
            </p>
            {data.details.map((field, index) => (
              <p className="detail-label" key={index}>
                {displayFullValue(field.label)}
              </p>
            ))}
            {data.groups
              .filter((group) => !group.rows.length && group.placement !== 'before-subject')
              .map((group, index) => (
                <p key={index}>{displayFullValue(group.label)}: 0 returned; see coverage</p>
              ))}
            {data.resources.map((node) => (
              <p className="resource-label" key={node.ref}>
                {displayFullValue(node.label)}
              </p>
            ))}
            <h3>Resource identity legend</h3>
            <dl>
              {data.resources.map((node) => (
                <div key={node.ref}>
                  <dt>{node.ref}</dt>
                  <dd>
                    <bdi>{displayFullValue(node.identity)}</bdi>
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        </LayerCard.Primary>
      </LayerCard>
    </main>
  )
}
