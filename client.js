/**
 * dsh-quick-downloader — browser half.
 *
 * Registers a Settings section that owns the downloader: connection count,
 * simultaneous tasks, default directory, a "new download" form with a
 * directory chooser, and the live task list. All state and every operation
 * live on the Host half (`/dsh-quick-downloader/api`), so reloading the page never
 * stops a download.
 */
window.__ModuleLoader__.load({
  id: 'dsh-quick-downloader',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dshQuickDownloader'
    const API = '/dsh-quick-downloader/api'

    const zh = {
      'page.title': '高速线程下载器',
      'page.subtitle': '多连接高速下载：把一个文件拆成多段并行拉取，并发数与目录都可在这里管理；插件也能先走这里下载安装包。',
      'settings.title': '下载设置',
      'settings.connections': '每任务连接数',
      'settings.connectionsHint': '同一文件同时发起的连接数，默认 16。',
      'settings.maxTasks': '同时下载任务数',
      'settings.maxTasksHint': '超过数量的任务排队等待。',
      'settings.timeoutMode': '超时判定',
      'settings.timeoutMode.auto': '自动（按实测延迟）',
      'settings.timeoutMode.fixed': '固定秒数',
      'settings.timeoutModeHint': '自动：开始下载时先发一个测试包，用它返回的延迟 ×2 作为超时；之后每超时一次就把预算再翻倍，并自动重试（固定 3 次）。测试包同时带回文件大小。',
      'settings.timeout': '超时时间（秒）',
      'settings.timeoutHint': '连续这么久没有收到数据就视为超时。',
      'settings.timeoutRetries': '超时重试次数',
      'settings.timeoutRetriesHint': '同一分段连续超时达到这个次数后，提示「链接不稳定」。',
      'tasks.latency': '延迟',
      'tasks.watchdog': '超时阈值',
      'settings.source': '下载源',
      'settings.sourceHint': '插件安装包从哪个 npm 源下载。「自动」会先测速，优先使用较快的源，失败时换另一个。',
      'settings.source.official': '官方源（registry.npmjs.org）',
      'settings.source.mirror': '镜像源（registry.npmmirror.com）',
      'settings.source.auto': '自动（官方源慢时用镜像源）',
      'settings.takeover': '接管所有下载',
      'settings.takeoverHint': '打开后，Harness 里所有插件安装和更新都会先走本下载器；高速下载失败会自动改用原版安装。',
      'settings.takeoverOn': '已接管',
      'settings.takeoverOff': '未接管',
      'settings.takeoverUnavailable': '接管暂不可用：没有找到插件管理器',
      'settings.takeoverFallback': '上次高速下载失败，已回落原版：{message}',
      'settings.takeoverStats': '已接管 {accelerated} 次安装，回落原版 {fallbacks} 次。',
      'settings.proxy': 'GitHub 代理 / VPN',
      'settings.proxyHint': '连不上 GitHub 时用这里的代理下载。选「自动」会扫描本机常见的代理端口（7890、1080 等）并实测能不能连上 GitHub。',
      'settings.proxy.auto': '自动检测本机代理',
      'settings.proxy.off': '不使用代理',
      'settings.proxy.manual': '手动填写代理',
      'settings.proxyPlaceholder': '例如 127.0.0.1:7890 或 socks5://127.0.0.1:1080',
      'settings.proxyDetect': '检测代理',
      'settings.trustCa': '信任本机证书（VPN/代理解密 HTTPS 时必开）',
      'settings.trustHint': '有些 VPN 或代理会解密 HTTPS，用一张装在系统里的证书给所有网站签名。系统浏览器认它，Node 默认不认，于是 GitHub 一律报证书错误、看起来像「连不上」。打开后会把系统与用户证书一起信任；下载时 curl/git 也会用同一份证书。',
      'settings.trustOn': '已信任本机证书：新增 {added} 张（共 {total} 张，其中用户安装 {userCas} 张）。',
      'settings.trustOff': '未开启：只信任 Node 自带的证书。如果开了 HTTPS 解密类 VPN，GitHub 会一直报证书错误。',
      'settings.trustRecheck': '重新读取证书',
      'settings.trustChecking': '读取中…',
      'settings.proxyDetecting': '检测中…',
      'settings.proxyFound': '可用：{proxy}（{source}）',
      'settings.proxyNotFound': '没找到可用的本机代理。请确认代理软件已启动，或手动填写地址。',
      'settings.proxyVpn': '检测到 VPN 接口：{names}',
      'settings.proxyOffNote': '已关闭代理：GitHub 直连。',
      'settings.proxyManualEmpty': '手动模式还没填代理地址。',
      'settings.proxyUsed': '上次下载使用的代理：{proxy}',
      'settings.takeoverEvent.accelerated': '接管成功',
      'settings.takeoverEvent.fallback': '已回落原版',
      'settings.takeoverEvent.passthrough': '交给原版',
      'settings.takeoverNoManager': '没找到插件管理器，可以用下面的「下载并安装」手动安装。',
      'install.byTakeover': '由「接管所有下载」自动处理',
      'install.viaArchive': 'GitHub 压缩包',
      'settings.dir': '默认下载目录',
      'settings.save': '保存设置',
      'settings.saved': '已保存',
      'settings.note': '设置只影响之后新建的任务；正在下载的任务保持原并发数。',
      'form.title': '新建下载',
      'form.url': '链接（http/https）',
      'form.urlPlaceholder': 'https://example.com/file.zip',
      'form.dir': '保存到',
      'form.dirPlaceholder': '留空使用默认下载目录',
      'form.filename': '文件名（可选）',
      'form.filenamePlaceholder': '留空使用服务器文件名',
      'form.start': '开始下载',
      'form.choose': '选择目录',
      'form.resetDir': '用默认目录',
      'form.invalidUrl': '请输入 http/https 链接',
      'form.hint': '直链会直接加入下载队列；GitHub 仓库、Release 或网页会先列出文件，由你选择，默认不选。',
      'form.resolving': '正在解析…',
      'form.added': '已加入下载队列：{count} 个任务。',
      'form.filenameSingleHint': '仅选中一个文件时可改名；批量下载保留各自文件名。',
      'files.title': '选择要下载的文件',
      'files.mode': '选择方式',
      'files.multiple': '多选',
      'files.single': '单选',
      'files.hint': '文件夹仅用于浏览，不会被选中或自动下载整个仓库。',
      'files.all': '全选当前页',
      'files.clear': '清空',
      'files.selected': '已选 {count} / {total} 个文件',
      'files.download': '下载选中（{count}）',
      'files.folderCount': '整个文件夹：{count} 个文件（{bytes}）',
      'files.folderHint': '这是整个文件夹。勾选后会把里面所有文件按原目录结构下载到你选的位置。',
      'files.downloadFolder': '下载整个文件夹（{count} 个文件）',
      'files.folderQueued': '已加入文件夹任务（{count} 个文件）',
      'files.folderMode': '改为整目录下载',
      'files.browseMode': '改为逐个挑选',
      'files.adding': '正在加入队列…',
      'files.parent': '上一级',
      'files.next': '下一页',
      'files.view.files': '仓库文件',
      'files.view.releases': 'Release 附件',
      'files.path': '路径：{path}',
      'files.size': '大小：{size}',
      'files.source': '来源：{source}',
      'files.sourceUnknown': '来源未知',
      'files.directory': '文件夹 · 点击打开',
      'files.noFiles': '当前页没有可选文件，可打开目录、切换视图或浏览下一页。',
      'files.groupDefault': '文件',
      'install.title': '安装插件（高速下载）',
      'install.hint': '点「下载并安装」会先检查地址并显示插件信息（检查期间按钮不可点），检查不通过就停在这里告诉你原因；通过后用本下载器多线程下载（GitHub 仓库会克隆或改用压缩包，下载后本地打包），校验通过后只做本地安装，更新时先删除旧版本。',
      'install.spec': '插件地址（包名 / GitHub / .tgz / 本地目录）',
      'install.specPlaceholder': '例如 dsh-plugin-whale-pet@0.2.9 或 github:MeteorNOX/DeepSeek-Balance-Whale-Widget',
      'install.check': '检查',
      'install.checking': '正在检查插件信息…',
      'install.start': '下载并安装',
      'install.startBusy': '正在处理…',
      'install.checkFailedTitle': '检查失败',
      'install.kind': '来源',
      'install.kind.registry': 'npm 包',
      'install.kind.git': 'GitHub 仓库',
      'install.kind.tarball': '压缩包直链',
      'install.kind.path': '本地目录',
      'install.versionLine': '版本 {version}',
      'install.description': '描述',
      'install.noDescription': '这个插件没有写描述。',
      'install.gitNoDescription': 'GitHub 仓库会在下载后读取插件描述。',
      'install.installedNote': '已安装 {version}，安装时会先删除旧版本。',
      'install.notInstalled': '尚未安装。',
      'install.sourceNote': '下载源：{source}',
      'install.hostNote': '来源：{host}',
      'install.warning': '插件以本机权限运行，只安装你信任的来源。',
      'install.empty': '还没有安装记录。',
      'install.jobs': '安装记录',
      'install.fast': '高速下载 + 本地安装',
      'install.git': 'GitHub 下载 + 本地打包安装',
      'install.local': '本地目录安装',
      'install.restart': '需要重启 DSH 后生效。',
      'install.phase.queued': '准备中…',
      'install.phase.checking': '正在检查插件信息…',
      'install.phase.resolving': '解析下载地址中…',
      'install.resolvingHint': '正在确定真实下载地址并探测连通性（这一步不下载文件）。',
      'install.phase.downloading': '高速下载中',
      'install.phase.verifying': '校验安装包…',
      'install.phase.removing': '先删除旧版本…',
      'install.phase.installing': '本地安装中…',
      'install.phase.restoring': '安装失败，正在恢复旧版本…',
      'install.phase.done': '已完成',
      'install.phase.failed': '失败',
      'settings.fixSource': '安装后更正代码来源',
      'settings.fixSourceHint': '默认开启。安装成功后自动取本次安装的真实远程来源，无需手填：npm 写包名@版本，Git 写 github:owner/repo#提交，避免依赖指向本地下载缓存而无法更新。',
      'settings.fixSourceDone': '来源已更正为 {source}',
      'settings.removeAfterInstall': '安装成功后移除下载文件',
      'settings.removeAfterInstallHint': '安装成功后删掉已经校验过的安装包。关掉会留着，下次重新安装或更新同一插件时不必重新下载。',
      /* The three notes below share one fixed slot and are written to read in
         the same number of lines, because a difference would resize the slot and
         shift every card underneath the moment a switch moves. */
      'settings.removeAfterInstallWarn': '删除只影响本地安装包，依赖已经指向远程来源：以后更新照常，只是下次要重新下载一遍。',
      'settings.removeAfterInstallWarnNoFix': '依赖会回退到 npm 版本号。Git 安装的插件没有 npm 来源，它的安装包会保留，不会被删除。',
      'settings.removeAfterInstallIdle': '关掉会保留已校验的安装包，下次重新安装或更新同一插件时不必重新下载；打开则每次都要重新下载。',
      'install.dropped': '安装包已移除',
      'install.kept': '安装包已保留',
      'install.retry': '重试安装',
      'install.retrying': '正在重试…',
      'install.retryHint': '已校验的本地包会保留下来，重试不会重新下载。',
      'install.progress.git-resolve': '正在探测仓库连通性…',
      'install.progress.git-clone': '正在克隆仓库…',
      'install.progress.git-pack': '正在打包…',
      'install.progress.git-archive': '正在改用压缩包下载…',
      'install.progress.clone': '正在克隆仓库…',
      'install.progress.pack': '正在打包…',
      'install.progress.archive': '正在生成压缩包…',
      'install.removed': '已先删除旧版本 {version}。',
      'install.restored': '安装失败，已恢复旧版本 {version}。',
      'install.restoreFailed': '安装失败，恢复旧版本也没成功，请到插件页确认状态。',
      'tasks.title': '下载任务',
      'tasks.empty': '还没有下载任务。把链接粘贴到上面就能开始。',
      'tasks.clear': '清除已结束',
      'tasks.active': '进行中',
      'tasks.unknownSize': '大小未知',
      'tasks.speed': '速度',
      'tasks.retrying': '连接超时，正在重试（{attempt}/{max}）…',
      'tasks.remaining': '剩余',
      'tasks.connections': '连接',
      'tasks.openSettings': '',
      'action.pause': '暂停',
      'action.resume': '继续',
      'action.cancel': '取消',
      'action.retry': '重试',
      'action.remove': '删除',
      'remove.title': '确定删除该任务吗？',
      'remove.fileHint': '顺便删除已下载文件',
      'remove.confirm': '确认',
      'remove.redownload': '重新下载',
      'remove.busy': '正在删除…',
      'remove.cancel': '取消',
      'remove.keepNote': '只删除这条任务记录，已下载的文件会保留。',
      'status.queued': '排队中',
      'status.connecting': '正在连接…',
      'status.retrying': '重试中',
      'status.downloading': '下载中',
      'status.paused': '已暂停',
      'status.completed': '已完成',
      'status.failed': '失败',
      'status.canceled': '已取消',
      'picker.title': '选择下载目录',
      'picker.up': '上一级',
      'picker.choose': '使用此目录',
      'picker.cancel': '取消',
      'picker.newName': '新建文件夹名称',
      'picker.create': '新建',
      'picker.empty': '这个目录下没有子目录',
      'picker.notWritable': '该目录不可写',
      'picker.denied': '无法读取该目录',
      'picker.roots': '磁盘',
      'picker.pathEdit': '直接输入路径',
      'picker.system': '系统对话框',
      'picker.browse': '浏览选择',
      'picker.systemOpening': '正在打开…',
      'picker.browseOnly': '这个环境没有系统文件夹对话框，请用「浏览选择」。',
      'error.generic': '操作失败',
      'common.retryHint': '可点击重试。',
      'common.close': '关闭',
      'err.BAD_URL': "这不是有效的下载链接。请使用以 http:// 或 https:// 开头的完整链接。",
      'err.RESOLVE_EMPTY': '没有找到可下载的公开文件。请换一个文件直链、GitHub 文件/目录或含文件链接的网页。',
      'err.RESOLVE_LIMIT': '解析已达到安全限制，本次只显示部分内容；若有下一页，可继续浏览。',
      'err.RESOLVE_TIMEOUT': '解析下载地址超时。请检查网络或代理，稍后重试。',
      'err.RESOLVE_GITHUB_AUTH': 'GitHub 资源不存在或需要登录授权。请检查地址，或使用公开仓库/附件链接。',
      'err.RESOLVE_RATE_LIMIT': '解析请求受到网站限流。请稍后重试，避免连续刷新。',
      'err.SELECTION_EXPIRED': '文件列表已过期。请点「开始下载」重新解析，再选择文件。',
      'err.SELECTION_INVALID': '所选文件或列表无效。请点「开始下载」重新解析，再选择当前列表中的文件。',
      'err.NETWORK': "网络连接失败，没能连上服务器。请检查网络后重试。",
      'err.OFFLINE': "网络似乎断开了。请恢复网络后重试。",
      'err.DNS_NOT_FOUND': "找不到这个网站的地址（域名解析失败）。请检查链接里的域名是否拼写正确，或换个网络再试。",
      'err.DNS_TEMP': "域名解析暂时失败，通常是网络不稳定。请稍后重试。",
      'err.CONN_REFUSED': "服务器拒绝连接。可能服务已关闭或该地址不提供下载，请稍后重试或换一个下载源。",
      'err.CONN_RESET': "连接被服务器中途断开。请重试，或稍后再试。",
      'err.LINK_UNSTABLE': "链接不稳定，请稍后再试。",
      'err.TIMEOUT': "连接服务器超时。请检查网络，或稍后重试。",
      'err.TLS': "安全连接（HTTPS）建立失败。可能是证书有问题，或网络需要代理。",
      'err.REDIRECT_LOOP': "链接跳转次数过多，服务器没有给出最终文件。请检查链接是否正确。",
      'err.HTTP_400': "服务器无法理解这个请求（400）。请确认链接完整、没有多余字符。",
      'err.HTTP_401': "需要登录或授权才能下载（401）。请确认链接是否带有效期签名，或换一个公开的下载地址。",
      'err.HTTP_403': "服务器拒绝访问（403）。可能需要登录、链接已过期，或该资源对当前网络/地区不可用。",
      'err.HTTP_404': "服务器返回 404：文件不存在或链接已失效。请检查链接是否完整，或确认文件是否已被删除。",
      'err.HTTP_405': "服务器不接受这种下载方式（405）。请稍后重试，或换一个下载源。",
      'err.HTTP_408': "服务器等待请求超时（408）。请稍后重试。",
      'err.HTTP_410': "文件已被服务器移除（410）。请换一个下载地址。",
      'err.HTTP_416': "服务器无法提供请求的文件范围（416）。文件可能已在下载过程中被替换，请重试。",
      'err.HTTP_429': "请求太频繁被服务器限流（429）。请稍等一会儿再试，或把连接数调低一点。",
      'err.HTTP_5XX': "服务器出错了（HTTP {status}），通常是对方临时故障。请稍后重试；如果一直失败，换个下载源。",
      'err.HTTP_STATUS': "服务器返回了异常状态（HTTP {status}）。请稍后重试，或换一个下载源。",
      'err.RANGE_MISMATCH': "服务器返回的文件范围和请求对不上，文件可能在下载过程中变了。请重试；如果反复失败，先关闭分段下载。",
      'err.SIZE_MISMATCH': "下载到的数据不完整（期望 {expected} 字节，实际 {got} 字节）。请重试。",
      'err.NO_SPACE': "手机存储空间不足，无法写入文件。请清理空间后重试。",
      'err.PERMISSION': "没有权限写入这个目录。请换一个下载目录（例如「下载」文件夹）。",
      'err.READ_ONLY': "这个目录是只读的，不能保存文件。请换一个目录。",
      'err.NAME_TOO_LONG': "文件名太长，系统无法创建。请改用短一点的文件名。",
      'err.IS_DIRECTORY': "目标位置是一个文件夹，不能当文件名使用。请换一个文件名。",
      'err.DIR_MISSING': "保存目录不存在或无法访问。请重新选择一个下载目录。",
      'err.FILE_BUSY': "文件正被其他程序占用，暂时无法写入。请关闭占用它的程序后重试。",
      'err.PICKER_UNAVAILABLE': "这个环境没有可用的系统文件夹对话框（{mode}）。已改用「浏览选择」，可以在里面直接挑选或输入路径。",
      'err.PICKER_CANCELED': "没有选择文件夹。",
      'err.FILE_NAME': "无法确定保存的文件名，请重试或手动指定文件名。",
      'err.INTERRUPTED': "下载在应用重启时中断。可以点「重试」重新下载（会从头开始）。",
      'err.TASK_NOT_FOUND': "任务不存在，可能已经被删除。",
      'err.TASK_STATE': "当前状态下不能执行这个操作。请刷新后再试。",
      'err.TASK_RUNNING': "任务正在下载，请先暂停或取消再删除。",
      'err.INVALID_NAME': "名称无效，请换一个名字。",
      'err.BAD_ACTION': "下载器不认识这个操作（{action}）。请刷新页面后重试。",
      'err.UNSUPPORTED_ACTION': "这个操作（{action}）不适用于{kind}类型的任务。下载任务支持暂停/继续/取消/重试/移除，安装任务只支持重试。",
      'err.UNKNOWN': "下载失败：{detail}",
      'err.PLUGIN_SPEC': "这个安装地址无法识别。可以填 npm 包名（例如 dsh-plugin-whale-pet@1.2.3）、GitHub 地址（例如 github:MeteorNOX/DeepSeek-Balance-Whale-Widget）、.tgz 直链，或本机上的目录。",
      'err.PLUGIN_NOT_FOUND': "npm 上找不到这个插件（{name}）。请检查包名是否拼写正确；如果是 GitHub 插件，请改用 github:owner/repo 形式。",
      'err.PLUGIN_NO_VERSION': "找不到 {name} 的版本 {range}。请换一个已发布的版本。",
      'err.PLUGIN_METADATA': "读取插件信息失败：{detail}。请稍后重试，或在设置里换一个下载源。",
      'err.PLUGIN_TARBALL': "插件信息里没有可用的安装包地址，无法走高速下载。",
      'err.PLUGIN_INTEGRITY': "下载的安装包校验不通过（可能传输中损坏）。请重试；如果反复失败，换一个下载源。",
      'err.PLUGIN_NO_MANAGER': "当前环境没有提供插件安装服务，无法安装插件。",
      'err.PLUGIN_INSTALL_FAILED': "插件安装失败：{detail}",
      'err.PLUGIN_ALREADY': "这个插件已经安装过了。下载器会自动先删除旧版本再安装新版本；如果仍然出现，请刷新页面重试。",
      'err.PLUGIN_NOT_BUNDLE': "这个包不是 DSH 插件（没有声明 dsh.bundle），不能安装。",
      'err.PLUGIN_INCOMPATIBLE': "这个插件与当前 DSH 版本不兼容：{detail}",
      'err.PLUGIN_APPROVAL': "安装插件需要「完全访问」权限。请在权限设置里切换到完全访问后再试。",
      'err.PLUGIN_NO_PNPM': "找不到 pnpm，无法安装插件。请先安装 pnpm。",
      'err.PLUGIN_TIMEOUT': "插件安装超时，可能网络太慢。可以稍后重试。",
      'err.PLUGIN_DISK_FULL': "磁盘空间不足，插件安装失败。请清理空间后重试。",
      'err.PLUGIN_PERMISSION': "没有权限写入 DSH 配置目录，插件安装失败。",
      'err.PLUGIN_BUILD_BLOCKED': "这个插件带有需要批准的安装脚本，已停下等待确认。请用原版安装流程批准后重试。",
      'err.PLUGIN_REMOVE_FAILED': "安装前先删除旧版本时失败：{detail}。旧版本可能还在使用中，请重启 DSH 后重试。",
      'err.PLUGIN_RESTORE_FAILED': "更新失败，重新安装旧版本也失败了：{detail}。请到插件页确认状态。",
      'err.GIT_MISSING': "这台设备上找不到 git 命令，无法下载 GitHub 等 Git 仓库形式的插件。请先安装 git 后再试。",
      'err.GIT_TIMEOUT': "连接 {host} 超时（{seconds} 秒没有响应）。GitHub 等 Git 地址不经过 npm 下载源，需要本机能直接访问它或配置代理；如果这个插件也发布在 npm 上，请改填包名。",
      'err.GIT_UNREACHABLE': "无法连接 {host}。GitHub 等 Git 地址不经过 npm 下载源，需要本机能直接访问它或配置代理；如果这个插件也发布在 npm 上，请改填包名。",
      'err.GIT_CLONE_FAILED': "下载 Git 仓库失败：{detail}",
      'err.GIT_PACK_FAILED': "把 Git 仓库打包成本地安装包失败：{detail}",
      'err.GIT_NO_PACKAGE': "这个 Git 仓库里没有可安装的 package.json，无法作为插件安装。",
      'err.GIT_SSH_MISSING': "这台设备没有 ssh 命令，无法用 SSH 地址下载 Git 仓库。请改用 https 地址或 github:owner/repo 形式。",
      'err.GIT_REPO_NOT_FOUND': "在 {host} 上找不到这个 Git 仓库。请检查地址是否拼写正确；如果是私有仓库，请改用 npm 包名或配置代理。",
      'err.GIT_AUTH_REQUIRED': "在 {host} 上找不到这个仓库，或它需要登录才能访问（私有仓库）。请检查地址是否拼写正确；私有仓库请改用 npm 包名或配置代理。",
      'err.GITHUB_BLOCKED': "连不上 {host}：本机直连不通，也没找到可用的 VPN 或本地代理。请先打开 VPN/代理软件再试；如果已经打开，到上面「GitHub 代理 / VPN」里点「检测代理」，或手动填代理地址（例如 127.0.0.1:7890）。",
      'err.GITHUB_PROXY_FAILED': "通过代理 {proxy} 连接 {host} 失败。请确认代理软件正在运行，或换一个代理地址再试。",
      'err.PROXY_INVALID': "代理地址「{value}」看不懂。请填成 主机:端口（例如 127.0.0.1:7890），或带协议的 socks5://127.0.0.1:1080。",
      'err.GIT_FALLBACK_TARBALL': "Git 直连不通，已改用 GitHub 的压缩包下载地址重试。",
    }

    const en = {
      'page.title': 'High-Speed Threaded Downloader',
      'page.subtitle': 'Multi-connection downloads: one file is fetched in parallel segments. Manage concurrency and destination here; plugin installers can fetch their tarballs the same way.',
      'settings.title': 'Download settings',
      'settings.connections': 'Connections per task',
      'settings.connectionsHint': 'Parallel connections for one file. Default 16.',
      'settings.maxTasks': 'Simultaneous tasks',
      'settings.maxTasksHint': 'Extra tasks wait in the queue.',
      'settings.timeoutMode': 'Timeout detection',
      'settings.timeoutMode.auto': 'Auto (from measured latency)',
      'settings.timeoutMode.fixed': 'Fixed seconds',
      'settings.timeoutModeHint': 'Auto: a small test request is sent when the download starts and twice its round-trip time becomes the timeout; every consecutive timeout doubles that budget again and retries (always 3 times). The same test packet returns the file size.',
      'settings.timeout': 'Timeout (seconds)',
      'settings.timeoutHint': 'No data for this long counts as a timeout.',
      'settings.timeoutRetries': 'Timeout retries',
      'settings.timeoutRetriesHint': 'After this many consecutive timeouts on one segment, the task reports an unstable link.',
      'tasks.latency': 'Latency',
      'tasks.watchdog': 'Timeout budget',
      'settings.source': 'Download source',
      'settings.sourceHint': 'Which npm source plugin tarballs come from. Auto pings both and prefers the faster one, with the other as fallback.',
      'settings.source.official': 'Official (registry.npmjs.org)',
      'settings.source.mirror': 'Mirror (registry.npmmirror.com)',
      'settings.source.auto': 'Auto (mirror when the official source is slow)',
      'settings.takeover': 'Take over all downloads',
      'settings.takeoverHint': 'When on, every plugin install and update in the Harness goes through this downloader first; a failed fast path falls back to the original installer.',
      'settings.takeoverOn': 'Active',
      'settings.takeoverOff': 'Off',
      'settings.takeoverUnavailable': 'Takeover unavailable: no plugin manager was found',
      'settings.takeoverFallback': 'Last fast download failed and fell back to the original installer: {message}',
      'settings.takeoverStats': 'Took over {accelerated} install(s), fell back {fallbacks} time(s).',
      'settings.proxy': 'GitHub proxy / VPN',
      'settings.proxyHint': 'Used when GitHub cannot be reached. “Auto” scans common local proxy ports (7890, 1080 …) and actually tests them against GitHub.',
      'settings.proxy.auto': 'Detect a local proxy',
      'settings.proxy.off': 'No proxy',
      'settings.proxy.manual': 'Enter a proxy',
      'settings.proxyPlaceholder': 'e.g. 127.0.0.1:7890 or socks5://127.0.0.1:1080',
      'settings.proxyDetect': 'Detect',
      'settings.trustCa': 'Trust this device’s certificates (needed when a VPN decrypts HTTPS)',
      'settings.trustHint': 'Some VPNs and proxies decrypt HTTPS and sign every site with a certificate installed in the system store. The system browser accepts it, Node does not, so GitHub always fails with a certificate error and looks unreachable. Turning this on trusts the system and user stores together; curl and git use the same bundle while downloading.',
      'settings.trustOn': 'Device certificates trusted: {added} added ({total} total, {userCas} installed by you).',
      'settings.trustOff': 'Off: only the certificates bundled with Node are trusted. With an HTTPS-decrypting VPN, GitHub will keep failing with certificate errors.',
      'settings.trustRecheck': 'Re-read certificates',
      'settings.trustChecking': 'Reading…',
      'settings.proxyDetecting': 'Detecting…',
      'settings.proxyFound': 'Available: {proxy} ({source})',
      'settings.proxyNotFound': 'No local proxy answered. Check that the proxy client is running, or enter its address manually.',
      'settings.proxyVpn': 'VPN interface detected: {names}',
      'settings.proxyOffNote': 'Proxy off: GitHub is reached directly.',
      'settings.proxyManualEmpty': 'Manual mode has no proxy address yet.',
      'settings.proxyUsed': 'Last proxy used: {proxy}',
      'settings.takeoverEvent.accelerated': 'Accelerated',
      'settings.takeoverEvent.fallback': 'Fell back',
      'settings.takeoverEvent.passthrough': 'Passed through',
      'settings.takeoverNoManager': 'No plugin manager was found; use “Download and install” below instead.',
      'install.byTakeover': 'Handled automatically by “Take over all downloads”',
      'install.viaArchive': 'GitHub archive',
      'settings.dir': 'Default download folder',
      'settings.save': 'Save settings',
      'settings.saved': 'Saved',
      'settings.note': 'Changes apply to new tasks; running tasks keep their own connection count.',
      'form.title': 'New download',
      'form.url': 'URL (http/https)',
      'form.urlPlaceholder': 'https://example.com/file.zip',
      'form.dir': 'Save to',
      'form.dirPlaceholder': 'Leave empty for the default folder',
      'form.filename': 'File name (optional)',
      'form.filenamePlaceholder': 'Leave empty for the server name',
      'form.start': 'Start download',
      'form.choose': 'Choose folder',
      'form.resetDir': 'Use default',
      'form.invalidUrl': 'Enter an http/https URL',
      'form.hint': 'Direct links go straight into the queue. GitHub repositories, releases and pages list files for you to choose; nothing is selected by default.',
      'form.resolving': 'Resolving…',
      'form.added': 'Added {count} task(s) to the download queue.',
      'form.filenameSingleHint': 'Rename only when exactly one file is selected; batch downloads keep each original name.',
      'files.title': 'Choose files to download',
      'files.mode': 'Selection mode',
      'files.multiple': 'Multiple',
      'files.single': 'Single',
      'files.hint': 'Folders are for browsing only; they cannot be selected and the whole repository is never downloaded automatically.',
      'files.all': 'Select this page',
      'files.clear': 'Clear',
      'files.selected': '{count} / {total} files selected',
      'files.download': 'Download selected ({count})',
      'files.folderCount': 'Whole folder: {count} files ({bytes})',
      'files.folderHint': 'This is a whole folder. Selecting it downloads every file inside, keeping the original folder structure.',
      'files.downloadFolder': 'Download whole folder ({count} files)',
      'files.folderQueued': 'Folder task added ({count} files)',
      'files.folderMode': 'Download the whole folder',
      'files.browseMode': 'Pick files individually',
      'files.adding': 'Adding to the queue…',
      'files.parent': 'Parent',
      'files.next': 'Next page',
      'files.view.files': 'Repository files',
      'files.view.releases': 'Release assets',
      'files.path': 'Path: {path}',
      'files.size': 'Size: {size}',
      'files.source': 'Source: {source}',
      'files.sourceUnknown': 'Unknown source',
      'files.directory': 'Folder · Open to browse',
      'files.noFiles': 'No selectable files on this page. Open a folder, switch views or go to the next page.',
      'files.groupDefault': 'Files',
      'install.title': 'Install a plugin (fast download)',
      'install.hint': '“Download and install” checks the address first and shows what it is (the button stays disabled while checking); a failed check stops here with the reason. When it passes, the multi-connection downloader fetches the package (a GitHub repository is cloned or fetched as an archive and packed locally), verifies it, then installs from the local file only; updating deletes the old version first.',
      'install.spec': 'Plugin address (package / GitHub / .tgz / local folder)',
      'install.specPlaceholder': 'e.g. dsh-plugin-whale-pet@0.2.9 or github:MeteorNOX/DeepSeek-Balance-Whale-Widget',
      'install.check': 'Check',
      'install.checking': 'Checking the plugin…',
      'install.start': 'Download and install',
      'install.startBusy': 'Working…',
      'install.checkFailedTitle': 'Check failed',
      'install.kind': 'Source',
      'install.kind.registry': 'npm package',
      'install.kind.git': 'GitHub repository',
      'install.kind.tarball': 'Tarball link',
      'install.kind.path': 'Local folder',
      'install.versionLine': 'Version {version}',
      'install.description': 'Description',
      'install.noDescription': 'This plugin has no description.',
      'install.gitNoDescription': 'The plugin description is read after the GitHub repository is downloaded.',
      'install.installedNote': 'Already installed ({version}); the old version is deleted first.',
      'install.notInstalled': 'Not installed yet.',
      'install.sourceNote': 'Download source: {source}',
      'install.hostNote': 'Source: {host}',
      'install.warning': 'Plugins run with your machine permissions; install only sources you trust.',
      'install.empty': 'No installs yet.',
      'install.jobs': 'Installs',
      'install.fast': 'Fast download + local install',
      'install.git': 'GitHub download + local pack install',
      'install.local': 'Local folder install',
      'install.restart': 'Restart DSH to apply it.',
      'install.phase.queued': 'Preparing…',
      'install.phase.checking': 'Checking the plugin…',
      'install.phase.resolving': 'Resolving the download address…',
      'install.resolvingHint': 'Finding the real download URL and probing reachability; nothing is downloaded yet.',
      'install.phase.downloading': 'Downloading',
      'install.phase.verifying': 'Verifying the tarball…',
      'install.phase.removing': 'Deleting the old version…',
      'install.phase.installing': 'Installing locally…',
      'install.phase.restoring': 'Install failed; restoring the old version…',
      'install.phase.done': 'Done',
      'install.phase.failed': 'Failed',
      'settings.fixSource': 'Correct the code source after installing',
      'settings.fixSourceHint': 'On by default. After a successful install, the real source of this install is detected automatically; no manual address is needed. npm uses name@version and Git uses github:owner/repo#commit, so updates do not depend on the local download cache.',
      'settings.fixSourceDone': 'Source corrected to {source}',
      'settings.removeAfterInstall': 'Remove the downloaded file after installing',
      'settings.removeAfterInstallHint': 'Deletes the verified package once the install succeeds. Leaving it on keeps a reinstall or an update free of a new download.',
      'settings.removeAfterInstallWarn': 'Removal only drops the local package; the dependency already points at the remote source, so updates keep working and only the next download is repeated.',
      'settings.removeAfterInstallWarnNoFix': 'The dependency falls back to the npm version. A Git-installed plugin has no npm source of its own, so its package is kept and never deleted.',
      'settings.removeAfterInstallIdle': 'Leaving it off keeps the verified package, so a reinstall or an update of the same plugin skips the download; turning it on downloads every time.',
      'install.dropped': 'Downloaded file removed',
      'install.kept': 'Downloaded file kept',
      'install.retry': 'Retry install',
      'install.retrying': 'Retrying…',
      'install.retryHint': 'The verified local package is kept, so retrying does not download it again.',
      'install.progress.git-resolve': 'Probing the repository first…',
      'install.progress.git-clone': 'Cloning the repository…',
      'install.progress.git-pack': 'Packing…',
      'install.progress.git-archive': 'Falling back to the archive…',
      'install.progress.clone': 'Cloning the repository…',
      'install.progress.pack': 'Packing…',
      'install.progress.archive': 'Creating the archive…',
      'install.removed': 'Deleted the old version {version} first.',
      'install.restored': 'Install failed; the old version {version} was restored.',
      'install.restoreFailed': 'Install failed and restoring the old version also failed; check the plugin list.',
      'tasks.title': 'Downloads',
      'tasks.empty': 'No downloads yet. Paste a URL above to start one.',
      'tasks.clear': 'Clear finished',
      'tasks.active': 'active',
      'tasks.unknownSize': 'Unknown size',
      'tasks.speed': 'Speed',
      'tasks.retrying': 'Timed out, retrying ({attempt}/{max})…',
      'tasks.remaining': 'Left',
      'tasks.connections': 'Connections',
      'tasks.openSettings': '',
      'action.pause': 'Pause',
      'action.resume': 'Resume',
      'action.cancel': 'Cancel',
      'action.retry': 'Retry',
      'action.remove': 'Delete',
      'remove.title': 'Delete this task?',
      'remove.fileHint': 'Also delete the downloaded file',
      'remove.confirm': 'Confirm',
      'remove.redownload': 'Download again',
      'remove.busy': 'Deleting…',
      'remove.cancel': 'Cancel',
      'remove.keepNote': 'Only the task is removed; the downloaded file stays.',
      'status.queued': 'Queued',
      'status.connecting': 'Connecting…',
      'status.retrying': 'Retrying',
      'status.downloading': 'Downloading',
      'status.paused': 'Paused',
      'status.completed': 'Completed',
      'status.failed': 'Failed',
      'status.canceled': 'Canceled',
      'picker.title': 'Choose a download folder',
      'picker.up': 'Parent',
      'picker.choose': 'Use this folder',
      'picker.cancel': 'Cancel',
      'picker.newName': 'New folder name',
      'picker.create': 'Create',
      'picker.empty': 'No sub-folders here',
      'picker.notWritable': 'This folder is not writable',
      'picker.denied': 'Cannot read this folder',
      'picker.roots': 'Drives',
      'picker.pathEdit': 'Type a path',
      'picker.system': 'System dialog',
      'picker.browse': 'Browse',
      'picker.systemOpening': 'Opening…',
      'picker.browseOnly': 'This environment has no system folder dialog; use Browse.',
      'error.generic': 'Operation failed',
      'common.retryHint': 'You can retry.',
      'common.close': 'Close',
      'err.BAD_URL': "That is not a valid download link. Use a full URL that starts with http:// or https://.",
      'err.RESOLVE_EMPTY': 'No public downloadable files were found. Try a direct file URL, a GitHub file/folder, or a page containing file links.',
      'err.RESOLVE_LIMIT': 'The safe parsing limit was reached; only part of the content is shown. Continue to the next page if available.',
      'err.RESOLVE_TIMEOUT': 'Resolving the download address timed out. Check your network or proxy and retry later.',
      'err.RESOLVE_GITHUB_AUTH': 'The GitHub resource was not found or needs authorization. Check the address, or use a public repository/asset link.',
      'err.RESOLVE_RATE_LIMIT': 'The site is rate-limiting resolution requests. Retry later and avoid repeated refreshes.',
      'err.SELECTION_EXPIRED': 'This file list has expired. Use “Start download” to resolve it again, then select files.',
      'err.SELECTION_INVALID': 'The selected files or list are invalid. Use “Start download” to resolve it again and choose from the current list.',
      'err.NETWORK': "The network connection failed before reaching the server. Check your connection and retry.",
      'err.OFFLINE': "The network looks offline. Reconnect and retry.",
      'err.DNS_NOT_FOUND': "That host name could not be resolved. Check the domain in the link, or try another network.",
      'err.DNS_TEMP': "The domain lookup failed temporarily, usually a flaky network. Try again in a moment.",
      'err.CONN_REFUSED': "The server refused the connection. The service may be down or not serve downloads; retry later or use another source.",
      'err.CONN_RESET': "The server closed the connection mid-transfer. Retry, or try again later.",
      'err.LINK_UNSTABLE': "The connection is unstable. Please try again later.",
      'err.TIMEOUT': "Connecting to the server timed out. Check your network, or retry later.",
      'err.TLS': "The secure (HTTPS) connection could not be established. The certificate may be invalid, or a proxy is required.",
      'err.REDIRECT_LOOP': "The link redirected too many times and never reached a file. Check that the URL is correct.",
      'err.HTTP_400': "The server could not understand the request (400). Check that the link is complete and has no stray characters.",
      'err.HTTP_401': "This download needs sign-in or authorization (401). Check whether the link carries a time-limited signature, or use a public URL.",
      'err.HTTP_403': "The server denied access (403). It may require sign-in, the link may have expired, or the resource may be blocked on this network or region.",
      'err.HTTP_404': "The server returned 404: the file does not exist or the link has expired. Check that the link is complete and the file still exists.",
      'err.HTTP_405': "The server does not accept this download method (405). Retry later, or use another source.",
      'err.HTTP_408': "The server timed out waiting for the request (408). Try again shortly.",
      'err.HTTP_410': "The file has been removed from the server (410). Use another download address.",
      'err.HTTP_416': "The server could not provide the requested byte range (416). The file may have changed mid-download; retry.",
      'err.HTTP_429': "The server is rate-limiting this client (429). Wait a moment, or lower the connection count.",
      'err.HTTP_5XX': "The server failed (HTTP {status}), usually a temporary problem on its side. Retry later; if it keeps failing, use another source.",
      'err.HTTP_STATUS': "The server returned an unexpected status (HTTP {status}). Retry later, or use another source.",
      'err.RANGE_MISMATCH': "The byte range the server returned does not match the request; the file may have changed mid-download. Retry; if it keeps failing, disable segmented downloads.",
      'err.SIZE_MISMATCH': "The downloaded data is incomplete (expected {expected} bytes, got {got}). Retry.",
      'err.NO_SPACE': "Not enough free storage to write the file. Free some space and retry.",
      'err.PERMISSION': "No permission to write into that folder. Choose another download folder (for example Downloads).",
      'err.READ_ONLY': "That folder is read-only and cannot hold files. Choose another folder.",
      'err.NAME_TOO_LONG': "The file name is too long for the system. Use a shorter name.",
      'err.IS_DIRECTORY': "The target is a folder, not a file name. Choose another file name.",
      'err.DIR_MISSING': "The destination folder does not exist or cannot be reached. Choose a download folder again.",
      'err.FILE_BUSY': "The file is busy in another program and cannot be written right now. Close it and retry.",
      'err.PICKER_UNAVAILABLE': "This environment has no system folder dialog available ({mode}). Browse is used instead — pick a folder or type a path there.",
      'err.PICKER_CANCELED': "No folder was chosen.",
      'err.FILE_NAME': "Could not settle on a file name. Retry, or give the file a name yourself.",
      'err.INTERRUPTED': "The download was interrupted by an app restart. Retry to download it again (it starts over).",
      'err.TASK_NOT_FOUND': "That task no longer exists; it may have been deleted.",
      'err.TASK_STATE': "That action is not possible in the task’s current state. Refresh and try again.",
      'err.TASK_RUNNING': "The task is still downloading. Pause or cancel it before removing.",
      'err.INVALID_NAME': "That name is not valid. Choose another one.",
      'err.BAD_ACTION': "The downloader does not recognise that action ({action}). Refresh the page and retry.",
      'err.UNSUPPORTED_ACTION': "Action {action} does not apply to a {kind} task. Downloads support pause/resume/cancel/retry/remove; installs support retry only.",
      'err.UNKNOWN': "The download failed: {detail}",
      'err.PLUGIN_SPEC': "That install address is not recognised. Use an npm package name (such as dsh-plugin-whale-pet@1.2.3), a GitHub address (such as github:MeteorNOX/DeepSeek-Balance-Whale-Widget), a .tgz link, or a local folder.",
      'err.PLUGIN_NOT_FOUND': "No such plugin on npm ({name}). Check the package name spelling; for a GitHub plugin use github:owner/repo instead.",
      'err.PLUGIN_NO_VERSION': "No version {range} of {name}. Pick a published version.",
      'err.PLUGIN_METADATA': "Could not read the plugin metadata: {detail}. Retry later, or switch the download source in the settings.",
      'err.PLUGIN_TARBALL': "The plugin metadata contains no usable tarball URL, so the fast downloader cannot be used.",
      'err.PLUGIN_INTEGRITY': "The downloaded tarball failed its integrity check (it may be corrupted in transit). Retry; if it keeps failing, switch the download source.",
      'err.PLUGIN_NO_MANAGER': "This environment provides no plugin installation service, so the plugin cannot be installed.",
      'err.PLUGIN_INSTALL_FAILED': "The plugin installation failed: {detail}",
      'err.PLUGIN_ALREADY': "That plugin is already installed. The downloader removes the old version before installing the new one; if this still appears, refresh the page and retry.",
      'err.PLUGIN_NOT_BUNDLE': "That package is not a DSH plugin (it declares no dsh.bundle) and cannot be installed.",
      'err.PLUGIN_INCOMPATIBLE': "That plugin is not compatible with this DSH version: {detail}",
      'err.PLUGIN_APPROVAL': "Installing a plugin needs full-access permission. Switch the session to full access and retry.",
      'err.PLUGIN_NO_PNPM': "pnpm was not found, so the plugin cannot be installed. Install pnpm first.",
      'err.PLUGIN_TIMEOUT': "The plugin installation timed out; the network may be slow. Retry later.",
      'err.PLUGIN_DISK_FULL': "Not enough disk space for the plugin. Free space and retry.",
      'err.PLUGIN_PERMISSION': "No permission to write the DSH profile directory, so the plugin install failed.",
      'err.PLUGIN_BUILD_BLOCKED': "This plugin ships install scripts that need approval. Approve them through the normal install flow and retry.",
      'err.PLUGIN_REMOVE_FAILED': "Could not delete the old version before installing: {detail}. It may still be running; restart DSH and retry.",
      'err.PLUGIN_RESTORE_FAILED': "The update failed and reinstalling the old version failed too: {detail}. Check the plugin list.",
      'err.GIT_MISSING': "The git command is not available on this device, so a GitHub (or other Git) plugin cannot be downloaded. Install git and retry.",
      'err.GIT_TIMEOUT': "Connecting to {host} timed out (no response for {seconds}s). Git addresses such as GitHub do not go through the npm source; this device must reach them directly or through a proxy. If the plugin is also published on npm, enter its package name instead.",
      'err.GIT_UNREACHABLE': "Could not reach {host}. Git addresses such as GitHub do not go through the npm source; this device must reach them directly or through a proxy. If the plugin is also published on npm, enter its package name instead.",
      'err.GIT_CLONE_FAILED': "Downloading the Git repository failed: {detail}",
      'err.GIT_PACK_FAILED': "Could not pack the Git repository into a local install file: {detail}",
      'err.GIT_NO_PACKAGE': "That Git repository has no installable package.json, so it cannot be installed as a plugin.",
      'err.GIT_SSH_MISSING': "The ssh command is not available on this device, so an SSH Git address cannot be downloaded. Use an https address or github:owner/repo instead.",
      'err.GIT_REPO_NOT_FOUND': "No such Git repository on {host}. Check the address spelling; for a private repository use an npm package name or configure a proxy.",
      'err.GIT_AUTH_REQUIRED': "The repository was not found on {host}, or it needs credentials (a private repository). Check the address spelling; for a private repository use an npm package name or configure a proxy.",
      'err.GITHUB_BLOCKED': "Cannot reach {host}: the direct connection fails and no working VPN or local proxy was found. Turn on your VPN or proxy client and retry; if it is already on, use “Detect” under “GitHub proxy / VPN” above, or enter the address manually (for example 127.0.0.1:7890).",
      'err.GITHUB_PROXY_FAILED': "Connecting to {host} through the proxy {proxy} failed. Check that the proxy client is running, or use another proxy address.",
      'err.PROXY_INVALID': "That proxy address ({value}) is not valid. Use host:port (for example 127.0.0.1:7890) or a scheme such as socks5://127.0.0.1:1080.",
      'err.GIT_FALLBACK_TARBALL': "Git was unreachable, so the GitHub archive download was used instead.",
    }

    /* ---------------------------------------------------------------- utils */

    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      const units = ['KiB', 'MiB', 'GiB', 'TiB']
      let scaled = value / 1024
      let index = 0
      while (scaled >= 1024 && index < units.length - 1) {
        scaled /= 1024
        index += 1
      }
      return `${scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[index]}`
    }

    function formatSpeed(bytesPerSecond) {
      return `${formatBytes(bytesPerSecond)}/s`
    }

    function formatEta(seconds) {
      const value = Math.max(0, Math.round(Number(seconds) || 0))
      if (value < 60) return `${value}s`
      const minutes = Math.floor(value / 60)
      if (minutes < 60) return `${minutes}m ${value % 60}s`
      const hours = Math.floor(minutes / 60)
      return `${hours}h ${minutes % 60}m`
    }

    async function api(action, payload, method = 'POST') {
      const options = method === 'GET'
        ? { method: 'GET', cache: 'no-store' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...(payload || {}) }) }
      const response = await fetch(method === 'GET' ? `${API}?${new URLSearchParams({ action, ...(payload || {}) })}` : API, options)
      let data = null
      try { data = await response.json() } catch { data = null }
      if (!data || data.ok !== true) {
        const failure = new Error((data && (data.message || data.error)) || `HTTP ${response.status}`)
        if (data && data.code) {
          failure.code = data.code
          failure.params = data.params || {}
        }
        throw failure
      }
      return data
    }

    /** Render a failure with the active language; never show a bare HTTP status. */
    function localizedError(error, t, fallbackKey = 'error.generic') {
      const code = error && error.code
      if (code) {
        const key = `err.${code}`
        const text = t(key, (error && error.params) || {})
        if (text && text !== key) return text
      }
      const message = error && error.message ? String(error.message) : ''
      if (message && !/^HTTP \d{3}$/.test(message)) return message
      return t(fallbackKey)
    }

    /** Localize the failure stored on a download task. */
    function taskErrorText(task, t) {
      if (!task || !task.errorCode) return (task && task.error) || t('error.generic')
      const key = `err.${task.errorCode}`
      const text = t(key, task.errorParams || {})
      return text && text !== key ? text : (task.error || t('error.generic'))
    }

    const CARD = {
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: '14px',
      background: 'var(--dsw-alias-bg-layer-1)',
      padding: '16px',
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
    }
    const INPUT = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '9px 11px',
      borderRadius: '9px',
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: '18px',
      outline: 'none',
      fontFamily: 'inherit',
      colorScheme: 'light dark',
    }
    const LABEL = {
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
    }
    const BUTTON = {
      appearance: 'none',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: '9px',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      padding: '7px 12px',
      fontSize: '13px',
      lineHeight: '18px',
      cursor: 'pointer',
      fontFamily: 'inherit',
      whiteSpace: 'nowrap',
    }
    /* Theme tokens, never a hard-coded white: `--dsw-alias-label-primary-foreground`
       is the foreground the theme pairs with its primary fill, so the button
       stays readable in both the light and the dark palette. */
    const PRIMARY = {
      ...BUTTON,
      border: '1px solid var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary))',
      background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary))',
      color: 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-brand-primary-invert))',
      fontWeight: 600,
    }
    const PRIMARY_DISABLED = {
      opacity: 0.55,
      cursor: 'not-allowed',
      filter: 'saturate(0.6)',
    }
    const DANGER = { ...BUTTON, color: 'var(--dsw-alias-state-error-primary)' }
    const SMALL = { ...BUTTON, padding: '4px 9px', fontSize: '12px', lineHeight: '16px' }

    /**
     * A sliding switch for on/off settings.
     *
     * Uses a real checkbox for semantics and keyboard behaviour, with the
     * visual track rendered next to it — a checkbox glyph would read as an
     * unrelated form field here.
     */
    function Toggle({ checked, onChange, label, disabled }) {
      const width = 42
      const height = 24
      const knob = height - 6
      return h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: disabled ? 'default' : 'pointer', flex: 'none' },
        'aria-disabled': disabled ? 'true' : undefined,
      }, [
        h('input', {
          key: 'input',
          type: 'checkbox',
          role: 'switch',
          checked,
          disabled,
          onChange: (event) => onChange(event.target.checked),
          'aria-label': label,
          style: { position: 'absolute', opacity: 0, width: '1px', height: '1px', margin: 0, pointerEvents: 'none' },
        }),
        h('span', {
          key: 'track',
          'aria-hidden': 'true',
          style: {
            position: 'relative',
            display: 'inline-block',
            width: `${width}px`,
            height: `${height}px`,
            borderRadius: '999px',
            background: checked ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
            border: `1px solid ${checked ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
            boxSizing: 'border-box',
            transition: 'background 0.18s ease, border-color 0.18s ease',
            opacity: disabled ? 0.5 : 1,
          },
        }, h('span', {
          key: 'knob',
          style: {
            position: 'absolute',
            top: '50%',
            left: checked ? `${width - knob - 5}px` : '2px',
            width: `${knob}px`,
            height: `${knob}px`,
            borderRadius: '999px',
            background: checked ? 'var(--dsw-alias-label-primary-foreground)' : 'var(--dsw-alias-label-secondary)',
            transform: 'translateY(-50%)',
            transition: 'left 0.18s ease',
          },
        })),
      ])
    }

    function Pill({ text, color }) {
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          padding: '2px 8px',
          borderRadius: '999px',
          fontSize: '11px',
          lineHeight: '16px',
          color,
          border: `1px solid ${color}`,
          opacity: 0.95,
          whiteSpace: 'nowrap',
        },
      }, text)
    }

    /** One word for what the takeover did to an install. */
    function takeoverEventText(event, t) {
      const key = `settings.takeoverEvent.${event.status}`
      const text = t(key)
      return text && text !== key ? text : (event.status || '')
    }

    function statusColor(status) {
      if (status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'downloading') return 'var(--dsw-alias-brand-primary)'
      if (status === 'paused' || status === 'queued') return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    /* -------------------------------------------------------------- picker */

    /* ------------------------------------------------- visual enhancement */

    /**
     * The enhanced download bar — pure decoration, opt-in.
     *
     * The plain bar is 5px tall and blue. With the switch on it becomes a
     * full-width bar one text line tall (18px), its fill fades from blue to
     * violet as it advances, and the percentage sits centred on top of it.
     * Nothing here touches the engine: the same numbers drive both bars.
     */
    function FancyProgress({ percent, failed, t, compact }) {
      const pct = Math.max(0, Math.min(100, Number(percent) || 0))
      /* Blue at 0%, violet at 100%: `hsl` keeps the two ends on one hue ramp so
         the shift reads as progress rather than as a different state. */
      const hue = 214 + (262 - 214) * (pct / 100)
      const fill = failed
        ? 'var(--dsw-alias-state-error-primary)'
        : `linear-gradient(90deg, hsl(214 88% 58%) 0%, hsl(${hue} 82% 60%) 100%)`
      const height = compact ? '14px' : '18px'
      return h('div', {
        key: 'fancy',
        role: 'progressbar',
        'aria-valuenow': Math.round(pct),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        style: {
          position: 'relative',
          width: '100%',
          height,
          borderRadius: '999px',
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l1)',
          overflow: 'hidden',
        },
      }, [
        h('div', {
          key: 'fill',
          style: {
            position: 'absolute',
            inset: '0 auto 0 0',
            width: `${pct}%`,
            borderRadius: '999px',
            background: fill,
            /* The ramp is on the fill itself, so the colour at the leading edge
               matches the percentage; a long transition would lag behind. */
            transition: 'width 0.35s ease, background 0.6s linear',
          },
        }),
        h('div', {
          key: 'label',
          style: {
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: compact ? '11px' : '12px',
            fontWeight: 600,
            lineHeight: 1,
            /* Always readable over both the filled and the empty part. */
            color: 'var(--dsw-alias-label-primary)',
            textShadow: '0 0 3px var(--dsw-alias-bg-layer-2)',
            pointerEvents: 'none',
          },
        }, `${pct.toFixed(pct >= 10 ? 0 : 1)}%`),
      ])
    }

    /* ------------------------------------------------------- remove dialog */

    /**
     * "Delete this task?" — a forced choice, never a silent destroy.
     *
     * The downloaded file is checked by default (that is what people mean by
     * deleting a download), and the three answers sit side by side:
     * cancel / download again / confirm. Confirm is red because it is the
     * destructive one; nothing is deleted until it is pressed.
     */
    function RemoveDialog({ t, task, busy, onCancel, onConfirm, onRedownload }) {
      const [deleteFile, setDeleteFile] = React.useState(true)
      const working = busy === `remove:${task.id}` || busy === `redownload:${task.id}`
      const done = task.done > 0 && task.total > 0 && task.done >= task.total
      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 70,
          background: 'rgba(0, 0, 0, 0.5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px',
        },
        onClick: (event) => { if (event.target === event.currentTarget && !working) onCancel() },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        style: {
          width: '100%',
          maxWidth: '380px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          padding: '18px',
          borderRadius: '14px',
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1))',
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 18px 60px rgba(0,0,0,0.45)',
        },
      }, [
        h('strong', { key: 'title', style: { fontSize: '15px' } }, t('remove.title')),
        h('div', { key: 'file', style: { ...LABEL, wordBreak: 'break-all' } }, task.filename || task.url),
        h('label', {
          key: 'opt',
          style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer', color: 'var(--dsw-alias-label-primary)' },
        }, [
          h('input', {
            key: 'box',
            type: 'checkbox',
            checked: deleteFile,
            disabled: working,
            style: { accentColor: 'var(--dsw-alias-brand-primary)', width: '16px', height: '16px' },
            onChange: (event) => setDeleteFile(!!event.target.checked),
          }),
          h('span', { key: 'text' }, t('remove.fileHint')),
        ]),
        h('div', { key: 'actions', style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'nowrap' } }, [
          h('button', {
            key: 'cancel',
            type: 'button',
            style: { ...SMALL, flex: '1 1 0' },
            disabled: working,
            onClick: onCancel,
          }, t('remove.cancel')),
          h('button', {
            key: 'again',
            type: 'button',
            style: { ...SMALL, flex: '1 1 0' },
            disabled: working,
            onClick: () => void onRedownload(),
          }, t('remove.redownload')),
          h('button', {
            key: 'confirm',
            type: 'button',
            style: {
              ...SMALL,
              flex: '1 1 0',
              color: 'var(--dsw-alias-state-error-primary)',
              borderColor: 'var(--dsw-alias-state-error-primary)',
              fontWeight: 600,
            },
            disabled: working,
            onClick: () => void onConfirm(deleteFile),
          }, working ? t('remove.busy') : t('remove.confirm')),
        ]),
        done && !deleteFile
          ? h('div', { key: 'note', style: { ...LABEL, fontSize: '11px' } }, t('remove.keepNote'))
          : null,
      ]))
    }

    function DirectoryPicker({ t, initial, onPick, onClose }) {
      const [listing, setListing] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [newName, setNewName] = React.useState('')
      const [typing, setTyping] = React.useState(false)
      const [pathDraft, setPathDraft] = React.useState('')

      const load = React.useCallback(async (target) => {
        setLoading(true)
        setError(null)
        try {
          const query = target ? `?${new URLSearchParams({ action: 'browse', path: target })}` : `?${new URLSearchParams({ action: 'browse' })}`
          const response = await fetch(`${API}${query}`, { cache: 'no-store' })
          const data = await response.json()
          if (!data || data.ok !== true) throw new Error((data && data.error) || t('picker.denied'))
          setListing(data)
        } catch (failure) {
          setError(failure instanceof Error ? failure : { message: t('picker.denied') })
        } finally {
          setLoading(false)
        }
      }, [t])

      React.useEffect(() => { void load(initial) }, [load, initial])

      const create = async () => {
        if (!newName.trim()) return
        try {
          const created = await api('mkdir', { path: listing ? listing.path : initial, name: newName.trim() })
          setNewName('')
          await load(created.path)
        } catch (failure) {
          setError(failure instanceof Error ? failure : { message: t('error.generic') })
        }
      }

      const rowStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        width: '100%',
        textAlign: 'left',
        padding: '8px 10px',
        borderRadius: '8px',
        cursor: 'pointer',
        fontFamily: 'inherit',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: 'none',
      }

      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 60,
          background: 'rgba(0, 0, 0, 0.45)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px',
        },
        onClick: (event) => { if (event.target === event.currentTarget) onClose() },
      }, h('div', {
        style: {
          width: '100%',
          maxWidth: '520px',
          maxHeight: '76vh',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          padding: '16px',
          borderRadius: '14px',
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1))',
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 18px 60px rgba(0,0,0,0.4)',
        },
      }, [
        h('div', { key: 'title', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } }, [
          h('strong', { key: 'label', style: { fontSize: '14px' } }, t('picker.title')),
          h('button', { key: 'x', type: 'button', style: SMALL, onClick: onClose }, t('common.close')),
        ]),
        typing
          ? h('div', { key: 'pathEdit', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
            h('input', {
              key: 'input',
              value: pathDraft,
              autoFocus: true,
              spellCheck: false,
              placeholder: t('picker.pathEdit'),
              onChange: (event) => setPathDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') { event.preventDefault(); const next = pathDraft.trim(); if (next) void load(next) }
                if (event.key === 'Escape') { event.preventDefault(); setTyping(false) }
              },
              style: { ...INPUT, flex: 1, fontFamily: 'inherit' },
            }),
            h('button', { key: 'go', type: 'button', style: BUTTON, onClick: () => { const next = pathDraft.trim(); if (next) void load(next) } }, t('picker.choose')),
            h('button', { key: 'cancel', type: 'button', style: SMALL, onClick: () => setTyping(false) }, t('picker.cancel')),
          ])
          : h('button', {
            key: 'path',
            type: 'button',
            title: t('picker.pathEdit'),
            onClick: () => { setPathDraft(listing ? listing.path : (initial || '')); setTyping(true) },
            style: {
              ...LABEL,
              wordBreak: 'break-all',
              textAlign: 'left',
              width: '100%',
              padding: '6px 8px',
              borderRadius: '8px',
              border: '1px dashed var(--dsw-alias-border-l1)',
              background: 'transparent',
              cursor: 'text',
              fontFamily: 'inherit',
              color: 'var(--dsw-alias-label-secondary)',
            },
          }, listing ? listing.path : (initial || '')),
        listing && listing.roots && listing.roots.length > 1
          ? h('div', { key: 'roots', style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } }, [
            h('span', { key: 'l', style: LABEL }, t('picker.roots')),
            ...listing.roots.map((root) => h('button', {
              key: root,
              type: 'button',
              'data-picker-root': root,
              style: {
                ...SMALL,
                ...(listing.path.startsWith(root) ? PRIMARY : {}),
              },
              onClick: () => void load(root),
            }, root.replace(/[\\/]+$/, '') || root)),
          ])
          : null,
        error ? h('div', { key: 'error', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } }, localizedError(error, t, 'picker.denied')) : null,
        h('div', { key: 'list', style: { overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '2px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '6px', background: 'var(--dsw-alias-bg-base)', minHeight: '160px' } }, [
          listing && listing.parent
            ? h('button', { key: '..', type: 'button', style: rowStyle, onClick: () => void load(listing.parent) }, `⬅ ${t('picker.up')}`)
            : null,
          listing && listing.dirs.length === 0
            ? h('div', { key: 'empty', style: { ...LABEL, padding: '16px 10px', textAlign: 'center' } }, t('picker.empty'))
            : null,
          ...(listing ? listing.dirs.map((entry) => h('button', {
            key: entry.path,
            type: 'button',
            style: rowStyle,
            onClick: () => void load(entry.path),
          }, `📁 ${entry.name}`)) : []),
        ]),
        h('div', { key: 'new', style: { display: 'flex', gap: '8px' } }, [
          h('input', {
            key: 'input',
            value: newName,
            placeholder: t('picker.newName'),
            onChange: (event) => setNewName(event.target.value),
            style: { ...INPUT, flex: 1 },
          }),
          h('button', { key: 'create', type: 'button', style: BUTTON, onClick: () => void create() }, t('picker.create')),
        ]),
        h('div', { key: 'actions', style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } }, [
          loading ? h('span', { key: 'loading', style: { ...LABEL, marginRight: 'auto' } }, '…') : null,
          listing && listing.writable === false
            ? h('span', { key: 'warn', style: { ...LABEL, color: 'var(--dsw-alias-state-warn-primary)', marginRight: 'auto' } }, t('picker.notWritable'))
            : null,
          h('button', { key: 'cancel', type: 'button', style: BUTTON, onClick: onClose }, t('picker.cancel')),
          h('button', {
            key: 'pick',
            type: 'button',
            style: PRIMARY,
            disabled: !listing,
            onClick: () => { if (listing) onPick(listing.path) },
          }, t('picker.choose')),
        ]),
      ]))
    }

    /* ------------------------------------------------------- file selection */

    /** Native checkbox/radio rows; unlike settings these are file selections. */
    function FileSelection({ t, listing, mode, selectedIds, phase, onMode, onSelect, onAll, onClear, onNavigate, onDownload, onExpand }) {
      const files = listing.items.filter((item) => item.kind === 'file')
      const selected = new Set(selectedIds)
      const working = phase !== ''
      const groups = new Map()
      for (const item of listing.items) {
        const group = item.group || item.source || t('files.groupDefault')
        if (!groups.has(group)) groups.set(group, [])
        groups.get(group).push(item)
      }
      const warnings = [...(listing.warnings || [])]
      if (listing.truncated && !warnings.some((warning) => warning.code === 'RESOLVE_LIMIT')) {
        warnings.push({ code: 'RESOLVE_LIMIT' })
      }
      const rowStyle = {
        display: 'flex', alignItems: 'flex-start', gap: '10px', minHeight: '44px',
        padding: '10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '9px',
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        width: '100%', boxSizing: 'border-box', textAlign: 'left', fontFamily: 'inherit',
        cursor: working ? 'not-allowed' : 'pointer', opacity: working ? 0.65 : 1,
      }
      const itemText = (item) => h('span', { key: 'details', style: { display: 'flex', flexDirection: 'column', gap: '3px', flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, [
        h('span', { key: 'name', style: { fontSize: '13px', lineHeight: '19px', fontWeight: 500 } }, item.name || item.path || item.url),
        h('span', { key: 'path', style: LABEL }, t('files.path', { path: item.path || item.url })),
        item.folder
          ? h('span', { key: 'folderCount', style: LABEL }, t('files.folderCount', { count: (listing.folder && listing.folder.count) || 0, bytes: typeof item.size === 'number' && item.size > 0 ? formatBytes(item.size) : t('tasks.unknownSize') }))
          : item.kind === 'directory'
            ? h('span', { key: 'directory', style: LABEL }, t('files.directory'))
            : h('span', { key: 'size', style: LABEL }, t('files.size', { size: typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? formatBytes(item.size) : t('tasks.unknownSize') })),
        h('span', { key: 'source', style: LABEL }, t('files.source', { source: item.source || t('files.sourceUnknown') })),
      ])

      return h('div', { 'data-file-selection': true, style: { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 } }, [
        h('strong', { key: 'title', style: { fontSize: '14px' } }, t('files.title')),
        h('div', { key: 'address', style: { display: 'flex', flexDirection: 'column', gap: '3px', overflowWrap: 'anywhere' } }, [
          listing.title ? h('span', { key: 'name', style: { fontSize: '13px', fontWeight: 500 } }, listing.title) : null,
          h('span', { key: 'url', style: LABEL }, listing.url),
        ]),
        h('div', { key: 'navigate', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, [
          listing.parentUrl ? h('button', { key: 'parent', type: 'button', style: SMALL, disabled: working, onClick: () => onNavigate(listing.parentUrl) }, t('files.parent')) : null,
          ...(listing.views || []).map((view) => h('button', {
            key: view.id, type: 'button', style: SMALL, disabled: working,
            'aria-current': view.url === listing.url ? 'page' : undefined,
            onClick: () => onNavigate(view.url),
          }, t('files.view.' + view.id))),
          listing.nextUrl ? h('button', { key: 'next', type: 'button', style: SMALL, disabled: working, onClick: () => onNavigate(listing.nextUrl) }, t('files.next')) : null,
        ]),
        ...warnings.map((warning, index) => h('div', { key: 'warning-' + index, role: 'note', style: { ...LABEL, color: 'var(--dsw-alias-state-warn-primary)', overflowWrap: 'anywhere' } }, localizedError(warning, t, 'err.RESOLVE_LIMIT'))),
        h('div', { key: 'toolbar', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
          onExpand ? h('button', {
            key: 'expand', type: 'button', 'data-toggle-expand': true, disabled: working,
            'aria-pressed': !!listing.folder,
            style: SMALL,
            onClick: onExpand,
          }, listing.folder ? t('files.browseMode') : t('files.folderMode')) : null,
          listing.folder ? null : h('div', { key: 'mode', role: 'group', 'aria-label': t('files.mode'), style: { display: 'inline-flex', padding: '2px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '9px', gap: '2px' } }, [
            ...['multiple', 'single'].map((value) => h('button', {
              key: value, type: 'button', 'aria-pressed': mode === value, disabled: working,
              style: { ...(mode === value ? PRIMARY : SMALL), border: 'none', padding: '6px 12px', minHeight: '34px' },
              onClick: () => onMode(value),
            }, t('files.' + value))),
          ]),
          mode === 'multiple' && !listing.folder ? h('button', { key: 'all', type: 'button', style: SMALL, disabled: working || files.length === 0, onClick: onAll }, t('files.all')) : null,
          h('button', { key: 'clear', type: 'button', style: SMALL, disabled: working || selected.size === 0, onClick: onClear }, t('files.clear')),
        ]),
        h('span', { key: 'hint', style: LABEL }, listing.folder ? t('files.folderHint') : t('files.hint')),
        files.length === 0 ? h('span', { key: 'empty', style: LABEL }, t('files.noFiles')) : null,
        h('div', { key: 'list', role: mode === 'single' ? 'radiogroup' : 'group', 'aria-label': t('files.title'), style: { display: 'flex', flexDirection: 'column', gap: '12px', maxHeight: '460px', overflow: 'auto', minWidth: 0 } }, [
          ...[...groups.entries()].map(([group, items]) => h('div', { key: group, style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } }, [
            h('strong', { key: 'group', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, group),
            ...items.map((item) => item.kind === 'directory'
              ? h('button', { key: item.id, type: 'button', 'data-resolve-directory': item.id, style: rowStyle, disabled: working, onClick: () => onNavigate(item.url) }, [
                h('span', { key: 'icon', 'aria-hidden': true, style: { flex: 'none', fontSize: '16px' } }, '📁'),
                itemText(item),
              ])
              : h('label', { key: item.id, style: rowStyle }, [
                h('input', {
                  key: 'select', type: mode === 'single' ? 'radio' : 'checkbox',
                  role: mode === 'single' ? 'radio' : 'checkbox', name: 'dsh-quick-downloader-files',
                  value: item.id, checked: selected.has(item.id), disabled: working,
                  'aria-label': item.name || item.path || item.url,
                  'data-resolve-file': item.id,
                  style: { accentColor: 'var(--dsw-alias-brand-primary)', width: '18px', height: '18px', margin: '2px 0 0', flex: 'none' },
                  onChange: (event) => onSelect(item.id, event.target.checked),
                }),
                itemText(item),
              ])),
          ])),
        ]),
        h('div', { key: 'download', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' } }, [
          h('span', { key: 'count', role: 'status', style: LABEL }, t('files.selected', { count: selected.size, total: files.length })),
          h('button', {
            key: 'selected', type: 'button', 'data-download-selected': true,
            style: working || selected.size === 0 ? { ...PRIMARY, ...PRIMARY_DISABLED } : PRIMARY,
            disabled: working || selected.size === 0, onClick: onDownload,
          }, phase === 'adding' ? t('files.adding') : listing.folder ? t('files.downloadFolder') : t('files.download', { count: selected.size })),
        ]),
      ])
    }

    /* -------------------------------------------------------------- section */

    function SettingsSection({ t: injected }) {
      const t = typeof injected === 'function' ? injected : (key) => key
      const [state, setState] = React.useState(null)
      const [conn, setConn] = React.useState('16')
      const [maxTasks, setMaxTasks] = React.useState('2')
      const [timeoutSec, setTimeoutSec] = React.useState('20')
      const [timeoutRetries, setTimeoutRetries] = React.useState('3')
      const [timeoutMode, setTimeoutMode] = React.useState('auto')
      const [dir, setDir] = React.useState('')
      const [url, setUrl] = React.useState('')
      const [dest, setDest] = React.useState('')
      const [filename, setFilename] = React.useState('')
      const [resolved, setResolved] = React.useState(null)
      const [selectedIds, setSelectedIds] = React.useState([])
      const [selectionMode, setSelectionMode] = React.useState('multiple')
      /* "Download the whole folder" is opt-in per resolve: expanding a big
         repository recursively is a different, heavier question. */
      const [expandFolder, setExpandFolder] = React.useState(true)
      const [downloadPhase, setDownloadPhase] = React.useState('')
      const [downloadError, setDownloadError] = React.useState(null)
      const [addedCount, setAddedCount] = React.useState(null)
      const [picker, setPicker] = React.useState(null)
      /* Which picking interaction the Host serves, read once on mount. The seam
         is either an OS chooser or in-app browsing, never both, so a single
         "choose folder" button cannot honestly serve every composition. */
      const [dirPicker, setDirPicker] = React.useState(undefined)
      const [systemBusy, setSystemBusy] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [source, setSource] = React.useState('auto')
      const [takeover, setTakeover] = React.useState(true)
      const [proxyMode, setProxyMode] = React.useState('auto')
      const [proxy, setProxy] = React.useState('')
      const [proxyBusy, setProxyBusy] = React.useState(false)
      const [trustCa, setTrustCa] = React.useState(true)
      /* Read-only here: the enhancement is a component, so the settings page
         only reflects what the Host reports, never toggles it. */
      const visualFx = state ? state.visualFx === true : false
      const [removeAfterInstall, setRemoveAfterInstall] = React.useState(false)
      const [fixSource, setFixSource] = React.useState(true)
      const [trustBusy, setTrustBusy] = React.useState(false)
      const [proxyNotice, setProxyNotice] = React.useState('')
      const [installSpec, setInstallSpec] = React.useState('')
      const [checked, setChecked] = React.useState(null)
      const [checkFailed, setCheckFailed] = React.useState(null)
      const [checking, setChecking] = React.useState(false)
      const [removing, setRemoving] = React.useState(null)
      const initialized = React.useRef(false)
      const active = React.useRef(true)
      /* Ref locks cover rapid clicks before React commits state. Tokens prevent
         old resolve results (including the automatic direct path) from winning. */
      const downloadRequest = React.useRef({ token: 0, phase: '', selectionId: '' })

      const load = React.useCallback(async () => {
        try {
          const data = await api('state', null, 'GET')
          if (active.current) setState(data)
        } catch { /* keep the previous snapshot while polling */ }
      }, [])

      React.useEffect(() => {
        active.current = true
        void load()
        /* One probe per mount: the composition cannot change without a reload,
           so polling it would only add a request per second for a constant. */
        void api('capability', null, 'GET')
          .then((data) => { if (active.current) setDirPicker(data.directoryPicker || null) })
          .catch(() => { if (active.current) setDirPicker(null) })
        const timer = setInterval(() => { void load() }, 900)
        return () => {
          active.current = false
          downloadRequest.current.token += 1
          downloadRequest.current.phase = ''
          downloadRequest.current.selectionId = ''
          clearInterval(timer)
        }
      }, [load])

      React.useEffect(() => {
        if (!state || initialized.current) return
        initialized.current = true
        setConn(String(state.connections ?? 16))
        setMaxTasks(String(state.maxTasks ?? 2))
        setTimeoutSec(String(state.timeoutSeconds ?? 20))
        setTimeoutRetries(String(state.timeoutRetries ?? 3))
        setTimeoutMode(state.timeoutMode || 'auto')
        setSource(state.source || 'auto')
        setTakeover(state.takeover !== false)
        setProxyMode(state.proxyMode || 'auto')
        setProxy(state.proxy || '')
        setTrustCa(state.trustCa !== false)
        setRemoveAfterInstall(state.removeAfterInstall === true)
        setFixSource(state.fixSource !== false)
        setDir(state.dir || '')
      }, [state])

      const run = async (label, operation) => {
        setBusy(label)
        setError(null)
        try {
          const result = await operation()
          await load()
          return result
        } catch (failure) {
          setError(failure instanceof Error ? failure : { message: t('error.generic') })
          return null
        } finally {
          setBusy('')
        }
      }

      const saveSettings = () => run('settings', async () => {
        const data = await api('settings', {
          connections: Number(conn),
          maxTasks: Number(maxTasks),
          timeoutSeconds: Number(timeoutSec),
          timeoutRetries: Number(timeoutRetries),
          timeoutMode,
          source,
          takeover,
          proxyMode,
          proxy: proxy.trim(),
          trustCa,
          removeAfterInstall,
          fixSource,
          dir: dir.trim() || undefined,
        })
        setConn(String(data.settings.connections))
        setMaxTasks(String(data.settings.maxTasks))
        setTimeoutSec(String(data.settings.timeoutSeconds))
        setTimeoutRetries(String(data.settings.timeoutRetries))
        setTimeoutMode(data.settings.timeoutMode || 'auto')
        setSource(data.settings.source || 'auto')
        setTakeover(data.settings.takeover !== false)
        setProxyMode(data.settings.proxyMode || 'auto')
        setProxy(data.settings.proxy || '')
        setTrustCa(data.settings.trustCa !== false)
        setRemoveAfterInstall(data.settings.removeAfterInstall === true)
        setFixSource(data.settings.fixSource !== false)
        setDir(data.settings.dir)
        return data
      }).then((data) => {
        /* Announce the save only once the refresh settled, so the notice is not
           wiped by the very state write that follows it. */
        if (data) setNotice(t('settings.saved'))
        return data
      })

      const detectProxy = async () => {
        setProxyBusy(true)
        setProxyNotice('')
        try {
          const data = await api('proxy', {})
          const found = data.proxy || {}
          if (found.proxy) {
            setProxy(found.proxy)
            setProxyMode('manual')
            setProxyNotice(t('settings.proxyFound', { proxy: found.proxy, source: found.source || 'auto' }))
          } else if (found.vpn && found.vpn.length) {
            setProxyNotice(t('settings.proxyVpn', { names: found.vpn.join(', ') }))
          } else {
            setProxyNotice(t('settings.proxyNotFound'))
          }
          await load()
        } catch (failure) {
          setProxyNotice(localizedError(failure instanceof Error ? failure : { message: t('error.generic') }, t))
        } finally {
          setProxyBusy(false)
        }
      }

      /**
       * Ask for a folder, preferring the Host's own OS chooser.
       *
       * A native composition opens the real system dialog the user expects; when
       * the Host serves in-app browsing instead, the only honest fallback is our
       * own picker, so the request fails with a code the UI already renders
       * rather than a dialog that never appears.
       * @param mode - which field the chosen path belongs to.
       */
      const chooseDirectory = async (mode) => {
        const initial = mode === 'default' ? (dir || (state && state.dir) || '') : (dest || (state && state.dir) || '')
        if (!dirPicker || dirPicker.kind !== 'native') {
          setPicker({ mode, initial })
          return
        }
        setSystemBusy(mode)
        try {
          const data = await api('pickDirectory', {})
          if (!active.current) return
          /* null is a cancelled dialog: the field keeps what it already held. */
          if (data && typeof data.path === 'string' && data.path) {
            if (mode === 'default') setDir(data.path)
            else onDestination(data.path)
          }
        } catch (failure) {
          if (!active.current) return
          /* A composition that lost its native backend between probe and click
             still has a working fallback, so offer it instead of a dead end. */
          if (failure && failure.code === 'PICKER_UNAVAILABLE') setPicker({ mode, initial })
          else setError(failure instanceof Error ? failure : { message: t('error.generic') })
        } finally {
          if (active.current) setSystemBusy('')
        }
      }

      /** Re-read the device certificate store without restarting DSH. */
      const recheckTrust = async () => {
        setTrustBusy(true)
        try {
          await run('trust', async () => {
            await api('trust', {})
          })
        } finally {
          setTrustBusy(false)
        }
      }

      const currentDownload = (token) => active.current && downloadRequest.current.token === token

      const invalidateDownload = () => {
        downloadRequest.current.token += 1
        downloadRequest.current.phase = ''
        downloadRequest.current.selectionId = ''
        setDownloadPhase('')
        setResolved(null)
        setSelectedIds([])
        setDownloadError(null)
        setAddedCount(null)
      }

      const onDownloadUrl = (value) => {
        if (!active.current || downloadRequest.current.phase === 'adding') return
        invalidateDownload()
        setUrl(value)
      }

      /* Destination/name edits are allowed while resolving, but invalidate that
         attempt rather than letting its direct result use obsolete form values. */
      const onDownloadDetail = (setter, value) => {
        if (!active.current || downloadRequest.current.phase === 'adding') return
        if (downloadRequest.current.phase === 'resolving') invalidateDownload()
        setter(value)
      }
      const onDestination = (value) => onDownloadDetail(setDest, value)
      const onFilename = (value) => onDownloadDetail(setFilename, value)

      const enqueueSelection = async (snapshot, ids, details, token, clearInput) => {
        const data = await api('downloadSelected', {
          selectionId: snapshot.selectionId,
          ids,
          dir: details.dir || undefined,
          filename: ids.length === 1 ? details.filename || undefined : undefined,
        })
        if (!currentDownload(token)) return
        setSelectedIds([])
        setFilename('')
        setAddedCount(data.count)
        /* A folder run keeps the address so the next sub-folder is one click
           away; a single direct file clears it to a clean form. */
        if (clearInput && !(snapshot.listing && snapshot.listing.folder)) {
          setUrl('')
          setResolved(null)
          downloadRequest.current.selectionId = ''
        }
        void load()
      }

      const resolveAddress = async (explicit, expandOverride) => {
        if (!active.current || downloadRequest.current.phase) return
        const wantExpand = typeof expandOverride === 'boolean' ? expandOverride : expandFolder
        const navigating = typeof explicit === 'string'
        const target = (navigating ? explicit : url).trim()
        try {
          const parsed = new URL(target)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
        } catch {
          setDownloadError({ code: 'BAD_URL' })
          return
        }
        const token = ++downloadRequest.current.token
        downloadRequest.current.phase = 'resolving'
        downloadRequest.current.selectionId = ''
        setDownloadPhase('resolving')
        setDownloadError(null)
        setAddedCount(null)
        setResolved(null)
        setSelectedIds([])
        if (navigating) {
          setUrl(target)
          setFilename('')
        }
        const details = { dir: dest.trim(), filename: navigating ? '' : filename.trim() }
        try {
          const data = await api('resolve', { url: target, expand: wantExpand })
          if (!currentDownload(token)) return
          if (!data.listing || !Array.isArray(data.listing.items) || typeof data.selectionId !== 'string' || !data.selectionId) {
            throw { code: 'SELECTION_INVALID' }
          }
          const snapshot = { listing: data.listing, selectionId: data.selectionId }
          setResolved(snapshot)
          downloadRequest.current.selectionId = snapshot.selectionId
          /* Only a genuine single direct file has the fast path. A one-file
             repository/page still waits for explicit selection. */
          if (snapshot.listing.type === 'direct' && snapshot.listing.items.length === 1 && snapshot.listing.items[0].kind === 'file') {
            const ids = [snapshot.listing.items[0].id]
            setSelectedIds(ids)
            downloadRequest.current.phase = 'adding'
            setDownloadPhase('adding')
            await enqueueSelection(snapshot, ids, details, token, true)
          }
        } catch (failure) {
          if (currentDownload(token)) setDownloadError(failure && typeof failure === 'object' ? failure : { message: t('error.generic') })
        } finally {
          if (currentDownload(token)) {
            downloadRequest.current.phase = ''
            setDownloadPhase('')
          }
        }
      }
      const startDownload = () => resolveAddress()
      /* Switch between "download the whole folder" and "pick individual files". */
      const toggleExpand = () => {
        if (!active.current || downloadRequest.current.phase) return
        const next = !expandFolder
        setExpandFolder(next)
        void resolveAddress(undefined, next)
      }

      const canSelect = () => active.current && !downloadRequest.current.phase && resolved && downloadRequest.current.selectionId === resolved.selectionId
      const onSelectionMode = (mode) => {
        if (!canSelect()) return
        setSelectionMode(mode)
        if (mode === 'single') setSelectedIds((current) => current.slice(0, 1))
      }
      const onFileSelect = (id, checked) => {
        if (!canSelect() || !resolved.listing.items.some((item) => item.kind === 'file' && item.id === id)) return
        setSelectedIds((current) => selectionMode === 'single'
          ? (checked ? [id] : [])
          : checked ? [...new Set([...current, id])] : current.filter((value) => value !== id))
      }
      const selectAllFiles = () => {
        if (!canSelect() || selectionMode !== 'multiple') return
        setSelectedIds(resolved.listing.items.filter((item) => item.kind === 'file').map((item) => item.id))
      }
      const clearFiles = () => { if (canSelect()) setSelectedIds([]) }
      const downloadSelected = async () => {
        if (!canSelect()) return
        const chosen = new Set(selectedIds)
        const ids = resolved.listing.items.filter((item) => item.kind === 'file' && chosen.has(item.id)).map((item) => item.id)
        if (!ids.length) return
        const token = ++downloadRequest.current.token
        downloadRequest.current.phase = 'adding'
        setDownloadPhase('adding')
        setDownloadError(null)
        setAddedCount(null)
        try {
          await enqueueSelection(resolved, ids, { dir: dest.trim(), filename: filename.trim() }, token, resolved.listing.type === 'direct')
        } catch (failure) {
          /* Keep the snapshot, names and chosen IDs intact for a retry. */
          if (currentDownload(token)) setDownloadError(failure && typeof failure === 'object' ? failure : { message: t('error.generic') })
        } finally {
          if (currentDownload(token)) {
            downloadRequest.current.phase = ''
            setDownloadPhase('')
          }
        }
      }

      /** Only inspect: fills the info card when the check succeeds. */
      const checkSpec = async (explicit) => {
        const target = (typeof explicit === 'string' ? explicit : installSpec).trim()
        if (!target) {
          setError({ code: 'PLUGIN_SPEC' })
          return null
        }
        setChecking(true)
        setError(null)
        try {
          const data = await api('check', { spec: target })
          setChecked({ spec: target, info: data.info })
          return data.info
        } catch (failure) {
          setChecked(null)
          setCheckFailed(failure instanceof Error ? failure : { message: t('error.generic') })
          return null
        } finally {
          setChecking(false)
        }
      }

      const onInstallSpec = (value) => {
        setInstallSpec(value)
        setChecked(null)
        setCheckFailed(null)
      }

      /**
       * One button, two steps: check the address first (the button shows
       * "checking" and cannot be pressed again), then download and install.
       * A failed check stops here with the reason — nothing is downloaded.
       */
      const startInstall = () => {
        const target = installSpec.trim()
        if (!target || checking || busy === 'install') {
          if (!target) setError({ code: 'PLUGIN_SPEC' })
          return
        }
        void (async () => {
          const info = checked && checked.spec === target ? checked.info : await checkSpec(target)
          if (!info) return
          setBusy('install')
          setError(null)
          try {
            /* Hand the finished check to the pipeline: without it the installer
               inspected the very same spec again, so the card said "checking"
               twice and the registry / GitHub were queried twice. */
            await api('install', { spec: target, inspected: info })
            setInstallSpec('')
            setChecked(null)
            setCheckFailed(null)
            await load()
          } catch (failure) {
            setError(failure instanceof Error ? failure : { message: t('error.generic') })
          } finally {
            setBusy('')
          }
        })()
      }

      const taskAction = (action, id, extra) => run(`${action}:${id}`, async () => {
        await api(action, { id, ...(extra || {}) })
      })

      const statusText = (status) => t(`status.${status}`)
      const tasks = state ? state.tasks : []
      const installs = state ? (state.installs || []) : []
      const running = state ? state.tasks.filter((task) => task.status === 'downloading' || task.status === 'queued').length : 0
      const kindText = (kind) => {
        const key = `install.kind.${kind}`
        const text = t(key)
        return text && text !== key ? text : (kind || '')
      }
      const checkedInfo = checked && checked.spec === installSpec.trim() ? checked.info : null
      const takeoverState = state ? state.takeoverStatus : null
      const takeoverOn = !!(state && state.takeover)
      const takeoverBadge = !state
        ? ''
        : !takeoverOn
          ? t('settings.takeoverOff')
          : takeoverState && takeoverState.patched
            ? t('settings.takeoverOn')
            : t('settings.takeoverUnavailable')
      const takeoverBadgeColor = takeoverOn && takeoverState && takeoverState.patched
        ? 'var(--dsw-alias-state-success-primary)'
        : 'var(--dsw-alias-state-warn-primary)'

      return h('div', {
        'data-dsh-quick-downloader': true,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
          padding: '20px',
          maxWidth: '820px',
          margin: '0 auto',
          width: '100%',
          boxSizing: 'border-box',
          color: 'var(--dsw-alias-label-primary)',
        },
      }, [
        h('header', { key: 'header', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
          h('h2', { key: 'title', style: { margin: 0, fontSize: '19px', lineHeight: '26px', fontWeight: 600 } }, t('page.title')),
          h('p', { key: 'sub', style: { margin: 0, fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' } }, t('page.subtitle')),
        ]),

        /* One status line always occupies its row: saving used to insert it and
           shove every card below down, which read as the whole page jumping. */
        h('div', {
          key: 'status',
          'data-settings-status': true,
          'aria-live': 'polite',
          style: {
            minHeight: '18px',
            fontSize: '12px',
            lineHeight: '18px',
            color: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)',
            wordBreak: 'break-word',
          },
        }, error ? localizedError(error, t) : (notice || '')),

        /* settings card */
        h('section', { key: 'settings', style: CARD }, [
          h('div', { key: 'title', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
            h('strong', { key: 't', style: { fontSize: '14px' } }, t('settings.title')),
            state ? h('span', { key: 'hint', style: LABEL }, `${t('tasks.active')} ${running}`) : null,
          ]),
          h('label', { key: 'conn', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.connections')),
            h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
              h('button', { key: 'minus', type: 'button', style: SMALL, onClick: () => setConn(String(Math.max(1, Number(conn) - 1 || 1))) }, '−'),
              h('input', {
                key: 'input',
                type: 'number',
                min: 1,
                max: 64,
                value: conn,
                onChange: (event) => setConn(event.target.value),
                style: { ...INPUT, width: '84px', textAlign: 'center' },
              }),
              h('button', { key: 'plus', type: 'button', style: SMALL, onClick: () => setConn(String(Math.min(64, Number(conn) + 1 || 1))) }, '+'),
              h('span', { key: 'hint', style: LABEL }, t('settings.connectionsHint')),
            ]),
          ]),
          h('label', { key: 'maxTasks', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.maxTasks')),
            h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
              h('input', {
                key: 'input',
                type: 'number',
                min: 1,
                max: 16,
                value: maxTasks,
                onChange: (event) => setMaxTasks(event.target.value),
                style: { ...INPUT, width: '84px', textAlign: 'center' },
              }),
              h('span', { key: 'hint', style: LABEL }, t('settings.maxTasksHint')),
            ]),
          ]),
          h('div', { key: 'timeoutMode', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.timeoutMode')),
            h('select', {
              key: 'select',
              value: timeoutMode,
              onChange: (event) => setTimeoutMode(event.target.value),
              style: INPUT,
            }, [
              h('option', { key: 'auto', value: 'auto' }, t('settings.timeoutMode.auto')),
              h('option', { key: 'fixed', value: 'fixed' }, t('settings.timeoutMode.fixed')),
            ]),
            h('span', { key: 'hint', style: LABEL }, timeoutMode === 'auto' ? t('settings.timeoutModeHint') : t('settings.timeoutHint')),
          ]),
          /* The manual numbers only matter in fixed mode: in auto mode they are
             derived from the measured latency, so showing editable fields would
             suggest they still do something. */
          timeoutMode === 'fixed'
            ? h('div', { key: 'timeouts', style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } }, [
              h('label', { key: 'timeout', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 220px' } }, [
                h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.timeout')),
                h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
                  h('input', {
                    key: 'input',
                    type: 'number',
                    min: 1,
                    max: 600,
                    value: timeoutSec,
                    onChange: (event) => setTimeoutSec(event.target.value),
                    style: { ...INPUT, width: '84px', textAlign: 'center' },
                  }),
                  h('span', { key: 'hint', style: LABEL }, t('settings.timeoutHint')),
                ]),
              ]),
              h('label', { key: 'timeoutRetries', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 220px' } }, [
                h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.timeoutRetries')),
                h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
                  h('input', {
                    key: 'input',
                    type: 'number',
                    min: 1,
                    max: 20,
                    value: timeoutRetries,
                    onChange: (event) => setTimeoutRetries(event.target.value),
                    style: { ...INPUT, width: '84px', textAlign: 'center' },
                  }),
                  h('span', { key: 'hint', style: LABEL }, t('settings.timeoutRetriesHint')),
                ]),
              ]),
            ])
            : null,
          h('div', { key: 'source', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.source')),
            h('select', {
              key: 'select',
              value: source,
              onChange: (event) => setSource(event.target.value),
              style: INPUT,
            }, [
              h('option', { key: 'auto', value: 'auto' }, t('settings.source.auto')),
              h('option', { key: 'official', value: 'official' }, t('settings.source.official')),
              h('option', { key: 'mirror', value: 'mirror' }, t('settings.source.mirror')),
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.sourceHint')),
          ]),
          h('div', { key: 'proxy', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.proxy')),
            h('div', { key: 'row', style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, [
              h('select', {
                key: 'mode',
                value: proxyMode,
                onChange: (event) => setProxyMode(event.target.value),
                style: { ...INPUT, flex: '0 1 220px' },
              }, [
                h('option', { key: 'auto', value: 'auto' }, t('settings.proxy.auto')),
                h('option', { key: 'off', value: 'off' }, t('settings.proxy.off')),
                h('option', { key: 'manual', value: 'manual' }, t('settings.proxy.manual')),
              ]),
              h('input', {
                key: 'value',
                value: proxy,
                placeholder: t('settings.proxyPlaceholder'),
                onChange: (event) => setProxy(event.target.value),
                style: { ...INPUT, flex: '1 1 200px' },
                disabled: proxyMode !== 'manual',
                autoCapitalize: 'off',
                autoCorrect: 'off',
                spellCheck: false,
              }),
              h('button', {
                key: 'detect',
                type: 'button',
                style: proxyBusy ? { ...BUTTON, ...PRIMARY_DISABLED } : BUTTON,
                disabled: proxyBusy,
                onClick: () => void detectProxy(),
              }, proxyBusy ? t('settings.proxyDetecting') : t('settings.proxyDetect')),
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.proxyHint')),
            proxyNotice
              ? h('span', { key: 'notice', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, proxyNotice)
              : null,
            state && state.proxyStatus && state.proxyStatus.proxy
              ? h('span', { key: 'used', style: LABEL }, t('settings.proxyUsed', { proxy: state.proxyStatus.proxy }))
              : null,
          ]),
          h('div', { key: 'trust', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('label', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } }, [
              h('input', {
                key: 'input',
                type: 'checkbox',
                checked: trustCa,
                onChange: (event) => setTrustCa(event.target.checked),
                style: { accentColor: 'var(--dsw-alias-brand-primary)', width: '16px', height: '16px' },
              }),
              h('span', { key: 'text', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)', fontSize: '13px' } }, t('settings.trustCa')),
            ]),
            h('div', { key: 'row2', style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
              h('button', {
                key: 'recheck',
                type: 'button',
                style: SMALL,
                disabled: trustBusy,
                onClick: () => void recheckTrust(),
              }, trustBusy ? t('settings.trustChecking') : t('settings.trustRecheck')),
              state && state.trustStatus
                ? h('span', { key: 'state', style: LABEL }, state.trustStatus.enabled
                  ? t('settings.trustOn', {
                    added: state.trustStatus.added || 0,
                    total: state.trustStatus.total || 0,
                    userCas: state.trustStatus.userCas || 0,
                  })
                  : t('settings.trustOff'))
                : null,
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.trustHint')),
          ]),
          h('div', { key: 'takeover', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('label', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } }, [
              h('input', {
                key: 'input',
                type: 'checkbox',
                checked: takeover,
                onChange: (event) => setTakeover(event.target.checked),
                style: { accentColor: 'var(--dsw-alias-brand-primary)', width: '16px', height: '16px' },
              }),
              h('span', { key: 'text', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)', fontSize: '13px' } }, t('settings.takeover')),
              state
                ? h('span', {
                  key: 'badge',
                  style: { ...LABEL, color: takeoverBadgeColor },
                }, takeoverBadge)
                : null,
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.takeoverHint')),
            state && state.takeoverStatus && (state.takeoverStatus.accelerated > 0 || state.takeoverStatus.fallbacks > 0)
              ? h('span', { key: 'stats', style: LABEL }, t('settings.takeoverStats', {
                accelerated: state.takeoverStatus.accelerated || 0,
                fallbacks: state.takeoverStatus.fallbacks || 0,
              }))
              : null,
            state && state.takeoverStatus && state.takeoverStatus.lastFallback
              ? h('span', { key: 'fallback', style: { ...LABEL, color: 'var(--dsw-alias-state-warn-primary)' } }, t('settings.takeoverFallback', { message: state.takeoverStatus.lastFallback.message }))
              : null,
            takeoverOn && takeoverState && !takeoverState.patched
              ? h('span', { key: 'nomanager', style: LABEL }, t('settings.takeoverNoManager'))
              : null,
            takeoverOn && takeoverState && Array.isArray(takeoverState.events) && takeoverState.events.length
              ? h('div', { key: 'events', style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '2px' } }, [
                ...takeoverState.events.slice(0, 5).map((event) => h('div', {
                  key: `${event.at}-${event.spec}`,
                  style: {
                    ...LABEL,
                    display: 'flex',
                    gap: '6px',
                    alignItems: 'baseline',
                    wordBreak: 'break-all',
                  },
                }, [
                  h(Pill, {
                    key: 'status',
                    text: takeoverEventText(event, t),
                    color: event.status === 'accelerated'
                      ? 'var(--dsw-alias-state-success-primary)'
                      : event.status === 'fallback'
                        ? 'var(--dsw-alias-state-warn-primary)'
                        : 'var(--dsw-alias-label-secondary)',
                  }),
                  h('span', { key: 'spec', style: { color: 'var(--dsw-alias-label-primary)' } }, `${event.name || event.spec}${event.version ? `@${event.version}` : ''}`),
                  event.code ? h('span', { key: 'code' }, `· ${localizedError({ code: event.code }, t)}`) : null,
                ])),
              ])
              : null,
          ]),
          h('label', { key: 'dir', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)' } }, t('settings.dir')),
            h('div', { key: 'row', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
              h('input', {
                key: 'input',
                value: dir,
                onChange: (event) => setDir(event.target.value),
                style: { ...INPUT, flex: 1 },
              }),
              h('button', {
                key: 'pick',
                type: 'button',
                style: systemBusy === 'default' ? { ...BUTTON, ...PRIMARY_DISABLED } : BUTTON,
                disabled: systemBusy === 'default',
                'data-pick-directory': 'default',
                onClick: () => void chooseDirectory('default'),
              }, systemBusy === 'default' ? t('picker.systemOpening') : (dirPicker && dirPicker.kind === 'native' ? t('picker.system') : t('form.choose'))),
            ]),
          ]),
          /* A local install points the plugin at the download cache, which
             silently disables updates. Correcting the source is therefore on
             by default, and it is what makes removing the package harmless. */
          h('div', { key: 'fixSource', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } }, [
              h(Toggle, {
                key: 'toggle',
                checked: fixSource,
                onChange: setFixSource,
                label: t('settings.fixSource'),
              }),
              h('span', { key: 'text', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)', fontSize: '13px' } }, t('settings.fixSource')),
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.fixSourceHint')),
          ]),
          /* Removing the downloaded package is a real trade-off: less disk
             now, a fresh download later. The note explains what removal costs
             with the source switch in its current position, so the two can
             never contradict each other. */
          h('div', { key: 'removeAfterInstall', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } }, [
              h(Toggle, {
                key: 'toggle',
                checked: removeAfterInstall,
                onChange: setRemoveAfterInstall,
                label: t('settings.removeAfterInstall'),
              }),
              h('span', { key: 'text', style: { ...LABEL, color: 'var(--dsw-alias-label-primary)', fontSize: '13px' } }, t('settings.removeAfterInstall')),
            ]),
            h('span', { key: 'hint', style: LABEL }, t('settings.removeAfterInstallHint')),
            /* The consequence note keeps its row in every combination. Rendering
               it only while the switch is on inserted a line and pushed every card
               below it down mid-click, which read as the whole settings page
               jumping. Its three texts are written to the same length band so
               flipping either switch cannot change how many lines it wraps to. */
            h('span', {
              key: 'warn',
              role: 'note',
              'data-remove-note': true,
              style: {
                fontSize: '12px',
                lineHeight: '19px',
                minHeight: '38px',
                color: removeAfterInstall && !fixSource
                  ? 'var(--dsw-alias-state-warn-primary)'
                  : 'var(--dsw-alias-label-secondary)',
              },
            }, t(removeAfterInstall
              ? (fixSource ? 'settings.removeAfterInstallWarn' : 'settings.removeAfterInstallWarnNoFix')
              : 'settings.removeAfterInstallIdle')),
          ]),
          h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: '10px' } }, [
            h('button', { key: 'save', type: 'button', style: PRIMARY, disabled: busy === 'settings', onClick: () => void saveSettings() }, t('settings.save')),
            h('span', { key: 'note', style: LABEL }, t('settings.note')),
          ]),
        ]),

        /* new download card */
        h('section', { key: 'new', 'data-download-form': true, 'aria-busy': downloadPhase !== '', style: { ...CARD, minWidth: 0 } }, [
          h('strong', { key: 'title', style: { fontSize: '14px' } }, t('form.title')),
          h('p', { key: 'hint', style: { ...LABEL, margin: 0 } }, t('form.hint')),
          h('label', { key: 'url', style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
            h('span', { key: 'l', style: LABEL }, t('form.url')),
            h('input', {
              key: 'input', 'data-download-field': 'url',
              value: url,
              placeholder: t('form.urlPlaceholder'),
              onChange: (event) => onDownloadUrl(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void startDownload() } },
              disabled: downloadPhase === 'adding',
              style: INPUT,
              inputMode: 'url',
              autoCapitalize: 'off',
              autoCorrect: 'off',
              spellCheck: false,
            }),
          ]),
          h('div', { key: 'grid', style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } }, [
            h('label', { key: 'dir', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 260px', minWidth: 0 } }, [
              h('span', { key: 'l', style: LABEL }, t('form.dir')),
              h('div', { key: 'row', style: { display: 'flex', gap: '6px' } }, [
                h('input', {
                  key: 'input', 'data-download-field': 'dir',
                  value: dest,
                  placeholder: (state && state.dir) || t('form.dirPlaceholder'),
                  onChange: (event) => onDestination(event.target.value),
                  disabled: downloadPhase === 'adding',
                  style: { ...INPUT, flex: 1, minWidth: 0 },
                }),
                h('button', {
                  key: 'pick', type: 'button', style: SMALL,
                  disabled: downloadPhase === 'adding' || systemBusy === 'dest',
                  'data-pick-directory': 'dest',
                  onClick: () => void chooseDirectory('dest'),
                }, systemBusy === 'dest' ? t('picker.systemOpening') : (dirPicker && dirPicker.kind === 'native' ? t('picker.system') : t('form.choose'))),
              ]),
            ]),
            h('label', { key: 'name', style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 200px', minWidth: 0 } }, [
              h('span', { key: 'l', style: LABEL }, t('form.filename')),
              h('input', {
                key: 'input', 'data-download-field': 'filename',
                value: filename,
                placeholder: t('form.filenamePlaceholder'),
                onChange: (event) => onFilename(event.target.value),
                disabled: downloadPhase === 'adding' || !!(resolved && selectedIds.length !== 1),
                'aria-describedby': resolved ? 'dsh-quick-downloader-filename-hint' : undefined,
                style: INPUT,
              }),
              resolved ? h('span', { key: 'hint', id: 'dsh-quick-downloader-filename-hint', style: LABEL }, t('form.filenameSingleHint')) : null,
            ]),
          ]),
          h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } }, [
            h('button', {
              key: 'start', type: 'button', 'data-download-start': true,
              style: downloadPhase || !url.trim() ? { ...PRIMARY, ...PRIMARY_DISABLED } : resolved ? BUTTON : PRIMARY,
              disabled: downloadPhase !== '' || !url.trim(), onClick: startDownload,
            }, downloadPhase === 'resolving' ? t('form.resolving') : downloadPhase === 'adding' ? t('files.adding') : t('form.start')),
          ]),
          resolved ? h(FileSelection, {
            key: 'files', t, listing: resolved.listing, mode: selectionMode, selectedIds, phase: downloadPhase,
            onMode: onSelectionMode, onSelect: onFileSelect, onAll: selectAllFiles, onClear: clearFiles,
            onNavigate: resolveAddress, onDownload: downloadSelected, onExpand: toggleExpand,
          }) : null,
          downloadError ? h('div', {
            key: 'error', role: 'alert',
            style: { fontSize: '12px', lineHeight: '19px', padding: '9px 11px', borderRadius: '9px', border: '1px solid var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' },
          }, localizedError(downloadError, t)) : null,
          addedCount !== null ? h('div', { key: 'added', role: 'status', style: { ...LABEL, color: 'var(--dsw-alias-state-success-primary)' } }, t('form.added', { count: addedCount })) : null,
        ]),


        /* plugin install card */
        h('section', { key: 'install', style: CARD }, [
          h('strong', { key: 'title', style: { fontSize: '14px' } }, t('install.title')),
          h('p', { key: 'hint', style: { ...LABEL, margin: 0 } }, t('install.hint')),
          h('div', { key: 'row', style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, [
            h('input', {
              key: 'spec',
              value: installSpec,
              placeholder: t('install.specPlaceholder'),
              onChange: (event) => onInstallSpec(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') startInstall() },
              style: { ...INPUT, flex: '1 1 260px' },
              autoCapitalize: 'off',
              autoCorrect: 'off',
              spellCheck: false,
              disabled: checking || busy === 'install',
            }),
            h('button', {
              key: 'go',
              type: 'button',
              style: checking || busy === 'install' ? { ...PRIMARY, ...PRIMARY_DISABLED } : PRIMARY,
              disabled: checking || busy === 'install' || !installSpec.trim(),
              onClick: startInstall,
            }, checking
              ? t('install.checking')
              : busy === 'install'
                ? t('install.startBusy')
                : t('install.start')),
          ]),
          checkFailed
            ? h('div', {
              key: 'checkFailed',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                padding: '9px 11px',
                borderRadius: '10px',
                border: '1px solid var(--dsw-alias-state-error-primary)',
                background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent)',
                color: 'var(--dsw-alias-state-error-primary)',
                fontSize: '12px',
                lineHeight: '18px',
                wordBreak: 'break-word',
              },
            }, [
              h('strong', { key: 'title', style: { fontSize: '12px' } }, t('install.checkFailedTitle')),
              h('span', { key: 'body' }, localizedError(checkFailed, t)),
            ])
            : null,
          checkedInfo
            ? h('div', {
              key: 'info',
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                padding: '10px 12px',
                border: '1px solid var(--dsw-alias-border-l1)',
                borderRadius: '11px',
                background: 'var(--dsw-alias-bg-base)',
              },
            }, [
              h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
                h('span', { key: 'name', style: { fontSize: '13px', fontWeight: 500, wordBreak: 'break-word' } }, `${checkedInfo.name || checked.spec}${checkedInfo.version ? `@${checkedInfo.version}` : ''}`),
                h(Pill, { key: 'kind', text: kindText(checkedInfo.kind), color: 'var(--dsw-alias-brand-primary)' }),
              ]),
              checkedInfo.description
                ? h('div', { key: 'desc', style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' } }, checkedInfo.description)
                : h('div', { key: 'desc', style: LABEL }, t(checkedInfo.kind === 'git' ? 'install.gitNoDescription' : 'install.noDescription')),
              h('div', { key: 'meta', style: { ...LABEL, display: 'flex', flexWrap: 'wrap', gap: '6px' } }, [
                checkedInfo.kind === 'registry' && checkedInfo.registry ? t('install.sourceNote', { source: checkedInfo.registry }) : null,
                checkedInfo.host ? t('install.hostNote', { host: checkedInfo.host }) : null,
                checkedInfo.installed ? t('install.installedNote', { version: checkedInfo.installed }) : t('install.notInstalled'),
              ].filter(Boolean).join(' · ')),
            ])
            : null,
          h('p', { key: 'warn', style: { ...LABEL, margin: 0, color: 'var(--dsw-alias-state-warn-primary)' } }, t('install.warning')),
          installs.length === 0
            ? h('p', { key: 'empty', style: { ...LABEL, margin: 0, padding: '4px 0' } }, t('install.empty'))
            : installs.map((job) => {
              const phaseKey = `install.phase.${job.phase}`
              const phaseText = t(phaseKey)
              const percent = job.progress && Number(job.progress.percent) > 0 ? job.progress.percent : 0
              const progressText = job.progressText
                ? (() => { const key = `install.progress.${job.progressText}`; const text = t(key); return text === key ? '' : text })()
                : ''
              const methodText = job.method === 'git'
                ? (job.via === 'archive' ? `${t('install.git')} · ${t('install.viaArchive')}` : t('install.git'))
                : job.method === 'local'
                  ? t('install.local')
                  : t('install.fast')
              return h('div', {
                key: job.id,
                'data-plugin-install': job.id,
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  padding: '10px 12px',
                  border: '1px solid var(--dsw-alias-border-l1)',
                  borderRadius: '11px',
                  background: 'var(--dsw-alias-bg-base)',
                },
              }, [
                h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } }, [
                  h('span', {
                    key: 'name',
                    style: { flex: 1, minWidth: 0, fontSize: '13px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, job.name ? `${job.name}${job.version ? `@${job.version}` : ''}` : job.spec),
                  h(Pill, {
                    key: 'phase',
                    text: phaseText && phaseText !== phaseKey ? phaseText : job.phase,
                    color: job.phase === 'failed' ? 'var(--dsw-alias-state-error-primary)' : job.phase === 'done' ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-brand-primary)',
                  }),
                ]),
                job.description ? h('div', { key: 'desc', style: { ...LABEL, wordBreak: 'break-word' } }, job.description) : null,
                job.phase === 'resolving'
                  ? h('div', { key: 'resolving', style: LABEL }, progressText || t('install.resolvingHint'))
                  : null,
                job.phase === 'downloading' && job.progress && job.progress.total > 0
                  ? visualFx
                    ? h(FancyProgress, { key: 'fancy', percent, t, compact: true })
                    : h('div', { key: 'bar', style: { height: '5px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden' } }, [
                      h('div', { key: 'fill', style: { width: `${percent}%`, height: '100%', borderRadius: '999px', background: 'var(--dsw-alias-brand-primary)', transition: 'width 0.35s ease' } }),
                    ])
                  : null,
                job.phase === 'downloading' && job.progress && job.progress.total > 0
                  ? h('div', { key: 'meta', style: LABEL }, `${formatBytes(job.progress.done)} / ${formatBytes(job.progress.total)}${job.progress.speed > 0 ? ` · ${formatSpeed(job.progress.speed)}` : ''}`)
                  : job.phase === 'downloading' && job.progress && job.progress.done > 0
                    ? h('div', { key: 'meta', style: LABEL }, `${progressText ? `${progressText} ` : ''}${formatBytes(job.progress.done)}`)
                    : progressText ? h('div', { key: 'meta', style: LABEL }, progressText) : null,
                job.phase === 'done'
                  ? h('div', { key: 'done', style: LABEL }, [
                    methodText,
                    job.removedVersion ? ` · ${t('install.removed', { version: job.removedVersion })}` : '',
                    job.result && job.result.restartRequired ? ` · ${t('install.restart')}` : '',
                  ].join(''))
                  : null,
                job.phase === 'failed'
                  ? h('div', { key: 'err', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)', wordBreak: 'break-word' } }, [
                    localizedError({ code: job.errorCode, params: job.errorParams, message: job.message }, t),
                    job.restoredVersion ? ` ${t('install.restored', { version: job.restoredVersion })}` : '',
                    job.restoreFailed ? ` ${t('install.restoreFailed')}` : '',
                  ].join(''))
                  : null,
                job.phase === 'failed'
                  ? h('div', { key: 'retry', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
                    h('button', {
                      key: 'btn',
                      type: 'button',
                      style: SMALL,
                      disabled: busy === `retryInstall:${job.id}`,
                      onClick: () => void run(`retryInstall:${job.id}`, async () => {
                        await api('retryInstall', { id: job.id })
                      }),
                    }, busy === `retryInstall:${job.id}` ? t('install.retrying') : t('install.retry')),
                    h('span', { key: 'hint', style: LABEL }, t('install.retryHint')),
                  ])
                  : null,
              ])
            }),
        ]),

        /* tasks card */
        h('section', { key: 'tasks', style: CARD }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
            h('strong', { key: 'title', style: { fontSize: '14px' } }, t('tasks.title')),
            tasks.some((task) => ['completed', 'canceled', 'failed'].includes(task.status))
              ? h('button', {
                key: 'clear',
                type: 'button',
                style: SMALL,
                disabled: busy === 'clear',
                onClick: () => void run('clear', async () => { await api('clear') }),
              }, t('tasks.clear'))
              : null,
          ]),
          tasks.length === 0
            ? h('p', { key: 'empty', style: { ...LABEL, margin: 0, padding: '10px 0', textAlign: 'center' } }, t('tasks.empty'))
            : tasks.map((task) => {
              const percent = task.total > 0 ? Math.min(100, task.percent) : 0
              const meta = [
                task.total > 0 ? `${formatBytes(task.done)} / ${formatBytes(task.total)}` : (task.done > 0 ? formatBytes(task.done) : t('tasks.unknownSize')),
                task.status === 'downloading' && task.phase === 'connecting' ? t('status.connecting') : null,
                task.status === 'downloading' && task.retry ? t('tasks.retrying', { attempt: task.retry.attempt, max: task.retry.max }) : null,
                task.watchdogMs > 0 ? `${t('tasks.watchdog')} ${(task.watchdogMs / 1000).toFixed(1)}s` : null,
                task.status === 'downloading' && task.speed > 0 ? `${t('tasks.speed')} ${formatSpeed(task.speed)}` : null,
                task.status === 'downloading' && task.eta !== null && task.eta !== undefined ? `${t('tasks.remaining')} ${formatEta(task.eta)}` : null,
                `${t('tasks.connections')} ${task.connections}`,
              ].filter(Boolean).join(' · ')
              const canPause = task.status === 'downloading' || task.status === 'queued'
              const canResume = task.status === 'paused' || task.status === 'failed'
              const canCancel = ['downloading', 'queued', 'paused'].includes(task.status)
              const canRetry = task.status === 'failed' || task.status === 'canceled'
              const canRemove = ['completed', 'canceled', 'failed', 'paused'].includes(task.status)
              return h('div', {
                key: task.id,
                'data-download-task': task.id,
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '7px',
                  padding: '11px 12px',
                  border: '1px solid var(--dsw-alias-border-l1)',
                  borderRadius: '11px',
                  background: 'var(--dsw-alias-bg-base)',
                },
              }, [
                h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } }, [
                  h('span', {
                    key: 'name',
                    title: task.path || task.url,
                    style: { flex: 1, minWidth: 0, fontSize: '13px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, task.filename || task.url),
                  h(Pill, {
                    key: 'status',
                    text: task.status === 'downloading' && task.phase === 'connecting'
                      ? t('status.connecting')
                      : task.status === 'downloading' && task.phase === 'retrying'
                        ? t('status.retrying')
                        : statusText(task.status),
                    color: statusColor(task.status),
                  }),
                ]),
                task.total > 0
                  ? visualFx
                    ? h(FancyProgress, { key: 'fancy', percent, failed: task.status === 'failed', t })
                    : h('div', { key: 'bar', style: { height: '5px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden' } }, [
                      h('div', {
                        key: 'fill',
                        style: {
                          width: `${percent}%`,
                          height: '100%',
                          borderRadius: '999px',
                          background: task.status === 'failed' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-brand-primary)',
                          transition: 'width 0.35s ease',
                        },
                      }),
                    ])
                  : null,
                h('div', { key: 'meta', style: { ...LABEL, display: 'flex', flexWrap: 'wrap', gap: '6px' } }, meta),
                task.error ? h('div', { key: 'err', style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)', wordBreak: 'break-word' } }, `${taskErrorText(task, t)}${task.status === 'failed' ? ` · ${t('common.retryHint')}` : ''}`) : null,
                task.path && task.status === 'completed'
                  ? h('div', { key: 'path', style: { ...LABEL, wordBreak: 'break-all' } }, task.path)
                  : null,
                h('div', { key: 'actions', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, [
                  canPause ? h('button', { key: 'pause', type: 'button', style: SMALL, disabled: busy === `pause:${task.id}`, onClick: () => void taskAction('pause', task.id) }, t('action.pause')) : null,
                  canResume ? h('button', { key: 'resume', type: 'button', style: SMALL, disabled: busy === `resume:${task.id}`, onClick: () => void taskAction('resume', task.id) }, t('action.resume')) : null,
                  canRetry ? h('button', { key: 'retry', type: 'button', style: SMALL, disabled: busy === `retry:${task.id}`, onClick: () => void taskAction('retry', task.id) }, t('action.retry')) : null,
                  canCancel ? h('button', { key: 'cancel', type: 'button', style: DANGER, disabled: busy === `cancel:${task.id}`, onClick: () => void taskAction('cancel', task.id) }, t('action.cancel')) : null,
                  canRemove ? h('button', { key: 'remove', type: 'button', style: SMALL, disabled: busy === `remove:${task.id}`, onClick: () => setRemoving(task) }, t('action.remove')) : null,
                ]),
              ])
            }),
        ]),

        removing
          ? h(RemoveDialog, {
            key: 'remove',
            t,
            task: removing,
            busy,
            onCancel: () => setRemoving(null),
            onConfirm: async (deleteFile) => {
              const id = removing.id
              setRemoving(null)
              await taskAction('remove', id, { deleteFile })
            },
            onRedownload: async () => {
              const id = removing.id
              setRemoving(null)
              await taskAction('redownload', id)
            },
          })
          : null,

        picker
          ? h(DirectoryPicker, {
            key: 'picker',
            t,
            initial: picker.initial,
            onClose: () => setPicker(null),
            onPick: (picked) => {
              if (picker.mode === 'default') setDir(picked)
              else onDestination(picked)
              setPicker(null)
            },
          })
          : null,
      ])
    }

    /* ----------------------------------------------------------------- apply */

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${NS}: dictionaries`)

      const disposeInjection = ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'dsh-quick-downloader',
        order: 33,
        label: () => t('page.title'),
        inject: () => ({ t }),
      }, SettingsSection))

      return () => {
        try { disposeInjection?.() } catch { /* ignore */ }
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
