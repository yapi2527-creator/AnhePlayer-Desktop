//! 汽水音乐账号：加密存储、车机扫码登录、只读账号歌单与 Tauri 命令。
//!
//! 安全边界：
//! - 账号 IPC 只接受可信主视图（`main`）。
//! - 凭据只保存在本机加密文件（Windows 使用 DPAPI，其他平台使用本机密钥文件的 AES-256-GCM）；
//!   扫码票据、历史会话 Cookie 等不进入日志、错误提示或前端持久化模型。
//! - 账号接口只访问固定的汽水 / 抖音官方 HTTPS 地址，禁止跟随重定向。
//! - 登录只读取账号资料与创建、收藏的歌单；播放仍交给用户导入的洛雪音源脚本。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
#[cfg(not(target_os = "windows"))]
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::WebviewWindow;

use super::fs_util::write_atomic;
use super::network;
use super::qishui_parse::{
    car_playlist_page, car_playlist_tracks, collected_playlists,
    passport_playlist_tracks as parse_passport_playlist_tracks, playlists as parse_playlists,
    profile as parse_profile, profile_from_car, valid_playlist_id, CarPlaylist,
    QishuiPlaylistTracks, QishuiPlaylistsPage, QishuiProfile,
};
use super::qishui_protocol::{
    build_query_url, car_url, common_params, cookie_has_session, create_guard, credential_expiry,
    form_body, guard_headers, qr_params, random_car_device_id, read_guard, CarCredential,
    StoredCredential, API_PREFIX, CAR_CLIENT_KEY, CAR_USER_AGENT, CLIENT_HOST, DOUYIN_HOST,
    OPEN_HOST,
};

const ACCOUNT_IPC_FORBIDDEN: &str = "ACCOUNT_IPC_FORBIDDEN";
const QISHUI_SESSION_CHANGED: &str = "QISHUI_SESSION_CHANGED";
const PC_HOST: &str = "https://api.qishui.com";
const AID: &str = "386088";
const PC_IID: &str = "27960026095955";
const VERSION_CODE: &str = "30020100";
const PC_UA: &str = "LunaPC/3.0.0(290101097)";
const MAX_BODY_BYTES: usize = 2_000_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const LOGIN_EXPIRED_CODES: [i64; 4] = [28001003, 28001007, 28001008, 10007];

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
struct DeviceIdentity {
    car_device_id: String,
}

impl DeviceIdentity {
    fn ensure_valid(&mut self) -> bool {
        if is_car_device_id(&self.car_device_id) {
            false
        } else {
            self.car_device_id = random_car_device_id();
            true
        }
    }
}

fn is_digits_of(value: &str, length: usize) -> bool {
    value.len() == length
        && value.as_bytes()[0] != b'0'
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_car_device_id(value: &str) -> bool {
    is_digits_of(value, 19)
}

/// 加密存储文件（`<userData>/qishui_account.json`）。设备身份与账号会话分开保存。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct StoredFile {
    version: u32,
    device: DeviceIdentity,
    session: Option<StoredSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSession {
    /// `dpapi:` 或 `aes:` 前缀的加密凭据（StoredCredential JSON）。
    protected: String,
    uid: String,
    nickname: String,
    avatar_url: Option<String>,
    douyin_id: String,
    is_vip: bool,
    scope: String,
}

struct Session {
    credential: StoredCredential,
    profile: QishuiProfile,
    scope: String,
    /// 只在产生这些歌单的账号会话里保留详情参数，不进入路由、历史或播放数据。
    car_playlists: HashMap<String, CarPlaylist>,
}

#[derive(Default)]
struct QishuiStateInner {
    restored: bool,
    session: Option<Session>,
    /// 会话代数：登录、退出、换号时递增，用于请求前后比对丢弃旧响应。
    generation: u64,
}

pub struct QishuiState {
    inner: Mutex<QishuiStateInner>,
    /// 串行化登录写入与请求，避免并发登录互相覆盖（tokio 锁可跨 await 持有）。
    login_lock: tokio::sync::Mutex<()>,
    storage: Mutex<Option<StoredFile>>,
}

impl Default for QishuiState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(QishuiStateInner::default()),
            login_lock: tokio::sync::Mutex::new(()),
            storage: Mutex::new(None),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn storage_path() -> PathBuf {
    let mut dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push("AnhePlayer");
    let _ = fs::create_dir_all(&dir);
    dir.push("qishui_account.json");
    dir
}

#[cfg(not(target_os = "windows"))]
fn key_path() -> PathBuf {
    let mut dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push("AnhePlayer");
    let _ = fs::create_dir_all(&dir);
    dir.push("qishui_account.key");
    dir
}

/// Windows：DPAPI（当前用户范围）保护密文。
#[cfg(target_os = "windows")]
fn protect_bytes(plain: &[u8]) -> Result<String, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: 输入输出缓冲区由本函数持有并在调用期间保持有效；成功后由 LocalFree 释放系统分配的输出。
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("无法安全保存汽水账号，请重试".to_string());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    Ok(format!("dpapi:{}", B64.encode(bytes)))
}

#[cfg(target_os = "windows")]
fn unprotect_bytes(value: &str) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let raw = B64
        .decode(value.strip_prefix("dpapi:").unwrap_or(value))
        .map_err(|_| "汽水账号凭据无效".to_string())?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: raw.len() as u32,
        pbData: raw.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: 同上；输入来自本机加密文件，输出由 LocalFree 释放。
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("汽水账号凭据无效".to_string());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    Ok(bytes)
}

#[cfg(not(target_os = "windows"))]
fn local_key() -> Result<Vec<u8>, String> {
    let path = key_path();
    if let Ok(bytes) = fs::read(&path) {
        if bytes.len() == 32 {
            return Ok(bytes);
        }
    }
    let mut key = vec![0u8; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    fs::write(&path, &key).map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(key)
}

/// 非 Windows：本机密钥文件 + AES-256-GCM。
#[cfg(not(target_os = "windows"))]
fn protect_bytes(plain: &[u8]) -> Result<String, String> {
    let key = local_key()?;
    let unbound = UnboundKey::new(&AES_256_GCM, &key)
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    let sealing = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; 12];
    SystemRandom::new()
        .fill(&mut nonce_bytes)
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut in_out = plain.to_vec();
    sealing
        .seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    let mut combined = nonce_bytes.to_vec();
    combined.extend_from_slice(&in_out);
    Ok(format!("aes:{}", B64.encode(combined)))
}

#[cfg(not(target_os = "windows"))]
fn unprotect_bytes(value: &str) -> Result<Vec<u8>, String> {
    let raw = B64
        .decode(value.strip_prefix("aes:").unwrap_or(value))
        .map_err(|_| "汽水账号凭据无效".to_string())?;
    if raw.len() < 12 + 16 {
        return Err("汽水账号凭据无效".to_string());
    }
    let key = local_key()?;
    let unbound =
        UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "汽水账号凭据无效".to_string())?;
    let opening = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&raw[..12]);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut in_out = raw[12..].to_vec();
    let plain = opening
        .open_in_place(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "汽水账号凭据无效".to_string())?;
    Ok(plain.to_vec())
}

fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    let _ = SystemRandom::new().fill(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

// ─── 存储 ───

fn load_storage_file() -> Result<StoredFile, String> {
    let path = storage_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(mut file) = serde_json::from_str::<StoredFile>(&raw) {
            if file.device.ensure_valid() {
                let _ = save_storage_file(&file);
            }
            return Ok(file);
        }
    }
    let mut file = StoredFile {
        version: 1,
        ..StoredFile::default()
    };
    file.device.ensure_valid();
    save_storage_file(&file)?;
    Ok(file)
}

fn save_storage_file(file: &StoredFile) -> Result<(), String> {
    let content = serde_json::to_string_pretty(file)
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    write_atomic(&storage_path().to_string_lossy(), content.as_bytes())
        .map_err(|_| "无法安全保存汽水账号，请重试".to_string())
}

fn credential_is_usable(credential: &StoredCredential) -> bool {
    match credential {
        StoredCredential::Car(car) => {
            !car.ticket.is_empty()
                && !car.guard_key.is_empty()
                && !car.guard_cert.is_empty()
                && !car.guard_ts_sign.is_empty()
                && !car.device_id.is_empty()
        }
        StoredCredential::Passport(passport) => {
            cookie_has_session(&passport.cookie, Some(&passport.session_id))
        }
    }
}

fn seal_credential(credential: &StoredCredential) -> Result<String, String> {
    let plain =
        serde_json::to_vec(credential).map_err(|_| "无法安全保存汽水账号，请重试".to_string())?;
    protect_bytes(&plain)
}

fn open_credential(protected: &str) -> Option<StoredCredential> {
    let plain = unprotect_bytes(protected).ok()?;
    let credential: StoredCredential = serde_json::from_slice(&plain).ok()?;
    credential_is_usable(&credential).then_some(credential)
}

/// 首次访问时读取本地加密会话并恢复设备身份。
fn restore_state(state: &QishuiState) {
    let mut inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if inner.restored {
        return;
    }
    let file = match load_storage_file() {
        Ok(file) => file,
        Err(_) => {
            inner.restored = true;
            return;
        }
    };
    if let Some(stored) = file.session.as_ref() {
        let credential = open_credential(&stored.protected);
        match credential {
            Some(credential) if !stored.uid.is_empty() && !stored.scope.is_empty() => {
                inner.session = Some(Session {
                    credential,
                    profile: QishuiProfile {
                        uid: stored.uid.clone(),
                        nickname: stored.nickname.clone(),
                        avatar_url: stored.avatar_url.clone(),
                        douyin_id: stored.douyin_id.clone(),
                        is_vip: stored.is_vip,
                    },
                    scope: stored.scope.clone(),
                    car_playlists: HashMap::new(),
                });
            }
            _ => {
                let mut cleared = file.clone();
                cleared.session = None;
                let _ = save_storage_file(&cleared);
            }
        }
    }
    *state
        .storage
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(file);
    inner.restored = true;
}

fn update_device_identity(
    state: &QishuiState,
    update: impl FnOnce(&mut DeviceIdentity),
) -> Result<DeviceIdentity, String> {
    let mut guard = state
        .storage
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let file = guard.get_or_insert_with(StoredFile::default);
    let mut next = file.device.clone();
    update(&mut next);
    if next.ensure_valid() || file.device != next {
        file.device = next.clone();
        save_storage_file(file)?;
    }
    Ok(next)
}

fn sign_in(
    state: &QishuiState,
    credential: StoredCredential,
    profile: QishuiProfile,
) -> Result<String, String> {
    if profile.uid.trim().is_empty() {
        return Err("汽水账号资料无效，请重新登录".to_string());
    }
    if !credential_is_usable(&credential) {
        return Err("登录凭证无效，请重新登录".to_string());
    }
    let protected = seal_credential(&credential)?;
    let scope = random_uuid();
    let stored = StoredSession {
        protected,
        uid: profile.uid.clone(),
        nickname: profile.nickname.clone(),
        avatar_url: profile.avatar_url.clone(),
        douyin_id: profile.douyin_id.clone(),
        is_vip: profile.is_vip,
        scope: scope.clone(),
    };
    {
        let mut guard = state
            .storage
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let file = guard.get_or_insert_with(StoredFile::default);
        let mut next = file.clone();
        next.session = Some(stored);
        save_storage_file(&next)?;
        *file = next;
    }
    let mut inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    inner.generation = inner.generation.wrapping_add(1);
    inner.session = Some(Session {
        credential,
        profile,
        scope: scope.clone(),
        car_playlists: HashMap::new(),
    });
    Ok(scope)
}

fn clear_session(state: &QishuiState) {
    {
        let mut guard = state
            .storage
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(file) = guard.as_mut() {
            if file.session.take().is_some() {
                let _ = save_storage_file(file);
            }
        }
    }
    let mut inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    inner.generation = inner.generation.wrapping_add(1);
    inner.session = None;
}

// ─── HTTP ───

#[derive(Debug)]
enum ApiError {
    Expired,
    Protocol(String),
    Network(String),
}

impl ApiError {
    fn message(self) -> String {
        match self {
            ApiError::Expired => QISHUI_SESSION_CHANGED.to_string(),
            ApiError::Protocol(message) | ApiError::Network(message) => message,
        }
    }
}

struct ClientCache {
    settings: network::ProxySettings,
    request: reqwest::Client,
}

static HTTP_CLIENTS: Mutex<Option<ClientCache>> = Mutex::new(None);

fn http_client() -> Result<reqwest::Client, ApiError> {
    let settings = network::read_settings();
    let mut cache = HTTP_CLIENTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cache
        .as_ref()
        .map_or(true, |entry| entry.settings != settings)
    {
        let client = network::apply(
            reqwest::Client::builder()
                .timeout(REQUEST_TIMEOUT)
                .connect_timeout(CONNECT_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none()),
            &settings,
        )
        .build()
        .map_err(|_| ApiError::Network("汽水账号服务暂不可用，请稍后重试".to_string()))?;
        *cache = Some(ClientCache {
            settings,
            request: client,
        });
    }
    Ok(cache
        .as_ref()
        .ok_or_else(|| ApiError::Network("汽水账号服务暂不可用，请稍后重试".to_string()))?
        .request
        .clone())
}

struct HttpResult {
    status: u16,
    body: String,
    headers: reqwest::header::HeaderMap,
}

async fn execute(
    method: reqwest::Method,
    url: &str,
    headers: &[(String, String)],
    body: Option<Vec<u8>>,
) -> Result<HttpResult, ApiError> {
    let client = http_client()?;
    let mut request = client.request(method, url);
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    if let Some(bytes) = body {
        request = request.body(bytes);
    }
    let response = request
        .send()
        .await
        .map_err(|_| ApiError::Network("汽水账号服务连接失败，请检查网络或稍后重试".to_string()))?;
    let status = response.status().as_u16();
    let response_headers = response.headers().clone();
    let bytes = response
        .bytes()
        .await
        .map_err(|_| ApiError::Network("汽水账号服务连接失败，请检查网络或稍后重试".to_string()))?;
    if bytes.len() > MAX_BODY_BYTES {
        return Err(ApiError::Protocol(
            "汽水账号服务返回的数据过大，请稍后重试".to_string(),
        ));
    }
    let body = String::from_utf8_lossy(&bytes).into_owned();
    Ok(HttpResult {
        status,
        body,
        headers: response_headers,
    })
}

fn parse_json_object(body: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(body) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

fn json_int(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|v| v as i64)),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn checked_json(response: HttpResult) -> Result<Map<String, Value>, ApiError> {
    if response.status == 401 || response.status == 403 {
        return Err(ApiError::Expired);
    }
    if !(200..300).contains(&response.status) {
        return Err(ApiError::Protocol(format!(
            "汽水账号服务请求失败（HTTP {}），请稍后重试",
            response.status
        )));
    }
    parse_json_object(&response.body).ok_or_else(|| {
        ApiError::Protocol("汽水账号服务返回了无法识别的数据，请稍后重试".to_string())
    })
}

fn check_account_status(root: &Map<String, Value>) -> Result<(), ApiError> {
    let data = root.get("data").and_then(Value::as_object);
    let candidates = [
        root.get("status_code")
            .and_then(|value| json_int(Some(value))),
        root.get("err_no").and_then(|value| json_int(Some(value))),
        root.get("status_info")
            .and_then(|info| info.get("status_code"))
            .and_then(|value| json_int(Some(value))),
        data.and_then(|d| d.get("status_code"))
            .and_then(|value| json_int(Some(value))),
        data.and_then(|d| d.get("status_info"))
            .and_then(|info| info.get("status_code"))
            .and_then(|value| json_int(Some(value))),
    ];
    let code = candidates
        .into_iter()
        .flatten()
        .find(|code| *code != 0)
        .unwrap_or(0);
    if code == 1000016 {
        return Err(ApiError::Expired);
    }
    if code != 0 {
        return Err(ApiError::Protocol(format!(
            "汽水账号服务暂不可用（状态码 {code}），请稍后重试"
        )));
    }
    Ok(())
}

fn car_error_for_code(code: i64) -> ApiError {
    if LOGIN_EXPIRED_CODES.contains(&code) {
        ApiError::Expired
    } else if code == 28035007 {
        ApiError::Protocol("授权码已过期，请重新扫码".to_string())
    } else {
        ApiError::Protocol(format!("汽水账号服务暂不可用（错误码 {code}），请稍后重试"))
    }
}

fn checked_car_json(response: HttpResult) -> Result<Map<String, Value>, ApiError> {
    let root = parse_json_object(&response.body);
    let code = root
        .as_ref()
        .and_then(|r| json_int(r.get("err_no")))
        .unwrap_or(0);
    if code != 0 {
        return Err(car_error_for_code(code));
    }
    if !(200..300).contains(&response.status) {
        return Err(ApiError::Protocol(format!(
            "汽水账号服务请求失败（HTTP {}），请稍后重试",
            response.status
        )));
    }
    let root = root.ok_or_else(|| {
        ApiError::Protocol("汽水账号服务返回了无法识别的数据，请稍后重试".to_string())
    })?;
    let nested = root
        .get("data")
        .and_then(|data| data.get("error_code"))
        .and_then(|value| json_int(Some(value)))
        .unwrap_or(0);
    if nested != 0 {
        return Err(car_error_for_code(nested));
    }
    Ok(root)
}

fn base_headers() -> Vec<(String, String)> {
    vec![
        ("User-Agent".to_string(), CAR_USER_AGENT.to_string()),
        ("Accept".to_string(), "application/json".to_string()),
    ]
}

// ─── 车机开放平台账号接口 ───

fn car_account_body(payload: &Map<String, Value>, user_id: &str) -> String {
    let mut body = payload.clone();
    let mut common = Map::new();
    if !user_id.is_empty() {
        common.insert("user_id".to_string(), Value::String(user_id.to_string()));
    }
    body.insert("common_params".to_string(), Value::Object(common));
    Value::Object(body).to_string()
}

async fn account_call(
    credential: &CarCredential,
    path: &str,
    payload: Map<String, Value>,
) -> Result<Map<String, Value>, ApiError> {
    let url = car_url(
        DOUYIN_HOST,
        &format!("{API_PREFIX}{path}"),
        &common_params(&credential.device_id),
    );
    let body = car_account_body(&payload, &credential.user_id);
    let mut headers = guard_headers(credential, path).map_err(ApiError::Protocol)?;
    headers.extend(base_headers());
    headers.push((
        "Content-Type".to_string(),
        "application/json; charset=utf-8".to_string(),
    ));
    let response = execute(
        reqwest::Method::POST,
        &url,
        &headers,
        Some(body.into_bytes()),
    )
    .await?;
    let root = checked_car_json(response)?;
    let data = root
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| root.clone());
    Ok(data)
}

async fn car_fetch_profile(credential: &CarCredential) -> Result<Map<String, Value>, ApiError> {
    let data = account_call(credential, "/me/info/", Map::new()).await?;
    let info = data
        .get("my_info")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| data.clone());
    Ok(info)
}

async fn car_profile(credential: &CarCredential) -> Result<QishuiProfile, ApiError> {
    let info = car_fetch_profile(credential).await?;
    profile_from_car(&Value::Object(info)).map_err(ApiError::Protocol)
}

async fn car_playlists_rows(
    credential: &CarCredential,
    path: &str,
    collected: bool,
) -> Result<Vec<Value>, ApiError> {
    let mut rows = Vec::new();
    let mut cursor = String::new();
    for _ in 0..20 {
        let mut payload = Map::new();
        payload.insert("count".to_string(), json!(100));
        payload.insert("cursor".to_string(), Value::String(cursor.clone()));
        if collected {
            payload.insert("item_types".to_string(), json!(["playlist"]));
        }
        let data = account_call(credential, path, payload).await?;
        let page = if collected {
            data.get("mixed_collections")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        } else {
            data.get("playlists")
                .or_else(|| data.get("playlist_list"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        for entry in page {
            let Some(item) = entry.as_object() else {
                continue;
            };
            let playlist = if collected {
                item.get("playlist")
                    .and_then(Value::as_object)
                    .or_else(|| {
                        item.get("entity")
                            .and_then(|entity| entity.get("playlist"))
                            .and_then(Value::as_object)
                    })
                    .or_else(|| item.contains_key("base_info").then_some(item))
            } else {
                item.get("playlist")
                    .and_then(Value::as_object)
                    .or(Some(item))
            };
            if let Some(playlist) = playlist {
                rows.push(Value::Object(playlist.clone()));
            }
        }
        let next = data
            .get("next_cursor")
            .map(super::qishui_protocol::value_text)
            .unwrap_or_default();
        let has_more = data
            .get("has_more")
            .map(super::qishui_protocol::value_text)
            .unwrap_or_default();
        if has_more != "true" || next.is_empty() || next == cursor {
            break;
        }
        cursor = next;
    }
    Ok(rows)
}

async fn car_playlists(
    credential: &CarCredential,
    owner_uid: &str,
) -> Result<(QishuiPlaylistsPage, Vec<CarPlaylist>), ApiError> {
    let rows = car_playlists_rows(credential, "/me/playlist/", false).await?;
    let (items, metadata) = car_playlist_page(&rows, Some(owner_uid));
    Ok((QishuiPlaylistsPage { items }, metadata))
}

async fn car_collected_playlists(
    credential: &CarCredential,
) -> Result<(QishuiPlaylistsPage, Vec<CarPlaylist>), ApiError> {
    let rows = car_playlists_rows(credential, "/me/collection/mixed/", true).await?;
    let (items, metadata) = car_playlist_page(&rows, None);
    Ok((QishuiPlaylistsPage { items }, metadata))
}

// ─── 公共目录（匿名客户端令牌，仅存内存） ───

struct TokenEntry {
    value: String,
    expires_at: u64,
}

static DIRECTORY_TOKEN: Mutex<Option<TokenEntry>> = Mutex::new(None);
/// 目录令牌刷新互斥：并发请求共用同一次刷新，锁可跨 await 持有。
static DIRECTORY_TOKEN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn directory_url(host: &str, path: &str, device_id: &str, extra: &[(String, String)]) -> String {
    let mut params = common_params(device_id);
    params.extend(extra.iter().cloned());
    car_url(host, &format!("{API_PREFIX}{path}"), &params)
}

async fn directory_call(
    method: reqwest::Method,
    url: &str,
    body: Option<String>,
    token: Option<&str>,
) -> Result<Map<String, Value>, ApiError> {
    let mut headers = vec![("User-Agent".to_string(), CAR_USER_AGENT.to_string())];
    if body.is_some() {
        headers.push((
            "Content-Type".to_string(),
            "application/json; charset=UTF-8".to_string(),
        ));
    }
    if let Some(token) = token {
        headers.push(("access-token".to_string(), token.to_string()));
    }
    let response = execute(method, url, &headers, body.map(String::into_bytes)).await?;
    if !(200..300).contains(&response.status) {
        return Err(ApiError::Protocol(format!(
            "汽水目录请求失败（HTTP {}），请稍后重试",
            response.status
        )));
    }
    let root = parse_json_object(&response.body).ok_or_else(|| {
        ApiError::Protocol("汽水目录接口返回空响应或无效数据，请稍后重试".to_string())
    })?;
    let code = json_int(root.get("err_no")).ok_or_else(|| {
        ApiError::Protocol("汽水目录接口返回了无法识别的数据，请稍后重试".to_string())
    })?;
    let nested = match root
        .get("data")
        .and_then(Value::as_object)
        .and_then(|data| data.get("error_code"))
    {
        None => 0,
        Some(value) => json_int(Some(value)).ok_or_else(|| {
            ApiError::Protocol("汽水目录接口返回了无法识别的数据，请稍后重试".to_string())
        })?,
    };
    let error_code = if code != 0 { code } else { nested };
    if error_code != 0 {
        if error_code == 28001008 {
            return Err(ApiError::Protocol("DIRECTORY_TOKEN_EXPIRED".to_string()));
        }
        return Err(ApiError::Protocol(format!(
            "汽水目录服务暂不可用（错误码 {error_code}），请稍后重试"
        )));
    }
    Ok(root)
}

async fn directory_token(device_id: &str) -> Result<TokenEntry, ApiError> {
    let _refresh = DIRECTORY_TOKEN_LOCK.lock().await;
    let now = now_ms();
    {
        let guard = DIRECTORY_TOKEN
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = guard.as_ref() {
            if entry.expires_at > now {
                return Ok(TokenEntry {
                    value: entry.value.clone(),
                    expires_at: entry.expires_at,
                });
            }
        }
    }
    let url = directory_url(
        "open.qishui.com",
        "/client/token/get/",
        device_id,
        &[("trigger_type".to_string(), "cold_start".to_string())],
    );
    let response = directory_call(reqwest::Method::GET, &url, None, None).await?;
    let value = response
        .get("client_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiError::Protocol("汽水目录客户端初始化失败，请稍后重试".to_string()))?;
    let current = now_ms();
    let server_expiry = response
        .get("expires_time")
        .map(super::qishui_protocol::value_text)
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|seconds| *seconds > 0 && *seconds < u64::MAX / 1000)
        .map(|seconds| seconds * 1000);
    if let Some(expiry) = server_expiry {
        if expiry <= current {
            return Err(ApiError::Protocol(
                "汽水目录客户端返回已过期令牌，请稍后重试".to_string(),
            ));
        }
    }
    let expires_at = server_expiry
        .map(|expiry| expiry.saturating_sub(30_000).max(current))
        .unwrap_or(current + 300_000)
        .min(current + 3_600_000);
    let entry = TokenEntry { value, expires_at };
    let mut guard = DIRECTORY_TOKEN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some(TokenEntry {
        value: entry.value.clone(),
        expires_at: entry.expires_at,
    });
    Ok(entry)
}

async fn directory_request(
    device_id: &str,
    path: &str,
    body: &Value,
) -> Result<Map<String, Value>, ApiError> {
    for attempt in 0..=1 {
        let entry = directory_token(device_id).await?;
        let url = directory_url("open.douyin.com", path, device_id, &[]);
        match directory_call(
            reqwest::Method::POST,
            &url,
            Some(body.to_string()),
            Some(&entry.value),
        )
        .await
        {
            Ok(root) => return Ok(root),
            Err(ApiError::Protocol(message)) if message == "DIRECTORY_TOKEN_EXPIRED" => {
                {
                    let _refresh = DIRECTORY_TOKEN_LOCK.lock().await;
                    let mut guard = DIRECTORY_TOKEN
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard
                        .as_ref()
                        .is_some_and(|current| current.value == entry.value)
                    {
                        *guard = None;
                    }
                }
                if attempt == 1 {
                    return Err(ApiError::Protocol(
                        "汽水目录服务暂不可用（错误码 28001008），请稍后重试".to_string(),
                    ));
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(ApiError::Protocol(
        "汽水目录客户端初始化失败，请稍后重试".to_string(),
    ))
}

/// 车机 /playlist/detail/ 是官方公共目录接口：只用公共客户端令牌，
/// 已登录时仅用 common_params.user_id 标明本人；账号票据不发送给目录接口。
async fn public_playlist_directory(
    device_id: &str,
    body: &Map<String, Value>,
    user_id: Option<&str>,
) -> Result<Map<String, Value>, ApiError> {
    let mut request = body.clone();
    let mut common = Map::new();
    if let Some(uid) = user_id.filter(|value| {
        !value.is_empty()
            && value.len() <= 512
            && !value
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control())
    }) {
        common.insert("user_id".to_string(), Value::String(uid.to_string()));
    }
    request.insert("common_params".to_string(), Value::Object(common));
    let root = directory_request(device_id, "/playlist/detail/", &Value::Object(request)).await?;
    root.get("data")
        .and_then(Value::as_object)
        .cloned()
        .ok_or_else(|| ApiError::Protocol("汽水目录未返回歌单详情，请稍后重试".to_string()))
}

// ─── 二维码授权 ───

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QishuiQrTicket {
    token: String,
    scan_url: String,
    qrcode: Option<String>,
    expires_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QishuiQrCheck {
    status: String,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    auth_code: Option<String>,
}

async fn create_qr() -> Result<QishuiQrTicket, ApiError> {
    let url = build_query_url(DOUYIN_HOST, "/oauth/get_qrcode/", &qr_params());
    let response = execute(reqwest::Method::GET, &url, &base_headers(), None).await?;
    let root = checked_car_json(response)?;
    let data = root.get("data").and_then(Value::as_object).ok_or_else(|| {
        ApiError::Protocol("汽水登录服务返回了无法识别的数据，请稍后重试".to_string())
    })?;
    let token = data
        .get("token")
        .map(super::qishui_protocol::value_text)
        .unwrap_or_default();
    if token.is_empty() {
        return Err(ApiError::Protocol(
            "汽水登录服务未返回二维码，请稍后重试".to_string(),
        ));
    }
    let scan_url = data
        .get("qrcode_index_url")
        .map(super::qishui_protocol::value_text)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::Protocol("汽水登录服务未返回二维码地址，请稍后重试".to_string())
        })?;
    let qrcode = data
        .get("qrcode")
        .map(super::qishui_protocol::value_text)
        .filter(|value| !value.is_empty());
    Ok(QishuiQrTicket {
        token,
        scan_url,
        qrcode,
        expires_at: now_ms() + 300_000,
    })
}

async fn check_qr(token: &str) -> Result<QishuiQrCheck, ApiError> {
    let mut params = qr_params();
    params.push(("token".to_string(), token.to_string()));
    params.push(("timestamp".to_string(), now_ms().to_string()));
    let url = build_query_url(DOUYIN_HOST, "/oauth/check_qrcode/", &params);
    let response = execute(reqwest::Method::GET, &url, &base_headers(), None).await?;
    let root = checked_car_json(response)?;
    let data = root.get("data").and_then(Value::as_object).ok_or_else(|| {
        ApiError::Protocol("汽水扫码服务返回了无法识别的数据，请稍后重试".to_string())
    })?;
    let text = |key: &str| {
        data.get(key)
            .map(super::qishui_protocol::value_text)
            .unwrap_or_default()
    };
    let status = text("status").to_ascii_lowercase();
    let check = match status.as_str() {
        "new" | "waiting" => QishuiQrCheck {
            status: "waiting".to_string(),
            message: "等待抖音扫码".to_string(),
            auth_code: None,
        },
        "scanned" => QishuiQrCheck {
            status: "scanned".to_string(),
            message: "已扫码，请在手机上确认授权".to_string(),
            auth_code: None,
        },
        "refused" => QishuiQrCheck {
            status: "expired".to_string(),
            message: "已在手机端拒绝授权".to_string(),
            auth_code: None,
        },
        "expired" => QishuiQrCheck {
            status: "expired".to_string(),
            message: "二维码已失效，请重新生成".to_string(),
            auth_code: None,
        },
        "confirmed" => {
            let code = if !text("code").is_empty() {
                text("code")
            } else {
                text("auth_code")
            };
            if code.is_empty() {
                QishuiQrCheck {
                    status: "failed".to_string(),
                    message: "授权码缺失，请重新扫码".to_string(),
                    auth_code: None,
                }
            } else {
                QishuiQrCheck {
                    status: "confirmed".to_string(),
                    message: "已授权，正在获取登录凭据".to_string(),
                    auth_code: Some(code),
                }
            }
        }
        _ => QishuiQrCheck {
            status: "waiting".to_string(),
            message: "等待抖音扫码".to_string(),
            auth_code: None,
        },
    };
    Ok(check)
}

async fn exchange_credential(auth_code: &str, device_id: &str) -> Result<CarCredential, ApiError> {
    let mut params = common_params(device_id);
    params.push(("auth_code".to_string(), auth_code.to_string()));
    let access_url = car_url(
        OPEN_HOST,
        &format!("{API_PREFIX}/access/code/get/"),
        &params,
    );
    let response = execute(reqwest::Method::GET, &access_url, &base_headers(), None).await?;
    let access_root = checked_car_json(response)?;
    let outer = access_root
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| access_root.clone());
    let access = outer
        .get("data")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| outer.clone());
    let text = |key: &str| {
        access
            .get(key)
            .map(super::qishui_protocol::value_text)
            .unwrap_or_default()
    };
    let access_code = text("access_code");
    if access_code.is_empty() {
        return Err(ApiError::Protocol(
            "汽水未返回访问凭据，请重新扫码".to_string(),
        ));
    }
    let open_id = if text("open_id").is_empty() {
        text("open_uid")
    } else {
        text("open_id")
    };
    let guard = create_guard().map_err(ApiError::Protocol)?;
    let ticket_url = build_query_url(
        CLIENT_HOST,
        "/passport/open/get_access_ticket/",
        &[
            ("aid".to_string(), "1128".to_string()),
            ("client_key".to_string(), CAR_CLIENT_KEY.to_string()),
            ("device_platform".to_string(), "android".to_string()),
        ],
    );
    let form = form_body(&[
        ("access_code", access_code.clone()),
        ("open_id", open_id.clone()),
    ]);
    let mut headers = base_headers();
    headers.push(("bd-ticket-guard-version".to_string(), "1".to_string()));
    headers.push(("bd-ticket-guard-client-csr".to_string(), guard.csr));
    let response = execute(
        reqwest::Method::POST,
        &ticket_url,
        &headers,
        Some(form.into_bytes()),
    )
    .await?;
    if !(200..300).contains(&response.status) {
        return Err(ApiError::Protocol(format!(
            "汽水凭据兑换失败（HTTP {}），请稍后重试",
            response.status
        )));
    }
    let guard_header = response
        .headers
        .get("bd-ticket-guard-server-data")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let guard_data = read_guard(guard_header).map_err(ApiError::Protocol)?;
    let expires_raw = access
        .get("expires_time")
        .map(super::qishui_protocol::value_text)
        .unwrap_or_default();
    Ok(CarCredential {
        ticket: guard_data.ticket,
        guard_key: guard.guard_key,
        guard_cert: guard_data.cert,
        guard_ts_sign: guard_data.ts_sign,
        access_code,
        open_id,
        device_id: device_id.to_string(),
        expires_at: credential_expiry(&expires_raw),
        user_id: String::new(),
    })
}

async fn complete_qr_login(state: &QishuiState, auth_code: &str) -> Result<QishuiProfile, String> {
    let device = update_device_identity(state, |_| {})?;
    let mut credential = exchange_credential(auth_code, &device.car_device_id)
        .await
        .map_err(ApiError::message)?;
    let profile = car_profile(&credential).await.map_err(ApiError::message)?;
    credential.user_id = profile.uid.clone();
    sign_in(state, StoredCredential::Car(credential), profile.clone())?;
    Ok(profile)
}

// ─── PC passport 账号资料与歌单（兼容已保存的历史会话凭据） ───

fn pc_headers(cookie: &str) -> Vec<(String, String)> {
    vec![
        ("User-Agent".to_string(), PC_UA.to_string()),
        (
            "Content-Type".to_string(),
            "application/json; charset=utf-8".to_string(),
        ),
        ("Cookie".to_string(), cookie.to_string()),
    ]
}

async fn passport_profile(cookie: &str) -> Result<QishuiProfile, ApiError> {
    let url = format!("{PC_HOST}/luna/pc/me?aid={AID}");
    let response = execute(reqwest::Method::GET, &url, &pc_headers(cookie), None).await?;
    let root = checked_json(response)?;
    check_account_status(&root)?;
    parse_profile(&Value::Object(root)).map_err(ApiError::Protocol)
}

async fn passport_playlists(cookie: &str) -> Result<QishuiPlaylistsPage, ApiError> {
    let url =
        format!("{PC_HOST}/luna/pc/me/playlist?aid={AID}&iid={PC_IID}&version_code={VERSION_CODE}");
    let response = execute(reqwest::Method::GET, &url, &pc_headers(cookie), None).await?;
    let root = checked_json(response)?;
    check_account_status(&root)?;
    parse_playlists(&Value::Object(root)).map_err(ApiError::Protocol)
}

async fn passport_collected_playlists(cookie: &str) -> Result<QishuiPlaylistsPage, ApiError> {
    let url = format!("{PC_HOST}/luna/pc/me/collection/mixed?aid={AID}");
    let response = execute(reqwest::Method::GET, &url, &pc_headers(cookie), None).await?;
    let root = checked_json(response)?;
    check_account_status(&root)?;
    collected_playlists(&Value::Object(root)).map_err(ApiError::Protocol)
}

fn passport_playlist_url(playlist_id: &str, cursor: Option<&str>) -> Result<String, ApiError> {
    let id = valid_playlist_id(playlist_id)
        .ok_or_else(|| ApiError::Protocol("汽水歌单参数无效".to_string()))?;
    Ok(build_query_url(
        PC_HOST,
        "/luna/pc/playlist/detail",
        &[
            ("aid".to_string(), AID.to_string()),
            ("iid".to_string(), PC_IID.to_string()),
            ("version_code".to_string(), VERSION_CODE.to_string()),
            ("playlist_id".to_string(), id),
            ("count".to_string(), "50".to_string()),
            ("cursor".to_string(), cursor.unwrap_or("").to_string()),
            ("session_id".to_string(), String::new()),
            ("reverse".to_string(), "false".to_string()),
            ("ab_param".to_string(), String::new()),
        ],
    ))
}

async fn passport_playlist_tracks(
    cookie: &str,
    playlist_id: &str,
    cursor: Option<&str>,
) -> Result<QishuiPlaylistTracks, ApiError> {
    let url = passport_playlist_url(playlist_id, cursor)?;
    let response = execute(reqwest::Method::GET, &url, &pc_headers(cookie), None).await?;
    if response.status == 403 {
        return Err(ApiError::Protocol(
            "汽水未授权读取这份歌单，请确认歌单权限".to_string(),
        ));
    }
    let root = checked_json(response)?;
    check_account_status(&root)?;
    parse_passport_playlist_tracks(&Value::Object(root), cursor).map_err(ApiError::Protocol)
}

async fn credential_profile(credential: &StoredCredential) -> Result<QishuiProfile, ApiError> {
    match credential {
        StoredCredential::Car(car) => car_profile(car).await,
        StoredCredential::Passport(passport) => passport_profile(&passport.cookie).await,
    }
}

async fn credential_playlists(
    credential: &StoredCredential,
    collected: bool,
    owner_uid: &str,
) -> Result<(QishuiPlaylistsPage, Vec<CarPlaylist>), ApiError> {
    match credential {
        StoredCredential::Car(car) => {
            if collected {
                car_collected_playlists(car).await
            } else {
                car_playlists(car, owner_uid).await
            }
        }
        StoredCredential::Passport(passport) => {
            let page = if collected {
                passport_collected_playlists(&passport.cookie).await?
            } else {
                passport_playlists(&passport.cookie).await?
            };
            Ok((page, Vec::new()))
        }
    }
}

async fn credential_playlist_tracks(
    state: &QishuiState,
    credential: &StoredCredential,
    playlist_id: &str,
    cursor: Option<&str>,
    owner_uid: &str,
) -> Result<QishuiPlaylistTracks, ApiError> {
    match credential {
        StoredCredential::Passport(passport) => {
            passport_playlist_tracks(&passport.cookie, playlist_id, cursor).await
        }
        StoredCredential::Car(car) => {
            let id = valid_playlist_id(playlist_id)
                .ok_or_else(|| ApiError::Protocol("汽水歌单参数无效".to_string()))?;
            let mut playlist = {
                let inner = state
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                inner
                    .session
                    .as_ref()
                    .and_then(|session| session.car_playlists.get(&id).cloned())
            };
            if playlist.is_none() {
                // 进程恢复时详情页可能先于歌单列表打开：只从同一账号重新取详情参数。
                let (_, created) = car_playlists(car, owner_uid).await?;
                let (_, collected) = car_collected_playlists(car).await?;
                let mut inner = state
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(session) = inner.session.as_mut() {
                    for item in created.into_iter().chain(collected.into_iter()) {
                        session.car_playlists.insert(item.item.id.clone(), item);
                    }
                    playlist = session.car_playlists.get(&id).cloned();
                }
            }
            let playlist = playlist.ok_or_else(|| {
                ApiError::Protocol("当前账号的歌单列表中没有这份歌单，请返回刷新".to_string())
            })?;
            let liked = playlist.playlist_type == Some(1);
            let current_cursor = cursor.map(str::to_string).unwrap_or_else(|| {
                if liked {
                    String::new()
                } else {
                    "0".to_string()
                }
            });
            let mut body = Map::new();
            body.insert("playlist_id".to_string(), Value::String(id));
            body.insert(
                "owner_id".to_string(),
                Value::String(playlist.owner_id.clone().unwrap_or_default()),
            );
            body.insert("count".to_string(), json!(100));
            body.insert("cursor".to_string(), Value::String(current_cursor.clone()));
            body.insert(
                "type".to_string(),
                if liked { json!(1) } else { Value::Null },
            );
            let device = {
                let guard = state
                    .storage
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard
                    .as_ref()
                    .map(|file| file.device.car_device_id.clone())
                    .unwrap_or_default()
            };
            // 明确公开的普通歌单保持匿名；其余仅在公共目录里附上本人 user_id。
            let user_id = if playlist.is_explicitly_public() {
                None
            } else {
                Some(owner_uid)
            };
            let data = public_playlist_directory(&device, &body, user_id).await?;
            car_playlist_tracks(
                &Value::Object(data),
                Some(current_cursor.as_str()),
                if cursor.is_none() {
                    playlist.item.song_count
                } else {
                    None
                },
            )
            .map_err(ApiError::Protocol)
        }
    }
}

// ─── 会话快照辅助 ───

#[derive(Clone)]
struct SessionSnapshot {
    credential: StoredCredential,
    profile: QishuiProfile,
    scope: String,
    generation: u64,
}

fn session_snapshot(
    state: &QishuiState,
    expected_scope: Option<&str>,
) -> Result<SessionSnapshot, String> {
    let inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let session = inner
        .session
        .as_ref()
        .ok_or_else(|| QISHUI_SESSION_CHANGED.to_string())?;
    if let Some(expected) = expected_scope {
        if session.scope != expected {
            return Err(QISHUI_SESSION_CHANGED.to_string());
        }
    }
    Ok(SessionSnapshot {
        credential: session.credential.clone(),
        profile: session.profile.clone(),
        scope: session.scope.clone(),
        generation: inner.generation,
    })
}

fn ensure_session_generation(
    state: &QishuiState,
    snapshot: &SessionSnapshot,
) -> Result<(), String> {
    let inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let same = inner.generation == snapshot.generation
        && inner
            .session
            .as_ref()
            .is_some_and(|session| session.scope == snapshot.scope);
    if same {
        Ok(())
    } else {
        Err(QISHUI_SESSION_CHANGED.to_string())
    }
}

/// 会话失效时清理当前账号（只清理同一 scope 的会话，避免旧请求误退出新账号）。
fn expire_session(state: &QishuiState, snapshot: &SessionSnapshot) {
    let inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let same = inner
        .session
        .as_ref()
        .is_some_and(|session| session.scope == snapshot.scope);
    drop(inner);
    if same {
        clear_session(state);
    }
}

// ─── Tauri 命令 ───

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(ACCOUNT_IPC_FORBIDDEN.to_string())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QishuiSessionView {
    profile: QishuiProfile,
    scope: String,
}

#[tauri::command]
pub async fn qishui_session(
    app: tauri::AppHandle,
    window: WebviewWindow,
    force: Option<bool>,
) -> Result<Option<QishuiSessionView>, String> {
    require_main(&window)?;
    use tauri::Manager;
    let state = app.state::<QishuiState>();
    restore_state(&state);
    let snapshot = match session_snapshot(&state, None) {
        Ok(snapshot) => snapshot,
        Err(_) => return Ok(None),
    };
    if force.unwrap_or(false) {
        match credential_profile(&snapshot.credential).await {
            Ok(profile) => {
                if ensure_session_generation(&state, &snapshot).is_err() {
                    return Ok(None);
                }
                let mut inner = state
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(session) = inner.session.as_mut() {
                    if session.scope == snapshot.scope {
                        session.profile = profile.clone();
                    }
                }
                drop(inner);
                // 同步更新持久化资料，但不改动凭据与 scope。
                {
                    let mut guard = state
                        .storage
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(file) = guard.as_mut() {
                        if let Some(stored) = file.session.as_mut() {
                            if stored.scope == snapshot.scope {
                                stored.nickname = profile.nickname.clone();
                                stored.avatar_url = profile.avatar_url.clone();
                                stored.douyin_id = profile.douyin_id.clone();
                                stored.is_vip = profile.is_vip;
                                let _ = save_storage_file(file);
                            }
                        }
                    }
                }
                return Ok(Some(QishuiSessionView {
                    profile,
                    scope: snapshot.scope,
                }));
            }
            Err(ApiError::Expired) => {
                expire_session(&state, &snapshot);
                return Ok(None);
            }
            Err(error) => return Err(error.message()),
        }
    }
    Ok(Some(QishuiSessionView {
        profile: snapshot.profile,
        scope: snapshot.scope,
    }))
}

#[tauri::command]
pub async fn qishui_login_create_qr(window: WebviewWindow) -> Result<QishuiQrTicket, String> {
    require_main(&window)?;
    create_qr().await.map_err(ApiError::message)
}

#[tauri::command]
pub async fn qishui_login_check_qr(
    window: WebviewWindow,
    token: String,
) -> Result<QishuiQrCheck, String> {
    require_main(&window)?;
    if token.trim().is_empty() || token.len() > 512 {
        return Err("汽水登录二维码参数无效".to_string());
    }
    check_qr(&token).await.map_err(ApiError::message)
}

#[tauri::command]
pub async fn qishui_login_complete(
    app: tauri::AppHandle,
    window: WebviewWindow,
    auth_code: String,
) -> Result<QishuiSessionView, String> {
    require_main(&window)?;
    use tauri::Manager;
    let state = app.state::<QishuiState>();
    restore_state(&state);
    if auth_code.trim().is_empty() || auth_code.len() > 2048 {
        return Err("授权码缺失，请重新扫码".to_string());
    }
    let _guard = state.login_lock.lock().await;
    let profile = complete_qr_login(&state, &auth_code).await?;
    let scope = session_snapshot(&state, None)?.scope;
    Ok(QishuiSessionView { profile, scope })
}

#[tauri::command]
pub async fn qishui_logout(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    use tauri::Manager;
    let state = app.state::<QishuiState>();
    restore_state(&state);
    clear_session(&state);
    Ok(())
}

#[tauri::command]
pub async fn qishui_playlists(
    app: tauri::AppHandle,
    window: WebviewWindow,
    collected: bool,
    expected_scope: String,
) -> Result<QishuiPlaylistsPage, String> {
    require_main(&window)?;
    use tauri::Manager;
    let state = app.state::<QishuiState>();
    restore_state(&state);
    let snapshot = session_snapshot(&state, Some(&expected_scope))?;
    let result = credential_playlists(&snapshot.credential, collected, &snapshot.profile.uid).await;
    match result {
        Ok((page, metadata)) => {
            ensure_session_generation(&state, &snapshot)?;
            if !metadata.is_empty() {
                let mut inner = state
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(session) = inner.session.as_mut() {
                    if session.scope == snapshot.scope {
                        for item in metadata {
                            session.car_playlists.insert(item.item.id.clone(), item);
                        }
                    }
                }
            }
            Ok(page)
        }
        Err(ApiError::Expired) => {
            expire_session(&state, &snapshot);
            Err(QISHUI_SESSION_CHANGED.to_string())
        }
        Err(error) => Err(error.message()),
    }
}

#[tauri::command]
pub async fn qishui_playlist_tracks(
    app: tauri::AppHandle,
    window: WebviewWindow,
    playlist_id: String,
    cursor: Option<String>,
    expected_scope: String,
) -> Result<QishuiPlaylistTracks, String> {
    require_main(&window)?;
    use tauri::Manager;
    let state = app.state::<QishuiState>();
    restore_state(&state);
    let snapshot = session_snapshot(&state, Some(&expected_scope))?;
    let cursor = cursor.filter(|value| !value.is_empty());
    let result = credential_playlist_tracks(
        &state,
        &snapshot.credential,
        &playlist_id,
        cursor.as_deref(),
        &snapshot.profile.uid,
    )
    .await;
    match result {
        Ok(tracks) => {
            ensure_session_generation(&state, &snapshot)?;
            Ok(tracks)
        }
        Err(ApiError::Expired) => {
            expire_session(&state, &snapshot);
            Err(QISHUI_SESSION_CHANGED.to_string())
        }
        Err(error) => Err(error.message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_identity_validates_car_device_id() {
        let mut identity = DeviceIdentity {
            car_device_id: "1234567890123456789".to_string(),
        };
        assert!(!identity.ensure_valid());
        assert_eq!(identity.car_device_id, "1234567890123456789");

        let mut broken = DeviceIdentity::default();
        assert!(broken.ensure_valid());
        assert!(is_car_device_id(&broken.car_device_id));
        assert!(!broken.ensure_valid());

        let mut leading_zero = DeviceIdentity {
            car_device_id: "0234567890123456789".to_string(),
        };
        // 首位为 0 的设备号无效，ensure_valid 会重新生成合规编号
        assert!(!is_car_device_id(&leading_zero.car_device_id));
        assert!(leading_zero.ensure_valid());
        assert!(is_car_device_id(&leading_zero.car_device_id));
        assert_ne!(leading_zero.car_device_id, "0234567890123456789");
    }

    #[test]
    fn existing_passport_session_credential_remains_usable() {
        let credential: StoredCredential = serde_json::from_str(
            r#"{"kind":"passport","cookie":"sessionid=abc123","sessionId":"abc123"}"#,
        )
        .expect("credential");
        assert!(credential_is_usable(&credential));
        match credential {
            StoredCredential::Passport(passport) => assert_eq!(passport.cookie, "sessionid=abc123"),
            _ => panic!("expected passport credential"),
        }
    }

    #[test]
    fn car_account_body_attaches_user_id_in_common_params() {
        let mut payload = Map::new();
        payload.insert("count".to_string(), json!(100));
        let with_user = car_account_body(&payload, "42");
        let parsed: Value = serde_json::from_str(&with_user).unwrap();
        assert_eq!(parsed["common_params"]["user_id"], "42");
        assert_eq!(parsed["count"], 100);

        let without_user = car_account_body(&payload, "");
        let parsed: Value = serde_json::from_str(&without_user).unwrap();
        assert!(parsed["common_params"].get("user_id").is_none());
    }

    #[test]
    fn account_status_maps_expired_and_busy_codes() {
        let ok = json!({"status_code": 0, "data": {"status_info": {"status_code": "0"}}});
        assert!(check_account_status(ok.as_object().unwrap()).is_ok());

        let expired = json!({"status_code": 1000016});
        assert!(matches!(
            check_account_status(expired.as_object().unwrap()),
            Err(ApiError::Expired)
        ));

        let busy = json!({"status_info": {"status_code": 5}});
        match check_account_status(busy.as_object().unwrap()) {
            Err(ApiError::Protocol(message)) => {
                assert!(message.contains("状态码 5"));
                assert!(message.starts_with("汽水"));
            }
            _ => panic!("expected protocol error"),
        }
    }

    #[test]
    fn passport_playlist_url_preserves_opaque_cursor() {
        let url = passport_playlist_url("9007199254740993011", Some("next/+004&")).expect("url");
        assert!(url.starts_with("https://api.qishui.com/luna/pc/playlist/detail?"));
        assert!(url.contains("playlist_id=9007199254740993011"));
        assert!(url.contains("cursor=next%2F%2B004%26"));
        assert!(passport_playlist_url("0", None).is_err());
    }
}
