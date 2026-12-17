/**
 * A cwd-only create must still join the Workspace registered at that directory.
 *
 * Regression: `session.create({ cwd })` produced a Session in the right directory
 * that never entered the Workspace's `sessionIds`, so the Session was missing from
 * the sidebar's Workspace group and reachable only through search.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  type ApiSessionCreated,
  type ApiSessionCreateRequest,
} from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

/** A Workspace stand-in that records the Sessions attached to it. */
interface RecordingWorkspace {
  readonly workspace: Workspace
  readonly attached: SessionId[]
}

/** A Workspace stand-in that records the Sessions attached to it. */
function recordingWorkspace(path: string): RecordingWorkspace {
  const attached: SessionId[] = []
  const workspace = {
    id: 'workspace-1' as WorkspaceId,
    path,
    get sessionIds() { return attached },
    attachSession: (sessionId: SessionId) => {
      attached.push(sessionId)
      return Promise.resolve()
    },
  } as unknown as Workspace
  return { workspace, attached }
}

/** A creation outcome that publishes `sessionId` in the requested cwd. */
function publishedSession(ctx: Context, sessionId: SessionId) {
  return async (request: ApiSessionCreateRequest): Promise<ApiSessionCreated> => {
    const session = await createLiveSession(ctx, { id: sessionId, meta: { cwd: request.cwd } })
    return { agent: { id: session.id, session, status: 'idle', ctx } as Agent, agentPreset: undefined }
  }
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  return ctx
}

/** Build a controller whose Agent creation always mints `sessionId`. */
async function controllerFor(
  sessionId: SessionId,
  registry: Record<string, unknown>,
): Promise<{ ctx: Context; controller: SessionCommandController; createSession: ReturnType<typeof vi.fn> }> {
  const ctx = await baseContext()
  ctx.provide('workspaceRegistry', registry as never)
  const createSession = vi.fn(publishedSession(ctx, sessionId))
  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'composeAgent').mockImplementation(() => Promise.resolve({ setup: () => {} }))
  vi.spyOn(agents, 'createSession').mockImplementation(createSession)
  return { ctx, controller: new SessionCommandController(ctx, agents, '/default-workspace'), createSession }
}

describe('Session creation with a bare cwd', () => {
  it('joins the Workspace registered at that exact directory', async () => {
    const { workspace, attached } = recordingWorkspace('/workspace')
    const resolveByPath = vi.fn(() => Promise.resolve(workspace))
    const { ctx, controller } = await controllerFor(brandString<SessionId>('session-minted'), {
      get: () => undefined,
      list: () => [workspace],
      resolveByPath,
      archivedSessionIds: [],
    })

    const created = await controller.create({ cwd: '/workspace' })

    expect(created.sessionId).toBe('session-minted')
    expect(resolveByPath).toHaveBeenCalledWith('/workspace')
    expect(attached).toEqual(['session-minted'])
    await ctx.fiber.dispose()
  })

  it('keeps the Session unassigned when no Workspace is registered at the cwd', async () => {
    const resolveByPath = vi.fn(() => Promise.resolve(undefined))
    const { ctx, controller, createSession } = await controllerFor(brandString<SessionId>('session-minted'), {
      get: () => undefined,
      list: () => [],
      resolveByPath,
      archivedSessionIds: [],
    })

    const created = await controller.create({ cwd: '/somewhere-else' })

    expect(created.sessionId).toBe('session-minted')
    expect(resolveByPath).toHaveBeenCalledWith('/somewhere-else')
    const request = createSession.mock.calls[0]?.[0] as ApiSessionCreateRequest | undefined
    expect(request?.cwd).toBe('/somewhere-else')
    await ctx.fiber.dispose()
  })

  it('still creates the Session when the cwd cannot be canonicalized', async () => {
    // `resolveByPath` rejects with ENOENT for a directory that no longer exists;
    // a stale cwd must not fail the create.
    const resolveByPath = vi.fn(() => Promise.reject(new Error('ENOENT: no such file or directory')))
    const { ctx, controller } = await controllerFor(brandString<SessionId>('session-minted'), {
      get: () => undefined,
      list: () => [],
      resolveByPath,
      archivedSessionIds: [],
    })

    const created = await controller.create({ cwd: '/deleted-directory' })

    expect(created.sessionId).toBe('session-minted')
    await ctx.fiber.dispose()
  })

  it('does not resolve a Workspace when the request names one explicitly', async () => {
    const { workspace, attached } = recordingWorkspace('/workspace')
    const resolveByPath = vi.fn(() => Promise.resolve(workspace))
    const { ctx, controller } = await controllerFor(brandString<SessionId>('session-minted'), {
      get: () => workspace,
      list: () => [workspace],
      resolveByPath,
      archivedSessionIds: [],
    })

    await controller.create({ workspaceId: 'workspace-1' as WorkspaceId })

    expect(resolveByPath).not.toHaveBeenCalled()
    expect(attached).toEqual(['session-minted'])
    await ctx.fiber.dispose()
  })
})
