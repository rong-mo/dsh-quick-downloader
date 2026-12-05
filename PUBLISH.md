# 发布清单 / Publishing checklist

当前状态：**v1.0.2 已发布**，测试全绿（audit 44/44，20 套 + 客户端冒烟）。
- npm: https://www.npmjs.com/package/dsh-quick-downloader
- GitHub: https://github.com/rong-mo/dsh-quick-downloader

以下章节保留为**再次发布时的参考步骤**。

## 1. GitHub（令牌 401 失效时）

你原来的令牌返回 `401 Bad credentials`，长度 93、前缀 `github_pat_` 都正常，
所以不是格式问题，是令牌过期或被撤销。**2FA 无法由我代做**——那一步必须是你本人
在手机上确认，任何人绕过去都会破坏账号安全。

### 方案 A：网页点几下生成新令牌（最快）

1. 打开 https://github.com/settings/tokens?type=beta
2. **Generate new token** → 名字随便（如 `dsh-publish`）→ Expiration 选 30 天
3. Repository access 选 **Only select repositories** → 选中 `dsh-quick-downloader`
   （还没这个仓库就选 All repositories，脚本会建）
4. Permissions → Repository permissions → **Contents: Read and write**
   （建仓库还需要 **Administration: Read and write**）
5. 生成后复制，然后在本目录执行：

```bash
cd /storage/emulated/0/插件/dsh-quick-downloader
GH_PAT=github_pat_xxxxxxxx ./publish-github.sh
```

脚本会：验证令牌 → 缺仓库就建 → 推 `HEAD:main`。仓库地址
https://github.com/rong-mo/dsh-quick-downloader

### 方案 B：自己在电脑上推

```bash
git clone https://github.com/rong-mo/dsh-quick-downloader.git  # 若已存在
# 或先在工作区执行：
cd /storage/emulated/0/插件/dsh-quick-downloader
git remote add origin https://github.com/rong-mo/dsh-quick-downloader.git
git push -u origin main
```

## 2. npm

包名 `dsh-quick-downloader` 在 registry 上是 **404（未被占用）**，可以用。
但发布必须先登录（需要邮箱验证码），这一步也只能你本人做。

### 登录（在手机浏览器打开下面链接）

```bash
cd /storage/emulated/0/插件/dsh-quick-downloader
npm login
```

`npm login` 会打印一个链接（形如 `https://www.npmjs.com/login?next=/login/cli/<uuid>`），
**把这个链接用手机浏览器打开**，登录你的 npm 账号并点 Authorize，终端里就会显示
`Logged in as <用户名>`。如果浏览器提示要邮箱验证码，去邮箱填一下即可。

### 发布

```bash
npm publish --access public
```

发布前可以先 `npm publish --dry-run` 看会推哪些文件（当前 22 个，131 KB）。

发布后任何人可以：

```bash
dsh plugin install dsh-quick-downloader
```

## 3. 已准备好的产物

- `dsh-quick-downloader-1.0.0.tgz`（131 KB，可直接安装 / 手动上传）
- Git 仓库已初始化，两个提交，`main` 分支就绪
- `LICENSE`（MIT）、`README.md`（中英双语）、`package.json`（含 repository / keywords）
