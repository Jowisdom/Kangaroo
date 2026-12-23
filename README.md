# Kangaroo

**笔记和文件，放在一起。** [中文官网](https://jowisdom.github.io/Kangaroo/) · [English website](https://jowisdom.github.io/Kangaroo/en/) · [下载安装包](https://jowisdom.github.io/Kangaroo/#get) · [从源码运行](#quick-start) · [反馈问题](https://github.com/Jowisdom/Kangaroo/issues)

Kangaroo 是一款本地优先的 Markdown 笔记软件，支持 macOS、Windows 和 Linux。打开电脑里的文件夹，就能沿用熟悉的目录整理笔记。

写一份露营计划，拖入湖畔的图片和装备清单。正文、图片、表格都保存在同一个 `.kangaroo` 文档包里。换电脑、做备份或把计划分享给朋友时，带走这个包就够了。普通外部链接仍指向原文件。

![Kangaroo 浅色界面，示例笔记中包含图片、待办和表格附件](./website/light.png)

- **写作与阅读**　所见即所得的 Markdown 编辑，支持表格、公式、代码块、图片、PDF 预览和 PDF 导出。
- **搜索与回顾**　用中文、拼音和首字母查找笔记标题、正文、待办和附件名。
- **计划与执行**　把笔记里的待办安排进日历，随时回到原文查看相关资料。
- **本地存储**　每篇笔记都有可读的 `text.md`，导入的文件保存在同一文档包的 `attachments/` 下。

Kangaroo is a local-first Markdown notebook for macOS, Windows and Linux. Open a folder as your workspace. Each note keeps its text, rich document structure and imported files together in a portable `.kangaroo` bundle.

## 4.0.0 · 与原生 Mac 版同步的文档操作

**4.0.0 修订版** · 已安装早期 4.0.0 的用户可重新下载安装。修复表格右边缘拖动和侧栏快捷键冲突，完善待办日期的跨月键盘操作、侧栏搜索与 PDF 导出验证。

**4.0.0 revised build** · If you installed the first 4.0.0 build, download and install it again for updated table resizing, sidebar shortcuts and keyboard navigation in the date picker.

| 目录 / Workspace | 搜索 / Search | 日历 / Calendar | 待办 / Tasks | 附件 / Files | 番茄钟 / Pomodoro |
| --- | --- | --- | --- | --- | --- |
| Ctrl+Shift+E | Ctrl+Shift+F | Ctrl+Shift+K | Ctrl+Shift+J | Ctrl+Shift+A | Ctrl+Shift+M |

在设置的侧边栏页面可更换或取消绑定。On Mac use Command instead of Ctrl. Change or clear shortcuts in Settings → Sidebars.

- 按 Ctrl+P 快速打开笔记，支持拼音和相对路径。按 Ctrl+Shift+T 重新打开刚关闭的标签。Mac 请用 ⌘ 代替 Ctrl，用 Option 代替 Alt。
- 用 Ctrl+Alt+F 在当前笔记查找和替换，Ctrl+G 跳到下一处，Ctrl+Shift+D 切换专注写作。F6 和 Shift+F6 在可见区域间移动。
- 工作空间搜索包含未打开的 Markdown。右键可新建附件文件或文件夹。导出 Markdown 时，请连同新目录中的本地资源一起移动。
- “今天”将逾期待办单独列出。点击待办可回到原文。大纲可悬停预览或点击固定。
- 文件被外部修改后，使用“文件 → 比较磁盘版本”核对正文，再选“保留两份”。避免在两款应用里同时修改同一份笔记。
- 未命名草稿会在停止输入后暂存到当前用户配置中。可用 --safe-mode 临时跳过上次的设置和恢复数据，正常启动后继续使用原配置。

**New in 4.0.0** · Open by name or path with Ctrl+P, find and replace with Ctrl+Alt+F and toggle focus mode with Ctrl+Shift+D. On Mac use Command and Option. Search unopened Markdown files, create attachments in a note and export Markdown with its local assets. Compare your text with the version on disk before saving a separate copy. Avoid editing the same document in both apps at once.

[原生 macOS 版](https://jowisdom.github.io/Kangaroo-Mac/) · [Native Mac edition](https://jowisdom.github.io/Kangaroo-Mac/en/)

## 下载 Kangaroo 4.0.0

| 系统 | Intel / AMD x64 | ARM64 |
| --- | --- | --- |
| macOS | [Intel 版 DMG](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-mac-x64.dmg) | [Apple 芯片版 DMG](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-mac-arm64.dmg) |
| Windows | [x64 安装程序](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-win-x64.exe) | [ARM64 安装程序](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-win-arm64.exe) |
| Linux | [AppImage](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-linux-x64.AppImage) · [DEB](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-linux-x64.deb) | [AppImage](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-linux-arm64.AppImage) · [DEB](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/Kangaroo-4.0.0-linux-arm64.deb) |

[版本说明](https://github.com/Jowisdom/Kangaroo/releases/tag/v4.0.0) · [SHA-256 校验文件](https://github.com/Jowisdom/Kangaroo/releases/download/v4.0.0/SHA256SUMS.txt) · [历史版本](https://github.com/Jowisdom/Kangaroo/releases)

macOS 安装包未经开发者签名和公证，Windows 安装包未签名，系统可能提示无法验证发布者。Linux 的 AppImage 需要执行权限，Debian 和 Ubuntu 用户也可以直接安装 DEB 包。

## Quick start

当前源码版本为 **4.0.0**。安装 Node.js 和 npm 后，在项目根目录运行以下命令。使用源码 ZIP 时，先解压再进入目录，跳过前两行。

```sh
git clone https://github.com/Jowisdom/Kangaroo.git
cd Kangaroo
npm ci
npx electron-builder install-app-deps
npm start
```

运行 `npm test` 检查项目。打包命令为 `npm run dist:mac`、`npm run dist:win` 或 `npm run dist:linux`，产物保存在 `dist/`。

## Data model / 数据模型

Each `.kangaroo` bundle owns its document metadata, Tiptap JSON, Markdown projection, and attachments. The workspace SQLite database is a local, rebuildable search and todo index.

每个 `.kangaroo` Bundle 自包含文档元数据、Tiptap JSON、Markdown 投影和附件；工作区 SQLite 仅作为本地可重建的搜索与待办索引。

在 Ubuntu 的“文件”应用中，右键点击 `.kangaroo` 文档文件夹，选择“用 Kangaroo 打开”。安装或升级后如未出现菜单，请退出并重新打开“文件”应用（或注销后重新登录）。

See [docs/data-model.md](./docs/data-model.md) for the commit, migration, and recovery rules.

## Search / 搜索

Workspace search uses the rebuildable SQLite index and supports Chinese text, full
pinyin, pinyin initials, mixed Chinese/pinyin queries, and limited typo tolerance.
The active document is searched from its live editor state, so unsaved edits are
included immediately.

工作区搜索使用可重建的 SQLite 索引，支持中文、全拼、拼音首字母、中英/拼音混输及有限的拼写容错；当前文档则直接搜索编辑器实时状态，因此未保存的修改也能立即被检索。

See [docs/search.md](./docs/search.md) for indexing, ranking, and fallback details.

## 日历与待办

打开工作空间后，点击左侧搜索按钮下方的日历按钮，进入日、周、月视图；右侧自动打开待办侧边栏，默认按日期显示今天的工作空间待办。按文档查看时显示当前文档的待办；按日期查看时显示整个工作空间的待办，并可点击“未完成、今天、逾期、未来 7 天、更晚、未安排、已完成”筛选。退出日历后恢复原来的待办视图。把右侧待办拖到全天区域或时间网格即可安排，拖动色块移动时间，拖动边缘调整起止日期或时间。点击色块可编辑日期、截止日期、颜色和提醒，或完成待办、打开原文、移除安排。工具栏可撤销最近一次安排。

“今天”同时显示当日未完成和已完成的待办，已完成的任务也会保留在“已完成”分类中。拖入或新建日历待办时会随机分配颜色，之后可在待办安排中手动调整。

日历待办单击不会打开设置，双击或右键可打开安排卡片。卡片中的“删除待办”和待办栏条目右侧的删除按钮会删除原文中的待办及其子待办；“移除安排”只清除日历时间，保留原待办。

在日历中点击“＋”、双击空白日期或拖选时间段可以新建待办。新建待办默认保存在开始日期对应的 `Dairy` 日记中；改变开始日期时，待办随之移动到新日记，子待办一并保留。已有普通笔记中的待办在日历上安排后仍留在原笔记。日程保存在富文档中，不显示在正文的 Markdown 投影里。

提醒中心支持查看、稍后十分钟提醒和关闭提醒。全天任务以开始日 09:00 计算提醒；启动后会检查错过的提醒。打开日历工具栏的“后台”后，关闭窗口会让应用留在系统托盘，托盘菜单可重新打开或完全退出；应用完全退出或电脑关闭期间不会弹出通知，重新启动后会检查错过的提醒。

## Tables / 表格

工具栏中的表格按钮支持网格选择（最多 8 × 8）或自定义大小（最多 100 行、30 列，行数包含表头）。插入后，第一行作为表头；在单元格内点击表格按钮或右键，可以增删行列、设置当前列的对齐方式或删除整张表格，每次菜单操作都可独立撤销。

`Tab` / `Shift + Tab` 切换单元格，最后一格按 `Tab` 自动新增一行，`Enter` 在单元格内换行。宽表支持独立横向滚动。表格随文档自动保存，同时生成 Markdown 表格；单元格换行使用 `<br>`，竖线会转义。可直接粘贴完整的 Markdown 表格；普通文本继续按纯文本粘贴。

拖动列之间的分隔线可调整相邻两列，整张表格的宽度保持不变；拖动最右侧边框可按比例调整整表宽度，两者使用相同的边框高亮和左右拖动光标，每列最小 60 px。拖动时显示尺寸，按 `Esc` 取消，松开后可一步撤销。行高随内容自动增长。

在表格菜单的“尺寸与布局”中，可精确输入当前列宽、平均分配列宽、适应正文宽度或恢复默认布局。手动调整后使用固定宽度；“适应正文宽度”保留列宽比例并随窗口变化，“恢复默认布局”恢复自动等宽。尺寸保存在 `.kangaroo` 的 `document.json` 中，预览和 HTML 导出保留尺寸；单独的 Markdown 文件仅保留内容和对齐方式。

Run `npm run test:table-ui` for the Electron table interaction checks, including both editor implementations and the full application toolbar, undo/redo, preview and live search.

## TextBundle 导入

打开外部 `.textbundle` 时，Kangaroo 会在同一目录创建独立的 `.kangaroo` 文档，复制并校验资源，转换图片、附件及正文引用，然后打开新文档。原 TextBundle 保持不变。再次打开相同来源时复用已导入的文档；如果来源内容发生变化，可选择打开已有文档或重新导入。原目录无法写入时可以选择其他保存位置。源文件包含符号链接或文档引用的资源缺失时，导入会停止并提示，避免生成不完整文档。

## 文字颜色

使用工具栏的 A 图标给选中文字设置颜色，或使用荧光笔图标添加高亮；也可在光标处选择后继续输入。菜单中可以分别恢复默认文字颜色或清除高亮。待办侧边栏按文字片段同步颜色和高亮，包括工作空间中未打开的文档。格式存储在富文档中，Markdown 投影使用 HTML 标记表达，其他 Markdown 软件的显示取决于其 HTML 支持情况。

## PDF 导出

通过“文件 → 导出 → 导出为 PDF”或标签页右键菜单导出当前文档。PDF 使用 A4 分页，包含正文、表格、图片和公式；附件以文字提示显示，不会嵌入 PDF。导出使用当前编辑内容，无需先保存文档。

## 编辑工具栏

编辑区右侧工具栏按历史、段落、样式、插入分组，行内公式、行间公式、代码块和日期也直接显示在工具栏中。段落格式图标打开正文和 H1–H6 菜单，当前格式显示在悬停提示及菜单选中项中；颜色和高亮按钮显示当前颜色。链接按钮支持选中文字后创建链接，也支持在光标处插入。

工具栏可以用 Tab、上下方向键、Home/End 访问；弹层支持方向键、Esc 和点击外部关闭。键盘取消返回触发按钮，鼠标取消返回原编辑选区。小窗口下工具栏可以滚动，弹层会避让窗口边界。工具栏与弹层沿用当前主题的背景、图标和强调色。

运行 `npm run test:toolbar-ui` 检查选区、格式与状态同步、插入、撤销重做、输入法组合输入、弹层、深浅主题及缩放，并输出实际界面截图。

## 附件副本

编辑区卡片和附件侧边栏的“创建副本”都将文件保存到当前文档的 `attachments` 目录，并自动避开重名。编辑区会在原卡片后插入新卡片；侧边栏只创建文件，副本显示在未引用附件区域。文件复制及正文引用可以一起撤销、重做。

复制失败时会清理不完整的副本，保留复制期间输入的文字。复制中的重复操作会被阻止；包含符号链接的文件夹会明确报错，避免产生缺少内容的副本。

运行 `npm run test:attachment-duplicate-ui` 验证两个入口、并发重名、失败回滚、中文文件名、文件夹、普通附件/PDF/视频卡片、撤销重做及文档切换保护。
