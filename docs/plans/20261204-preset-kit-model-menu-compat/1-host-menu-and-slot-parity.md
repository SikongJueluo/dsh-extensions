# Loop contract: preset-kit 模型菜单对齐原版（宿主原语 + 子 slot + 搜索 + Agent Team 状态）

## Final goal

`dsh-preset-kit` 的模型选择器在字体、材质、交互（含搜索）和插件兼容性上都对齐 DSH 原版 `ui-model-selection`。其他插件只用 DSH 原版扩展 API 就能挂进来，不需要 preset-kit 另提供专用 API。

## Starting point

- 因为要按 preset 过滤模型并隔离选模，preset-kit 禁用了原版 `ui-model-selection` 行，自己接管 `conversation.input.model` 和 `ctx.modelDirectories`。这部分保持不变。宿主侧的策略和 `/dsh-preset-kit/*` 路由也不变。
- 现有 [model-select.tsx](../../../packages/preset-kit/src/client/model-select.tsx) 存在以下问题：
  - 用 Base UI `Popover`、Lucide 图标和手写实心卡片自绘了一套，没有复用宿主 `@deepseek-ai/dsh-client-ui-primitives`。
  - trigger 的字体和字重与原版不一致。
  - 模型列表没有搜索。
- [overlay-target.tsx](../../../packages/preset-kit/src/client/overlay-target.tsx) 把整个弹层包进了 `<Root>`（`.dshx-root`），[theme.css](../../../packages/ui/src/theme.css) 中的 `.dshx-root *` / `.dshx-root button` 规则因此会污染第三方贡献。
- 原版 `conversation.input.model` 声明了 3 个子 slot：`label`、`options`（owner 含 `openPane`）、`pane`（keyed）。preset-kit 只实现了 `label` 和 `options`，`options` 没有传 `openPane`，也完全没有 `pane`。
- 用户观测到的问题：在首页空白会话的模型菜单里点 Agent Team 后，**看不出是否已启用**，进入对话后实际是已开启。
- 参照实现有两处：
  - [session-write-access](../../../packages/session-write-access/src/client/index.tsx) 通过 `@dsh-extensions/ui/host` 复用宿主原语。
  - [menu-panel.tsx](../../../packages/ui/src/host/menu-panel.tsx) 是已抽出的通用锚定卡片。

## Minimum closed loop

- 终点：
  - preset-kit 的模型 trigger 和菜单用宿主原语渲染，观感与原版一致。
  - 3 个原版子 slot 齐全，第三方贡献不在 `.dshx-root` 作用域内。
  - 模型数大于 4 时可以搜索。
  - 在首页空白会话中，Agent Team 的开关状态当场可见。
- 不做、延后的部分：
  - 不新增 preset-kit 专用的 UI 扩展 API。
  - 不改宿主侧 preset 策略和隔离选模逻辑。
  - 不改 `more-providers` 等消费方自身的视觉。
  - 不新增 preset-kit 的 Storybook，也不把 trigger 和菜单行抽进共享库。

## Interface and decisions

1. **接入宿主原语（不可逆）**：
   - preset-kit 在 `dsh.client.external` 中声明 `@deepseek-ai/dsh-client-ui-primitives`，并加入精确钉版清单。升级 dsh 时按 [client-ui-migration.md](../../decisions/migrations/client-ui-migration.md) 核对。
   - 移除 `@base-ui/react/popover` 和 `lucide-react` 在 preset-kit 客户端中的使用。
2. **共享层**：
   - 新增 `@dsh-extensions/ui/host/anchored-surface`，只负责三件事：CSS anchor 锚定、`align: 'start' | 'end'`、宿主 `MenuSurface` 材质。`role` 等其余 props 直接透传，组件不感知。
   - `MenuPanel` 对外 props 零改动，内部改为复用 `AnchoredSurface`。
   - [primitives.ts](../../../packages/ui/src/host/primitives.ts) 补充 re-export：`Input`、`MenuGroup`、`observeStickyMenuGroups`、`Tag`、`StateDot`、`rankByName`，以及所需的宿主图标。
3. **preset-kit 组装**：`ModelMenu` 放在 `packages/preset-kit/src/client/` 包内，组合 `AnchoredSurface`，共四页：
   - `root` 和 `effort` 页用 `role="menu"`。
   - `model` 页和 `detail` 页用 `role="group"`。`model` 页里只有列表区域是 `role="menu"`。
4. **子 slot 契约**（与原版对齐）：

   ```ts
   children: {
     'conversation.input.model.label':   { kind: 'single', scope: 'session', inline: true },
     'conversation.input.model.options': { kind: 'list',   scope: 'session' },
     'conversation.input.model.pane':    { kind: 'keyed',  scope: 'session' },
   }
   renderSlot('conversation.input.model.label', { provider, model, placement, selected }, { fallback }) // fallback 用宿主 <Tag>
   renderSlot('conversation.input.model.options', { locked, dismiss, reportFailure, openPane: ({ key, title }) => … })
   renderSlot('conversation.input.model.pane', { locked, dismiss, reportFailure }, { entryKey: pane.key })
   ```

   从 detail 页返回根页时，焦点回到 `[data-model-menu-pane="<key>"]`。
5. **DOM 隔离**：
   - 弹层用 `createPortal` 挂进 `shell.overlay` 容器，外层不包 `<Root>`。
   - 外部点击关闭用 `useDismissOnOutsidePointer`。
   - 只有 preset-kit 自己的 `Alert` 局部包一层 `<Root>`。
   - 业务代码不向 body 挂节点。宿主 `[data-menu-backing]` 属于已批准的例外。
6. **搜索**：
   - 只在模型页、且可见模型数大于 4 时，在固定头部显示宿主 `Input`。
   - 用 `rankByName` 匹配 name 和 id，再补充 group name 和 description 的子串匹配，并隐藏空分组。
   - 分组头使用 `MenuGroup` 加 `observeStickyMenuGroups`。
   - 桌面端打开模型页时聚焦搜索框；`pointer: coarse` 下不聚焦。
   - 上下键移动高亮，Enter 选中。
   - `Escape` 在搜索框非空时先清空，空了再退回根页。
7. trigger 继续响应宿主的 `--dsh-composer-model-text-display` / `--dsh-composer-model-icon-display` 紧凑变量，样式对齐 13px/20px、500 字重和 `--dsw-radius-*`。

## Acceptance

- 自动验收：
  - 命令：`pnpm check:quality`
  - 用例：
    1. `check:client` 检查 preset-kit 的 `lib/client.js`：只 require 平台表模块和已声明的 primitives，不含 Base UI Popover 和 Lucide。SSR 渲染 `conversation.input.model` 和 `shell.overlay` 均通过。
    2. 菜单展开后，`model.options`、`model.pane`、`model.label` 的贡献节点祖先链上没有 `.dshx-root`。菜单渲染在 overlay 容器内。关闭和卸载后，body 上的 `[data-menu-backing]` 计数归零。
    3. `openPane` 路径：摘要行调用 `openPane({ key: 'agent-team', title })`，菜单切到 `role="group"`，并以 `entryKey: 'agent-team'` 渲染 pane。按 `Escape` 回到根页，焦点落在 `[data-model-menu-pane="agent-team"]`。
    4. 内联 Switch 路径：点击 `model.options` 里的 `role="switch"` 后，菜单保持打开，`aria-checked` 随 projection 更新切换。
    5. 搜索：
       - 可见模型不超过 4 个时没有搜索框。
       - 超过 4 个时，按名称、ID 或厂商过滤，并隐藏空分组；无结果时显示空态。
       - `Escape` 先清空搜索词，再退回根页。
       - 用 Enter 或点击选中模型后提交并关闭菜单。
    6. `AnchoredSurface` 的 `start` / `end` 对齐分别生效。`session-write-access` 现有测试无回归。
    7. 现有 [model-select.test.tsx](../../../packages/preset-kit/test/model-select.test.tsx) 的行为用例迁移后继续通过，包括选模、effort 和 writer-held 错误。
- 人工验收（真实 DSH Web，用 `dev.patch.yml` overlay，由用户启动）：
  - 参照对象：原版 `ui-model-selection` 和 `session-write-access` 的「写入范围」菜单。trigger 对照同行的 Plan、权限、写入范围按钮。
  - 红线 1：首页空白会话中切换 Agent Team 时，当场能肉眼看出开或关，而且与进入对话后的实际状态一致。
  - 红线 2：字体和磨砂材质与原版一致。长列表滚动时不露底。菜单右边缘与 trigger 对齐，贴边时翻转、不被裁切。
  - 红线 3：模型数大于 4 时可以搜索，分组头吸顶；`more-providers` 的「最近使用」正常。
  - 红线 4：窄屏不溢出；触屏点按目标不小于 44px；打开模型页不弹出软键盘。

## Key path

1. 共享层：抽出 `AnchoredSurface`，`MenuPanel` 改为复用它，并补齐 `primitives.ts`。自检：先跑 `session-write-access` 的测试和 `check:client`。
2. preset-kit 包配置：声明 external，更新 `dev.patch.yml` / `package.json` 的依赖。删除 `Popover` 和 Lucide；改造 overlay target，去掉 `<Root>`。
3. 重写 `ModelSelect` / `ModelMenu`：四页结构、3 个子 slot（含 `openPane` 和 `pane`）、搜索与粘性分组、trigger 样式。补齐并迁移测试。
4. 如果改动涉及 DOM/样式规则或门禁例外，先按 [quality-gates.md](../../decisions/quality-gates.md) 和 [comment-policy.md](../../decisions/comment-policy.md) 处理。新增内联豁免前须先获批。更新 preset-kit README、[packages/ui/README.md](../../../packages/ui/README.md) 和 [client-ui-migration.md](../../decisions/migrations/client-ui-migration.md)。
5. 跑全部门禁：`pnpm check:quality`。
6. 独立评审：实现完成且自动验收通过后，启动一个未参与编写的子 agent，对照本契约评审代码和测试。有阻塞问题就修复后再评审，最多 3 轮；3 轮仍未收敛则停止并汇报，不再强改。
7. 交给 loop review：评审通过后，把人工验收项交给用户确认，然后提示进入 `loop-iterate`。
