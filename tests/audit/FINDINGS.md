> **状态更新（2026-11-22 修复后）**：D1–D8 已全部修复，本套件复跑 **44/44 PASS**；其中 8.3 / 8.8 / 10.2 / 13.4 的断言按修复后的正确契约调整（10.2 原断言写错数组；8.3/8.8 允许「从已写入字节续传至完整且 hash 正确」；13.4 改为校验原文件保留 + 新文件名写入）。下文是修复前的原始审计报告，保留以记录缺陷来源。

# dsh-quick-downloader `engine.js` 独立对抗性审计报告

- 审计对象：`/storage/emulated/0/插件/dsh-quick-downloader/engine.js`（791 行，未修改）
- 环境：Android 14 / Termux，Node **v24.18.0**，`os.tmpdir()` = `/data/user/0/com.dsharnessmobile.shell/files/home/tmp`
- 约束遵守：只用 `node` + 本地 `127.0.0.1` HTTP 服务；未访问外网、未安装依赖、未改 profile / 插件、未改 `engine.js` 与作者测试。
- 审计前哈希（可复核）：
  - `engine.js` = `539ef2f56167d9b56de293d0a275e860774d49a3152575093d07495391a79661`
  - `tests/engine.test.mjs` = `46f452d530cf0b368894a0d04f51ca205c3625cdc67f7d13e871a01d85d101ff`
- 所有测试文件只写在 `tests/audit/`；每个用例建独立临时目录，结束清理（复核无残留）。

## 结果总览

| 命令 | 结果 |
| --- | --- |
| `node tests/audit/01-content.mjs` | 13/15 PASS，2 FAIL |
| `node tests/audit/02-lifecycle.mjs` | 11/15 PASS，4 FAIL |
| `node tests/audit/03-faults.mjs` | 6/8 PASS，2 FAIL |
| `node tests/audit/04-extras.mjs` | 4/6 PASS，2 FAIL |
| **合计** | **34/44 PASS，10 FAIL（7 个独立缺陷）** |
| `node tests/audit/run-all.mjs` | 一键全跑 + 汇总；原始输出见 `last-run.log` |
| `node tests/audit/repro-collision.mjs` | 头号缺陷最小复现（确定性）：任务失败 + 最终文件 hash 匹配两个源中任何一个都不是 |

失败用例速查：`2b, 5.4, 10.1, 10.2, 11.2b, 11.4, 8.4, 8.8, 13.1, 13.4`。

## 缺陷清单（按优先级）

### D1（最高优先，数据损坏）并发两个任务同名 → 共用同一个 `.part`，最终文件可能既不是 A 也不是 B

- 复现：`node tests/audit/repro-collision.mjs`（退出码 1）；或用例 `10.1` / `10.2`。
- 最小场景：两个不同 URL、`Content-Disposition` 都是 `filename="same.bin"`，`maxTasks: 2` 同时 `add`：
  ```js
  engine.add({ url: a.url }); engine.add({ url: b.url })
  ```
- 实际（本机多次独立运行均复现）：
  - 一个任务必然 `failed`，`error = ENOENT: ... rename '<dir>/same.bin.part' -> '<dir>/same.bin'`（另一个任务先 rename 走了同一个 `.part`）。
  - 幸存 `same.bin` 的内容取决于两个 fd 的最后写入时序：可能恰好等于 A、恰好等于 B（`last-run.log` 这次等于 B），也可能 **两个源都不匹配**——审计中两次运行观察到这种静默损坏。
  - `repro-collision.mjs` 通过延迟 A 的一个分片把该时序固定下来：连续 3 次均输出 `-> MIXED(corrupt)`，最终文件 size=1048576 但 sha256 既不是 A 也不是 B（每次随机数据不同，hash 不固定）。
- 期望：两个任务各自完成、落到两个不同文件（或第二个自动改名 `same (1).bin`），两个 hash 都等于各自源；`10` 场景下同一 URL 两次 add 也应都 completed。顺序 add 的对照用例 `13.6` 正常（`seq-name.bin` / `seq-name (1).bin`），说明问题只在并发窗口。
- 定位：
  - `uniquePath()` `engine.js:201-214`：只 `fsp.access(<finalPath>)` 探测最终文件，**从不检查/预留 `<finalPath>.part`**，也没有并发锁；两个任务同时调用必然都选中同一路径。
  - `_run()` `engine.js:564-568` 取得 `task.filePath` 后未做任何原子占位；`engine.js:577`（多段）/`589`（单流）用 `'w'` 打开**同一个** `.part`（互相截断）；`engine.js:594` `rename` 无条件覆盖。
- 修复方向：把 `.part` 也纳入唯一名探测（例如对 `.part` 用 `open(..., 'wx')` 原子占位，失败则重新取名）；或在 add/启动时用目录内锁文件串行化命名；最终 rename 前用 `link`/`rename` 的非覆盖语义（见 D8）。

### D2（中高）`HEAD` 宣称 `Accept-Ranges: bytes`、真正 Range 请求却回 200 时，不回落单流，整任务失败

- 复现：`node tests/audit/01-content.mjs` → 用例 `2b`。
- 实际：`probe()` 因 HEAD 的 `accept-ranges` 把 `info.ranges=true`；随后 `GET Range: bytes=0-0` 回 200，该分支没有把 `ranges` 复位。下载阶段每个分片拿 200 后抛 `服务器不再支持分段下载`，重试 3 次后任务 `failed`，目录留下 `<name>.part`（1 MiB，内容为截断/空洞），没有最终文件。
- 期望：Range 请求回 200 即视为服务器不支持分段，自动改走单流并完整落盘（用例 `2a` 已证明朴素无 Range 服务器可以）。
- 定位：`probe()` `engine.js:157-195`（HEAD 设 `ranges` 在 164；非 206 分支 185-192 未 `info.ranges = false`）；`_downloadChunk()` `engine.js:682-689` 把 200 当错误重试，`_downloadChunks`/`_run`（`569-590`）没有单流回落分支。
- 修复方向：probe 收到 200 时清 `ranges`；`_downloadChunk` 收到 200 时置一个 `needsSingleStream` 信号，由 `_run` 关闭多段 handle、清 `_chunks`、重新以单流下载（注意已有 `.part` 需要重开/截断）。

### D3（中）不校验 206 的 `Content-Range` 起始偏移 → 错误字节被静默写成“成功”

- 复现：`node tests/audit/03-faults.mjs` → 用例 `8.4`。
- 实际：服务器对 `bytes=262144-524287` 等请求返回 `206`、`Content-Range: bytes 0-262143/1048576`（偏移不符）但长度正确。引擎照样写到请求偏移，最终任务 `completed`，落盘 sha256 `28fe00f4…`，源文件应为 `252443c5…`——**静默数据损坏**，且 `.part` 已 rename 成最终文件。
- 期望：收到与请求区间不匹配的 206 时按协议错误重试/失败，不得当成功；至少校验 `Content-Range.start === chunk.start`（并校验 `total` 与 probe 一致）。
- 定位：`_downloadChunk()` `engine.js:690-700` 只按 `position` 写入，从未读取 `content-range`；`engine.js:701` 只校验长度；`_run()` `592-601` 无任何完整性校验就报 completed。
- 修复方向：解析并校验 `Content-Range`（start/end/total）；不一致重试，重试耗尽则 failed。可选：任务提供期望大小/校验和时做 end-to-end 校验。

### D4（中高，状态丢失）`dispose()` 后的异步收尾会二次写 stateFile：清掉新引擎状态，且“未完成任务”状态随重启时机漂移

- 复现：`node tests/audit/02-lifecycle.mjs` → `11.2b`、`11.4`；`11.2` 为对照。
- 实际：
  - `11.2`（dispose 后**立即**重建）：未完成任务恢复为 `failed`（符合预期）。
  - `11.2b`（dispose 后等 900ms 重建，同一 stateFile）：同一任务恢复为 `paused`，`error=""`。同一份代码因重启时机不同得到不同状态。
  - `11.4`：引擎 A 下载中被 dispose；引擎 B 同一 stateFile 完成一个新任务并 dispose；等 1s 后用引擎 C 读取：B 的 completed 任务**消失**，只剩 A 的 paused 记录（A 在 dispose 之后的延迟持久化覆盖了 B 写入的 state）。
- 期望：dispose 后不再有任何写 state 的副作用；`stateFile` 的“最后写入者”不能是被销毁的旧引擎；未完成任务状态稳定（按任务书应为 `failed`，或至少两种时机一致）。
- 定位：
  - `_persistSoon()` `engine.js:305-312` 不检查 `_disposed`；`dispose()` `engine.js:736-751` 先同步 `_persist()`（此时 `_run` 还是 `downloading`），再 abort；abort 的 catch/finally 在之后几百毫秒又调用 `_persistSoon()`（`_run` `619-622`），把 `paused` 版本写回去。
  - `_loadState()` `engine.js:270-303`：`284` 的映射 + `288` 的错误文案使 `downloading→failed`、`paused→paused`，于是状态取决于哪次持久化最后落盘。
- 修复方向：`_persistSoon`/`_persist` 在 `_disposed` 时直接 return；dispose 里 abort 后等待 `_run` 收尾完成再持久化一次；或给每个引擎实例一个 generation，旧实例不得覆盖新实例状态。

### D5（中低，磁盘泄露）`clearFinished()` 删除失败任务记录但留下孤立的 `.part`

- 复现：`node tests/audit/04-extras.mjs` → 用例 `13.1`（对照 `13.2`：`remove()` 会删）。
- 实际：分片 500 失败后任务 `failed`，保留 `<name>.part`（1 MiB）。调用 `clearFinished()` 后内存任务清空、界面记录消失，但 `.part` 仍在（`dir=["file.bin.part","state.json"]`），之后没有任何任务引用它，永久占盘。
- 期望：清空已完成/失败任务时同步删除其 `.part`；`completed` 任务的最终文件仍保留（`13.5` 通过）。
- 定位：`clearFinished()` `engine.js:526-533` 只 `this.tasks.delete()`，没有调用 `_removePart()`（对照 `remove()` `516-524` 有调用；`_removePart` `541-544`）。

### D6（中，Android/中文场景）文件名按“字符数”截断而非“字节数” → 长中文/emoji 文件名 `ENAMETOOLONG`

- 复现：`node tests/audit/01-content.mjs` → 用例 `5.4`。`filename*=UTF-8''` + 200 个“中”+`.bin`。
- 实际：`sanitizeFilename` 把名字截到 176 个字符 + `.bin`，UTF-8 为 532 字节；写 `<name>.part` 需要约 537 字节 > NAME_MAX(255) → 任务 `failed`，`error = ENAMETOOLONG`。文件名本来完全可以截短到可用长度后成功下载。
- 期望：按 UTF-8 字节预算截断（保留扩展名、避免切断代理对），落盘成功。
- 定位：`sanitizeFilename()` `engine.js:36-40`（`name.length` 是 UTF-16 码元数，不是字节）；`_run()` `577`/`589` 打开 `.part` 时才会炸。
- 修复方向：`Buffer.byteLength(name,'utf8')` 循环裁剪（考虑 `.part` 后缀余量，例如 ≤ 245 字节），或按 code point 截断后用 `Buffer.byteLength` 验证。

### D7（低，状态/UI）分片重试时重复累加 `task.done`，失败任务显示 100%

- 复现：`node tests/audit/03-faults.mjs` → 用例 `8.8`。
- 实际：服务器每次只回半个分片，引擎重试 3 次，每次都 `task.done += slice.length`（同一段数据被写 3 次、计 3 次）。任务最终 `failed`，但 `view.done == view.total == 1048576`、`percent=100%`。
- 期望：重试应从 `task.done` 回滚本次尝试已计入的字节，或按“chunk 完成”计数；失败任务不应显示 100%。
- 定位：`_downloadChunk()` `engine.js:690` 每次 attempt 从 `chunk.start` 重写，但 `engine.js:698` 无条件累加；`view()` `engine.js:341` 把 `done` 夹到 `total`，把超计隐藏成 100%。
- 附注（未计入 FAIL）：`7.4` 观察到 pause→resume 后若无完整分片，`done` 会从暂停点回落到 0（`engine.js:571-582` 只统计 done chunk），进度条会倒退；数据正确，但 UI 非单调。

### D8（低-中，数据丢失风险）最终 `rename` 无条件覆盖下载期间出现在目标路径的文件

- 复现：`node tests/audit/04-extras.mjs` → 用例 `13.4`。
- 实际：下载进行中在 `task.path` 写入 `PRECIOUS-USER-DATA`；任务完成时 `rename` 把它覆盖，文件变成 2 MiB 下载内容（`sha=29056c72…`）。
- 期望：rename 前重新检查目标是否存在（存在则改名），或使用非覆盖语义；至少不要静默丢掉用户文件。
- 定位：`engine.js:594` `fsp.rename(partPath, task.filePath)`（POSIX rename 覆盖）；唯一名检查在 `engine.js:565` 就已过期（TOCTOU）。与 D1 同源。

### 其它观察（未计入失败，供参考）

- `_downloadChunks()` `Promise.all(workers)`（`engine.js:664`）在首个分片彻底失败时立即 reject，但其余 worker 仍在跑，之后会向已关闭的 handle 写入（EBADF）并继续发请求；本次测试未造成额外损坏，但会产生无效请求/日志噪音，且 `task.done` 在 failed 后仍可能变动。
- `_run()` 成功路径（`592-601`）不检查 `_cancel`：极端窗口下 cancel 落在 `close()` 与 `rename()` 之间仍会报 completed（本机窗口过窄，未做成稳定用例）。
- `add()` `engine.js:405-407` 先 `path.resolve()` 再判断 `path.isAbsolute()`，后者恒真（死代码），没有实际风险。
- `probe()` 对不支持 Range 的服务器会发出一个无 Range 的 HEAD + 一个带 Range 的 GET，后者在收到 200 后 `body.cancel()`，大文件也不会被完整读取，行为合理。

## 用例明细

### 01-content.mjs（15）

| ID | 场景 | 结果 | 备注 |
| --- | --- | --- | --- |
| 1 | 16 连接 / 3.4MB 分段下载 | PASS | maxConcurrent=13，14 个 Range，hash 一致，无 `.part` |
| 2a | 朴素无 Range 服务器回退单流 | PASS | hash 一致 |
| 2b | HEAD 宣称 Accept-Ranges 但 GET 回 200 | **FAIL** | 任务 failed “服务器不再支持分段下载”，遗留 `.part` → D2 |
| 3a | 302 → 另一台 Range 服务器 | PASS | Range 跟随重定向，重定向后的文件名生效 |
| 3b | 302 → 另一台单流服务器 | PASS | hash 一致 |
| 4.1 | 0 字节 | PASS | 空文件 + 空文件 sha |
| 4.2 | 1 字节 | PASS | |
| 4.3 | 正好 1 个分片（256KiB） | PASS | probe + 1 个 206 |
| 4.4 | 正好 2 个分片（512KiB） | PASS | 末分片边界正确 |
| 5.1 | `filename*=UTF-8''` 中文/emoji | PASS | `中文-测试🎉.bin` 精确落盘 |
| 5.2 | URL 中 percent-encoded 中文文件名 | PASS | `报告-📦.dat` |
| 5.3 | `../../evil.bin` 路径穿越 | PASS | 被收拢为 `evil-escape.bin`，未逃出目录 |
| 5.4 | 长中文文件名（>255 字节） | **FAIL** | ENAMETOOLONG → D6 |
| 6 | 目录已有同名文件 | PASS | 自动 `report (1).pdf`，旧文件未动 |
| 12 | chunked（无 content-length） | PASS | 单流完整，hash 一致 |

### 02-lifecycle.mjs（15）

| ID | 场景 | 结果 | 备注 |
| --- | --- | --- | --- |
| 7.1 | pause 保留 `.part`，resume 后 hash 正确 | PASS | pausedAt=81920/2097152 |
| 7.2 | pause → cancel：`.part` 删除 | PASS | 无最终文件残留 |
| 7.3 | 下载中 cancel：`.part` 删除、无僵尸 | PASS | |
| 7.4 | 两次 pause/resume | PASS | hash 正确；进度有回落到 0 的现象（见 D7 附注） |
| 7.5 | 暂停 A 不影响并发 B | PASS | B 完成，A 恢复后 hash 正确 |
| 9.1 | maxTasks=1 不超发、队列排空 | PASS | maxActive=1，3 个任务串行 |
| 9.2 | 失败任务不阻塞队列 | PASS | failed 后排队任务 completed |
| 9.3 | maxTasks=2 用满两槽且不超发 | PASS | maxActive=2，4 个任务完成 |
| 10.1 | 同一 URL 连续 add 两次 | **FAIL** | 第二个任务 ENOENT，文件本身完整 → D1 |
| 10.2 | 两个不同源、同名并发 | **FAIL** | 一任务 failed，幸存文件 hash 两个源都不匹配（数据损坏）→ D1 |
| 11.1 | 重启后 completed 仍 completed | PASS | 路径/hash 保持 |
| 11.2 | 下载中 dispose，立即重启 | PASS | 恢复为 failed + “下载在应用重启时中断” |
| 11.2b | 下载中 dispose，900ms 后重启 | **FAIL** | 恢复为 paused → D4（状态随时机漂移） |
| 11.3 | 重启后 resume 失败任务 | PASS | hash 正确 |
| 11.4 | 旧引擎 dispose 后不得覆盖新引擎状态 | **FAIL** | 新引擎 completed 记录被旧引擎延迟持久化抹掉 → D4 |

### 03-faults.mjs（8）

| ID | 场景 | 结果 | 备注 |
| --- | --- | --- | --- |
| 8.1 | 单分片瞬时 500（2 次） | PASS | 第 3 次成功，hash 一致 |
| 8.2 | 单分片永久 500 | PASS | 明确 failed（`HTTP 500`）、无最终文件、保留 `.part`；修好后 resume 完成 |
| 8.3 | 分片 body 短于请求（谎报） | PASS | 明确 failed（“分片长度不足”），不会假成功 |
| 8.4 | 206 的 Content-Range 偏移错误 | **FAIL** | 报 completed，落盘 sha 与源不符（静默损坏）→ D3 |
| 8.5 | 分片退避重试中 cancel | PASS | canceled、`.part` 删除、300ms 后无复活 |
| 8.6 | HEAD/Range 探测被 500，普通 GET 正常 | PASS | 回退单流成功 |
| 8.7 | 单流中途断连 | PASS | 明确 failed；修好后 resume 完整 |
| 8.8 | 重试导致进度超计 | **FAIL** | failed 任务显示 done=total、100% → D7 |

### 04-extras.mjs（6）

| ID | 场景 | 结果 | 备注 |
| --- | --- | --- | --- |
| 13.1 | 失败任务 `clearFinished()` 后 `.part` 清理 | **FAIL** | 留下 1 MiB 孤立 `.part` → D5 |
| 13.2 | `remove()` 失败任务（对照） | PASS | `.part` 删除 |
| 13.3 | `retry()` 失败任务 | PASS | 重试后 hash 正确 |
| 13.4 | 下载期间目标路径被外部创建 | **FAIL** | 最终 rename 覆盖用户文件 → D8 |
| 13.5 | `clearFinished()` 已完成任务（对照） | PASS | 记录清空、最终文件保留 |
| 13.6 | 同名但顺序 add（对照） | PASS | `seq-name.bin` / `seq-name (1).bin` |

## 覆盖与未覆盖

已覆盖（对应任务书 1–12 全部有对应用例）：分段/16 并发/3MB+、Range→200 回退、302 双场景、0/1/分片边界、中文/emoji/长中文/路径穿越文件名、同名不覆盖、pause/resume/cancel 与 `.part` 生命周期、5xx 重试与永久失败、maxTasks 队列、同一 URL 重复 add、跨引擎重启续传、chunked 单流；额外加了瞬时/永久 500、截断 body、错误 Content-Range、重试中 cancel、探测被 5xx、单流断连、`clearFinished`/`remove`/`retry`、目标路径覆盖竞态。

未覆盖：HTTPS/TLS 与证书错误、HTTP/2、代理/鉴权/302 到不同 host 的敏感头策略、IPv6、磁盘满 ENOSPC、超过 2GB 的大文件、真实弱网丢包、服务器在下载中途改变文件内容/大小、多进程共享同一 stateFile、`client.js`/Web GUI。测试目录使用 `os.tmpdir()`（ext4 语义），未直接写 `/storage/emulated/0`（FUSE）；NAME_MAX=255 的结论在 FUSE 上同样成立，但若需验证 FUSE 重命名语义可补一条实机目录用例。

## 建议修复顺序

1. **D1**：并发同名任务共用 `.part` → 静默数据损坏（唯一会产出“假成功坏文件”的路径），且修复面小（`uniquePath` + `.part` 原子占位）。
2. **D4**：dispose 后二次持久化会丢任务状态，插件热重载即可能触发。
3. **D2 / D3**：协议健壮性，避免常见误配置服务器直接失败或写坏文件。
4. D5 / D6 / D7 / D8 按成本择机修（D6 对中文用户体感明显）。
