use futures_util::stream::{FuturesUnordered, StreamExt};
use reqwest::header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_RANGE, RANGE};
use semver::Version;
use serde::Serialize;
use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

use super::network;

// 过渡版由旧库兼容清单接入，安装后只从新桌面仓库获取后续更新。
const MANIFEST_URL: &str =
    "https://github.com/yapi2527-creator/AnhePlayer-Desktop/releases/latest/download/latest.json";
const RELEASE_PREFIX: &str = "https://github.com/yapi2527-creator/AnhePlayer-Desktop/releases/download/";
/// 镜像优先（官方直连在部分网络下超时严重），末位保留官方地址作为兜底
const MIRRORS: &[&str] = &[
    "https://ghfast.top/",
    "https://cdn.gh-proxy.org/",
    "https://gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "",
];
const CHECK_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
/// 拿到首个有效响应后再短等其他快速镜像，兼顾最高版本比较与避免被挂起直连拖满超时
const CHECK_GRACE_WINDOW: Duration = Duration::from_millis(1200);
const PROGRESS_EVENT: &str = "app-update-progress";

/// 下载前并发测速每个源拉取 32 KB，既验证真实二进制流吞吐，又避开只回响应头但正文卡死的镜像
const PROBE_SAMPLE_BYTES: usize = 32 * 1024;
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_READ_TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_REQUEST_TIMEOUT: Duration = Duration::from_secs(4);
/// 首个镜像测速完成后再短等片刻，以便将吞吐更高的相邻快镜像排在最前
const PROBE_GRACE_WINDOW: Duration = Duration::from_millis(700);

const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const DOWNLOAD_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_LAST_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(20);
/// 存在备选源时，若连接预热后连续一个窗口平均速度低于 48 KB/s，保留已下进度并切换更快源
const SLOW_WARMUP: Duration = Duration::from_secs(4);
const SLOW_WINDOW: Duration = Duration::from_secs(4);
const MIN_FALLBACK_SPEED_BYTES_PER_SEC: u64 = 48 * 1024;
const MIN_SKIP_UNSUPPORTED_RANGE_BYTES: u64 = 256 * 1024;
const MIN_PROGRESS_FOR_MIRROR_RETRY: u64 = 256 * 1024;
const MAX_UPDATE_BYTES: usize = 256 * 1024 * 1024;
const UPDATER_HTTP_USER_AGENT: &str = concat!("AnhePlayer/", env!("CARGO_PKG_VERSION"));

#[derive(Default)]
pub struct AppUpdateState(Mutex<PendingUpdate>);

#[derive(Default)]
struct PendingUpdate {
    update: Option<Update>,
    // 仅缓存本次进程中通过签名验证的安装包，不接受前端传入文件或下载地址。
    bytes: Option<Arc<Vec<u8>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    update: Option<UpdateDetails>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateDetails {
    version: String,
    change_log: Vec<String>,
    ready: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    version: String,
    stage: &'static str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    attempt: usize,
}

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可管理应用更新".into());
    }
    Ok(())
}

fn update_info(app: &AppHandle, pending: &PendingUpdate) -> UpdateInfo {
    UpdateInfo {
        version: app.package_info().version.to_string(),
        update: pending.update.as_ref().map(|update| UpdateDetails {
            version: update.version.clone(),
            change_log: update
                .body
                .as_deref()
                .unwrap_or_default()
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(str::to_owned)
                .collect(),
            ready: pending.bytes.is_some(),
        }),
    }
}

fn selected_update(pending: &PendingUpdate, version: &str) -> Result<Update, String> {
    pending
        .update
        .as_ref()
        .filter(|update| update.version == version)
        .cloned()
        .ok_or_else(|| "更新信息已变化，请重新检查更新".into())
}

/// 镜像可能各自缓存不同版本的清单；必须比较出版本最高的一个。
fn version_is_higher(candidate: &str, current: &str) -> bool {
    match (Version::parse(candidate), Version::parse(current)) {
        (Ok(candidate), Ok(current)) => candidate > current,
        // 版本号异常时退回字符串比较，至少不能把新版本判成旧版本。
        _ => candidate > current,
    }
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
) -> Result<UpdateInfo, String> {
    ensure_main_window(&window)?;
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    if !configured {
        return Err("此构建尚未配置更新签名公钥，应用内更新暂不可用".into());
    }
    let mut pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let settings = network::read_settings();
    let mut updaters = Vec::with_capacity(MIRRORS.len());
    for mirror in MIRRORS {
        let endpoint = format!("{mirror}{MANIFEST_URL}")
            .parse()
            .map_err(|e| format!("更新源配置错误：{e}"))?;
        let updater = network::apply_updater(app.updater_builder(), &settings)
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?
            .timeout(CHECK_REQUEST_TIMEOUT)
            .header("Cache-Control", "no-cache")
            .map_err(|e| e.to_string())?
            .configure_client(|client| {
                client
                    .connect_timeout(Duration::from_secs(8))
                    .read_timeout(Duration::from_secs(15))
            })
            .build()
            .map_err(|e| e.to_string())?;
        updaters.push(updater);
    }
    // 并行检查所有源并取最高版本；不能只要第一个源成功就返回，
    // 否则前一个镜像的短期缓存会把刚发布的新版本挡掉；同时用宽限窗口避免被挂起的直连拖满整轮超时。
    let mut checks: FuturesUnordered<_> = updaters
        .iter()
        .enumerate()
        .map(|(index, updater)| async move { (index, updater.check().await) })
        .collect();
    let mut best: Option<Update> = None;
    let mut any_response = false;
    let mut last_error = String::new();
    let mut grace_deadline: Option<tokio::time::Instant> = None;

    loop {
        tokio::select! {
            item = checks.next() => {
                let Some((index, result)) = item else {
                    break;
                };
                let mirror = MIRRORS[index];
                match result {
                    Ok(Some(update)) => {
                        any_response = true;
                        if best.as_ref().is_none_or(|current| {
                            version_is_higher(&update.version, &current.version)
                        }) {
                            best = Some(update);
                        }
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + CHECK_GRACE_WINDOW);
                        }
                    }
                    Ok(None) => {
                        any_response = true;
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + CHECK_GRACE_WINDOW);
                        }
                    }
                    Err(error) => last_error = format!("{mirror}: {error}"),
                }
            }
            _ = async {
                if let Some(deadline) = grace_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                break;
            }
        }
    }

    if let Some(best) = best {
        // 已下载的包只有与最新版本一致时才保留，否则丢弃并提示新版本。
        if pending
            .update
            .as_ref()
            .is_none_or(|current| current.version != best.version)
        {
            pending.bytes = None;
        }
        pending.update = Some(best);
        return Ok(update_info(&app, &pending));
    }
    if !any_response {
        let current_version = app.package_info().version.to_string();
        if pending.bytes.is_some()
            && pending
                .update
                .as_ref()
                .is_some_and(|update| version_is_higher(&update.version, &current_version))
        {
            // 所有源都失败时，保留已验证包供离线安装。
            return Ok(update_info(&app, &pending));
        }
        pending.bytes = None;
        pending.update = None;
        log::warn!("[updater] 所有更新源检查均失败: {last_error}");
        return Err("无法获取已发布的更新信息，请检查网络后重试".into());
    }
    pending.bytes = None;
    pending.update = None;
    Ok(update_info(&app, &pending))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
}

#[derive(Debug)]
enum StreamOutcome {
    /// 已收齐完整字节（或未知总长时收到完整响应流）
    Completed,
    /// 传输中断或持续低速，保留已有可信缓冲供下一个源 Range 续传
    Interrupted(String),
    /// 当前源忽略了 Range，且已有较多已下进度；先保留进度尝试其他支持 Range 的源
    SkippedUnsupportedRange,
    /// 请求级别错误或响应不合法，未改写既有缓冲
    RetryNext(String),
    /// 服务端认为已有断点不可满足（416）
    InvalidBreakpoint(String),
}

struct ProgressEmitter<'a> {
    window: &'a WebviewWindow,
    version: &'a str,
    last_emit: Option<Instant>,
}

impl<'a> ProgressEmitter<'a> {
    fn new(window: &'a WebviewWindow, version: &'a str) -> Self {
        Self {
            window,
            version,
            last_emit: None,
        }
    }

    fn emit_downloading(
        &mut self,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        attempt: usize,
        force: bool,
    ) {
        // 合并高频网络分块事件，避免下载占用渲染线程。
        let interval_elapsed = self
            .last_emit
            .is_none_or(|prev| prev.elapsed() >= Duration::from_millis(100));
        if force || interval_elapsed || total_bytes == Some(downloaded_bytes) {
            self.last_emit = Some(Instant::now());
            let _ = self.window.emit(
                PROGRESS_EVENT,
                UpdateProgress {
                    version: self.version.to_string(),
                    stage: "downloading",
                    downloaded_bytes,
                    total_bytes,
                    attempt,
                },
            );
        }
    }

    fn emit_verifying(&self, attempt: usize) {
        // download 的完成回调发生在验签之前，此时不能宣告可安装。
        let _ = self.window.emit(
            PROGRESS_EVENT,
            UpdateProgress {
                version: self.version.to_string(),
                stage: "verifying",
                downloaded_bytes: 0,
                total_bytes: None,
                attempt,
            },
        );
    }
}

fn parse_decimal_u64(raw: &str) -> Option<u64> {
    let raw = raw.trim();
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

fn parse_content_range(value: &str) -> Option<ContentRange> {
    let mut parts = value.split_whitespace();
    let unit = parts.next()?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let range_and_total = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let (range, total) = range_and_total.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = parse_decimal_u64(start)?;
    let end = parse_decimal_u64(end)?;
    if start > end {
        return None;
    }

    let total = if total.trim() == "*" {
        None
    } else {
        Some(parse_decimal_u64(total)?)
    };
    if let Some(total) = total {
        if total == 0 || end >= total {
            return None;
        }
    }

    Some(ContentRange { start, end, total })
}

fn validate_partial_response(
    resume_from: u64,
    content_range: Option<&str>,
    content_length: Option<u64>,
    expected_total: Option<u64>,
) -> Result<u64, String> {
    let raw = content_range.ok_or_else(|| "缺少 Content-Range 响应头".to_string())?;
    let range = parse_content_range(raw).ok_or_else(|| format!("Content-Range 格式无效：{raw}"))?;
    let total = range
        .total
        .ok_or_else(|| format!("Content-Range 缺少总大小：{raw}"))?;
    if total == 0 || total > MAX_UPDATE_BYTES as u64 {
        return Err(format!("更新包大小异常：{total}"));
    }
    if let Some(expected) = expected_total {
        if expected != total {
            return Err(format!(
                "镜像返回的总大小（{total}）与之前不一致（{expected}）"
            ));
        }
    }
    if range.start != resume_from {
        return Err(format!(
            "续传起始偏移不匹配：期望 {resume_from}，实际 {}",
            range.start
        ));
    }
    if range.end.checked_add(1) != Some(total) {
        return Err(format!("续传结束偏移 {} 未覆盖至总大小 {total}", range.end));
    }
    let remaining = total
        .checked_sub(resume_from)
        .filter(|value| *value > 0)
        .ok_or_else(|| format!("起始偏移 {resume_from} 超出总大小 {total}"))?;
    if let Some(length) = content_length {
        if length != remaining {
            return Err(format!(
                "Content-Length（{length}）与剩余字节数（{remaining}）不匹配"
            ));
        }
    }
    Ok(total)
}

fn has_compressed_content_encoding(headers: &reqwest::header::HeaderMap) -> bool {
    headers.get_all(CONTENT_ENCODING).iter().any(|value| {
        !value
            .to_str()
            .is_ok_and(|encoding| encoding.trim().eq_ignore_ascii_case("identity"))
    })
}

/// 将并发测速成功的镜像按耗时从短到长排在最前，其余源按默认顺序附后兜底。
fn merge_probe_rankings(mirror_count: usize, mut successes: Vec<(usize, Duration)>) -> Vec<usize> {
    successes.sort_by_key(|(index, elapsed)| (*elapsed, *index));
    let mut ordered = Vec::with_capacity(mirror_count);
    let mut seen = HashSet::with_capacity(mirror_count);
    for (index, _) in successes {
        if index < mirror_count && seen.insert(index) {
            ordered.push(index);
        }
    }
    for index in 0..mirror_count {
        if seen.insert(index) {
            ordered.push(index);
        }
    }
    ordered
}

fn build_http_client(
    settings: &network::ProxySettings,
    connect_timeout: Duration,
    read_timeout: Duration,
    request_timeout: Option<Duration>,
) -> Result<reqwest::Client, String> {
    let mut builder = network::apply(
        // 禁止透明解压，保证 Content-Length / Range 与实际二进制流使用同一字节坐标。
        reqwest::Client::builder()
            .user_agent(UPDATER_HTTP_USER_AGENT)
            .connect_timeout(connect_timeout)
            .read_timeout(read_timeout)
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd(),
        settings,
    );
    if let Some(timeout) = request_timeout {
        builder = builder.timeout(timeout);
    }
    builder
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{e}"))
}

async fn probe_single_mirror(
    client: &reqwest::Client,
    mirror: &str,
    original_url: &str,
) -> Option<Duration> {
    let url = format!("{mirror}{original_url}");
    let started = Instant::now();
    let request = client
        .get(&url)
        .header(RANGE, format!("bytes=0-{}", PROBE_SAMPLE_BYTES - 1))
        .header(ACCEPT_ENCODING, "identity")
        .header("Cache-Control", "no-cache");

    let work = async {
        let mut response = request.send().await.ok()?;
        let status = response.status().as_u16();
        if status != 200 && status != 206 {
            return None;
        }
        if has_compressed_content_encoding(response.headers()) {
            return None;
        }
        if status == 206 {
            let content_range = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|value| value.to_str().ok());
            let range = parse_content_range(content_range?)?;
            if range.start != 0 {
                return None;
            }
        }
        let mut received = 0usize;
        while received < PROBE_SAMPLE_BYTES {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    received = received.saturating_add(chunk.len());
                    if received >= PROBE_SAMPLE_BYTES {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => return None,
            }
        }
        if received == 0 {
            return None;
        }
        Some(started.elapsed())
    };

    tokio::time::timeout(PROBE_REQUEST_TIMEOUT, work)
        .await
        .ok()
        .flatten()
}

/// 并发小分片测速，选出当前网络下真实响应和吞吐最快的镜像顺序。
async fn rank_mirrors_for_download(
    settings: &network::ProxySettings,
    original_url: &str,
) -> Vec<usize> {
    let Ok(client) = build_http_client(
        settings,
        PROBE_CONNECT_TIMEOUT,
        PROBE_READ_TIMEOUT,
        Some(PROBE_REQUEST_TIMEOUT),
    ) else {
        return (0..MIRRORS.len()).collect();
    };

    let mut probes: FuturesUnordered<_> = MIRRORS
        .iter()
        .enumerate()
        .map(|(index, mirror)| {
            let client = client.clone();
            async move {
                (
                    index,
                    probe_single_mirror(&client, mirror, original_url).await,
                )
            }
        })
        .collect();

    let mut successes = Vec::with_capacity(MIRRORS.len());
    let mut grace_deadline: Option<tokio::time::Instant> = None;

    loop {
        tokio::select! {
            item = probes.next() => {
                let Some((index, outcome)) = item else {
                    break;
                };
                if let Some(elapsed) = outcome {
                    successes.push((index, elapsed));
                    if grace_deadline.is_none() {
                        grace_deadline = Some(tokio::time::Instant::now() + PROBE_GRACE_WINDOW);
                    }
                }
            }
            _ = async {
                if let Some(deadline) = grace_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                break;
            }
        }
    }

    let ordered = merge_probe_rankings(MIRRORS.len(), successes);
    log::info!(
        "[updater] 镜像测速排序: {:?}",
        ordered
            .iter()
            .map(|&idx| if MIRRORS[idx].is_empty() {
                "direct"
            } else {
                MIRRORS[idx]
            })
            .collect::<Vec<_>>()
    );
    ordered
}

#[allow(clippy::too_many_arguments)]
async fn stream_from_mirror(
    client: &reqwest::Client,
    mirror: &str,
    original_url: &str,
    buffer: &mut Vec<u8>,
    expected_total: &mut Option<u64>,
    has_more_mirrors: bool,
    allow_resume: bool,
    attempt: usize,
    emitter: &mut ProgressEmitter<'_>,
) -> StreamOutcome {
    let url = format!("{mirror}{original_url}");
    let resume_from = if allow_resume { buffer.len() as u64 } else { 0 };
    let mut request = client.get(&url).header(ACCEPT_ENCODING, "identity");
    if resume_from > 0 {
        request = request.header(RANGE, format!("bytes={resume_from}-"));
    }

    let mut response = match tokio::time::timeout(DOWNLOAD_HANDSHAKE_TIMEOUT, request.send()).await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return StreamOutcome::RetryNext(error.to_string()),
        Err(_) => return StreamOutcome::RetryNext("连接下载源超时".into()),
    };

    let status = response.status().as_u16();
    if resume_from > 0 && status == 416 {
        return StreamOutcome::InvalidBreakpoint(format!(
            "HTTP 416：续传偏移 {resume_from} 不可用"
        ));
    }
    if !response.status().is_success() {
        return StreamOutcome::RetryNext(format!("HTTP {status}"));
    }
    if has_compressed_content_encoding(response.headers()) {
        return StreamOutcome::RetryNext("更新源返回了不支持的压缩内容".into());
    }

    let content_length = response.content_length();
    if status == 206 {
        if resume_from == 0 {
            return StreamOutcome::RetryNext("全量请求却返回 HTTP 206".into());
        }
        let content_range = response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok());
        match validate_partial_response(resume_from, content_range, content_length, *expected_total)
        {
            Ok(total) => *expected_total = Some(total),
            Err(reason) => return StreamOutcome::RetryNext(reason),
        }
    } else if status == 200 {
        if content_length.is_some_and(|len| len == 0 || len > MAX_UPDATE_BYTES as u64) {
            return StreamOutcome::RetryNext("更新包声明大小异常".into());
        }
        if resume_from > 0 {
            if has_more_mirrors && resume_from >= MIN_SKIP_UNSUPPORTED_RANGE_BYTES {
                return StreamOutcome::SkippedUnsupportedRange;
            }
            if expected_total.is_some_and(|t| content_length.is_some_and(|len| len != t)) {
                return StreamOutcome::RetryNext("更新源返回了大小不一致的完整包".into());
            }
            buffer.clear();
            if let Some(len) = content_length {
                *expected_total = Some(len);
            }
        } else if let Some(len) = content_length {
            if expected_total.is_some_and(|t| t != len) {
                return StreamOutcome::RetryNext("更新源返回了大小不一致的完整包".into());
            }
            *expected_total = Some(len);
        }
    } else {
        return StreamOutcome::RetryNext(format!("意外的状态码：HTTP {status}"));
    }

    let start_len = buffer.len() as u64;
    if start_len == 0 {
        if let Some(total) = *expected_total {
            if let Ok(cap) = usize::try_from(total) {
                if cap <= MAX_UPDATE_BYTES && buffer.capacity() < cap {
                    buffer.reserve(cap - buffer.capacity());
                }
            }
        }
    }
    emitter.emit_downloading(start_len, *expected_total, attempt, true);

    let idle_timeout = if has_more_mirrors {
        DOWNLOAD_CHUNK_IDLE_TIMEOUT
    } else {
        DOWNLOAD_LAST_CHUNK_IDLE_TIMEOUT
    };
    let connected_at = Instant::now();
    let mut window_start = connected_at;
    let mut window_bytes = 0u64;

    loop {
        match tokio::time::timeout(idle_timeout, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                let next_len = buffer.len() as u64 + chunk.len() as u64;
                if next_len > MAX_UPDATE_BYTES as u64
                    || expected_total.is_some_and(|total| next_len > total)
                {
                    // 截回进入当前镜像前的可信长度，防止污染前面已下分片。
                    buffer.truncate(start_len as usize);
                    return StreamOutcome::RetryNext("更新包接收字节数超出声明大小".into());
                }
                buffer.extend_from_slice(&chunk);
                window_bytes += chunk.len() as u64;
                emitter.emit_downloading(buffer.len() as u64, *expected_total, attempt, false);

                if has_more_mirrors && connected_at.elapsed() >= SLOW_WARMUP {
                    let window_elapsed = window_start.elapsed();
                    if window_elapsed >= SLOW_WINDOW {
                        let speed = window_bytes.saturating_mul(1000)
                            / (window_elapsed.as_millis().max(1) as u64);
                        if speed < MIN_FALLBACK_SPEED_BYTES_PER_SEC {
                            return StreamOutcome::Interrupted(format!(
                                "当前下载源速度过慢（{} KB/s），切换备用源续传",
                                speed / 1024
                            ));
                        }
                        window_start = Instant::now();
                        window_bytes = 0;
                    }
                }
            }
            Ok(Ok(None)) => {
                let current_len = buffer.len() as u64;
                if let Some(total) = *expected_total {
                    if current_len == total {
                        emitter.emit_downloading(current_len, Some(total), attempt, true);
                        return StreamOutcome::Completed;
                    }
                    return StreamOutcome::Interrupted(format!(
                        "下载流提前结束（{current_len}/{total} 字节）"
                    ));
                }
                if buffer.is_empty() {
                    return StreamOutcome::RetryNext("下载响应为空".into());
                }
                emitter.emit_downloading(current_len, None, attempt, true);
                return StreamOutcome::Completed;
            }
            Ok(Err(error)) => {
                return StreamOutcome::Interrupted(error.to_string());
            }
            Err(_) => {
                return StreamOutcome::Interrupted("下载数据超时".into());
            }
        }
    }
}

async fn download_via_ranked_mirrors(
    update: &Update,
    settings: &network::ProxySettings,
    original_url: &str,
    ordered_mirrors: &[usize],
    emitter: &mut ProgressEmitter<'_>,
) -> Result<Vec<u8>, String> {
    let client = build_http_client(
        settings,
        DOWNLOAD_CONNECT_TIMEOUT,
        DOWNLOAD_LAST_CHUNK_IDLE_TIMEOUT,
        None,
    )?;

    let mut queue: VecDeque<usize> = ordered_mirrors.iter().copied().collect();
    let mut unsupported_range_fallbacks: VecDeque<usize> = VecDeque::new();
    let mut retried_mirror = vec![false; MIRRORS.len()];
    let mut contributing_mirrors = HashSet::new();

    let mut buffer = Vec::new();
    let mut expected_total: Option<u64> = None;
    let mut attempt = 0usize;
    let mut last_error = String::new();
    let max_attempts = MIRRORS.len() * 2 + 2;

    while attempt < max_attempts {
        let Some(mirror_idx) = queue
            .pop_front()
            .or_else(|| unsupported_range_fallbacks.pop_front())
        else {
            break;
        };
        let has_more_mirrors = !queue.is_empty() || !unsupported_range_fallbacks.is_empty();
        let mirror = MIRRORS[mirror_idx];
        let before_len = buffer.len() as u64;

        let outcome = stream_from_mirror(
            &client,
            mirror,
            original_url,
            &mut buffer,
            &mut expected_total,
            has_more_mirrors,
            true,
            attempt,
            emitter,
        )
        .await;

        let delta = (buffer.len() as u64).saturating_sub(before_len);
        if delta > 0 {
            contributing_mirrors.insert(mirror_idx);
        }

        match outcome {
            StreamOutcome::Completed => {
                emitter.emit_verifying(attempt);
                match update.verify(&buffer) {
                    Ok(()) => return Ok(buffer),
                    Err(verify_err) => {
                        let was_multi_source = contributing_mirrors.len() > 1;
                        log::warn!(
                            "[updater] 签名校验失败（multi_source={was_multi_source}）: {verify_err}"
                        );
                        last_error = verify_err.to_string();
                        buffer.clear();
                        expected_total = None;
                        contributing_mirrors.clear();
                        // 若多源 Range 拼接出现不一致，从当前收尾源或后续源做一次单源全量兜底校验。
                        if was_multi_source {
                            return download_single_source_fallback(
                                update,
                                &client,
                                original_url,
                                ordered_mirrors,
                                mirror_idx,
                                attempt + 1,
                                emitter,
                            )
                            .await
                            .map_err(|fallback_err| format!("{last_error}；{fallback_err}"));
                        }
                    }
                }
            }
            StreamOutcome::Interrupted(reason) => {
                log::warn!(
                    "[updater] 镜像 {mirror} 中断（已下 {} B）: {reason}",
                    buffer.len()
                );
                last_error = reason;
                // 本次拉取到较多数据时，允许同一可用镜像稍后再补一次续传，防止只通 1 个源时半途放弃。
                if delta >= MIN_PROGRESS_FOR_MIRROR_RETRY && !retried_mirror[mirror_idx] {
                    retried_mirror[mirror_idx] = true;
                    queue.push_back(mirror_idx);
                }
            }
            StreamOutcome::SkippedUnsupportedRange => {
                log::info!("[updater] 镜像 {mirror} 不支持 Range，先保留进度尝试其他镜像");
                unsupported_range_fallbacks.push_back(mirror_idx);
            }
            StreamOutcome::InvalidBreakpoint(reason) => {
                log::warn!("[updater] 断点无效，重置后继续: {reason}");
                last_error = reason;
                buffer.clear();
                expected_total = None;
                contributing_mirrors.clear();
                if !retried_mirror[mirror_idx] {
                    retried_mirror[mirror_idx] = true;
                    queue.push_front(mirror_idx);
                }
            }
            StreamOutcome::RetryNext(reason) => {
                log::warn!("[updater] 镜像 {mirror} 不可用: {reason}");
                last_error = reason;
            }
        }
        attempt += 1;
    }

    Err(last_error)
}

/// 当多源拼接包验签失败时，清空缓冲并按「最近贡献源优先」逐个做全量单源下载与验签。
async fn download_single_source_fallback(
    update: &Update,
    client: &reqwest::Client,
    original_url: &str,
    ordered_mirrors: &[usize],
    preferred_idx: usize,
    start_attempt: usize,
    emitter: &mut ProgressEmitter<'_>,
) -> Result<Vec<u8>, String> {
    let mut fallback_order = Vec::with_capacity(ordered_mirrors.len());
    fallback_order.push(preferred_idx);
    for &idx in ordered_mirrors {
        if idx != preferred_idx {
            fallback_order.push(idx);
        }
    }

    let mut last_error = String::new();
    for (offset, mirror_idx) in fallback_order.iter().enumerate() {
        let mut buffer = Vec::new();
        let mut expected_total = None;
        let has_more = offset + 1 < fallback_order.len();
        let attempt = start_attempt + offset;
        match stream_from_mirror(
            client,
            MIRRORS[*mirror_idx],
            original_url,
            &mut buffer,
            &mut expected_total,
            has_more,
            false,
            attempt,
            emitter,
        )
        .await
        {
            StreamOutcome::Completed => {
                emitter.emit_verifying(attempt);
                match update.verify(&buffer) {
                    Ok(()) => return Ok(buffer),
                    Err(err) => last_error = err.to_string(),
                }
            }
            StreamOutcome::Interrupted(reason)
            | StreamOutcome::RetryNext(reason)
            | StreamOutcome::InvalidBreakpoint(reason) => last_error = reason,
            StreamOutcome::SkippedUnsupportedRange => {}
        }
    }
    Err(last_error)
}

#[tauri::command]
pub async fn download_app_update(
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
    version: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let mut pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let update = selected_update(&pending, &version)?;
    if pending.bytes.is_some() {
        return Ok(());
    }
    // 镜像只是传输回退，安装包始终使用应用内置公钥验证。
    let original_url = update.download_url.as_str();
    if !original_url.starts_with(RELEASE_PREFIX) {
        return Err("更新包地址不是本项目的 HTTPS 发布资产，已拒绝下载".into());
    }
    let settings = network::read_settings();
    let mut emitter = ProgressEmitter::new(&window, &version);
    emitter.emit_downloading(0, None, 0, true);

    let ordered_mirrors = rank_mirrors_for_download(&settings, original_url).await;
    match download_via_ranked_mirrors(
        &update,
        &settings,
        original_url,
        &ordered_mirrors,
        &mut emitter,
    )
    .await
    {
        Ok(bytes) => {
            pending.bytes = Some(Arc::new(bytes));
            Ok(())
        }
        Err(last_error) => Err(format!(
            "更新包下载或签名校验失败，未安装任何文件。请重试：{last_error}"
        )),
    }
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
    version: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let update = selected_update(&pending, &version)?;
    let bytes = pending
        .bytes
        .as_ref()
        .ok_or("请先下载并校验更新包")?
        .clone();
    // 持锁至安装结束，阻止并行检查/安装；失败时保留缓存，允许重试。
    tauri::async_runtime::spawn_blocking(move || update.install(bytes.as_slice()))
        .await
        .map_err(|e| format!("安装任务失败：{e}"))?
        .map_err(|e| format!("无法启动更新安装程序：{e}"))?;
    drop(pending);
    // Windows 由官方插件启动安装器并退出，安装器负责重启应用。
    if !cfg!(target_os = "windows") {
        app.restart();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_content_range_valid_and_invalid_cases() {
        assert_eq!(
            parse_content_range("bytes 0-1023/6837792"),
            Some(ContentRange {
                start: 0,
                end: 1023,
                total: Some(6837792),
            })
        );
        assert_eq!(
            parse_content_range("bytes 1024-2047/*"),
            Some(ContentRange {
                start: 1024,
                end: 2047,
                total: None,
            })
        );
        assert_eq!(parse_content_range("bytes 10-5/100"), None);
        assert_eq!(parse_content_range("bytes 0-100/100"), None);
        assert_eq!(parse_content_range("items 0-10/100"), None);
        assert_eq!(parse_content_range("bytes 0-10/100 extra"), None);
    }

    #[test]
    fn validate_partial_response_checks_offset_and_total() {
        assert_eq!(
            validate_partial_response(
                1024,
                Some("bytes 1024-6837791/6837792"),
                Some(6836768),
                Some(6837792)
            ),
            Ok(6837792)
        );
        assert!(validate_partial_response(
            1024,
            Some("bytes 512-6837791/6837792"),
            Some(6836768),
            Some(6837792)
        )
        .is_err());
        assert!(validate_partial_response(
            1024,
            Some("bytes 1024-6837791/9999999"),
            None,
            Some(6837792)
        )
        .is_err());
        assert!(validate_partial_response(
            1024,
            Some("bytes 1024-2047/6837792"),
            Some(1024),
            Some(6837792)
        )
        .is_err());
    }

    #[test]
    fn merge_probe_rankings_orders_fast_first_and_appends_rest() {
        let ranked = merge_probe_rankings(
            5,
            vec![
                (3, Duration::from_millis(90)),
                (1, Duration::from_millis(180)),
                (2, Duration::from_millis(90)),
            ],
        );
        assert_eq!(ranked, vec![2, 3, 1, 0, 4]);
    }

    #[test]
    fn version_comparison_handles_semver() {
        assert!(version_is_higher("1.0.99", "1.0.98"));
        assert!(version_is_higher("1.10.0", "1.9.9"));
        assert!(!version_is_higher("1.0.98", "1.0.98"));
    }
}
