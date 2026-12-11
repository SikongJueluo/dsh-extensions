/**
 * Copy for the delegation-route settings section, shared by the plugin's locale registration,
 * the section itself and the Storybook stories so all three render the same strings.
 * @module dsh-crew/client/messages
 */
import { defineMessages } from '@dsh-extensions/i18n'

export const messages = defineMessages({
  nav: { zh: '委派路由', en: 'Delegation routes' },
  title: { zh: '委派路由', en: 'Delegation routes' },
  intro: {
    zh: 'crew.yaml 是委派策略的唯一真源。保存后立即生效，只影响新建的委派。',
    en: 'crew.yaml is the only source of delegation policy. A save takes effect immediately for new delegations.',
  },
  fileLabel: { zh: '配置文件', en: 'Configuration file' },
  loading: { zh: '正在读取配置…', en: 'Reading the configuration…' },
  loadFailed: { zh: '读取配置失败：{detail}', en: 'Could not read the configuration: {detail}' },
  missingTitle: { zh: '配置文件不存在', en: 'The configuration file is missing' },
  missingBody: {
    zh: '{file} 不存在。本页不会创建它；请先创建该文件并写入 routes，再重新读取。',
    en: '{file} does not exist. This page will not create it; create the file with its routes first, then reload.',
  },
  readOnlyTitle: { zh: '文件只读', en: 'The file is read-only' },
  readOnlySymlink: {
    zh: '配置文件是软链（{file}）。为避免替换链接目标，本页不写入软链。',
    en: 'The configuration file is a symlink ({file}). This page never replaces a link target.',
  },
  readOnlyPermissions: {
    zh: '配置文件不可写（{file}）。检查文件权限后再试。',
    en: 'The configuration file is not writable ({file}). Check its permissions and retry.',
  },
  invalidTitle: { zh: '配置内容无效', en: 'The configuration is invalid' },
  invalidBody: {
    zh: '{detail} — 保存已禁用，修复文件后会自动重新加载。',
    en: '{detail} — saving is disabled; fix the file and it reloads automatically.',
  },
  readOnlyRoutes: { zh: '只读视图', en: 'Read-only view' },
  retry: { zh: '重试', en: 'Retry' },
  routesTitle: { zh: '路由', en: 'Routes' },
  routesHint: {
    zh: '候选按顺序尝试，第一个可用者胜出。',
    en: 'Candidates are tried in order; the first usable one wins.',
  },
  newRoutePlaceholder: { zh: '新路由名称', en: 'New route name' },
  newRouteLabel: { zh: '新增路由的名称', en: 'Name of the route to add' },
  addRoute: { zh: '新增路由', en: 'Add route' },
  routeIdEmpty: { zh: '请输入路由名称。', en: 'Enter a route name.' },
  routeIdInvalid: {
    zh: '路由名只能用小写字母、数字、下划线或连字符，且以字母开头。',
    en: 'Use lowercase letters, digits, underscores or hyphens, starting with a letter.',
  },
  routeIdTaken: { zh: '路由 {id} 已存在。', en: 'Route {id} already exists.' },
  noRoutes: { zh: '还没有路由。新增一个来开始配置。', en: 'No routes yet. Add one to start.' },
  routeActions: { zh: '路由 {id} 的操作', en: 'Actions for route {id}' },
  renameRoute: { zh: '重命名', en: 'Rename' },
  deleteRouteLabel: { zh: '删除路由', en: 'Delete route' },
  selectRouteHint: {
    zh: '选择左侧的路由查看候选。',
    en: 'Select a route on the left to see its candidates.',
  },
  descLabel: { zh: '系统提示描述', en: 'Prompt description' },
  descHint: {
    zh: '模型在路由表里看到的这一行。',
    en: 'The line the model sees in its route table.',
  },
  candidatesLabel: { zh: '候选（按顺序尝试）', en: 'Candidates (tried in order)' },
  candidatesEmpty: {
    zh: '这个路由还没有候选，至少需要一个。',
    en: 'This route has no candidates yet; it needs at least one.',
  },
  addCandidate: { zh: '添加候选', en: 'Add candidate' },
  providerLabel: { zh: '提供商', en: 'Provider' },
  modelLabel: { zh: '模型', en: 'Model' },
  effortLabel: { zh: '思考档位', en: 'Reasoning effort' },
  effortDefault: { zh: '默认', en: 'Default' },
  providerPlaceholder: { zh: '选择提供商', en: 'Select provider' },
  modelPlaceholder: { zh: '选择模型', en: 'Select model' },
  catalogLoading: { zh: '正在读取模型…', en: 'Loading models…' },
  catalogFailed: { zh: '读取模型列表失败：{detail}', en: 'Could not load models: {detail}' },
  catalogUnavailable: {
    zh: '提供商目录不可用：{detail}',
    en: 'The provider catalog is unavailable: {detail}',
  },
  removeCandidate: { zh: '删除候选 {name}', en: 'Delete candidate {name}' },
  candidateActions: { zh: '候选 {name} 的操作', en: 'Actions for candidate {name}' },
  deleteCandidateLabel: { zh: '删除候选', en: 'Delete candidate' },
  moveHandle: { zh: '拖动排序候选 {name}', en: 'Reorder candidate {name}' },
  candidateName: { zh: '{provider} / {model}', en: '{provider} / {model}' },
  candidateUnnamed: { zh: '未完成的候选', en: 'Incomplete candidate' },
  save: { zh: '保存', en: 'Save' },
  saving: { zh: '正在保存…', en: 'Saving…' },
  saved: {
    zh: '已保存，新委派立即使用这份策略。',
    en: 'Saved; new delegations use this policy immediately.',
  },
  reload: { zh: '重新读取', en: 'Reload' },
  conflict: {
    zh: '文件在读取后被外部修改，未写入。草稿已保留。',
    en: 'The file changed after it was read, so nothing was written. The draft is kept.',
  },
  saveInvalid: { zh: '保存被拒绝：{detail}', en: 'The save was rejected: {detail}' },
  saveReadOnly: {
    zh: '保存被拒绝：文件不可写（参见上方的只读说明）。',
    en: 'The save was rejected: the file is not writable (see the read-only note above).',
  },
  saveNeedsRoute: {
    zh: '至少需要一个路由才能保存。',
    en: 'At least one route is needed before saving.',
  },
  saveMissing: {
    zh: '保存被拒绝：配置文件已不存在。',
    en: 'The save was rejected: the configuration file no longer exists.',
  },
  saveFailed: { zh: '保存失败：{detail}', en: 'The save failed: {detail}' },
  acpStatusFailed: {
    zh: '{detail} — 有 ACP 候选还没拿到 preset，暂时不能保存。用「重新读取」重试 ACP 状态。',
    en: '{detail} — ACP candidates have no preset yet, so saving is disabled. Use Reload to retry the ACP status.',
  },
  blockedReloadHint: {
    zh: '重新读取可恢复编辑。',
    en: 'Reload to restore editing.',
  },
  candidateIncomplete: {
    zh: '每个候选都需要提供商和模型，才能保存。',
    en: 'Every candidate needs a provider and a model before saving.',
  },
  routeWithoutCandidate: {
    zh: '路由 {id} 至少需要一个候选，才能保存。',
    en: 'Route {id} needs at least one candidate before saving.',
  },
  a11yInstructions: {
    zh: '按空格拿起候选，用方向键调整顺序，再按空格放下，Esc 取消。',
    en: 'Press space to pick up a candidate, use the arrow keys to move it, press space to drop it, or escape to cancel.',
  },
  a11yDragStart: { zh: '已拿起 {name}', en: 'Picked up {name}' },
  a11yDragOver: { zh: '{name} 移动到第 {index} 位', en: '{name} moved to position {index}' },
  a11yDragEnd: { zh: '已放下 {name}', en: 'Dropped {name}' },
  a11yDragCancel: { zh: '已取消拖动 {name}', en: 'Drag of {name} cancelled' },
})

/** Every message id the section may translate. */
export type MessageKey = keyof typeof messages

/** Translate one catalog key, with `{name}` interpolation parameters. */
export type Translate = (key: MessageKey, params?: Record<string, unknown>) => string

/**
 * Standalone translator for the stories, which render without the host locale service.
 * @param language - Shipped language to read.
 * @returns The catalog's `t` for that language.
 */
export function translator(language: 'zh' | 'en'): Translate {
  return (key, params) => {
    const template = messages[key][language]
    if (params === undefined) return template
    return template.replaceAll(/\{(\w+)\}/gu, (match, name: string) =>
      name in params ? String(params[name]) : match,
    )
  }
}
