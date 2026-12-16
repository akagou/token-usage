import type { Amounts, Group, Kind, Period, Request, Row, Summary } from '../types'

export const KINDS: Kind[] = ['input', 'write', 'read', 'output']

// US dollars per million tokens: input, output, cache read. A cache write costs 1.25x the input for
// five minutes and 2x for one hour. Source: platform.claude.com/docs/en/about-claude/pricing, 2026-12-16.
const PRICES: Record<string, [number, number, number]> = {
  'fable-5-2': [8, 40, 0.2],
  'mythos-5-2': [8, 40, 0.2],
  'fable-5-1': [10, 50, 0.25],
  'mythos-5-1': [10, 50, 0.25],
  'fable-5': [10, 50, 1],
  'mythos-5': [10, 50, 1],
  'opus-5-5': [4, 20, 0.2],
  'opus-5': [5, 25, 0.5],
  'opus-4-8': [5, 25, 0.5],
  'opus-4-7': [5, 25, 0.5],
  'opus-4-6': [5, 25, 0.5],
  'opus-4-5': [5, 25, 0.5],
  'opus-4-1': [15, 75, 1.5],
  'opus-4': [15, 75, 1.5],
  'sonnet-5-5': [2, 10, 0.1],
  'sonnet-5': [2, 10, 0.2],
  'sonnet-4-6': [3, 15, 0.3],
  'sonnet-4-5': [3, 15, 0.3],
  'sonnet-4': [3, 15, 0.3],
  'haiku-5-5': [0.1, 0.5, 0.01],
  'haiku-4-5': [1, 5, 0.1],
}
// Haiku 5.5 with a prompt over 100,000 tokens.
const HAIKU_LONG: [number, number, number] = [0.5, 2.5, 0.05]

// 'us.anthropic.claude-opus-4-5-20251101-v1:0' -> ['opus', '4', '5']; a date is no minor version.
const parts = (model: string) => /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model)?.slice(1).filter(Boolean)

export function modelName(model: string): string {
  const [family, ...version] = parts(model) ?? []
  return family === undefined ? model : `${family[0]!.toUpperCase()}${family.slice(1)} ${version.join('.')}`
}

export const sum = (a: Amounts) => a.input + a.write + a.read + a.output

// Fast mode and US-only inference cost more; a step does not say it used them, so the pane shows that
// difference from the engine's total as "Not itemized".
export function costOf(model: string, t: Amounts, write1h = 0): Amounts | null {
  const id = parts(model)?.join('-') ?? ''
  const isLong = id === 'haiku-5-5' && t.input + t.write + t.read > 100_000
  const price = isLong ? HAIKU_LONG : PRICES[id]
  if (price === undefined) return null
  const [input, output, read] = price
  return {
    input: (t.input * input) / 1e6,
    write: ((t.write - write1h) * input * 1.25 + write1h * input * 2) / 1e6,
    read: (t.read * read) / 1e6,
    output: (t.output * output) / 1e6,
  }
}

// Splits the tokens that tool results added to a request over the calls, by the length of each result.
export function splitTools(calls: { tool: string; chars: number }[], added: number): Request['tools'] {
  if (calls.length === 0) return undefined
  const chars = calls.reduce((n, c) => n + c.chars, 0)
  const tools: NonNullable<Request['tools']> = {}
  for (const call of calls) {
    const [count, tokens] = tools[call.tool] ?? [0, 0]
    tools[call.tool] = [count + 1, tokens + (chars === 0 ? 0 : (added * call.chars) / chars)]
  }
  for (const entry of Object.values(tools)) entry[1] = Math.round(entry[1])
  return tools
}

const zero = (): Amounts => ({ input: 0, write: 0, read: 0, output: 0 })
const pad = (n: number) => String(n).padStart(2, '0')
const clock = (at: number) => `${pad(new Date(at).getHours())}:${pad(new Date(at).getMinutes())}`
const day = (at: number) => new Date(at).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
const dayStart = (at: number) => new Date(at).setHours(0, 0, 0, 0)

export function since(period: Period, now: number): number {
  if (period === 'session') return 0
  const start = new Date(dayStart(now))
  start.setDate(start.getDate() - { today: 0, week: 6, month: 29 }[period])
  return start.getTime()
}

export const groupsOf = (period: Period): Group[] =>
  period === 'session'
    ? ['prompts', 'requests', 'models', 'agents', 'tools']
    : ['days', 'projects', 'models', 'agents', 'tools']

const toolName = (name: string) => name.replace(/^mcp__(?:claude_ai_|plugin_)?/, '').replace('__', ' · ')

function add(rows: Map<string, Row>, key: string, label: string, count: number, tokens: Amounts, cost: Amounts | null) {
  let row = rows.get(key)
  if (row === undefined) rows.set(key, (row = { key, label, count: 0, tokens: zero(), cost: zero(), unpriced: 0 }))
  row.count += count
  if (cost === null) row.unpriced += count
  for (const kind of KINDS) {
    row.tokens[kind] += tokens[kind]
    row.cost[kind] += cost?.[kind] ?? 0
  }
}

export function summarize(requests: Request[], period: Period, labels: Record<string, string>): Summary {
  const all = new Map<string, Row>()
  const maps = new Map(groupsOf(period).map(group => [group, new Map<string, Row>()]))
  requests.forEach((r, i) => {
    const who = r.agent === undefined ? 'Main' : ((period === 'session' ? labels[r.agent] : undefined) ?? r.agentType ?? 'Agent')
    const named: Partial<Record<Group, [string, string]>> = {
      prompts: [r.turn, labels[r.turn] ?? `${day(r.at)}, ${clock(r.at)}`],
      requests: [String(i), `${clock(r.at)} ${modelName(r.model)} · ${who}`],
      days: [String(dayStart(r.at)), day(r.at)],
      projects: [r.project, r.project.split('/').filter(Boolean).at(-1) ?? '/'],
      models: [r.model, modelName(r.model)],
      agents: [period === 'session' ? (r.agent ?? '') : who, who],
    }
    add(all, 'total', 'Total', 1, r.tokens, r.cost)
    for (const [group, rows] of maps) {
      const name = named[group]
      if (name !== undefined) add(rows, ...name, 1, r.tokens, r.cost)
    }
    // A result enters the context as uncached input or as a cache write: it takes its share of both.
    const fresh = r.tokens.input + r.tokens.write
    for (const [tool, [count, tokens]] of Object.entries(r.tools ?? {})) {
      const share = fresh === 0 ? 0 : Math.min(1, tokens / fresh)
      const cost = r.cost && { ...zero(), input: r.cost.input * share, write: r.cost.write * share }
      add(maps.get('tools')!, tool, toolName(tool), count, { ...zero(), write: tokens }, cost)
    }
  })
  const groups: Summary['groups'] = {}
  for (const [group, rows] of maps) {
    const list = [...rows.values()]
    const isTimed = group === 'prompts' || group === 'requests' || group === 'days'
    if (group === 'days') list.sort((a, b) => Number(b.key) - Number(a.key))
    else if (isTimed) list.reverse()
    else list.sort((a, b) => sum(b.cost) - sum(a.cost) || sum(b.tokens) - sum(a.tokens))
    groups[group] = list.slice(0, 100)
  }
  return { total: all.get('total') ?? { key: 'total', label: 'Total', count: 0, tokens: zero(), cost: zero(), unpriced: 0 }, groups }
}

// ASCII only, so that a read by byte range never cuts a character.
export const write = (requests: Request[]) =>
  requests.map(r => `${JSON.stringify(r).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`).join('')

// A line cut short by a crash, or edited by hand, is skipped.
export function parse(text: string): Request[] {
  return text.split('\n').flatMap(line => {
    if (line === '') return []
    try {
      const r = JSON.parse(line) as Request
      return typeof r.at === 'number' && typeof r.model === 'string' && KINDS.every(k => typeof r.tokens?.[k] === 'number') ? [r] : []
    } catch {
      return []
    }
  })
}

export function count(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 999_950) return `${(n / 1000).toFixed(1)}K`
  return `${(n / 1e6).toFixed(2)}M`
}

export function money(usd: number): string {
  if (usd === 0) return '$0'
  if (usd < 0.001) return '<$0.001'
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`
}

export function rowCost(row: Row): string {
  if (row.count > 0 && row.unpriced === row.count) return 'No price'
  return money(sum(row.cost)) + (row.unpriced > 0 ? '+' : '')
}
