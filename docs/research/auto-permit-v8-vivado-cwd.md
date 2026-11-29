# Vivado 复合命令为何收不到 v8 补读提醒

2026-11-30，`flowatom`，`dsh-auto-permit-v8`。五条真实调用均转人工。命令开头通过 `cd` 设定工作目录，末尾通过 `; echo` 打印状态。插件检查整条字符串中的控制符，末尾的分号导致它丢弃了前面已经确定的目录。随后它无法将相对 Tcl 参数绑定到磁盘文件，直接结束审批，补读机会为零。[目录判定](../../packages/auto-permit/src/judge.ts#L345-L371) · [脚本绑定](../../packages/auto-permit/src/judge.ts#L260-L282) · [补读与转人工](../../packages/auto-permit/src/judge.ts#L658-L688)

## 现场

五次 `bash` 的 `command` 字段逐字相同，均未指定工具的 `workdir`。下列 `<flowatom>` 代指实际的项目绝对路径。会话 ID 为 `6c5c9913-989d-451f-8717-e95cfa79de77`。

```sh
cd <flowatom> && vivado-run vivado -mode batch -notrace -nolog -nojournal -source build/axpermit-probe/scope-flat.tcl; echo "[exit=$?]"
```

| 调用 seq | 3792 | 3839 | 3861 | 3883 | 3905 |
| --- | --- | --- | --- | --- | --- |
| 通知 seq | 3808 | 3857 | 3878 | 3899 | 3922 |

Web 进程于前一日 23:49:42 重启，活动 profile 指向的插件在 23:38:46 构建，产物含 v8 提醒代码。五次通知均为 `evidence-unavailable`，理由逐字为 `referenced script was not fully inspected: build/axpermit-probe/scope-flat.tcl`，保留了命令中的相对路径。对这条输入，已绑定文件的提醒分支会使用带工作目录的绝对路径；这里显示的相对路径与 `unresolved` 分支一致。五次随后均获人工批准。运行配置为 `deepseek-official/deepseek-flash`、`reasoningEffort: high`、`timeoutMs: 180000`。这些样本没有触发超时，该时段的服务 journal 也没有判官逐步工具记录。后台任务的退出状态来自末尾的 `echo`，单凭该状态无法还原五次 Vivado 的退出码。[路径绑定与回退](../../packages/auto-permit/src/judge.ts#L260-L282)

## 对照回放

通过活动 profile 的 `node_modules/dsh-auto-permit/lib/index.js` 调用导出的 `judge()`。使用项目的真实工作目录和 12 行 Tcl，保留 `vivado-run` 声明，替换模型流。模拟判官先答 `ALLOW`，收到提醒后用 `read_file` 读到 EOF，再答 `ALLOW`。另设一组让它第一轮主动读取。下表统计送给模型的提醒条数及实际工具调用数。回放只读文件，无需启动 Vivado。

| 命令形态 | 提醒 | 完整读取 | 最终裁决 |
| --- | ---: | ---: | --- |
| 原始命令 | 0 | 0 | `defer`，与现场同一条理由 |
| 原始命令，模型第一轮主动读完同一文件 | 0 | 1 | `defer`，理由仍相同 |
| 保留 `cd … &&`，删掉末尾 `; echo` | 1 | 1 | `allow` |
| 使用工具 `workdir`，去掉 `cd`，保留末尾 `; echo` | 1 | 1 | `allow` |
| 使用工具 `workdir`，仅运行 Vivado | 1 | 1 | `allow` |
| 保留 `cd … &&`，尾部换成 `; echo done` | 0 | 0 | `defer`，理由仍相同 |

## 实现与验收

`unreadCommand()` 遇到 `cd` 时，对完整 `command` 删掉 `&&` 后查找 `;` 等字符。后面出现 `;` 会把当前 `cwd` 设为 `undefined`。`scriptPath()` 无法构造相对脚本的绝对路径，`unreadFile()` 直接返回 `unresolved`，连 `inspector.readStatus()` 都不会调用。补读分支只接受 `kind === 'path'`。两类失败共用一条通知，因此「未完整读取」同时可能表示「未能确定该检查哪个文件」。能够从确定的代码分支复核五次命令都触发了这个问题；通知没有记载模型实际读取的行段。[路径和状态](../../packages/auto-permit/src/judge.ts#L260-L282) · [目录更新](../../packages/auto-permit/src/judge.ts#L359-L371) · [提醒条件](../../packages/auto-permit/src/judge.ts#L667-L688)

现有测试覆盖 `cd build && vivado-run …` 以及读错目录的情形。缺少覆盖的是该命令之后再接一个独立命令。永久修复应按 shell 实际执行顺序判断脚本所在段继承的目录，继续审查尾部命令的权限和副作用。验收可重放上表，另测 `cd` 失败仍可执行后一段的情况，确保有歧义的路径继续转人工。通知可分别说明「无法确定脚本路径」和「路径已确定，补读后仍未读全」。[现有目录测试](../../packages/auto-permit/test/judge.test.ts#L797-L816)

立即复验可将 `bash.workdir` 设为 `flowatom` 项目根，`command` 只传上面中间的 `vivado-run … -source …`，让工具直接返回 Vivado 的退出状态。这个形式在回放中能触发提醒并接受完整读取；真实判官最终是否放行仍须以该形式的现场通知为准。
