# dsh-preset-kit

共享 Preset policy 服务与过滤版模型选择器。此 bundle 替换官方 `ui-model-selection` 客户端行，为其他插件提供运行时 Preset 注册、模型约束及 feature flags。

## 服务 API

```ts
await ctx.presetKit.definePreset({
  id: 'acp',
  name: 'Antigravity (ACP)',
  plugins: [],
  policy: {
    models: {
      allowProviders: ['acp-antigravity'],
      exclusive: true,
      default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
    },
    features: {
      writeAccessUi: false,
      handoffDefaultPreset: 'personal',
    },
  },
})

ctx.presetKit.registerPolicy('personal', {
  features: { writeAccessUi: true },
})

ctx.presetKit.policyFor('acp')
ctx.presetKit.checkModel('acp', { provider: 'deepseek-official', model: 'deepseek-chat' })
```

`definePreset()` 会把声明注册进 `ctx.agentPresets`，Preset 与其策略随调用方 Cordis fiber 卸载；重复定义同一 id 会抛错。`registerPolicy()` 只附加策略，不改已有 preset 的插件树。`dsh-preset-kit` 行的 `config.policies` 覆盖代码注册值：`features` 按 key 合并，`models` 按字段覆盖。

`PresetFeatureMap` 可由消费方通过 `declare module 'dsh-preset-kit'` 扩展；运行时 feature 值限于 JSON scalar（boolean、string、有限 number）。

## 模型隔离

服务在 `/dsh-preset-kit/snapshot` 提供策略快照，并在 `/dsh-preset-kit/select-model` 验证隔离选模。Exclusive preset 的选择只写入当前 Agent 的 session，不更改全局默认模型；`agent/pre-step` 对不符合 allow/exclusive 策略的请求执行 fail-closed 拒绝。当前 DSH `agent/pre-step` 只支持 `{ kind: 'reject' }`，所以拒绝原因记录在 Host 日志，暂不显示在会话消息中。

此 bundle 的 patch 会禁用官方 `id: ui-model-selection` 行。工具栏的模型入口使用宿主原语，空间不足时接受宿主的紧凑模式。菜单挂入 `shell.overlay` 的插件容器，避开停靠输入框的裁切并保留宿主管理的提示浮层层级。可见模型超过四个时，模型页支持按名称、ID、分组名称和描述搜索。

第三方插件沿用模型菜单的子 slot。`conversation.input.model.label` 定制模型标签，`conversation.input.model.options` 承载 Agent Team 开关等入口。DSH 0.2.2-rc.5 的 Agent Team 使用内联开关。需要详情页的贡献可按菜单兼容契约调用 `openPane({ key, title })`，由 `conversation.input.model.pane` 渲染对应条目。入口控件设置 `data-model-menu-pane={key}` 后，从详情返回时焦点会回到该控件。这些贡献继承宿主样式。

在模型页点击或按 Enter 即切换模型。切换成功后，有可调档位的模型会在同一个菜单打开思考强度页。直接关掉菜单会保留新模型和已生效的强度。厂商加载失败和菜单操作错误会显示 Toast，异步操作失败时即使菜单已关闭，也能看到提示。

安装后应在新会话验证模型目录、菜单和 `/model` 选择器。开发时使用 `dev.patch.yml`。

## 客户端模型分组

客户端插件可用 `modelSections` 向模型列表顶部贡献分组。从 `dsh-preset-kit` 导入 `ModelSectionContribution` 类型，通过 Cordis 按需接入服务。

```ts
import type { ModelSectionContribution } from 'dsh-preset-kit'

const section: ModelSectionContribution = {
  id: 'example.mixed-models',
  title: '常用模型',
  load: async () => [
    { provider: 'provider-b', model: 'shared-name' },
    { provider: 'provider-a', model: 'shared-name' },
  ],
}

ctx.inject(['modelSections'], (scope) => {
  scope.effect(() => scope.modelSections?.register(section))
})
```

分组引用已注册的模型，可混排不同厂商。列表保留返回顺序，只显示当前会话的可选项。`load` 收到 `{ sessionId, signal }`，可用 `signal` 取消请求。若贡献的数据或权限会在菜单打开期间变化，通过 `subscribe(sessionId, invalidate)` 通知 preset-kit 清掉旧结果并重新加载。`subscribe` 返回取消订阅函数，`register` 返回注销函数。

## 首批消费方

- `dsh-session-write-access`：`features.writeAccessUi === false` 时隐藏「写入范围」入口。
- `dsh-handoff`：`features.handoffDefaultPreset` 设定交接目标 preset，模型选项按该 preset 的 `models.allowProviders` 过滤；Host 在创建执行会话前再次校验最终模型。

消费方未安装 `dsh-preset-kit` 时沿用各自原有行为。
