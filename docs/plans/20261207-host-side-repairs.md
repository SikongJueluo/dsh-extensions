# 宿主侧修复计划（dump-config 只读、Inspect fieldsOnly、rustup shim）

本文件只记录需要落进 NixOS flake 或上游 dsh 的修复。仓库内的改动不在本计划内。

## 1. `dsh --dump-config` 在会话内不可用

**现状**：`dsh --profile <p> --dump-config` 会先把合并后的配置写回 `$DSH_HOME/profiles/<p>/cordis.yml`，再打印。
agent 会话里 `$DSH_HOME` 只读，命令直接以 `EROFS` 失败：

```
Error: EROFS: read-only file system, open '/home/sikongjueluo/.dsh/profiles/web/cordis.yml'
```

**影响**：验证“某个 bundle 层是否生效”只能靠推测，或改用 Cordis Inspect 的 Config 投影（已在
[AGENTS.md](../../AGENTS.md) 记为指针）。Inspect 读的是运行时投影，比 dump 静态文件更贴近事实，但不覆盖
“某个 profile 会合并出哪些行”这类未启动即可知的信息。

**建议改动**（上游 dsh `lib/profile-boot` / `runDumpConfig`）：新增 `--dump-config --no-write`，跳过 `prepareProfile`
的落盘步骤直接输出到 stdout；或把落盘目标改为 `$XDG_RUNTIME_DIR/dsh/dump-<pid>.yml`。

**验收**：在只读 `$DSH_HOME` 的会话内执行 `dsh --profile web --dump-config --no-write`，退出码 0 且 stdout 含
`# == dsh-bwrap-compositor` 层。

## 2. `cordis_inspect_query` 的 Config 输出过大

**现状**：`provider=Config`、`method=listConfigs` 传 `entry` 时回完整 JSON Schema（含 `$defs`、`anyOf`、loaderExpression）。
本轮只想知道“这一行有哪些字段”，单次输出就吃掉了可观的上下文。

**建议改动**：给 `listConfigs` 加 `fieldsOnly: true`，只回 `{ patchId, name, status, fields: string[] }`；
或另加一个 `listConfigKeys` 方法。默认行为不变。

**验收**：对 `include:toolchain-sandbox` 传 `fieldsOnly: true`，输出只含 `presets` 与 `paths` 两个字段名，
不出现 `$defs`。

## 3. rustup 的 cargo shim 指向已被 GC 的 glibc

**现状**：`~/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/bin/cargo` 第一行 exec 的是

```
/nix/store/n51dhmdbik1kfrsm62j5knavmigwrl1a-glibc-2.42-84/lib/ld-linux-x86-64.so.2
```

该 store 路径在宿主上已不存在（沙箱内 `/nix/store` 是宿主 store 的只读 bind，`ls` 同样报 No such file），
所以 `cargo --version` 直接报 loader 缺失。与沙箱挂载改动无关。

**建议改动**：重新生成 shim（`rustup toolchain install <channel>` 或 `rustup self update` 后重装该 toolchain），
或让 flake 以 `dynamicLinker` 固定当前 glibc；若长期不写 Rust，从 profile 里去掉 rustup 也可。

**验收**：沙箱内 `cargo --version` 退出码 0；`ls` 该 store 路径存在。

## 4. `~/.dsh/AGENTS.md` 缺宿主日志入口

**现状**：排查宿主问题时，agent 无法从 AGENTS.md 得知 dsh 是 systemd user unit，也不知道日志在哪；本轮据此错误判断
过「dsh 不是 systemd 起的」。正确入口是 `journalctl --user -u dsh-web.service`，日志节点标识为 `node[pid]`。

**建议改动**：在该文件的 Environment 段加一行指针，例如：

```text
- 宿主日志：`journalctl --user -u dsh-web.service`（节点标识 `node[pid]`）；会话日志在 `~/.dsh/sessions`，用
  `node scripts/session-log.mjs` 查询。
```

**验收**：在新会话里问「dsh 的宿主日志在哪」，agent 能直接给出上述命令而无需摸索。
