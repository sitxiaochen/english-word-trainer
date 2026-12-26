# 发布手册（v1.1.0）

本文档描述 `english-word-trainer` 的构建、上传与回滚流程。版本号与变更内容见 [CHANGELOG.md](CHANGELOG.md)。

## 1. 环境要求

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | **24.20.x（24 LTS）** | 见 `.nvmrc`。Node 26 + npm 11 会导致 Electron 安装失败。 |
| npm | 随 Node 24 附带（11.x） | Windows 下请用 `npm.cmd`，避免 PowerShell 执行策略拦截 `npm.ps1`。 |
| 镜像 | `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` | 国内网络需要。 |

```powershell
$env:PATH="C:\Users\sitxiaochen\AppData\Local\Author Software\nvm\installs\v24.20;"+$env:PATH
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR='https://npmmirror.com/mirrors/electron-builder-binaries/'
$env:npm_config_registry='https://registry.npmmirror.com'
npm.cmd install
```

## 2. 构建

```powershell
npm.cmd run build:words   # 可选：仅在需要重建词库时执行
npm.cmd run dist          # = electron-builder --win，产出 NSIS 安装版 + 便携版
```

产物输出在 `dist/`：

| 产物 | 说明 |
| --- | --- |
| `英语单词学习 Setup 1.1.0.exe` | NSIS 安装版（可改安装目录、创建桌面与开始菜单快捷方式） |
| `英语单词学习 Setup 1.1.0.exe.blockmap` | NSIS 差分更新块，发布时一并上传 |
| `英语单词学习 1.1.0.exe` | 便携版（免安装） |
| `win-unpacked/` | 未压缩应用目录，仅供本地验证，**不要**上传 |

### 2.1 已知构建阻塞：`winCodeSign` 符号链接

`electron-builder` 需要解包 `winCodeSign-2.6.0.7z`（内含 `rcedit.exe`，用于写入 exe 图标与版本信息）。
该压缩包内有两个 macOS 专用的符号链接，在 **未开启 Windows 开发者模式、且进程未以管理员身份运行** 的机器上，
7-Zip 会报 `Cannot create symbolic link : 客户端没有所需的特权`，导致打包失败。

三种可选处置（按推荐度排序）：

1. **以管理员身份运行构建**（或让管理员开启「设置 → 系统 → 开发者选项 → 开发人员模式」）——
   符号链接可创建，打包流程与 CI 完全一致，不需任何改动。
2. **在 CI 上构建**：GitHub Actions 的 Windows runner 默认允许创建符号链接，直接跑 `npm run dist` 即可。
3. **临时降级**：构建时加 `--config.win.signAndEditExecutable=false`。
   此时**安装版与便携版 exe 的图标、版本信息均正常**，仅 `win-unpacked` 内应用主程序
   保留 Electron 默认图标与 `Electron 33.4.11` 版本号。不建议长期使用。

> 排查提示：若日志出现 `sha512 checksum mismatch`，说明 `app-builder.exe` 校验的是上游原始压缩包；
> 自行重打包后必须同步更新其内嵌的校验值，否则会被拒绝。

## 3. 上传

```powershell
git tag -a v1.1.0 -m "v1.1.0 修复后台推送与学习入口"
git push origin main --tags
gh release create v1.1.0 "dist\英语单词学习 Setup 1.1.0.exe" "dist\英语单词学习 Setup 1.1.0.exe.blockmap" "dist\英语单词学习 1.1.0.exe" --title "v1.1.0" --notes-file RELEASE-NOTES.md
```

> `v1.0.0` 在 GitHub 上是 **prerelease**，`v1.1.0` 若作为首个稳定版发布，请去掉 `--prerelease` 标记。

## 4. 回滚

| 场景 | 处置 |
| --- | --- |
| 只想撤销代码 | `git revert <commit>`，或把 `main` 回退到上一 tag 后强推：`git reset --hard v1.0.0 && git push --force origin main`（**会丢失历史，需谨慎**）。 |
| 只想撤销 Release | 在 GitHub Release 页面删除该 Release（Tag 可一并删除），重新用上一版产物发布。 |
| 已推送 tag 后需要重打 | 删除远端 tag 再重建：`git push origin --delete v1.1.0` → 修正 → `git tag -a v1.1.0 ... && git push origin --tags`。 |
| 用户数据回滚 | 应用数据位于 `%APPDATA%\english-word-trainer\data\`（`settings.json` / `progress.json` / `custom-words.json` / `enhance-cache.json`）。升级不改变该目录结构；如需回退用户进度，删除 `progress.json` 即可重置学习记录，删除 `settings.json` 可恢复默认设置。 |

回滚验证清单：

```powershell
git log --oneline -3
git tag -l
gh release list --limit 5
```

## 5. 已知限制

- **未做代码签名**：首次运行 Windows SmartScreen 会提示"未知发布者"，需选择"仍要运行"。
  Release 说明中已提示用户。
- **图标仅 256×256**：`assets/icon.ico` 只含一个尺寸，Windows 小图标位会由系统缩放，可能略模糊。
- **词库 `pos`（词性）为空**：源于上游 ECDICT 该列恒为空，非本项目缺陷。
- ~~**开发态会写开机自启**~~：**已于 v1.1.0 修复**。`setLoginItemSettings` 现在仅在
  `app.isPackaged === true` 时调用，`npm start` 不再写入系统开机启动项。
- **未关闭的遗留缺陷（留待下版）**：坏 JSON 导入未生成 `.bak` 备份、联网增强缓存无上限与并发写锁、
  非法/重复推送时间保存缺少拦截提示、页面层仍缺 CSP 声明。
