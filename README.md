# Trajectory Desk

Trajectory Desk 是 Windows x64 上的离线会话库，支持 DSH、Claude Code、Codex、Pi 和 Antigravity。打开一条对话即可查看时间轴、消息、工具调用和原始记录。

## 安装与使用

从 [GitHub Releases](https://github.com/impecme/Trajectory-Desk/releases/latest) 下载 Windows x64 安装包，运行后双击桌面「Trajectory Desk」。安装包面向当前用户，使用 Microsoft Edge WebView2；缺少该组件时，安装程序会联网下载。会话导入、浏览和 HTML 导出均可离线使用。

- 启动时，主窗口按鼠标所在显示器的宽高比打开，并在扣除任务栏的可用区域居中。打开后可以自由调整窗口大小。
- 拖动侧边栏右缘可以连续调宽或调窄，拖到最窄的 64 像素就会收起。窄栏保留 Harness 图标、对话开头和两个导入图标。向右拖动可直接拉宽，点击顶部工具栏最左边的按钮可恢复上次的展开宽度。
- 侧边栏按 DSH、Claude Code、Codex、Pi 和 Antigravity 分组，点击 Harness 图标或名称可以折叠或展开对应的对话。软件会记住侧边栏宽度、宽窄模式和各组的折叠状态。
- 窗口顶部只有一行工具栏。左侧的「codex for TjD」打开模型与轨迹设置。拖动中间的空白处可移动窗口，双击可最大化或还原。右侧依次是主题切换、最小化、最大化或还原、关闭。
- 在左侧栏底部点击「从文件导入」，或直接拖入原生日志、DSH ZIP、旧版分享 HTML。在侧边栏按标题搜索，通过对话旁的「···」重命名、置顶或删除。置顶的对话优先排列，删除只移除库中的副本。
- 打开「轨迹」或「对话」页，阅读区左缘会按顺序列出每轮的编号。点编号直接跳转，悬停展开轮次标题和状态，移开后收回。独立分享 HTML 也提供这列编号。DSH 子会话和分支可在阅读页签右侧切换，来源文件名在「会话信息」里。
- 「时间概览」默认跳过所有空档，展开空档摘要可查看每段的原始位置和时长。切换到「完整时间」可按实际经过时间查看。
- Claude Code 对话中的 `/goal` 显示为带参数的提问，`/model` 和命令回显可点开查看。任务通知和目标自动续跑按执行轮次排列，中断与服务错误显示为状态行。点击状态或工具卡片可查看对应的原始记录。
- 顶部同时显示「记录跨度」和「运行时长」。运行时长按当前会话或分支的轮次计时，并行区间合并，轮次间的空档单独排除。只有消息时间戳时显示估算值，只有部分执行记录时显示可确认的时长。「会话信息」提供毫秒数和计时依据。
- 再次导入同一会话时，完整前缀会更新原条目，重复和旧版本保留现有记录。内容有分歧时可另存副本。重新导入会保留自定义标题和置顶状态。
- 在左侧栏底部点击「从 Harness 导入」。点击 Harness 名称展开或收起该组，按项目或标题搜索后选中一条对话导入。DSH 主会话所附的子代理也可以在阅读页切换。
- Antigravity 会列出本机 App、IDE 和 CLI 已生成非空 JSONL 轨迹的会话。导入时优先读取 `brain/<会话 ID>/.system_generated/logs/transcript_full.jsonl`，也可直接拖入这份文件或包含该目录的 ZIP。只有 `transcript.jsonl` 时，阅读器会提示日志中标记为截短的步骤。目录中仅有内部数据库或空日志的对话暂时无法导入。[Antigravity 日志说明](https://antigravity.google/docs/hooks)
- 从另一台电脑带来分支时，把原始分支日志拖入桌面版。对话已经包含继承记录时可以直接保存。引用外部历史时，软件会查找本机对应的父日志；如果还缺文件，点击该条导入结果中的「补选父日志」，可一次选择父日志和更早的祖先文件。用这个按钮选的文件只补全当前对话。请尽量保留日志原始文件名，尤其是 Codex 轮换后的分段。
- 分支会按 Harness 记录的消息引用或分叉位置恢复。父对话在分叉后继续写入的消息不计入该分支。源文件缺失关键分叉位置或分叉后的记录时，按提示从来源电脑取完整分支。也可以在来源电脑导入完毕后使用「保存完整会话」导出离线 HTML，换电脑只需导入这一个文件。
- 库中保存的是导入时的快照。对话仍在继续时，稍后再选择同一条导入即可更新。日志内嵌的生成图片也随快照保存。
- 用「导出 → 从当前位置打开」生成包含选中事件的独立 HTML。两种 HTML 导出都可以在浏览器中离线阅读，支持搜索、轮次跳转及内嵌子会话或分支切换。添加、删除对话须在会话库中操作。「保存完整会话」生成默认阅读位置的 HTML，「导出当前会话 JSONL」保存当前主会话或所选子会话的原文。
- 从以前的浏览器版迁移时，在原浏览器中逐条导出 HTML，再将这些文件一起拖入桌面版。需要带上阅读位置时选用「从当前位置打开」。

本地 SQLite 会话库位于 `%LOCALAPPDATA%\io.harness.trajectoryviewer\library.sqlite3`。原位升级后，会话、自定义标题、置顶和阅读位置沿用同一数据库。

## codex for TjD 侧边聊天

打开一条已保存的会话，在正文的消息或工具事件上点右键，可以引用该事件、所在轮次或整个会话。点击正文右上角的「聊天」也可以打开侧聊。输入框旁的引用按钮和 `@` 支持跨会话选择。比如同时引用两次失败的工具调用，问「两次失败的原因有什么不同？请引用输出中的依据」。点击已发送问题下的引用可回到原文。

默认情况下，模型首先收到问题和证据目录，按片段 ID 请求所需材料。发送前打开预览可检查首条提示、候选片段和附带的历史问答。Codex 和兼容 API 使用 `read_trace` 工具，本地文本 CLI 通过片段 ID 取证。Antigravity 桌面端使用自己的文件阅读工具。新版将包括 `R1.index1.txt` 在内的引用放在对应的 Antigravity 项目中，在旧侧聊直接重发问题即可使用新路径。

输入框下的「权限」选择当前侧聊、当前服务的执行档位，新侧聊默认选该服务支持的最高档。Codex 使用「完全访问」，Claude Code 使用 Bypass Permissions，Pi 使用全部原生工具，DSH 使用 danger-full-access，Antigravity CLI 使用 Always Proceed。切换到只读后，本轮附加的文件也按只读处理。OpenAI 兼容 API 可在 TjD 提供的「指定文件读写」与「只读」间切换，服务须支持工具调用。点击「文件」或在问题中用双引号写出完整路径可指定输入和输出。宿主和操作系统仍决定哪些资源可用。

侧聊历史随所属轨迹保存在本机 SQLite 库。Codex 使用 App Server 临时线程，在新请求中恢复当前侧聊的问答，TjD 不向 Codex 桌面端注册项目或聊天。Claude Code 和 Pi 以无会话持久化方式运行。切换服务时，本轮会向所选服务提供当前侧聊的历史。发送预览可查看随请求提交的内容。

每条回答底部有「复制」和「分支」。复制会保留 Markdown 原文。分支会复制到选中回答为止的问答和引用，并在同一轨迹下新建独立侧聊。点击聊天区右上角的历史按钮，可打开、重命名或删除侧聊。删除最后一条后会得到一条空白侧聊。

使用 `read_trace` 按需取证时，每轮可读取 192 KiB 的片段正文。重复请求同一片段只返回已读提示。超出剩余额度时，模型可根据已经取得的证据作答，回答下方可展开查看哪些片段未能读取。下一次提问有独立的读取额度。

通过 TjD 文件工具传输时，每轮最多读取 512 KiB，单次写入最多 1 MiB。原生 Harness 文件工具遵循各自的限制。文件已被其他程序修改时，TjD 文件工具会报告冲突；写入完成后连接中断时，侧聊会列出已经写入的路径。

工具栏的「codex for TjD」在会话库和阅读页都能打开设置。

- **Antigravity 桌面端**使用本机 App 的登录和模型。在「模型连接」选择「Antigravity 桌面端」，勾选允许创建可见聊天，点「启用桌面连接」并保存。「桌面联动」会在 Antigravity 中产生可见对话，默认关闭。此连接的权限选项为 Turbo 和 Default，项目有其他档位的请求正在进行时，先收取该请求再切换。首次提问时，TjD 按桌面版 2.34.0 的本地项目配置格式注册项目，通过官方 Sidecar 接口新建或续接对话。App 运行时会接收问题，回复会收回到发问的侧聊。重开 TjD 后，打开来源轨迹的侧聊会恢复等待中的请求。[Google 的桌面 Sidecar 说明](https://antigravity.google/docs/sidecars/#agentapi)
- **Antigravity 桌面端的模型**可以在「模型连接」或侧聊输入框旁的服务按钮中选择。可沿用桌面默认值、选 Pro 等档位、选具体模型，或填写模型 ID。TjD 在这条侧聊第一次交给 Antigravity 时传入选择。之后追问沿用已建立的桌面对话，在 TjD 新建侧聊即可用另一个模型。预设的可用性取决于桌面账户，指定的 ID 不可用时桌面端可能回退至 Flash。[Google 的模型说明](https://antigravity.google/docs/models/)
- **其他模型连接**支持 Codex、Claude Code、DSH、Pi、Antigravity CLI 和 OpenAI 兼容 API。设置页可读取模型目录、自定义模型 ID，并在服务提供时选择推理强度。侧聊输入框旁也可以切换服务和模型。Windows 优先使用 Codex 桌面端自带的运行时和现有登录。DSH 从启动环境读取 `DEEPSEEK_API_KEY`。单独选择「Antigravity CLI」时需要安装 `agy`。
- **API** 支持 HTTPS 或本地回环地址，可以用「获取模型」读取服务的模型目录，或直接填写模型 ID。API Key 仅在本次运行期间使用。
- **轨迹与提示**可以选择逐轮摘要或消息明细，控制工具输入和输出的摘录，或设置自定义分析指令。多个引用重叠的事件只计一次。「自动」在按需模式中提供轮次目录和明细，在随问题发送的模式中会在超长时切换到逐轮摘要。

## 构建

使用 Windows x64、Node.js 22.13 或更新版本、Rust stable MSVC、Visual Studio C++ 桌面生成工具和 Windows SDK。运行与调试还需要 WebView2。详见 [Tauri 环境说明](https://v2.tauri.app/start/prerequisites/)。

安装依赖后可启动开发窗口或构建 Windows 安装包。

```powershell
npm ci
npm run dev
npm run build
```

`npm run build` 生成适用于当前用户的未签名 NSIS 安装包，并将它复制到 `release` 目录。版本号由 `package.json`、Tauri 配置和 Cargo 清单共同维护。

## 版本与问题反馈

0.7.5 的发布页提供 Windows x64 安装包、对应版本的源码包和 `SHA256SUMS.txt`。下载后，在下载目录运行以下命令，将结果与清单中同名文件的 SHA-256 对照。[0.7.5 发布说明与附件](https://github.com/impecme/Trajectory-Desk/releases/tag/v0.7.5)

```powershell
Get-FileHash .\Trajectory-Desk-0.7.5-x64-setup.exe -Algorithm SHA256
```

本机交付新版时，使用新安装包原位升级，再核对桌面「Trajectory Desk」快捷方式指向的程序版本与本次发布版本一致。

报告导入或显示问题时，请注明 Trajectory Desk 版本、Harness 名称、导入方式、预期结果和实际结果。需要示例时，只附能复现问题的脱敏日志片段。功能建议也可以提交到 [GitHub Issues](https://github.com/impecme/Trajectory-Desk/issues)。

## 源码与验证

`web/viewer.html` 包含五种日志的解析、合并和离线阅读器，也是导出分享的模板。桌面构建将侧栏、样式和本地存储适配加入窗口。Rust 管理 SQLite 事务和原生保存对话框。

```powershell
npm test
cargo test --manifest-path src-tauri/Cargo.toml
npm run build
npm run test:desktop
```

浏览器用例直接打开 HTML。桌面用例启动真正的 WebView2 应用，使用临时会话库和浏览器配置，测试完关闭。桌面测试默认使用构建产物，可用 `TRAJECTORY_APP_EXE` 指向已安装的应用。要验证实际升级，须同时设置已安装旧版的 `TRAJECTORY_APP_EXE` 和新版的 `TRAJECTORY_UPGRADE_INSTALLER`。测试会核对注册表登记的程序路径，关闭窗口，运行安装包，然后验证版本号变化及会话库内容。

浏览器和桌面回归用例使用仓库中的模拟轨迹，覆盖更新合并、分支、压缩后的工具返回、阅读书签和离线分享。

## 许可证与第三方署名

Trajectory Desk 的原创代码和文档采用 MIT 许可证，版权署名为 `Copyright (c) 2026 impecme`。你可以使用、修改和分发这些内容，也可以商用。分发软件副本或其中的实质性部分时，请保留版权声明和许可声明。[MIT 许可证全文](LICENSE)

随源码分发的第三方组件保留各自的版权与许可。

| 组件 | 用途 | 版权与许可 |
| --- | --- | --- |
| openclaw 的 Session Viewer | 离线阅读器的基础 | © 2026 openclaw · [MIT 声明](web/viewer.html#L10-L32) |
| fzstd | 读取 Zstandard 压缩日志 | © 2020 Arjun Barrett · [MIT 声明](web/viewer.html#L33-L54) |
| Tauri NSIS 模板 | 生成 Windows 安装程序 | © 2017–至今 Tauri Apps Contributors · [MIT 声明](src-tauri/windows/TAURI-LICENSE-MIT) |

阅读器中的品牌图标用于标识会话来源。品牌名称和标志归各自权利人所有。[DeepSeek](https://github.com/deepseek-ai/awesome-deepseek-integration/tree/main/docs/_logo%20svg) · [Claude](https://claude.com/icon.svg) · [OpenAI](https://openai.com/brand/) · [Pi](https://pi.dev/logo-auto.svg) · [Antigravity](https://antigravity.google/favicon.svg)
