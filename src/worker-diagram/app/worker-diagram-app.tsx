import { mountMcpApp } from '../../mcp-apps/app-shell/mount'
import { WorkerDiagramSchema } from '../contract'
import { Diagram } from './Diagram'
import { workerPresentation } from './presentation'
import './worker-diagram.css'

mountMcpApp({
  name: 'Worker diagram',
  output: WorkerDiagramSchema,
  render: (diagram) => <Diagram presentation={workerPresentation(diagram)} />,
  copy: { pending: 'Reading the Worker’s configuration…' }
})
