# 计划：把会话卫生规则落进 nix 管理的全局 AGENTS.md

## 背景

2026-12-13 在同一 checkout 里有两个 DSH 会话并行工作，两边都用 jj，出现两起事故：

- 对方会话 `jj new` 时，把本会话未提交的改动一起变成了一个提交；
- 另一方提交 + 本会话 rebase 交错后，工作副本一度被挪出本会话的层，靠 `jj rebase -r @ -o mzuvxqxr` 才复原（内容未丢，但过程有丢失风险）。

现有全局 `~/.dsh/AGENTS.md` 由 nix 声明式生成（`ai.hostProfile` 注入），agent 只能读、不能改。本计划给出三段可直接落进 flake 的文本。

## 要落进全局 AGENTS.md 的三段

### 1. 会话卫生与 jj 单写者

```md
- 同一 checkout 同一时刻只允许一个 jj 写者。动 jj（describe/new/split/squash/rebase/restore）前先用 `jj op log`
  和文件 mtime 确认没有别的会话在写；第二个会话要独立工作就 `jj workspace add`（见 jujutsu skill 的
  `references/workspaces.md`），不要共享同一个 working copy。共享 `@` 下别人一次 `jj new` 会把你未提交的
  改动一起变成提交。
```

说明：这是过渡规则。后续用插件替代（见「后续」），插件落地后本段收敛成一句「按会话隔离 workspace」。

### 2. 一次性脚本的去处

```md
- 一次性复现/探针脚本放 `/tmp`，需要长期保留就放 `packages/<pkg>/scripts/` 或根 `scripts/`，并在
  `package.json` 里登记入口（例如 `pnpm repro:xxx`）。`docs/plans/` 只放契约、评审与证据摘录，不放可执行脚本：
  它们会被 lint / check:comments / fallow 扫描，放在 plans 里容易把门禁搞红。
```

### 3. 评审一轮一实例

```md
- 独立评审一个实例只审一轮：round 1 判 rework 后，修完由新起的评审实例审 round 2，不要求同一个评审者
  追改。评审者上下文接近 50% 就换人（评审里读完整契约 + diff 很吃上下文）。
```

## 验证方式

落进 flake 后重启 dsh，确认 `~/.dsh/AGENTS.md` 含以上三段（`grep -n "同一 checkout" ~/.dsh/AGENTS.md` 等）。
本仓的 AGENTS.md 不改这些规则（它们是跨仓的会话卫生，不属于本仓约定）。

## 后续（不在本计划范围）

- **`dsh-session-guard` 插件（下一个 loop 候选）**：检测两个 active session 对同一路径同时拥有写权限时，在会话里插入提醒。可行 seam：`sessionQuery` / `workspaceWritableRoots` / `agent/created` + `workingDirectory`；提醒走 `agent.steer` 或 system prompt section，不发明新事件。仓库已有 `packages/jj-workspace` 负责按会话建独立 workspace，新插件与该包互补（它保证隔离，本插件兜底提醒）。
- 插件落地前，第 1 段文本是唯一防线。
