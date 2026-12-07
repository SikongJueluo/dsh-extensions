# 宿主侧修复计划：可写根的 check-to-use 窗口

本文件只记录需要落进 NixOS flake 或上游 dsh 的修复。仓库内的改动不在本计划内。

## 现象

`session-write-access` 收窄 subagent 的可写边界后，边界仍然是一个**路径字符串**。策略在执行前解析、执行时才 realpath，两者之间有窗口：

1. worker 的边界是 `w1` 时启动一个长驻进程（该进程持有 `w1` 的写权限，这是「已启动进程保留旧权限」的既定语义）；
2. 会话 `cd` 到 `w1/sub`，目录事件把 `w1/sub` 物理化并记账为生效根；
3. 旧进程把 `w1/sub` 换成一个指向上限外的符号链接；
4. 下一次工具调用：宿主先 `resolveSandboxPolicy`（拿到记录里的 `w1/sub`），再 `workingDirectory.ensure()`（目录事件把记账退回上限）；
5. 但已取到的策略继续走执行端，`dsh-sandbox` 对 root 做 realpath，结果是上限外的目录 → 写入成功。

## 证据

- `dsh-tool-bash/lib/index.js`：先 `resolveSandboxPolicy`，之后才 `await workingDirectory.ensure()`。
- `dsh-tool-fs/lib/index.js`：同样先 `sandbox.resolvePolicy`，再由 `sessionResolveOptions` 触发 ensure。
- `dsh-sandbox/lib/roots.ts`：执行前对 root 做 realpath，不校验结果是否仍是策略当初记录的那个物理目录。
- 2026-12-07 独立评审用内存探针复现了第 3–5 步。

## 建议改动（按优先级）

1. **策略携带物理身份，执行端校验**：`SandboxExecutionPolicy` 增加 `workspaceRootIdentity`（dev/ino 或 realpath 结果），`dsh-sandbox` 在 realpath 后要求身份一致，不一致直接拒绝该能力调用并给出可重试的失败。一处改动覆盖文件工具、bash、PTY。
2. **或沙箱层用不跟随符号链接的解析**：Linux 侧 `openat2(RESOLVE_NO_SYMLINKS)` / bwrap 绑定前解析并校验；代价更大，但杜绝整类问题。
3. **存量进程的边界冻结语义**：若要连「旧进程改目录」也堵死，需要在边界变化时把旧进程降权或终止；本轮明确不追求，见 [1-subagent-write-boundary.md](20261207-jj-workspace-write-boundary/1-subagent-write-boundary.md) 的 Boundary。

## 验收

- 临时 jj 仓库：worker 边界为 `w1` 时启动一个 `sleep` 类进程；`cd w1/sub` 并让目录事件记账；用旧进程 `mv sub sub-old && ln -s /tmp/outside sub`；下一次 `write` 指向 `w1/sub/proof.txt` 必须被拒绝（错误可重试），且不产生 `/tmp/outside/proof.txt`。
- 回归：正常路径（无替换）下 worker 仍能写 `w1/sub`，`jj` 在工作区可用。
- 不属于本计划：`session-write-access` 的收窄逻辑本身；它已经按契约把「物理化 + 记账」放在目录事件里。
