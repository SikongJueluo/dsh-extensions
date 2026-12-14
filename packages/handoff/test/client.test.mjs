// @vitest-environment jsdom
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false })

const React = (await import('react')).default
const act = React.act
const { testHandles: T, apply, inject } = await import('../src/client/index.tsx')

const CATALOG = {
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'chat', name: 'Chat' },
        {
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'low',
          },
        },
      ],
    },
  ],
}

function request(overrides = {}) {
  return {
    id: 'req-1',
    task: '交接任务：修好构建',
    inherited: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
    fallback: { provider: 'deepseek', model: 'chat' },
    defaultChoice: { kind: 'inherit' },
    preset: {
      options: [{ id: 'preset-a', name: 'Preset A' }],
      default: { kind: 'inherit' },
    },
    review: { defaultRounds: 5 },
    origin: { id: 'origin', title: 'origin', path: '/repo' },
    switchWorkspace: false,
    createWorkspace: false,
    deliveryAvailable: false,
    ...overrides,
  }
}

function operations({ catalog = CATALOG, workspaces = [], sessions = [], create } = {}) {
  return {
    pending: vi.fn(async () => ({ requests: [] })),
    choose: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(async () => ({ ok: true })),
    workspaces: vi.fn(async () => ({ ok: true, workspaces })),
    createWorkspace: vi.fn(async () => ({ ok: true, create })),
    sessions: vi.fn(async () => ({ ok: true, sessions })),
    models: vi.fn(async () => ({
      ok: true,
      groups: catalog.groups,
      failures: catalog.failures ?? [],
    })),
  }
}

let container
let root

function textOf(node) {
  return node.textContent ?? ''
}

function buttons() {
  return [...container.querySelectorAll('button')]
}

function buttonWith(text) {
  return buttons().find(
    (button) => button.textContent.includes(text) || button.getAttribute('aria-label') === text,
  )
}

function changeButton(label) {
  const field = [...container.querySelectorAll('span')].find((node) => node.textContent === label)
  return field.parentElement.querySelector('button')
}

async function renderPicker(ops, req) {
  await act(async () => {
    root = createRoot(container)
    root.render(
      React.createElement(T.Picker, {
        request: req,
        operations: ops,
        onSettled: () => {},
      }),
    )
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

describe('registration', () => {
  it('keeps the shell.overlay contract and module inject list', () => {
    let registration
    const ctx = {
      effect(effect) {
        effect()
      },
      slots: {
        inject(_name, callback) {
          callback()
        },
        register(options, component) {
          registration = { options, component }
        },
      },
      remote: {},
    }
    apply(ctx)
    expect(registration.options).toMatchObject({
      name: 'shell.overlay',
      id: 'dsh-handoff-picker',
      order: 50,
    })
    expect(inject).toEqual(['slots'])
  })
})

describe('confirmation card', () => {
  it('shows the task and the inherited model without a wizard step', async () => {
    await renderPicker(operations(), request())
    const text = textOf(container)
    expect(text).toContain('交接任务：修好构建')
    expect(text).toContain('deepseek/chat')
    expect(buttonWith('开始交接')).toBeDefined()
  })

  it('submits the host-resolved default exactly once', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    const submit = buttonWith('开始交接')
    await act(async () => {
      submit.click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledTimes(1)
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      review: { enabled: false, rounds: 5 },
    })
  })

  it('blocks submission when the remembered default is stale', async () => {
    const ops = operations()
    await renderPicker(ops, request({ defaultChoiceIssue: '模型已不可用，请重新选择' }))
    const text = textOf(container)
    expect(text).toContain('模型已不可用，请重新选择')
    const submit = buttonWith('开始交接')
    expect(submit.disabled).toBe(true)
    await act(async () => {
      submit.click()
      await Promise.resolve()
    })
    expect(ops.choose).not.toHaveBeenCalled()
  })

  it('filters the model list through the restored search box', async () => {
    await renderPicker(operations(), request())
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    const search = container.querySelector('input[placeholder="搜索模型 / 厂商…"]')
    expect(search).not.toBeNull()
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setValue.call(search, 'zzz')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('没有匹配的模型')
    await act(async () => {
      setValue.call(search, 'chat')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('Chat')
  })

  it('Escape collapses an open selector before it cancels the card', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    const change = buttonWith('更改')
    expect(change).toBeDefined()
    await act(async () => {
      change.click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('开始交接')
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await Promise.resolve()
    })
    expect(ops.cancel).not.toHaveBeenCalled()
    expect(textOf(container)).toContain('开始交接')
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await Promise.resolve()
    })
    expect(ops.cancel).toHaveBeenCalledWith('req-1')
  })

  it('cancels through the host channel', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    const cancel = buttonWith('取消')
    await act(async () => {
      cancel.click()
      await Promise.resolve()
    })
    expect(ops.cancel).toHaveBeenCalledWith('req-1')
  })

  it('chains a model pick straight into its effort selector', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('Reasoner').click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('开始交接')
    expect(textOf(container)).toContain('High')
    await act(async () => {
      buttonWith('High').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('强度 High')
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'model',
      provider: 'deepseek',
      model: 'reasoner',
      reasoningEffort: 'high',
      preset: { kind: 'inherit' },
      review: { enabled: false, rounds: 5 },
    })
  })

  it('keeps the model default effort reachable from the effort page', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('Reasoner').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('模型默认强度').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('开始交接')
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'model',
      provider: 'deepseek',
      model: 'reasoner',
      preset: { kind: 'inherit' },
      review: { enabled: false, rounds: 5 },
    })
  })

  it('steps back one level from a chained view', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    await act(async () => {
      buttons()
        .find((button) => button.textContent.includes('更改'))
        .click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('Reasoner').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('思考强度')
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('新会话使用哪个模型？')
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('开始交接')
  })

  it('steps back out of a selector without cancelling the handoff', async () => {
    const ops = operations()
    await renderPicker(ops, request())
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('开始交接')
    expect(container.querySelector('[aria-label="Close"]')).toBeNull()
    const back = container.querySelector('[aria-label="返回"]')
    expect(back).not.toBeNull()
    await act(async () => {
      back.click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('开始交接')
    expect(ops.cancel).not.toHaveBeenCalled()
    expect(ops.choose).not.toHaveBeenCalled()
  })

  it('filters models for the target preset and selects its default when the prior route is disallowed', async () => {
    const catalog = {
      groups: [
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
        {
          id: 'acp-antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
        },
      ],
    }
    const ops = operations({ catalog })
    const req = request({
      defaultChoice: { kind: 'model', provider: 'deepseek', model: 'chat' },
      preset: {
        inherited: 'personal',
        options: [
          { id: 'personal' },
          {
            id: 'acp',
            models: {
              allowProviders: ['acp-antigravity'],
              default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
            },
          },
        ],
        default: { kind: 'inherit' },
      },
    })
    await renderPicker(ops, req)
    const presetChange = buttons().filter((button) => button.textContent.includes('更改'))[1]
    await act(async () => {
      presetChange.click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('acp').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('acp-antigravity/gemini-4-neon')
    const modelChange = buttons().find((button) => button.textContent.includes('更改'))
    await act(async () => {
      modelChange.click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('Gemini Neon')
    expect(textOf(container)).not.toContain('DeepSeek')
  })

  it('keeps the current model when the selected preset allows its provider', async () => {
    const ops = operations({
      catalog: {
        groups: [
          { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
          {
            id: 'acp-antigravity',
            name: 'Antigravity',
            models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
          },
        ],
      },
    })
    const req = request({
      defaultChoice: { kind: 'model', provider: 'deepseek', model: 'chat' },
      preset: {
        inherited: 'personal',
        options: [
          { id: 'personal' },
          {
            id: 'acp',
            models: {
              allowProviders: ['deepseek', 'acp-antigravity'],
              default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
            },
          },
        ],
        default: { kind: 'inherit' },
      },
    })
    await renderPicker(ops, req)
    await act(async () => {
      buttons()
        .filter((button) => button.textContent.includes('更改'))[1]
        .click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('acp').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('deepseek/chat')
    await act(async () => {
      buttons()
        .find((button) => button.textContent.includes('更改'))
        .click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('DeepSeek')
    expect(textOf(container)).toContain('Antigravity')
  })

  it('resolves an exclusive source route to the deployment default instead of blocking', async () => {
    const catalog = {
      groups: [
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
        {
          id: 'acp-antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
        },
      ],
    }
    const ops = operations({ catalog })
    const req = request({
      inherited: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
      fallback: { provider: 'deepseek', model: 'chat' },
      defaultChoice: { kind: 'inherit' },
      preset: {
        inherited: 'acp',
        options: [{ id: 'acp' }, { id: 'personal' }],
        exclusiveProviders: { 'acp-antigravity': ['acp'] },
        default: { kind: 'preset', id: 'personal' },
      },
    })
    await renderPicker(ops, req)
    expect(buttonWith('开始交接').disabled).toBe(false)
    expect(textOf(container)).not.toContain('不适用于目标预设')
    expect(textOf(container)).toContain('deepseek/chat')

    await act(async () => {
      buttons()
        .find((button) => button.textContent.includes('更改'))
        .click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('DeepSeek')
    expect(textOf(container)).not.toContain('Gemini Neon')
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({ kind: 'default', preset: { kind: 'preset', id: 'personal' } }),
    )
  })

  it('lets a restricted preset pick its own model when the catalog offers none', async () => {
    const ops = operations({ catalog: { groups: [] } })
    const req = request({
      defaultChoice: { kind: 'inherit' },
      preset: {
        inherited: 'personal',
        options: [
          { id: 'personal' },
          { id: 'acp', models: { allowProviders: ['acp-antigravity'] } },
        ],
        exclusiveProviders: { 'acp-antigravity': ['acp'] },
        default: { kind: 'preset', id: 'acp' },
      },
    })
    await renderPicker(ops, req)
    expect(textOf(container)).toContain('由目标预设决定')
    expect(textOf(container)).not.toContain('不适用于目标预设')
    expect(buttonWith('开始交接').disabled).toBe(false)
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'preset',
      preset: { kind: 'preset', id: 'acp' },
      review: { enabled: false, rounds: 5 },
    })
  })

  it('offers the execution-shape switches the host advertises', async () => {
    const ops = operations()
    await renderPicker(ops, request({ agency: { team: true } }))
    expect(textOf(container)).toContain('Agent team')
    expect(textOf(container)).not.toContain('Goal')
    const toggle = container.querySelector('#dsh-handoff-team-toggle')
    expect(toggle).not.toBeNull()
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      review: { enabled: false, rounds: 5 },
      team: true,
    })
  })

  it('starts the shape switches from the sidecar on a retry', async () => {
    const ops = operations()
    await renderPicker(
      ops,
      request({ agency: { team: true, goal: true }, agencyOn: { team: true } }),
    )
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    const payload = ops.choose.mock.calls[0][1]
    expect(payload.team).toBe(true)
    expect(payload.goal).toBeUndefined()
  })

  it('keeps the execution-shape switches off a composition that cannot honour them', async () => {
    await renderPicker(operations(), request())
    expect(textOf(container)).not.toContain('Agent team')
    expect(textOf(container)).not.toContain('Goal')
    expect(container.querySelector('[aria-label="目标：新建或投递"]')).toBeNull()
  })

  const SESSIONS = [
    {
      id: 's-live',
      title: 'Live one',
      updatedAt: 2,
      running: false,
      live: true,
      blank: false,
      cwd: '/repo/live',
    },
    {
      id: 's-cold',
      title: 'Cold one',
      updatedAt: 1,
      running: true,
      live: false,
      blank: false,
      cwd: '/repo/cold',
    },
  ]

  it('switches to delivery mode and submits the picked session only', async () => {
    const ops = operations({ sessions: SESSIONS })
    await renderPicker(
      ops,
      request({ deliveryAvailable: true, agency: { team: true, goal: true } }),
    )
    const toggle = container.querySelector('[aria-label="目标：新建或投递"]')
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(textOf(container)).toContain('Preset')
    expect(textOf(container)).toContain('自动审核')
    expect(textOf(container)).toContain('Agent team')
    expect(textOf(container)).toContain('Goal')
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('Preset')
    expect(textOf(container)).not.toContain('自动审核')
    expect(textOf(container)).not.toContain('Agent team')
    expect(textOf(container)).not.toContain('Goal')
    expect(textOf(container)).not.toContain('模型')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('Preset')
    expect(textOf(container)).toContain('Agent team')
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('投递到哪个会话？')
    expect(textOf(container)).toContain('运行中')
    expect(textOf(container)).toContain('冷会话')
    await act(async () => {
      buttonWith('Live one').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('Live one（s-live）')
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', { mode: 'session', sessionId: 's-live' })
  })

  it('searches the delivery roster by title and path', async () => {
    const ops = operations({ sessions: SESSIONS })
    await renderPicker(ops, request({ deliveryAvailable: true }))
    const toggle = container.querySelector('[aria-label="目标：新建或投递"]')
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    const search = container.querySelector('input[placeholder="搜索会话标题 / 路径…"]')
    expect(search).not.toBeNull()
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setValue.call(search, 'cold')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('Cold one')
    expect(textOf(container)).not.toContain('Live one')
  })

  it('explains an empty delivery roster and refuses to submit without a pick', async () => {
    const ops = operations({ sessions: [] })
    await renderPicker(ops, request({ deliveryAvailable: true }))
    const toggle = container.querySelector('[aria-label="目标：新建或投递"]')
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('更改').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('没有可投递的会话')
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).not.toHaveBeenCalled()
    expect(textOf(container)).toContain('先选一个要投递的会话')
  })

  const CREATION_OFFER = {
    git: false,
    baselines: [
      { label: '最近已提交层（@-）', from: '@-' },
      { label: '当前工作副本（@，含未提交）', from: '@' },
      { label: 'main', from: 'main' },
      { label: 'dev', from: 'dev' },
    ],
  }

  it('offers a new workspace with the repository baselines', async () => {
    const ops = operations({ create: CREATION_OFFER })
    await renderPicker(ops, request({ switchWorkspace: true, createWorkspace: true }))
    await act(async () => {
      changeButton('工作区').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('原工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('直接使用该工作区')
    await act(async () => {
      buttonWith('新建工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('最近已提交层')
    expect(textOf(container)).toContain('main')
    const name = container.querySelector('input[aria-label="新工作区名字"]')
    expect(name).not.toBeNull()
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setValue.call(name, 'ws-7')
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('main').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('创建并使用该工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('ws-7 · main')
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({
        createWorkspace: { name: 'ws-7', from: 'main' },
        workspace: 'origin',
      }),
    )
  })

  it('drops a pending creation when another workspace is picked', async () => {
    const ops = operations({
      workspaces: [{ id: 'ws-x', title: 'Other', path: '/repo/other', missing: false }],
      create: CREATION_OFFER,
    })
    await renderPicker(ops, request({ switchWorkspace: true, createWorkspace: true }))
    const openWorkspaceRow = async () => {
      await act(async () => {
        changeButton('工作区').click()
        await Promise.resolve()
      })
    }
    await openWorkspaceRow()
    await act(async () => {
      buttonWith('原工作区').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('新建工作区').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('创建并使用该工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).toContain('自动命名')
    await openWorkspaceRow()
    await act(async () => {
      buttonWith('Other').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    await act(async () => {
      buttonWith('返回').click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('自动命名')
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose.mock.calls[0][1].createWorkspace).toBeUndefined()
    expect(ops.choose.mock.calls[0][1].workspace).toBe('ws-x')
  })

  it('keeps the creation entry hidden without a worktree service', async () => {
    await renderPicker(
      operations({
        workspaces: [{ id: 'ws-x', title: 'Other', path: '/repo/other', missing: false }],
      }),
      request({ switchWorkspace: true }),
    )
    await act(async () => {
      changeButton('工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('新建工作区')
    await act(async () => {
      buttonWith('原工作区').click()
      await Promise.resolve()
    })
    expect(textOf(container)).not.toContain('直接使用该工作区')
  })

  it('submits the selected target preset with the target policy default model', async () => {
    const ops = operations({
      catalog: {
        groups: [
          {
            id: 'acp-antigravity',
            name: 'Antigravity',
            models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
          },
        ],
      },
    })
    const req = request({
      defaultChoice: { kind: 'model', provider: 'acp-antigravity', model: 'gemini-4-neon' },
      preset: {
        inherited: 'acp',
        options: [
          {
            id: 'acp',
            models: {
              allowProviders: ['acp-antigravity'],
              default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
            },
          },
        ],
        default: { kind: 'preset', id: 'acp' },
      },
    })
    await renderPicker(ops, req)
    await act(async () => {
      buttonWith('开始交接').click()
      await Promise.resolve()
    })
    expect(ops.choose).toHaveBeenCalledWith('req-1', {
      kind: 'model',
      provider: 'acp-antigravity',
      model: 'gemini-4-neon',
      preset: { kind: 'preset', id: 'acp' },
      review: { enabled: false, rounds: 5 },
    })
  })
})
