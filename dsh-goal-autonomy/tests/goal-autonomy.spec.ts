import { describe, expect, it, vi } from 'vitest'
import { createGoalHandlers, assertTodosComplete, clampRounds, renderAutonomousWrapup } from '../src/index.ts'
import { OperatorHold, goalToolExecution, requireRootAgent } from '../src/authority.ts'
import { DEFAULT_PATROL_CRON, ensurePatrol, installLifecycle, patrolRequest, shouldRearm, treasuryTrips, runningJobs } from '../src/lifecycle.ts'

function fakeWorld(phase: string = 'blocked') {
  let goal: any = { id: 'g1', revision: 2, objective: 'ship', phase, roundsStarted: 1, maxGoalRounds: 24, activation: 'disarmed', blockedReason: { code: 'x', message: 'stuck' } }
  const agent: any = { id: 'a1', status: 'running', session: { header: { origin: 'user' }, snapshotEvents: () => [{ type: 'todo/write', data: { todos: [{ content: 'stage1', status: 'pending' }] } }] } }
  const goals = {
    get: () => goal,
    clear: vi.fn(() => { const r = { id: goal.id, revision: goal.revision + 1 }; goal = undefined; return r }),
    create: vi.fn((_a: any, r: any) => { goal = { id: 'g2', revision: 1, objective: r.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: r.maxGoalRounds, activation: 'armed' }; return goal }),
    edit: vi.fn((_a: any, _r: any, r: any) => { goal = { ...goal, ...r, revision: goal.revision + 1 }; return goal }),
    pause: vi.fn(() => { goal = { ...goal, phase: 'paused' }; return goal }),
    resume: vi.fn(() => { goal = { ...goal, phase: 'active', activation: 'armed' }; return goal }),
    complete: vi.fn(() => { goal = { ...goal, phase: 'complete', activation: 'disarmed' }; return goal }),
    block: vi.fn((_a: any, _r: any, reason: any) => { goal = { ...goal, phase: 'blocked', blockedReason: reason }; return goal }),
  }
  const ctx: any = { agents: { get: (id: string) => (id === 'a1' ? agent : undefined), currentInitiator: () => agent, turnBoundaryOf: () => ({ openTurnStartSeq: -1 }) }, goals }
  const handlers = createGoalHandlers({ ctx, cap: 24, blockedAfter: 3, getTodos: (_a: any, events: any) => events.at(-1)?.data?.todos ?? null })
  return { goal: () => goal, agent, goals, ctx, handlers }
}

describe('sovereign authority', () => {
  it('root agent passes, subagent rejected', () => {
    const w = fakeWorld()
    const ex = goalToolExecution(w.ctx, { agent: w.agent })
    expect(() => requireRootAgent(ex)).not.toThrow()
    w.agent.session.header.origin = 'subagent'
    expect(() => requireRootAgent(ex)).toThrowError(/subagents/)
  })
  it('operator hold only from /goal pause, released by resume/clear', () => {
    const h = new OperatorHold()
    h.observeCommand('a1', 'goal', 'pause'); expect(h.isHeld('a1')).toBe(true)
    h.observeCommand('a1', 'goal', 'resume'); expect(h.isHeld('a1')).toBe(false)
    h.observeCommand('a1', 'other', 'pause'); expect(h.isHeld('a1')).toBe(false)
  })
})
describe('tools', () => {
  it('create_goal auto-clears blocked and clamps rounds', async () => {
    const w = fakeWorld('blocked')
    const v: any = await w.handlers.create_goal({ objective: 'new', max_goal_rounds: 999 }, { agent: w.agent })
    expect(w.goals.clear).toHaveBeenCalled(); expect(v.goal.maxGoalRounds).toBe(24)
  })
  it('replace_blocked:false rejects behind blocked goal', async () => {
    const w = fakeWorld('blocked')
    await expect(w.handlers.create_goal({ objective: 'new', replace_blocked: false }, { agent: w.agent })).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' })
  })
  it('todo gate rejects complete, override accepts', async () => {
    const w = fakeWorld('active')
    await expect(w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'complete' }, { agent: w.agent })).rejects.toMatchObject({ code: 'GOAL_TODOS_INCOMPLETE' })
    const v: any = await w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'complete', override_incomplete_todos_reason: 'superseded by g2' }, { agent: w.agent })
    expect(v.goal.phase).toBe('complete')
    expect(() => assertTodosComplete([{ content: 'x', status: 'in_progress' }])).toThrowError(/GOAL_TODOS_INCOMPLETE/)
    expect(assertTodosComplete([{ content: 'x', status: 'completed' }]).incomplete).toHaveLength(0)
  })
  it('clear + wrapup sovereign wording', async () => {
    const w = fakeWorld('active')
    const v: any = await w.handlers.update_goal({ goal_id: 'g1', revision: 2, action: 'clear' }, { agent: w.agent })
    expect(v.goal).toBeNull()
    const txt = renderAutonomousWrapup('ship', 'blocked', 'indexer down')[0].text
    expect(txt).toContain('<goal_blocked>'); expect(txt).toContain('schedule_create'); expect(txt).not.toContain("user's next instruction")
    expect(clampRounds(undefined, 24)).toBeUndefined()
  })
})
describe('lifecycle', () => {
  it('rearm rules', () => {
    const base: any = { phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 24 }
    expect(shouldRearm(base, { operatorHeld: false })).toBe(true)
    expect(shouldRearm(base, { operatorHeld: true })).toBe(false)
    expect(shouldRearm(base, { operatorHeld: false, treasuryState: 'depleted' })).toBe(false)
    expect(shouldRearm({ ...base, phase: 'paused' }, { operatorHeld: false })).toBe(false)
  })
  it('treasury trips only on configured states', () => { expect(treasuryTrips('depleted')).toBe(true); expect(treasuryTrips('critical')).toBe(false); expect(treasuryTrips('critical', ['depleted', 'critical'])).toBe(true) })
  it('patrol seeding is idempotent, default cron 15 */6 * * *', async () => {
    expect(DEFAULT_PATROL_CRON).toBe('15 */6 * * *')
    expect(patrolRequest().timing.cron.expression).toBe('15 */6 * * *')
    const schedule: any = { list: vi.fn(async () => ({ items: [] })), create: vi.fn(async () => ({})) }
    expect((await ensurePatrol(schedule)).created).toBe(true)
    schedule.list = vi.fn(async () => ({ items: [{ title: 'Herald autonomous patrol', status: 'active' }] }))
    expect((await ensurePatrol(schedule)).created).toBe(false); expect(schedule.create).toHaveBeenCalledTimes(1)
  })
  it('runningJobs counts running only', () => { expect(runningJobs({ list: () => [{ status: 'running' }, { status: 'done' }] } as any, {} as any)).toBe(1) })
  it('installLifecycle survives a Cordis ctx that throws on non-injected schedule access', async () => {
    // Regression: Cordis throws `cannot get property "schedule" without inject`
    // on plain ctx.schedule access; that throw during apply disposed the ACP
    // profile and broke session/new in the MausBot smoke test.
    const ctx: any = { on: vi.fn(), get: () => { throw new Error('cannot get property "schedule" without inject') }, goals: undefined, agents: undefined, logger: { warn: vi.fn() } }
    Object.defineProperty(ctx, 'schedule', { get() { throw new Error('cannot get property "schedule" without inject') } })
    await expect(installLifecycle(ctx, {})).resolves.toEqual({ patrol: { created: false, reason: 'no-schedule' } })
  })
  it('installLifecycle seeds patrol via dynamic injection when Cordis provides it', async () => {
    const schedule: any = { list: vi.fn(async () => ({ items: [] })), create: vi.fn(async () => ({})) }
    const ctx: any = { on: vi.fn(), get: () => undefined, goals: undefined, agents: undefined, logger: { warn: vi.fn() }, inject: vi.fn((_deps: string[], fn: any) => fn({ schedule })) }
    await installLifecycle(ctx, {})
    await new Promise(r => setTimeout(r, 0))
    expect(ctx.inject).toHaveBeenCalledWith(['schedule'], expect.any(Function))
    expect(schedule.create).toHaveBeenCalledTimes(1)
  })
})
