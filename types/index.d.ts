export type Period = 'session' | 'today' | 'week' | 'month'
export type Group = 'prompts' | 'requests' | 'days' | 'projects' | 'models' | 'agents' | 'tools'
export type Kind = 'input' | 'write' | 'read' | 'output'
export type Amounts = Record<Kind, number>

// One model request: a line of ~/.claude/token-usage/<session id>.jsonl.
export type Request = {
  at: number
  // The main-loop turn it belongs to; a subagent's requests carry the turn that started it.
  turn: string
  project: string
  model: string
  effort?: string | number
  agent?: string
  agentType?: string
  tokens: Amounts
  // US dollars at the list price of the day it ran; null for a model without a known price.
  cost: Amounts | null
  // Tool results this request read for the first time: [calls, tokens] per tool.
  tools?: Record<string, [number, number]>
}

export type Row = {
  key: string
  label: string
  count: number
  tokens: Amounts
  cost: Amounts
  // How many of `count` have no price.
  unpriced: number
}

export type Summary = { total: Row; groups: Partial<Record<Group, Row[]>> }

export type Board = {
  period: Period
  group: Group
  summary: Summary | null
  // The engine's own cost total for this session.
  engineCost: number
  // Prompt text per turn and task per agent. Kept for the session, never written to disk.
  labels: Record<string, string>
}

declare module 'claude-code' {
  interface PluginState {
    'token-usage': { board: Shaped<Board> }
  }
}
