import { CREATED_RECORD, createdWorktreeSchema } from '@deepseek-ai/dsh-experimental-worktree'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const fromSchema = z.string().min(1).nullable()
const forgeRecord = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('request'), from: fromSchema }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({
    action: z.literal('created'),
    worktree: z.strictObject({
      path: z.string().min(1),
      branch: z.string().min(1),
      from: fromSchema,
      baseCommit: z.string().min(1),
      repositoryRoot: z.string().min(1),
    }),
  }),
])
const stateSchema = z.object({
  locked: z.boolean(),
  request: z.object({ seq: z.int().nonnegative(), from: fromSchema }).nullable(),
})
export type ForgeRequestState = z.infer<typeof stateSchema>
const closed = { locked: true, request: null }

export const forgeRequestProjection = {
  key: 'jjWorkspaceForgeRequest',
  stateVersion: 1,
  stateSchema,
  init: () => ({ locked: false, request: null }),
  apply(state, event) {
    if (state.locked && state.request === null) return state
    if (event.type === 'step/start') return closed
    if (event.type === 'turn/start') return state.locked ? state : { ...state, locked: true }
    const record = pluginRecordOf(event)
    if (record?.type === CREATED_RECORD) {
      return state.request !== null && createdWorktreeSchema.safeParse(record.data).success
        ? closed
        : state
    }
    if (record?.type !== 'plugin:client-ui-forge/worktree') return state
    const parsed = forgeRecord.safeParse(record.data)
    if (!parsed.success) return state
    if (parsed.data.action === 'created') return state.request === null ? state : closed
    if (state.locked) return state
    if (parsed.data.action === 'cancel')
      return state.request === null ? state : { ...state, request: null }
    return { ...state, request: { seq: record.seq, from: parsed.data.from } }
  },
} satisfies ProjectionDefinition<'jjWorkspaceForgeRequest', ForgeRequestState>
