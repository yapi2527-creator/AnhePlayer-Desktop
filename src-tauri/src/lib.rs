mod commands;
mod wma;

use commands::{
    app_config::{self, app_config_reset, app_config_set, app_config_sync},
    audio_tag::*,
    diagnostics::{self, *},
    dialog::*,
    download::*,
    forwarder::*,
    fs_util::*,
    global_context::*,
    global_shortcut::{self, *},
    http_proxy::*,
    kugou::*,
    local_meta::*,
    lyric_window::{self, sync_lyric_window, LyricWindowState},
    netease::*,
    qq::*,
    subsonic::*,
    system_util::*,
    updater::*,
    webdav::*,
    wma::*,
};
#[cfg(target_os = "macos")]
use tauri::RunEvent;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Listener, Manager, WindowEvent,
};

/// 从配置文件读取关闭行为。
fn read_close_behavior() -> String {
    app_config::read_config_value()
        .get("normal.closeBehavior")
        .and_then(|v| v.as_str())
        .unwrap_or("minimize")
        .to_string()
}

/// 显示并聚焦主窗口；同时恢复任务栏按钮（关闭到托盘时曾被隐藏）
/// 注意：命名需避开 `system_util::show_main_window` 命令，否则会遮蔽同名命令
fn restore_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(mini) = app.get_webview_window("minimode") {
        // 显式恢复主窗口时退出迷你模式，不能让两个播放器窗口同时显示。
        let _ = mini.hide();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_skip_taskbar(false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "macos")]
fn restore_macos_window(app: &AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        if mini.is_visible().unwrap_or(false) {
            // Dock 只唤回当前播放器窗口，不把迷你模式意外切回主窗口。
            let _ = mini.unminimize();
            let _ = mini.show();
            let _ = mini.set_focus();
            return;
        }
    }
    restore_main_window(app);
}

#[cfg(target_os = "macos")]
struct MacosMenuState {
    fullscreen_item: PredefinedMenuItem<tauri::Wry>,
    last_fullscreen: std::sync::atomic::AtomicBool,
}

/// 保留 AppKit 标准 selector，确保 Cmd+C/V/A/Z 等原生编辑快捷键继续可用。
#[cfg(target_os = "macos")]
fn build_macos_menu(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::Submenu;

    let about = PredefinedMenuItem::about(app, Some("关于 AnhePlayer"), None)?;
    let hide = PredefinedMenuItem::hide(app, Some("隐藏 AnhePlayer"))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?;
    let quit = PredefinedMenuItem::quit(app, Some("退出 AnhePlayer"))?;
    let app_submenu = Submenu::with_items(
        app,
        "AnhePlayer",
        true,
        &[&about, &hide, &hide_others, &quit],
    )?;

    let undo = PredefinedMenuItem::undo(app, Some("撤销"))?;
    let redo = PredefinedMenuItem::redo(app, Some("重做"))?;
    let cut = PredefinedMenuItem::cut(app, Some("剪切"))?;
    let copy = PredefinedMenuItem::copy(app, Some("复制"))?;
    let paste = PredefinedMenuItem::paste(app, Some("粘贴"))?;
    let select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[&undo, &redo, &cut, &copy, &paste, &select_all],
    )?;

    let minimize = PredefinedMenuItem::minimize(app, Some("最小化"))?;
    let maximize = PredefinedMenuItem::maximize(app, Some("缩放"))?;
    let is_fullscreen = app
        .get_webview_window("main")
        .and_then(|window| window.is_fullscreen().ok())
        .unwrap_or(false);
    let fullscreen = PredefinedMenuItem::fullscreen(
        app,
        Some(if is_fullscreen {
            "退出全屏幕"
        } else {
            "进入全屏幕"
        }),
    )?;
    let close = PredefinedMenuItem::close_window(app, Some("关闭窗口"))?;
    let window_submenu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[&minimize, &maximize, &fullscreen, &close],
    )?;
    let menu = Menu::with_items(app, &[&app_submenu, &edit_submenu, &window_submenu])?;
    app.set_menu(menu)?;
    app.manage(MacosMenuState {
        fullscreen_item: fullscreen,
        last_fullscreen: std::sync::atomic::AtomicBool::new(is_fullscreen),
    });
    Ok(())
}

/// 只影响播放器进程，不修改 Windows 或代理软件配置。
///
/// 默认直连；配置了可用代理时，WebView2 改用该代理（原生客户端由 `network` 模块逐次读取配置）。
fn configure_network() {
    let proxy = commands::network::read_settings();
    let active = proxy.is_active();

    if active {
        // 有显式代理时清掉直连标记，避免第三方 HTTP 插件把 NO_PROXY=* 也套到代理请求上
        std::env::remove_var("NO_PROXY");
        std::env::remove_var("no_proxy");
    } else {
        // 覆盖第三方 HTTP 插件的自动代理；业务客户端与更新器另有显式 no_proxy 保证。
        std::env::set_var("NO_PROXY", "*");
        std::env::set_var("no_proxy", "*");
    }

    #[cfg(target_os = "windows")]
    {
        // 只保留与本策略无关的参数；重启会继承旧进程环境变量，必须清掉上一轮的代理开关，
        // 否则「直连 ↔ 代理」切换后会残留 `--no-proxy-server` 或旧代理地址。
        let inherited = std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let kept: Vec<&str> = inherited
            .split_whitespace()
            .filter(|arg| {
                !arg.starts_with("--no-proxy-server")
                    && !arg.starts_with("--proxy-server=")
                    && !arg.starts_with("--proxy-bypass-list=")
            })
            .collect();
        let mut args = kept.join(" ");
        match proxy.webview_arguments() {
            Some(arguments) => args.push_str(&format!(" {arguments}")),
            // 未启用代理或代理地址不完整时，WebView2 一律直连
            None => args.push_str(" --no-proxy-server"),
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args.trim());
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure_network();

    let builder = tauri::Builder::default();

    // 必须最先注册：重复启动只唤回已有主窗口，不初始化第二套窗口和播放服务。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        restore_main_window(app);
    }));

    // Wayland 不支持此插件，保留应用启动及应用内快捷键，并在设置中明确提示。
    let builder = if global_shortcut::is_supported() {
        builder.plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(global_shortcut::handle_shortcut)
                .build(),
        )
    } else {
        builder
    };

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppUpdateState::default())
        .manage(ForwarderPortState::default())
        .manage(DownloadCancelState::default())
        .manage(LyricWindowState::default())
        .manage(commands::netease::NeteaseState::default())
        .manage(commands::qq::QqState::default())
        .manage(commands::qishui::QishuiState::default())
        .invoke_handler(tauri::generate_handler![
            // Global Context
            global_context_get,
            // App Config
            app_config_sync,
            app_config_set,
            app_config_reset,
            global_shortcut_status,
            global_shortcut_set_capture,
            // System Util
            commands::desktop_media::desktop_media_update,
            commands::tray::tray_sync_playback,
            exit_app,
            restart_app,
            minimize_window,
            grant_audio_output_permission,
            show_main_window,
            get_main_window_chrome,
            toggle_maximize,
            toggle_visible,
            enter_minimode,
            exit_minimode,
            toggle_minimode,
            open_external,
            open_path,
            show_item_in_folder,
            ignore_mouse_event,
            log_entry,
            get_diagnostic_logs,
            clear_diagnostic_logs,
            get_cache_size,
            clear_cache,
            // 应用内更新（仅主窗口可调用）
            check_app_update,
            download_app_update,
            install_app_update,
            // 桌面歌词窗口
            sync_lyric_window,
            // Dialog
            show_open_dialog,
            show_save_dialog,
            // Fs Util
            fs_write_file,
            fs_read_file,
            fs_read_head,
            fs_is_file,
            fs_is_folder,
            fs_remove,
            fs_mkdir,
            fs_copy_file,
            fs_read_dir,
            fs_rename,
            fs_create_exclusive,
            // HTTP Request / Forwarder
            http_request,
            cancel_http_request,
            radio_request,
            probe_media_url,
            forwarder_get_port,
            // Local Music
            local_scan_dir,
            local_parse_meta,
            local_export_cover,
            local_cache_artwork_url,
            local_export_cover_sidecar,
            local_read_lyric,
            // Download
            download_file,
            download_cancel,
            // Audio Tag（下载完成后写入封面/歌词）
            write_audio_meta,
            // Local WMA（本地 .wma 首播转 FLAC 缓存）
            wma_probe,
            wma_prepare,
            wma_cancel,
            wma_release,
            // WebDAV
            webdav_test,
            webdav_put,
            webdav_get,
            // NetEase Account（登录窗口与带 Cookie 请求）
            netease_login_open,
            netease_login_wait,
            netease_login_close,
            netease_session,
            netease_request,
            netease_logout,
            // QQ Music Account（官方网页授权与私有接口）
            qq_login_open,
            qq_login_wait,
            qq_login_close,
            qq_session,
            qq_logout,
            qq_recommendations,
            qq_playlists,
            qq_playlist_songs,
            // 酷狗概念版账号（会话加密存储）
            kugou_session_read,
            kugou_session_write,
            kugou_session_clear,
            // 汽水音乐账号（车机扫码与只读歌单）
            commands::qishui::qishui_session,
            commands::qishui::qishui_login_create_qr,
            commands::qishui::qishui_login_check_qr,
            commands::qishui::qishui_login_complete,
            commands::qishui::qishui_logout,
            commands::qishui::qishui_playlists,
            commands::qishui::qishui_playlist_tracks,
            // Subsonic / OpenSubsonic（加密账号、目录与远程收藏）
            subsonic_accounts,
            subsonic_test,
            subsonic_save,
            subsonic_delete,
            subsonic_list,
            subsonic_search,
            subsonic_detail,
            subsonic_stream_url,
            subsonic_lyrics,
            subsonic_cover,
            subsonic_star,
        ])
        .setup(|app| {
            app.manage(wma::WmaState::new(app.path().app_cache_dir()?.join("wma")));
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            commands::desktop_media::init(app.handle());
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            for window in app.webview_windows().values() {
                commands::network::configure_webkit(
                    window,
                    commands::network::read_settings(),
                    None,
                )?;
            }
            diagnostics::record(
                "info",
                "app-start",
                serde_json::json!({
                    "version": app.package_info().version.to_string(),
                    "os": std::env::consts::OS,
                    "arch": std::env::consts::ARCH,
                    "networkProxyEnabled": commands::network::read_settings().is_active()
                }),
            );
            commands::forwarder::init_forwarder(app.handle().clone());
            lyric_window::init_lyric_window(app.handle());
            global_shortcut::init(app.handle()).map_err(std::io::Error::other)?;

            // 主窗口为透明窗口 + CSS 圆角（见 App.scss / global.scss）：
            // macOS 的系统阴影跟随内容轮廓，开启后能贴合圆角；
            // Windows 的系统阴影按窗口矩形绘制，会带来方形阴影与 1px 白边，保持 config 里的关闭状态。
            #[cfg(target_os = "macos")]
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.set_shadow(true);
            }
            #[cfg(target_os = "macos")]
            build_macos_menu(app.handle())?;

            // ── 系统托盘 ──
            // Windows 的「最小化到托盘」会隐藏主窗口，必须提供恢复入口。
            let show_item = MenuItem::with_id(app, "tray-show", "显示主窗口", true, None::<&str>)?;
            let playback_separator = PredefinedMenuItem::separator(app)?;
            // 播放控制只广播既有 appSync 指令，播放器仍由主窗口 trackPlayer 持有。
            // 初始禁用，等 renderer 同步真实播放状态后再开放。
            let play_pause_item = MenuItem::with_id(
                app,
                commands::tray::PLAY_PAUSE_ID,
                "播放/暂停",
                false,
                None::<&str>,
            )?;
            let previous_item = MenuItem::with_id(
                app,
                commands::tray::PREVIOUS_ID,
                "上一首",
                false,
                None::<&str>,
            )?;
            let next_item =
                MenuItem::with_id(app, commands::tray::NEXT_ID, "下一首", false, None::<&str>)?;
            let lyric_separator = PredefinedMenuItem::separator(app)?;
            // 桌面歌词锁定时整窗鼠标穿透，托盘是唯一可靠的解锁入口
            let lyric_item = CheckMenuItem::with_id(
                app,
                "tray-desktop-lyric",
                "桌面歌词",
                true,
                app_config::get_config_bool("lyric.enableDesktopLyric", false),
                None::<&str>,
            )?;
            let can_lock_lyric = !lyric_window::uses_wayland();
            let lock_lyric_item = CheckMenuItem::with_id(
                app,
                "tray-lock-lyric",
                "锁定桌面歌词",
                can_lock_lyric,
                can_lock_lyric && app_config::get_config_bool("lyric.lockLyric", false),
                None::<&str>,
            )?;
            let exit_item = MenuItem::with_id(app, "tray-exit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &show_item,
                    &playback_separator,
                    &play_pause_item,
                    &previous_item,
                    &next_item,
                    &lyric_separator,
                    &lyric_item,
                    &lock_lyric_item,
                    &exit_item,
                ],
            )?;
            app.manage(commands::tray::TrayPlaybackMenu::new(
                play_pause_item,
                previous_item,
                next_item,
            ));

            let mut tray_builder = TrayIconBuilder::with_id(commands::tray::TRAY_ID)
                .menu(&menu)
                // 左键单击恢复窗口，右键才弹出菜单
                .show_menu_on_left_click(false)
                .tooltip("AnhePlayer")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "tray-show" => restore_main_window(app),
                    id if id == commands::tray::PLAY_PAUSE_ID
                        || id == commands::tray::PREVIOUS_ID
                        || id == commands::tray::NEXT_ID =>
                    {
                        commands::tray::handle_menu_event(app, id);
                    }
                    // 只写配置，窗口由主窗口控制器统一驱动，避免双驱动
                    "tray-desktop-lyric" => {
                        let next = !app_config::get_config_bool("lyric.enableDesktopLyric", false);
                        let _ = app_config::patch_config(
                            app,
                            serde_json::json!({ "lyric.enableDesktopLyric": next }),
                        );
                    }
                    "tray-lock-lyric" if can_lock_lyric => {
                        let next = !app_config::get_config_bool("lyric.lockLyric", false);
                        let _ = app_config::patch_config(
                            app,
                            serde_json::json!({ "lyric.lockLyric": next }),
                        );
                    }
                    "tray-exit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        restore_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            if let Err(err) = tray_builder.build(app) {
                if cfg!(target_os = "linux") {
                    // 桌面环境可能没有可用的托盘。主窗口仍能从任务栏找回。
                    log::warn!("[tray] system tray unavailable: {err}");
                } else {
                    return Err(err.into());
                }
            }

            // 任一入口（设置页 / 主窗口 / 歌词工具栏）改动配置后，同步托盘勾选状态
            let lyric_for_config = lyric_item.clone();
            let lock_for_config = lock_lyric_item.clone();
            app.listen("app-config-update", move |event| {
                let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
                    return;
                };
                let Some(patch) = payload.get("patch") else {
                    return;
                };
                if let Some(checked) = patch
                    .get("lyric.enableDesktopLyric")
                    .and_then(|v| v.as_bool())
                {
                    let _ = lyric_for_config.set_checked(checked);
                }
                if let Some(checked) = patch.get("lyric.lockLyric").and_then(|v| v.as_bool()) {
                    let _ = lock_for_config.set_checked(can_lock_lyric && checked);
                }
            });

            // 启动时按磁盘配置对齐一次歌词窗口（隐藏状态下也会正确设置穿透与置顶）
            let enabled = app_config::get_config_bool("lyric.enableDesktopLyric", false);
            let always_on_top = app_config::get_config_bool("lyric.alwaysOnTop", true);
            let locked = app_config::get_config_bool("lyric.lockLyric", false);
            if let Err(err) = lyric_window::sync_lyric_window(
                app.handle().clone(),
                enabled,
                always_on_top,
                locked,
            ) {
                log::warn!("[tray] sync lyric window on startup failed: {err}");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            match window.label() {
                // Windows 可以隐藏到托盘；其他平台保留系统任务栏或 Dock 恢复入口。
                "main" => {
                    if matches!(event, WindowEvent::Focused(false) | WindowEvent::Destroyed) {
                        global_shortcut::release_capture(window.app_handle());
                    }
                    // 透明窗口 + CSS 圆角：最大化 / 全屏时窗口铺满屏幕，
                    // 圆角会在屏幕四角漏出桌面，需要前端把圆角归零。
                    // 仅在状态实际变化时广播，避免拖拽缩放时高频触发 IPC。
                    if let WindowEvent::Resized(_) = event {
                        static LAST_CHROME_STATE: std::sync::atomic::AtomicU8 =
                            std::sync::atomic::AtomicU8::new(u8::MAX);
                        let maximized = window.is_maximized().unwrap_or(false);
                        let fullscreen = window.is_fullscreen().unwrap_or(false);
                        let next_state = (maximized as u8) | ((fullscreen as u8) << 1);
                        let prev_state = LAST_CHROME_STATE
                            .swap(next_state, std::sync::atomic::Ordering::Relaxed);
                        if prev_state != next_state {
                            let _ = window.emit(
                                "main-window-chrome",
                                serde_json::json!({ "maximized": maximized, "fullscreen": fullscreen }),
                            );
                        }
                        #[cfg(target_os = "macos")]
                        if let Some(menu) = window.app_handle().try_state::<MacosMenuState>() {
                            if menu
                                .last_fullscreen
                                .swap(fullscreen, std::sync::atomic::Ordering::Relaxed)
                                != fullscreen
                            {
                                let _ = menu.fullscreen_item.set_text(if fullscreen {
                                    "退出全屏幕"
                                } else {
                                    "进入全屏幕"
                                });
                            }
                        }
                    }
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        if read_close_behavior() == "exit_app" {
                            window.app_handle().exit(0);
                            return;
                        }
                        api.prevent_close();
                        #[cfg(target_os = "windows")]
                        {
                            let _ = window.hide();
                            let _ = window.set_skip_taskbar(true);
                        }
                        #[cfg(target_os = "macos")]
                        {
                            // 红灯关闭只隐藏主窗口；Dock 和托盘均保留恢复入口。
                            let _ = window.hide();
                        }
                        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
                        {
                            // Linux/Wayland 不保证托盘可用，继续保留最小化恢复入口。
                            let _ = window.minimize();
                        }
                    }
                }
                // 歌词窗口：几何变化防抖持久化 + 关闭请求拦截
                "lyric" => lyric_window::handle_lyric_window_event(window, event),
                _ => {}
            }
        })
        .build({
            let mut context = tauri::generate_context!();
            if lyric_window::uses_wayland() {
                if let Some(lyric) = context
                    .config_mut()
                    .app
                    .windows
                    .iter_mut()
                    .find(|w| w.label == "lyric")
                {
                    lyric.always_on_top = false;
                    lyric.skip_taskbar = false;
                    lyric.decorations = true;
                    lyric.transparent = false;
                    lyric.background_color = Some(tauri::utils::config::Color(18, 18, 18, 255));
                    lyric.focus = true;
                    lyric.closable = true;
                }
            }
            context
        })
        .expect("error while building anhe-player tauri application")
        .run(|_app, _event| {
            if matches!(_event, tauri::RunEvent::Exit) {
                global_shortcut::shutdown(_app);
            }
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen { .. } = _event {
                restore_macos_window(_app);
            }
        });
}
