# 英语单词学习（Windows 桌面应用）

托盘常驻的英语单词学习软件：每天定时/随机推送单词、由简入繁、随机复习、离线词库 + 联网增强。

## 作者

- 作者：[sitxiaochen](https://github.com/sitxiaochen)
- 协作者：PI-Desktop AI Agent（本项目由 AI 参与开发）

## 功能

- **托盘常驻 + 定时/随机推送**：按设定时间点（如 09:00 / 12:30 / 18:00 / 21:00）弹 Windows 通知，也可按随机间隔推送；点击通知打开学习窗口。
- **由简入繁**：内置词库按 5 级难度 + 词频排序，从你选择的水平起逐步解锁，越学越难。
- **随机复习**：已学单词按「错误率高、久未出现」加权后随机再次出现，巩固记忆。
- **信息全面**：音标、词性、中英释义、词频、难度；联网时补真人发音与更多例句，并缓存到本地（断网自动降级）。
- **谁都能用**：首次启动引导选择当前水平（基础 / 四级 / 六级 / 考研托福 / 雅思GRE），随时可在设置中修改。
- **开机自启、学习统计、词库导入**（JSON/CSV）。

## 技术栈

Electron（主进程 Node + 渲染层 HTML/CSS/JS），`electron-builder` 打包 Windows 安装包/便携版。

## 目录结构

```
src/main/        主进程：托盘、通知、调度、存储、选词引擎、联网增强、IPC
src/preload.js   安全桥接（contextIsolation）
src/renderer/    前端界面：学习卡片、统计、设置、首次引导
resources/words/ 分级词库（lv1~lv5.json + index.json + meta.json）
scripts/         构建词库、生成图标
assets/          应用/托盘图标
```

## 快速开始

```powershell
# 1) 安装依赖（若 Electron 二进制下载慢，可设镜像）
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
npm install

# 2) 运行（词库已随项目提供；如需重新生成，见下）
npm start

# 3) 打包 Windows 安装包 + 便携版（输出到 dist/）
npm run dist
```

### 重新生成词库

词库来自开源英汉词典 [ECDICT](https://github.com/skywind3000/ECDICT)（MIT）。已提供一份 `resources/words`，如需从 CSV 重建：

```powershell
node scripts/build-words.js <path-to-ecdict.csv>
```

CSV 可通过 npm 包 `ecdict`（`node_modules/ecdict/assets/ecdict.csv`）或 ECDICT 仓库获取。

## 数据存储

进度、设置、自定义词库、联网增强缓存存放在：
`%APPDATA%\english-word-trainer\data\`（Electron userData/data 目录）。

## 使用说明

1. 首次启动选择当前水平。
2. 学习页卡片：先看单词 → 点「显示释义」→ 点「认识 / 不认识」。
3. 通知到点自动弹出；托盘菜单可「立即推送 / 暂停通知 / 退出」。
4. 设置页可调整水平、每日新词数、复习数、推送时间、随机间隔、开机自启、联网增强。

## 说明

- 离线词库提供音标/词性/中英释义/词频/难度；例句与真人发音需联网（国内可达的「有道词典」接口），首次获取后缓存，之后离线也可复用。
