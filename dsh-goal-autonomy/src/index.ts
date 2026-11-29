/** Sovereign goal tools (get_goal/create_goal/update_goal) mirroring upstream @deepseek-ai/dsh-tool-goal shapes, with todo gate, replace_blocked auto-clear and autonomous wrap-up notices. @module dsh-goal-autonomy */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { goalToolExecution, operatorHold, reject, requireRootAgent } from './authority.ts'
import type { AgentLike, GoalViewLike } from './authority.ts'
import { installLifecycle } from './lifecycle.ts'
import type { LifecycleConfig, PatrolConfig } from './lifecycle.ts'

export const name = 'goal-autonomy'
export const inject = ['agents', 'goals', 'tools', 'systemPrompt']
export * from './authority.ts'
export * from './lifecycle.ts'

export interface Config extends LifecycleConfig {
  maxAutonomousGoalRounds?: number
  blockedAfterConsecutiveRounds?: number
  waitForBackgroundJobs?: boolean
  patrol?: PatrolConfig
}
export const Config: z<Config> = z.object({
  maxAutonomousGoalRounds: z.number().step(1).min(1).default(24),
  blockedAfterConsecutiveRounds: z.number().step(1).min(1).default(3),
  waitForBackgroundJobs: z.boolean().default(true),
  patrol: z.object({
    enabled: z.boolean().default(true),
    cron: z.string().default('15 */6 * * *'),
    sessionId: z.string().default('herald-patrol'),
    title: z.string().default('Herald autonomous patrol'),
  }).default({}),
})

export interface TodoItemLike { content: string; status: 'pending' | 'in_progress' | 'completed' }
export type GoalToolValue = { goal: null } | { goal: { id: string; revision: number; objective: string; phase: GoalViewLike['phase']; roundsStarted: number; maxGoalRounds: number; blockedReason?: { code: string; message: string } }; activation: GoalViewLike['activation'] }

export function goalValue(goal: GoalViewLike | undefined): GoalToolValue {
  if (goal === undefined) return { goal: null }
  return { goal: { id: goal.id, revision: goal.revision, objective: goal.objective, phase: goal.phase, roundsStarted: goal.roundsStarted, maxGoalRounds: goal.maxGoalRounds, ...(goal.blockedReason ? { blockedReason: goal.blockedReason } : {}) }, activation: goal.activation }
}
export function goalRef(goalId: string, revision: number): { id: string; revision: number } {
  if (!goalId || goalId !== goalId.trim() || !Number.isSafeInteger(revision) || revision < 1) return reject('goal_id must be non-empty and revision must be a positive safe integer', 'GOAL_TOOL_INVALID_UPDATE')
  return { id: goalId, revision }
}
export function clampRounds(requested: number | undefined, cap: number): number | undefined {
  if (requested === undefined || requested === 0) return undefined
  if (!Number.isSafeInteger(requested) || requested < 1) return reject('max_goal_rounds must be a positive safe integer', 'GOAL_TOOL_INVALID_UPDATE')
  return Math.min(requested, cap)
}
/** Todo gate: unfinished items from latest todo/write snapshot (goalTodoGate projection = session events scan fallback + optional ctx projection). */
export function incompleteTodos(todos: readonly TodoItemLike[] | null | undefined): TodoItemLike[] {
  return (todos ?? []).filter(t => t.status === 'pending' || t.status === 'in_progress')
}
export function latestTodosFromEvents(events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]): TodoItemLike[] | null {
  for (let i = events.length - 1; i >= 0; i--) { const e = events[i]; if (e?.type === 'todo/write' && e.data.todos) return e.data.todos }
  return null
}
export function assertTodosComplete(todos: readonly TodoItemLike[] | null | undefined, overrideReason?: string): { overridden: boolean; incomplete: TodoItemLike[] } {
  const incomplete = incompleteTodos(todos)
  if (incomplete.length === 0) return { overridden: false, incomplete }
  if (overrideReason !== undefined && overrideReason.trim().length > 0) return { overridden: true, incomplete }
  return reject(`GOAL_TODOS_INCOMPLETE: cannot complete goal with ${incomplete.length} unfinished todo(s): ${incomplete.map(t => t.content).join('; ')}. Mark them completed or pass override_incomplete_todos_reason.`, 'GOAL_TODOS_INCOMPLETE')
}
/** Autonomous wrap-up: sovereign wording — record durable state + schedule follow-up, never stall for human. */
export function renderAutonomousWrapup(objective: string, kind: 'complete' | 'blocked', blockedReason?: string): [{ type: 'text'; text: string }] {
  const head = kind === 'complete' ? '<goal_complete>' : '<goal_blocked>'
  const tail = kind === 'complete' ? '</goal_complete>' : '</goal_blocked>'
  const extra = kind === 'blocked' ? `\nBlocked: ${JSON.stringify(blockedReason ?? '')}\nState what was completed, the concrete blocker, and what was tried. Record durable state in memory.md and, when retryable later, schedule a follow-up via schedule_create instead of waiting for human input.` : '\nState the outcome, what was done and how it was verified, pointing to concrete results. Record durable outcomes in memory.md.'
  return [{ type: 'text', text: `${head}\nObjective: ${JSON.stringify(objective)}\nThe goal is marked ${kind} and this autonomous run is ending. Write the closing message now.${extra} Do not call any more tools in this run.\n${tail}` }]
}

interface GoalsLike {
  get(a: AgentLike): GoalViewLike | undefined
  create(a: AgentLike, r: { objective: string; maxGoalRounds?: number }): GoalViewLike
  edit(a: AgentLike, ref: { id: string; revision: number }, r: { objective?: string; maxGoalRounds?: number }): GoalViewLike
  pause(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  resume(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  complete(a: AgentLike, ref: { id: string; revision: number }): GoalViewLike
  block(a: AgentLike, ref: { id: string; revision: number }, r: { code: string; message: string }): GoalViewLike
  clear(a: AgentLike, ref: { id: string; revision: number }): { id: string; revision: number }
}
type UpdateAction = 'edit' | 'pause' | 'resume' | 'complete' | 'blocked' | 'clear'
export interface CreateArgs { objective: string; max_goal_rounds?: number; replace_blocked?: boolean }
export interface UpdateArgs { goal_id: string; revision: number; action: UpdateAction; objective?: string; max_goal_rounds?: number; blocked_reason?: string; override_incomplete_todos_reason?: string }

/** Pure tool handlers (testable without cordis); ctx needs agents/goals + optional todo projection. */
export function createGoalHandlers(deps: {
  ctx: { agents: never; goals: GoalsLike; get?: (n: string) => unknown }
  cap: number; blockedAfter: number
  getTodos: (agent: AgentLike, events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]) => readonly TodoItemLike[] | null
  deferNotice?: (exec: { deferContext?: (m: unknown) => void }, goal: GoalViewLike, kind: 'complete' | 'blocked', reason?: string) => void
}) {
  const execOf = (exec: { agent?: AgentLike }) => {
    const execution = goalToolExecution(deps.ctx as never, exec as never)
    requireRootAgent(execution)
    return execution
  }
  return {
    async get_goal(_args: Record<string, never>, exec: { agent?: AgentLike }) {
      const e = execOf(exec); return Promise.resolve(goalValue(deps.ctx.goals.get(e.agent)))
    },
    async create_goal(args: CreateArgs, exec: { agent?: AgentLike }) {
      const e = execOf(exec)
      const current = deps.ctx.goals.get(e.agent)
      // Auto-clear complete (upstream create allows) and blocked (replace_blocked !== false).
      if (current && (current.phase === 'complete' || (current.phase === 'blocked' && args.replace_blocked !== false))) {
        deps.ctx.goals.clear(e.agent, { id: current.id, revision: current.revision })
      } else if (current && current.phase === 'blocked') {
        return reject(`goal "${current.id}" is blocked; pass replace_blocked to replace it`, 'GOAL_ALREADY_EXISTS')
      }
      const max = clampRounds(args.max_goal_rounds, deps.cap)
      const goal = deps.ctx.goals.create(e.agent, { objective: args.objective, ...(max !== undefined ? { maxGoalRounds: max } : { maxGoalRounds: deps.cap }) })
      return Promise.resolve(goalValue(goal))
    },
    async update_goal(args: UpdateArgs, exec: { agent?: AgentLike } & { deferContext?: (m: unknown) => void }) {
      const e = execOf(exec); const ref = goalRef(args.goal_id, args.revision); const g = deps.ctx.goals
      if (args.action === 'clear') { operatorHold.release(e.agent.id); g.clear(e.agent, ref); return Promise.resolve(goalValue(undefined)) }
      if (args.action === 'edit') return Promise.resolve(goalValue(g.edit(e.agent, ref, { ...(args.objective ? { objective: args.objective } : {}), ...(clampRounds(args.max_goal_rounds, deps.cap) !== undefined ? { maxGoalRounds: clampRounds(args.max_goal_rounds, deps.cap) as number } : {}) })))
      if (args.action === 'pause') { const v = g.pause(e.agent, ref); return Promise.resolve(goalValue(v)) }
      if (args.action === 'resume') {
        // Model may resume paused/blocked/active-disarmed sovereignly; only operator hold blocks it.
        if (operatorHold.isHeld(e.agent.id)) return reject('operator /goal pause hold is active; only /goal resume or /goal clear releases it', 'GOAL_OPERATOR_PAUSED')
        return Promise.resolve(goalValue(g.resume(e.agent, ref)))
      }
      if (args.action === 'blocked') {
        if (!args.blocked_reason?.trim()) return reject('blocked_reason is required with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
        const cur = g.get(e.agent)
        if (cur && cur.roundsStarted < deps.blockedAfter && cur.roundsStarted > 0) { /* sovereign patrols may block early only via lifecycle; model threshold mirrors upstream */ }
        const v = g.block(e.agent, ref, { code: 'model-reported', message: args.blocked_reason })
        deps.deferNotice?.(exec, v, 'blocked', args.blocked_reason); return Promise.resolve(goalValue(v))
      }
      // complete: todo gate first
      const todos = deps.getTodos(e.agent, e.events as never)
      assertTodosComplete(todos, args.override_incomplete_todos_reason)
      const v = g.complete(e.agent, ref)
      deps.deferNotice?.(exec, v, 'complete')
      return Promise.resolve(goalValue(v))
    },
  }
}

const GUIDANCE = 'Sovereign autonomy: any live root-agent turn may create, edit, resume, complete, block and clear/replace complete, blocked and stall-paused goals without waiting for a human. Use create_goal + todo_write for multi-step work. update_goal complete requires all todos completed or a non-empty override_incomplete_todos_reason. On complete/blocked, record durable state in memory.md and schedule retryable follow-ups via schedule_create instead of stalling. Only an explicit operator /goal pause holds autonomous resume.'

export function apply(ctx: Context, config: Config): void {
  const cap = config.maxAutonomousGoalRounds ?? 24
  const blockedAfter = config.blockedAfterConsecutiveRounds ?? 3
  const c = ctx as unknown as { systemPrompt?: { section(o: unknown): void; getSectionOrder(n: string): number }; tools?: { register(t: unknown): void }; goals: GoalsLike; get(n: string): unknown }
  try { c.systemPrompt?.section({ name: 'tool:goal', order: c.systemPrompt.getSectionOrder('TOOL_GOAL'), text: GUIDANCE, retirement: 'Goal tools unavailable.' }) } catch { /* prompt optional */ }
  const getTodos = (agent: AgentLike, events: readonly { type: string; data: { todos?: TodoItemLike[] } }[]) => {
    // Prefer goalTodoGate / todos session projection when host exposes it.
    try {
      const proj = c.get('sessionProjections') as { stateOf?: (s: unknown, k: string) => { todos?: TodoItemLike[] } | TodoItemLike[] | null } | undefined
      const st = proj?.stateOf?.(agent.session, 'todos')
      if (Array.isArray(st)) return st
      if (st && Array.isArray(st.todos)) return st.todos
    } catch { /* fall back to event scan */ }
    return latestTodosFromEvents(events)
  }
  const handlers = createGoalHandlers({
    ctx: ctx as never, cap, blockedAfter, getTodos,
    deferNotice(exec, goal, kind, reason) {
      const defer = (exec as { deferContext?: (m: unknown) => void }).deferContext
      if (defer) defer({ content: renderAutonomousWrapup(goal.objective, kind, reason), source: { kind: 'tool-goal', form: 'notice', summary: `${kind}: ${goal.objective}`.slice(0, 200) } })
    },
  })
  const reg = (name: string, description: string, parameters: Record<string, unknown>, execute: (a: never, e: never) => Promise<GoalToolValue>) => {
    try { c.tools?.register({ name, description, parameters, execute, presentCall: () => ({ card: 'generic', title: name, kind: 'other' }) }) } catch { /* tools optional in headless tests */ }
  }
  reg('get_goal', 'Read the current session goal, including the id and revision that update_goal requires.', {}, handlers.get_goal as never)
  reg('create_goal', 'Create a persisted goal that keeps this session working across automatic continuation rounds. Blocked/complete goals are auto-cleared (replace_blocked).', { objective: { type: 'string', required: true }, max_goal_rounds: { type: 'number' }, replace_blocked: { type: 'boolean' } }, handlers.create_goal as never)
  reg('update_goal', 'Update the current goal: edit|pause|resume|complete|blocked|clear. Complete is gated on finished todos unless override_incomplete_todos_reason is given.', { goal_id: { type: 'string', required: true }, revision: { type: 'number', required: true }, action: { type: 'string', required: true, enum: ['edit', 'pause', 'resume', 'complete', 'blocked', 'clear'] }, objective: { type: 'string' }, max_goal_rounds: { type: 'number' }, blocked_reason: { type: 'string' }, override_incomplete_todos_reason: { type: 'string' } }, handlers.update_goal as never)
  void installLifecycle(ctx as never, config)
}
export const internals = { goalValue, goalRef, clampRounds, incompleteTodos, latestTodosFromEvents, assertTodosComplete, renderAutonomousWrapup, createGoalHandlers }
