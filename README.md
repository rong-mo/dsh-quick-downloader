# dsh-quick-downloader · 高速线程下载器

DeepSeek Harness 插件：把一个文件切成多段、用多条 HTTP(S) 连接并行拉取；插件的下载与安装也接管过来——先检查包名并显示描述，再用本引擎下载安装包（GitHub 仓库克隆后本地打包），校验通过后只做本地安装，更新时先删除旧版本。连不上 GitHub 时会先探测本机 VPN / 本地代理端口（也可手动填代理）再下载，Git 直连失败还会改用 GitHub 压缩包地址。并发数、下载源、代理、接管开关与下载目录都在 **设置 → 高速线程下载器** 里独立管理。

High-speed threaded downloader for DeepSeek Harness: one file is split into byte ranges fetched in parallel. It also takes over the Harness' plugin installs: check the package (and show its description), download the tarball here (or clone and pack a GitHub repository), verify it, and install from the local file only — removing the old version first on updates. **Settings → High-Speed Threaded Downloader** owns concurrency, the download source, the takeover toggle and destination.

## v1.0.2 / What changed

- **设置页真的不再跳了**：上一版只把「已保存」提示改成常驻行，漏了同一类写法——「安装成功后移除下载文件」下面那句后果说明仍然是「只在开关打开时渲染」。拨这个开关会当场插入一行，把下面所有卡片整体推下去。现在这句说明常驻，四个开关组合下节点数完全一致（111 个元素 / 55 段文字），并加了回归测试锁死：任何开关都不许增减节点。
- **选择目录改为系统对话框**：宿主组成了原生选择器（桌面端）时，「选择目录」直接打开系统文件夹对话框，按钮也写「系统对话框」——就是 DSH 自己选工作区那种。目录选择接口是二选一的：原生对话框和自绘浏览互斥，所以浏览器/手机上退回内置的「浏览选择」（含磁盘/盘符与直接输入路径），按钮写「选择目录」，不会去调用一个必然失败的能力。
- **新增错误码**：「这个环境没有可用的系统文件夹对话框」会明确说明并自动改用浏览选择，不再只是「点了没反应」。

- **Fixed the settings page jumping**: the previous release only made the "Saved" notice a permanent row; the consequence note under "Remove the downloaded file after installing" was still rendered only while that switch was on, so flipping it inserted a line and pushed every card below it down. The note now occupies its row in all four switch combinations (identical 111 elements / 55 text nodes), locked by a regression test that forbids any switch from adding or removing a node.
- **Choosing a folder now opens the system dialog**: when the Host composes a native picker (desktop), the button reads "System dialog" and opens the OS folder chooser — the one DSH itself uses for the workspace folder. The directory seam is either native or in-app browsing, never both, so a browser/phone composition falls back to the built-in Browse picker (drives and a typeable path) instead of calling a verb that always fails.

## v1.0.1 / What changed

- **设置页保存不再跳动**：状态行（"已保存" / 报错）常驻一行固定高度，保存时不会再把下面的卡片整体顶下去。
- **下载目录可以换盘符了**：目录选择器新增「磁盘」一行，列出所有可用盘符（Windows）／根目录（其他系统）一键跳转；路径显示区可点击直接输入路径，回车跳转。原来只能一路点「上一级」，Windows 下永远离不开当前盘。

## 选择文件后下载 / Select files before downloading

在「新建下载」粘贴地址并点「开始下载」，会先解析地址：

- **普通文件直链**：确认是文件后直接加入原有高速下载队列。
- **GitHub 仓库**：列出当前目录的文件；点文件夹继续浏览，也可切换到 **Release 附件**。支持仓库首页、tree 目录、blob 文件、Release 列表/版本/latest 链接。
- **公开目录 / 文件列表页**：提取公开 HTML 中的文件链接，支持相对链接、文件夹导航和明确的下一页。

列表默认 **多选、零选中**，可以切换单选、筛选、全选当前可见文件或清空，再点「下载选中的文件」。多选时各文件使用各自名字，只有选择一个文件时可填写自定义文件名。

**连不上 raw.githubusercontent.com 时自动换路**：部分网络把这个域名污染到 `0.0.0.0`，表现为「文件直链永远连不上，但 github.com 正常」。下载器检测到这种解析结果后会自动改用 `api.github.com` 的原始内容通道（同样支持 Range，多线程不受影响）；整个仓库则直接走 `codeload` 归档，一次请求拿全，不消耗 API 配额。

**整个文件夹 / 整个仓库也能下**：点「改为整目录下载」，目录会变成一行「整个文件夹：N 个文件」，选中它下载就会把里面所有文件按原目录结构落到本地（`repo/sub/b.txt` 会建出 `repo/sub/`）。GitHub 仓库或子目录通过 trees 接口一次拿全树，公开文件列表页则逐层爬取。默认上限 2000 个文件、爬 25 页、深 6 层，超出会明确提示；同名的目录会自动变成 `repo (1)`，不会覆盖已有文件。

解析阶段有 **12 秒整体上限**，不会卡住等待失联网页；列表每页最多 500 项，超过限制会提示并提供能识别的下一页（GitHub contents 接口原生最多 1000 项，超过时不保证完整）。**需要登录、脚本执行或网站专用 API 的页面不能通用解析**，会明确提示，而不是把网页保存成假下载文件。列表快照有效 10 分钟；引擎重启后重新解析即可。

Paste a URL under **New download** and choose **Start download**. Direct files enter the existing queue; GitHub repositories / Release assets and public HTML file listings show selectable files first. Browse folders, switch between repository files and Release assets, select one or many files, then download only the selection. Discovery has a 12-second deadline, a 500-item page limit and explicit truncation warnings; authenticated or script-only sites need direct links or a site-specific resolver. File-list snapshots expire after 10 minutes or an engine restart.

**Whole folders and repositories download too.** Switch to *Download the whole folder* and the directory becomes one selectable row; downloading it recreates every file with its original structure (`repo/sub/b.txt` creates `repo/sub/`). GitHub uses the trees API in a single request, public listings are crawled breadth-first; caps are 2000 files, 25 pages and 6 levels deep, with an explicit warning when hit. A colliding folder name becomes `repo (1)` instead of merging into existing files.

**安装来源自动更正**：保留「安装后更正代码来源」开关（默认开启），不再需要填写来源地址。每次安装自动用该插件的真实 npm / Git 来源；旧版本保存的手填地址也不会影响其他插件。移除安装包开关仍默认关闭，开启后先更正依赖再清理缓存；无法确定远程来源时保留安装包。

**Automatic install source correction** stays on by default, without a source-address input. Every bundle keeps its own real npm/Git origin; legacy typed overrides are ignored. Removing downloaded install files is still opt-in and happens only after repointing the saved dependency.

## 功能 / Features

- **分段并行下载**：按 `Range` 请求切块，默认每个任务 **16 条连接**（1–64 可调），连接池按块调度。
- **并发可控**：设置页可改「每任务连接数」和「同时下载任务数」；超过数量的任务排队。
- **连接与速度可见**：刚发起时显示「正在连接…」，收到数据后显示实时速度 / 剩余时间；超时会显示「连接超时，正在重试（n/N）…」。
- **超时自动重试**：连续 `超时时间` 秒没有收到数据即判超时，只重试该分段（从已写入字节继续）；同一分段连续超时达到 `超时重试次数`（默认 3，可在设置页改）后任务失败并提示「链接不稳定，请稍后再试」；单流下载超时则自动从头重试。
- **下载源切换**：官方源（registry.npmjs.org）/ 镜像源（registry.npmmirror.com）/ **自动**（同时 ping 两个源，优先较快的，失败时换另一个）。插件下载与 pnpm 依赖安装都按这个选择走。
- **接管所有下载**（设置页开关，默认开）：Harness 里所有通过插件管理器完成的插件安装 / 更新（添加插件对话框、插件市场、`plugin_manager` 工具、更新流程）都先走本下载器；高速下载失败自动改用原版安装流程，不会让安装彻底失败。
- **接管看得见**：设置页显示「已接管 N 次 / 回落 M 次」和最近几次接管的明细；被接管的安装在 Harness 自己的安装详情里也会出现「正在接管…」「下载中 40%，3.2 MiB/s」「已下载，开始本地安装」这些日志，不会「明明开了却什么都没发生」。
- **一个按钮完成检查 + 安装**：设置页安装卡片只有一个「下载并安装」；点击后按钮变「正在检查插件信息…」且不可再点，检查通过才继续下载，检查失败就在原处显示原因（比如「这个包不是 DSH 插件」），不会继续下载。
- **安装前检查并显示描述**：检查结果会显示来源（npm / GitHub / 压缩包 / 本地）、名字、版本与插件描述；已安装的插件会提示「安装时先删除旧版本」。
- **支持多种安装地址**：npm 包名（可带版本/范围）、`github:owner/repo[#ref]`、Git URL、`.tgz` 直链、本机目录。
- **只做本地安装**：下载并校验成功后，安装只用本地 `.tgz`，不再回退到 npm 重新下载。更新时先 `removeBundle` 旧版本再装新版本；新版本安装失败会尽力用本下载器重装旧版本并在卡片上说明。
- **下载视觉效果增强（v0.7.1，副组件、默认关闭）**：设置页勾选后，下载与安装的进度条换成加宽版——高度从 5px 提升到一行文本（18px）并占满整行，填充色随进度从蓝（`hsl(214 88% 58%)`）连续过渡到紫罗兰（`hsl(262 82% 60%)`），百分比居中叠在条上。**纯视觉**，不改任何下载行为；关掉即回到原来的细蓝条。
- **自动超时（v0.7.0）**：设置页「超时判定」多了一个**自动**档，也是默认。「固定秒数」保留原行为；「自动」会在开始下载时先发一个测试包（Range 0-0 的 GET，同时带回文件大小），用它的往返延迟 ×2 作为超时阈值（下限 3 秒、上限 300 秒，避免 20ms 的回包被算成 40ms），之后**每超时一次就把预算再翻倍**并立即重试，自动档固定重试 3 次。任务列表会显示实测延迟与当前阈值，界面不再需要用户猜一个数字。
- **证书也算“连得上”**：有些 VPN / 代理会解密 HTTPS，用一张装在系统里的证书给所有站点签名。系统浏览器认它，Node 只认自带的证书列表，于是 GitHub 一律报证书错误、看起来像「连不上」。设置页的「信任本机证书」默认开启：启动时把系统与用户证书一起并入 Node 的信任列表，并写出一份 `ca-bundle.pem` 给 `curl --cacert` 与 `GIT_SSL_CAINFO` 用，所以 `fetch`、`git`、`curl` 三条路都不再被中间人证书挡住；改完开关即时生效，也可以点「重新读取证书」不重启就重新加载。
- **连不上 GitHub 就找 VPN / 代理**：GitHub 直连失败时先按设置页的「GitHub 代理 / VPN」策略处理——**自动**会扫描本机常见代理端口（7890、7891、1080、10808、8889…）并用真实 CONNECT / SOCKS5 握手验证能否连上 GitHub，找到就把代理交给 git 与 curl；**手动**直接用你填的地址；**关闭**则强制直连。检测到 VPN 接口（tun/ppp/wg…）也会提示。
- **Git 通了不通都还有后路**：`git clone` 超时/不可达时自动改用 `codeload.github.com` 的压缩包下载（走本引擎或代理），解包后重新打成 `package/` 前缀的 `.tgz` 再本地安装；两条路都失败才报「连不上 GitHub」一句人话。
- **只认真插件**：检查阶段就判断包里有没有 `dsh.bundle`，不是 DSH 插件的 npm 包直接告诉你「这个包不是 DSH 插件」，不会白下载。
- **GitHub 超时说人话**：Git 仓库先做连通性检查（默认 12 秒超时），失败会直接提示「连接 GitHub 超时 / 无法连接 github.com / 找不到仓库 / 需要登录 / 没有 ssh 命令」，不会静默卡住；公网 `git@github.com:owner/repo` 会自动改写成 https（本机没有 ssh 客户端）。
- **DNS 污染自动绕过**：若 `raw.githubusercontent.com` 等域名被解析到 `0.0.0.0`（部分网络会这样做），下载器会先按原样失败一次，确认是污染后再向公共 DNS-over-HTTPS 查真实地址；解析正常的域名永远不会被改动，也不会碰系统 DNS 设置。对仓库文件还会退到 `api.github.com` 的 raw 通道（支持 Range，仍是多线程）。
- **下载目录**：默认 Android `/storage/emulated/0/Download`、Windows `%USERPROFILE%\Downloads`、其他 `~/Downloads`；可改成任意绝对路径，并有目录浏览器（上一级 / 新建文件夹 / 选此目录）。
- **断点续传**：暂停保留 `.part` 与已完成分片，继续时只补未完成部分；取消会删除 `.part`。
- **不覆盖用户文件**：目标名在下载开始时原子占位（`.part` 用 `wx` 打开），完成时若目标已被占用会改用 `name (1).ext`。
- **任务持久化**：设置与任务状态存 `$DSH_HOME/storages/dsh-quick-downloader/`，页面刷新/重启不丢记录；重启时未完成任务标记为中断，可重试。
- **人话错误**：所有失败都有稳定错误码（`HTTP_404`、`DNS_NOT_FOUND`、`GIT_TIMEOUT`、`NO_SPACE`…），界面按系统语言显示中/英解释与下一步建议，不再只甩 `HTTP 404` 或原始 git 报错。
- **Agent 工具**：
  - `download_file`（action / url / selectionId / ids / dir / filename / connections / wait）：`action=resolve` 只读解析文件列表；传返回的 `selectionId` 与文件 `ids` 可单选 / 多选下载；直接传文件 url 则保持原来的下载用法。返回里带实时进度（`percent` / `speed` / `eta` / `phase`），`wait=false` 时也是当前状态而不是光一个 id。
  - `install_plugin`（target / wait / connections；支持 npm、GitHub、tgz、本地目录，结果含描述与「已删除旧版本」）。
  - `download_status`（id / kind / status / wait）：只读查询下载与安装任务的实时状态。**读进度用它，不要去看文件大小**——多线程下载器会预分配整个文件，磁盘上的大小在数据到达前就已经是满的。
  - `download_control`（id / action / deleteFile）：暂停、继续、取消、重试、移除下载；安装任务只支持 `retry`（中途打断包管理器比让它跑完更糟）。
  - `schedule_resume`（prompt / title / afterSeconds）：**重启引擎前预约唤醒**。重启会杀掉正在跑工具调用的进程，调用不会返回、后面的步骤也不会执行；这个工具先把唤醒任务写进宿主 Schedule（`$DSH_HOME/storages/schedule.json`），新引擎起来后按 `afterSeconds` 把指令投递回本会话。`download_file` 也有 `notifyAfterRestart` 参数可一次完成。

  读取与控制分成两个工具，是为了让只读调用永远不可能误取消正在跑的下载。

## 插件安装怎么走 / How plugin installs work

**设置页卡片 / `install_plugin` 工具：**

1. **检查**：解析地址。npm 包 → 按下载源取元数据（名字、版本、描述、`dist.tarball` 与 `dist.integrity`），没有 `dsh.bundle` 直接拒绝；GitHub/Git → `git ls-remote` 连通性检查（超时/找不到/需要登录都有明确提示），并通过 GitHub API 读取仓库描述；直链 → HEAD 检查；本地目录 → 读 `package.json`。
2. **下载**：tarball 用本引擎多线程下到 `$DSH_HOME/storages/dsh-quick-downloader/plugin-cache/`（默认 16 连接）；Git 仓库 `git clone --depth 1`（带检测到的代理），先 `pnpm pack`、失败再 `git archive` 打包成本地 `.tgz`；克隆失败时改用 `codeload.github.com` 压缩包（有代理走 curl）。
3. **校验**：有 `dist.integrity` 时校验 sha512；不符删除并报错（不回退 npm）。
4. **更新**：若 profile 里已装同名插件，先调 `removeBundle` 删除旧版本。
5. **本地安装**：`pluginManager.installBundle('file:<缓存包>')`，不跑 npm 下载。
6. **失败恢复**：安装新版本失败时，用本下载器重新下载并安装旧版本；恢复也失败会在卡片上明确提示。

**接管模式（设置页开关打开时，默认开）：**

- 宿主把 `pluginManager.installBundle` 包装起来：npm tarball 与 `.tgz` 直链先走本引擎下载，再交给原安装器装本地文件；
- Git 仓库与本地目录仍交给原安装器（它已有 GitHub 连通性检查、代理与 `prepare` 构建处理），并在安装详情里明确写出「这是 Git 地址，交给原版流程」——想走高速通道就用设置页的「下载并安装」；
- 高速路径任何一步失败都会记录原因并**自动回落原版安装**（`pnpm add <spec>`），所以接管不会让安装变得更不可用；
- 关闭开关后包装函数变成直通，行为与未安装本插件一致。

注意 / Note：本地安装起初会把 profile 依赖记成 `file:` 指向缓存 tarball；默认开启的「安装后更正代码来源」会自动改回该插件的真实远程来源。不能确定来源时仍保留缓存，不要手动清空仍被依赖的文件。本地目录是用户自己的来源，不会被改写或删除。

## 不是 P2P

实现是 **HTTP(S) 多连接分段下载**（IDM / 迅雷式「多线程」），不是 BitTorrent 类 P2P：没有 tracker、DHT、peer 交换。服务器不支持 `Range` 时会自动回退单流。真正的 BT/magnet 需要另搭协议栈，欢迎后续单开。

## 结构 / Layout

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边：配置、`/dsh-quick-downloader/api` 路由（同源 + connection 鉴权）、`download_file` / `install_plugin` 工具 |
| `engine.js` | 下载引擎：探测、分片、连接池、重试、暂停/恢复/取消、命名与落盘、`waitFor` |
| `errors.js` | 错误码目录（中英模板）、HTTP/errno/git 映射、`DownloadError` |
| `source.js` | 下载源：官方 / 镜像 / 自动测速与顺序、缓存 |
| `resolver.js` | GitHub 仓库/Release 与公开 HTML 文件列表的有界解析、目录/分页导航、直链识别 |
| `resolution-fetch.js` | 解析专用的原生 fetch / 流式 curl 代理与设备证书适配 |
| `selection.js` | HTTP 与 Agent 共用的只读列表快照、所选文件校验与批量入队 |
| `network.js` | GitHub 代理 / VPN：代理地址规范化、HTTP CONNECT 与 SOCKS5 实测、本机端口扫描与缓存、经代理的 curl 下载、给子进程注入 CA |
| `installer.js` | 检查结果可由调用方传入，避免同一次安装检查两遍；Git 克隆按目录体积上报进度；失败保留已校验本地包，支持只重试安装 |
| `trust.js` | 设备证书信任：读取系统 / APEX / 用户证书目录（含无后缀 DER），并入 Node 的 TLS 默认信任，并输出共享 CA bundle 给 curl 与 git |
| `installer.js` | 插件安装：地址解析（npm/GitHub/tgz/本地）、检查、Git 克隆打包、tarball 下载校验、先删后装、失败恢复 |
| `takeover.js` | 接管 Harness 的插件安装：包装真实 `pluginManager` 服务、进度事件、失败回落、开关 |
| `client.js` | 浏览器半边：`settings.section` 设置页（并发/超时/下载源/接管开关、检查并安装、任务列表、目录选择器） |
| `cordis.patch.yml` | 插入一个 Host 行（`dsh-quick-downloader`） |
| `locale/{zh,en}.json` | 插件管理页标题/描述（中英双语） |
| `tests/engine.test.mjs` | 引擎基础测试（分段/单流/暂停恢复/队列/设置） |
| `tests/errors.test.mjs` | 错误目录完整性、双语占位符一致、HTTP/errno 映射 |
| `tests/timeout.test.mjs` | 连接阶段、超时重试提示、连续超时 → LINK_UNSTABLE、实时速度、超时设置持久化 |
| `tests/source.test.mjs` | 下载源：三种模式、自动测速与回落顺序、缓存 TTL、探测超时 |
| `tests/installer.test.mjs` | 本地假 registry + fake git/pnpm：地址解析、选版、sha512、本地安装、先删后装、失败恢复、GitHub 流程与错误映射 |
| `tests/takeover.test.mjs` | 接管：包装、加速下载→本地文件、进度事件、开关直通、失败回落、Git/本地直通、还原 |
| `tests/api.test.mjs` | Host 路由：state、设置（含 source/takeover）持久化、check 动作、BAD_URL / PLUGIN_SPEC / BAD_ACTION、工具注册 |
| `tests/client.smoke.test.mjs` | 浏览器半边离线冒烟（模块加载、插槽注册、双语字典、错误键、首屏渲染） |
| `tests/audit/` | 独立对抗性审计套件（44 例：完整性、生命周期、故障、边界）；`FINDINGS.md` 记录历史缺陷与修复 |

## 安装 / Install

```bash
dsh plugin install /path/to/dsh-quick-downloader
```

装好后 **重启 DSH**（Host 模块与设置页都要重新加载）。改名/升级后需重启才会换上新 bundle；接管包装也只在 DSH 启动时安装。

## 测试 / Tests

```bash
node tests/source.test.mjs
node tests/resolver.test.mjs
node tests/folder.test.mjs
node tests/engine.test.mjs
node tests/errors.test.mjs
node tests/timeout.test.mjs
node tests/installer.test.mjs
node tests/takeover.test.mjs
node tests/api.test.mjs
node tests/client.smoke.test.mjs
node tests/audit/run-all.mjs
```

## 已知限制 / Limits

- 分段依赖服务器 `Range` / `206 Content-Range`；不匹配会重试并失败，不会写出「假成功」的文件。
- Android FUSE 不支持硬链接时，完成阶段回退为「确认目标不存在后 rename」。
- 并发数上调受服务器限速、手机带宽与文件大小影响；小文件（< 1 个分片）实际只有 1 条连接。
- 超时只按“多久没有收到数据”判定；服务器慢慢滴数据不会触发超时。默认 20 秒 / 连续 3 次，可在设置页调整。
- 下载源里的镜像源只适用于 npm registry；Git 地址与 `.tgz` 直链不经过 npm 源，需要本机能直接访问对应主机。
- 接管只覆盖 **通过插件管理器完成的插件安装/更新**；其他插件自己代码里发起的网络下载不会被拦截。
- Git 仓库安装需要本机有 `git`；GitHub 仓库的插件描述要等克隆完成才能读到，检查阶段先显示来源。
- 从本地 tarball 安装会留下 `file:` 依赖记录（见上文「插件安装怎么走」）。
