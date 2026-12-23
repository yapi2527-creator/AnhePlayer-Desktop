//! Subsonic/OpenSubsonic 音乐服务器：加密账号、曲库读取与按需播放取流。
//!
//! 账号 IPC 只供主窗口调用；凭据保存在本机加密文件，播放 URL 仅在需要时生成，
//! 不进入曲目元数据、配置同步或诊断日志。

use futures_util::StreamExt;
use md5::{Digest, Md5};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::WebviewWindow;

use super::{fs_util::write_atomic, network};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
/// 专辑列表分页大小：列表页每页只拉取一屏封面，避免一次性并发请求数百张封面。
const ALBUM_PAGE_SIZE: u32 = 50;
/// 艺人详情并发拉取专辑曲目的最大并发数，兼顾速度与服务器负载。
const ARTIST_ALBUM_CONCURRENCY: usize = 6;
const MIN_COVER_SIZE: u32 = 64;
const MAX_COVER_SIZE: u32 = 1024;
const DEFAULT_API_VERSION: &str = "1.16.1";
const CLIENT_NAME: &str = "AnhePlayer";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthMode {
    Token,
    ApiKey,
}

impl Default for AuthMode {
    fn default() -> Self {
        Self::Token
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct AccountInput {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    pub username: String,
    pub secret: String,
    pub auth_mode: AuthMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ServerInfo {
    pub server_type: String,
    pub server_version: String,
    pub api_version: String,
    pub open_subsonic: bool,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub username: String,
    pub auth_mode: AuthMode,
    pub server_type: String,
    pub server_version: String,
    pub api_version: String,
    pub open_subsonic: bool,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccount {
    summary: AccountSummary,
    secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct StoredAccounts {
    version: u32,
    accounts: Vec<StoredAccount>,
}

#[derive(Debug, Clone)]
struct ServerAccount {
    summary: AccountSummary,
    secret: String,
}

static STORAGE: Mutex<()> = Mutex::new(());

fn storage_path() -> PathBuf {
    let mut path = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    path.push("AnhePlayer");
    let _ = fs::create_dir_all(&path);
    path.push("subsonic_servers.json");
    path
}

#[cfg(not(target_os = "windows"))]
fn key_path() -> PathBuf {
    let mut path = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    path.push("AnhePlayer");
    let _ = fs::create_dir_all(&path);
    path.push("subsonic_servers.key");
    path
}

#[cfg(target_os = "windows")]
fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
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
    // SAFETY: 入参在调用期间有效；DPAPI 返回的缓冲区随后由 LocalFree 释放。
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
        return Err("无法安全保存音乐服务器账号".into());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData as *mut core::ffi::c_void) };
    Ok(bytes)
}

#[cfg(target_os = "windows")]
fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: 密文缓冲区在调用期间有效；DPAPI 返回的缓冲区随后由 LocalFree 释放。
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
        return Err("音乐服务器账号凭据无效".into());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData as *mut core::ffi::c_void) };
    Ok(bytes)
}

#[cfg(not(target_os = "windows"))]
fn local_key() -> Result<Vec<u8>, String> {
    use ring::rand::SystemRandom;
    let path = key_path();
    if let Ok(key) = fs::read(&path) {
        if key.len() == 32 {
            return Ok(key);
        }
    }
    let mut key = vec![0u8; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "无法安全保存音乐服务器账号".to_string())?;
    fs::write(&path, &key).map_err(|_| "无法安全保存音乐服务器账号".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(key)
}

#[cfg(not(target_os = "windows"))]
fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
    let key = local_key()?;
    let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "无法安全保存音乐服务器账号")?;
    let sealing = LessSafeKey::new(key);
    let mut nonce_bytes = [0u8; 12];
    SystemRandom::new()
        .fill(&mut nonce_bytes)
        .map_err(|_| "无法安全保存音乐服务器账号")?;
    let mut bytes = plain.to_vec();
    sealing
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::empty(),
            &mut bytes,
        )
        .map_err(|_| "无法安全保存音乐服务器账号")?;
    let mut result = nonce_bytes.to_vec();
    result.extend(bytes);
    Ok(result)
}

#[cfg(not(target_os = "windows"))]
fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
    if cipher.len() < 28 {
        return Err("音乐服务器账号凭据无效".into());
    }
    let key = local_key()?;
    let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "音乐服务器账号凭据无效")?;
    let opening = LessSafeKey::new(key);
    let nonce: [u8; 12] = cipher[..12]
        .try_into()
        .map_err(|_| "音乐服务器账号凭据无效")?;
    let mut bytes = cipher[12..].to_vec();
    let plain = opening
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut bytes,
        )
        .map_err(|_| "音乐服务器账号凭据无效")?;
    Ok(plain.to_vec())
}

fn read_accounts() -> Result<Vec<ServerAccount>, String> {
    let _guard = STORAGE.lock().map_err(|_| "账号存储暂不可用")?;
    let raw = match fs::read(storage_path()) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("无法读取音乐服务器账号".into()),
    };
    let plain = unprotect(&raw)?;
    let stored: StoredAccounts =
        serde_json::from_slice(&plain).map_err(|_| "音乐服务器账号数据无效")?;
    Ok(stored
        .accounts
        .into_iter()
        .map(|item| ServerAccount {
            summary: item.summary,
            secret: item.secret,
        })
        .collect())
}

fn write_accounts(accounts: &[ServerAccount]) -> Result<(), String> {
    let _guard = STORAGE.lock().map_err(|_| "账号存储暂不可用")?;
    let stored = StoredAccounts {
        version: 1,
        accounts: accounts
            .iter()
            .map(|account| StoredAccount {
                summary: account.summary.clone(),
                secret: account.secret.clone(),
            })
            .collect(),
    };
    let plain = serde_json::to_vec(&stored).map_err(|_| "无法保存音乐服务器账号")?;
    let cipher = protect(&plain)?;
    let path = storage_path();
    let path = path.to_string_lossy();
    write_atomic(path.as_ref(), &cipher).map_err(|_| "无法保存音乐服务器账号".into())
}

fn find_account(id: &str) -> Result<ServerAccount, String> {
    read_accounts()?
        .into_iter()
        .find(|account| account.summary.id == id)
        .ok_or_else(|| "找不到此音乐服务器账号".into())
}

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "无法创建音乐服务器账号标识".to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn normalize_rest_base_url(input: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(input.trim()).map_err(|_| "服务器地址无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("服务器地址必须是有效的 HTTP 或 HTTPS 地址".into());
    }
    let path = url.path().trim_end_matches('/');
    let rest_path = if path.is_empty() {
        "/rest".to_string()
    } else if path
        .rsplit('/')
        .next()
        .is_some_and(|part| part.eq_ignore_ascii_case("rest"))
    {
        path.to_string()
    } else {
        format!("{path}/rest")
    };
    url.set_path(&rest_path);
    Ok(url)
}

fn auth_query(account: &ServerAccount) -> Result<Vec<(String, String)>, String> {
    match account.summary.auth_mode {
        AuthMode::ApiKey => Ok(vec![("apiKey".into(), account.secret.clone())]),
        AuthMode::Token => {
            let mut salt = [0u8; 12];
            SystemRandom::new()
                .fill(&mut salt)
                .map_err(|_| "无法生成音乐服务器认证参数".to_string())?;
            let salt = salt
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let mut digest = Md5::new();
            digest.update(account.secret.as_bytes());
            digest.update(salt.as_bytes());
            Ok(vec![
                ("u".into(), account.summary.username.clone()),
                ("s".into(), salt),
                ("t".into(), format!("{:x}", digest.finalize())),
            ])
        }
    }
}

fn endpoint_url(
    account: &ServerAccount,
    method: &str,
    params: &[(&str, String)],
    json_format: bool,
) -> Result<reqwest::Url, String> {
    if !method.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Err("音乐服务器操作无效".into());
    }
    let mut url = normalize_rest_base_url(&account.summary.base_url)?;
    let path = format!("{}/{}.view", url.path().trim_end_matches('/'), method);
    url.set_path(&path);
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("v", &account.summary.api_version);
        query.append_pair("c", CLIENT_NAME);
        if json_format {
            query.append_pair("f", "json");
        }
        for (key, value) in auth_query(account)? {
            query.append_pair(&key, &value);
        }
        for (key, value) in params {
            query.append_pair(key, value);
        }
    }
    Ok(url)
}

struct ClientCache {
    settings: network::ProxySettings,
    client: reqwest::Client,
}

static HTTP_CLIENTS: Mutex<Option<ClientCache>> = Mutex::new(None);

/// 复用连接池与 TLS 会话；网络代理配置变化时重建客户端。
fn http_client() -> Result<reqwest::Client, String> {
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
        .map_err(|_| "无法初始化音乐服务器网络服务".to_string())?;
        *cache = Some(ClientCache { settings, client });
    }
    cache
        .as_ref()
        .map(|entry| entry.client.clone())
        .ok_or_else(|| "无法初始化音乐服务器网络服务".to_string())
}

async fn request_bytes(url: reqwest::Url, max_bytes: usize) -> Result<(u16, Vec<u8>), String> {
    let response = http_client()?
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "application/json, audio/*, image/*, */*;q=0.8",
        )
        .header(reqwest::header::USER_AGENT, "AnhePlayer")
        .send()
        .await
        .map_err(|_| "无法连接音乐服务器".to_string())?;
    let status = response.status().as_u16();
    if response
        .content_length()
        .is_some_and(|size| size > max_bytes as u64)
    {
        return Err("音乐服务器响应超出容量限制".into());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "无法读取音乐服务器响应".to_string())?;
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err("音乐服务器响应超出容量限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((status, bytes))
}

async fn json_request(
    account: &ServerAccount,
    method: &str,
    params: &[(&str, String)],
) -> Result<Value, String> {
    let url = endpoint_url(account, method, params, true)?;
    let (status, bytes) = request_bytes(url, MAX_JSON_BYTES).await?;
    let root: Value = serde_json::from_slice(&bytes).map_err(|_| {
        if (200..300).contains(&status) {
            "音乐服务器返回的数据无法识别"
        } else {
            "音乐服务器请求失败"
        }
    })?;
    let response = root.get("subsonic-response").unwrap_or(&root);
    if response.get("status").and_then(Value::as_str) != Some("ok") {
        return Err("音乐服务器拒绝了请求，请检查账号权限".into());
    }
    Ok(response.clone())
}

fn as_objects(value: Option<&Value>) -> Vec<&Map<String, Value>> {
    match value {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_object).collect(),
        Some(Value::Object(item)) => vec![item],
        _ => Vec::new(),
    }
}

fn text<'a>(item: &'a Map<String, Value>, key: &str) -> &'a str {
    item.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(item: &Map<String, Value>, key: &str) -> Option<u64> {
    item.get(key).and_then(Value::as_u64)
}

fn opaque_cover(account_id: &str, cover_id: &str) -> Option<String> {
    if cover_id.is_empty()
        || !cover_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }
    Some(format!("subsonic-cover:{account_id}:{cover_id}"))
}

fn song_dto(
    account: &ServerAccount,
    song: &Map<String, Value>,
    parent: Option<&Map<String, Value>>,
    starred: bool,
) -> Value {
    let id = text(song, "id");
    let parent = parent.unwrap_or(song);
    let artist = text(song, "displayArtist");
    let artist = if artist.is_empty() {
        text(song, "artist")
    } else {
        artist
    };
    let album = text(song, "album");
    let album = if album.is_empty() {
        text(parent, "name")
    } else {
        album
    };
    let cover_id = {
        let value = text(song, "coverArt");
        if value.is_empty() {
            text(parent, "coverArt")
        } else {
            value
        }
    };
    json!({
        "id": id,
        "platform": format!("subsonic:{}", account.summary.id),
        "title": if text(song, "title").is_empty() { "未知歌曲" } else { text(song, "title") },
        "artist": artist,
        "album": album,
        "duration": number(song, "duration").unwrap_or(0),
        "artwork": opaque_cover(&account.summary.id, cover_id),
        "coverArtId": cover_id,
        "starred": starred || song.get("starred").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn album_dto(account: &ServerAccount, item: &Map<String, Value>) -> Value {
    let id = text(item, "id");
    json!({
        "id": id,
        "platform": format!("subsonic:{}", account.summary.id),
        "title": if text(item, "name").is_empty() { text(item, "title") } else { text(item, "name") },
        "artist": text(item, "artist"),
        "artwork": opaque_cover(&account.summary.id, text(item, "coverArt")),
        "worksNum": number(item, "songCount").unwrap_or(0),
        "description": "",
        "year": number(item, "year"),
    })
}

fn artist_dto(account: &ServerAccount, item: &Map<String, Value>) -> Value {
    json!({
        "id": text(item, "id"),
        "platform": format!("subsonic:{}", account.summary.id),
        "title": text(item, "name"),
        "name": text(item, "name"),
        "artist": text(item, "name"),
        "artwork": opaque_cover(&account.summary.id, text(item, "coverArt")),
        "worksNum": number(item, "albumCount").unwrap_or(0),
        "description": "",
    })
}

fn playlist_dto(account: &ServerAccount, item: &Map<String, Value>) -> Value {
    json!({
        "id": text(item, "id"),
        "platform": format!("subsonic:{}", account.summary.id),
        "title": if text(item, "name").is_empty() { text(item, "title") } else { text(item, "name") },
        "artist": text(item, "owner"),
        "artwork": opaque_cover(&account.summary.id, text(item, "coverArt")),
        "worksNum": number(item, "songCount").unwrap_or(0),
        "description": "",
    })
}

fn json_objects<'a>(
    envelope: &'a Value,
    container_key: &str,
    item_key: &str,
) -> Vec<&'a Map<String, Value>> {
    envelope
        .get(container_key)
        .map(|container| as_objects(container.get(item_key)))
        .unwrap_or_default()
}

async fn ping(account: &ServerAccount) -> Result<ServerInfo, String> {
    let response = json_request(account, "ping", &[]).await?;
    let mut info = ServerInfo {
        server_type: response
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        server_version: response
            .get("serverVersion")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        api_version: response
            .get("version")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_API_VERSION)
            .to_string(),
        open_subsonic: response
            .get("openSubsonic")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        extensions: Vec::new(),
    };
    if info.open_subsonic {
        let extension_account = account.clone();
        if let Ok(extension_response) =
            json_request(&extension_account, "getOpenSubsonicExtensions", &[]).await
        {
            info.extensions = as_objects(extension_response.get("openSubsonicExtensions"))
                .into_iter()
                .filter_map(|item| {
                    let name = text(item, "name");
                    (!name.is_empty()).then(|| name.to_string())
                })
                .collect();
        }
    }
    Ok(info)
}

fn account_from_input(
    input: &AccountInput,
    existing: Option<&ServerAccount>,
) -> Result<ServerAccount, String> {
    let name = input.name.trim();
    let base_url = input.base_url.trim().trim_end_matches('/');
    if name.is_empty() || base_url.is_empty() {
        return Err("请填写服务器名称和地址".into());
    }
    normalize_rest_base_url(base_url)?;
    let username = input.username.trim();
    if input.auth_mode == AuthMode::Token && username.is_empty() {
        return Err("请填写用户名".into());
    }
    let secret = if input.secret.trim().is_empty() {
        existing
            .map(|account| account.secret.clone())
            .unwrap_or_default()
    } else {
        input.secret.clone()
    };
    if secret.is_empty() {
        return Err("请填写密码或 API key".into());
    }
    let id = input
        .id
        .clone()
        .filter(|id| !id.is_empty())
        .or_else(|| existing.map(|account| account.summary.id.clone()))
        .map(Ok)
        .unwrap_or_else(random_id)?;
    Ok(ServerAccount {
        summary: AccountSummary {
            id,
            name: name.to_string(),
            base_url: base_url.to_string(),
            username: username.to_string(),
            auth_mode: input.auth_mode.clone(),
            server_type: String::new(),
            server_version: String::new(),
            api_version: DEFAULT_API_VERSION.to_string(),
            open_subsonic: false,
            extensions: Vec::new(),
        },
        secret,
    })
}

fn ensure_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("音乐服务器命令仅供主窗口使用".into())
    }
}

#[tauri::command]
pub fn subsonic_accounts(window: WebviewWindow) -> Result<Vec<AccountSummary>, String> {
    ensure_main(&window)?;
    Ok(read_accounts()?
        .into_iter()
        .map(|account| account.summary)
        .collect())
}

#[tauri::command]
pub async fn subsonic_test(
    window: WebviewWindow,
    account: AccountInput,
) -> Result<ServerInfo, String> {
    ensure_main(&window)?;
    let existing = account.id.as_deref().and_then(|id| {
        read_accounts()
            .ok()?
            .into_iter()
            .find(|item| item.summary.id == id)
    });
    let account = account_from_input(&account, existing.as_ref())?;
    ping(&account).await
}

#[tauri::command]
pub async fn subsonic_save(
    window: WebviewWindow,
    account: AccountInput,
) -> Result<AccountSummary, String> {
    ensure_main(&window)?;
    let mut accounts = read_accounts()?;
    let existing = account
        .id
        .as_deref()
        .and_then(|id| accounts.iter().find(|item| item.summary.id == id));
    let mut account = account_from_input(&account, existing)?;
    let info = ping(&account).await?;
    account.summary.server_type = info.server_type;
    account.summary.server_version = info.server_version;
    account.summary.api_version = info.api_version;
    account.summary.open_subsonic = info.open_subsonic;
    account.summary.extensions = info.extensions;
    if let Some(index) = accounts
        .iter()
        .position(|item| item.summary.id == account.summary.id)
    {
        accounts[index] = account.clone();
    } else {
        accounts.push(account.clone());
    }
    write_accounts(&accounts)?;
    Ok(account.summary)
}

#[tauri::command]
pub fn subsonic_delete(window: WebviewWindow, id: String) -> Result<(), String> {
    ensure_main(&window)?;
    let mut accounts = read_accounts()?;
    accounts.retain(|account| account.summary.id != id);
    write_accounts(&accounts)
}

async fn fetch_all_artists(account: &ServerAccount) -> Result<Vec<Value>, String> {
    let result = json_request(account, "getArtists", &[]).await?;
    let Some(container) = result.get("artists") else {
        return Ok(Vec::new());
    };
    let mut artists = as_objects(container.get("artist"));
    for index in as_objects(container.get("index")) {
        artists.extend(as_objects(index.get("artist")));
    }
    let mut seen = std::collections::HashSet::new();
    Ok(artists
        .into_iter()
        .filter(|item| seen.insert(text(item, "id").to_string()))
        .map(|item| artist_dto(account, item))
        .collect())
}

fn filter_artists_by_query(artists: Vec<Value>, query: &str) -> Vec<Value> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    artists
        .into_iter()
        .filter(|item| {
            item.get("name")
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
                .contains(&needle)
        })
        .collect()
}

fn search_params(query: &str, kind: &str) -> Vec<(&'static str, String)> {
    // 仅请求当前标签页所需类型，避免服务端白白执行多余的大表搜索。
    let (song_count, album_count, artist_count) = match kind {
        "songs" => ("100", "0", "0"),
        "albums" => ("0", "100", "0"),
        "artists" => ("0", "0", "100"),
        _ => ("100", "100", "100"),
    };
    vec![
        ("query", query.into()),
        ("songCount", song_count.into()),
        ("songOffset", "0".into()),
        ("albumCount", album_count.into()),
        ("albumOffset", "0".into()),
        ("artistCount", artist_count.into()),
        ("artistOffset", "0".into()),
    ]
}

fn clamp_cover_size(size: Option<u32>) -> Option<u32> {
    size.filter(|&value| value > 0)
        .map(|value| value.clamp(MIN_COVER_SIZE, MAX_COVER_SIZE))
}

#[tauri::command]
pub async fn subsonic_list(
    window: WebviewWindow,
    account_id: String,
    kind: String,
    offset: Option<u32>,
) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    let response = match kind.as_str() {
        "albums" => {
            let result = json_request(
                &account,
                "getAlbumList2",
                &[
                    ("type", "alphabeticalByName".into()),
                    ("size", ALBUM_PAGE_SIZE.to_string()),
                    ("offset", offset.unwrap_or(0).to_string()),
                ],
            )
            .await?;
            return Ok(json_objects(&result, "albumList2", "album")
                .into_iter()
                .map(|item| album_dto(&account, item))
                .collect());
        }
        "artists" => return fetch_all_artists(&account).await,
        "playlists" => json_request(&account, "getPlaylists", &[]).await?,
        "favorites" => {
            let result = match json_request(&account, "getStarred2", &[]).await {
                Ok(result) => result,
                Err(_) => json_request(&account, "getStarred", &[]).await?,
            };
            let mut songs = json_objects(&result, "starred2", "song");
            songs.extend(json_objects(&result, "starred", "song"));
            return Ok(songs
                .into_iter()
                .map(|item| song_dto(&account, item, None, true))
                .collect());
        }
        _ => return Err("不支持的音乐服务器曲库类型".into()),
    };
    Ok(json_objects(&response, "playlists", "playlist")
        .into_iter()
        .map(|item| playlist_dto(&account, item))
        .collect())
}

async fn search_remote(
    account: &ServerAccount,
    method: &str,
    query: &str,
    kind: &str,
) -> Result<Value, String> {
    let params = search_params(query, kind);
    json_request(account, method, &params).await
}

fn extract_search_items(account: &ServerAccount, response: &Value, kind: &str) -> Vec<Value> {
    let key = match kind {
        "songs" => "song",
        "albums" => "album",
        _ => "artist",
    };
    let mut objects = json_objects(response, "searchResult3", key);
    if objects.is_empty() {
        objects = json_objects(response, "searchResult2", key);
    }
    objects
        .into_iter()
        .map(|item| match kind {
            "songs" => song_dto(account, item, None, false),
            "albums" => album_dto(account, item),
            _ => artist_dto(account, item),
        })
        .collect()
}

#[tauri::command]
pub async fn subsonic_search(
    window: WebviewWindow,
    account_id: String,
    query: String,
    kind: String,
) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    let query = query.trim();
    match kind.as_str() {
        "songs" | "albums" | "artists" => {
            if query.is_empty() {
                return Ok(Vec::new());
            }
            let mut last_error: Option<String> = None;
            let mut any_succeeded = false;
            let mut items = match search_remote(&account, "search3", query, &kind).await {
                Ok(result) => {
                    any_succeeded = true;
                    extract_search_items(&account, &result, &kind)
                }
                Err(error) => {
                    last_error = Some(error);
                    Vec::new()
                }
            };
            // 部分服务器 search3 对中文/子串支持不完整，返回空或失败时回退 search2。
            if items.is_empty() {
                match search_remote(&account, "search2", query, &kind).await {
                    Ok(result) => {
                        any_succeeded = true;
                        items = extract_search_items(&account, &result, &kind);
                    }
                    Err(error) => {
                        if last_error.is_none() {
                            last_error = Some(error);
                        }
                    }
                }
            }
            // 艺人搜索仍为空时兜底全量艺人列表本地子串匹配，兼容中文分词与非前缀搜索。
            if items.is_empty() && kind == "artists" {
                match fetch_all_artists(&account).await {
                    Ok(all_artists) => return Ok(filter_artists_by_query(all_artists, query)),
                    Err(error) => {
                        if last_error.is_none() {
                            last_error = Some(error);
                        }
                    }
                }
            }
            if items.is_empty() && !any_succeeded {
                if let Some(error) = last_error {
                    return Err(error);
                }
            }
            Ok(items)
        }
        "playlists" | "favorites" => {
            let values = subsonic_list(window, account_id, kind.clone(), None).await?;
            let needle = query.to_lowercase();
            Ok(values
                .into_iter()
                .filter(|item| {
                    needle.is_empty()
                        || item
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_lowercase()
                            .contains(&needle)
                        || item
                            .get("artist")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_lowercase()
                            .contains(&needle)
                })
                .collect())
        }
        _ => Err("不支持的音乐服务器搜索类型".into()),
    }
}

#[tauri::command]
pub async fn subsonic_detail(
    window: WebviewWindow,
    account_id: String,
    kind: String,
    item_id: String,
) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    let (method, params, key) = match kind.as_str() {
        "albums" => ("getAlbum", vec![("id", item_id)], "song"),
        "artists" => ("getArtist", vec![("id", item_id)], "artist"),
        "playlists" => ("getPlaylist", vec![("id", item_id)], "playlist"),
        _ => return Err("不支持的音乐服务器详情类型".into()),
    };
    let param_refs = params
        .iter()
        .map(|(key, value)| (*key, value.clone()))
        .collect::<Vec<_>>();
    let response = json_request(&account, method, &param_refs).await?;
    if kind == "artists" {
        let artist = response
            .get("artist")
            .and_then(Value::as_object)
            .ok_or("音乐服务器艺人信息无效")?;
        let album_ids = as_objects(artist.get("album"))
            .into_iter()
            .take(40)
            .filter_map(|album| album.get("id").and_then(Value::as_str).map(str::to_string))
            .collect::<Vec<_>>();
        let account_ref = &account;
        let album_results = futures_util::stream::iter(album_ids)
            .map(|album_id| async move {
                json_request(account_ref, "getAlbum", &[("id", album_id)]).await
            })
            .buffered(ARTIST_ALBUM_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        let mut songs = Vec::new();
        for album_result in album_results.into_iter().flatten() {
            if let Some(album_data) = album_result.get("album").and_then(Value::as_object) {
                songs.extend(
                    as_objects(album_data.get("song"))
                        .into_iter()
                        .map(|item| song_dto(&account, item, Some(album_data), false)),
                );
            }
        }
        return Ok(songs);
    }
    let container_key = if kind == "albums" {
        "album"
    } else {
        "playlist"
    };
    let parent = response.get(container_key).and_then(Value::as_object);
    let song_key = if kind == "albums" { key } else { "entry" };
    Ok(parent
        .map(|container| {
            as_objects(container.get(song_key))
                .into_iter()
                .map(|song| song_dto(&account, song, Some(container), false))
                .collect()
        })
        .unwrap_or_default())
}

#[tauri::command]
pub async fn subsonic_stream_url(
    window: WebviewWindow,
    account_id: String,
    song_id: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    endpoint_url(
        &account,
        "stream",
        &[("id", song_id), ("format", "raw".into())],
        true,
    )
    .map(|url| url.to_string())
}

/// 封面以原始字节返回，避免 `Vec<u8>` 被序列化成 JSON 数字数组撑爆 IPC 与渲染内存。
#[tauri::command]
pub async fn subsonic_cover(
    window: WebviewWindow,
    account_id: String,
    cover_id: String,
    size: Option<u32>,
) -> Result<tauri::ipc::Response, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    if cover_id.is_empty()
        || !cover_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("封面编号无效".into());
    }
    let mut params = vec![("id", cover_id)];
    if let Some(clamped) = clamp_cover_size(size) {
        params.push(("size", clamped.to_string()));
    }
    let url = endpoint_url(&account, "getCoverArt", &params, false)?;
    let (status, bytes) = request_bytes(url, MAX_COVER_BYTES).await?;
    if !(200..300).contains(&status) {
        return Err("音乐服务器封面请求失败".into());
    }
    let is_image = bytes.starts_with(&[0xff, 0xd8])
        || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP");
    if !is_image {
        return Err("音乐服务器没有返回有效封面".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

fn format_lrc_timestamp(ms: u64) -> String {
    let total_secs = ms / 1000;
    let mins = total_secs / 60;
    let secs = total_secs % 60;
    let millis = ms % 1000;
    format!("[{mins:02}:{secs:02}.{millis:03}]")
}

fn is_main_lyric(entry: &Map<String, Value>) -> bool {
    let kind = text(entry, "kind");
    kind.is_empty() || kind.eq_ignore_ascii_case("main")
}

fn has_lyric_lines(entry: &Map<String, Value>) -> bool {
    as_objects(entry.get("line"))
        .iter()
        .any(|line| !text(line, "value").trim().is_empty())
}

fn extract_structured_lyrics(response: &Value) -> Option<String> {
    let list = response.get("lyricsList")?;
    let entries = as_objects(list.get("structuredLyrics"));
    // 优先选择主歌词且带时间轴的条目；跳过明确标记为翻译/音译的独立轨道
    let chosen = entries
        .iter()
        .copied()
        .find(|entry| {
            is_main_lyric(entry)
                && entry.get("synced").and_then(Value::as_bool) == Some(true)
                && has_lyric_lines(entry)
        })
        .or_else(|| {
            entries.iter().copied().find(|entry| {
                entry.get("synced").and_then(Value::as_bool) == Some(true) && has_lyric_lines(entry)
            })
        })
        .or_else(|| {
            entries
                .iter()
                .copied()
                .find(|entry| is_main_lyric(entry) && has_lyric_lines(entry))
        })
        .or_else(|| entries.iter().copied().find(|entry| has_lyric_lines(entry)))?;

    let synced = chosen
        .get("synced")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let offset = chosen.get("offset").and_then(Value::as_i64).unwrap_or(0);
    let lines = as_objects(chosen.get("line"));
    let mut has_text = false;
    let rendered = lines
        .into_iter()
        .filter_map(|line| {
            let value = text(line, "value").trim_end_matches(['\r', '\n']);
            if synced {
                let start = line.get("start").and_then(Value::as_i64)?;
                if !value.trim().is_empty() {
                    has_text = true;
                }
                // OpenSubsonic 规定 offset 单位为 ms，正值表示歌词提前出现
                let adjusted = start.saturating_sub(offset).max(0) as u64;
                Some(format!("{}{}", format_lrc_timestamp(adjusted), value))
            } else {
                if !value.trim().is_empty() {
                    has_text = true;
                }
                Some(value.to_string())
            }
        })
        .collect::<Vec<_>>();
    has_text.then(|| rendered.join("\n"))
}

#[tauri::command]
pub async fn subsonic_lyrics(
    window: WebviewWindow,
    account_id: String,
    song_id: String,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    // 优先使用 OpenSubsonic getLyricsBySongId，兼容 Navidrome 等伺服同步/内嵌歌词
    let by_song_id = json_request(&account, "getLyricsBySongId", &[("id", song_id.clone())]).await;
    if let Ok(response) = &by_song_id {
        if let Some(lyrics) = extract_structured_lyrics(response) {
            return Ok(Some(lyrics));
        }
    }
    let song = match json_request(&account, "getSong", &[("id", song_id)]).await {
        Ok(song) => song,
        Err(error) => {
            return if by_song_id.is_ok() {
                Ok(None)
            } else {
                Err(error)
            };
        }
    };
    let Some(song) = song.get("song").and_then(Value::as_object) else {
        return Ok(None);
    };
    let artist = {
        let value = text(song, "artist");
        if value.is_empty() {
            text(song, "displayArtist")
        } else {
            value
        }
    };
    let title = text(song, "title");
    if artist.is_empty() || title.is_empty() {
        return Ok(None);
    }
    let response = match json_request(
        &account,
        "getLyrics",
        &[("artist", artist.into()), ("title", title.into())],
    )
    .await
    {
        Ok(response) => response,
        Err(error) => {
            return if by_song_id.is_ok() {
                Ok(None)
            } else {
                Err(error)
            };
        }
    };
    let lyrics = response.get("lyrics").and_then(Value::as_object);
    Ok(lyrics
        .and_then(|item| {
            ["value", "content", "text"].iter().find_map(|key| {
                item.get(*key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
            })
        })
        .map(str::to_string))
}

#[tauri::command]
pub async fn subsonic_star(
    window: WebviewWindow,
    account_id: String,
    song_id: String,
    starred: bool,
) -> Result<(), String> {
    ensure_main(&window)?;
    let account = find_account(&account_id)?;
    let method = if starred { "star" } else { "unstar" };
    json_request(&account, method, &[("id", song_id)]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_cover_size, extract_structured_lyrics, filter_artists_by_query,
        normalize_rest_base_url, search_params, AccountSummary, AuthMode, ServerAccount,
    };
    use serde_json::json;

    #[test]
    fn normalize_rest_base_url_preserves_context_path() {
        assert_eq!(
            normalize_rest_base_url("https://music.example")
                .unwrap()
                .as_str(),
            "https://music.example/rest"
        );
        assert_eq!(
            normalize_rest_base_url("https://music.example/navidrome/")
                .unwrap()
                .as_str(),
            "https://music.example/navidrome/rest"
        );
        assert_eq!(
            normalize_rest_base_url("https://music.example/navidrome/rest")
                .unwrap()
                .as_str(),
            "https://music.example/navidrome/rest"
        );
        assert!(normalize_rest_base_url("ftp://music.example").is_err());
        assert!(normalize_rest_base_url("https://user:pass@music.example").is_err());
    }

    #[test]
    fn api_key_auth_does_not_require_username() {
        let account = ServerAccount {
            summary: AccountSummary {
                id: "id".into(),
                name: "n".into(),
                base_url: "https://music.example".into(),
                username: String::new(),
                auth_mode: AuthMode::ApiKey,
                server_type: String::new(),
                server_version: String::new(),
                api_version: "1.16.1".into(),
                open_subsonic: false,
                extensions: vec![],
            },
            secret: "secret".into(),
        };
        let url = super::endpoint_url(&account, "ping", &[], true).unwrap();
        let pairs = url
            .query_pairs()
            .map(|(key, _)| key.to_string())
            .collect::<Vec<_>>();
        assert!(pairs.iter().any(|key| key == "apiKey"));
        assert!(!pairs
            .iter()
            .any(|key| matches!(key.as_str(), "u" | "p" | "s" | "t")));
    }

    #[test]
    fn search_params_scopes_counts_to_kind() {
        let params = search_params("周杰伦", "artists");
        assert!(params.contains(&("songCount", "0".into())));
        assert!(params.contains(&("albumCount", "0".into())));
        assert!(params.contains(&("artistCount", "100".into())));

        let song_params = search_params("七里香", "songs");
        assert!(song_params.contains(&("songCount", "100".into())));
        assert!(song_params.contains(&("albumCount", "0".into())));
        assert!(song_params.contains(&("artistCount", "0".into())));
    }

    #[test]
    fn filter_artists_matches_cjk_and_case_insensitive_substring() {
        let artists = vec![
            json!({ "id": "1", "name": "周杰伦", "title": "周杰伦" }),
            json!({ "id": "2", "name": "Jay Chou / 周杰伦", "title": "Jay Chou / 周杰伦" }),
            json!({ "id": "3", "name": "林俊杰", "title": "林俊杰" }),
        ];
        let matched = filter_artists_by_query(artists.clone(), "杰伦");
        assert_eq!(matched.len(), 2);
        let matched_en = filter_artists_by_query(artists, "jay");
        assert_eq!(matched_en.len(), 1);
        assert_eq!(matched_en[0]["id"], "2");
    }

    #[test]
    fn clamp_cover_size_bounds_values() {
        assert_eq!(clamp_cover_size(None), None);
        assert_eq!(clamp_cover_size(Some(0)), None);
        assert_eq!(clamp_cover_size(Some(16)), Some(64));
        assert_eq!(clamp_cover_size(Some(300)), Some(300));
        assert_eq!(clamp_cover_size(Some(4096)), Some(1024));
    }

    #[test]
    fn extract_structured_lyrics_prefers_synced_main_and_applies_offset() {
        let response = json!({
            "lyricsList": {
                "structuredLyrics": [
                    {
                        "kind": "main",
                        "synced": false,
                        "line": [{ "value": "plain line" }]
                    },
                    {
                        "kind": "translation",
                        "synced": true,
                        "line": [{ "start": 1000, "value": "翻译" }]
                    },
                    {
                        "kind": "main",
                        "synced": true,
                        "offset": 200,
                        "line": [
                            { "start": 100, "value": "前奏" },
                            { "start": 2500, "value": "第一句" }
                        ]
                    }
                ]
            }
        });
        assert_eq!(
            extract_structured_lyrics(&response).as_deref(),
            Some("[00:00.000]前奏\n[00:02.300]第一句")
        );
    }

    #[test]
    fn extract_structured_lyrics_falls_back_to_unsynced_and_ignores_empty() {
        let unsynced = json!({
            "lyricsList": {
                "structuredLyrics": [
                    {
                        "synced": false,
                        "line": [{ "value": "line 1" }, { "value": "line 2" }]
                    }
                ]
            }
        });
        assert_eq!(
            extract_structured_lyrics(&unsynced).as_deref(),
            Some("line 1\nline 2")
        );

        let empty = json!({
            "lyricsList": {
                "structuredLyrics": [
                    { "synced": true, "line": [{ "start": 0, "value": "   " }] }
                ]
            }
        });
        assert_eq!(extract_structured_lyrics(&empty), None);
    }
}
