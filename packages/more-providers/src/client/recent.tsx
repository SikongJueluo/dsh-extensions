import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Dialog, Root, Spinner } from '@dsh-extensions/ui'
import {
  createRecentDialogController,
  type RecentDialogController,
  type RecentDialogRequest,
  type RecentModelChoice,
} from './recent-models'
import {
  observeRecentModelAccess,
  type RecentAccessLease,
  type RecentGlobalAccess,
  type RecentModelAccess,
  type RecentSessionAccess,
} from './recent-access'
import { createRecentServices, type RecentServices } from './recent-services'
import { createRecentModelSection } from './recent-section.js'
import type { MoreProvidersClientContext } from './context.js'

const LOCALE_NS = 'more-providers-recent-models'

type Translate = (key: string, params?: Record<string, unknown>) => string

const en: Record<string, string> = {
  entry: 'Recent models',
  title: 'Recent models',
  description: 'Choose a model. Its current default thinking strength will be used.',
  close: 'Close recent models',
  loading: 'Loading recent models…',
  loadFailed: 'Could not load recent models: {detail}',
  empty: 'No recent models are currently available.',
  refresh: 'Refresh models',
  refreshFailed: 'Could not refresh recent models: {detail}',
  retry: 'Retry',
  selecting: 'Selecting…',
  selectFailed: 'Could not select this model: {detail}',
  noLongerAvailable: 'This model is no longer available. Refresh recent models to try again.',
  defaultEffort: 'Default: {effort}',
}

const zh: Record<string, string> = {
  entry: '最近使用',
  title: '最近使用的模型',
  description: '选择模型时会使用它当前的默认思考强度。',
  close: '关闭最近模型',
  loading: '正在读取最近模型…',
  loadFailed: '无法读取最近模型：{detail}',
  empty: '最近使用的模型目前都不可用。',
  refresh: '刷新模型',
  refreshFailed: '无法刷新最近模型：{detail}',
  retry: '重试',
  selecting: '正在切换…',
  selectFailed: '无法选择此模型：{detail}',
  noLongerAvailable: '此模型已不可用。请刷新最近模型列表后重试。',
  defaultEffort: '默认：{effort}',
}

declare module '@dsh-extensions/ui' {
  interface DshClientServices {
    readonly remoteAccess?: RecentGlobalAccess
    readonly uiSession?: RecentSessionAccess
  }
}

interface RecentSharedProps {
  controller: RecentDialogController
  services: RecentServices
  t: Translate
}

interface RecentMenuProps extends RecentSharedProps {
  sessionId: string
  locked: boolean
  inlineModelSections?: boolean
  dismiss: () => void
  reportFailure: (message: string) => void
  access: RecentModelAccess
}

interface RecentMenuSessionProps extends RecentMenuProps {
  lease: RecentAccessLease
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function MenuRecentModels(props: RecentMenuProps) {
  if (props.inlineModelSections === true) return null
  return <MenuRecentEntry {...props} />
}

function MenuRecentEntry(props: RecentMenuProps) {
  const lease = useSyncExternalStore(
    props.access.subscribe,
    props.access.getSnapshot,
    props.access.getSnapshot,
  )
  if (lease === null) return null
  return (
    <RecentMenuSession key={`${props.sessionId}:${String(lease.id)}`} {...props} lease={lease} />
  )
}

function RecentMenuSession({
  sessionId,
  locked,
  dismiss,
  reportFailure,
  controller,
  services,
  t,
  lease,
}: RecentMenuSessionProps) {
  const [models, setModels] = useState<readonly RecentModelChoice[] | null>(null)
  const [opening, setOpening] = useState(false)
  const openAbort = useRef<AbortController | null>(null)
  const reportFailureRef = useRef(reportFailure)

  useEffect(() => {
    reportFailureRef.current = reportFailure
  }, [reportFailure])

  useEffect(() => {
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, lease.signal])
    void (async () => {
      try {
        const next = await services.load(sessionId, signal)
        if (!signal.aborted) setModels(next)
      } catch (error: unknown) {
        if (!signal.aborted) {
          setModels([])
          reportFailureRef.current(t('loadFailed', { detail: errorText(error) }))
        }
      }
    })()
    return () => {
      abort.abort()
      openAbort.current?.abort()
    }
  }, [lease, services, t, sessionId])

  const open = (): void => {
    if (opening || locked || lease.signal.aborted) return
    setOpening(true)
    const abort = new AbortController()
    openAbort.current = abort
    const signal = AbortSignal.any([abort.signal, lease.signal])
    void (async () => {
      try {
        const next = await services.load(sessionId, signal)
        if (signal.aborted) return
        setModels(next)
        if (next.length === 0) return
        controller.open({
          sessionId,
          signal: lease.signal,
          models: next,
          refreshFailure: undefined,
        })
        dismiss()
      } catch (error: unknown) {
        if (!signal.aborted) {
          reportFailure(t('loadFailed', { detail: errorText(error) }))
        }
      } finally {
        if (!signal.aborted) setOpening(false)
        if (openAbort.current === abort) openAbort.current = null
      }
    })()
  }

  if (models === null || models.length === 0) return null

  return (
    <Root>
      <button
        aria-haspopup="dialog"
        className="dshx:flex dshx:min-h-9 dshx:w-full dshx:items-center dshx:justify-between dshx:gap-3 dshx:rounded-control dshx:px-3 dshx:text-left dshx:text-xs dshx:text-fg dshx:hover:bg-surface-2 dshx:focus-visible:outline-2 dshx:focus-visible:outline-brand dshx:disabled:opacity-50 dshx:pointer-coarse:min-h-11"
        disabled={locked || opening}
        onClick={open}
        role="menuitem"
        type="button"
      >
        <span>{opening ? t('loading') : t('entry')}</span>
        {opening ? <Spinner className="dshx:size-3.5 dshx:text-fg-muted" /> : null}
      </button>
    </Root>
  )
}

interface RecentDialogSessionProps extends RecentSharedProps {
  request: RecentDialogRequest
}

function RecentDialogSession({ controller, services, t, request }: RecentDialogSessionProps) {
  const [pending, setPending] = useState<string | null>(null)
  const [selectionFailure, setSelectionFailure] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const select = (model: RecentModelChoice): void => {
    if (
      request.signal.aborted ||
      controller.getSnapshot() !== request ||
      pending !== null ||
      refreshing ||
      request.refreshFailure !== undefined
    )
      return
    const identity = JSON.stringify([model.provider, model.model])
    setPending(identity)
    setSelectionFailure(null)
    void (async () => {
      try {
        await services.select(request.sessionId, model, t('noLongerAvailable'), request.signal)
        if (controller.getSnapshot() === request) controller.close()
      } catch (error: unknown) {
        if (controller.getSnapshot() === request) setSelectionFailure(errorText(error))
      } finally {
        if (controller.getSnapshot() === request) setPending(null)
      }
    })()
  }

  const refresh = (): void => {
    if (
      request.signal.aborted ||
      controller.getSnapshot() !== request ||
      pending !== null ||
      refreshing
    )
      return
    setRefreshing(true)
    void (async () => {
      try {
        const models = await services.load(request.sessionId, request.signal)
        if (controller.getSnapshot() !== request) return
        if (models.length === 0) {
          controller.close()
          return
        }
        controller.open({ ...request, models, refreshFailure: undefined })
      } catch (error: unknown) {
        if (controller.getSnapshot() === request) {
          controller.open({
            ...request,
            refreshFailure: t('refreshFailed', { detail: errorText(error) }),
          })
        }
      } finally {
        setRefreshing(false)
      }
    })()
  }

  return (
    <Root>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && controller.getSnapshot() === request) controller.close()
        }}
        title={t('title')}
        description={t('description')}
        closeLabel={t('close')}
        className="dshx:w-[min(440px,94vw)]"
      >
        <div className="dshx:flex dshx:flex-col dshx:gap-1">
          {refreshing ? (
            <div
              aria-live="polite"
              className="dshx:flex dshx:items-center dshx:gap-2 dshx:py-3 dshx:text-xs dshx:text-fg-muted"
            >
              <Spinner className="dshx:size-4" />
              <span>{t('loading')}</span>
            </div>
          ) : request.refreshFailure !== undefined ? (
            <div
              className="dshx:flex dshx:items-center dshx:justify-between dshx:gap-3 dshx:py-2"
              role="alert"
            >
              <span className="dshx:min-w-0 dshx:break-words dshx:text-xs dshx:text-danger">
                {request.refreshFailure}
              </span>
              <Button className="dshx:min-h-11" disabled={pending !== null} onClick={refresh}>
                {t('retry')}
              </Button>
            </div>
          ) : request.models.length === 0 ? (
            <p className="dshx:py-3 dshx:text-xs dshx:text-fg-muted">{t('empty')}</p>
          ) : (
            request.models.map((model) => {
              const identity = JSON.stringify([model.provider, model.model])
              return (
                <Button
                  key={identity}
                  className="dshx:h-auto dshx:min-h-11 dshx:w-full dshx:justify-between dshx:gap-3 dshx:px-3 dshx:py-2 dshx:text-left dshx:pointer-coarse:min-h-11"
                  disabled={pending !== null || refreshing || request.refreshFailure !== undefined}
                  onClick={() => select(model)}
                  variant="ghost"
                >
                  <span className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:items-start dshx:gap-0.5">
                    <span className="dshx:truncate dshx:text-xs dshx:font-medium dshx:text-fg">
                      {model.modelName}
                    </span>
                    <span className="dshx:truncate dshx:text-2xs dshx:text-fg-muted">
                      {model.providerName}
                    </span>
                  </span>
                  <span className="dshx:flex dshx:shrink-0 dshx:items-center dshx:gap-2 dshx:text-2xs dshx:text-fg-muted">
                    {pending === identity ? <Spinner className="dshx:size-3.5" /> : null}
                    {pending === identity
                      ? t('selecting')
                      : model.defaultEffort === undefined
                        ? null
                        : t('defaultEffort', { effort: model.defaultEffort.name })}
                  </span>
                </Button>
              )
            })
          )}
          {selectionFailure === null ? null : (
            <p className="dshx:pt-2 dshx:text-xs dshx:text-danger" role="alert">
              {t('selectFailed', { detail: selectionFailure })}
            </p>
          )}
          {request.refreshFailure === undefined ? (
            <Button
              className="dshx:min-h-11"
              disabled={pending !== null || refreshing}
              onClick={refresh}
              variant="secondary"
            >
              {t('refresh')}
            </Button>
          ) : null}
        </div>
      </Dialog>
    </Root>
  )
}

export function DialogRecentModels(props: RecentSharedProps) {
  const { controller, services, t } = props
  const request = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  if (request === null) return null
  return (
    <RecentDialogSession
      key={request.sessionId}
      controller={controller}
      services={services}
      t={t}
      request={request}
    />
  )
}

export function registerRecentModels(ctx: MoreProvidersClientContext): void {
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, { en, zh }),
    'more-providers: recent model locale',
  )
  const controller = createRecentDialogController()
  const services = createRecentServices(ctx.remote.session, (sessionId) => {
    const directories = ctx.get('modelDirectories')
    return directories?.directoryFor(sessionId)
  })
  const connection = ctx.get('connection')
  const globalAccess = ctx.get('remoteAccess')
  const sessionAccess = ctx.get('uiSession')
  const accessBySession = new Map<string, RecentModelAccess>()
  const accessForSession = (sessionId: string): RecentModelAccess => {
    const existing = accessBySession.get(sessionId)
    if (existing !== undefined) return existing
    const access = observeRecentModelAccess(connection, globalAccess, sessionAccess, sessionId)
    accessBySession.set(sessionId, access)
    return access
  }
  ctx.effect(
    () => () => {
      for (const access of accessBySession.values()) access.dispose()
      accessBySession.clear()
      controller.close()
    },
    'more-providers: recent model access',
  )
  const t = ctx.locale.bind(LOCALE_NS)
  const section = createRecentModelSection({
    title: () => t('entry'),
    refs: (signal) => services.refs(signal),
    accessForSession,
  })
  ctx.inject(['modelSections'], (scope) => {
    const modelSections = scope.modelSections
    if (modelSections === undefined) return
    scope.effect(() => modelSections.register(section), 'more-providers: recent model section')
  })

  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'more-providers.recent-models.dialog',
        order: 90,
        inject: () => ({ controller, services, t }),
      },
      DialogRecentModels,
    ),
  )
  ctx.slots.inject('conversation.input.model.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.options',
        id: 'more-providers.recent-models',
        order: 20,
        inject: (sessionId: string) => ({
          sessionId,
          controller,
          services,
          access: accessForSession(sessionId),
          t,
        }),
      },
      MenuRecentModels,
    ),
  )
}
