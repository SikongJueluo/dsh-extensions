/* oxlint-disable jsx-a11y/no-autofocus -- autoFocus is a desktop-only enhancement (off under pointer: coarse) */
import { useCallback, useEffect, useState } from 'react'
import { isRecord } from '../choice.js'
import {
  Alert,
  Badge,
  Button,
  Dialog,
  Input,
  Root,
  Switch,
  cn,
  useNavStack,
  type DshClientContext,
} from '@dsh-extensions/ui'
import './styles.css'

const RPC_BASE = '/dsh-handoff'
const POLL_MS = 1500

const INHERIT_LABEL = '继承当前会话'
const PRESET_MODEL_LABEL = '由目标预设决定'
const DEFAULT_LABEL = '全局默认'
const ORIGIN_LABEL = '原工作区'
const CURRENT_BADGE = '当前'
const FLAG_BADGE = '命令指定'
const REVIEW_LABEL = '自动审核'

const COARSE =
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

interface EffortEntry {
  id: string
  name: string
  description?: string
}

interface ModelEntry {
  id: string
  name: string
  description?: string
  reasoning?: { efforts?: EffortEntry[]; defaultEffort?: string }
}

interface CatalogFailure {
  id: string
  name?: string
  message: string
}

interface CatalogGroup {
  id: string
  name: string
  models: ModelEntry[]
}

interface Catalog {
  groups?: CatalogGroup[]
  failures?: CatalogFailure[]
}

interface RouteWire {
  provider: string
  model: string
  reasoningEffort?: string
}

/** One baseline the card may offer when creating a workspace. */
interface WorkspaceBaselineWire {
  label: string
  from?: string
}

/** What one target directory supports for a fresh workspace. */
interface TargetCreateWire {
  baselines: WorkspaceBaselineWire[]
  git: boolean
  blocked?: string
}

/** One existing session the card may deliver the brief to. */
interface SessionWire {
  id: string
  title?: string
  updatedAt: number
  running: boolean
  live: boolean
  blank: boolean
  cwd?: string
}

interface WorkspaceWire {
  id: string
  title: string
  path: string
  missing?: boolean
}

interface PresetModelPolicyWire {
  allowProviders?: string[]
  default?: RouteWire
}

interface PresetWire {
  id: string
  name?: string
  description?: string
  broken?: string
  models?: PresetModelPolicyWire
}

type PresetChoice = { kind: 'inherit' } | { kind: 'preset'; id: string }

interface PresetRequestWire {
  inherited?: string
  options: PresetWire[]
  exclusiveProviders?: Record<string, string[]>
  default: PresetChoice
  defaultIssue?: string
}

type ModelChoice =
  | { kind: 'inherit' }
  | { kind: 'default' }
  | { kind: 'preset' }
  | { kind: 'model'; provider: string; model: string; reasoningEffort?: string }

interface ChoiceRequestWire {
  id: string
  task: string
  inherited?: RouteWire
  fallback?: RouteWire
  defaultChoice?: ModelChoice
  defaultChoiceIssue?: string
  preset?: PresetRequestWire
  origin?: WorkspaceWire
  switchWorkspace?: boolean
  createWorkspace?: boolean
  deliveryAvailable?: boolean
  modelFixed?: boolean
  fixedModel?: RouteWire
  fixedWorkspace?: WorkspaceWire
  previous?: { workspaceId?: string; workspace?: WorkspaceWire }
  review?: { defaultRounds: number; enabled?: boolean; fixed?: boolean }
  agency?: { team?: boolean; goal?: boolean }
  agencyOn?: { team?: boolean; goal?: boolean }
}

interface RpcResult {
  ok?: boolean
  message?: string
}

interface PendingResult {
  requests?: ChoiceRequestWire[]
}

/** One option's on-demand answer: unasked until the operator opens that option, then loading, then the host's data or the failure shown inside it. */
type Option<T> =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'failed'; message: string }

const UNASKED: Option<never> = { kind: 'idle' }

interface WorkspacesResult {
  ok?: boolean
  message?: string
  workspaces?: WorkspaceWire[]
}

interface CreateResult {
  ok?: boolean
  message?: string
  create?: TargetCreateWire
}

interface SessionsResult {
  ok?: boolean
  message?: string
  sessions?: SessionWire[]
}

/** Why the route the card started from cannot be used: the model itself is gone, or only its effort is. */
interface RouteVerdict {
  reason: 'model' | 'effort'
  message: string
}

interface ModelsResult {
  ok?: boolean
  message?: string
  verdict?: RouteVerdict
  groups?: CatalogGroup[]
  failures?: CatalogFailure[]
}

interface Operations {
  pending(): Promise<PendingResult | RpcFailure>
  choose(requestId: string, choice: Record<string, unknown>): Promise<RpcResult | RpcFailure>
  cancel(requestId: string): Promise<RpcResult | RpcFailure>
  workspaces(requestId: string): Promise<WorkspacesResult | RpcFailure>
  createWorkspace(requestId: string, path: string): Promise<CreateResult | RpcFailure>
  sessions(requestId: string): Promise<SessionsResult | RpcFailure>
  models(requestId: string): Promise<ModelsResult | RpcFailure>
}

let rpcSeq = 0

/** The error envelope callRpc synthesizes when the channel response is unusable. */
interface RpcFailure {
  ok: false
  message: string
}

const RPC_FAILURE: RpcFailure = { ok: false, message: 'unexpected channel response' }

function callRpc<T>(endpoint: string, payload: Record<string, unknown>): Promise<T | RpcFailure> {
  rpcSeq += 1
  return fetch(`${RPC_BASE}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `handoff-${String(rpcSeq)}`,
      method: endpoint,
      payload: payload || {},
    }),
  })
    .then((response) => response.json())
    .then((body: { result?: T } | null | undefined) => {
      if (body && body.result) return body.result
      return RPC_FAILURE
    })
}

/** Ask the host for one option's data; a rejected request fails that option instead of leaving it loading forever. */
function askOption<T extends { ok?: boolean; message?: string }>(
  ask: () => Promise<T | RpcFailure>,
  settle: (answer: T | RpcFailure) => void,
): void {
  void ask().then(settle, (err: unknown) => {
    settle({ ok: false, message: errorMessage(err) })
  })
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const message = isRecord(err) ? err.message : undefined
    if (typeof message === 'string' && message.length > 0) return message
  }
  return String(err)
}

const GROUP_TITLE_CLASS =
  'dshx:px-2 dshx:pb-1 dshx:pt-2.5 dshx:text-[11px] dshx:leading-4 dshx:tracking-[0.04em] dshx:text-fg-muted dshx:uppercase'
const EMPTY_CLASS = 'dshx:px-2.5 dshx:py-3 dshx:text-[13px] dshx:text-fg-muted'
const DIVIDER_CLASS = 'dshx:mx-2 dshx:my-2 dshx:h-px dshx:bg-border'
const FIELD_LABEL_CLASS =
  'dshx:w-[72px] dshx:shrink-0 dshx:text-[11px] dshx:uppercase dshx:leading-4 dshx:tracking-[0.04em] dshx:text-fg-muted'
const FIELD_VALUE_CLASS =
  'dshx:flex dshx:min-w-0 dshx:flex-1 dshx:items-center dshx:gap-1.5 dshx:text-[13px] dshx:text-fg'

/** One clickable entry, optionally carrying a small badge beside its label. `muted` renders an unselectable row (a broken preset, a workspace whose directory is gone) without hiding the reason from the operator. Hover feedback stays a desktop enhancement (pointer: coarse retreat). */
interface EntryProps {
  label: string
  description?: string
  badge?: string
  busy: boolean
  muted?: boolean
  onPick: () => void
}

function Entry({ label, description, badge, busy, muted, onPick }: EntryProps) {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      type="button"
      disabled={busy || muted === true}
      onMouseEnter={
        COARSE
          ? undefined
          : () => {
              setHovered(true)
            }
      }
      onMouseLeave={
        COARSE
          ? undefined
          : () => {
              setHovered(false)
            }
      }
      onClick={onPick}
      className={cn(
        'dshx:flex dshx:min-h-11 dshx:w-full dshx:cursor-pointer dshx:flex-col dshx:items-stretch',
        'dshx:justify-center dshx:gap-0.5 dshx:rounded-xl dshx:border dshx:border-transparent',
        'dshx:px-2.5 dshx:py-2 dshx:text-left dshx:text-fg dshx:outline-none',
        !COARSE && hovered ? 'dshx:bg-surface-2' : null,
        muted ? 'dshx:cursor-default dshx:opacity-50' : null,
      )}
    >
      <span className="dshx:flex dshx:min-w-0 dshx:items-center dshx:gap-1.5">
        <span className="dshx:text-sm dshx:font-medium dshx:leading-[22px]">{label}</span>
        {badge ? <Badge variant="brand">{badge}</Badge> : null}
      </span>
      {description ? (
        <span className="dshx:truncate dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted">
          {description}
        </span>
      ) : null}
    </button>
  )
}

interface FieldRowProps {
  label: string
  value: string
  badge?: string
  changeable?: boolean
  busy?: boolean
  onOpen?: () => void
}

function FieldRow({ label, value, badge, changeable, busy, onOpen }: FieldRowProps) {
  return (
    <div className="dshx:flex dshx:min-h-11 dshx:items-center dshx:gap-2.5 dshx:px-2 dshx:py-1.5">
      <span className={FIELD_LABEL_CLASS}>{label}</span>
      <span className={FIELD_VALUE_CLASS}>
        {badge ? (
          <Badge variant="brand" className="dshx:shrink-0">
            {badge}
          </Badge>
        ) : null}
        <span className="dshx:truncate">{value}</span>
      </span>
      {changeable ? (
        <Button variant="secondary" disabled={busy} onClick={onOpen} className="dshx:shrink-0">
          更改
        </Button>
      ) : null}
    </div>
  )
}

type Section = 'model' | 'effort' | 'preset' | 'workspace' | 'workspace-form' | 'session'

function isCurrentModel(
  effectiveChoice: ModelChoice,
  kind: 'inherit' | 'default' | 'model',
  provider?: string,
  model?: string,
): boolean {
  if (effectiveChoice.kind !== kind) return false
  return (
    kind !== 'model' ||
    (effectiveChoice.kind === 'model' &&
      effectiveChoice.provider === provider &&
      effectiveChoice.model === model)
  )
}

interface PickerProps {
  request: ChoiceRequestWire
  operations: Operations
  onSettled: () => void
}

function Picker({ request, operations, onSettled }: PickerProps) {
  const [catalog, setCatalog] = useState<Option<Catalog>>(UNASKED)
  const [catalogVerdict, setCatalogVerdict] = useState<RouteVerdict | null>(null)
  const [workspaceRows, setWorkspaceRows] = useState<Option<WorkspaceWire[]>>(UNASKED)
  const [sessionRows, setSessionRows] = useState<Option<SessionWire[]>>(UNASKED)
  const [creates, setCreates] = useState<Record<string, Option<TargetCreateWire | undefined>>>({})
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nav = useNavStack<Section>()
  const popSection = useCallback(() => {
    nav.pop()
  }, [nav])
  const [choice, setChoice] = useState<ModelChoice | null>(null)
  const [presetPick, setPresetPick] = useState<PresetChoice | null>(null)
  const [wsPick, setWsPick] = useState<string | null>(null)
  const [mode, setMode] = useState<'new' | 'session'>('new')
  const [sessionPick, setSessionPick] = useState<string | null>(null)
  const [createPick, setCreatePick] = useState<{ name?: string; from?: string } | null>(null)
  const [createName, setCreateName] = useState('')
  const [baselineIndex, setBaselineIndex] = useState(0)
  const [draftOpen, setDraftOpen] = useState(false)
  const [agency, setAgency] = useState({
    team: request.agencyOn?.team === true,
    goal: request.agencyOn?.goal === true,
  })
  const section = nav.current
  const reviewOffer = request.review ?? null
  const reviewFixed = reviewOffer?.fixed === true
  const [review, setReview] = useState({
    enabled: reviewOffer?.enabled === true,
    rounds: reviewOffer ? reviewOffer.defaultRounds : 5,
  })

  const modelFixed = request.modelFixed === true
  const fixedModel = request.fixedModel ?? null
  const fixedWorkspace = request.fixedWorkspace ?? null
  const previousWorkspace = request.previous?.workspaceId
  const presetBlock = request.preset ?? null

  const catalogView = catalog.kind === 'ready' ? catalog.value : null
  const workspaceList = workspaceRows.kind === 'ready' ? workspaceRows.value : null
  const sessionList = sessionRows.kind === 'ready' ? sessionRows.value : null
  const effectivePreset = presetPick ??
    (presetBlock ? presetBlock.default : null) ?? {
      kind: 'inherit',
    }
  const [openingChoice] = useState<ModelChoice>(() => presetDefaultChoice(effectivePreset))
  const effectiveChoice = choice ?? openingChoice

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || section === null) return
      event.preventDefault()
      event.stopPropagation()
      popSection()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
    }
  }, [section, popSection])

  /** The model catalog: the model and effort options share one answer, fetched the first time either opens. */
  function loadModels(): void {
    if (catalog.kind === 'loading' || catalog.kind === 'ready') return
    setCatalog({ kind: 'loading' })
    askOption(
      () => operations.models(request.id),
      (result) => {
        if (result.ok !== true) {
          setCatalog({ kind: 'failed', message: result.message ?? '模型目录加载失败' })
          return
        }
        setCatalog({
          kind: 'ready',
          value: { groups: result.groups ?? [], failures: result.failures ?? [] },
        })
        if (result.verdict !== undefined) setCatalogVerdict(result.verdict)
      },
    )
  }

  /** The other registered workspaces, read when the picker opens. */
  function loadWorkspaces(): void {
    if (workspaceRows.kind === 'loading' || workspaceRows.kind === 'ready') return
    setWorkspaceRows({ kind: 'loading' })
    askOption(
      () => operations.workspaces(request.id),
      (result) => {
        if (result.ok !== true) {
          setWorkspaceRows({ kind: 'failed', message: result.message ?? '读取工作区失败' })
          return
        }
        setWorkspaceRows({ kind: 'ready', value: result.workspaces ?? [] })
      },
    )
  }

  /** The delivery roster, read when delivery mode is entered. */
  function loadSessions(): void {
    if (sessionRows.kind === 'loading' || sessionRows.kind === 'ready') return
    setSessionRows({ kind: 'loading' })
    askOption(
      () => operations.sessions(request.id),
      (result) => {
        if (result.ok !== true) {
          setSessionRows({ kind: 'failed', message: result.message ?? '读取会话列表失败' })
          return
        }
        setSessionRows({ kind: 'ready', value: result.sessions ?? [] })
      },
    )
  }

  /** One target directory's creation support, probed when the operator asks for a fresh workspace there. */
  function loadCreate(path: string): void {
    const held = creates[path]
    if (held !== undefined && held.kind !== 'failed') return
    setCreates((prev) => ({ ...prev, [path]: { kind: 'loading' } }))
    askOption(
      () => operations.createWorkspace(request.id, path),
      (result) => {
        setCreates((prev) => ({
          ...prev,
          [path]:
            result.ok === true
              ? { kind: 'ready', value: result.create }
              : { kind: 'failed', message: result.message ?? '探测该仓库失败' },
        }))
      },
    )
  }

  /** Expand one field's selector with a fresh search, so a query typed for another field never filters the next one; the option's own data is fetched now, not before the card was usable. */
  function openSection(name: Section) {
    setQuery('')
    if (name === 'model' || name === 'effort') loadModels()
    else if (name === 'workspace') loadWorkspaces()
    else if (name === 'session') loadSessions()
    nav.reset()
    nav.push(name)
  }

  /** The ONE effective workspace verdict, shared by the summary row AND the submit payload: this pick -> the retry's previous pick -> origin. Display and payload must never disagree - a card that shows "Other" must not submit "origin". The host resolves the id when the operator confirms. */
  function effectiveWorkspace(): string {
    if (wsPick !== null) return wsPick
    return previousWorkspace ?? 'origin'
  }

  /** The catalog's entry for one route, when it advertises it. */
  function catalogModel(provider: string, model: string): ModelEntry | null {
    for (const group of catalogView?.groups ?? []) {
      if (group.id !== provider) continue
      for (const entry of group.models) {
        if (entry.id === model) return entry
      }
    }
    return null
  }

  /** The catalog's display name for one reasoning effort, else the raw id. */
  function effortText(provider: string, model: string, effortId: string): string {
    const entry = catalogModel(provider, model)
    for (const effort of entry?.reasoning?.efforts ?? []) {
      if (effort.id === effortId) return effort.name
    }
    return effortId
  }

  /** Name a route as the full catalog labels it, effort included. */
  function routeText(route: RouteWire | null | undefined, fallbackText: string): string {
    if (!route) return fallbackText
    const entry = catalogModel(route.provider, route.model)
    const parts: string[] = []
    if (entry) parts.push(entry.name)
    parts.push(`${route.provider}/${route.model}`)
    if (route.reasoningEffort) {
      parts.push(`强度 ${effortText(route.provider, route.model, route.reasoningEffort)}`)
    }
    return parts.join(' · ')
  }

  /** The preset row matching an id, when the registry still lists it. */
  function presetOption(id: string): PresetWire | null {
    for (const option of presetBlock?.options ?? []) {
      if (option.id === id) return option
    }
    return null
  }

  function presetModelPolicy(
    preset: PresetChoice = effectivePreset,
  ): PresetModelPolicyWire | undefined {
    const id = preset.kind === 'preset' ? preset.id : presetBlock?.inherited
    return id === undefined ? undefined : (presetOption(id)?.models ?? undefined)
  }

  function modelProviderAllowed(
    provider: string | undefined,
    preset: PresetChoice = effectivePreset,
  ): boolean {
    const policy = presetModelPolicy(preset)
    if (provider === undefined) return policy?.allowProviders === undefined
    if (policy?.allowProviders !== undefined && !policy.allowProviders.includes(provider))
      return false
    const exclusiveOwners = presetBlock?.exclusiveProviders?.[provider]
    if (exclusiveOwners === undefined) return true
    const presetId = preset.kind === 'preset' ? preset.id : presetBlock?.inherited
    return presetId !== undefined && exclusiveOwners.includes(presetId)
  }

  /** The preset that would bind the model, named for the preset-decided row. */
  function targetPresetName(): string {
    return effectivePreset.kind === 'preset' ? presetName(effectivePreset.id) : '目标预设'
  }

  /** Whether a target preset owns its model routes: it declares allowed providers, so it also binds the model itself. */
  function presetRestricted(preset: PresetChoice = effectivePreset): boolean {
    return presetModelPolicy(preset)?.allowProviders !== undefined
  }

  /** Whether two picks name the same model, whatever effort they carry: a model verdict survives an effort change. */
  function sameModel(left: ModelChoice, right: ModelChoice): boolean {
    if (left.kind !== right.kind) return false
    if (left.kind !== 'model' || right.kind !== 'model') return true
    return left.provider === right.provider && left.model === right.model
  }

  /** Whether two picks name the same preset target, so a preset-scoped verdict still applies. */
  function samePreset(left: PresetChoice, right: PresetChoice): boolean {
    if (left.kind === 'preset' && right.kind === 'preset') return left.id === right.id
    return left.kind === right.kind
  }

  /** Whether two picks carry the same effort, so an effort verdict still applies. */
  function sameEffort(left: ModelChoice, right: ModelChoice): boolean {
    return (
      (left.kind === 'model' ? left.reasoningEffort : undefined) ===
      (right.kind === 'model' ? right.reasoningEffort : undefined)
    )
  }

  /** Whether one model choice is usable under a preset. A preset-decided choice needs a preset that owns its models. */
  function choiceAllowed(candidate: ModelChoice, preset: PresetChoice = effectivePreset): boolean {
    if (candidate.kind === 'preset') return presetRestricted(preset)
    if (candidate.kind === 'model') return modelProviderAllowed(candidate.provider, preset)
    const provider =
      candidate.kind === 'inherit' ? request.inherited?.provider : request.fallback?.provider
    return modelProviderAllowed(provider, preset)
  }

  /** The route a target preset can start from, in order: the held choice, the deployment default, the preset's declared model, then the preset itself. */
  function presetDefaultChoice(preset: PresetChoice): ModelChoice {
    const wanted: ModelChoice = request.defaultChoice ?? { kind: 'inherit' }
    if (choiceAllowed(wanted, preset)) return wanted
    const deployment: ModelChoice = { kind: 'default' }
    if (choiceAllowed(deployment, preset)) return deployment
    const declared = presetModelPolicy(preset)?.default
    if (declared !== undefined && modelProviderAllowed(declared.provider, preset)) {
      return { kind: 'model', ...declared }
    }
    if (presetRestricted(preset)) return { kind: 'preset' }
    const catalogRoute = (catalogView?.groups ?? [])
      .filter((group) => modelProviderAllowed(group.id, preset))
      .flatMap((group) => group.models.map((model) => ({ provider: group.id, model: model.id })))[0]
    return catalogRoute === undefined ? wanted : { kind: 'model', ...catalogRoute }
  }

  function selectPreset(preset: PresetChoice) {
    setPresetPick(preset)
    if (modelFixed) return
    const held = effectiveChoice
    setChoice(choiceAllowed(held, preset) ? held : presetDefaultChoice(preset))
  }

  function presetName(id: string): string {
    const row = presetOption(id)
    const name = row?.name
    return name !== undefined && name !== '' ? name : id
  }

  /** The route the effort section edits, when its model advertises efforts. */
  function effortRoute(): RouteWire | null {
    if (modelFixed) return fixedModel
    if (effectiveChoice.kind === 'preset') return null
    if (effectiveChoice.kind === 'model') return effectiveChoice
    if (effectiveChoice.kind === 'inherit') return request.inherited ?? null
    return request.fallback ?? null
  }

  /** Adopt an effort for the current model choice. Inherit/default picks become explicit model choices: an inherited route with a changed effort is exactly that route with the effort spelled out. */
  function pickEffort(effortId: string) {
    const route = effortRoute()
    if (!route) {
      nav.reset()
      return
    }
    setChoice({
      kind: 'model',
      provider: route.provider,
      model: route.model,
      reasoningEffort: effortId,
    })
    nav.reset()
  }

  /** Why the host's preset policy refused the route the card started from, while that preset is still the target. */
  function policyIssue(held: ModelChoice): string | null {
    if (request.defaultChoiceIssue === undefined) return null
    const policyPreset = presetBlock === null ? null : presetBlock.default
    if (policyPreset !== null && !samePreset(effectivePreset, policyPreset)) return null
    return sameModel(effectiveChoice, held) ? request.defaultChoiceIssue : null
  }

  /** Why the catalog proved the route the card started from gone, while the part it judges stays selected. */
  function catalogRouteIssue(held: ModelChoice): string | null {
    if (catalogVerdict === null || !sameModel(effectiveChoice, held)) return null
    if (catalogVerdict.reason === 'effort' && !sameEffort(effectiveChoice, held)) return null
    return catalogVerdict.message
  }

  /** Every verdict on the route the card started from: a preset's policy and the catalog's evidence are independent. */
  function defaultRouteIssue(): string | null {
    if (modelFixed) return null
    const held = request.defaultChoice ?? { kind: 'inherit' }
    return policyIssue(held) ?? catalogRouteIssue(held)
  }

  const modelIssue = defaultRouteIssue()
  const targetModelIssue =
    !modelFixed && !choiceAllowed(effectiveChoice) ? '所选模型不适用于目标预设，请重新选择' : null
  const selectedPresetRow =
    effectivePreset.kind === 'preset' ? presetOption(effectivePreset.id) : null
  const presetIssue =
    presetBlock && presetPick === null && presetBlock.defaultIssue ? presetBlock.defaultIssue : null
  const issueText = [modelIssue, targetModelIssue, presetIssue].filter(Boolean).join('；') || null

  /** Send the final verdict to the host: model choice, preset, workspace, review. */
  function finalize() {
    if (busy) return
    if (mode === 'session') {
      if (sessionPick === null) {
        setError('先选一个要投递的会话')
        return
      }
      setBusy(true)
      operations
        .choose(request.id, { mode: 'session', sessionId: sessionPick })
        .then((result) => {
          if (result.ok) {
            onSettled()
            return undefined
          }
          setBusy(false)
          setError(
            result.message !== undefined && result.message !== '' ? result.message : '选择提交失败',
          )
          return undefined
        })
        .catch((err: unknown) => {
          setBusy(false)
          setError(errorMessage(err))
        })
      return
    }
    if (issueText !== null) {
      setError(issueText)
      return
    }
    setBusy(true)
    const payload: Record<string, unknown> = modelFixed
      ? { kind: 'inherit' }
      : { ...effectiveChoice }
    if (request.switchWorkspace === true || request.createWorkspace === true)
      payload.workspace = effectiveWorkspace()
    if (createPick !== null) {
      payload.createWorkspace = {
        ...(createName.trim().length === 0 ? {} : { name: createName.trim() }),
        ...(createPick.from === undefined ? {} : { from: createPick.from }),
      }
    }
    if (presetBlock) payload.preset = effectivePreset
    if (reviewOffer) payload.review = { enabled: review.enabled, rounds: review.rounds }
    if (request.agency?.team === true && agency.team) payload.team = true
    if (request.agency?.goal === true && agency.goal) payload.goal = true
    operations
      .choose(request.id, payload)
      .then((result) => {
        if (result.ok) {
          onSettled()
          return undefined
        }
        setBusy(false)
        setError(
          result.message !== undefined && result.message !== '' ? result.message : '选择提交失败',
        )
        return undefined
      })
      .catch((err: unknown) => {
        setBusy(false)
        setError(errorMessage(err))
      })
  }

  /** Best-effort cancel: settle the card whatever the channel answers. */
  function cancel(): Promise<void> {
    if (busy) return Promise.resolve()
    setBusy(true)
    return operations.cancel(request.id).then(
      () => {
        onSettled()
        return undefined
      },
      () => {
        onSettled()
        return undefined
      },
    )
  }

  const modelValue = modelFixed
    ? routeText(fixedModel, '由 --model 指定')
    : effectiveChoice.kind === 'model'
      ? routeText(effectiveChoice, `${effectiveChoice.provider}/${effectiveChoice.model}`)
      : effectiveChoice.kind === 'default'
        ? routeText(request.fallback, '部署默认模型')
        : effectiveChoice.kind === 'preset'
          ? '由目标预设决定'
          : routeText(request.inherited, '沿用本会话的模型与强度')

  const effortRouteCard = effortRoute()
  const effortEntryCard = effortRouteCard
    ? catalogModel(effortRouteCard.provider, effortRouteCard.model)
    : null
  const hasEfforts =
    catalogView === null
      ? effortRouteCard?.reasoningEffort !== undefined
      : (effortEntryCard?.reasoning?.efforts?.length ?? 0) > 0
  const effortValue =
    effortRouteCard && effortRouteCard.reasoningEffort
      ? `强度 ${effortText(
          effortRouteCard.provider,
          effortRouteCard.model,
          effortRouteCard.reasoningEffort,
        )}`
      : '模型默认强度'

  let presetValue: string | null = null
  if (presetBlock) {
    if (effectivePreset.kind === 'preset') {
      presetValue =
        presetName(effectivePreset.id) +
        (selectedPresetRow === null || selectedPresetRow.broken ? '（不可用）' : '')
    } else if (!presetBlock.inherited) {
      presetValue = '继承当前（无预设）'
    } else {
      const inheritedPresetRow = presetOption(presetBlock.inherited)
      presetValue = `继承当前 · ${presetName(
        presetBlock.inherited,
      )}${inheritedPresetRow === null || inheritedPresetRow.broken ? '（不可用）' : ''}`
    }
  }

  const workspaceOffered =
    fixedWorkspace !== null || request.switchWorkspace === true || request.createWorkspace === true
  let wsValue: string
  let wsChangeable: boolean
  if (fixedWorkspace) {
    wsValue = `${fixedWorkspace.title}（${fixedWorkspace.path}）`
    wsChangeable = false
  } else if (createPick !== null) {
    wsValue = createValue()
    wsChangeable = true
  } else if (workspaceOffered) {
    const effectiveCard = effectiveWorkspace()
    const pickedCard =
      (workspaceList ?? []).find((w) => w.id === effectiveCard) ??
      (request.previous?.workspace?.id === effectiveCard ? request.previous.workspace : undefined)
    wsValue = pickedCard
      ? `${pickedCard.title}（${pickedCard.path}）`
      : effectiveCard === 'origin'
        ? `原工作区（${request.origin ? request.origin.path : ''}）`
        : effectiveCard
    wsChangeable = true
  } else {
    wsValue = `原工作区（${request.origin ? request.origin.path : ''}）`
    wsChangeable = false
  }
  const showWorkspace = workspaceOffered

  const reviewRow =
    reviewOffer === null ? null : (
      <label
        key="review"
        htmlFor={reviewFixed ? undefined : 'dsh-handoff-review-toggle'}
        className={cn(
          'dshx:flex dshx:min-h-11 dshx:items-center dshx:gap-2.5 dshx:px-2 dshx:py-1.5',
          reviewFixed ? 'dshx:cursor-default' : 'dshx:cursor-pointer',
        )}
      >
        <span className={FIELD_LABEL_CLASS}>{REVIEW_LABEL}</span>
        <span className={FIELD_VALUE_CLASS}>
          {reviewFixed ? (
            <Badge variant="brand" className="dshx:shrink-0">
              {FLAG_BADGE}
            </Badge>
          ) : null}
          {review.enabled ? `最多 ${review.rounds} 轮` : '关闭'}
        </span>
        {reviewFixed ? null : (
          <Switch
            id="dsh-handoff-review-toggle"
            checked={review.enabled}
            onCheckedChange={(checked) => setReview({ enabled: checked, rounds: review.rounds })}
            className="dshx:shrink-0"
          />
        )}
      </label>
    )

  /** One execution-shape switch the composition can honour; absent services keep their row off the card. */
  function agencyRow(key: 'team' | 'goal', label: string, onText: string) {
    if (request.agency?.[key] !== true) return null
    return (
      <label
        key={key}
        htmlFor={`dsh-handoff-${key}-toggle`}
        className={cn(
          'dshx:flex dshx:min-h-11 dshx:cursor-pointer dshx:items-center dshx:gap-2.5 dshx:px-2 dshx:py-1.5',
        )}
      >
        <span className={FIELD_LABEL_CLASS}>{label}</span>
        <span className={FIELD_VALUE_CLASS}>{agency[key] ? onText : '关闭'}</span>
        <Switch
          id={`dsh-handoff-${key}-toggle`}
          checked={agency[key]}
          onCheckedChange={(checked) => setAgency({ ...agency, [key]: checked })}
          className="dshx:shrink-0"
        />
      </label>
    )
  }

  const modeToggle =
    request.deliveryAvailable !== true ? undefined : (
      <button
        type="button"
        aria-label="目标：新建或投递"
        aria-pressed={mode === 'session'}
        title={
          mode === 'new' ? '目标：新建会话（点击改为投递）' : '目标：投递已有会话（点击改为新建）'
        }
        disabled={busy}
        onClick={() => {
          const next = mode === 'new' ? 'session' : 'new'
          setMode(next)
          setError(null)
          if (next === 'session') loadSessions()
        }}
        className={cn(
          'dshx:mr-1 dshx:inline-flex dshx:h-7 dshx:shrink-0 dshx:cursor-pointer dshx:items-center',
          'dshx:gap-0.5 dshx:rounded-full dshx:border dshx:border-border-strong dshx:bg-surface-2',
          'dshx:p-0.5 dshx:text-2xs dshx:pointer-coarse:min-h-11 dshx:disabled:opacity-50',
        )}
      >
        <span
          className={cn(
            'dshx:rounded-full dshx:px-2 dshx:py-0.5',
            mode === 'new' ? 'dshx:bg-fg dshx:font-medium dshx:text-bg' : 'dshx:text-fg-muted',
          )}
        >
          新建
        </span>
        <span
          className={cn(
            'dshx:rounded-full dshx:px-2 dshx:py-0.5',
            mode === 'session' ? 'dshx:bg-fg dshx:font-medium dshx:text-bg' : 'dshx:text-fg-muted',
          )}
        >
          投递
        </span>
      </button>
    )

  /** The picked delivery target, named for the summary row. */
  function sessionValue(): string {
    const picked = (sessionList ?? []).find((session) => session.id === sessionPick)
    if (picked === undefined) return sessionRows.kind === 'loading' ? '正在读取会话列表…' : '未选择'
    return `${picked.title ?? '(无标题会话)'}（${picked.id}）`
  }

  function sessionBody() {
    const sessions = sessionList
    if (sessions === null) {
      return (
        <div className={EMPTY_CLASS}>
          {sessionRows.kind === 'failed' ? sessionRows.message : '正在读取会话列表…'}
        </div>
      )
    }
    const needle = query.trim().toLowerCase()
    const filtered = sessions.filter((session) => {
      if (needle.length === 0) return true
      return `${session.title ?? ''} ${session.id} ${session.cwd ?? ''}`
        .toLowerCase()
        .includes(needle)
    })
    return (
      <div className="dshx:flex dshx:flex-col">
        {searchBox('搜索会话标题 / 路径…')}
        {sessions.length === 0 ? (
          <div className={EMPTY_CLASS}>
            没有可投递的会话：其它会话要么是 subagent，要么还没建立。
          </div>
        ) : filtered.length === 0 ? (
          <div className={EMPTY_CLASS}>没有匹配的会话</div>
        ) : (
          filtered.map((session) => {
            const tail = (session.cwd ?? '').split('/').filter(Boolean).slice(-2).join('/')
            const marks = [
              session.running ? '运行中' : undefined,
              session.blank ? '空白' : undefined,
              session.live ? undefined : '冷会话',
            ].filter(Boolean)
            return (
              <Entry
                key={`s:${session.id}`}
                label={session.title ?? '(无标题会话)'}
                description={[tail, session.id, ...marks].filter(Boolean).join(' · ')}
                badge={sessionPick === session.id ? CURRENT_BADGE : undefined}
                busy={busy}
                onPick={() => {
                  setSessionPick(session.id)
                  nav.reset()
                }}
              />
            )
          })
        )}
      </div>
    )
  }

  function summaryBody() {
    return (
      <div className="dshx:divide-y dshx:divide-border">
        {mode === 'session' ? (
          <FieldRow
            label="会话"
            value={sessionValue()}
            changeable
            busy={busy}
            onOpen={() => openSection('session')}
          />
        ) : (
          <>
            <FieldRow
              label="模型"
              value={modelValue}
              badge={modelFixed ? FLAG_BADGE : undefined}
              changeable={!modelFixed}
              busy={busy}
              onOpen={() => openSection('model')}
            />
            {hasEfforts ? (
              <FieldRow
                label="思考强度"
                value={effortValue}
                changeable={!modelFixed}
                busy={busy}
                onOpen={() => openSection('effort')}
              />
            ) : null}
            {presetValue !== null ? (
              <FieldRow
                label="Preset"
                value={presetValue}
                changeable
                busy={busy}
                onOpen={() => openSection('preset')}
              />
            ) : null}
            {showWorkspace ? (
              <FieldRow
                label="工作区"
                value={wsValue}
                badge={fixedWorkspace ? FLAG_BADGE : undefined}
                changeable={wsChangeable}
                busy={busy}
                onOpen={() => openSection('workspace')}
              />
            ) : null}
            {reviewRow}
            {agencyRow('team', 'Agent team', '新会话启用 Team 模式')}
            {agencyRow('goal', 'Goal', '按任务创建并激活 goal')}
          </>
        )}
      </div>
    )
  }

  function searchBox(placeholder: string) {
    return (
      <div className="dshx:px-2.5 dshx:pb-2 dshx:pt-1">
        <Input
          value={query}
          placeholder={placeholder}
          aria-label={placeholder}
          autoFocus={!COARSE}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
    )
  }

  function modelBody() {
    const needle = query.trim().toLowerCase()
    const groups: CatalogGroup[] = []
    for (const group of catalogView?.groups ?? []) {
      if (!modelProviderAllowed(group.id)) continue
      const kept = group.models.filter((model) => {
        const haystack =
          `${model.name} ${model.id} ${model.description ?? ''} ${group.name}`.toLowerCase()
        return needle.length === 0 || haystack.includes(needle)
      })
      if (kept.length > 0) groups.push({ id: group.id, name: group.name, models: kept })
    }
    const failures = (catalogView?.failures ?? []).filter((failure) => {
      if (!modelProviderAllowed(failure.id)) return false
      if (needle.length === 0) return true
      return `${failure.name} ${failure.id} ${failure.message}`.toLowerCase().includes(needle)
    })

    return (
      <div className="dshx:flex dshx:flex-col">
        {searchBox('搜索模型 / 厂商…')}
        {modelProviderAllowed(request.inherited?.provider) ? (
          <Entry
            label={INHERIT_LABEL}
            description={routeText(request.inherited, '沿用本会话的模型与强度')}
            badge={isCurrentModel(effectiveChoice, 'inherit') ? CURRENT_BADGE : undefined}
            busy={busy}
            onPick={() => {
              setChoice({ kind: 'inherit' })
              nav.reset()
            }}
          />
        ) : null}
        {modelProviderAllowed(request.fallback?.provider) ? (
          <Entry
            label={DEFAULT_LABEL}
            description={routeText(request.fallback, '部署默认模型')}
            badge={isCurrentModel(effectiveChoice, 'default') ? CURRENT_BADGE : undefined}
            busy={busy}
            onPick={() => {
              setChoice({ kind: 'default' })
              nav.reset()
            }}
          />
        ) : null}
        {presetRestricted() ? (
          <Entry
            label={PRESET_MODEL_LABEL}
            description={`由 ${targetPresetName()} 绑定它自己的默认模型`}
            badge={effectiveChoice.kind === 'preset' ? CURRENT_BADGE : undefined}
            busy={busy}
            onPick={() => {
              setChoice({ kind: 'preset' })
              nav.reset()
            }}
          />
        ) : null}
        <div className={DIVIDER_CLASS} />
        {catalogView === null ? (
          <div className={EMPTY_CLASS}>
            {catalog.kind === 'failed' ? catalog.message : '正在加载模型目录…'}
          </div>
        ) : groups.length === 0 && failures.length === 0 ? (
          <div className={EMPTY_CLASS}>
            {needle.length > 0 ? '没有匹配的模型' : '没有可用的模型'}
          </div>
        ) : (
          <>
            {groups.map((group) => (
              <div key={`g:${group.id}`}>
                <div className={GROUP_TITLE_CLASS}>{group.name}</div>
                {group.models.map((model) => {
                  const description: string[] = []
                  if (model.name !== model.id) description.push(model.id)
                  if (model.description) description.push(model.description)
                  if (model.reasoning?.defaultEffort) {
                    let defaultName: string = model.reasoning.defaultEffort
                    for (const effort of model.reasoning.efforts ?? []) {
                      if (effort.id === model.reasoning.defaultEffort) {
                        defaultName = effort.name
                        break
                      }
                    }
                    description.push(`默认强度 ${defaultName}`)
                  }
                  return (
                    <Entry
                      key={`m:${group.id}/${model.id}`}
                      label={model.name}
                      description={description.join(' · ') || undefined}
                      badge={
                        isCurrentModel(effectiveChoice, 'model', group.id, model.id)
                          ? CURRENT_BADGE
                          : undefined
                      }
                      busy={busy}
                      onPick={() => {
                        setChoice({ kind: 'model', provider: group.id, model: model.id })
                        if ((model.reasoning?.efforts?.length ?? 0) > 0) nav.push('effort')
                        else nav.reset()
                      }}
                    />
                  )
                })}
              </div>
            ))}
            {failures.length > 0 ? (
              <div>
                <div className={GROUP_TITLE_CLASS}>不可用</div>
                {failures.map((failure) => (
                  <div
                    key={`f:${failure.id}`}
                    className="dshx:flex dshx:flex-col dshx:gap-0.5 dshx:px-2.5 dshx:py-2"
                  >
                    <span className="dshx:text-sm dshx:font-medium dshx:leading-[22px]">
                      {failure.name !== '' ? failure.name : failure.id}
                    </span>
                    <span className="dshx:truncate dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted">
                      {failure.message}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    )
  }

  function effortBody() {
    const routeNow = effortRoute()
    const entryNow = routeNow ? catalogModel(routeNow.provider, routeNow.model) : null
    const efforts = entryNow?.reasoning?.efforts ?? []
    const currentEffort = routeNow?.reasoningEffort
    return (
      <div className="dshx:flex dshx:flex-col">
        {routeNow === null ? null : (
          <Entry
            label="模型默认强度"
            description="不额外指定，由模型自己决定"
            badge={currentEffort === undefined ? CURRENT_BADGE : undefined}
            busy={busy}
            onPick={() => {
              setChoice({ kind: 'model', provider: routeNow.provider, model: routeNow.model })
              nav.reset()
            }}
          />
        )}
        {catalogView === null ? (
          <div className={EMPTY_CLASS}>
            {catalog.kind === 'failed' ? catalog.message : '正在加载思考强度…'}
          </div>
        ) : efforts.length === 0 ? (
          <div className={EMPTY_CLASS}>该模型没有可选的思考强度</div>
        ) : null}
        {efforts.length === 0 ? null : <div className={DIVIDER_CLASS} />}
        {efforts.map((effort) => {
          const marker =
            effort.id === currentEffort
              ? CURRENT_BADGE
              : effort.id === entryNow?.reasoning?.defaultEffort
                ? '默认'
                : undefined
          return (
            <Entry
              key={`e:${effort.id}`}
              label={effort.name}
              description={
                effort.description !== undefined && effort.description !== ''
                  ? effort.description
                  : undefined
              }
              badge={marker}
              busy={busy}
              onPick={() => pickEffort(effort.id)}
            />
          )
        })}
      </div>
    )
  }

  function presetBody() {
    const options = presetBlock?.options ?? []
    const inherited = presetBlock?.inherited
    const inheritedRow = inherited ? presetOption(inherited) : null
    const inheritedUsable = !inherited || (inheritedRow !== null && !inheritedRow.broken)
    return (
      <div className="dshx:flex dshx:flex-col">
        <Entry
          label="继承当前"
          description={
            inherited
              ? inheritedRow
                ? (inheritedRow.name !== undefined && inheritedRow.name !== ''
                    ? inheritedRow.name
                    : inherited) +
                  (inheritedRow.broken ? ` · 不可用：${inheritedRow.broken}` : ' · 原会话当前预设')
                : `${inherited} · 已不在注册表中`
              : '原会话没有挂载预设'
          }
          badge={effectivePreset.kind === 'inherit' ? CURRENT_BADGE : undefined}
          muted={!inheritedUsable}
          busy={busy}
          onPick={() => {
            selectPreset({ kind: 'inherit' })
            nav.reset()
          }}
        />
        <div className={DIVIDER_CLASS} />
        {options.length === 0 ? (
          <div className={EMPTY_CLASS}>没有其他已注册的预设</div>
        ) : (
          options.map((option) => (
            <Entry
              key={`p:${option.id}`}
              label={option.name !== undefined && option.name !== '' ? option.name : option.id}
              description={
                option.broken !== undefined && option.broken !== ''
                  ? `不可用：${option.broken}`
                  : option.description !== undefined && option.description !== ''
                    ? option.description
                    : option.id
              }
              badge={
                effectivePreset.kind === 'preset' && effectivePreset.id === option.id
                  ? CURRENT_BADGE
                  : undefined
              }
              muted={option.broken !== undefined}
              busy={busy}
              onPick={() => {
                if (option.broken === undefined) {
                  selectPreset({ kind: 'preset', id: option.id })
                  nav.reset()
                }
              }}
            />
          ))
        )}
      </div>
    )
  }

  /** What the picked target directory supports for a fresh workspace, once its probe answered. */
  function createFor(path: string | undefined): Option<TargetCreateWire | undefined> {
    return path === undefined ? UNASKED : (creates[path] ?? UNASKED)
  }

  /** Clear the create draft: its name and baseline belong to one target repository, so a different target starts from its own defaults. */
  function resetCreateDraft(): void {
    setCreatePick(null)
    setDraftOpen(false)
    setCreateName('')
    setBaselineIndex(0)
  }

  /** The target the workspace row currently names, as the chained form needs it. */
  function pickedTarget(): { id: string; path?: string; title: string } {
    const ws = effectiveWorkspace()
    if (ws === 'origin') {
      return {
        id: 'origin',
        title: request.origin?.title ?? '原工作区',
        path: request.origin?.path,
      }
    }
    const row =
      (workspaceList ?? []).find((entry) => entry.id === ws) ??
      (request.previous?.workspace?.id === ws ? request.previous.workspace : undefined)
    return {
      id: ws,
      title: row?.title ?? ws,
      ...(row?.path === undefined ? {} : { path: row.path }),
    }
  }

  /** The creation request as the summary row spells it: name or automatic, plus the baseline. */
  function createValue(): string {
    if (createPick === null) return '未选择'
    const target = pickedTarget()
    const probe = createFor(target.path)
    const baselines = probe.kind === 'ready' ? (probe.value?.baselines ?? []) : []
    const baseline = baselines[baselineIndex] ?? baselines[0]
    const name = createName.trim().length === 0 ? '自动命名' : createName.trim()
    return `${name} · ${baseline?.label ?? '默认基线'}`
  }

  function workspaceFormBody() {
    const target = pickedTarget()
    const probe = createFor(target.path)
    const create = probe.kind === 'ready' ? probe.value : undefined
    const baselines = create?.baselines ?? []
    return (
      <div className="dshx:flex dshx:flex-col">
        <Entry
          label="直接使用该工作区"
          description={target.title}
          badge={createPick === null ? CURRENT_BADGE : undefined}
          busy={busy}
          onPick={() => {
            setCreatePick(null)
            nav.reset()
          }}
        />
        <div className={DIVIDER_CLASS} />
        <Entry
          label="新建工作区"
          description={
            create === undefined
              ? '先探测该仓库支持哪些基线'
              : create.git
                ? '在该仓库新建 Git worktree'
                : '在该仓库新建 jj 工作区'
          }
          badge={createPick !== null ? CURRENT_BADGE : undefined}
          busy={busy || probe.kind === 'loading' || create?.blocked !== undefined}
          onPick={() => {
            if (target.path !== undefined) loadCreate(target.path)
            setDraftOpen(true)
          }}
        />
        {probe.kind === 'failed' ? <div className={EMPTY_CLASS}>{probe.message}</div> : null}
        {create?.blocked === undefined ? null : <div className={EMPTY_CLASS}>{create.blocked}</div>}
        {draftOpen ? (
          <div className="dshx:flex dshx:flex-col">
            <div className="dshx:px-2.5 dshx:pb-2 dshx:pt-1">
              <Input
                value={createName}
                placeholder="工作区名字（留空自动生成）"
                aria-label="新工作区名字"
                onChange={(event) => setCreateName(event.target.value)}
              />
            </div>
            <div className={GROUP_TITLE_CLASS}>基线</div>
            {probe.kind === 'loading' ? <div className={EMPTY_CLASS}>正在探测该仓库…</div> : null}
            {baselines.map((baseline, index) => (
              <Entry
                key={`b:${baseline.from ?? 'head'}`}
                label={baseline.label}
                badge={index === baselineIndex ? CURRENT_BADGE : undefined}
                busy={busy}
                onPick={() => {
                  setBaselineIndex(index)
                }}
              />
            ))}
            <div className={DIVIDER_CLASS} />
            <Entry
              label="创建并使用该工作区"
              description="建好后新会话直接开在里面"
              busy={busy || baselines.length === 0}
              onPick={() => {
                const baseline = baselines[baselineIndex] ?? baselines[0]
                setCreatePick({
                  ...(createName.trim().length === 0 ? {} : { name: createName.trim() }),
                  ...(baseline?.from === undefined ? {} : { from: baseline.from }),
                })
                nav.reset()
              }}
            />
          </div>
        ) : null}
      </div>
    )
  }

  function workspaceBody() {
    const wsList = workspaceList
    if (wsList === null) {
      return (
        <div className={EMPTY_CLASS}>
          {workspaceRows.kind === 'failed' ? workspaceRows.message : '正在读取工作区…'}
        </div>
      )
    }
    const wsNeedle = query.trim().toLowerCase()
    const wsFiltered = wsList.filter((w) => {
      return wsNeedle.length === 0 || `${w.title} ${w.path}`.toLowerCase().includes(wsNeedle)
    })
    const wsTitleCounts: Record<string, number> = {}
    for (const w of wsList) {
      wsTitleCounts[w.title] = (wsTitleCounts[w.title] ?? 0) + 1
    }
    const effectiveWs = effectiveWorkspace()
    return (
      <div className="dshx:flex dshx:flex-col">
        {searchBox('搜索工作区 / 路径…')}
        <Entry
          label={ORIGIN_LABEL}
          badge={effectiveWs === 'origin' ? CURRENT_BADGE : undefined}
          description={request.origin ? request.origin.path : undefined}
          busy={busy}
          onPick={() => {
            setWsPick('origin')
            resetCreateDraft()
            if (request.createWorkspace === true) nav.push('workspace-form')
            else nav.reset()
          }}
        />
        <div className={DIVIDER_CLASS} />
        {wsFiltered.length === 0 ? (
          <div className={EMPTY_CLASS}>
            {wsNeedle.length > 0 ? '没有匹配的工作区' : '没有其他已注册的工作区'}
          </div>
        ) : (
          wsFiltered.map((w) => {
            const tail = w.path.split('/').filter(Boolean).slice(-2).join('/')
            const label = (wsTitleCounts[w.title] ?? 0) > 1 ? `${w.title} (${tail})` : w.title
            return (
              <Entry
                key={`w:${w.id}`}
                label={label}
                description={w.missing ? `${w.path} · 目录不存在` : w.path}
                muted={w.missing === true}
                badge={effectiveWs === w.id ? CURRENT_BADGE : undefined}
                busy={busy}
                onPick={() => {
                  if (w.missing !== true) {
                    setWsPick(w.id)
                    resetCreateDraft()
                    if (request.createWorkspace === true) nav.push('workspace-form')
                    else nav.reset()
                  }
                }}
              />
            )
          })
        )}
      </div>
    )
  }

  let body
  if (section === 'session') body = sessionBody()
  else if (section === 'workspace-form') body = workspaceFormBody()
  else if (section === 'model') body = modelBody()
  else if (section === 'effort') body = effortBody()
  else if (section === 'preset') body = presetBody()
  else if (section === 'workspace') body = workspaceBody()
  else body = summaryBody()

  const sectionTitle =
    section === 'model'
      ? '新会话使用哪个模型？'
      : section === 'effort'
        ? '思考强度'
        : section === 'preset'
          ? '新会话使用哪个预设？'
          : section === 'workspace'
            ? '新会话开在哪个工作区？'
            : section === 'session'
              ? '投递到哪个会话？'
              : section === 'workspace-form'
                ? '这个工作区要不要再新建一个？'
                : '交接任务'

  const statusLine =
    mode === 'session' ? (error ?? null) : [issueText, error].filter(Boolean).join('；') || null

  /** The dialog can dismiss itself (outside press, Escape): a nested view only steps back, and only the root view cancels the handoff. */
  function handleDialogClose(): void {
    if (section !== null) {
      nav.pop()
      return
    }
    void cancel()
  }

  const footer =
    section !== null && statusLine === null ? undefined : (
      <>
        {statusLine !== null ? (
          <Alert variant="error" className="dshx:mr-auto dshx:min-w-0 dshx:max-w-full">
            {statusLine}
          </Alert>
        ) : null}
        {section === null ? (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                void cancel()
              }}
            >
              取消
            </Button>
            <Button disabled={busy || (mode === 'new' && issueText !== null)} onClick={finalize}>
              开始交接
            </Button>
          </>
        ) : null}
      </>
    )

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleDialogClose()
      }}
      title={sectionTitle}
      description={request.task}
      className="dshx:w-[min(560px,92vw)] dshx:max-h-[72vh]"
      {...(section === null ? {} : { onBack: () => nav.pop(), backLabel: '返回' })}
      {...(section === null && modeToggle !== undefined ? { headerActions: modeToggle } : {})}
      {...(footer === undefined ? {} : { footer })}
    >
      {body}
    </Dialog>
  )
}

/** Root overlay: polls the host channel and mounts the picker on demand. */
function Overlay({ operations }: { operations: Operations }) {
  const [request, setRequest] = useState<ChoiceRequestWire | null>(null)

  /** Close the card only when the settled answer belongs to the card on screen: a settled card's late answer must not close its successor. */
  function settle(requestId: string): void {
    setRequest((current) => (current?.id === requestId ? null : current))
  }

  useEffect(() => {
    let alive = true
    let issued = 0
    let applied = 0
    function tick() {
      const seq = ++issued
      operations
        .pending()
        .then((result) => {
          if (!alive || seq < applied) return undefined
          applied = seq
          const list = 'requests' in result && result.requests !== undefined ? result.requests : []
          setRequest((current) => {
            const held = current === null ? undefined : list.find((row) => row.id === current.id)
            return held ?? list[0] ?? null
          })
          return undefined
        })
        .catch(() => {})
    }
    tick()
    const timer = window.setInterval(tick, POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [operations])

  return (
    <Root>
      {request === null ? null : (
        <Picker
          key={request.id}
          request={request}
          operations={operations}
          onSettled={() => settle(request.id)}
        />
      )}
    </Root>
  )
}

function apply(ctx: DshClientContext) {
  const operations: Operations = {
    pending() {
      return callRpc<PendingResult>('pending', {})
    },
    choose(requestId, choice) {
      return callRpc<RpcResult>('choose', { requestId, choice })
    },
    cancel(requestId) {
      return callRpc<RpcResult>('cancel', { requestId })
    },
    workspaces(requestId) {
      return callRpc<WorkspacesResult>('workspaces', { requestId })
    },
    createWorkspace(requestId, path) {
      return callRpc<CreateResult>('create', { requestId, path })
    },
    sessions(requestId) {
      return callRpc<SessionsResult>('sessions', { requestId })
    },
    models(requestId) {
      return callRpc<ModelsResult>('models', { requestId })
    },
  }
  ctx.slots.inject('shell.overlay', () => {
    return ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'dsh-handoff-picker',
        order: 50,
        inject: () => ({ operations }),
      },
      Overlay,
    )
  })
}

export { apply }
export const inject = ['slots']

export const testHandles = { Picker, Overlay }
