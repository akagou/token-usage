import { expect, mock, test } from 'claude-code/testing'

import { costOf, count, modelName, parse, since, splitTools, sum, write } from '../hooks/ledger'

const NOW = new Date(2026, 11, 16, 14, 30).getTime()
const DIR = '/home/me/.claude/token-usage'

const pane = (bodyColumns: number) =>
  ({
    plugin: 'token-usage',
    component: 'Pane',
    requestId: 'token-usage',
    props: { title: 'Token usage', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as const

const near = (a: number, b: number) => expect(Math.abs(a - b) < 1e-9).toBe(true)

test('prices follow the model, the cache lifetime and the prompt length', async () => {
  const t = { input: 1_000_000, write: 1_000_000, read: 1_000_000, output: 1_000_000 }
  near(sum(costOf('claude-opus-5-5', t)!), 4 + 5 + 0.2 + 20)
  near(costOf('claude-opus-5-5[1m]', t, 1_000_000)!.write, 8)
  near(sum(costOf('us.anthropic.claude-opus-4-5-20251101-v1:0', t)!), 5 + 6.25 + 0.5 + 25)
  near(costOf('claude-sonnet-4-20250514', t)!.input, 3)
  near(costOf('claude-haiku-5-5', { input: 100_000, write: 0, read: 0, output: 0 })!.input, 0.01)
  near(costOf('claude-haiku-5-5', { input: 100_001, write: 0, read: 0, output: 0 })!.input, 0.0500005)
  expect(costOf('some-other-model', t)).toBe(null)
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-fable-5')).toBe('Fable 5')
})

test('tool results share the added tokens by length', async () => {
  expect(splitTools([{ tool: 'Bash', chars: 100 }, { tool: 'Read', chars: 200 }, { tool: 'Read', chars: 100 }], 4000)).toEqual({
    Bash: [1, 1000],
    Read: [2, 3000],
  })
  expect(splitTools([], 4000)).toBe(undefined)
})

test('a broken line is skipped, and 7 days starts six days back at midnight', async () => {
  expect(parse('{"at":1,"mod\nnull\n{"at":1}\n')).toEqual([])
  const row = { at: 1, turn: 't', project: '/café', model: 'm', tokens: { input: 1, write: 0, read: 0, output: 0 }, cost: null }
  expect(/^[\x00-\x7f]+$/.test(write([row]))).toBe(true)
  expect(parse(write([row]))).toEqual([row])
  expect(since('week', NOW)).toBe(new Date(2026, 11, 10).getTime())
  expect(count(999_960)).toBe('1.00M')
})

test('records requests, tools, agents and cost, saves them, and draws them on every surface', async ($, on) => {
  const other = {
    at: NOW - 86_400_000,
    turn: 'old',
    project: '/work/atlas',
    model: 'claude-sonnet-5-5',
    tokens: { input: 0, write: 0, read: 0, output: 100_000 },
    cost: { input: 0, write: 0, read: 0, output: 1 },
  }
  const files = new Map([[`${DIR}/other.jsonl`, `${JSON.stringify(other)}\n`]])
  const stat = (path: string) => ({ kind: 'file' as const, size: files.get(path)!.length, mtimeMs: NOW, isLink: false })
  mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/home/me' })
  on('fs.exists', (_, e) => ({ value: e.path === DIR || files.has(e.path) }))
  on('fs.stat', (_, e) => ({ value: { ...stat(e.path), version: 1 } }))
  on('fs.read', (_, e) => ({ value: files.get(e.path)! }))
  on('fs.list', () => ({ value: [...files.keys()].map(path => ({ name: path.slice(DIR.length + 1), ...stat(path) })) }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('session.id', () => ({ value: 's1' }))
  on('session.root', () => ({ value: '/work/borealis' }))
  on('agent.list', () => ({ value: [{ id: 'a1', type: 'Explore', description: 'Find the parser' }] as never }))
  const statuses: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  const logs: unknown[] = []
  on('ui.log', (_, e) => {
    logs.push(e)
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'tokens' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', (_, e) => ({ result: {}, text: 'x'.repeat(e.tool === 'Bash' ? 99 : 299) }) as never)
  const usages = [
    { input_tokens: 10, cache_creation_input_tokens: 50_000, ephemeral_1h_input_tokens: 50_000, ephemeral_5m_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1000 },
    { input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 50_000, output_tokens: 500 },
    { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 },
  ]
  on('turn.step', async function* (_, e) {
    yield { kind: 'text', index: 0, text: 'hi' }
    return { turnId: e.turnId, index: e.index, answer: 'hi', toolUses: [], stopReason: 'end_turn' as const, usage: { ...usages.shift()!, model: e.model } }
  })
  const step = async (input: { turnId: string; index: number; model: string; agentId?: string }) => {
    const stream = $.turn.step({ ...input, messageCount: 1 })
    for await (const _ of stream) {
    }
    await stream.result
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'Fix the\n  parser é', turnId: 't1' })
  await step({ turnId: 't1', index: 0, model: 'claude-opus-5-5' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'Read', file_path: '/a' })
  await step({ turnId: 't1', index: 1, model: 'claude-opus-5-5' })
  await step({ turnId: 'ta', index: 0, model: 'claude-haiku-4-5', agentId: 'a1' })
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], cost: { usd: 0.5 }, changed: ['cost'] })
  await $.turn.complete({ answer: 'hi', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(logs).toEqual([])
  const saved = parse(files.get(`${DIR}/s1.jsonl`)!)
  expect(saved.length).toBe(3)
  expect(saved[1]!.tools).toEqual({ Bash: [1, 1000], Read: [1, 3000] })
  expect(saved[2]!.turn).toBe('t1')
  expect(saved[2]!.agentType).toBe('Explore')
  expect(files.get(`${DIR}/s1.jsonl`)!.includes('parser')).toBe(false)
  near(saved.reduce((n, r) => n + sum(r.cost!), 0), 0.42004 + 0.04504 + 0.0015)
  expect(statuses.at(-1)).toBe('≈$0.500 · 107.6K tokens')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...pane(72), surface })
    const has = async (text: string) => expect((await ui.find({ type: 'Text', text }))?.text).toBe(text)
    await has('Fix the parser é')
    await has('$0.033')
    await ui.press({ key: 'group-tools' })
    await has('Read')
    await has('3.0K')
    await ui.press({ key: 'group-agents' })
    await has('Find the parser')
    await ui.press({ key: 'group-requests' })
    await has('14:30 Haiku 4.5 · Find the parser')
    await ui.press({ key: 'period-week' })
    await has('Wed, Dec 16')
    await has('Tue, Dec 15')
    await ui.press({ key: 'group-projects' })
    await has('atlas')
    await has('borealis')
    await ui.press({ key: 'period-today' })
    expect(await ui.find({ type: 'Text', text: 'atlas' })).toBe(undefined)
    await ui.press({ key: 'period-session' })
    await has('Fix the parser é')
    await ui.unmount()
  }

  // A pane 40 wide keeps the cost and the output.
  const narrow = await $.ui.mount({ ...pane(40), surface: 'terminal' })
  expect((await narrow.find({ type: 'Text', text: /^Output$/ }))?.text).toBe('Output')
  await narrow.unmount()
})
