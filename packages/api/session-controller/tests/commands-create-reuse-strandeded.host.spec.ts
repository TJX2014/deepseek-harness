/**
 * A cwd-only create must reuse the named blank Session, not mint a new one.
 *
 * `reusable` answers "may this blank, not-yet-started Session be resumed". It
 * must not also answer "is this Session already a Workspace member": a stranded
 * Session is by definition absent from `sessionIds`, so folding membership into
 * `reusable` makes the reuse path refuse it and mint a second Session while the
 * original stays out of the group.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ApiSessionAgentController, type ApiSessionCreated, type ApiSessionCreateRequest } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'

const STRANDED = brandString<SessionId>('session-stranded')

/** A Workspace that does NOT list STRANDED, like a stranded Session's Workspace. */
function strandedWorkspace(): { workspace: Workspace; attached: SessionId[] } {
  const attached: SessionId[] = []
  const workspace = {
    id: 'workspace-1' as WorkspaceId,
    path: '/workspace',
    get sessionIds() { return attached },
    attachSession: (sessionId: SessionId) => {
      attached.push(sessionId)
      return Promise.resolve()
    },
  } as unknown as Workspace
  return { workspace, attached }
}

async function setup() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})

  const { workspace, attached } = strandedWorkspace()
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [workspace],
    resolveByPath: () => Promise.resolve(workspace),
    archivedSessionIds: [],
  } as never)

  // A blank Session persisted at the Workspace directory, absent from sessionIds.
  const blank = await ctx.agentLoop.create(STRANDED, { provider: 'mock', model: 'mock' }, { cwd: '/workspace' })

  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'composeAgent').mockImplementation(() => Promise.resolve({ setup: () => {} }))
  const reusable: boolean[] = []
  const real = agents.createSession.bind(agents)
  vi.spyOn(agents, 'createSession').mockImplementation(
    async (request: ApiSessionCreateRequest): Promise<ApiSessionCreated> => {
      if (request.sessionId !== undefined) reusable.push(request.reusable(request.sessionId))
      return await real(request)
    },
  )

  const controller = new SessionCommandController(ctx, agents, '/default-workspace')
  return { ctx, controller, blank, attached, reusable }
}

describe('cwd-only create of an existing blank Session', () => {
  it('asks for reuse and returns the named Session', async () => {
    const { controller, blank, attached, reusable } = await setup()

    const created = await controller.create({ sessionId: STRANDED, cwd: '/workspace' })

    expect(blank.id).toBe(STRANDED)
    // A blank Session absent from sessionIds is still reusable.
    expect(reusable).toEqual([true])
    expect(created.sessionId).toBe(STRANDED)
    expect(attached).toEqual([STRANDED])
  })
})
