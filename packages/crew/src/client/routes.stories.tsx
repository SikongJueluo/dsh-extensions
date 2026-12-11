/**
 * Storybook fixtures for the delegation-route page, one story per state the page can open in.
 * @module dsh-crew/client/routes.stories
 */
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Root } from '@dsh-extensions/ui'
import { translator } from './messages'
import { RoutesPage, type Operations, type SaveState } from './routes'
import type { ConfigReadView, CrewModelView, CrewPolicy } from '../protocol'

const FILE = '/home/you/.dsh/crew.yaml'
const REVISION = '9f2c4d1a7b3e6f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708'

const commandModels: CrewModelView[] = [
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    efforts: [
      { id: 'high', name: 'High' },
      { id: 'medium', name: 'Medium' },
    ],
    defaultEffort: 'high',
  },
  {
    id: 'deepseek/deepseek-v4.1-pro',
    name: 'DeepSeek V4.1 Pro',
    efforts: [{ id: 'high', name: 'High' }],
    defaultEffort: 'high',
  },
]

const acpModels: CrewModelView[] = [{ id: 'qwen3-coder', name: 'Qwen3 Coder', efforts: [] }]

const policy: CrewPolicy = {
  routes: {
    execute: {
      desc: '用于常规代码执行、文件修改、资料查找和结果可以直接验证的任务；成本较低。',
      candidates: [
        {
          provider: 'command-code',
          model: 'deepseek/deepseek-v4.1-flash',
          reasoningEffort: 'high',
        },
        { provider: 'command-code', model: 'deepseek/deepseek-v4.1-pro' },
      ],
    },
    review: {
      desc: '最强大脑，用于代码审查、设计讨论和复杂推理。',
      candidates: [{ provider: 'acp-qoder', model: 'qwen3-coder', preset: 'acp-qoder' }],
    },
    search: {
      desc: '资料查找与外部信息核对。',
      candidates: [{ provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' }],
    },
  },
}

const operations: Operations = {
  loadConfig: async () => ({
    kind: 'ok',
    value: { file: FILE, exists: true, writable: true, revision: REVISION, policy },
  }),
  saveConfig: async () => ({ kind: 'ok', view: { revision: REVISION, policy } }),
  loadCatalog: async () => ({
    kind: 'ok',
    value: {
      providers: [
        { id: 'command-code', name: 'Command Code' },
        { id: 'acp-qoder', name: 'ACP · Qoder' },
      ],
    },
  }),
  loadProviderCatalog: async (provider) => ({
    kind: 'ok',
    value: { models: provider === 'acp-qoder' ? acpModels : commandModels },
  }),
  loadAcpStatus: async () => ({
    kind: 'ok',
    status: { backends: [{ id: 'qoder', presetId: 'acp-qoder', status: 'ready' }] },
  }),
}

const failingAcpOperations: Operations = {
  ...operations,
  loadAcpStatus: async () => ({ kind: 'failed', message: 'HTTP 502' }),
}

function writableView(overrides: Partial<ConfigReadView> = {}): ConfigReadView {
  return { file: FILE, exists: true, writable: true, revision: REVISION, policy, ...overrides }
}

function Page({
  view,
  initialSaveState,
  initialRouteId,
  ops = operations,
  t = translator('zh'),
}: {
  view: ConfigReadView
  initialSaveState?: SaveState
  initialRouteId?: string
  ops?: Operations
  t?: ReturnType<typeof translator>
}) {
  return (
    <Root className="dshx:@container dshx:flex dshx:w-full dshx:max-w-[min(1120px,100vw)] dshx:flex-col dshx:gap-4 dshx:px-4 dshx:pb-6 dshx:pt-1">
      <RoutesPage
        view={view}
        operations={ops}
        t={t}
        onReload={() => {}}
        initialSaveState={initialSaveState}
        initialRouteId={initialRouteId}
      />
    </Root>
  )
}

const meta = {
  title: 'crew/Delegation routes',
  parameters: { layout: 'padded' },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const Editable: Story = { render: () => <Page view={writableView()} /> }
export const EnglishCopy: Story = {
  render: () => <Page view={writableView()} t={translator('en')} />,
}
export const SecondRoute: Story = {
  render: () => <Page view={writableView()} initialRouteId="review" />,
}
export const ReadOnlySymlink: Story = {
  render: () => <Page view={writableView({ writable: false, reason: 'symlink' })} />,
}
export const ReadOnlyPermissions: Story = {
  render: () => <Page view={writableView({ writable: false, reason: 'permissions' })} />,
}
export const MissingFile: Story = {
  render: () => <Page view={{ file: FILE, exists: false, writable: false }} />,
}
export const InvalidContent: Story = {
  render: () => (
    <Page
      view={{
        file: FILE,
        exists: true,
        writable: true,
        revision: REVISION,
        error: 'config.routes.execute.candidates[0].model: expected a non-empty string',
      }}
    />
  ),
}
export const Conflict: Story = {
  render: () => <Page view={writableView()} initialSaveState={{ status: 'conflict' }} />,
}
export const SaveRejected: Story = {
  render: () => (
    <Page
      view={writableView()}
      initialSaveState={{
        status: 'error',
        code: 400,
        message: 'config.routes.execute.candidates[0].model: expected a non-empty string',
      }}
    />
  ),
}
export const AcpStatusFailed: Story = {
  render: () => (
    <Page
      ops={failingAcpOperations}
      view={writableView({
        policy: {
          routes: {
            review: {
              desc: 'ACP 后端的 preset 只能从 status 路由得到。',
              candidates: [{ provider: 'acp-qoder', model: 'qwen3-coder' }],
            },
          },
        },
      })}
    />
  ),
}
export const SaveForbidden: Story = {
  render: () => (
    <Page
      view={writableView()}
      initialSaveState={{ status: 'blocked', code: 403, message: 'read-only' }}
    />
  ),
}
export const FieldError: Story = {
  render: () => (
    <Page
      view={writableView()}
      initialSaveState={{
        status: 'error',
        code: 400,
        message: 'config.routes.execute.candidates[1].model: expected a non-empty string',
      }}
    />
  ),
}
export const EmptyCandidates: Story = {
  render: () => (
    <Page
      view={writableView({
        policy: { routes: { execute: { desc: '仅占位，没有候选。', candidates: [] } } },
      })}
    />
  ),
}
export const IncompleteCandidate: Story = {
  render: () => (
    <Page
      view={writableView({
        policy: {
          routes: {
            execute: { desc: '缺模型。', candidates: [{ provider: 'command-code', model: '' }] },
          },
        },
      })}
    />
  ),
}
