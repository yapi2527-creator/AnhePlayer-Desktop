use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(any(target_os = "windows", target_os = "macos", test))]
#[path = "system_util/cache_stats.rs"]
mod cache_stats;

#[tauri::command]
pub fn exit_app(app: AppHandle) {
    app.exit(0);
}

/// 重启应用：网络代理在 WebView2 启动参数中生效，修改后需重启才作用于网页请求
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    app.request_restart();
}

#[tauri::command]
pub fn minimize_window(window: WebviewWindow, skip_task_bar: Option<bool>) {
    let _ = window.minimize();
    if cfg!(target_os = "windows") && skip_task_bar == Some(true) {
        let _ = window.set_skip_taskbar(true);
    }
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 关闭到托盘时窗口可能被最小化并隐藏任务栏按钮，恢复显示时一并还原
        let _ = window.set_skip_taskbar(false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[derive(serde::Serialize)]
pub struct MainWindowChromeState {
    pub maximized: bool,
    pub fullscreen: bool,
}

/// 查询主窗口当前最大化 / 全屏状态，供前端启动时同步圆角外观。
#[tauri::command]
pub fn get_main_window_chrome(app: AppHandle) -> MainWindowChromeState {
    if let Some(window) = app.get_webview_window("main") {
        MainWindowChromeState {
            maximized: window.is_maximized().unwrap_or(false),
            fullscreen: window.is_fullscreen().unwrap_or(false),
        }
    } else {
        MainWindowChromeState {
            maximized: false,
            fullscreen: false,
        }
    }
}

#[tauri::command]
pub fn toggle_maximize(window: WebviewWindow) {
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
pub fn toggle_visible(window: WebviewWindow) {
    if let Ok(visible) = window.is_visible() {
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// 让 WebView2 枚举完整的音频输出设备列表。
///
/// Chromium 只有在页面已获得麦克风权限时才会通过 enumerateDevices 暴露非默认
/// audiooutput。这里为应用自身页面预置该权限（不会打开麦克风，也不采集音频），
/// 设置页无需用户点击授权即可直接列出全部输出设备供 setSinkId 切换。
#[tauri::command]
pub async fn grant_audio_output_permission(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("音频输出权限仅允许主窗口调用".into());
    }
    #[cfg(target_os = "windows")]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        };
        use webview2_com::SetPermissionStateCompletedHandler;
        use windows_core::{Interface, HSTRING};

        let origin = window.url().map_err(|error| error.to_string())?.to_string();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let pending = std::sync::Arc::new(std::sync::Mutex::new(Some(sender)));
        let pending_for_webview = pending.clone();
        window
            .with_webview(move |webview| unsafe {
                let pending_for_handler = pending_for_webview.clone();
                let handler = SetPermissionStateCompletedHandler::create(Box::new(move |status| {
                    if let Some(sender) = pending_for_handler
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .take()
                    {
                        let _ = sender.send(status.map_err(|error| error.to_string()));
                    }
                    Ok(())
                }));
                let result = (|| -> windows_core::Result<()> {
                    let profile = webview
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_13>()?
                        .Profile()?
                        .cast::<ICoreWebView2Profile4>()?;
                    let origin = HSTRING::from(origin.as_str());
                    profile.SetPermissionState(
                        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                        &origin,
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                        &handler,
                    )
                })();
                if let Err(error) = result {
                    if let Some(sender) = pending_for_webview
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .take()
                    {
                        let _ = sender.send(Err(error.to_string()));
                    }
                }
            })
            .map_err(|error| error.to_string())?;
        tokio::time::timeout(std::time::Duration::from_secs(10), receiver)
            .await
            .map_err(|_| "设置音频输出权限超时".to_string())?
            .map_err(|_| "设置音频输出权限未完成".to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn enter_minimode(app: AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    if let Some(mini) = app.get_webview_window("minimode") {
        let _ = mini.show();
        let _ = mini.set_focus();
    }
}

#[tauri::command]
pub fn exit_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        let _ = mini.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

#[tauri::command]
pub fn toggle_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        if let Ok(is_vis) = mini.is_visible() {
            if is_vis {
                exit_minimode(app);
            } else {
                enter_minimode(app);
            }
        }
    }
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        let _ = std::fs::create_dir_all(p);
    }
    open::that(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn show_item_in_folder(path: String) -> Result<bool, String> {
    // 文件已被移动/删除时不要拉起资源管理器，交由前端提示失败
    if path.is_empty() || !std::path::Path::new(&path).exists() {
        return Ok(false);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        // explorer 的 /select 解析对引号位置敏感：必须只给路径加引号。
        // 若整个参数被引号包裹（std::process::Command 对含空格参数的默认行为），
        // explorer 会把它当成未知项并退回「文档」目录。
        Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let path = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
        if tauri_plugin_opener::reveal_item_in_dir(&path).is_ok() {
            return Ok(true);
        }
        // 没有文件管理器定位接口的环境，至少能打开所在目录，不直接打开歌曲。
        let parent = path.parent().unwrap_or(&path);
        open::that(parent).map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// 忽略鼠标事件（歌词窗口穿透点击等）
#[tauri::command]
pub fn ignore_mouse_event(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    if super::lyric_window::uses_wayland() && window.label() == "lyric" {
        return Ok(());
    }
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| e.to_string())
}

type CacheReply<T> = tokio::sync::oneshot::Receiver<Result<T, String>>;

async fn await_cache_reply<T>(reply: CacheReply<T>) -> Result<T, String> {
    tokio::time::timeout(std::time::Duration::from_secs(30), reply)
        .await
        .map_err(|_| "缓存操作超时，请稍后重试".to_string())?
        .map_err(|_| "缓存操作未完成".to_string())?
}

fn require_main_cache_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("缓存管理仅允许主窗口调用".into());
    }
    Ok(())
}

/// 只统计可以安全清理的浏览器资源缓存，不包含账号、曲库与播放状态。
#[tauri::command]
pub async fn get_cache_size(window: WebviewWindow) -> Result<u64, String> {
    require_main_cache_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        use webview2_com::CoTaskMemPWSTR;
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_13;
        use windows_core::{Interface, PWSTR};

        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |webview| unsafe {
                let result = (|| -> windows_core::Result<String> {
                    let profile = webview
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_13>()?
                        .Profile()?;
                    let mut path = PWSTR::null();
                    profile.ProfilePath(&mut path)?;
                    Ok(CoTaskMemPWSTR::from(path).to_string())
                })()
                .map_err(|error| error.to_string());
                let _ = sender.send(result);
            })
            .map_err(|error| error.to_string())?;
        let profile = await_cache_reply(receiver).await?;
        if profile.is_empty() {
            return Err("无法读取 WebView 缓存目录".into());
        }
        let roots = cache_stats::windows_cache_roots(std::path::Path::new(&profile));
        tauri::async_runtime::spawn_blocking(move || cache_stats::cache_size(&roots))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{WebContextExt, WebViewExt, WebsiteDataManagerExt};
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |webview| {
                let manager = webview
                    .inner()
                    .context()
                    .and_then(|context| context.website_data_manager());
                if let Some(manager) = manager {
                    let types = linux_cache_types();
                    manager.fetch(
                        types,
                        None::<&webkit2gtk::gio::Cancellable>,
                        move |result| {
                            let _ = sender.send(
                                result
                                    .map(|records| {
                                        records.iter().fold(0u64, |size, record| {
                                            size.saturating_add(record.size(types))
                                        })
                                    })
                                    .map_err(|error| error.to_string()),
                            );
                        },
                    );
                } else {
                    let _ = sender.send(Err("无法读取 WebView 缓存".into()));
                }
            })
            .map_err(|error| error.to_string())?;
        await_cache_reply(receiver).await
    }
    #[cfg(target_os = "macos")]
    {
        let identifier = &window.app_handle().config().identifier;
        let cache = dirs::cache_dir()
            .ok_or("无法读取缓存目录")?
            .join(identifier);
        let webkit = dirs::home_dir()
            .ok_or("无法读取用户目录")?
            .join("Library/WebKit")
            .join(identifier);
        let roots = cache_stats::macos_cache_roots(&cache, &webkit);
        tauri::async_runtime::spawn_blocking(move || cache_stats::cache_size(&roots))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    Err("当前平台不支持缓存管理".into())
}

#[cfg(target_os = "linux")]
fn linux_cache_types() -> webkit2gtk::WebsiteDataTypes {
    use webkit2gtk::WebsiteDataTypes;
    WebsiteDataTypes::DISK_CACHE
        | WebsiteDataTypes::DOM_CACHE
        | WebsiteDataTypes::OFFLINE_APPLICATION_CACHE
}

/// 锁随原生完成回调释放；即使前端等待超时，也不允许第二次清理重叠。
struct CacheClearCompletion {
    pending: std::sync::Mutex<
        Option<(
            tokio::sync::oneshot::Sender<Result<(), String>>,
            tokio::sync::OwnedMutexGuard<()>,
        )>,
    >,
}

impl CacheClearCompletion {
    fn finish(&self, result: Result<(), String>) {
        if let Some((sender, _guard)) = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            let _ = sender.send(result);
        }
    }
}

/// 全平台按缓存类型清理，绝不退回 clear_all_browsing_data。
#[tauri::command]
pub async fn clear_cache(window: WebviewWindow) -> Result<(), String> {
    require_main_cache_window(&window)?;
    static LOCK: std::sync::OnceLock<std::sync::Arc<tokio::sync::Mutex<()>>> =
        std::sync::OnceLock::new();
    let guard = LOCK
        .get_or_init(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
        .try_lock_owned()
        .map_err(|_| "正在清理缓存，请稍后重试".to_string())?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let completion = std::sync::Arc::new(CacheClearCompletion {
        pending: std::sync::Mutex::new(Some((sender, guard))),
    });
    #[cfg(target_os = "windows")]
    {
        use webview2_com::ClearBrowsingDataCompletedHandler;
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile2, ICoreWebView2_13,
            COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
            COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
        };
        use windows_core::Interface;
        window
            .with_webview(move |webview| unsafe {
                let callback_completion = completion.clone();
                let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |status| {
                    callback_completion.finish(status.map_err(|error| error.to_string()));
                    Ok(())
                }));
                let result = (|| -> windows_core::Result<()> {
                    let profile = webview
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_13>()?
                        .Profile()?
                        .cast::<ICoreWebView2Profile2>()?;
                    profile.ClearBrowsingData(
                        COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE
                            | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
                        &handler,
                    )
                })();
                if let Err(error) = result {
                    completion.finish(Err(error.to_string()));
                }
            })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{WebContextExt, WebViewExt, WebsiteDataManagerExtManual};
        window
            .with_webview(move |webview| {
                let manager = webview
                    .inner()
                    .context()
                    .and_then(|context| context.website_data_manager());
                if let Some(manager) = manager {
                    manager.clear(
                        linux_cache_types() | webkit2gtk::WebsiteDataTypes::MEMORY_CACHE,
                        webkit2gtk::glib::TimeSpan::from_seconds(0),
                        None::<&webkit2gtk::gio::Cancellable>,
                        move |result| completion.finish(result.map_err(|error| error.to_string())),
                    );
                } else {
                    completion.finish(Err("无法读取 WebView 缓存".into()));
                }
            })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSDate, NSSet};
        use objc2_web_kit::{
            WKWebView, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeFetchCache,
            WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeOfflineWebApplicationCache,
        };
        window
            .with_webview(move |webview| unsafe {
                let view = &*webview.inner().cast::<WKWebView>();
                let store = view.configuration().websiteDataStore();
                let types = NSSet::from_slice(&[
                    WKWebsiteDataTypeDiskCache,
                    WKWebsiteDataTypeFetchCache,
                    WKWebsiteDataTypeMemoryCache,
                    WKWebsiteDataTypeOfflineWebApplicationCache,
                ]);
                let date = NSDate::dateWithTimeIntervalSince1970(0.0);
                let handler = block2::RcBlock::new(move || completion.finish(Ok(())));
                store.removeDataOfTypes_modifiedSince_completionHandler(&types, &date, &handler);
            })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    completion.finish(Err("当前平台不支持安全清理缓存".into()));
    await_cache_reply(receiver).await
}

#[cfg(test)]
mod cache_completion_tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn completion_waits_and_releases_lock_only_once() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let (sender, mut receiver) = tokio::sync::oneshot::channel();
        let completion = CacheClearCompletion {
            pending: std::sync::Mutex::new(Some((sender, lock.clone().lock_owned().await))),
        };
        assert!(receiver.try_recv().is_err());
        assert!(lock.try_lock().is_err());
        completion.finish(Ok(()));
        completion.finish(Err("迟到的重复回调".into()));
        assert_eq!(await_cache_reply(receiver).await, Ok(()));
        assert!(lock.try_lock().is_ok());
    }

    #[tokio::test]
    async fn native_failure_is_not_reported_as_success() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let completion = CacheClearCompletion {
            pending: std::sync::Mutex::new(Some((sender, lock.clone().lock_owned().await))),
        };
        completion.finish(Err("原生清理失败".into()));
        assert_eq!(
            await_cache_reply(receiver).await,
            Err("原生清理失败".into())
        );
        assert!(lock.try_lock().is_ok());
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_unlock_an_active_native_clear() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let completion = CacheClearCompletion {
            pending: std::sync::Mutex::new(Some((sender, lock.clone().lock_owned().await))),
        };
        drop(receiver);
        assert!(lock.try_lock().is_err());
        completion.finish(Ok(()));
        assert!(lock.try_lock().is_ok());
    }
}
