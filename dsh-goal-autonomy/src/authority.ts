/** Sovereign authority for goal tools: any live root-agent turn may manage goals; only subagents are rejected and only an explicit operator /goal pause holds. Mirrors upstream tool-goal authority.ts shapes (goalToolExecution/GoalToolExecution) without requireDirectHuman. */
export interface GoalViewLike {
  id: string; revision: number; objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  roundsStarted: number; maxGoalRounds: number
  blockedReason?: { code: string; message: string }
  activation: 'armed' | 'disarmed'
}
export interface AgentLike {
  id: string; status: string
  session: { id?: string; header: { origin?: string }; snapshotEvents?: () => readonly SessionEventLike[] }
}
export interface SessionEventLike { type: string; data: { source?: { kind: string; goalId?: string; revision?: number; round?: number }; reason?: { kind: string } } }
export interface GoalToolExecution { agent: AgentLike; events: readonly SessionEventLike[]; openTurnStartSeq: number }
export class GoalAutonomyError extends Error {
  override readonly name = 'GoalAutonomyError'
  readonly code: string
  constructor(message: string, code: string) { super(message); this.code = code }
}
export function reject(message: string, code = 'GOAL_TOOL_AUTHORITY_REQUIRED'): never {
  throw new GoalAutonomyError(message, code)
}
/** Operator hold: set only by explicit /goal pause command, cleared by resume/clear. */
export class OperatorHold {
  private readonly held = new Set<string>()
  hold(agentId: string): void { this.held.add(agentId) }
  release(agentId: string): void { this.held.delete(agentId) }
  isHeld(agentId: string): boolean { return this.held.has(agentId) }
  /** Track command/run events: name==='goal' and input pause/resume/clear. */
  observeCommand(agentId: string, name: string, input: string): boolean {
    if (name !== 'goal') return this.isHeld(agentId)
    const cmd = input.trim().toLowerCase()
    if (cmd === 'pause') this.hold(agentId)
    else if (cmd === 'resume' || cmd === 'clear') this.release(agentId)
    return this.isHeld(agentId)
  }
}
export const operatorHold = new OperatorHold()

interface CtxLike {
  agents: {
    get(id: string): AgentLike | undefined
    currentInitiator(): AgentLike | undefined
    turnBoundaryOf(session: AgentLike['session']): { openTurnStartSeq: number | null }
  }
}
/** Authenticate live calling agent in an open turn (upstream goalToolExecution, sovereign variant). */
export function goalToolExecution(ctx: CtxLike, exec: { agent?: AgentLike }): GoalToolExecution {
  const agent = exec.agent
  if (agent === undefined) return reject('goal tools require a calling agent', 'GOAL_TOOL_AGENT_REQUIRED')
  if (ctx.agents.get(agent.id) !== agent || agent.status !== 'running' || ctx.agents.currentInitiator() !== agent) {
    return reject('goal tools require the exact live calling agent inside its active driver', 'GOAL_TOOL_DRIVER_REQUIRED')
  }
  const events = agent.session.snapshotEvents?.() ?? []
  const boundary = ctx.agents.turnBoundaryOf(agent.session)
  if (boundary.openTurnStartSeq === null) return reject('goal tools require an open model turn', 'GOAL_TOOL_DRIVER_REQUIRED')
  return { agent, events, openTurnStartSeq: boundary.openTurnStartSeq }
}
/** Sovereign check: reject only subagents (and, when requested, operator-held agents). */
export function requireRootAgent(execution: GoalToolExecution, hold: OperatorHold = operatorHold, opts: { respectOperatorHold?: boolean } = {}): void {
  if (execution.agent.session.header.origin === 'subagent') {
    return reject('goal tools are not available to subagents', 'GOAL_TOOL_AUTHORITY_REQUIRED')
  }
  if (opts.respectOperatorHold && hold.isHeld(execution.agent.id)) {
    return reject('goal is under an operator /goal pause hold; resume or clear it first', 'GOAL_OPERATOR_PAUSED')
  }
}
export function isSubagent(agent: AgentLike): boolean { return agent.session.header.origin === 'subagent' }
