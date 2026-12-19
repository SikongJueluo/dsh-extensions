# Mailbox · 悬浮收件箱

启用 `dsh-mailbox` 后，窗口右上角会出现信封按钮。有待办或未读结果时，信封上会亮起红点。点开可以滚动查看各个对话的权限申请、提问和最终回复。卡片只展示对话标题、类型和一两句摘录。

- 点卡片回到原对话，确认打开后才移除提醒。审批和答题仍在原对话里完成。
- 点 × 只关闭该提醒；收起整个面板不会清空收件箱。
- 从侧栏进入对话会清除该对话已可读的结果，待办则在实际处理后消失。新的任务不会覆盖旧结果。
- 暂时读不到内容或跳转失败时，可以重试。删除原对话会一并撤下对应提醒。

首次启用时接入仍待处理的请求，不导入已结束的历史任务。此后即使网页关闭，只要宿主在运行，仍会收取新结果。宿主保存定位和状态，正文按需从原对话读取。

## 开发验证

在仓库根目录执行：

```sh
pnpm -C packages/mailbox run build
pnpm -C packages/mailbox run typecheck
pnpm -C packages/mailbox run test
node packages/mailbox/scripts/smoke-host.mjs
node packages/mailbox/scripts/browser/run.mjs
```

浏览器测试使用本机 Chromium 和隔离的示例数据，不接入个人对话。首次在真实宿主加载时，按仓库的宿主重启验收约定确认加载版本。
