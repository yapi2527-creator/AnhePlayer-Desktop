# PROJECT_RULES.md

> 记录本项目**长期有效、可复用**的经验、踩坑、约束与关键决策。
> 只记录值得长期记住的内容；一次性需求与临时方案不入册。

---

## 一、性能与内存

### 1.1 WebView 内存分析必须按进程分解实测，禁止凭直觉优化

**触发信号**：有人反馈「空载内存占用高」「内存能不能优化」。

**根因/约束**：WebView/Chromium 是多进程架构。不同进程的内存成因和优化手段完全不同，凭直觉猜测几乎必然指向错误方向。

**正确做法**：先分解，再决策。

```powershell
$perf = @{}
Get-CimInstance Win32_PerfRawData_PerfProc_Process | ForEach-Object { $perf[[int]$_.IDProcess] = $_.WorkingSetPrivate }
Get-CimInstance Win32_Process | Where-Object { $_.Name -like '*anhe*' } | ForEach-Object {
  $cl = [string]$_.CommandLine; $t = 'browser'
  if ($cl -match '--type=([a-zA-Z-]+)') { $t = $Matches[1] }
  if ($cl -match '--utility-sub-type=([a-zA-Z0-9._]+)') { $t = $t + ':' + ($Matches[1] -replace '\.mojom\..*','') }
  New-Object PSObject -Property @{ Role = $t; MB = [math]::Round($perf[[int]$_.ProcessId]/1MB,1) }
} | Sort-Object MB -Descending | Format-Table -AutoSize
```

**验证方式**：各进程 `WorkingSetPrivate` 之和应约等于任务管理器显示的数字（实测 240.8MB vs 244.5MB，吻合）。
注意 `WorkingSet64` 含共享内存，会虚高 2~3 倍（实测总和 737MB），**不要用它下结论**。

**适用范围**：WebView 内存问题。

---

### 1.2 GPU 进程内存高不等于代码有问题 —— 先做同机横向对比

**触发信号**：GPU 进程占了总内存的一半，第一反应是「GPU 有问题」。

**根因/约束**：GPU 进程内存里有很大一块是显卡驱动（ANGLE/D3D11）的固定开销，**与应用代码无关**。在集显机器上尤其明显：没有独立显存，纹理全部从系统内存分配，本该进 VRAM 的开销会直接计入进程内存。

**正确做法**：在**同一台机器**上对比其他 Chromium 应用的 GPU 进程，再判断是否异常。

实测基线（AMD Radeon 核显，1920×1080）：

| 应用           | GPU 进程专用内存 |
| -------------- | ---------------- |
| Chrome         | 251 MB           |
| VS Code        | 225 MB           |
| QQ             | 115 MB           |
| **AnhePlayer** | **103~128 MB**   |
| Edge WebView2  | 79 MB            |

结论：本项目 GPU 进程处于正常偏低水平，**不要把精力投在「压缩 GPU 进程」这个方向**。但这不代表 GPU 里没有可优化项 —— 见 1.3。

**适用范围**：Chromium/WebView 应用的 GPU 内存判断。

---

### 1.3 常驻的 backdrop-filter 是 GPU 内存最大的单点浪费

**触发信号**：全局常驻 UI（侧边栏、播放栏、顶栏）上写了 `backdrop-filter: blur(...)`。

**根因/约束**：`backdrop-filter` 会强制创建 GPU 合成层，并为背景采样保存额外纹理。元素越大、越常驻，代价越高。**当背景色不透明度 ≥ 0.9 时，模糊在视觉上几乎不可见，但 GPU 开销是全额的。**

**正确做法**：

- 不透明度 ≥ 0.9 的背景上不要叠 `backdrop-filter`，直接删除，视觉无损。
- 全宽/全屏的常驻元素优先排查。
- `global.scss` 的 `:root.no-blur` 降级由 `customize.reduceBlur` 驱动，默认关闭；主窗口与歌词／迷你模式窗口实时同步。后续降低毛玻璃开销继续复用这一入口，标准与 WebKit 前缀的 `backdrop-filter` 都需移除，不另起一套性能模式。

**验证方式**：实测删除 `PlayerBar` 中 `background-color: rgba(25,25,25,0.9)` 上叠加的 `blur(40px)`（一条横跨窗口的常驻伪元素层），GPU 进程 **102.7 MB → 70.3 MB，省约 32 MB**。这是本项目单点收益最大的一处改动，成本只有删 1 行 CSS。

**适用范围**：所有全局常驻 UI 样式。

---

### 1.4 触碰 navigator.mediaDevices 会拉起常驻的 VideoCaptureService 进程

**触发信号**：纯音频应用的进程列表里出现 `utility:video_capture`。

**根因/约束**：Chromium 的 `mediaDevices` 会同时枚举**视频**设备，只要访问它（包括仅 `addEventListener('devicechange')`），就会拉起独立的 VideoCaptureService 进程并常驻至退出。播放器根本不需要视频采集能力。

**正确做法**：懒挂载。仅当用户确实配置了非默认音频输出设备时才注册 `devicechange` 监听 —— 该监听内部本就以 `deviceId === 'default'` 直接 return，懒挂载与原行为完全等价。设置页里的 `enumerateDevices()` 是用户主动行为，可以接受。

**验证方式**：实测进程数 7 → 6，省约 8.5 MB；配置中无 `playMusic.audioOutputDevice` 时 `video_capture` 不再出现。

**适用范围**：所有涉及音频输出设备选择的代码。

---

### 1.5 独立进程有固定成本，不要为轻量任务拆进程

**触发信号**：为了「崩溃隔离」而为逻辑很简单的模块创建独立进程。

**根因/约束**：每个独立进程都有运行时与 V8 堆基线。旧实现中 `requestForwarder` worker 只有 **28KB 代码，却占 16.1 MB**；该数值仅作历史参考。

**正确做法**：纯异步流式 I/O（如 HTTP 转发）通常不需要仅为避免阻塞而额外拆进程，应按当前运行时模型选择任务边界。

**合并后必须补的兜底**（否则未捕获异常会拖垮整个应用，这是失去崩溃隔离的真实代价）：

- `server.on('clientError')` → `socket.destroy()`
- `res.on('error')`（客户端提前断开）
- `targetRes.on('error')`（上游流中断）→ `clientRes.destroy()`
- `dispose()` 用 `closeAllConnections()`，音频是长连接，不能等它自然结束

**验证方式**：实测进程数减 1，`browser(main)` 仅 +2.8 MB，净省约 13 MB。

**适用范围**：独立进程的引入决策。

---

### 1.6 实测基线（AMD Radeon 核显 + 1920×1080，空载=已加载一首歌不操作）

上述 1.3 / 1.4 / 1.5 三项全部实施后的实测对比，**供未来重做时参考**：

| 进程                            | 优化前                | 优化后                | 变化      |
| ------------------------------- | --------------------- | --------------------- | --------- |
| gpu-process                     | 102.7                 | 70.3                  | **−32.4** |
| browser(main)                   | 35.7                  | 38.5                  | +2.8      |
| renderer                        | 36.1                  | 33.8                  | −2.3      |
| utility:node (requestForwarder) | 15.8                  | —                     | **−15.8** |
| utility:video_capture           | 8.5                   | —                     | **−8.5**  |
| utility:network                 | 6.8                   | 6.8                   | 0         |
| utility:audio                   | 5.4                   | 5.5                   | +0.1      |
| **合计**                        | **211.0 MB / 7 进程** | **154.9 MB / 5 进程** | **−27%**  |

注意 GPU 进程内存有波动（同一版本实测到过 102.7 与 128.8），对比时应多次测量取稳定值。

---

## 二、构建与打包

### 2.1 Vite renderer 的动态 import 与 chunk 行为

**触发信号**：把重依赖改成 `import()` 后，bundle 体积没变小。

**当前约束**：桌面端已统一使用 Tauri + Vite。renderer 的 chunk 拆分由 `vite.config.ts` 中的 Rollup/Vite 配置决定。

**正确做法**：即便不拆包，动态 import 仍有价值 —— 模块顶层代码不会在启动时执行，V8 不必立即编译。实测 `hls.js`（540KB，占 main_window 19%，但仅播放 HLS 时才用）改为动态 import 后，renderer 仍降约 2 MB。

**适用范围**：所有「体积大但低频使用」的渲染层依赖。

---

### 2.2 pnpm 版本与 engines 冲突时的构建绕过

**触发信号**：`pnpm package` 报 `ERR_PNPM_UNSUPPORTED_ENGINE`。

**根因/约束**：pnpm 执行脚本时可能先做依赖状态检查；当包管理器版本与现有 `node_modules` 不匹配时，检查可能要求重装依赖或在非交互环境失败。

**正确做法**：使用与 lockfile 和现有依赖目录匹配的 pnpm 版本；只需验证单个工具时，可直接运行 `node_modules` 中对应的 CLI，避免意外重装依赖。

---

### 2.3 Vite 构建必须定义编译期全局常量

**触发信号**：Tauri 版安装后白屏，控制台报 `ReferenceError: __DEV__ is not defined`，且没有任何 React 错误浮层（1.0.19 之前版本的根因）。

**根因/约束**：源码使用编译期常量 `__DEV__`。Vite 构建必须通过 `define` 替换，否则模块顶层求值会抛 ReferenceError 并导致白屏。

**正确做法**：

1. `vite.config.ts` 设置 `define: { __DEV__: JSON.stringify(mode !== 'production') }`（dev server 为 true，build 为 false）。
2. 三个 Vite 入口 HTML（`mainWindow.html` / `lyricWindow.html` / `minimodeWindow.html`）内联「启动早期兜底」脚本：在 `<head>` 中最先注册 `error` / `unhandledrejection` 监听，仅当 `#root` 仍为空时显示错误堆栈，React 挂载成功后自动移除。
3. 新增编译期全局常量时，确保 Vite `define` 配置和源码用法保持一致。

**验证方式**：`vite build` 后 `rg "__DEV__" dist/assets/*.js` 应为零匹配。

**适用范围**：本项目所有 Vite 构建期全局常量。

---

### 2.4 Tauri（WebView2）发布版白屏的远程调试定位法

**触发信号**：已安装的 Tauri 应用白屏，日志目录无输出（启动早期即崩溃，logger 还没跑起来）。

**根因/约束**：发布版无 DevTools 入口，白屏时看不到任何控制台信息，只能靠猜。

**正确做法**：

1. 启动应用前设置环境变量附加远程调试参数：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333 --remote-allow-origins=*'`。
2. 访问 `http://localhost:9333/json/list` 拿页面 target，用 CDP（`Runtime.enable` + `Log.enable` + `Page.reload`）抓取完整加载过程的控制台与未捕获异常堆栈。
3. 避开本机 Chrome 占用的 9222 等端口（Chrome 占 IPv4 时 WebView2 会退到 `[::1]` 监听，容易误判为"端口无响应"）。
4. 端到端验证修复产物（无需重新打包）：启动 Vite dev/preview 后，用 CDP `Page.navigate` 把窗口导航到对应地址，即可在真实 WebView2 中运行当前前端代码。注意此时页面属于 remote origin，Tauri ACL 可能拒绝 `fs_*`、`show_item_in_folder` 等自定义命令；部分桥接会把拒绝静默降级为 `false` 或空数据。remote origin 只用于纯前端交互验证，系统命令与持久化链路必须切回 `tauri.localhost` 或使用 CI 构建的新产物验证。

**验证方式**：CDP 抓到 `[TauriBridge]` 日志序列与具体异常堆栈即定位成功；导航法能直接看到 UI 是否渲染（`#root` 子节点数）。

**自动化实测补充（2026-10-18）**：

1. CDP 驱动长流程（下载、轮询等）时，**页面内 `setTimeout` 在后台窗口会被 Chromium 节流**（约 1 分钟/跳），单条长表达式必然拖死；正确架构是「页面一步操作立即返回 + Node 侧轮询」（Node timer 不节流）。启动调试实例可加 `--disable-background-timer-throttling` 参数。
2. 插件搜索桥 `callPluginMethod({ method: 'search', args: [kw, page, type] })` 的 type 必须用 UI 的 `SearchMediaType`（`music`/`album`/`artist`/`sheet`），传洛雪规范的 `song` 会命中 searcher 空分支，**静默返回空数组**而非报错。
3. **remote origin 页面下 `fs_*` 系列自定义命令会被 ACL 直接拒绝**（报 `Command fs_read_file not allowed by ACL`），JsonFileStore 等容错层会静默降级为空数据——远程调试时「数据全空」优先怀疑 ACL 而非代码或路径（globalContext.appPath 等值本身正常）；数据类验证请在 tauri.localhost 页面进行，纯前端播放链路不受影响。
4. **命令行/CDP 实验里传 Windows 路径禁止手打反斜杠**：bash→JSON→JS 多层转义会把 `\\` 降级为 `\`，而 JS 非法转义序列（如 `\椒`）会静默丢弃反斜杠，产生 `E:椒盐音乐` 这类无效路径（报 os error 3 / 判定不存在），排查时极易误判为「盘符/权限问题」。正确做法：用 `String.fromCharCode(92)` 拼反斜杠，或直接从数据源（JSON 数据）取路径。

**适用范围**：所有 Tauri v2（WebView2）发布版的问题定位。

---

### 2.5 本机无 MSVC 工具链，Tauri 本地构建走 CI

**触发信号**：本地 `tauri build` 在链接阶段报 `link: extra operand '....rcgu.o'`。

**根因/约束**：本机未安装 Visual Studio / MSVC（`C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe` 不存在），rustup 只有 `x86_64-pc-windows-msvc` 工具链；且从 Git Bash 调起 cargo 时，rustc 会把 Git 自带的 GNU `link.exe`（coreutils 硬链接工具）当作 MSVC 链接器调用，报 `extra operand`。

**正确做法**：本地只做前端产物验证（`vite build` / `vite preview` + 2.7 的远程调试法）；完整 Tauri 安装包统一由 GitHub Actions（push v\* 标签触发 `tauri-build.yml`）构建，不要为本地构建硬装 VS。

**适用范围**：本项目所有本地构建/验证决策。

---

### 2.6 发版必须同步 release/version.json（应用内“更新公告”数据源）

**触发信号**：新版本已发布，但应用内「检查更新」提示的仍是旧版本（如 v1.0.19 已发布、公告内容停留在 1.0.16/1.0.18）。

**根因/约束**：`release/version.json` 是发布说明的数据源。应用内更新改为读取正式 Release 的 `latest.json`，通过 Tauri updater 下载并验证安装包；不能再用 master 分支上的公告版本判断更新可安装，否则会在 CI 产物发布前误报新版本。

**正确做法**：

1. 发版前同步 `release/version.json` 与包版本；`changeLog` 同时生成 Release 说明及 `latest.json.notes`。公告中的 download 继续保留官网入口供旧版客户端使用；新版更新弹窗不再打开浏览器。
2. 发布构建必须配置 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，公钥保存在 `tauri.conf.json`。私钥及密码只保存在仓库外和 GitHub Actions Secrets，禁止写入仓库或日志，也不能随意轮换公钥，否则已安装版本无法验证后续更新。
3. 开启 `createUpdaterArtifacts`，先创建草稿 Release，上传并验证安装包、`.sig` 与 `latest.json` 后再公开。Windows 默认选择 NSIS，同时保留 MSI 的安装器类型映射；dispatch 只生成 artifact，不发版。
4. `check_app_update` / `download_app_update` / `install_app_update` 仅接受主窗口调用。更新地址由 Rust 固定，镜像只作为传输回退；禁止开放任意 URL/文件安装、跳过签名或将下载完成事件当作验签成功。
5. 首个包含 updater 的版本仍需用户按旧流程安装一次；之后的签名发布才支持应用内更新。真实安装验证需要新旧两个签名版本，不得把前端构建或模拟下载当作安装闭环。
6. macOS 签名构建必须显式指定 `app,dmg` 两种目标：`.dmg` 供手动安装，`app` 才生成 `.app.tar.gz` 更新包。收集产物时缺更新包或 `.sig` 立即失败，不能只依赖打包命令的退出码。

**验证方式**：标签与各版本配置一致；正式 Release 含 `latest.json`、匹配平台安装包和签名；从旧安装版实测下载、验签、安装重启及用户数据保留。

**适用范围**：所有正式发布流程。

- **镜像检查边界**：多镜像更新检查必须并行请求并取最高 semver；首个成功即返回会把镜像缓存旧版本当成最新，`Ok(None)` 也不能短路。已下载包只有与最新版本一致时才保留，否则丢弃并提示新版本。

---

### 2.7 Tauri 运行时版本必须从 tauri.conf.json 读取，发版前四处版本号同步

**触发信号**：应用已是最新版却弹「发现新版本」（2026-10-18 实测：应用自报 1.0.19，远端 version.json 已是 1.0.20）。

**根因/约束**：版本号有四个事实源：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`release/version.json`。发版时若漏改其中一个（本次漏 Cargo.toml），而运行时代码用 `env!("CARGO_PKG_VERSION")`（来自 Cargo.toml）自报版本，就会与安装包/远端不一致，更新检查误判为「有新版本」。

**正确做法**：

1. Rust 侧运行时版本一律取 `app.package_info().version`（源自 tauri.conf.json，与安装包对齐），不要用 `env!("CARGO_PKG_VERSION")` 作为对外展示版本。
2. 打标签前四处核对：`node -e` 读 package.json / release/version.json / tauri.conf.json，外加 grep Cargo.toml，必须全部等于目标版本。

**验证方式**：冒烟用例 app-version 回报目标版本号；四方核对命令输出一致。

**适用范围**：所有 Tauri 版发版与对外版本展示。

---

### 2.8 tauri-action 的 tagName 直接取 ref_name 会在 dispatch 构建误建同名标签与 Release

**触发信号**：`git push origin master` 报 `src refspec master matches more than one`；Releases 页出现以分支名（master）为名的 Release；远端多出 `refs/tags/master`。

**根因/约束**：workflow_dispatch 构建时 `github.ref_name` 是分支名；`tauri-action` 的 `tagName: ${{ github.ref_name }}` 会照单在远端创建同名 tag+Release，本地 IDE 自动 fetch 后出现同名 tag，与同名分支一起让短名 push 产生歧义。同类隐患：softprops 步骤 `|| 'v1.0.17'` 兜底，dispatch 勾选 release 会把新产物发到旧版本 Release（已一并移除，发版只由推标签触发）。

**正确做法**：

1. `tagName`/`releaseName` 仅标签构建传值：`${{ startsWith(github.ref, 'refs/tags/') && github.ref_name || '' }}`；发布两步的条件也只看 `startsWith(github.ref, 'refs/tags/v')`。
2. 已被同名 tag 干扰时：`gh release delete master --yes --cleanup-tag` + `git tag -d master`；推送一律用显式 refspec（`refs/heads/master:refs/heads/master`）兜底。

**验证方式**：dispatch 构建后 `gh release list` 与 `git ls-remote --tags` 无分支名条目；标签构建正常发布且含 NSIS/MSI 资产。

**适用范围**：本项目所有 CI 构建与发版流程。

---

### 2.9 本地转发代理必须回写 CORS 头，否则页面侧 fetch 静默失败

**触发信号**：Tauri 版经 forwarder（127.0.0.1 随机端口）的请求在页面侧失败，但用 curl 请求同一代理 URL 返回 200 正常。

**根因/约束**：页面 origin 为 `tauri.localhost`，访问 127.0.0.1 代理属跨源请求；tiny_http 默认响应不带 `Access-Control-Allow-Origin`，浏览器 fetch 直接拒绝读取响应体。curl 不做 CORS 检查，外部测试无法暴露此问题。

**正确做法**：代理的成功与错误响应统一附加 `Access-Control-Allow-Origin: *`；此类功能必须页面内实测（CDP），不能只靠 curl。

**验证方式**：冒烟用例 forwarder-proxy-fetch 在页面内 fetch 代理 URL 返回 200 与正文。

**适用范围**：所有自建本地 HTTP 代理/转发服务。

---

### 2.10 本地媒体播放必须走 asset 协议，且 asset URL 禁止进转发代理

**触发信号**：Tauri 版本地歌曲/已下载歌曲点击播放无声或立即失败。

**根因/约束**：

1. 本地插件返回的播放 URL 是 `http://asset.localhost/...`（WebView2 内部拦截域名，Tauri asset 协议）；转发代理的 `isProxyRequired` 只按协议判断（http/https 一律代理），asset URL 被包进 Rust 转发代理后，reqwest 无法解析 `asset.localhost`，返回 502 `upstream failed`，播放必败（同一 URL 页面直连 fetch 是 200）。
2. 已下载歌曲的 URL 曾走 `file:///`：WebView2 禁止从 http 页面加载 file 资源，audio 报 `MEDIA_ERR_SRC_NOT_SUPPORTED`（error code 4）。

**正确做法**：

1. `isProxyRequired` 显式排除 `asset.localhost`（hostname 判断），asset URL 一律直连。
2. 本地路径 → 播放 URL 统一用 `fsUtil.pathToAssetUrl`（`convertFileSrc(path, 'asset')`），禁止用 `file:///`。

**验证方式**：CDP 里 `new Audio(assetUrl)` 可 loadedmetadata；`fetch(proxyUrl(assetUrl))` 复现 502；播放后 `navigator.mediaSession.playbackState === 'playing'`。

**适用范围**：所有 Tauri/WebView2 下的本地媒体播放与代理判断。

---

### 2.11 测试用例禁止调用「以输入集合为准做删除」的 API（本地库误清事故）

**触发信号**：本地音乐库突然清空（local-music.json 变成空库），但磁盘文件完好。

**根因/约束**：冒烟用例曾调用 `syncScanFolders([临时目录])`——该 API 语义是「以传入的文件夹集合为准做 diff」：不在集合里的既有文件夹及其全部曲目会被移除。当用户曲库已配置扫描文件夹时，用临时目录调用它 = 清空用户全部本地曲目记录。

**正确做法**：

1. 测试/脚本只用命令级原语（`local_scan_dir` / `local_parse_meta`），禁止调用会做「集合 diff 删除」的高层 API。
2. 本地曲目 id = `hashPath(filePath)`（路径稳定哈希）：误清后重新 `syncScanFolders([原文件夹])` 即可恢复，且 **id 与恢复前一致**，歌单/收藏/最近播放的引用自动复原（实测 201 首全量恢复、抽样 id 一致）。

**验证方式**：恢复后 `getAllMusicItems()` 数量与抽样 id 与事故前一致。

**适用范围**：所有涉及用户数据的高层 API 的测试设计。

---

### 2.12 不重编译 Rust 时，当前前端必须在真实 WebView2 中用 CDP 验证

**触发信号**：需要验证右键菜单、键鼠事件、WebView2 默认行为或前端与 Tauri 系统命令的集成，但本机无法构建当前 Rust 宿主。

**根因/约束**：

1. 普通 Chrome 打开 Vite 页面只能证明 React 逻辑，不能证明 WebView2 的原生菜单、Tauri 注入和 ACL 行为。
2. 已安装应用可以作为真实 Tauri/WebView2 宿主，再通过 CDP 导航到 Vite dev/preview，运行工作区里的当前前端代码；但该页面属于 remote origin，`fs_*`、`show_item_in_folder` 等命令可能被 ACL 拒绝。部分桥接会捕获异常并返回 `false`/空数据，看起来像“命令没执行且没报错”。
3. WebView2 的用户数据目录仍被旧的 `msedgewebview2.exe` 占用时，带不同 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 重启应用会报 `HRESULT(0x8007139F)`（“组或资源的状态不是执行请求操作的正确状态”）。这不是前端或 Tauri 代码错误。
4. `Page.captureScreenshot` 只截网页表面，不足以单独证明系统级 Chromium 菜单没有出现；必须结合真实 CDP 输入和事件的 `defaultPrevented` 状态判断。

**正确做法**：

1. **启动当前前端**：优先直接运行现有本地 CLI（如 `./node_modules/.bin/vite --host 127.0.0.1 --port 5173`）。若 `pnpm` 因依赖状态检查尝试重装 optional package，不要反复重试安装；前端构建和 lint 同样可直接调用 `node_modules/.bin` 下的工具。
2. **干净重启调试宿主**：先从现有进程的 `ExecutablePath` 获取安装路径，不要假定安装盘符；关闭 `anhe-player.exe` 后，只清理命令行含 `com.anhe.player` 的残留 WebView2 进程，禁止杀掉系统中全部 `msedgewebview2.exe`：

    ```powershell
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
      Where-Object { $_.CommandLine -match 'com\.anhe\.player' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    ```

3. **启用 CDP 后启动应用**：

    ```bash
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333 --disable-background-timer-throttling" "/实际安装路径/anhe-player.exe"
    ```

    用 `http://127.0.0.1:9333/json` 确认存在 URL 含 `mainWindow` 的 page target，再通过 CDP `Page.navigate` 或 `Runtime.evaluate` 导航到 `http://127.0.0.1:5173/mainWindow.html`。

4. **测试数据只做内存注入**：若 remote origin 因 ACL 读不到本地曲库，可在进入页面前临时替换数据提供者（例如 `localMusic.getAllMusicItems`）返回一条 mock 曲目。禁止为了造数据调用 `syncScanFolders` 等会按输入集合做删除的高层 API，见 2.11。
5. **右键必须用真实 CDP 输入验证**：先在 `document` 冒泡阶段记录 `contextmenu` 的 `defaultPrevented`，再用 `Input.dispatchMouseEvent` 向歌曲行发送 `mousePressed`/`mouseReleased`，`button: 'right'`。不要只用 JS `dispatchEvent`，合成事件不会触发系统默认菜单。

    ```js
    window.__rightClickEvents = [];
    document.addEventListener('contextmenu', (event) => {
        window.__rightClickEvents.push({
            defaultPrevented: event.defaultPrevented,
            text: event.target?.textContent,
        });
    });
    ```

    验证时同时读取：
    - `window.__rightClickEvents.at(-1).defaultPrevented === true`；
    - `document.querySelectorAll('.context-menu').length === 1`；
    - `.context-menu__item-label` 包含预期菜单项；
    - `Page.captureScreenshot` 中只看到应用菜单。

    如果“应用菜单 + Chromium 调试菜单”同时出现，优先检查共享右键入口是否调用 `event.preventDefault()`；`stopPropagation()` 不能阻止浏览器默认菜单。菜单状态使用单一 atom 时，不要先绕去排查重复渲染或 Rust 命令。

6. **系统命令分层验证**：remote origin 下命令失败是 ACL 预期行为。纯系统层验证应先导航回 `http://tauri.localhost/mainWindow.html`，再通过 `window.__TAURI_INTERNALS__.invoke(...)` 调用命令；这一步验证的是已安装宿主中的 Rust 命令，不代表 remote origin 的当前前端已完成端到端集成。若必须验证“当前前端 + 当前 Rust + 用户数据”的完整链路，只能使用 CI 新构建产物或具备 MSVC 的本机 dev build，禁止为调试临时放宽生产 ACL。
7. **验证资源管理器定位结果**：不要只看命令返回 `true`，还要读取 Explorer 当前选中项：

    ```powershell
    $shell = New-Object -ComObject Shell.Application
    foreach ($window in @($shell.Windows())) {
      $selected = @($window.Document.SelectedItems()) | ForEach-Object { $_.Path }
      [pscustomobject]@{ LocationURL = $window.LocationURL; Selected = $selected }
    }
    ```

    `Selected` 必须等于目标文件的绝对路径。验证结束后关闭本次打开的 Explorer 窗口，并清理 Vite 进程、临时文件和测试页面。

**验证方式**：真实 WebView2 中由 CDP `Input.dispatchMouseEvent` 触发右键，事件记录为 `defaultPrevented: true`，页面恰有一个 `.context-menu`；系统命令从 `tauri.localhost` 返回成功，且 Explorer COM 读取到目标文件为当前选中项。

**适用范围**：所有无需重打包即可完成的前端交互验证，以及前端行为与 Tauri 系统能力需要分层排查的场景。

---

### 2.13 严格控制安装包体积，大体积改动须先慎重评估

**触发信号**：计划引入新的原生动态库、外部二进制、离线运行时、大体积静态资源或重型依赖。

**根因/约束**：桌面安装包体积直接影响下载、分发与自动更新耗时（当前 Windows NSIS 安装包基线约 `6.5 MB`）。

**正确做法**：涉及会显著增加包体积的功能或依赖前，必须先评估体积增量、按需懒加载/外部下载/轻量替代方案，并在实施前向主人说明体积影响与取舍。

**适用范围**：所有前后端依赖、原生模块与打包资源变更。

---

## 三、架构决策

### 3.1 桌面端统一使用 Tauri v2

**决策**：旧桌面运行时代码、依赖、原生模块和独立打包链路已移除；桌面端只维护 Tauri v2 + Rust 与 Vite/React 前端。

**保留能力**：LX Music 插件继续由前端 Web Worker 沙箱执行；文件、窗口、下载和系统集成能力由 Rust commands 与 Tauri plugins 提供。不要重新引入旧桌面运行时的主进程、preload 或独立打包链路。

---

### 3.2 语言支持：仅维护简体中文（zh-CN）

**触发信号**：新增或修改功能文案、i18n key 时，习惯性地尝试同步修改或补齐其他语言包。

**根因/约束**：本项目受众与开发维护均以简体中文为主，不需要花费精力适配或同步其他语言。

**正确做法**：

1. **本项目仅支持并维护简体中文（zh-CN）**，所有新增/修改文案与 i18n 键只写入 `res/lang/zh-CN.json`。
2. **禁止**向 `zh-TW.json`、`en-US.json` 等其他语言包追加 key 或做多语言同步，避免无意义的维护开销与冗余代码。

---

### 3.3 应用内网络默认直连，可在设置内手动启用代理

**触发信号**：音源经系统代理返回错误，而直连正常；新增原生 HTTP 客户端、WebView 或更新下载路径；调整网络/代理设置。

**根因/约束**：播放器默认不走 Windows 系统代理与代理环境变量，只允许用户在「设置 → 网络」里显式填写一个 HTTP 代理（含 Basic 认证）。reqwest 默认会读取系统/环境代理，WebView2 与更新器各有独立网络栈，不能只改音频下载客户端；WebView2 的代理只能通过进程启动参数注入，改配置后必须重启才生效。

**正确做法**：

1. 所有原生 HTTP 客户端统一经 `commands::network` 注入策略：`read_settings()` → `apply()` / `apply_blocking()` / `apply_updater()`。默认分支必须调用 `no_proxy()`；构建失败的回退客户端也必须直连。保留各路径原有 TLS、超时、重定向与凭据隔离策略。
2. 局域网（RFC1918）与回环地址通过 `NoProxy` / `--proxy-bypass-list` 始终直连，避免 WebDAV 与插件音源被代理拦截。
3. 创建任何 WebView 前调用 `configure_network()`：默认设 `NO_PROXY`/`no_proxy=*` 并给 WebView2 追加 `--no-proxy-server`；启用代理时改为 `--proxy-server` + `--proxy-bypass-list`。保留已有浏览器参数，不修改 Windows 或代理软件配置。
4. 代理只支持 HTTP 协议（HTTPS 站点走 CONNECT 隧道），不引入 SOCKS5；更新器的代理通过 `UpdaterBuilder::proxy(url)` 注入，认证信息编码进 URL。
5. 保留播放器本地媒体转发服务及其 CORS、Range、`publicOnly`、DNS 绑定等安全边界。更新镜像是显式 HTTPS 请求地址，不属于系统 HTTP 代理，不应删除。

**验证方式**：分别在「直连」与「启用代理」两种配置下验证音源、播放/续传下载、网页资源、网易登录、WebDAV、更新检查与签名下载安装；代理配置变更后需重启应用再验证网页侧。完整原生验证使用 CI 新构建产物，不把旧安装版或仅前端构建当作验证通过。

**适用范围**：应用内 HTTP(S) 网络路径；不控制系统浏览器、VPN/TUN 或透明网络代理。

---

### 3.4 洛雪取流与平台搜索分别验证，公共搜索令牌不得持久化

**触发信号**：音源检测标记支持某个平台，但播放器搜不到歌曲；更换平台搜索协议或引入客户端令牌。

**根因/约束**：洛雪 `musicUrl` 与播放器内置 `search` 是两条独立链路。固定歌曲 ID 的取流成功不能证明搜索可用，HTTP 200 的空体、业务错误或缺失结果字段也不能当作正常无匹配。服务端分页大小和游标不能套用其他平台的规则。

**正确做法**：搜索校验 HTTP、业务状态与结果结构，只有有效空列表才展示无匹配；按服务端游标续页。匿名公共客户端令牌只在 Worker 内存中缓存，失效时最多刷新一次，不写入日志、歌曲 `raw`、用户配置或持久化数据；搜索结果仅保留目录信息，不传递上游 `player_info` 等播放凭据。

**验证方式**：经真实音源 delegate 走 `search → 歌曲 ID/目录字段 → musicUrl → 音频字节`，并核对下一页无重复、无匹配与接口异常可区分。必须核对 Worker 超时与真实 Tauri HTTP 完整响应耗时：原生请求在 Worker 超时后返回有效结果仍会被丢弃，Node `fetch` 的耗时不能代表安装版；汽水搜索单次等待上限为 30 秒，超时与连接失败分别提示。UI 交互由主人验证，不以接口或前端构建代替安装包验证。

**适用范围**：洛雪平台搜索适配、分页与公共客户端认证。

**脚本回调错误隔离**：保留 HTTP 状态和纯文本响应，让脚本自行处理。每次宿主响应只调用脚本一次；脚本抛错或回调 Promise 被拒绝时，只结束对应的 Worker 调用。不能确认归属时，不猜测并发请求。用 `node --test scripts/lx-worker.test.cjs` 验证错误页、并行成功与回调重试边界。

**脚本请求与诊断**：`lx.request` 统一使用原生代理配置与证书校验；HTTP、Worker、音质回退和探测/换源各有时限，取消时结束有明确归属的原生请求。日志只记录结构化故障、HTTP 状态、内容类别和尝试音质，不保存脚本输出正文、响应体或播放地址。

**网易云自定义取流**：进入洛雪插件适配层后，网易云取流交给所选脚本的 `musicUrl`，不得用未验证的官方外链提前返回（可能是 HTTP 200 的 HTML 页面）。独立的网易云账号播放路径不受此规则影响。

---

### 3.5 洛雪歌单的列表 ID、播放 ID 和平台显示名不可混用

洛雪歌单可以混合平台。导入时逐曲读取 `source`，不要从歌单来源或文件名推断。v2 曲目顶层的 `id` 是列表内部标识；传给音源的 `songmid` 来自 `meta.songId`，酷狗按 `meta.hash` 取流，QQ 的数字 `songId` 则在 `meta.id`。歌单存储使用稳定的平台代码，播放、歌词和下载查找插件时也要支持代码，不可假定脚本的 `platform` 显示名就等于它。

QQ 的歌曲 MID（`songmid`）和媒体文件 MID（`strMediaMid`）分别传给脚本，由脚本按实际接口选用，禁止在通用层互换。跨平台换源须先在目标目录匹配到同一首歌，再使用目标平台自己的取流字段；未匹配时不能只改 `platform` 复用原曲 ID。

**脚本入参边界**：标准五源的 `musicUrl.info.musicInfo` 不携带播放器内部 `id`，避免脚本用 `id || songmid` 选中列表/队列标识。公共 Worker 适配层补齐 v2 `meta` 的平台标识、专辑和音质扁平字段，已存在的有效扁平字段优先；空专辑名不能挡住 `meta.albumName`。QQ 的 `meta.songId` 是歌曲 MID，`meta.id` 是数字歌曲 ID，仍与文件 MID 分开。汽水扩展保留原 track 字段及字符串大整数 ID；适配只修改请求副本，不迁移曲库/队列 ID，也不修改用户音源脚本。用非 UI Worker 测试覆盖搜索、文件/平台导入、账号推荐以及取流公共边界；安装版播放、换源与下载仍由主人验收。

**歌曲换源与播放确认**：原源取流、备源搜索和媒体起播共享一次播放任务的截止时间。等待期间可以有限并发准备备源地址，但只加载一条音频线路。手动暂停或切歌必须取消本次有明确归属的请求，并丢弃迟到结果。实际收到 `playing` 且播放时间确实推进，才更新来源、提示并清零连续失败计数；不能把非空 URL、HTTP 成功、`canplay` 或无进度的 `playing` 算作已播放。短暂缓冲和自动播放拦截不能当作坏源。

**网络恢复与坏源回退分开**：明确的网络传输故障或远程流持续缺数据时，优先有限重试原线路，保留插件、音质、曲目身份与断点，并共用原播放任务的截止时间。`navigator.onLine=true` 不证明热点外网可用，也不能据此认定坏源。HTTP 拒绝、解码、脚本或资源错误不进入网络重试；已知断网后的纯等待超时也不能作为新坏源证据。重试耗尽只停止当前歌曲，不消耗坏源计数或连跳队列。本地文件、已下载歌曲、电台及 WMA 沿用各自路径；暂停、切歌与清空必须同时取消重试延时和在途工作。

**脚本包级自动换源**：按 `sourceHash` 分组，当前脚本包内的平台全部失败后才进入下一已导入且加载成功的脚本包；整轮固定 90 秒，每包最多 30 秒，快速失败允许继续尝试超过三个脚本包。每包的首个时间片从同一播放任务的 `requestedAt` 起算，后续包才获得新的 30 秒窗口；刷新过期地址不能延长任何窗口。只有原生媒体真实推进进度后，才可在播放 token、歌曲、默认音源选择 epoch 和原激活哈希仍匹配时提交成功脚本包，并以一次原子操作更新默认哈希与整包 `enabled`。提交等待期间暂停、切歌、seek、手动选源、脚本安装/卸载/更新或 meta 变更产生的迟到结果必须丢弃；写盘失败回滚配置与 atom，但保留已成功的音频。下载只优先当前默认脚本包，不自动跨包换源。

### 3.6 电台目录缓存与直播取流分离

- 按实际请求的筛选条件和分页保存已解析的频道元数据；探索模式的采样规格也属于缓存键。落盘只用键的哈希，不保存原始检索词、响应或直播地址，缓存不进入备份。
- 新鲜快照直接展示，过了新鲜期先展示再刷新。刷新失败或只拿到部分数据时不覆盖已有快照；有效响应禁止缓存时则删除同条件快照。手动刷新绕过新鲜期。
- 国内目录沿用移动版来源 ID，先显示内置频道；网易公开广播目录禁止缓存时不落盘。国内云端取流只允许受控 HTTPS 播放域名，不把短效地址、参数或响应写入收藏。
- 国内目录分类沿用 Android 的顺序与来源分类 ID。方言和双语没有可靠的上游分类结果，只筛选内置台，不回退到全量目录；切换分类只改变浏览结果，不替换正在播放的电台。
- 国内精选只使用地球视图，搜索、地图点位和换台不混入 Radio Browser 目录。电台历史、收藏按来源分别保存在本机，清空历史只影响当前目录。迁移旧数据保留有效条目的来源和 ID，不按台名或国家换源；确认新存储写入成功后再清理旧数据。
- 电台收藏不写入任何歌曲歌单，也不进入歌曲文件备份或主备份文件。国内与网络电台收藏只通过独立的 `/AnhePlayer/AnhePlayerSyncData.json` 扩展同步分区交换 ID 与展示信息，不保存直播地址；全球 Radio Browser 收藏仍不参与 WebDAV 同步。扩展同步按本机开关读写，关闭不清除云端副本；缺少分区不视为删除。旧歌单、旧备份中的电台条目不应再次进入歌单同步；只迁移已经保存在本机的旧收藏。
- 全球电台使用 Radio Browser 的完整地区范围，浏览、搜索与国家筛选均包含中国台，但不合并国内精选。沿用已有的模式值 `international` 和筛选配置键；目录缓存与旧版排除中国台的国际目录隔离。
- 未保存电台偏好时，默认全球电台，地区中国、语言中文、码率不限。已保存的选项优先，地区和语言的空字符串表示「全部」，切换目录时不覆盖。
- 全球目录先请求小批频道，镜像发现不能挡住首屏。按完整有效响应而非响应头挑节点，限制回退时间与并发；不要为发现或校验频道逐台探测直播流。
- 电台起播按来源 ID 取流。允许缓存的 Radio Browser 播放地址只在内存短期复用，失效后按原 UUID 重新解析。刷新目录不切换当前播放；切台与退出废弃旧播放回调。实际起播成功才记录收听历史。历史和收藏只保存频道标识和展示元数据，不保存短效直播地址、参数或响应。浏览可以依靠缓存，直播仍需联网。
- 部分国内 HLS 清单能访问但不允许 WebView 跨域读取。需本机转发时逐条校验清单和媒体资源，保留源站基址解析相对路径，不改用不受控的直连或放宽转发的公共地址检查。同台备用线路只使用已确认的来源 ID，不复用短效参数；备用起播前静音，并发有上限，切台时清理未选线路。验证以媒体 `playing` 为准，不用 HTTP 200 替代。
- 电台异步起播时，候选线路只有在 `playing` 后才能成为活动线路。等待模块或资源加载后用 `isCurrent()` 丢弃失效候选，不能用 `isActive()` 阻止候选起播。回归需同时验证有效候选能出声、已取消候选不会重新加载。
- Radio Browser 的渐进直播地址可能只是跳转入口。由本机转发有限次逐跳处理，只接受无 URL 凭据的公网 HTTP(S)，不从 HTTPS 降级为 HTTP，直连固定到已校验的 DNS 结果；跨源不转发自定义凭据。跳转只改变当次传输，不写入目录、收藏或历史；国内受控域名与 HLS 清单基址不套用此规则。
- 蜻蜓 FM 渐进式 MP3（`lhttp.qtfm.cn`）在部分桌面网络下只有 4~8 KB/s，低于 64 kbps 实时需求；同台 HLS（`ls-open.qingting.fm/live/{id}/64k.m3u8`）经本机转发实测约 169 KB/s。国内蜻蜓台优先 HLS，MP3 只作备用，避免周期性卡顿换线。
- 节目单与直播标题只属于当次播放，不进入目录、收藏、历史或诊断日志。节目单按已确认的蜻蜓频道 ID 查询，以北京时间切档，不按台名或备用线路猜 ID；缺数据不阻塞起播。实时标题随当前线路读取，不能为标题另拉一条持续音频流；换线、切台或退出应废弃旧结果。

### 3.7 账号私有列表必须按会话归属丢弃旧响应

第三方音乐账号（QQ / 网易云等）的「猜你喜欢 / 我的歌单 / 歌单详情」属于账号私有数据。列表请求除携带 `expectedUserId` 外，渲染层还要维护会话代数与请求序号：账号切换、退出登录、切换歌单范围时立即清空旧列表并作废在途请求，迟到响应不得回填。列表 DTO 归一化只保留展示字段与播放标识（如 QQ 的 `songmid` / `strMediaMid` / `songId`），不复制 `raw`、`player_info`、`headers`、`url` 等未知字段，避免凭据或临时地址进入插件、队列和日志。账号能力未接入的平台只能展示「暂未接入」与公开搜索入口，禁止用公开榜单/热门歌单冒充账号私有数据。

### 3.8 侧边栏入口默认隐藏的偏好升级用一次性标记

新增默认隐藏的侧边栏入口时，只改默认值不会影响已有 `customize.hiddenNavItems` 数组的老用户。需要独立的一次性标记（如 `customize.hiddenNavDefaultsApplied`）：首次读取配置时把新入口并入旧数组，保留用户对网易云、电台等旧入口的选择；用户手动调整后也写入标记，避免下次启动再次自动隐藏。设置页开关与移动端保持一致（开=显示、关=隐藏），配置层仍保存负向 `hiddenNavItems`，只在 UI 内反转。隐藏入口只影响侧边栏，路由、页面、账号登录状态与本地数据保持不变。

### 3.9 官方账号登录辅助与暂停账号专区的边界

**触发信号**：为官方网页登录增加扫码入口，或暂不开放某个平台的账号专区。

**根因/约束**：登录方式选择不等于自己实现授权；只隐藏侧栏也不能阻止旧链接、历史显隐偏好进入暂停的专区。

**正确做法**：扫码与网页登录复用既有官方独立窗口和登录态验证。辅助脚本仅在精确的官方 HTTPS 来源及已确认路径中点击可见登录方式控件；授权帧在自己的来源内操作，不跨站读取 DOM，不读取二维码内容或构造授权参数，不使用第三方客户端凭据。辅助动作有界且保留官方网页手动路径。暂停整个账号专区时，同时撤下侧栏、设置开关和页面路由，将旧路由重定向；与普通侧栏显隐分开处理，不删除旧配置、账号数据或同平台公开搜索/播放能力。

**扫码回调**：手机确认不等于桌面授权帧获得用户激活。遇到跨源跳转受限，只使用官方 SDK 提供的帧内回调能力，校验宿主页面、消息来源和当前授权帧，不关浏览器安全策略、不读取或转发授权载荷。「授权完成」信号只启动限时校验，只有官网确认当前会话对应的账号才算登录成功；关闭窗口要取消在途等待，不得影响下次登录。

**QQ 音乐本人校验**：网页已授权、取得新 Cookie、服务端确认本人是三个不同阶段。`GetLoginUserInfo` 成功时可能只有 `data.info`，不能拿它充当带 UID 的本人证明。先请求官网当前登录者（`userid=0`，不传候选 UID），要求业务成功且 `creator.ishost` 表明是本人；有数字 UIN 时必须匹配，官网隐去数字时才用同一已授权会话核对数字 UID 对应的 `encrypt_uin`。只有两次标识精确相等方可接入；不以公开资料、昵称或头像匹配代替验证。

**QQ 音乐会话隔离**：只在应用的 WebView 数据目录检查固定的官方音乐 HTTPS 地址（含 `u6.y.qq.com`、`c6.y.qq.com`），按地址各自解析，不拼接 Cookie。开始新授权前记录旧音乐 key，防止窗口被残留会话提前关闭；对回调中新写入的稳定会话有限重试，采用结果前复查会话及退出状态。普通启动恢复已登录会话不需要再扫码。诊断只记阶段和类别，不写凭据、账号标识、回调参数或上游正文。

**验证方式**：非 UI 检查确认 IPC 登录方式、会话验证及旧响应隔离，前端构建与原生检查分开报告。真实扫码、手动授权、旧偏好与旧链接由用户在新构建产物中验收，不把脚本语法检查或前端构建当作授权成功。

**适用范围**：QQ / 网易云等官方账号入口与独立扩展功能设置。

### 3.9.1 汽水音乐账号专区（仅车机扫码）

**触发信号**：修改汽水音乐扫码登录、凭据存储、账号歌单或扩展功能中的汽水开关。

**根因/约束**：汽水账号只开放车机扫码登录，使用抖音 OAuth + ticket-guard；不得恢复手机号验证码登录或 PC passport 短信接口。账号凭据只能保存在原生侧加密存储，不能进入前端、日志、错误提示或歌单/队列模型。账号专区默认隐藏，老用户也需要一次「汽水入口默认隐藏」的合并。

**正确做法**：

1. 扫码：`open.douyin.com/oauth/get_qrcode` + `check_qrcode`（aid=1128、车机客户端标识、`app_identity=md5("com.luna.music.car")`），抖音 App 确认后 `auth_code` → `open.qishui.com/api/luna/v1/platform/access/code/get/` 换 access_code → `open-client.douyin.com/passport/open/get_access_ticket/` 换 ticket-guard 凭据（P-256 CSR，`ring` 签名），之后 `/me/*` 账号接口带 `access-token` 与 `bd-ticket-guard-*` 请求头。二维码优先展示上游 `qrcode` PNG，退回本地渲染 `qrcode_index_url`（`src/renderer/common/qr`，MIT toqr）。
2. 存储：Windows 用当前用户 DPAPI（`windows-sys`），其他平台用本机密钥文件 + AES-256-GCM（`ring`）；文件为 `<config>/AnhePlayer/qishui_account.json`，`protected` 字段带 `dpapi:` / `aes:` 前缀。资料与 scope 明文保存，凭据字段不写日志、不返回前端；错误信息统一为受控中文提示。
3. 歌单：创建 / 收藏列表走当前用户授权；车机 `/playlist/detail/` 是官方公共目录，只用匿名客户端令牌（内存缓存，失效刷新一次），私密、可见性未知与「我喜欢」仅在 `common_params.user_id` 附本人 ID。普通车机歌单首页 cursor 从 `"0"` 开始，后续沿用上游游标；列表缺失、曲目无法识别或分页未前进不是空歌单。只保留目录字段（`vid`、`bit_rates` 等），不复制 `player_info`、`preview`、`url`、`token`。
4. 前端：`src/infra/qishuiAccount` + `qishuiAccountBridge`，所有私有列表带 `expectedScope`，渲染层叠加会话代数与请求序号丢弃迟到响应；`QISHUI_SESSION_CHANGED` 触发刷新并清空旧账号列表。
5. 入口：默认 `hiddenNavItems` 包含 `qishui-music`；老用户由 `customize.hiddenQishuiNavApplied` 一次性标记补入默认隐藏，用户手动开启后不再被覆盖。设置 → 扩展功能中的汽水开关（开=显示）控制侧栏入口，关闭入口不退出账号、不清除数据。
6. 播放：账号歌单曲目统一为 `platform=qs`、ID `qs_<原始数字 ID>`，`raw` 为脚本兼容目录 track；洛雪沙箱对 `qs`/`qishui` 来源键统一保留原始数字 ID（字符串），平台匹配与搜索目录（`vid`/`bit_rates`）同步兼容两种来源键。

**验证方式**：`node --test scripts/qishui-account.test.cjs`、`node --test scripts/lx-worker.test.cjs`、`pnpm exec tsc --noEmit`、`pnpm build:tauri-prepare`、`cargo check`/`cargo test --lib -- commands::qishui::tests commands::qishui_parse::tests commands::qishui_protocol::tests`。真实扫码、账号歌单读取与安装版播放由主人验收，不把前端构建当作授权或播放成功。

**适用范围**：汽水音乐扫码登录、凭据存储、账号歌单与扩展功能中的汽水入口。

---

### 3.10 macOS 原生窗口与电台搜索入口保持一致

- `tauri.macos.conf.json` 的 `app.windows` 会整体替换基础窗口数组；必须完整保留主窗口、歌词窗口和迷你模式窗口。原生交通灯、平台标记与隐藏自绘窗口按钮成组维护，不影响 Windows 的基础窗口配置。
- 最大化与原生全屏不能混用：两者都取消圆角，但只有全屏收起交通灯，侧栏的交通灯让位空间按 `is-fullscreen` 单独处理。平台样式在主窗口启动占位层渲染前应用，减少模糊仍等待配置就绪。
- 国内精选与全球电台统一保留放大镜入口和浮层搜索，不因顶部空间不同改成两套交互。macOS 电台顶部只做必要交通灯避让；分类内搜索继续固定在底部，不被顶部浮层样式覆盖。

---

### 3.11 下载内嵌资源以实际写入为准

- Windows 资源管理器的 MP3 缩略图兼容性不能只用标签库回读判断：UTF-8 编码的 APIC 描述可能无法被 Shell 识别。MP3 封面描述显式使用 UTF-16；仅当标签可无损表示时使用 ID3v2.3，含 v2.4 专属帧、多值或复杂日期时保留 v2.4，避免丢失已有信息。保留原图片和音频字节；其它容器继续按各自格式写入，并覆盖原标签/歌词保留的非 UI 回归。
- 原平台补图必须实际注册 `getMusicInfo` 能力，并按原歌曲 ID 查询，不能只依赖搜索结果或歌词接口。封面字段取首个非空有效地址；协议相对地址、短路径及专辑/艺人图片目录分别规范化，避免空字符串挡住备用封面。
- 下载保留原平台和歌曲 ID；原封面不可用时，使用统一匹配器按标题、歌手、版本与时长跨平台补全，不把播放页的自动匹配开关当作下载补全开关。原地址、原平台详情优先，候选地址去重；只有原生实际写入有效图片才停止，不以 URL 非空或 HTTP 成功代替。
- 歌词（含 rich-only 转行级 LRC）与非空文本标签先安全写入，缺少封面不能阻止它们保存；缺少新资源不清除文件已有内容。原生在暂存副本上处理，失败不得破坏原音频；图片校验以字节内容为准，网络与本地图片均限制大小。
- 下载扩展名优先按音频文件头识别，Content-Type 仅作兜底；通用或错误响应类型不能把 FLAC 等容器命名为 MP3，导致标签读取和写入错配。
- 下载完成通知和入库必须等待标签处理结束，不在任务移除后后台修改同一个文件。资源检索有界且可取消；暂停/删除丢弃迟到结果，正在执行的原生文件写入必须等待结束再收尾，不能仅用 Promise 超时放任后台写入。
- 非 UI 回归覆盖跨平台同曲、失效图片、同名不同歌手、原封面优先、文本/歌词保留，以及标签处理期间暂停/删除。安装版真实文件的内嵌信息与离线播放仍由用户验收。

---

### 3.12 全局快捷键由原生宿主管理，录制必须释放系统注册

- 应用内快捷键继续使用 tinykeys；系统级快捷键使用 Tauri 的 Rust 插件，不重新引入旧运行时或 JS 插件依赖。默认不启用全局绑定，不自动占用普通输入键。
- 全局注册、注销与配置恢复只有一个原生所有者，动作复用既有命令分发；只允许已定义的播放和窗口动作。注册成功、系统占用、无效组合和注销失败分别反馈，不以配置保存或 HTTP/IPC 成功代替注册成功。
- 同一组合键已有成功的全局注册时，本地监听不得再次派发，即使两个作用域绑定了不同动作。Windows Ctrl/Win 与 macOS Command/Control 分别处理，别名和修饰键顺序不能绕过冲突检测。
- 录制应用内或全局按键前，先等待原生确认已注销系统组合键；取消、失焦、切页和超时恢复注册。暂停/恢复请求串行执行，原生状态带递增 revision，迟到查询不得覆盖较新的推送。
- 非 UI 回归验证注册策略、配置更新、动作去重与录制恢复；后台、托盘、系统占用及安装包体积必须使用新 CI 产物验证，不以仅前端构建代替。

---

### 3.13 浏览器缓存管理不得清除用户数据

**触发信号**：新增缓存容量限制、自动清理，或修改缓存大小统计/清理命令。

**约束与做法**：只统计并清理可重建的浏览器资源缓存，不统计整个 WebView 用户资料目录。Cookies、localStorage、IndexedDB、账号、歌单、历史和收藏必须保留；各平台使用按缓存类型清理的原生接口，不回退到全量浏览数据清除。封面和 WMA 转码缓存继续由各自的回收策略管理。

自动维护由主窗口启动并订阅配置，不依赖设置页是否打开；统计失败不得触发清理或显示假零。手动/自动请求串行，原生完成回调到达后再刷新大小；等待超时不能提前释放仍在执行的原生清理锁。

**验证方式与范围**：非 UI 回归覆盖阈值、配置变化、失败、完成回调与目录联接；当前安装包中的清理结果及用户数据保留由主人验收。适用于桌面端浏览器缓存管理。

---

### 3.14 音源更新提示由管理页手动打开

音源脚本的 updateAlert 只写入通知状态，不在启动、播放或脚本初始化时自动打断用户。插件管理页仅在当前音源名称旁显示更新提示图标；点击后用该音源的 sourceHash 打开更新详情。弹窗关闭后保留通知和入口，直到音源被替换、删除或回退；不在每个音源卡片重复显示入口。

---

### 3.15 音频输出设备列表依赖 WebView2 麦克风权限预置

**触发信号**：设置页「音频输出设备」下拉只剩「系统默认」，或改动 `PlaybackSection` 的设备枚举逻辑。

**根因/约束**：Chromium/WebView2 在页面未获得麦克风权限时，`enumerateDevices()` 只返回一个匿名的默认 `audiooutput`（`deviceId` 为空或 `default`），非默认输出设备不会暴露；`setSinkId` 切换非默认设备同样需要该权限。Chromium 未实现 `selectAudioOutput()`，不能依赖它。

**正确做法**：Windows 由 Rust 命令 `grant_audio_output_permission` 通过 `ICoreWebView2Profile4::SetPermissionState` 为当前页面 origin（`window.url()`，生产为 `http://tauri.localhost`）预置 `COREWEBVIEW2_PERMISSION_KIND_MICROPHONE = ALLOW`；只设置权限，不调用 `getUserMedia`、不打开麦克风，也不采集音频。设置页挂载与启动恢复输出设备前先调用该命令，再 `enumerateDevices()` / `setSinkId`。枚举结果要过滤 `deviceId` 为空或 `default` 的占位项。

**验证方式**：Chrome/Chromium 实测未授权时仅 1 个空 `audiooutput`，授予麦克风内容设置后返回全部输出设备（含标签）且 `setSinkId` 全部成功；本机 WebView2 首启后需确认设置页直接列出多台设备并可在重启后恢复选择。

**适用范围**：Windows WebView2 的音频输出设备枚举与切换；非 Windows 平台该命令为空操作。

---

## 四、已知问题（非本次引入）

- `components/ui/MediaGrid` 用裸 `data.map` 渲染，未做虚拟化（`SongTable`/`QueueDrawer` 已用 react-virtuoso）；被 ArtistPage / RecommendSheetsPage / SearchPage 使用，结果集大时是内存隐患。
- `i18next` 在 renderer bundle 中被打了两份（CJS + ESM 各一，约 240 KB），移除 asset-relocator 后依旧，原因未定位。
