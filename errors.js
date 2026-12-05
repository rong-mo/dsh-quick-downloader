/**
 * dsh-quick-downloader — one catalog of human-readable failures.
 *
 * Every layer turns a failure into a stable `code` plus a few params, and the
 * reader's language is chosen at the edge (browser dictionary on the client,
 * Chinese fallback in the agent tool). Nothing user-facing should print a bare
 * "HTTP 404" or a Node errno again.
 */

/** Message catalog: code → { zh, en }. `{name}` placeholders are filled from params. */
export const ERROR_MESSAGES = {
  BAD_URL: {
    zh: '这不是有效的下载链接。请使用以 http:// 或 https:// 开头的完整链接。',
    en: 'That is not a valid download link. Use a full URL that starts with http:// or https://.',
  },
  /* Address discovery and explicit file selection. */
  RESOLVE_EMPTY: {
    zh: "这个页面没有找到可直接下载的文件。它可能需要登录、运行脚本或专用解析接口；请改用公开文件列表页或文件直链。",
    en: "No directly downloadable files were found on this page. It may need sign-in, scripts or a site-specific API; use a public file listing or direct file URL.",
  },
  RESOLVE_LIMIT: {
    zh: "文件列表超过解析上限（{limit}）。请进入子目录或下一页，避免漏掉未列出的文件。",
    en: "The file listing exceeds the parsing limit ({limit}). Open a subfolder or the next page to find files not listed here.",
  },
  RESOLVE_TIMEOUT: {
    zh: "解析地址超时（{seconds} 秒），还没有取得完整文件列表。请检查网络或代理后重试。",
    en: "Resolving the address timed out after {seconds} seconds before a complete file list arrived. Check your network or proxy and retry.",
  },
  RESOLVE_GITHUB_AUTH: {
    zh: "无法公开读取这个 GitHub 仓库。它可能不存在、已改名或需要登录；请检查地址，或使用公开仓库/有效的文件直链。",
    en: "This GitHub repository is not publicly readable. It may be missing, renamed or require sign-in; check the URL, or use a public repository or valid direct file link.",
  },
  RESOLVE_RATE_LIMIT: {
    zh: "GitHub 暂时限制了文件列表请求。请稍后重试，已有的文件直链仍可直接下载。",
    en: "GitHub is temporarily rate-limiting file-list requests. Retry later; existing direct file links can still be downloaded.",
  },
  SELECTION_EXPIRED: {
    zh: "这份文件列表已过期或引擎已重启。请重新解析地址，再选择要下载的文件。",
    en: "This file list expired or the engine restarted. Resolve the address again and select the files to download.",
  },
  SELECTION_INVALID: {
    zh: "下载选择无效：请至少选择一个列表中的文件，不能下载目录；多文件下载不能共用一个自定义文件名。",
    en: "Invalid download selection: select at least one listed file, not a folder. A custom file name can only be used for a single file.",
  },
  NETWORK: {
    zh: '网络连接失败，没能连上服务器。请检查网络后重试。',
    en: 'The network connection failed before reaching the server. Check your connection and retry.',
  },
  OFFLINE: {
    zh: '网络似乎断开了。请恢复网络后重试。',
    en: 'The network looks offline. Reconnect and retry.',
  },
  DNS_NOT_FOUND: {
    zh: '找不到这个网站的地址（域名解析失败）。请检查链接里的域名是否拼写正确，或换个网络再试。',
    en: 'That host name could not be resolved. Check the domain in the link, or try another network.',
  },
  DNS_TEMP: {
    zh: '域名解析暂时失败，通常是网络不稳定。请稍后重试。',
    en: 'The domain lookup failed temporarily, usually a flaky network. Try again in a moment.',
  },
  CONN_REFUSED: {
    zh: '服务器拒绝连接。可能服务已关闭或该地址不提供下载，请稍后重试或换一个下载源。',
    en: 'The server refused the connection. The service may be down or not serve downloads; retry later or use another source.',
  },
  CONN_RESET: {
    zh: '连接被服务器中途断开。请重试，或稍后再试。',
    en: 'The server closed the connection mid-transfer. Retry, or try again later.',
  },
  LINK_UNSTABLE: {
    zh: '链接不稳定，请稍后再试。',
    en: 'The connection is unstable. Please try again later.',
  },
  TIMEOUT: {
    zh: '连接服务器超时。请检查网络，或稍后重试。',
    en: 'Connecting to the server timed out. Check your network, or retry later.',
  },
  TLS: {
    zh: '安全连接（HTTPS）建立失败。可能是证书有问题，或网络需要代理。',
    en: 'The secure (HTTPS) connection could not be established. The certificate may be invalid, or a proxy is required.',
  },
  REDIRECT_LOOP: {
    zh: '链接跳转次数过多，服务器没有给出最终文件。请检查链接是否正确。',
    en: 'The link redirected too many times and never reached a file. Check that the URL is correct.',
  },
  HTTP_400: {
    zh: '服务器无法理解这个请求（400）。请确认链接完整、没有多余字符。',
    en: 'The server could not understand the request (400). Check that the link is complete and has no stray characters.',
  },
  HTTP_401: {
    zh: '需要登录或授权才能下载（401）。请确认链接是否带有效期签名，或换一个公开的下载地址。',
    en: 'This download needs sign-in or authorization (401). Check whether the link carries a time-limited signature, or use a public URL.',
  },
  HTTP_403: {
    zh: '服务器拒绝访问（403）。可能需要登录、链接已过期，或该资源对当前网络/地区不可用。',
    en: 'The server denied access (403). It may require sign-in, the link may have expired, or the resource may be blocked on this network or region.',
  },
  HTTP_404: {
    zh: '服务器返回 404：文件不存在或链接已失效。请检查链接是否完整，或确认文件是否已被删除。',
    en: 'The server returned 404: the file does not exist or the link has expired. Check that the link is complete and the file still exists.',
  },
  HTTP_405: {
    zh: '服务器不接受这种下载方式（405）。请稍后重试，或换一个下载源。',
    en: 'The server does not accept this download method (405). Retry later, or use another source.',
  },
  HTTP_408: {
    zh: '服务器等待请求超时（408）。请稍后重试。',
    en: 'The server timed out waiting for the request (408). Try again shortly.',
  },
  HTTP_410: {
    zh: '文件已被服务器移除（410）。请换一个下载地址。',
    en: 'The file has been removed from the server (410). Use another download address.',
  },
  HTTP_416: {
    zh: '服务器无法提供请求的文件范围（416）。文件可能已在下载过程中被替换，请重试。',
    en: 'The server could not provide the requested byte range (416). The file may have changed mid-download; retry.',
  },
  HTTP_429: {
    zh: '请求太频繁被服务器限流（429）。请稍等一会儿再试，或把连接数调低一点。',
    en: 'The server is rate-limiting this client (429). Wait a moment, or lower the connection count.',
  },
  HTTP_5XX: {
    zh: '服务器出错了（HTTP {status}），通常是对方临时故障。请稍后重试；如果一直失败，换个下载源。',
    en: 'The server failed (HTTP {status}), usually a temporary problem on its side. Retry later; if it keeps failing, use another source.',
  },
  HTTP_STATUS: {
    zh: '服务器返回了异常状态（HTTP {status}）。请稍后重试，或换一个下载源。',
    en: 'The server returned an unexpected status (HTTP {status}). Retry later, or use another source.',
  },
  RANGE_MISMATCH: {
    zh: '服务器返回的文件范围和请求对不上，文件可能在下载过程中变了。请重试；如果反复失败，先关闭分段下载。',
    en: 'The byte range the server returned does not match the request; the file may have changed mid-download. Retry; if it keeps failing, disable segmented downloads.',
  },
  SIZE_MISMATCH: {
    zh: '下载到的数据不完整（期望 {expected} 字节，实际 {got} 字节）。请重试。',
    en: 'The downloaded data is incomplete (expected {expected} bytes, got {got}). Retry.',
  },
  NO_SPACE: {
    zh: '手机存储空间不足，无法写入文件。请清理空间后重试。',
    en: 'Not enough free storage to write the file. Free some space and retry.',
  },
  PERMISSION: {
    zh: '没有权限写入这个目录。请换一个下载目录（例如「下载」文件夹）。',
    en: 'No permission to write into that folder. Choose another download folder (for example Downloads).',
  },
  READ_ONLY: {
    zh: '这个目录是只读的，不能保存文件。请换一个目录。',
    en: 'That folder is read-only and cannot hold files. Choose another folder.',
  },
  NAME_TOO_LONG: {
    zh: '文件名太长，系统无法创建。请改用短一点的文件名。',
    en: 'The file name is too long for the system. Use a shorter name.',
  },
  IS_DIRECTORY: {
    zh: '目标位置是一个文件夹，不能当文件名使用。请换一个文件名。',
    en: 'The target is a folder, not a file name. Choose another file name.',
  },
  DIR_MISSING: {
    zh: '保存目录不存在或无法访问。请重新选择一个下载目录。',
    en: 'The destination folder does not exist or cannot be reached. Choose a download folder again.',
  },
  FILE_BUSY: {
    zh: '文件正被其他程序占用，暂时无法写入。请关闭占用它的程序后重试。',
    en: 'The file is busy in another program and cannot be written right now. Close it and retry.',
  },
  /* The picker seam is either an OS chooser (`native`) or in-app browsing
     (`browse`), never both, so the settings page needs a failure it can show
     instead of a dialog that silently never appears. */
  PICKER_UNAVAILABLE: {
    zh: '这个环境没有可用的系统文件夹对话框（{mode}）。请改用「浏览选择」，在里面直接挑选或输入路径。',
    en: 'This environment has no system folder dialog available ({mode}). Use Browse instead to pick a folder or type a path there.',
  },
  PICKER_CANCELED: {
    zh: '没有选择文件夹。',
    en: 'No folder was chosen.',
  },
  FILE_NAME: {
    zh: '无法确定保存的文件名，请重试或手动指定文件名。',
    en: 'Could not settle on a file name. Retry, or give the file a name yourself.',
  },
  INTERRUPTED: {
    zh: '下载在应用重启时中断。可以点「重试」重新下载（会从头开始）。',
    en: 'The download was interrupted by an app restart. Retry to download it again (it starts over).',
  },
  TASK_NOT_FOUND: {
    zh: '任务不存在，可能已经被移除。',
    en: 'That task no longer exists; it may have been removed.',
  },
  TASK_STATE: {
    zh: '当前状态下不能执行这个操作。请刷新后再试。',
    en: 'That action is not possible in the task’s current state. Refresh and try again.',
  },
  TASK_RUNNING: {
    zh: '任务正在下载，请先暂停或取消再移除。',
    en: 'The task is still downloading. Pause or cancel it before removing.',
  },
  INVALID_NAME: {
    zh: '名称无效，请换一个名字。',
    en: 'That name is not valid. Choose another one.',
  },
  UNSUPPORTED_ACTION: {
    zh: '这个操作（{action}）不适用于{kind}类型的任务。下载任务支持暂停/继续/取消/重试/移除，安装任务只支持重试。',
    en: 'Action {action} does not apply to a {kind} task. Downloads support pause/resume/cancel/retry/remove; installs support retry only.',
  },
  BAD_ACTION: {
    zh: '下载器不认识这个操作（{action}）。请刷新页面后重试。',
    en: 'The downloader does not recognise that action ({action}). Refresh the page and retry.',
  },
  UNKNOWN: {
    zh: '下载失败：{detail}',
    en: 'The download failed: {detail}',
  },
  /* ---------------------------------------------------- plugin installer */
  PLUGIN_SPEC: {
    zh: '这个安装地址无法识别。可以填 npm 包名（例如 dsh-plugin-whale-pet@1.2.3）、GitHub 地址（例如 github:MeteorNOX/DeepSeek-Balance-Whale-Widget）、.tgz 直链，或本机上的目录。',
    en: 'That install address is not recognised. Use an npm package name (such as dsh-plugin-whale-pet@1.2.3), a GitHub address (such as github:MeteorNOX/DeepSeek-Balance-Whale-Widget), a .tgz link, or a local folder.',
  },
  PLUGIN_NOT_FOUND: {
    zh: 'npm 上找不到这个插件（{name}）。请检查包名是否拼写正确。',
    en: 'No such plugin on npm ({name}). Check the package name spelling.',
  },
  PLUGIN_NO_VERSION: {
    zh: '找不到 {name} 的版本 {range}。请换一个已发布的版本。',
    en: 'No version {range} of {name}. Pick a published version.',
  },
  PLUGIN_METADATA: {
    zh: '读取插件信息失败：{detail}。请稍后重试，或在设置里换一个下载源。',
    en: 'Could not read the plugin metadata: {detail}. Retry later, or switch the download source in the settings.',
  },
  PLUGIN_TARBALL: {
    zh: '插件信息里没有可用的安装包地址，无法走高速下载。',
    en: 'The plugin metadata contains no usable tarball URL, so the fast downloader cannot be used.',
  },
  PLUGIN_INTEGRITY: {
    zh: '下载的安装包校验不通过（可能传输中损坏）。请重试；如果反复失败，换一个下载源。',
    en: 'The downloaded tarball failed its integrity check (it may be corrupted in transit). Retry; if it keeps failing, switch the download source.',
  },
  PLUGIN_NO_MANAGER: {
    zh: '当前环境没有提供插件安装服务，无法安装插件。',
    en: 'This environment provides no plugin installation service, so the plugin cannot be installed.',
  },
  PLUGIN_INSTALL_FAILED: {
    zh: '插件安装失败：{detail}',
    en: 'The plugin installation failed: {detail}',
  },
  PLUGIN_ALREADY: {
    zh: '这个插件已经安装过了。下载器会自动先移除旧版本再安装新版本；如果仍然出现，请刷新页面重试。',
    en: 'That plugin is already installed. The downloader removes the old version before installing the new one; if this still appears, refresh the page and retry.',
  },
  PLUGIN_NOT_BUNDLE: {
    zh: '这个包不是 DSH 插件（没有声明 dsh.bundle），不能安装。',
    en: 'That package is not a DSH plugin (it declares no dsh.bundle) and cannot be installed.',
  },
  PLUGIN_INCOMPATIBLE: {
    zh: '这个插件与当前 DSH 版本不兼容：{detail}',
    en: 'That plugin is not compatible with this DSH version: {detail}',
  },
  PLUGIN_APPROVAL: {
    zh: '安装插件需要「完全访问」权限。请在权限设置里切换到完全访问后再试。',
    en: 'Installing a plugin needs full-access permission. Switch the session to full access and retry.',
  },
  PLUGIN_NO_PNPM: {
    zh: '找不到 pnpm，无法安装插件。请先安装 pnpm。',
    en: 'pnpm was not found, so the plugin cannot be installed. Install pnpm first.',
  },
  PLUGIN_TIMEOUT: {
    zh: '插件安装超时，可能网络太慢。可以稍后重试。',
    en: 'The plugin installation timed out; the network may be slow. Retry later.',
  },
  PLUGIN_DISK_FULL: {
    zh: '磁盘空间不足，插件安装失败。请清理空间后重试。',
    en: 'Not enough disk space for the plugin. Free space and retry.',
  },
  PLUGIN_PERMISSION: {
    zh: '没有权限写入 DSH 配置目录，插件安装失败。',
    en: 'No permission to write the DSH profile directory, so the plugin install failed.',
  },
  PLUGIN_BUILD_BLOCKED: {
    zh: '这个插件带有需要批准的安装脚本，已停下等待确认。请用原版安装流程批准后重试。',
    en: 'This plugin ships install scripts that need approval. Approve them through the normal install flow and retry.',
  },
  PLUGIN_REMOVE_FAILED: {
    zh: '安装前先移除旧版本时失败：{detail}。旧版本可能还在使用中，请重启 DSH 后重试。',
    en: 'Could not remove the old version before installing: {detail}. It may still be running; restart DSH and retry.',
  },
  PLUGIN_RESTORE_FAILED: {
    zh: '更新失败，重新安装旧版本也失败了：{detail}。请到插件页确认状态。',
    en: 'The update failed and reinstalling the old version failed too: {detail}. Check the plugin list.',
  },
  GIT_MISSING: {
    zh: '这台设备上找不到 git 命令，无法下载 GitHub 等 Git 仓库形式的插件。请先安装 git 后再试。',
    en: 'The git command is not available on this device, so a GitHub (or other Git) plugin cannot be downloaded. Install git and retry.',
  },
  GIT_TIMEOUT: {
    zh: '连接 {host} 超时（{seconds} 秒没有响应）。GitHub 等 Git 地址不经过 npm 下载源，需要本机能直接访问它或配置代理；如果这个插件也发布在 npm 上，请改填包名。',
    en: 'Connecting to {host} timed out (no response for {seconds}s). Git addresses such as GitHub do not go through the npm source; this device must reach them directly or through a proxy. If the plugin is also published on npm, enter its package name instead.',
  },
  GIT_UNREACHABLE: {
    zh: '无法连接 {host}。GitHub 等 Git 地址不经过 npm 下载源，需要本机能直接访问它或配置代理；如果这个插件也发布在 npm 上，请改填包名。',
    en: 'Could not reach {host}. Git addresses such as GitHub do not go through the npm source; this device must reach them directly or through a proxy. If the plugin is also published on npm, enter its package name instead.',
  },
  GIT_CLONE_FAILED: {
    zh: '下载 Git 仓库失败：{detail}',
    en: 'Downloading the Git repository failed: {detail}',
  },
  GIT_PACK_FAILED: {
    zh: '把 Git 仓库打包成本地安装包失败：{detail}',
    en: 'Could not pack the Git repository into a local install file: {detail}',
  },
  GIT_NO_PACKAGE: {
    zh: '这个 Git 仓库里没有可安装的 package.json，无法作为插件安装。',
    en: 'That Git repository has no installable package.json, so it cannot be installed as a plugin.',
  },
  GIT_SSH_MISSING: {
    zh: '这台设备没有 ssh 命令，无法用 SSH 地址下载 Git 仓库。请改用 https 地址或 github:owner/repo 形式。',
    en: 'The ssh command is not available on this device, so an SSH Git address cannot be downloaded. Use an https address or github:owner/repo instead.',
  },
  GIT_REPO_NOT_FOUND: {
    zh: '在 {host} 上找不到这个 Git 仓库。请检查地址是否拼写正确；如果是私有仓库，请改用 npm 包名或配置代理。',
    en: 'No such Git repository on {host}. Check the address spelling; for a private repository use an npm package name or configure a proxy.',
  },
  GIT_AUTH_REQUIRED: {
    zh: '在 {host} 上找不到这个仓库，或它需要登录才能访问（私有仓库）。请检查地址是否拼写正确；私有仓库请改用 npm 包名或配置代理。',
    en: 'The repository was not found on {host}, or it needs credentials (a private repository). Check the address spelling; for a private repository use an npm package name or configure a proxy.',
  },
  /* -------------------------------------------------- GitHub via proxy/VPN */
  GITHUB_BLOCKED: {
    zh: '连不上 {host}：本机直连不通，也没有找到可用的 VPN 或本地代理。请先打开 VPN/代理软件后再试；如果已经打开，请在设置页把代理填成手动（例如 127.0.0.1:7890）。',
    en: 'Cannot reach {host}: the direct connection fails and no working VPN or local proxy was found. Turn on your VPN or proxy client and retry; if it is already on, set the proxy manually in the settings (for example 127.0.0.1:7890).',
  },
  GITHUB_PROXY_FAILED: {
    zh: '通过代理 {proxy} 连接 {host} 失败。请确认代理软件正在运行（能连上代理端口），或到设置页换一个代理地址。',
    en: 'Connecting to {host} through the proxy {proxy} failed. Check that the proxy client is running (its port accepts connections), or use another proxy address in the settings.',
  },
  PROXY_INVALID: {
    zh: '代理地址「{value}」看不懂。请填成 主机:端口（例如 127.0.0.1:7890），或带协议的 socks5://127.0.0.1:1080。',
    en: 'That proxy address ({value}) is not valid. Use host:port (for example 127.0.0.1:7890) or a scheme such as socks5://127.0.0.1:1080.',
  },
  GIT_FALLBACK_TARBALL: {
    zh: 'Git 直连不通，已改用 GitHub 的压缩包下载地址重试。',
    en: 'Git was unreachable, so the GitHub archive download was used instead.',
  },
}

/** HTTP status → catalog code. */
export function httpStatusToCode(status) {
  const exact = {
    400: 'HTTP_400',
    401: 'HTTP_401',
    403: 'HTTP_403',
    404: 'HTTP_404',
    405: 'HTTP_405',
    408: 'HTTP_408',
    410: 'HTTP_410',
    416: 'HTTP_416',
    429: 'HTTP_429',
  }
  if (exact[status]) return exact[status]
  if (status >= 500 && status <= 599) return 'HTTP_5XX'
  return 'HTTP_STATUS'
}

/** Render a coded failure without normalizing anything (used by the constructor too). */
function renderMessage(code, params, detail = '', lang = 'zh') {
  const entry = ERROR_MESSAGES[code] || ERROR_MESSAGES.UNKNOWN
  const template = lang === 'en' ? entry.en : entry.zh
  const values = { detail: detail || '', ...(params && typeof params === 'object' ? params : {}) }
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in values ? String(values[name]) : match))
}

/** A failure with a stable code, interpolation params and the original detail. */
export class DownloadError extends Error {
  constructor(code, params = {}, detail = '') {
    const settled = ERROR_MESSAGES[code] ? code : 'UNKNOWN'
    super(`${settled}: ${renderMessage(settled, params, detail, 'zh')}`)
    this.name = 'DownloadError'
    this.code = ERROR_MESSAGES[code] ? code : 'UNKNOWN'
    this.params = params && typeof params === 'object' ? params : {}
    this.detail = typeof detail === 'string' ? detail : String(detail ?? '')
  }
}

/** Build the failure for a non-2xx HTTP response. */
export function httpError(status) {
  return new DownloadError(httpStatusToCode(status), { status })
}

/** True for failures from this module (and therefore already coded). */
export function isDownloadError(error) {
  return !!error && error instanceof DownloadError
}

/** Node network/fs error code → catalog code. */
function codeFromNodeError(error) {
  const raw = error && typeof error === 'object' ? error : {}
  const cause = raw.cause && typeof raw.cause === 'object' ? raw.cause : {}
  const code = String(cause.code || raw.code || '').toUpperCase()
  if (raw.name === 'AbortError' || code === 'ABORT_ERR') return 'CANCELED'
  switch (code) {
    case 'ENOTFOUND': return 'DNS_NOT_FOUND'
    case 'EAI_AGAIN': return 'DNS_TEMP'
    case 'ECONNREFUSED': return 'CONN_REFUSED'
    case 'ECONNRESET':
    case 'EPIPE':
    case 'UND_ERR_SOCKET':
    case 'UND_ERR_CLOSED': return 'CONN_RESET'
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT': return 'TIMEOUT'
    case 'ENETUNREACH':
    case 'ENETDOWN':
    case 'EHOSTUNREACH': return 'OFFLINE'
    case 'EPROTO':
    case 'CERT_HAS_EXPIRED':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN': return 'TLS'
    case 'ENOSPC': return 'NO_SPACE'
    case 'EACCES':
    case 'EPERM': return 'PERMISSION'
    case 'EROFS': return 'READ_ONLY'
    case 'ENAMETOOLONG': return 'NAME_TOO_LONG'
    case 'EISDIR': return 'IS_DIRECTORY'
    case 'ENOENT': return 'DIR_MISSING'
    case 'EBUSY': return 'FILE_BUSY'
    case 'EMFILE':
    case 'ENFILE': return 'PERMISSION'
    default: break
  }
  const message = String(raw.message || '')
  if (/too many redirects/i.test(message)) return 'REDIRECT_LOOP'
  if (/fetch failed|network error|connection error/i.test(message)) return 'NETWORK'
  if (/certificate|tls|ssl/i.test(message)) return 'TLS'
  if (/timed? ?out/i.test(message)) return 'TIMEOUT'
  return ''
}

/**
 * Turn any failure into a coded one, keeping a detail string for the reader.
 * A DownloadError passes through; Node errno/network errors are mapped; the
 * rest becomes UNKNOWN with the original message as detail.
 */
export function errorFromUnknown(error, fallback = 'UNKNOWN') {
  if (isDownloadError(error)) return error
  const raw = error instanceof Error ? error : new Error(String(error))
  const mapped = codeFromNodeError(raw) || fallback
  if (mapped === 'CANCELED') {
    const canceled = new Error('aborted')
    canceled.name = 'AbortError'
    canceled.code = 'ABORT_ERR'
    return canceled
  }
  const detail = raw.cause && raw.cause.message ? String(raw.cause.message) : raw.message || ''
  return new DownloadError(mapped, {}, detail)
}

/** Render one failure in the requested language, never throwing. */
export function describeError(error, lang = 'zh') {
  const info = isDownloadError(error) ? error : errorFromUnknown(error)
  return renderMessage(info.code, info.params, info.detail, lang)
}

/** The JSON-safe shape a route or task stores: code, params and detail only. */
export function errorPayload(error) {
  const info = isDownloadError(error) ? error : errorFromUnknown(error)
  return { code: info.code, params: info.params, detail: info.detail }
}
