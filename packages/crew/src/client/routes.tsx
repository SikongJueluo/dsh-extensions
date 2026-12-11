/**
 * Delegation-route settings section: the route list, the selected route's prompt line and its
 * ordered candidates, plus one save bar that writes the whole policy back through the client API.
 * Candidates reorder by drag or keyboard; dnd-kit is configured touch-first.
 * @module dsh-crew/client/routes
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { DragDropProvider } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  Accessibility,
  KeyboardSensor,
  PointerActivationConstraints,
  PointerSensor,
  type DragEndEvent,
} from '@dnd-kit/dom'
import {
  Alert,
  Badge,
  Button,
  Field,
  Input,
  Root,
  Select,
  Spinner,
  Textarea,
  cn,
  type InputProps,
} from '@dsh-extensions/ui'
import { Menu } from '@dsh-extensions/ui/host'
import { acpPresetFor, type AcpStatusOutcome, type LoadOutcome, type SaveOutcome } from './api.js'
import { moveCandidate } from './reorder.js'
import {
  acpCandidatesNeedStatus,
  acpSaveBlocked,
  hasAcpCandidate,
  parseSaveError,
  resolvePresets,
} from './save-error.js'
import { resetSaveStateOnEdit, type SaveState } from './save-state.js'
import type {
  CatalogView,
  ConfigReadView,
  ConfigWriteRequest,
  CrewModelView,
  CrewPolicy,
  ProviderCatalogView,
  RouteTarget,
} from '../protocol.js'
import type { Translate } from './messages.js'

/** Data access the page needs; the plugin passes the typed API module, stories pass fixtures. */
export interface Operations {
  loadConfig(): Promise<LoadOutcome<ConfigReadView>>
  saveConfig(request: ConfigWriteRequest): Promise<SaveOutcome>
  loadCatalog(): Promise<LoadOutcome<CatalogView>>
  loadProviderCatalog(provider: string): Promise<LoadOutcome<ProviderCatalogView>>
  loadAcpStatus(): Promise<AcpStatusOutcome>
}

type LoadState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; view: ConfigReadView }

export type { SaveState } from './save-state.js'

type ProviderListState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; providers: CatalogView['providers'] }

type CatalogState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; models: readonly CrewModelView[] }

interface CandidateDraft {
  key: string
  target: RouteTarget
}

interface RouteDraft {
  id: string
  desc: string
  candidates: CandidateDraft[]
}

type Draft = RouteDraft[]

/** A draggable's payload, as far as the announcements read it. */
type DragPluginsInput = NonNullable<ComponentProps<typeof DragDropProvider>['plugins']>
type DragPluginFactory = Extract<DragPluginsInput, (...args: never[]) => unknown>

interface DragAnnouncementEvent {
  operation: {
    source?: { data?: { name?: unknown } } | null
    target?: { index?: number } | null
  }
  canceled?: boolean
}

const ROUTE_ID = /^[a-z][a-z0-9_-]*$/u

let candidateKeySeed = 0

function nextCandidateKey(): string {
  candidateKeySeed += 1
  return `candidate-${String(candidateKeySeed)}`
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toDraft(policy: CrewPolicy | undefined): Draft {
  if (policy === undefined) return []
  return Object.entries(policy.routes).map(([id, route]) => ({
    id,
    desc: route.desc,
    candidates: route.candidates.map((target) => ({
      key: nextCandidateKey(),
      target: { ...target },
    })),
  }))
}

function toPolicy(draft: Draft): CrewPolicy {
  const routes: Record<string, { desc: string; candidates: readonly RouteTarget[] }> = {}
  for (const route of draft) {
    routes[route.id] = {
      desc: route.desc,
      candidates: route.candidates.map((candidate) => candidate.target),
    }
  }
  return { routes }
}

function patchCandidate(
  draft: Draft,
  routeId: string,
  key: string,
  update: (target: RouteTarget) => RouteTarget,
): Draft {
  return draft.map((route) =>
    route.id !== routeId
      ? route
      : {
          ...route,
          candidates: route.candidates.map((candidate) =>
            candidate.key !== key ? candidate : { ...candidate, target: update(candidate.target) },
          ),
        },
  )
}

function modelsOf(catalog: CatalogState | undefined): readonly CrewModelView[] {
  return catalog?.status === 'ready' ? catalog.models : []
}

async function readConfig(
  operations: Operations,
  alive: () => boolean,
  apply: (state: LoadState) => void,
): Promise<void> {
  try {
    const outcome = await operations.loadConfig()
    if (!alive()) return
    apply(
      outcome.kind === 'ok'
        ? { status: 'ready', view: outcome.value }
        : { status: 'failed', message: outcome.message },
    )
  } catch (error) {
    if (alive()) apply({ status: 'failed', message: describeError(error) })
  }
}

/** The settings section's loader: reads the file once and hands the page its view. */
export function RoutesSection({ operations, t }: { operations: Operations; t: Translate }) {
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    void readConfig(operations, () => aliveRef.current, setState)
    return () => {
      aliveRef.current = false
    }
  }, [operations])

  function retry() {
    setState({ status: 'loading' })
    void readConfig(operations, () => aliveRef.current, setState)
  }

  return (
    <Root className="dshx:@container dshx:flex dshx:w-full dshx:max-w-[min(1120px,100vw)] dshx:flex-col dshx:gap-4 dshx:px-4 dshx:pb-6 dshx:pt-1">
      {state.status === 'loading' ? (
        <p className="dshx:flex dshx:items-center dshx:gap-2 dshx:text-sm dshx:text-fg-muted">
          <Spinner label={t('loading')} />
          {t('loading')}
        </p>
      ) : state.status === 'failed' ? (
        <>
          <Alert variant="error">{t('loadFailed', { detail: state.message })}</Alert>
          <div>
            <Button size="sm" variant="secondary" onClick={retry}>
              {t('retry')}
            </Button>
          </div>
        </>
      ) : (
        <RoutesPage view={state.view} operations={operations} t={t} onReload={retry} />
      )}
    </Root>
  )
}

interface RoutesPageProps {
  view: ConfigReadView
  operations: Operations
  t: Translate
  onReload: () => void
  initialSaveState?: SaveState
  initialRouteId?: string
}

/** The page body: header, read-only states, route list, route detail and the save bar. */
export function RoutesPage({
  view,
  operations,
  t,
  onReload,
  initialSaveState,
  initialRouteId,
}: RoutesPageProps) {
  const [revision, setRevision] = useState(view.revision)
  const [draft, setDraft] = useState<Draft>(() => toDraft(view.policy))
  const [activeId, setActiveId] = useState<string | undefined>(initialRouteId)
  const [saveState, setSaveState] = useState<SaveState>(initialSaveState ?? { status: 'idle' })
  const [providers, setProviders] = useState<ProviderListState>({ status: 'loading' })
  const [catalogs, setCatalogs] = useState<Record<string, CatalogState>>({})
  const [newRoute, setNewRoute] = useState('')
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | undefined>(undefined)
  const [routeMenu, setRouteMenu] = useState<string | undefined>(undefined)
  const [routeError, setRouteError] = useState<string | undefined>(undefined)
  const aliveRef = useRef(true)
  const requestedRef = useRef(new Set<string>())
  const [acpOutcome, setAcpOutcomeState] = useState<AcpStatusOutcome | undefined>(undefined)
  const acpRef = useRef<AcpStatusOutcome | undefined>(undefined)
  const acpLoadedRef = useRef(false)
  const editable = view.writable && view.exists && view.error === undefined
  const activeRoute = draft.find((route) => route.id === activeId) ?? draft[0]
  const ensureCatalog = useCallback(
    (provider: string) => {
      if (provider === '' || requestedRef.current.has(provider)) return
      requestedRef.current.add(provider)
      setCatalogs((current) => ({ ...current, [provider]: { status: 'loading' } }))
      async function loadProvider() {
        try {
          const outcome = await operations.loadProviderCatalog(provider)
          if (!aliveRef.current) return
          setCatalogs((current) => ({
            ...current,
            [provider]:
              outcome.kind === 'ok'
                ? { status: 'ready', models: outcome.value.models }
                : { status: 'failed', message: outcome.message },
          }))
        } catch (error) {
          if (!aliveRef.current) return
          setCatalogs((current) => ({
            ...current,
            [provider]: { status: 'failed', message: describeError(error) },
          }))
        }
      }
      void loadProvider()
    },
    [operations],
  )

  const readAcpStatus = useCallback(
    async (force = false): Promise<AcpStatusOutcome | undefined> => {
      if (!force && acpLoadedRef.current) return acpRef.current
      let outcome: AcpStatusOutcome
      try {
        outcome = await operations.loadAcpStatus()
      } catch (error) {
        outcome = { kind: 'failed', message: describeError(error) }
      }
      acpLoadedRef.current = true
      acpRef.current = outcome
      if (aliveRef.current) setAcpOutcomeState(outcome)
      return outcome
    },
    [operations],
  )

  useEffect(() => {
    aliveRef.current = true
    async function loadProviders() {
      try {
        const outcome = await operations.loadCatalog()
        if (!aliveRef.current) return
        setProviders(
          outcome.kind === 'ok'
            ? { status: 'ready', providers: outcome.value.providers }
            : { status: 'failed', message: outcome.message },
        )
      } catch (error) {
        if (!aliveRef.current) return
        setProviders({ status: 'failed', message: describeError(error) })
      }
    }
    async function loadAcp() {
      await readAcpStatus()
    }
    if (editable) {
      void loadProviders()
      void loadAcp()
    }
    return () => {
      aliveRef.current = false
    }
  }, [editable, operations, readAcpStatus])

  useEffect(() => {
    if (!editable || activeRoute === undefined) return
    for (const candidate of activeRoute.candidates) ensureCatalog(candidate.target.provider)
  }, [editable, activeRoute, ensureCatalog])

  const editDraft = useCallback((update: (current: Draft) => Draft) => {
    setDraft((current) => update(current))
    setSaveState((current) => resetSaveStateOnEdit(current))
  }, [])

  const draftIssue = draftIssueOf(draft, t)
  const acpNeedsStatus = acpCandidatesNeedStatus(
    draft.flatMap((route) => route.candidates.map((candidate) => candidate.target)),
  )

  const announcements = useMemo(
    () => ({
      dragstart: (event: DragAnnouncementEvent) =>
        t('a11yDragStart', { name: announceName(event, t) }),
      dragover: (event: DragAnnouncementEvent) => {
        const index = event.operation.target?.index
        if (index === undefined) return undefined
        return t('a11yDragOver', { name: announceName(event, t), index: index + 1 })
      },
      dragend: (event: DragAnnouncementEvent) =>
        event.canceled === true
          ? t('a11yDragCancel', { name: announceName(event, t) })
          : t('a11yDragEnd', { name: announceName(event, t) }),
    }),
    [t],
  )

  const sensors = useMemo(
    () => [
      PointerSensor.configure({
        activationConstraints: (event) =>
          event.pointerType === 'touch'
            ? [new PointerActivationConstraints.Delay({ value: 200, tolerance: 5 })]
            : undefined,
      }),
      KeyboardSensor,
    ],
    [],
  )

  const plugins = useMemo(
    (): DragPluginFactory => (defaults) => [
      ...defaults.filter((plugin) => plugin !== Accessibility),
      Accessibility.configure({
        id: 'dsh-crew-routes',
        announcements,
        screenReaderInstructions: { draggable: t('a11yInstructions') },
      }),
    ],
    [announcements, t],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (event.canceled) return
      const source = event.operation.source
      if (source === null || !isSortable(source)) return
      const from = source.initialIndex
      const to = source.index
      if (from === to || activeRoute === undefined) return
      editDraft((current) =>
        current.map((route) =>
          route.id === activeRoute.id
            ? { ...route, candidates: moveCandidate(route.candidates, from, to) }
            : route,
        ),
      )
    },
    [activeRoute, editDraft],
  )

  function closeCreate() {
    setCreating(false)
    setNewRoute('')
    setRouteError(undefined)
  }

  function addRoute() {
    const id = newRoute.trim()
    if (!ROUTE_ID.test(id)) {
      setRouteError(t('routeIdInvalid'))
      return
    }
    if (draft.some((route) => route.id === id)) {
      setRouteError(t('routeIdTaken', { id }))
      return
    }
    editDraft((current) => [...current, { id, desc: '', candidates: [] }])
    setActiveId(id)
    closeCreate()
  }

  function commitRename() {
    if (renaming === undefined) return
    const id = renaming.value.trim()
    if (!ROUTE_ID.test(id)) {
      setRouteError(t('routeIdInvalid'))
      return
    }
    if (id !== renaming.id && draft.some((route) => route.id === id)) {
      setRouteError(t('routeIdTaken', { id }))
      return
    }
    const previous = renaming.id
    editDraft((current) =>
      current.map((route) => (route.id === previous ? { ...route, id } : route)),
    )
    if (activeId === previous) setActiveId(id)
    setRenaming(undefined)
    setRouteError(undefined)
  }

  function removeRoute(id: string) {
    editDraft((current) => current.filter((route) => route.id !== id))
    if (activeId === id) setActiveId(undefined)
  }

  function addCandidate(routeId: string) {
    const first = providers.status === 'ready' ? providers.providers[0] : undefined
    const provider = first?.id ?? ''
    const preset = newCandidatePreset(provider, acpRef.current)
    const target: RouteTarget = {
      provider,
      model: '',
      ...(preset === undefined ? {} : { preset }),
    }
    editDraft((current) =>
      current.map((route) =>
        route.id !== routeId
          ? route
          : { ...route, candidates: [...route.candidates, { key: nextCandidateKey(), target }] },
      ),
    )
    ensureCatalog(provider)
  }

  function removeCandidate(routeId: string, key: string) {
    editDraft((current) =>
      current.map((route) =>
        route.id !== routeId
          ? route
          : { ...route, candidates: route.candidates.filter((candidate) => candidate.key !== key) },
      ),
    )
  }

  async function chooseProvider(routeId: string, key: string, provider: string) {
    let outcome = acpRef.current
    if (provider.startsWith('acp-') && outcome === undefined) outcome = await readAcpStatus()
    if (!aliveRef.current) return
    const preset = newCandidatePreset(provider, outcome)
    editDraft((current) =>
      patchCandidate(current, routeId, key, () => ({
        provider,
        model: '',
        ...(preset === undefined ? {} : { preset }),
      })),
    )
    ensureCatalog(provider)
  }

  function chooseModel(routeId: string, key: string, provider: string, modelId: string) {
    const model = modelsOf(catalogs[provider]).find((entry) => entry.id === modelId)
    editDraft((current) =>
      patchCandidate(current, routeId, key, (target) => ({
        ...target,
        model: modelId,
        ...(model?.defaultEffort === undefined
          ? { reasoningEffort: undefined }
          : { reasoningEffort: model.defaultEffort }),
      })),
    )
  }

  function chooseEffort(routeId: string, key: string, effort: string) {
    editDraft((current) =>
      patchCandidate(current, routeId, key, (target) => ({
        ...target,
        ...(effort === '' ? { reasoningEffort: undefined } : { reasoningEffort: effort }),
      })),
    )
  }

  const latestRef = useRef({ draft, revision, editable, draftIssue, saveState })
  const savedRef = useRef(view.policy === undefined ? '' : JSON.stringify(view.policy))
  const savingRef = useRef(false)

  const persist = useCallback(async () => {
    const current = latestRef.current
    if (!current.editable || current.revision === undefined) return
    if (current.saveState.status === 'conflict' || current.saveState.status === 'blocked') return
    if (savingRef.current) return
    if (current.draftIssue !== undefined || current.draft.length === 0) return
    const fingerprint = JSON.stringify(toPolicy(current.draft))
    if (fingerprint === savedRef.current) return
    savingRef.current = true
    setSaveState({ status: 'saving' })
    try {
      const needsAcp = policyHasAcp(toPolicy(current.draft))
      const statusOutcome = needsAcp
        ? await readAcpStatus(acpRef.current?.kind === 'failed')
        : acpRef.current
      if (!aliveRef.current) return
      const sent = needsAcp ? draftWithPresets(current.draft, statusOutcome) : current.draft
      const sentTargets = sent.flatMap((route) =>
        route.candidates.map((candidate) => candidate.target),
      )
      if (acpSaveBlocked(sentTargets, statusOutcome)) {
        setSaveState({ status: 'idle' })
        return
      }
      const sentFingerprint = JSON.stringify(toPolicy(sent))
      const outcome = await operations.saveConfig({
        revision: current.revision,
        policy: toPolicy(sent),
      })
      if (!aliveRef.current) return
      if (outcome.kind === 'ok') {
        savedRef.current = sentFingerprint
        setDraft((existing) =>
          JSON.stringify(toPolicy(existing)) === JSON.stringify(toPolicy(sent)) ? sent : existing,
        )
        setRevision(outcome.view.revision)
        setSaveState({ status: 'saved' })
        return
      }
      if (outcome.kind === 'conflict') {
        setSaveState({ status: 'conflict' })
        return
      }
      if (outcome.status === 403 || outcome.status === 404) {
        setSaveState({ status: 'blocked', code: outcome.status, message: outcome.message })
        return
      }
      setSaveState({ status: 'error', code: outcome.status, message: outcome.message })
    } catch (error) {
      if (aliveRef.current) {
        setSaveState({ status: 'error', code: 0, message: describeError(error) })
      }
    } finally {
      savingRef.current = false
    }
  }, [operations, readAcpStatus])

  const persistRef = useRef(persist)

  useEffect(() => {
    latestRef.current = { draft, revision, editable, draftIssue, saveState }
  }, [draft, revision, editable, draftIssue, saveState])

  useEffect(() => {
    persistRef.current = persist
  }, [persist])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const paused =
      !editable ||
      draft.length === 0 ||
      draftIssue !== undefined ||
      saveState.status === 'conflict' ||
      saveState.status === 'blocked'
    if (!paused && JSON.stringify(toPolicy(draft)) !== savedRef.current) {
      timer = setTimeout(() => {
        void persistRef.current()
      }, 600)
    }
    return () => {
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [draft, editable, draftIssue, saveState.status])

  useEffect(() => {
    const flush = () => {
      void persistRef.current()
    }
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHidden)
      flush()
    }
  }, [])

  const saveIssue =
    saveState.status === 'error' && saveState.code === 400
      ? parseSaveError(saveState.message)
      : undefined
  const routeErrorDetail =
    saveIssue !== undefined &&
    saveIssue.routeId === activeRoute?.id &&
    saveIssue.candidateIndex === undefined
      ? saveIssue.detail
      : undefined
  const footerVisible =
    editable &&
    (draft.length === 0 ||
      (acpNeedsStatus && acpOutcome?.kind === 'failed') ||
      draftIssue !== undefined ||
      saveState.status === 'conflict' ||
      saveState.status === 'blocked' ||
      saveState.status === 'error' ||
      saveState.status === 'saving' ||
      saveState.status === 'saved')
  const providerOptions =
    providers.status === 'ready'
      ? providers.providers.map((provider) => ({ value: provider.id, label: provider.name }))
      : []

  return (
    <>
      <header className="dshx:flex dshx:flex-col dshx:gap-2">
        <h2 className="dshx:text-base dshx:font-semibold dshx:leading-[22px] dshx:text-fg">
          {t('title')}
        </h2>
        <p className="dshx:text-sm dshx:leading-[20px] dshx:text-fg-muted">{t('intro')}</p>
        <p className="dshx:break-all dshx:text-2xs dshx:text-fg-muted">
          {t('fileLabel')}: <code className="dshx:font-mono">{view.file}</code>
        </p>
      </header>
      {view.exists ? null : (
        <Alert variant="warn">
          <strong>{t('missingTitle')}</strong>
          <br />
          {t('missingBody', { file: view.file })}
        </Alert>
      )}
      {!view.exists || view.writable ? null : (
        <Alert variant="warn">
          <strong>{t('readOnlyTitle')}</strong>
          <br />
          {view.reason === 'symlink'
            ? t('readOnlySymlink', { file: view.file })
            : t('readOnlyPermissions', { file: view.file })}
        </Alert>
      )}
      {view.error === undefined ? null : (
        <Alert variant="error">
          <strong>{t('invalidTitle')}</strong>
          <br />
          {t('invalidBody', { detail: view.error })}
        </Alert>
      )}
      {providers.status !== 'failed' ? null : (
        <Alert variant="error">{t('catalogUnavailable', { detail: providers.message })}</Alert>
      )}
      {!editable && view.policy !== undefined ? (
        <section aria-label={t('readOnlyRoutes')} className="dshx:flex dshx:flex-col dshx:gap-2">
          <h3 className="dshx:text-sm dshx:font-semibold dshx:text-fg">{t('readOnlyRoutes')}</h3>
          <div className="dshx:flex dshx:flex-col dshx:divide-y dshx:divide-border dshx:rounded-control dshx:border dshx:border-border">
            {Object.entries(view.policy.routes).map(([id, route]) => (
              <div key={id} className="dshx:flex dshx:flex-col dshx:gap-1 dshx:p-3">
                <div className="dshx:flex dshx:items-center dshx:justify-between dshx:gap-2">
                  <h4 className="dshx:font-mono dshx:text-sm dshx:font-semibold dshx:text-fg">
                    {id}
                  </h4>
                  <Badge variant="neutral">{route.candidates.length}</Badge>
                </div>
                <p className="dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted">{route.desc}</p>
                <ol className="dshx:flex dshx:flex-col dshx:gap-0.5 dshx:font-mono dshx:text-xs dshx:text-fg">
                  {route.candidates.map((target, index) => (
                    <li key={`${id}-${String(index)}`}>
                      {candidateName(target, t)}
                      {target.reasoningEffort === undefined ? '' : ` · ${target.reasoningEffort}`}
                      {target.preset === undefined ? '' : ` · preset ${target.preset}`}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {editable ? (
        <div className="dshx:flex dshx:flex-col dshx:gap-4 dshx:@[720px]:flex-row">
          <div className="dshx:flex dshx:flex-col dshx:gap-2 dshx:@[720px]:w-[200px] dshx:@[720px]:shrink-0">
            <h3 className="dshx:text-sm dshx:font-semibold dshx:text-fg">{t('routesTitle')}</h3>
            <p className="dshx:hidden dshx:text-2xs dshx:text-fg-muted dshx:@[720px]:block">
              {t('routesHint')}
            </p>
            {draft.length === 0 ? (
              <p className="dshx:text-xs dshx:text-fg-muted">{t('noRoutes')}</p>
            ) : (
              <ul
                aria-label={t('routesTitle')}
                className="dshx:flex dshx:list-none dshx:flex-row dshx:flex-wrap dshx:gap-1 dshx:p-0 dshx:@[720px]:flex-col"
              >
                {draft.map((route) => {
                  const active = route.id === activeRoute?.id
                  return (
                    <li
                      key={route.id}
                      className={cn(
                        'dshx:group dshx:flex dshx:items-center dshx:gap-1 dshx:rounded-control dshx:border dshx:pr-1 dshx:transition-colors',
                        active
                          ? 'dshx:border-border dshx:bg-surface-2'
                          : 'dshx:border-transparent dshx:hover:border-border dshx:hover:bg-surface-2',
                        'dshx:@[720px]:w-full',
                      )}
                    >
                      {renaming?.id === route.id ? (
                        <InlineNameInput
                          className="dshx:w-[160px] dshx:min-w-0 dshx:@[720px]:w-full dshx:@[720px]:flex-1"
                          aria-label={t('renameRoute')}
                          value={renaming.value}
                          onChange={(event) =>
                            setRenaming({ id: route.id, value: event.target.value })
                          }
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') commitRename()
                            else if (event.key === 'Escape') setRenaming(undefined)
                          }}
                          onBlur={() => setRenaming(undefined)}
                        />
                      ) : (
                        <Button
                          variant="ghost"
                          aria-pressed={active}
                          className={cn(
                            'dshx:flex dshx:min-w-0 dshx:flex-none dshx:items-center dshx:justify-between dshx:gap-2',
                            'dshx:bg-transparent dshx:px-3 dshx:hover:bg-transparent',
                            'dshx:@[720px]:w-full dshx:@[720px]:flex-1',
                            active && 'dshx:text-fg',
                          )}
                          onClick={() => setActiveId(route.id)}
                        >
                          <span className="dshx:truncate">{route.id}</span>
                          <Badge variant="neutral">{route.candidates.length}</Badge>
                        </Button>
                      )}
                      <Menu
                        open={routeMenu === route.id}
                        align="end"
                        items={[
                          { id: 'rename', label: t('renameRoute') },
                          { id: 'delete', label: t('deleteRouteLabel'), danger: true },
                        ]}
                        onClose={() => setRouteMenu(undefined)}
                        onSelect={(id) => {
                          setRouteMenu(undefined)
                          if (id === 'rename') setRenaming({ id: route.id, value: route.id })
                          else removeRoute(route.id)
                        }}
                        anchor={
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={t('routeActions', { id: route.id })}
                            aria-haspopup="menu"
                            aria-expanded={routeMenu === route.id}
                            className={cn(
                              'dshx:shrink-0 dshx:transition-opacity',
                              routeMenu === route.id
                                ? 'dshx:opacity-100'
                                : 'dshx:opacity-0 dshx:group-hover:opacity-100 dshx:focus-visible:opacity-100 dshx:pointer-coarse:opacity-100',
                            )}
                            onClick={() =>
                              setRouteMenu(routeMenu === route.id ? undefined : route.id)
                            }
                          >
                            <MoreIcon />
                          </Button>
                        }
                      />
                    </li>
                  )
                })}
              </ul>
            )}
            {creating ? (
              <InlineNameInput
                aria-label={t('newRouteLabel')}
                placeholder={t('newRoutePlaceholder')}
                value={newRoute}
                onChange={(event) => {
                  setNewRoute(event.target.value)
                  setRouteError(undefined)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') addRoute()
                  else if (event.key === 'Escape') closeCreate()
                }}
                onBlur={closeCreate}
              />
            ) : (
              <Button
                variant="ghost"
                className="dshx:justify-start"
                onClick={() => {
                  setCreating(true)
                  setRouteError(undefined)
                }}
              >
                ＋ {t('addRoute')}
              </Button>
            )}
            {routeError === undefined ? null : (
              <p role="alert" className="dshx:text-2xs dshx:text-danger">
                {routeError}
              </p>
            )}
          </div>
          <div className="dshx:flex dshx:min-w-0 dshx:flex-1 dshx:flex-col dshx:gap-3">
            {activeRoute === undefined ? (
              <p className="dshx:text-xs dshx:text-fg-muted">{t('selectRouteHint')}</p>
            ) : (
              <>
                <h3 className="dshx:text-sm dshx:font-semibold dshx:text-fg">{activeRoute.id}</h3>
                <Field
                  label={t('descLabel')}
                  hint={t('descHint')}
                  htmlFor="dsh-crew-route-desc"
                  error={routeErrorDetail}
                >
                  <Textarea
                    id="dsh-crew-route-desc"
                    rows={3}
                    value={activeRoute.desc}
                    onChange={(event) =>
                      editDraft((current) =>
                        current.map((route) =>
                          route.id !== activeRoute.id
                            ? route
                            : { ...route, desc: event.target.value },
                        ),
                      )
                    }
                  />
                </Field>
                <section
                  aria-label={t('candidatesLabel')}
                  className="dshx:flex dshx:flex-col dshx:gap-2"
                >
                  <h4 className="dshx:text-xs dshx:font-semibold dshx:text-fg">
                    {t('candidatesLabel')}
                  </h4>
                  {activeRoute.candidates.length === 0 ? (
                    <p className="dshx:text-xs dshx:text-fg-muted">{t('candidatesEmpty')}</p>
                  ) : (
                    <DragDropProvider sensors={sensors} plugins={plugins} onDragEnd={handleDragEnd}>
                      <ol className="dshx:m-0 dshx:flex dshx:list-none dshx:flex-col dshx:gap-2 dshx:p-0">
                        {activeRoute.candidates.map((candidate, index) => (
                          <CandidateRow
                            key={candidate.key}
                            candidate={candidate}
                            index={index}
                            t={t}
                            error={
                              saveIssue !== undefined &&
                              saveIssue.routeId === activeRoute.id &&
                              saveIssue.candidateIndex === index
                                ? saveIssue.detail
                                : undefined
                            }
                            providerOptions={providerOptions}
                            catalog={catalogs[candidate.target.provider]}
                            onProviderChange={(provider) => {
                              void chooseProvider(activeRoute.id, candidate.key, provider)
                            }}
                            onModelChange={(model) =>
                              chooseModel(
                                activeRoute.id,
                                candidate.key,
                                candidate.target.provider,
                                model,
                              )
                            }
                            onEffortChange={(effort) =>
                              chooseEffort(activeRoute.id, candidate.key, effort)
                            }
                            onRemove={() => removeCandidate(activeRoute.id, candidate.key)}
                          />
                        ))}
                      </ol>
                    </DragDropProvider>
                  )}
                  <Button
                    variant="ghost"
                    className="dshx:w-full dshx:justify-center dshx:border dshx:border-dashed dshx:border-border"
                    onClick={() => addCandidate(activeRoute.id)}
                  >
                    ＋ {t('addCandidate')}
                  </Button>
                </section>
              </>
            )}
          </div>
        </div>
      ) : null}
      {footerVisible ? (
        <footer className="dshx:flex dshx:flex-col dshx:gap-2 dshx:border-t dshx:border-border dshx:pt-3">
          {draft.length === 0 ? <Alert variant="warn">{t('saveNeedsRoute')}</Alert> : null}
          {acpNeedsStatus && acpOutcome?.kind === 'failed' ? (
            <Alert variant="warn">{t('acpStatusFailed', { detail: acpOutcome.message })}</Alert>
          ) : null}
          {draftIssue === undefined ? null : <Alert variant="warn">{draftIssue}</Alert>}
          {saveState.status === 'conflict' ? (
            <Alert variant="warn">
              <div className="dshx:flex dshx:flex-wrap dshx:items-center dshx:justify-between dshx:gap-2">
                <span>{t('conflict')}</span>
                <Button size="sm" variant="secondary" onClick={onReload}>
                  {t('reload')}
                </Button>
              </div>
            </Alert>
          ) : null}
          {saveState.status === 'blocked' ? (
            <Alert variant="error">
              <div className="dshx:flex dshx:flex-wrap dshx:items-center dshx:justify-between dshx:gap-2">
                <span>
                  {saveState.code === 404 ? t('saveMissing') : t('saveReadOnly')}{' '}
                  {t('blockedReloadHint')}
                </span>
                <Button size="sm" variant="secondary" onClick={onReload}>
                  {t('reload')}
                </Button>
              </div>
            </Alert>
          ) : null}
          {saveState.status === 'error' ? (
            <Alert variant="error">{saveErrorText(saveState.code, saveState.message, t)}</Alert>
          ) : null}
          <p className="dshx:flex dshx:items-center dshx:justify-end dshx:gap-1.5 dshx:text-2xs dshx:text-fg-muted">
            {saveState.status === 'saving' ? (
              <>
                <Spinner label={t('saving')} />
                {t('saving')}
              </>
            ) : saveState.status === 'saved' ? (
              t('saved')
            ) : null}
          </p>
        </footer>
      ) : null}
    </>
  )
}

function saveErrorText(status: number, message: string, t: Translate): string {
  if (status === 400) return t('saveInvalid', { detail: message })
  if (status === 403) return t('saveReadOnly')
  if (status === 404) return t('saveMissing')
  return t('saveFailed', { detail: message })
}

function announceName(event: DragAnnouncementEvent, t: Translate): string {
  const name = event.operation.source?.data?.name
  return typeof name === 'string' && name !== '' ? name : t('candidateUnnamed')
}

function draftIssueOf(draft: Draft, t: Translate): string | undefined {
  for (const route of draft) {
    if (route.candidates.length === 0) return t('routeWithoutCandidate', { id: route.id })
    for (const candidate of route.candidates) {
      if (candidate.target.provider === '' || candidate.target.model === '') {
        return t('candidateIncomplete')
      }
    }
  }
  return undefined
}

function newCandidatePreset(
  provider: string,
  outcome: AcpStatusOutcome | undefined,
): string | undefined {
  if (!provider.startsWith('acp-')) return undefined
  if (outcome?.kind === 'ok') return acpPresetFor(provider, outcome.status)
  if (outcome?.kind === 'absent') return acpPresetFor(provider, undefined)
  return undefined
}

function policyHasAcp(policy: CrewPolicy): boolean {
  return Object.values(policy.routes).some((route) => hasAcpCandidate(route.candidates))
}

function draftWithPresets(draft: Draft, outcome: AcpStatusOutcome | undefined): Draft {
  return draft.map((route) => ({
    ...route,
    candidates: route.candidates.map((candidate) => ({
      ...candidate,
      target: resolvePresets([candidate.target], outcome)[0] ?? candidate.target,
    })),
  }))
}

interface CandidateRowProps {
  candidate: CandidateDraft
  index: number
  t: Translate
  error?: string
  providerOptions: { value: string; label: string }[]
  catalog: CatalogState | undefined
  onProviderChange: (provider: string) => void
  onModelChange: (model: string) => void
  onEffortChange: (effort: string) => void
  onRemove: () => void
}

/** One candidate: provider, lazily loaded model, optional effort, drag handle and remove. */
function CandidateRow({
  candidate,
  index,
  t,
  error,
  providerOptions,
  catalog,
  onProviderChange,
  onModelChange,
  onEffortChange,
  onRemove,
}: CandidateRowProps) {
  const name = candidateName(candidate.target, t)
  const provider = candidate.target.provider
  const models = modelsOf(catalog)
  const model = models.find((entry) => entry.id === candidate.target.model)
  const providers = providerOptions.some((option) => option.value === provider)
    ? providerOptions
    : [...providerOptions, { value: provider, label: provider }]
  const modelOptions =
    candidate.target.model !== '' && !models.some((entry) => entry.id === candidate.target.model)
      ? [
          ...models.map((entry) => ({ value: entry.id, label: entry.name })),
          { value: candidate.target.model, label: candidate.target.model },
        ]
      : models.map((entry) => ({ value: entry.id, label: entry.name }))
  const effortOptions = [
    { value: '', label: t('effortDefault') },
    ...(model?.efforts ?? []).map((effort) => ({ value: effort.id, label: effort.name })),
    ...(candidate.target.reasoningEffort !== undefined &&
    !(model?.efforts ?? []).some((effort) => effort.id === candidate.target.reasoningEffort)
      ? [{ value: candidate.target.reasoningEffort, label: candidate.target.reasoningEffort }]
      : []),
  ]
  const sortable = useSortable({ id: candidate.key, index, data: { name } })
  const rowRef = useRef<HTMLLIElement | null>(null)
  const gripRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    sortable.ref(rowRef.current)
    sortable.handleRef(gripRef.current)
    return () => {
      sortable.ref(null)
      sortable.handleRef(null)
    }
  }, [sortable])

  return (
    <li
      ref={rowRef}
      className={cn(
        'dshx:flex dshx:flex-col dshx:gap-2 dshx:rounded-control dshx:border dshx:border-border',
        'dshx:bg-surface dshx:p-2',
      )}
    >
      <div className="dshx:flex dshx:items-start dshx:gap-2">
        <button
          ref={gripRef}
          type="button"
          aria-label={t('moveHandle', { name })}
          className={cn(
            'dshx:mt-0.5 dshx:inline-flex dshx:size-8 dshx:shrink-0 dshx:cursor-grab dshx:items-center',
            'dshx:justify-center dshx:rounded-control dshx:text-fg-muted dshx:hover:bg-surface-2',
            'dshx:active:cursor-grabbing dshx:pointer-coarse:size-11',
          )}
        >
          <GripIcon />
        </button>
        <div className="dshx:flex dshx:min-w-0 dshx:flex-1 dshx:flex-col dshx:gap-2">
          <LabeledRow label={t('providerLabel')}>
            <Select
              value={provider}
              onValueChange={onProviderChange}
              options={providers}
              placeholder={t('providerPlaceholder')}
              aria-label={t('providerLabel')}
            />
          </LabeledRow>
          <LabeledRow label={t('modelLabel')}>
            <Select
              value={candidate.target.model}
              onValueChange={onModelChange}
              options={modelOptions}
              placeholder={t('modelPlaceholder')}
              disabled={provider === '' || catalog?.status !== 'ready'}
              aria-label={t('modelLabel')}
            />
          </LabeledRow>
          <LabeledRow label={t('effortLabel')}>
            <Select
              value={candidate.target.reasoningEffort ?? ''}
              onValueChange={onEffortChange}
              options={effortOptions}
              placeholder={t('effortDefault')}
              disabled={model === undefined}
              aria-label={t('effortLabel')}
            />
          </LabeledRow>
        </div>
        <Button
          size="icon"
          variant="ghost"
          className="dshx:mt-0.5"
          aria-label={t('removeCandidate', { name })}
          onClick={onRemove}
        >
          <RemoveIcon />
        </Button>
      </div>
      {catalog?.status === 'loading' ? (
        <p className="dshx:flex dshx:items-center dshx:gap-1.5 dshx:text-2xs dshx:text-fg-muted">
          <Spinner label={t('catalogLoading')} />
          {t('catalogLoading')}
        </p>
      ) : null}
      {catalog?.status === 'failed' ? (
        <p className="dshx:text-2xs dshx:text-danger">
          {t('catalogFailed', { detail: catalog.message })}
        </p>
      ) : null}
      {error === undefined ? null : (
        <p role="alert" className="dshx:text-2xs dshx:text-danger">
          {error}
        </p>
      )}
    </li>
  )
}

/** A single-line name editor that takes focus as soon as it appears. */
function InlineNameInput(props: InputProps) {
  const ref = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return <Input ref={ref} {...props} />
}

function LabeledRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="dshx:flex dshx:items-center dshx:gap-3">
      <span className="dshx:w-16 dshx:shrink-0 dshx:text-left dshx:text-xs dshx:text-fg-muted">
        {label}
      </span>
      <div className="dshx:min-w-0 dshx:flex-1">{children}</div>
    </div>
  )
}

function candidateName(target: RouteTarget, t: Translate): string {
  if (target.provider === '' && target.model === '') return t('candidateUnnamed')
  return t('candidateName', { provider: target.provider, model: target.model })
}

function GripIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" className="dshx:size-4">
      <circle cx="6" cy="4" r="1.2" />
      <circle cx="10" cy="4" r="1.2" />
      <circle cx="6" cy="8" r="1.2" />
      <circle cx="10" cy="8" r="1.2" />
      <circle cx="6" cy="12" r="1.2" />
      <circle cx="10" cy="12" r="1.2" />
    </svg>
  )
}

function RemoveIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      className="dshx:size-3.5"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

function MoreIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" className="dshx:size-4">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </svg>
  )
}
