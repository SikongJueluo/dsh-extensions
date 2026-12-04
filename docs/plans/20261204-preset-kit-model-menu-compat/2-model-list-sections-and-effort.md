# Loop contract — 自定义模型分组与选模后进入思考强度

## Final goal

让插件能给 preset-kit 的模型列表贡献跨厂商分组，让用户选中模型后在同一个菜单里调整思考强度。

## Starting point

- 第一阶段定义了模型菜单和宿主子 slot。本页更新其中的选模结束行为，以及「最近使用」在 preset-kit 中的展示位置。[第一阶段契约](./1-host-menu-and-slot-parity.md)
- more-providers 通过宿主的 `llm.registerAdapter` 注册模型厂商，并记录主会话实际调用过的模型。preset-kit 从宿主目录读取模型，再按当前会话的 preset 策略筛选。[厂商注册](../../../packages/more-providers/src/providers/registry.ts#L514) · [历史记录](../../../packages/more-providers/src/recent.ts#L147) · [模型目录](../../../packages/preset-kit/src/client/model-directory.ts#L220)

## Minimum closed loop

- preset-kit 开放客户端模型分组注册接口。more-providers 接入后，在 preset-kit 的模型列表顶部显示「最近使用」。原版选择器中的历史入口继续由 more-providers 提供。
- 普通列表、最近使用和搜索结果共用选模流程。切换成功后，有可调档位的模型进入当前菜单的思考强度页，其余模型直接关闭菜单。
- 分组接口处理显示顺序和模型引用。厂商注册归宿主目录，历史和读取权限归 more-providers，当前会话的可见性和选模仍由 preset-kit 负责。

## Interface and decisions

### 模型分组

分组注册接收唯一 ID、标题和加载函数。preset-kit 向加载函数传入当前会话 ID 和取消信号。返回值是按显示顺序排列的 `{ provider, model }` 引用。这里的 `provider` 是宿主厂商 ID，分组可以混排任意厂商的模型。

```ts
modelSections.register({
  id: 'more-providers.recent-models',
  title: '最近使用',
  load: ({ sessionId, signal }) => loadRecentModelRefs({ sessionId, signal }),
})
```

同一个分组可以按顺序返回以下两项。两行分别保留各自的选模目标。

```json
[
  { "provider": "provider-b", "model": "shared-name" },
  { "provider": "provider-a", "model": "shared-name" }
]
```

- more-providers 从现有历史接口读取记录，沿用连接和授权约束。历史只在模型实际用于对话后更新，试切模型不会改变排序。[历史接口](../../../packages/more-providers/src/recent.ts#L114) · [客户端访问约束](../../../packages/more-providers/src/client/recent-access.ts#L37)
- preset-kit 按完整的 `provider + model` 匹配当前可选目录，保留贡献顺序。没有可显示记录时省略该分组。会话切换、授权失效或贡献卸载后，旧加载结果不可用于当前列表。
- more-providers 根据当前选择器是否接收内联分组来选择入口。preset-kit 接收分组时，历史入口位于模型列表内。原版选择器使用独立入口。其他宿主 slot 贡献照常渲染。

### 选择模型与强度

- 点击或按 Enter 即提交选模。切换到不同模型时使用其默认强度。同一模型保留已有强度。具体以现有选模接口返回的生效状态为准。[选模接口](../../../packages/preset-kit/src/client/model-directory.ts#L272)
- 切换成功且本次菜单仍打开时，根据已生效模型的档位进入强度页或关闭菜单。在强度页直接关闭菜单，保留新模型和当前生效强度。切换失败时留在列表并显示错误。
- 菜单关闭后才返回的选模结果不会重新打开菜单，也不会改变后来打开的菜单所在页。

## Acceptance

- 自动验收运行 `pnpm check:quality`。
  1. 历史按顺序包含 `provider-b/shared-name` 和 `provider-a/shared-name` 时，同一分组显示两个可分别选中的模型。当前会话只允许 `provider-a` 时，仅显示其对应行。没有可选记录时省略分组。原版选择器仍通过独立入口访问历史。
  2. 从「最近使用」点击，或从搜索结果按 Enter，成功后在同一菜单显示实际生效模型的强度档位。选档后，当前模型使用所选强度。若直接关闭强度页，选中的模型及生效强度仍保留。
  3. 选中没有可调档位的模型，切换成功后关闭菜单。切换失败时列表仍打开并显示错误。延迟结果不会重新打开已关闭的菜单，也不会让新一轮菜单跳页。
- 人工验收使用真实 DSH Web。启动启用 preset-kit 和 more-providers 的 overlay，确认「最近使用」位于模型列表内，且根菜单中无需再打开独立历史入口。点一个支持调强度的模型，观察能否直接选档。再用原版选择器确认独立历史入口可用。

## Key path

1. 在 preset-kit 实现分组注册、当前可见目录匹配和列表渲染，接入 more-providers 历史贡献，并覆盖原版入口与内联入口的切换。
2. 统一模型行点击和键盘提交后的行为，按实际生效状态导航到强度页。跑自动验收。
3. 独立评审由未参与编写的子 agent 按本契约检查代码和测试。出现阻塞问题时修复后复审，最多三轮。三轮仍未收敛时停止并汇报。
4. 评审通过后，把真实 Web 的人工验收项交给用户确认，再进入 `loop-iterate`，把评审结果追加到本页。
