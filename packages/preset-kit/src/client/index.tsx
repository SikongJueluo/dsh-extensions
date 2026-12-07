import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DshClientContext, SlotRegistration } from '@dsh-extensions/ui'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { PopupSelectSpec, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { ModelSelect } from './model-select.js'
import type { ModelSelectInjected } from './model-select.js'
import { ModelDirectoryResolver, isTransientCatalogFailure } from './model-directory.js'
import type { ModelDirectoryState } from './model-directory.js'
import { en, zh, type ModelKey } from './locales.js'
import { createOverlayTarget } from './overlay-target.js'
import { ModelSectionsRegistry } from './model-sections.js'
import './styles.css'

const NS = 'model'

type PresetSlotRegistration = SlotRegistration & {
  readonly children: {
    readonly 'conversation.input.model.label': {
      readonly kind: 'single'
      readonly scope: 'session'
      readonly inline: true
    }
    readonly 'conversation.input.model.options': {
      readonly kind: 'list'
      readonly scope: 'session'
    }
    readonly 'conversation.input.model.pane': {
      readonly kind: 'keyed'
      readonly scope: 'session'
    }
  }
  readonly inject: (sessionId: SessionBinding['sessionId']) => ModelSelectInjected
}

export const inject = [
  'commandUi',
  'locale',
  'sessions',
  'slots',
  'remote',
  'remote.session',
  'connection',
]

export function apply(ctx: Context & DshClientContext): void {
  ctx.effect(() => {
    const removeZh = ctx.locale.register(NS, 'zh', zh)
    const removeEn = ctx.locale.register(NS, 'en', en)
    return () => {
      removeZh()
      removeEn()
    }
  }, 'dsh-preset-kit: model selection locale')
  const t = ctx.locale.bind(NS)
  ctx.plugin(ModelDirectoryResolver)
  const modelSections = new ModelSectionsRegistry(ctx.logger('dsh-preset-kit'))
  ctx.provide('modelSections', modelSections)
  const overlay = createOverlayTarget()
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-preset-kit.model-menu' },
      overlay.OverlayTargetSlot,
    ),
  )
  ctx.inject(['commandUi', 'modelDirectories'], (scope) => {
    const commandUi = scope.commandUi
    const directories = scope.modelDirectories
    scope.effect(
      () =>
        commandUi.register({
          name: 'model',
          label: () => t('command.label'),
          description: () => t('command.description'),
          available: (session: ClientSessionContext) =>
            scope.sessions.subagentAddress(session.sessionId) === undefined,
          ui: {
            kind: 'popupSelect',
            searchMode: 'fuzzy-label',
            searchLabels: () => ({
              placeholder: t('search.placeholder'),
              empty: t('empty.models'),
              noResults: t('search.empty'),
            }),
            options: async (session: Parameters<PopupSelectSpec['options']>[0]) => {
              if (scope.sessions.subagentAddress(session.sessionId) !== undefined)
                throw new Error('model selection is unavailable for addressed subagent sessions')
              const directory = directories.directoryFor(session.sessionId)
              const state = await directory.load()
              const options = []
              for (const group of state.groups) {
                for (const model of group.models) {
                  options.push({
                    id: `${group.id}/${model.id}`,
                    label: model.name,
                    group: { name: group.id, label: group.name },
                    ...(state.current?.provider === group.id && state.current.model === model.id
                      ? { active: true }
                      : {}),
                  })
                }
              }
              for (const failure of state.failures) {
                options.push({
                  id: `failure/${failure.id}`,
                  label: failure.name,
                  detail: t('option.loadError', { message: failure.message }),
                })
              }
              return options
            },
            onSelect: async (
              option: SelectOption,
              session: Parameters<PopupSelectSpec['onSelect']>[1],
            ) => {
              if (scope.sessions.subagentAddress(session.sessionId) !== undefined)
                throw new Error('model selection is unavailable for addressed subagent sessions')
              const directory = directories.directoryFor(session.sessionId)
              const state = directory.store.getSnapshot()
              const selection = modelSelectionOf(state, option.id)
              if (selection === undefined) {
                throw new Error(
                  'provider catalog entry is no longer available; reopen the model selector',
                )
              }
              await directory.select(selection)
            },
          },
        }),
      'dsh-preset-kit: /model contribution',
    )
  })
  ctx.inject(['slots', 'modelDirectories'], (scope) => {
    const registration: PresetSlotRegistration = {
      name: 'conversation.input.model',
      id: 'dsh-preset-kit',
      locale: NS,
      children: {
        'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
        'conversation.input.model.options': { kind: 'list', scope: 'session' },
        'conversation.input.model.pane': { kind: 'keyed', scope: 'session' },
      },
      inject: (sessionId) => ({
        overlayTarget: overlay.store,
        sessionId,
        modelSections,
        available: scope.sessions.subagentAddress(sessionId) === undefined,
        directory: scope.modelDirectories.directoryFor(sessionId).store,
        load: () => {
          void scope.modelDirectories
            .directoryFor(sessionId)
            .load()
            .catch((error: unknown) => {
              if (isTransientCatalogFailure(error)) return
              ctx.logger('dsh-preset-kit').warn('model directory load failed', {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              })
            })
        },
        select: (selection) =>
          scope.modelDirectories.directoryFor(sessionId).selectEffective(selection),
        resolveText: (value) => ctx.locale.resolveText(value),
      }),
    }
    ctx.slots.inject('conversation.input.model', () =>
      ctx.slots.register(registration, ModelSelect),
    )
  })
}

function modelSelectionOf(state: ModelDirectoryState, id: string) {
  for (const group of state.groups) {
    for (const model of group.models) {
      if (`${group.id}/${model.id}` !== id) continue
      const selected = state.current?.provider === group.id && state.current.model === model.id
      const reasoningEffort = selected
        ? (state.current?.reasoningEffort ?? model.reasoning?.defaultEffort)
        : model.reasoning?.defaultEffort
      return {
        provider: group.id,
        model: model.id,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      }
    }
  }
  return undefined
}

export { ModelSelect }
export type { ModelKey }
export { ModelDirectory, ModelDirectoryResolver } from './model-directory.js'
export type { ModelDirectoryState } from './model-directory.js'
export type { ModelSelectInjected } from './model-select.js'
