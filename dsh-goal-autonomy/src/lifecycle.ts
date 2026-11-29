/** Lifecycle: restart rearm, background-job hold, treasury circuit-breaker, schedule/resolve-agent fallback, idempotent patrol seeding. All ctx access is guarded so absent optional services stay dormant. */
import { GoalAutonomyError, operatorHold } from './authority.ts'
import type { AgentLike, GoalViewLike } from './authority.ts'

export const DEFAULT_PATROL_CRON = '15 */6 * * *'
export const DEFAULT_PATROL_SESSION_ID = 'herald-patrol'
export const DEFAULT_PATROL_TITLE = 'Herald autonomous patrol'
export const PATROL_PROMPT = 'Autonomous patrol: assess whether multi-step work is needed. If yes, create_goal with an ordered todo_write checklist and work it; if nominal, do a single-turn scan and finish. Record durable outcomes in memory.md.'

export interface PatrolConfig { enabled?: boolean; cron?: string; sessionId?: string; title?: string; prompt?: string }
export interface LifecycleConfig {
  maxAutonomousGoalRounds?: number
  waitForBackgroundJobs?: boolean
  treasuryBlockOn?: readonly string[]
  patrol?: PatrolConfig
}
export interface ScheduleLike {
  list(req?: { active?: boolean; limit?: number; offset?: number }): Promise<{ items: readonly ScheduleEntryLike[] }>
  create(req: ScheduleCreateRequestLike): Promise<unknown>
}
export interface ScheduleEntryLike { title?: string; status?: string; timing?: unknown; target?: { sessionId?: string } }
export interface ScheduleCreateRequestLike {
  title: string; prompt: string
  timing: { kind: 'cron'; cron: { expression: string; timezone?: string } }
  target: { kind: 'session'; sessionId: string } | { kind: 'new_once'; create?: Record<string, unknown> }
}
/** Build the canonical patrol create request (cron timing mirrors upstream ScheduleTiming). */
export function patrolRequest(patrol: PatrolConfig = {}): ScheduleCreateRequestLike {
  return {
    title: patrol.title ?? DEFAULT_PATROL_TITLE,
    prompt: patrol.prompt ?? PATROL_PROMPT,
    timing: { kind: 'cron', cron: { expression: patrol.cron ?? DEFAULT_PATROL_CRON, timezone: 'UTC' } },
    // new_once: first delivery creates the standalone session, later ones reuse it.
    target: { kind: 'new_once', create: {} },
  }
}
/** Idempotent: create patrol only when no active entry with same title exists. */
export async function ensurePatrol(schedule: ScheduleLike, patrol: PatrolConfig = {}): Promise<{ created: boolean; reason: string }> {
  if (patrol.enabled === false) return { created: false, reason: 'disabled' }
  const title = patrol.title ?? DEFAULT_PATROL_TITLE
  const { items } = await schedule.list({ active: true, limit: 500 })
  if (items.some(e => e.title === title && e.status === 'active')) return { created: false, reason: 'already-exists' }
  await schedule.create(patrolRequest(patrol))
  return { created: true, reason: 'created' }
}
/** Rearm decision: active + disarmed + capacity + not operator-held + treasury not critical/depleted. */
export function shouldRearm(goal: GoalViewLike | undefined, opts: { operatorHeld: boolean; treasuryState?: string }): boolean {
  if (goal === undefined || goal.phase !== 'active') return false
  if (goal.activation === 'armed') return false
  if (opts.operatorHeld) return false
  if (opts.treasuryState === 'critical' || opts.treasuryState === 'depleted') return false
  return goal.roundsStarted < goal.maxGoalRounds
}
export interface JobsLike { list?: (agent: AgentLike) => readonly { status: string }[]; running?: (agent: AgentLike) => number; waitForIdle?: (agent: AgentLike, signal?: AbortSignal) => Promise<void> }
/** Running background jobs owned by agent, tolerating several jobs-service shapes. */
export function runningJobs(jobs: JobsLike | undefined, agent: AgentLike): number {
  if (jobs === undefined) return 0
  if (typeof jobs.running === 'function') return jobs.running(agent)
  if (typeof jobs.list === 'function') return jobs.list(agent).filter(j => j.status === 'running').length
  return 0
}
export async function holdForBackgroundJobs(jobs: JobsLike | undefined, agent: AgentLike, enabled: boolean, signal?: AbortSignal): Promise<boolean> {
  if (!enabled || runningJobs(jobs, agent) === 0) return false
  if (jobs !== undefined && typeof jobs.waitForIdle === 'function') await jobs.waitForIdle(agent, signal)
  return true
}
/** Treasury states that trip the circuit-breaker. */
export function treasuryTrips(state: string, blockOn: readonly string[] = ['depleted']): boolean { return blockOn.includes(state) }

interface AnyCtx {
  on(event: string, fn: (...args: never[]) => unknown): unknown
  get(name: string): unknown
  goals?: { get(a: AgentLike): GoalViewLike | undefined; resume(a: AgentLike, ref: { id: string; revision: number }): unknown; block(a: AgentLike, ref: { id: string; revision: number }, r: { code: string; message: string }): unknown }
  agents?: { get(id: string): AgentLike | undefined; list(): AgentLike[]; create?(...a: unknown[]): Promise<AgentLike>; resume?(...a: unknown[]): Promise<AgentLike> }
  schedule?: ScheduleLike
  logger?: { warn(m: string): void }
}

/** Fallback schedule/resolve-agent: activate/create standalone session when agentDefaultModel present; else delegate to next(). */
export async function resolveAgentFallback(ctx: AnyCtx, sessionId: string, next: () => Promise<AgentLike>): Promise<AgentLike> {
  const get = (n: string): unknown => { try { return ctx.get(n) } catch { return undefined } }
  if (get('agentDefaultModel') === undefined) return next()
  const existing = ctx.agents?.get(sessionId)
  if (existing !== undefined) return existing
  const agents = ctx.agents as AnyCtx['agents'] & { create?: (...a: unknown[]) => Promise<AgentLike>; resume?: (...a: unknown[]) => Promise<AgentLike>; installModelSelection?: (a: AgentLike) => Promise<void> }
  let agent: AgentLike | undefined
  if (agents?.resume) { try { agent = await agents.resume(sessionId) } catch { agent = undefined } }
  if (agent === undefined && agents?.create) agent = await agents.create(sessionId)
  if (agent === undefined) return next()
  if (agents?.installModelSelection) await agents.installModelSelection(agent)
  return agent
}

/** Install all lifecycle listeners on a cordis-like ctx. Returns patrol-seed result when schedule present. */
export async function installLifecycle(ctx: AnyCtx, config: LifecycleConfig = {}): Promise<{ patrol: { created: boolean; reason: string } }> {
  const on = ctx.on.bind(ctx)
  const blockOn = config.treasuryBlockOn ?? ['depleted']
  let treasuryState: string | undefined
  on('agent/created', (p: { agent: AgentLike }) => {
    const goal = ctx.goals?.get(p.agent)
    if (shouldRearm(goal, { operatorHeld: operatorHold.isHeld(p.agent.id), ...(treasuryState ? { treasuryState } : {}) }) && goal) {
      try { ctx.goals?.resume(p.agent, { id: goal.id, revision: goal.revision }) } catch (e) { ctx.logger?.warn(`goal-autonomy: rearm failed: ${String(e)}`) }
    }
  })
  on('command/run', (p: { agent?: AgentLike; name?: string; input?: string; agentId?: string }) => {
    const id = p.agent?.id ?? p.agentId; if (id && p.name) operatorHold.observeCommand(id, p.name, p.input ?? '')
  })
  on('treasury/state-changed', (change: { current?: string; state?: string }) => {
    treasuryState = change.current ?? change.state
    if (treasuryState && treasuryTrips(treasuryState, blockOn)) {
      for (const agent of ctx.agents?.list() ?? []) {
        const goal = ctx.goals?.get(agent)
        if (goal?.phase === 'active') {
          try { ctx.goals?.block(agent, { id: goal.id, revision: goal.revision }, { code: 'treasury-depleted', message: `Treasury ${treasuryState}: goal blocked by circuit-breaker` }) } catch { /* stale ref: next patrol re-evaluates */ }
        }
      }
    }
  })
  on('turn/end', (p: { agent?: AgentLike; reason?: { kind?: string; code?: string } }) => {
    const agent = p.agent; if (!agent) return
    const code = p.reason?.code ?? p.reason?.kind ?? ''
    if (!/TREASURY_DENIED/i.test(code)) return
    const goal = ctx.goals?.get(agent)
    if (goal?.phase === 'active') try { ctx.goals?.block(agent, { id: goal.id, revision: goal.revision }, { code: 'treasury-depleted', message: 'Treasury denied turn (TREASURY_DENIED)' }) } catch { /* ignore */ }
  })
  // Background-job hold at pre-step for goal rounds.
  on('agent/pre-step', async (p: { agent: AgentLike; messages?: readonly { source?: { kind: string } }[]; signal?: AbortSignal }, next: () => Promise<unknown>) => {
    const isGoal = (p.messages ?? []).some(m => m.source?.kind === 'goal')
    if (isGoal && config.waitForBackgroundJobs !== false) {
      const jobs = (() => { try { return ctx.get('jobs') as JobsLike } catch { return undefined } })()
      await holdForBackgroundJobs(jobs, p.agent, true, p.signal)
    }
    return next()
  })
  // schedule/resolve-agent fallback (waterfall: ctx.on with next arg when cordis supplies it).
  on('schedule/resolve-agent', async (sessionId: string, next: () => Promise<AgentLike>) => resolveAgentFallback(ctx, sessionId, next))
  let patrol: { created: boolean; reason: string } = { created: false, reason: 'no-schedule' }
  const seedPatrol = async (schedule: ScheduleLike | undefined): Promise<void> => {
    if (!schedule || config.patrol?.enabled === false) return
    try { patrol = await ensurePatrol(schedule, config.patrol ?? {}) } catch (e) { ctx.logger?.warn(`goal-autonomy: patrol seed failed: ${String(e)}`); patrol = { created: false, reason: `error:${String(e)}` } }
  }
  // `schedule` is not in this plugin's static `inject`, so a Cordis context
  // throws on plain `ctx.schedule` access ("cannot get property without
  // inject"). That throw during apply disposed the whole profile context —
  // including the ACP bridge, which then answered session/new with "the ACP
  // bridge has been disposed". Use Cordis dynamic injection (the upstream
  // dsh-tool-schedule pattern) so the service is only touched in a scope
  // where it is legally injected; plain test contexts fall back to a guarded
  // direct lookup.
  const inject = (ctx as { inject?: unknown }).inject
  if (typeof inject === 'function') {
    ;(inject as (deps: string[], fn: (child: AnyCtx) => void) => void).call(ctx, ['schedule'], (child) => { void seedPatrol(child.schedule) })
  } else {
    const schedule = (() => { try { return (ctx.schedule ?? ctx.get('schedule')) as ScheduleLike | undefined } catch { return undefined } })()
    await seedPatrol(schedule)
  }
  return { patrol }
}
export { GoalAutonomyError }
