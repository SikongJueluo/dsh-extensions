# 计划:toolchain-access 的 Nix 接入与权限迁移

状态(2026-10-30):本文件是**宿主落点计划**,由用户落进 flake,agent 不改 `~/.dsh`、不装 bundle、不 reload profile。当前 `web` 已挂载本插件,但 Nix 显式 `presets = [];` 关闭了全部授权,见 [uv 授权调研](../research/toolchain-access-uv-approvals.md)。仓库默认策略现改为普通缓存默认开启;已有显式列表(含空列表)不会被升级覆盖,需按第 2 节迁移。

## 1. 交付了什么(仓库内,已验证)

- `packages/toolchain-access`(`dsh-toolchain-access`):`LocalSandboxProvider` 子类,对 `workspace-write` 沙箱追加精确 `--bind`(详见包 README 的信任语义)。
- 默认开启十项:`uv-cache`、`typst-cache`、`cargo-cache`、`pnpm-store`、`pnpm-runtime-locks`(`$XDG_RUNTIME_DIR` 共享锁域)、`just-runtime`(`$XDG_RUNTIME_DIR/just`,just recipe 临时目录根,confine 时受控自建 0700)、`gradle-cache`、`maven-cache`、`semgrep-state`、`nix-cache`(`NIX_CACHE_HOME/nix`,否则 `$XDG_CACHE_HOME`/`~/.cache` 下 `nix/`,nix 客户端缓存根——daemon 架构下 `nix build` 构建发生在沙箱外,客户端只缺这片缓存;confine 时受控自建 0755)。`pnpm-engine`、`gradle-jdks` 含可执行工具链,维持显式 opt-in。默认只影响省略 `presets` 的配置;`presets: []` 全关,显式非空列表只启用列出的项。
- `semgrep-state` 是唯一的影子挂载:宿主可写源是 `<cache>/semgrep-state`(default `<XDG_CACHE_HOME|~/.cache>/semgrep-state`),它被 bind 到沙箱内 semgrep 的数据目录(`~/.semgrep`,或 `XDG_CONFIG_HOME` 为已存在目录时的 `$XDG_CONFIG_HOME/.semgrep`);另授 `<cache>/semgrep_version` 文件。原因:semgrep 每次启动都 `mkstemp` 在数据目录内原子重写 `settings.yml`,只读目录会 EROFS;而该目录的 settings.yml 可能含 API token,所以**宿主目录本身不授权**。宿主 `semgrep login` 状态因此在沙箱内不可见,`semgrep ci` 用 `SEMGREP_APP_TOKEN`。
- confine 时受控自建缺失的**默认推导**路径(pnpm 的 `/run/user` 锁目录重启即清空,0755/0700/锁文件按各工具语义创建;semgrep 的私有 state 目录 0755、版本缓存空文件 0644、以及 bwrap 无法自建的 `~/.semgrep` 空挂载点);显式 override 与插件加载不写宿主。
- 迁移:cmd-permit 种子收敛为**空**(cargo/direnv/rtk 均移除——按命令头匹配时 `rtk cargo build` 仍会命中 rtk 条目拿 Full access);auto-permit 判官 v3「缓存上限」(缓存-only 越界一律 DEFER,同族等价不可越过)。
- 此前实测:grant 子树可写、父/邻居仍 EROFS;uv sync、cargo fetch/build(真依赖)、pnpm run 热引擎授权后成功、对照 EROFS;cargo 并发 fetch ×2 共享 cargo-home 均成功;pnpm 锁文件落在宿主共享目录。
- 本次默认策略验证(2026-11-04):`node node_modules/vitest/vitest.mjs run --root packages/toolchain-access` 为 4 文件/83 测试通过;全 16 包 `tsc --noEmit`、client syntax 与插件 tsdown 构建通过(`pnpm check` 退出 0)。构建产物的 Config 与两份真实 YAML patch 解析 smoke 通过。默认 confine 测试断言 20 条精确 bind(含影子挂载 destination≠source)、只读无写授权、无效 runtime-dir 仍拒绝。Semgrep 1.182.1 端到端:嵌套 bwrap 按构建产物 plan 的 bind 布局运行 `semgrep scan`(本地规则)成功、退出 0、找到 1 条 finding;宿主 `~/.semgrep/settings.yml` 在沙箱内不可见,settings/log 落在影子目录;不授版本缓存时按预期在扫描结束前 EROFS 崩溃。未部署当前 Nix 空列表,不声称生产授权已生效。
- just-runtime 验证(2026-12-06):`pnpm -C packages/toolchain-access test` 4 文件/102 测试通过(新增 4 项 grants 用例:绑定精确性+0700 受控自建、unset/缺失/非私有 runtime dir fail-closed、双 runtime 预设同坏全拒);默认 confine 断言更新为 21 条 bind(新增 `/run/user/<uid>/just`)。`just` tempdir 用 `dirs::runtime_dir()` + `just/` 子目录 + `tempfile` 唯一目录、回退 `std::env::temp_dir()`(沙箱内即私有 tmpfs)——行为来自 casey/just wiki;端到端验收待用户重启 `dsh-web` 后按第 6 节清单抽查。
- nix-cache 验证(2026-12-06):`pnpm -C packages/toolchain-access test` 4 文件/106 测试通过(新增 nix-cache anchors 三态绑定与受控自建/显式锚点不代建用例);默认 confine 断言更新为 22 条 bind(新增 `<cache>/nix`)。行为依据 nix 2.35.6 源码(`getCacheDir()` = `NIX_CACHE_HOME` → `$XDG_CACHE_HOME/nix` → `~/.cache/nix`,XDG 无目录性检查——设为普通文件时 nix 硬错 `Not a directory`,设置空串同样硬错,均实测)与本机探针(daemon 架构 `nix store ping` 沙箱内可通、`/run/user/<uid>` 无 nix 客户端目录);沙箱内不授缓存时 `nix build nixpkgs#hello` 报 fetcher-cache EROFS、授后 `--no-link` 成功。端到端验收待用户重启 `dsh-web` 后按第 6 节清单抽查。

## 2. Nix 落点(用户执行)

dsh 归 nix 管。当前 Nix 模块已支持 `host = true` + `replaces = ["sandbox"]` 自动生成 disable+insert,不再需要旧版文档的 raw patch 绕行。插件必须替换 stock provider,不能仅 append 后让两个 provider 抢同一 service。

### 方案 A(当前部署,推荐):沿用 Host 插件声明

在 `~/.config/nixos/home/ai/dsh/plugins.nix` 现有声明中**删除 `presets = [];`**,保留:

```nix
"toolchain-sandbox" = {
  name = "/home/sikongjueluo/Projects/dsh-extensions/packages/toolchain-access/lib/index.js";
  host = true;
  config = {
    paths = {};
  };
  replaces = ["sandbox"];
};
```

省略 `presets` 才会采用插件的十项默认。若要关闭某项,写出保留项的完整列表;例如不用 Java 缓存:

```nix
config = {
  presets = ["uv-cache" "typst-cache" "cargo-cache" "pnpm-store" "pnpm-runtime-locks" "semgrep-state"];
  paths = {};
};
```

`presets = [];` 始终表示全部关闭,升级不会把它重新解释为“采用默认”。已有其他显式列表也保持原样。`paths` 单独是位置覆盖,不是开关;列表里排除某预设时其 path 不产生授权。

构建插件 → 用现有 flake/home-manager 流程部署 → 重启 `dsh-web`。Nix 声明经后置 `--patch` 生效,优先于 profile Settings;Settings 修改同一行遇到冲突会报 `overridden by a home patch or command-line overlay`,应改 Nix 而不是反复保存。组合后的 `config` 是整体替换,不是深合并。

### 方案 B:直接用仓库的 dev.patch.yml

没有 Host 插件声明的部署可把 `/home/sikongjueluo/Projects/dsh-extensions/packages/toolchain-access/dev.patch.yml` 加入 `extraPatches`。该 overlay 与 bundle 都省略 `presets`,由 schema 采用相同的十项默认;无需另改仓库模板。它已禁用 stock sandbox 并插入替换行,**不可与方案 A 重复插入**。

两种方案的默认信任相同:所列目录对沙箱内全部子进程可写,不是只给 uv/Cargo 等同名命令。只绑精确子树,不泛开 HOME / `~/.cache`,凭据树仍只读。`semgrep-state` 的宿主可写面仅 `<cache>/semgrep-state` 与 `<cache>/semgrep_version`;`~/.semgrep` 只是影子挂载点,宿主 settings.yml 不进入沙箱。缺失的显式路径、无效/未设置的 `XDG_RUNTIME_DIR`、不支持的后端仍 fail-closed,不会自动漏掉预设以求运行成功;不用该项时由操作者显式从列表中排除。

### 前置构建

每次更新插件后:`pnpm build`(patch 引用的是 `lib/index.js` 绝对路径,nix 不参与构建)。升级 dsh 后:钉版 devDependencies 同步 + 跑 `pnpm -C packages/toolchain-access test`——bwrap 布局钉版测试会暴露官方 profile 漂移。

## 3. cmd-permit 配置迁移(用户决策)

宿主 `plugins.nix` 现声明 `allow = [ "rtk" "cargo" "direnv" ]`(存量,种子变化不影响它)。审查确认按命令头匹配时,`rtk cargo build` 仍命中 `rtk` 条目拿 Full access、绕过 v3 判官——所以建议与仓库种子一致:

```nix
allow = [ ];
```

- `cargo`:缓存需求已由 `cargo-cache` 预设覆盖;Full access 自动放行应移除。
- `direnv`:模型侧 `direnv`/`direnv exec` 会执行 `.envrc` 任意代码,不是"常规缓存"命令;环境加载已由 auto-env 宿主侧完成。
- `rtk`:rtk 代理任意命令,`rtk <x>` 命中即 `<x>` 的 Full access,默认信任它不比默认信任 cargo 窄。若确需放行,建议 `maxMode: "workspace-write"` 或用 `allowPattern` 限定到审计过的具体子命令;rtk 自身状态写(其 DB)应在 rtk 层解决(指向 workspace,见 rtk 调研 §4.1,或未来加专用预设)。

以上均为**新增默认**的建议;你在 Settings/声明里显式保留的宽信任不被任何升级覆盖。

## 4. auto-permit 判官 v3(无需宿主动作)

判官 prompt 随插件行加载,`dsh-auto-permit` 的行声明不变。版本 `dsh-auto-permit-v3` 生效即新判据。

**exact-repeat 记忆已按审查收紧**:审计日志不记录批准者,历史 `allowed-once` 无法证明来自用户还是 v2 缓存规则,所以日志里的旧批准不再直接重放。重放条件 = 本进程观察到该批准由**链路后方**给出——通常是人工弹窗,也可能是其他 answerer 对该次请求的独立回答(确定性 answerer 面对相同请求会再次认领,因此这不构成旧授权的静默扩散,但也不是人工来源的证明);插件自身的自动批准与重启前的历史批准一律交 v3 判官/人工重新决定。效果:**旧 session 的缓存类自动批准不会跨插件重启复用**;真正的人工批准在同进程内照旧免弹窗。

## 5. 已知边界(如实,不粉饰)

- **冷 pnpm engine 安装未端到端验证**(需联网下载另一版本);`pnpm-engine` 预设按 pnpm 源码路径设计,如遇失败以实际报错调整。
- **Semgrep 登录态不跨沙箱**:`semgrep-state` 用影子目录遮住宿主 `~/.semgrep`,宿主 `semgrep login` 的 settings.yml 在沙箱内不可见;`semgrep ci` 需 `SEMGREP_APP_TOKEN`。`SEMGREP_SETTINGS_FILE` 指到别处时本预设不覆盖(该路径照常 EROFS);`semgrep install-semgrep-pro` 写安装树(uv tool/site-packages/nix store),不在授权范围,需在沙箱外安装。
- 本插件只增强**本地进程沙箱**的目录写;write/edit 工具、remote-exec 不在其授权范围。
- 嵌套沙箱(在别人的沙箱里再跑 dsh)时追加 bind 可能继承只读标志——fail-visible(工具继续 EROFS),不会静默放宽。
- 校验(realpath/stat)与 bwrap 稍后重解析之间的符号链接替换是 argv 级沙箱固有的残余竞态,与官方 workspace bind 同级,未消除。
- Cargo `.package-cache` 是单文件 bind(inode 跟随当前文件);Cargo 不删除重建它,若未来行为变化需以真实并发测试更新预设。
- 本机 toolchain rustc 本身已损坏(rustup 二进制请求的 glibc store 路径被 GC);与本插件无关,修复属宿主侧(如 `rustup toolchain install stable` 或 nix rust)。

## 6. 验收清单(启用后抽查)

1. `dsh --profile web --dump-config` 出现 `toolchain-sandbox` 行、`sandbox` 行 disabled(注意该命令会写 profile 运行时文件,属宿主动作)。
2. 会话内 `bash: uv cache dir` 应答 `~/.cache/uv`;`uv sync` 不再 EROFS、不需要 `sandbox_permissions`。
3. `cargo fetch`(真依赖项目)不 EROFS;`~/.cargo/credentials.toml` 仍不可写(`test -w` 应失败)。
4. `pnpm run`(pin 与运行版本不一致的项目)不再报 `ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`;`/run/user/1000/pnpm-store-operation-locks-1000/` 出现 `all-stores.lock`。若你自定义过 `XDG_RUNTIME_DIR`:它必须满足 pnpm 自己的条件(本 uid 属主、属主可写可搜索、group/other 不可写——0775 会被 pnpm 拒绝并回退 `/tmp`),否则预设会 fail-closed 报错而不是静默绑一个 pnpm 不用的目录;可用 `strace -e trace=file pnpm --version 2>&1 | grep lock` 确认锁文件落在该目录而非 `/tmp`。
5. Settings → `toolchain-sandbox` 分区可见十项默认与 presets/paths 表单。无高优先级覆盖时修改会重挂 provider(非 volatile);本机方案 A 的 Nix overlay 优先,应在 Nix 中修改并部署,Settings 冲突提示不是授权已保存。
6. 提权抽查:模型对 `cargo build` 的 Full access 请求应弹窗(cmd-permit 不再白名单)或被 v3 判官 DEFER,而非自动放行。
7. just 抽查:会话内 `just --version` 不需要 `env -u XDG_RUNTIME_DIR` 前缀;`ls -ld /run/user/<uid>/just` 为 0700、属主为当前 uid;`touch /run/user/<uid>/just/probe && rm /run/user/<uid>/just/probe` 成功;`touch /run/user/<uid>/other` 仍 EROFS(父目录未开放)。
8. Semgrep 抽查:会话内 `semgrep scan --config=auto .` 不再 EROFS;`test -w ~/.semgrep` 成功;首次运行前 `~/.semgrep/settings.yml` 不存在(宿主原文件被影子遮住),运行后 `~/.cache/semgrep-state/` 出现 settings.yml/semgrep.log;`~/.cache/semgrep_version` 时间戳更新。宿主 `~/.semgrep` 本身不被沙箱写;登录态不共享,`semgrep ci` 用 `SEMGREP_APP_TOKEN`。
9. nix 抽查:会话内 `nix build nixpkgs#hello --no-link` 不再报 `unable to open database file`;`ls ~/.cache/nix/fetcher-cache-v4.sqlite` 应已生成;`touch ~/.cache/probe` 仍 EROFS(父目录未开放);`nix store ping` 照常应答 daemon(本就通,不是本预设的功劳)。
