# 简记

> 轻量、完全离线的 Windows Markdown 编辑器。

**[下载最新版](https://github.com/xzb2027/jianji/releases/latest)** · 安装包 `Jianji_v2027.1.2_Setup.exe` / 绿色版 `Jianji_v2027.1.2_Portable.zip`

- **平台**：Windows 10/11 x64
- **Code signing policy**：Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)。详见 [签名政策（CODE_SIGNING_POLICY.md）](CODE_SIGNING_POLICY.md)
- **技术栈**：Tauri 2 + Rust + CodeMirror 6 + markdown-it
- **数据**：本地文件；优先写程序目录 `data\`，否则回退到 `%APPDATA%\com.mdnote.editor2`
- **界面**：7 套固定主题 + 跟随系统

![简记编辑视图](docs/previews/edit.png)

## 这是什么

简记是一个打开就能写、完全离线的 Markdown 编辑器：多页签、实时渲染预览、标题大纲、查找替换、专注模式，大文件也能保持顺滑。渲染完全本地完成，不加载 Markdown 里的远程图片。

## 快速开始

1. 在 [Releases](https://github.com/xzb2027/jianji/releases/latest) 下载安装包或绿色版。
2. 安装版按向导安装；绿色版解压后直接运行 `简记.exe`。
3. 打开或新建 `.md` 文件开始编辑，`Ctrl+R` 切换预览。

## 功能

- 多页签编辑，CodeMirror 6 语法高亮、查找替换、标题大纲
- Markdown 渲染预览，输出经过消毒；基础按需语法（表格、删除线、高亮、任务列表）+ 11 项独立开关（目录、脚注、定义列表、缩写、上下标、数学公式 KaTeX 等），未开启的语法包不在启动时加载；预览保持完全离线，Markdown 里的 http(s) 远程图片会被安全策略拦截、不加载
- 大文件优化：约 2,000 个块或 1.5 万个元素以上启用虚拟滚动；超过 20,000 行或 5 MB 时仅预览前段并提示全文行数与大小，编辑与保存不受影响；Worker 增量解析与块增删补丁
- 按原编码与换行保存：UTF-8 / UTF-8 BOM / GBK / UTF-16LE / UTF-16BE，LF / CRLF / CR
- 崩溃快照与恢复、最近文件、字数统计、专注模式、虚拟滚动
- 设置弹窗：主题、字体、字号、编码、换行、行号、自动换行、快照间隔、最近文件数量、缓存清理
- 通过系统「打开方式」登记常见文本/Markdown 扩展名，不强行抢占默认程序
- 安装包卸载时可选择是否同时删除用户设置与未保存草稿，并清理文件关联残留

## 渲染预览

匿名样例文档的渲染预览：

![简记渲染预览](docs/previews/preview.png)

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| Ctrl+N / Ctrl+O / Ctrl+S / Ctrl+W | 新建 / 打开 / 保存 / 关闭页签 |
| Ctrl+F / Ctrl+H | 查找 / 替换 |
| Ctrl+R | 渲染预览 / 返回编辑 |
| F9 | 专注模式 |
| Ctrl+Shift+O | 标题导航 |

> 渲染预览视图下，Ctrl+F / Ctrl+H / Ctrl+O / Ctrl+N 不响应（先按 Ctrl+R 返回编辑视图）；Ctrl+S 仍可保存。

## 目录

```text
简记/
  VERSION.txt          版本号（单一来源）
  README.md            本文件
  编译指南.md          编译、打包与排错
  build.ps1            一键校验、测试、编译、打包
  installer.nsi        NSIS 安装脚本
  installer-assets/    安装向导品牌图（header.bmp / welcome.bmp）
  frontend/            前端依赖与打包入口（entry.js / entry-*.js 按需语法入口 / build.mjs）
  src/                 前端成品与资源（index.html / app.js / styles.css / bundle.js / vendor 等）
  src-tauri/           Rust 后端、Tauri 配置、图标、权限与单元测试
```

说明：`src/bundle.js` 与 `src/vendor/` 下的 `md-*.min.js`、`katex\` 是前端打包产物，已随源码提交；只改 `src/app.js`、`styles.css`、`index.html` 等成品文件时不需要 Node.js。重建前端后运行 `build.ps1` 时这些产物会一并校验和打包。

## 数据目录

按以下顺序选择，进程内只解析一次：

1. 程序所在目录下的 `data\`，写入探测通过才使用（绿色版优先就地保存）
2. 否则回退到 `%APPDATA%\com.mdnote.editor2`

目录内包含 `config.json`、`window_state.json`、`snapshots\` 崩溃快照与渲染缓存等。首次从旧版用户目录切到程序目录时会自动复制旧配置、窗口状态、渲染缓存与快照，不会移动原文件。

卸载时安装器会询问是否删除 `$INSTDIR\data` 与 `%APPDATA%\com.mdnote.editor2`，默认保留；静默卸载也保留数据。

## 安装与卸载

- 安装包默认装到 `C:\Program Files\简记`，可自选目录；需要管理员权限。
- 安装时会先备份旧 `简记.exe`，替换失败会自动回滚并提示，不会出现「提示安装完成但仍是旧版」。
- 卸载入口在「设置 → 应用 → 已安装的应用」，或安装目录下的 `uninstall.exe`。

## 测试与数据参考

测试环境：Windows 11 LTSC x64，2026-12-25；界面截图使用匿名样例数据，不含个人文件。

| 项目 | 结果 | 说明 |
| --- | --- | --- |
| Rust 单元测试 | 55 / 55 通过 | `cargo test`，用时 4.93s，0 失败 |
| 编辑与预览实机复核 | 通过 | 匿名 Markdown 文档的编辑、表格渲染与预览切换正常 |
| 空载启动（2026-12-31 本机实测） | 中位数 608.3 ms（582.7–608.3 ms） | 进程未运行到主窗口可见且可响应，3 轮中位数；空载私有工作集约 96.5 MB |
| 大文件 Markdown 加载（2026-12-31 本机实测） | 中位数 715.7 ms（699.1–716.5 ms） | 3.17 MB、约 8 万行；加载后私有工作集约 115 MB、提交约 216–219 MB，空闲 CPU 0–21 ms/秒 |

大文件优化阈值（约 2,000 块 / 1.5 万元素启用虚拟滚动，超过 20,000 行或 5 MB 仅预览前段）为功能设计参数；上述性能实测环境、方法与完整数据见 [docs/性能测试记录.md](docs/性能测试记录.md)。

## 构建

见《编译指南.md》。简记源码根目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

只做版本与文件完整性检查（不需要编译工具链）：

```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1 -CheckOnly
```

## 维护说明

本项目为个人业余项目，无法及时回复反馈，敬请谅解。

## 许可证

本项目以 MIT 许可发布，详见 [LICENSE](LICENSE)。
所用第三方组件的许可与来源见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 同作者的其他开源项目

- **简表** — 轻量、离线的 Windows CSV / Excel 表格查看与编辑器：[xzb2027/jianbiao](https://github.com/xzb2027/jianbiao)
- **简账** — 本地记账与财务看板（Android 记账 + Windows 只读看板）：[xzb2027/jiancai](https://github.com/xzb2027/jiancai)
- **简聊** — 轻量、本地的 Windows / Android AI 对话助手：[xzb2027/jianliao](https://github.com/xzb2027/jianliao)
- **简压** — Windows 本地压缩 / 解压工具（7-Zip 内核 + WPF 界面）：[xzb2027/jianya](https://github.com/xzb2027/jianya)
- **简示** — Windows 输入状态指示器（仅在可编辑输入框光标旁显示）：[xzb2027/jianshi](https://github.com/xzb2027/jianshi)
- **UWF 系统保护控制台** — Windows 11 LTSC 统一写入筛选器（UWF）图形控制台：[xzb2027/uwfconsole](https://github.com/xzb2027/uwfconsole)
- **MPV配置** — 轻量、好看的 Windows mpv 播放器配置包（悬浮控制条 + 快捷键 + 音频模式）：[xzb2027/mpv-config](https://github.com/xzb2027/mpv-config)
