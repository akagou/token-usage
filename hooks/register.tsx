import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, TurnStepInput, TurnUsage } from 'claude-code'

import type { Board, Group, Kind, Period, Request, Row } from '../types'
import { KINDS, costOf, count, groupsOf, money, parse, rowCost, since, splitTools, sum, summarize, write } from './ledger'

const PANE = 'token-usage'
const SAVE_MS = 30_000
const CHUNK = 4 * 1024 * 1024

const EMPTY: Board = { period: 'session', group: 'prompts', summary: null, engineCost: 0, labels: {} }
const board = atom({ plugin: 'token-usage', key: 'board' } as const, EMPTY, { shape: 'board-1' })

const PERIODS: [Period, string][] = [
  ['session', 'Session'],
  ['today', 'Today'],
  ['week', '7 days'],
  ['month', '30 days'],
]
const GROUPS: Record<Group, string> = {
  prompts: 'Prompts',
  requests: 'Requests',
  days: 'Days',
  projects: 'Projects',
  models: 'Models',
  agents: 'Agents',
  tools: 'Tools',
}
const KIND: Record<Kind, { label: string; head: string; color: string }> = {
  input: { label: 'Input', head: 'Input', color: 'inactive' },
  write: { label: 'Cache write', head: 'Write', color: 'merged' },
  read: { label: 'Cache read', head: 'Read', color: 'planMode' },
  output: { label: 'Output', head: 'Output', color: 'claude' },
}

type Ledger = { id: string; list: Promise<Request[]>; saved: number; savedAt: number }
let ledger: Ledger | null = null
let saving: Promise<void> = Promise.resolve()
// The other sessions' requests of the period on screen.
let past: Request[] = []
let mainTurn = ''
// Per loop ('main' or an agent id): the tool results its next request reads, and the size of its last one.
const results = new Map<string, { tool: string; chars: number }[]>()
const sizes = new Map<string, number>()
const agentTurns = new Map<string, string>()

const log = ($: EngineInterface) => (error: unknown) => $.ui.log(`token-usage: ${error instanceof Error ? error.message : String(error)}`)
const folder = async ($: EngineInterface) => `${(await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))}/.claude/token-usage`

async function load($: EngineInterface, path: string): Promise<Request[]> {
  if (!(await $.fs.exists(path))) return []
  const { size } = await $.fs.stat(path)
  let text = ''
  for (let offset = 0; offset < size; offset += CHUNK) text += await $.fs.read(path, { offset, length: CHUNK })
  return parse(text)
}

// /clear and /resume change the session id without a session.start, so the id is asked each time.
async function current($: EngineInterface): Promise<Ledger> {
  const id = await $.session.id()
  if (ledger?.id === id) return ledger
  const opened: Ledger = { id, list: folder($).then(dir => load($, `${dir}/${id}.jsonl`)), saved: 0, savedAt: 0 }
  ledger = opened
  opened.saved = (await opened.list).length
  return opened
}

// The whole file is written each time, since $.fs has no append. The same session open in two
// terminals keeps the last writer's lines.
function save($: EngineInterface, from: Ledger | null): Promise<void> {
  saving = saving
    .then(async () => {
      if (from === null) return
      const list = await from.list
      if (list.length === from.saved) return
      const length = list.length
      await $.fs.write(`${await folder($)}/${from.id}.jsonl`, write(list))
      from.saved = length
      from.savedAt = await $.clock.now()
    })
    .catch(log($))
  return saving
}

async function refresh($: EngineInterface, change: Partial<Board> = {}) {
  const own = await (await current($)).list
  const now = await $.clock.now()
  const next = await read($, board)
  const engineCost = change.engineCost ?? next.engineCost
  await update($, board, b => {
    const merged = { ...b, ...change }
    const from = since(merged.period, now)
    const list = merged.period === 'session' ? own : [...past, ...own].filter(r => r.at >= from)
    return { ...merged, summary: summarize(list, merged.period, merged.labels) }
  })
  if (own.length === 0) return
  const tokens = own.reduce((n, r) => n + sum(r.tokens), 0)
  const cost = own.reduce((n, r) => n + (r.cost === null ? 0 : sum(r.cost)), 0)
  $.ui.status(`≈${money(Math.max(engineCost, cost))} · ${count(tokens)} tokens`)
}

async function show($: EngineInterface, period: Period, group: Group) {
  const { id } = await current($)
  if (period === 'session') past = []
  else {
    const from = since(period, await $.clock.now())
    const dir = await folder($)
    const files = (await $.fs.exists(dir)) ? await $.fs.list(dir) : []
    const others = files.filter(f => f.name.endsWith('.jsonl') && f.name !== `${id}.jsonl` && f.mtimeMs >= from)
    const lists = await Promise.all(others.map(f => load($, `${dir}/${f.name}`)))
    past = lists.flat().sort((a, b) => a.at - b.at)
  }
  const groups = groupsOf(period)
  await refresh($, { period, group: groups.includes(group) ? group : groups[0]! })
}

async function label($: EngineInterface, id: string, text: string) {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, 120)
  await update($, board, b => ({ ...b, labels: Object.fromEntries([...Object.entries(b.labels), [id, line]].slice(-500)) }))
}

async function record($: EngineInterface, e: Pick<TurnStepInput, 'agentId' | 'turnId' | 'index' | 'effort'>, usage: TurnUsage, calls: { tool: string; chars: number }[]) {
  const loop = e.agentId ?? 'main'
  const tokens = {
    input: usage.input_tokens,
    write: usage.cache_creation_input_tokens,
    read: usage.cache_read_input_tokens,
    output: usage.output_tokens,
  }
  // What a request reads beyond the last request and its answer is what the tools returned.
  const size = tokens.input + tokens.write + tokens.read
  const before = sizes.get(loop)
  sizes.set(loop, size + tokens.output)
  const tools = splitTools(calls, e.index > 0 && before !== undefined ? Math.max(0, size - before) : 0)

  const open = await current($)
  const list = await open.list
  let turn = mainTurn || e.turnId
  let agentType: string | undefined
  if (e.agentId !== undefined) {
    turn = agentTurns.get(e.agentId) ?? turn
    agentTurns.set(e.agentId, turn)
    const agent = (await $.agent.list()).find(a => a.id === e.agentId)
    agentType = agent?.type
    if (agent !== undefined && (await read($, board)).labels[agent.id] === undefined) await label($, agent.id, agent.description)
  }
  list.push({
    at: await $.clock.now(),
    turn,
    project: await $.session.root(),
    model: usage.model,
    ...(e.effort !== undefined && { effort: e.effort }),
    ...(e.agentId !== undefined && { agent: e.agentId }),
    ...(agentType !== undefined && { agentType }),
    tokens,
    cost: costOf(usage.model, tokens, usage.ephemeral_1h_input_tokens),
    ...(tools !== undefined && { tools }),
  })
  await refresh($)
  if ((await $.clock.now()) - open.savedAt > SAVE_MS) await save($, open)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'tokens', description: 'Show token usage and estimated cost' })
    const { period, group } = await read($, board)
    await show($, period, group).catch(log($))

    return next(e)
  })

  on('command.run', { command: 'tokens' }, async $ => {
    const { period, group } = await read($, board)
    await show($, period, group)
    await $.ui.open({ id: PANE, title: 'Token usage' })

    return { text: 'Token usage opened.' }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurn = e.turnId
      await label($, e.turnId, e.text || 'Follow-up').catch(log($))
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const loop = e.agentId ?? 'main'
    const calls = results.get(loop) ?? []
    results.delete(loop)
    const step = yield* next(e)
    if (step.usage !== null) await record($, e, step.usage, calls).catch(log($))

    return step
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const loop = e.agentId ?? 'main'
    results.set(loop, [...(results.get(loop) ?? []), { tool: String(e.tool), chars: (ran.text ?? ran.deny ?? '').length + 1 }])

    return ran
  })

  on('session.measure', async ($, e, next) => {
    if (e.cost !== undefined && e.changed.includes('cost')) await refresh($, { engineCost: e.cost.usd }).catch(log($))

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    await save($, ledger)

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await save($, ledger)

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const { period, group, summary, engineCost } = await read($, board)
    const width = e.props.bodyColumns
    const bar = e.surface === 'terminal' ? 1 : 0.4

    const tab = (key: string, name: string, isOn: boolean, onPress: () => Promise<void>) => (
      <Button key={key} label={name} plain onPress={onPress}>
        <Text bold={isOn} underline={isOn} color={isOn ? 'claude' : 'inactive'}>
          {name}
        </Text>
      </Button>
    )
    const periods = (
      <Box columnGap={2} flexWrap="wrap">
        {PERIODS.map(([id, name]) => tab(`period-${id}`, name, id === period, () => show($, id, group)))}
      </Box>
    )
    if (summary === null || summary.total.count === 0) {
      return (
        <Box flexDirection="column" rowGap={1}>
          {periods}
          <Text dimColor>No requests yet.</Text>
        </Box>
      )
    }

    const { total } = summary
    const itemized = sum(total.cost)
    const missing = period === 'session' ? Math.max(0, engineCost - itemized) : 0
    const prompt = total.tokens.input + total.tokens.write + total.tokens.read
    const isFree = itemized === 0
    const share = (kind: Kind) => (isFree ? total.tokens[kind] / Math.max(1, sum(total.tokens)) : total.cost[kind] / itemized)

    // Cells round at each edge, so the parts always fill the bar.
    let end = 0
    const parts = KINDS.map(kind => {
      const start = Math.round(end * width)
      end += share(kind)
      return { kind, cells: Math.round(end * width) - start }
    })

    // `key` goes on the Box: every row of a table needs its own.
    const line = (key: string, name: RenderChildren, cells: string[], isHead = false) => (
      <Box key={key}>
        <Box width={Math.max(8, width - cells.length * 9)} overflow="hidden">
          {typeof name === 'string' ? (
            <Text wrap="end" dimColor={isHead}>
              {name}
            </Text>
          ) : (
            name
          )}
        </Box>
        {cells.map(cell => (
          <Box width={9} justifyContent="flex-end">
            <Text tabular dimColor={isHead}>
              {cell}
            </Text>
          </Box>
        ))}
      </Box>
    )

    // A narrow pane drops columns from the end of `byUse` and keeps the order of `columns`.
    type Column = { id: string; head: string; cell: (row: Row) => string }
    const counted: Column = { id: 'count', head: group === 'tools' ? 'Calls' : 'Requests', cell: row => count(row.count) }
    const cost: Column = { id: 'cost', head: 'Cost', cell: rowCost }
    const columns: Column[] =
      group === 'tools'
        ? [counted, { id: 'tokens', head: 'Tokens', cell: row => count(sum(row.tokens)) }, cost]
        : [
            ...(group === 'requests' ? [] : [counted]),
            ...KINDS.map(kind => ({ id: kind, head: KIND[kind].head, cell: (row: Row) => count(row.tokens[kind]) })),
            cost,
          ]
    const byUse = ['cost', 'tokens', 'output', 'read', 'write', 'count', 'input']
    const room = Math.max(2, Math.floor((width - 16) / 9))
    const kept = byUse.filter(id => columns.some(c => c.id === id)).slice(0, room)
    const shown = columns.filter(c => kept.includes(c.id))
    const rows = summary.groups[group] ?? []

    return (
      <Box flexDirection="column" rowGap={1}>
        {periods}
        <Box flexDirection="column">
          <Text>
            <Text bold>{money(Math.max(engineCost * (period === 'session' ? 1 : 0), itemized))}</Text>
            <Text dimColor>{' estimated'}</Text>
          </Text>
          <Text dimColor>
            {`${count(sum(total.tokens))} tokens · ${total.count} ${total.count === 1 ? 'request' : 'requests'} · ${Math.round((100 * total.tokens.read) / Math.max(1, prompt))}% cached`}
          </Text>
        </Box>
        <Box flexDirection="column">
          <Box width={width} overflow="hidden">
            {parts.filter(p => p.cells > 0).map(p => (
              <Box width={p.cells} height={bar} backgroundColor={KIND[p.kind].color} />
            ))}
          </Box>
          {line('head', '', ['Tokens', '% cost', 'Cost'], true)}
          {KINDS.map(kind =>
            line(
              kind,
              <Text>
                <Text color={KIND[kind].color}>{'■ '}</Text>
                {KIND[kind].label}
              </Text>,
              [count(total.tokens[kind]), `${Math.round(100 * share(kind))}%`, money(total.cost[kind])],
            ),
          )}
          {missing >= 0.005 && line('missing', 'Not itemized', ['', '', money(missing)])}
        </Box>
        <Box columnGap={2} flexWrap="wrap">
          {groupsOf(period).map(id => tab(`group-${id}`, GROUPS[id], id === group, () => update($, board, b => ({ ...b, group: id })).then(() => {})))}
        </Box>
        <Box flexDirection="column">
          {line('columns', '', shown.map(c => c.head), true)}
          {rows.map(row => line(`row-${row.key}`, row.label, shown.map(c => c.cell(row))))}
          {rows.length === 0 && <Text dimColor>None yet.</Text>}
        </Box>
      </Box>
    )
  })
}
