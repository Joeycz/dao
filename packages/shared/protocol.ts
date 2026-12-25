export type Approval = {
  id: string
  tool: 'write' | 'edit'
  path: string
  preview: string
  decision: 'allow' | 'deny' | null
}

export type Job = {
  id: string
  prompt: string
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed'
  output: string
  error: string | null
  createdAt: number
  approvals: Approval[]
}

export type Snapshot = {
  instanceId: string
  model: string
  configured: boolean
  jobs: Job[]
}
