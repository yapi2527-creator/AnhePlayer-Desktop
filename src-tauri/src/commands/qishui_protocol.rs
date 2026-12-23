//! 汽水车机开放平台协议：设备身份、二维码授权参数、ticket-guard 客户端证书与签名。
//!
//! 常量与字段形状照移动端 QishuiCarProtocol 移植；不包含网络 IO，
//! 便于用非 UI 单元测试验证编码与解析。

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub const CAR_CLIENT_KEY: &str = "aw4bbxfujo741d09";
pub const CAR_AID: &str = "1128";
pub const CAR_APP_AID: &str = "765213";
pub const CAR_SDK_AID: &str = "753999";
pub const OPEN_HOST: &str = "https://open.qishui.com";
pub const DOUYIN_HOST: &str = "https://open.douyin.com";
pub const CLIENT_HOST: &str = "https://open-client.douyin.com";
pub const API_PREFIX: &str = "/api/luna/v1/platform";
pub const CAR_USER_AGENT: &str = "LunaOpenSDK/1.0.10";
const SCOPE: &str =
    "user_info,luna.openapi.platform.interaction,luna.openapi.platform.me_tab,luna.commerce.openapi_platform.vip_info";
const CUSTOMIZE_PARAMS: &str = r#"{"source":"pc_auth","not_skip_confirm":"true"}"#;
const SIGNATURE: &str = "cf9024ea72d9c71813238b13ea107a3d";
/// md5("com.luna.music.car")，汽水车机 App 的固定应用标识。
pub const APP_IDENTITY: &str = "82a0737a3f8d93d9958c8a7938bbc365";

/// 车机公共目录与账号接口共用的公共查询参数。
pub fn common_params(device_id: &str) -> Vec<(String, String)> {
    let pairs = [
        ("aid", CAR_APP_AID),
        ("app_id", CAR_APP_AID),
        ("app_name", "byte_autoservice_lite"),
        ("version_code", "100010"),
        ("version_name", "1.0.10"),
        ("channel", "bydSong"),
        ("sdk_aid", CAR_SDK_AID),
        ("caller_name", "luna_open_sdk"),
        ("sdk_version_code", "100000100"),
        ("sdk_version_name", "0.0.1"),
        ("sdk_channel", "Test"),
        ("vehicle_type", "BYD"),
        ("device_brand", "BYD"),
        ("device_type", "BYD"),
        ("device_platform", "android"),
        ("resolution", "1920x1080"),
        ("os_version", "13"),
        ("ac", "wifi"),
    ];
    let mut result: Vec<(String, String)> = pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
    for key in ["device_id", "did", "iid"] {
        result.push((key.to_string(), device_id.to_string()));
    }
    result.push(("vehicle_id".to_string(), format!("qishui-{device_id}")));
    result
}

/// 抖音 OAuth 出码/轮询参数（纯 query，不附加车机接口的 _timestamp/_nonce）。
pub fn qr_params() -> Vec<(String, String)> {
    let pairs = [
        ("aid", CAR_AID),
        ("client_key", CAR_CLIENT_KEY),
        ("scope", SCOPE),
        ("state", ""),
        ("next", ""),
        ("jump_type", "native"),
        ("optional_scope_check", ""),
        ("optional_scope_uncheck", ""),
        ("customize_params", CUSTOMIZE_PARAMS),
        ("source_from", "native"),
        ("device_platform", "android"),
        ("app_identity", APP_IDENTITY),
        ("signature", SIGNATURE),
    ];
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

/// 与 Kotlin URLEncoder 对齐：空格编码为 `+`，其余按 UTF-8 百分号编码。
pub fn form_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let ch = *byte;
        if ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.' | b'*') {
            out.push(ch as char);
        } else if ch == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{ch:02X}"));
        }
    }
    out
}

/// HttpUrl 口径（空格为 `%20`），用于已有 PC 会话与 OAuth 地址。
pub fn build_query_url(host: &str, path: &str, params: &[(String, String)]) -> String {
    let query = params
        .iter()
        .map(|(key, value)| format!("{}={}", query_encode(key), query_encode(value)))
        .collect::<Vec<_>>()
        .join("&");
    format!("{host}{path}?{query}")
}

/// 车机账号/目录接口地址：附加 `_timestamp` 与 `_nonce`。
pub fn car_url(host: &str, path: &str, params: &[(String, String)]) -> String {
    let mut all = params.to_vec();
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    all.push(("_timestamp".to_string(), timestamp.to_string()));
    let mut nonce_bytes = [0u8; 2];
    let _ = SystemRandom::new().fill(&mut nonce_bytes);
    let nonce = u16::from_le_bytes(nonce_bytes);
    all.push(("_nonce".to_string(), nonce.to_string()));
    build_query_url(host, path, &all)
}

/// OAuth 凭据兑换表单体：保持字段顺序。
pub fn form_body(values: &[(&str, String)]) -> String {
    values
        .iter()
        .map(|(name, value)| format!("{}={}", form_encode(name), form_encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

/// 首位非 0 的纯数字编号。
pub fn random_digits(length: usize) -> String {
    let mut bytes = vec![0u8; length];
    let _ = SystemRandom::new().fill(&mut bytes);
    let mut out = String::with_capacity(length);
    for (index, byte) in bytes.iter().enumerate() {
        let digit = if index == 0 {
            (byte % 9) + 1
        } else {
            byte % 10
        };
        out.push(char::from(b'0' + digit));
    }
    out
}

pub fn random_car_device_id() -> String {
    random_digits(19)
}

/// ticket-guard 客户端证书请求结果；`guard_key` 为 PKCS#8 DER 的 base64。
pub struct CarGuard {
    pub guard_key: String,
    pub csr: String,
}

/// 生成一张 P-256 私钥与 PKCS#10 CSR（bd-ticket-guard 客户端证书请求）。
pub fn create_guard() -> Result<CarGuard, String> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .map_err(|_| "生成汽水安全凭据失败".to_string())?;
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|_| "生成汽水安全凭据失败".to_string())?;
    let subject = der(
        0x30,
        &[
            der(
                0x31,
                &[der(
                    0x30,
                    &[der_raw(6, &[0x55, 4, 3]), der_raw(12, b"bd-ticket-guard")],
                )],
            ),
            der(
                0x31,
                &[der(0x30, &[der_raw(6, &[0x55, 4, 11]), der_raw(12, b"")])],
            ),
            der(
                0x31,
                &[der(0x30, &[der_raw(6, &[0x55, 4, 10]), der_raw(12, b"")])],
            ),
        ],
    );
    let algorithm = der(
        0x30,
        &[der_raw(
            6,
            &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
        )],
    );
    // ring 只暴露未压缩 EC 点；CSR 需要完整的 SubjectPublicKeyInfo（ecPublicKey + prime256v1）。
    let spki_algorithm = der(
        0x30,
        &[
            der_raw(6, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]),
            der_raw(6, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]),
        ],
    );
    let public_point = key_pair.public_key().as_ref();
    let mut spki_point = Vec::with_capacity(public_point.len() + 1);
    spki_point.push(0);
    spki_point.extend_from_slice(public_point);
    let spki = der(0x30, &[spki_algorithm, der_raw(3, &spki_point)]);
    // CertificationRequestInfo = version + subject + SubjectPublicKeyInfo + attributes。
    let info = der(0x30, &[der_raw(2, &[0]), subject, spki, der_raw(0xa0, &[])]);
    let signature = key_pair
        .sign(&rng, &info)
        .map_err(|_| "生成汽水安全凭据失败".to_string())?;
    let mut signature_bits = Vec::with_capacity(signature.as_ref().len() + 1);
    signature_bits.push(0);
    signature_bits.extend_from_slice(signature.as_ref());
    let request = der(0x30, &[info, algorithm, der_raw(3, &signature_bits)]);
    let b64 = B64.encode(&request);
    let lines: Vec<&str> = b64
        .as_bytes()
        .chunks(64)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or(""))
        .collect();
    let pem = format!(
        "-----BEGIN CERTIFICATE REQUEST-----\n{}\n-----END CERTIFICATE REQUEST-----\n",
        lines.join("\n")
    );
    Ok(CarGuard {
        guard_key: B64.encode(pkcs8.as_ref()),
        // 官方协议要求该头是「PEM 文本再 base64」，不是 DER 的 base64。
        csr: B64.encode(pem.as_bytes()),
    })
}

fn der(tag: u8, values: &[Vec<u8>]) -> Vec<u8> {
    let content: Vec<u8> = values
        .iter()
        .flat_map(|value| value.iter().copied())
        .collect();
    der_raw(tag, &content)
}

fn der_raw(tag: u8, content: &[u8]) -> Vec<u8> {
    let length = content.len();
    let mut out = Vec::with_capacity(length + 6);
    out.push(tag);
    if length < 128 {
        out.push(length as u8);
    } else if length < 256 {
        out.push(0x81);
        out.push(length as u8);
    } else {
        out.push(0x82);
        out.push((length >> 8) as u8);
        out.push((length & 255) as u8);
    }
    out.extend_from_slice(content);
    out
}

/// 去掉 PEM 头尾与空白后按 base64 解码；兼容裸 base64 与 PEM 文本。
fn decode_pkcs8(pem_or_base64: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = pem_or_base64
        .lines()
        .filter(|line| !line.trim_start().starts_with("-----"))
        .flat_map(|line| line.chars())
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '='))
        .collect();
    B64.decode(cleaned)
        .map_err(|_| "汽水账号凭据无效".to_string())
}

/// HttpUrl 风格的 query 编码：空格编码为 `%20`。
pub fn query_encode(value: &str) -> String {
    form_encode(value).replace('+', "%20")
}

/// 生成带 ticket-guard 的账号接口请求头。
pub fn guard_headers(
    credential: &CarCredential,
    path: &str,
) -> Result<Vec<(String, String)>, String> {
    let rng = SystemRandom::new();
    let pkcs8 = decode_pkcs8(&credential.guard_key)?;
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &pkcs8, &rng)
        .map_err(|_| "汽水账号凭据无效".to_string())?;
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let content = format!(
        "ticket={}&path={}{}&timestamp={}",
        credential.ticket, API_PREFIX, path, timestamp
    );
    let signature = key_pair
        .sign(&rng, content.as_bytes())
        .map_err(|_| "生成汽水请求签名失败".to_string())?;
    let payload = json!({
        "ts_sign": credential.guard_ts_sign,
        "req_content": "ticket,path,timestamp",
        "req_sign": B64.encode(signature.as_ref()),
        "timestamp": timestamp,
    })
    .to_string();
    let cert = if credential.guard_cert.contains("-----BEGIN") {
        B64.encode(credential.guard_cert.as_bytes())
    } else {
        credential.guard_cert.clone()
    };
    Ok(vec![
        ("access-token".to_string(), credential.ticket.clone()),
        ("bd-ticket-guard-version".to_string(), "1".to_string()),
        ("bd-ticket-guard-client-cert".to_string(), cert),
        (
            "bd-ticket-guard-client-data".to_string(),
            B64.encode(payload.as_bytes()),
        ),
    ])
}

/// 解析 bd-ticket-guard-server-data 响应头（base64 JSON）。
pub fn read_guard(raw: &str) -> Result<GuardResponse, String> {
    if raw.trim().is_empty() {
        return Err("汽水未返回安全凭据，请重新扫码".to_string());
    }
    let decoded = B64
        .decode(raw.trim())
        .map_err(|_| "汽水未返回安全凭据，请重新扫码".to_string())?;
    let json: Value = serde_json::from_slice(&decoded)
        .map_err(|_| "汽水未返回安全凭据，请重新扫码".to_string())?;
    let text = |key: &str| {
        json.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let cert = text("client_cert");
    let ticket = text("ticket");
    let ts_sign = text("ts_sign");
    if cert.is_empty() || ticket.is_empty() || ts_sign.is_empty() {
        return Err("汽水未返回安全凭据，请重新扫码".to_string());
    }
    let cert = if cert.contains("-----BEGIN") {
        B64.encode(cert.as_bytes())
    } else {
        cert
    };
    Ok(GuardResponse {
        ticket,
        ts_sign,
        cert,
    })
}

pub struct GuardResponse {
    pub ticket: String,
    pub ts_sign: String,
    pub cert: String,
}

/// access_code 过期时间：秒/毫秒时间戳或剩余秒数；默认 6 小时。
pub fn credential_expiry(raw: &str) -> u64 {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let value: u64 = raw.trim().parse().unwrap_or(0);
    let expires = if value > 1_000_000_000_000 {
        value
    } else if value > 1_000_000_000 {
        value * 1000
    } else if value > 0 {
        now_ms + value * 1000
    } else {
        now_ms + 6 * 3600 * 1000
    };
    if expires > now_ms {
        expires
    } else {
        now_ms + 6 * 3600 * 1000
    }
}

/// 车机账号凭据（扫码授权得到），只保存在本机加密存储。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CarCredential {
    pub ticket: String,
    #[serde(rename = "guardKey")]
    pub guard_key: String,
    #[serde(rename = "guardCert")]
    pub guard_cert: String,
    #[serde(rename = "guardTsSign")]
    pub guard_ts_sign: String,
    #[serde(rename = "accessCode")]
    pub access_code: String,
    #[serde(rename = "openId")]
    pub open_id: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: u64,
    #[serde(rename = "userId", default)]
    pub user_id: String,
}

/// PC 会话凭据（历史版本遗留，保留以兼容已有会话）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PassportCredential {
    pub cookie: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StoredCredential {
    Car(CarCredential),
    Passport(PassportCredential),
}

/// 凭据结构不进入日志。
impl std::fmt::Debug for StoredCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoredCredential::Car(c) => write!(f, "CarCredential(expiresAt={})", c.expires_at),
            StoredCredential::Passport(_) => write!(f, "PassportCredential"),
        }
    }
}

pub fn qishui_session_id(cookie: &str) -> Option<String> {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for part in cookie.split(';') {
        let part = part.trim();
        if let Some((name, value)) = part.split_once('=') {
            map.insert(name.trim().to_string(), value.trim().to_string());
        }
    }
    map.get("sessionid")
        .or_else(|| map.get("sessionid_ss"))
        .filter(|value| !value.is_empty())
        .cloned()
}

pub fn cookie_has_session(cookie: &str, expected: Option<&str>) -> bool {
    match qishui_session_id(cookie) {
        Some(session) => expected.map_or(true, |value| value == session),
        None => false,
    }
}

/// 解析文本字段：数字按原始十进制文本读取，避免大整数精度问题。
pub fn text_of(value: Option<&Value>, keys: &[&str]) -> String {
    for key in keys {
        if let Some(found) = value.and_then(|item| item.get(*key)) {
            let text = match found {
                Value::String(text) => text.clone(),
                Value::Number(number) => number.to_string(),
                Value::Bool(flag) => flag.to_string(),
                _ => continue,
            };
            if !text.is_empty() {
                return text;
            }
        }
    }
    String::new()
}

pub fn value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        _ => String::new(),
    }
}

pub fn strip_tags(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_tag = false;
    for ch in value.chars() {
        if ch == '<' {
            in_tag = true;
        } else if ch == '>' {
            in_tag = false;
        } else if !in_tag {
            out.push(ch);
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

/// 搜索/账号曲目封面的标准地址。
pub fn cover_url(cover: Option<&Value>) -> Option<String> {
    match cover? {
        Value::String(text) if text.starts_with("http") => Some(text.clone()),
        Value::Object(info) => {
            let uri = info.get("uri").and_then(Value::as_str).unwrap_or("");
            let template = info
                .get("template_prefix")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !uri.is_empty() && !template.is_empty() {
                return Some(format!(
                    "https://p3-luna.douyinpic.com/img/{uri}~{template}-resize:960:960.png"
                ));
            }
            let first = info
                .get("urls")
                .and_then(Value::as_array)
                .and_then(|urls| urls.first())
                .map(value_text)
                .filter(|text| text.starts_with("http"))?;
            if uri.is_empty() || first.contains(uri) {
                Some(first)
            } else {
                Some(format!("{first}{uri}"))
            }
        }
        _ => None,
    }
}

/// 车机歌单封面对象的模板与 PC/搜索不同（`~tplv-xxx-image.image`）。
pub fn car_cover(cover: Option<&Value>) -> Option<String> {
    match cover? {
        Value::String(text) if text.starts_with("http") => Some(text.clone()),
        Value::Object(info) => {
            let uri = info.get("uri").and_then(Value::as_str).unwrap_or("");
            let template = info
                .get("template_prefix")
                .and_then(Value::as_str)
                .unwrap_or("");
            let first = info
                .get("urls")
                .and_then(Value::as_array)
                .and_then(|urls| urls.first())
                .map(value_text)
                .filter(|text| text.starts_with("http"))?;
            if !uri.is_empty() && first.ends_with('/') {
                let suffix = if template.is_empty() {
                    String::new()
                } else {
                    format!("~{template}-image.image")
                };
                Some(format!("{first}{uri}{suffix}"))
            } else if uri.is_empty() || first.contains(uri) {
                Some(first)
            } else {
                Some(format!("{first}{uri}"))
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_creation_and_headers_are_well_formed() {
        let guard = create_guard().expect("guard");
        let cred = CarCredential {
            ticket: "ticket".into(),
            guard_key: guard.guard_key.clone(),
            guard_cert: "cert-value".into(),
            guard_ts_sign: "ts".into(),
            access_code: "code".into(),
            open_id: "open".into(),
            device_id: "123".into(),
            expires_at: 1,
            user_id: "42".into(),
        };
        let headers = guard_headers(&cred, "/me/info/").expect("headers");
        assert_eq!(
            headers[0],
            ("access-token".to_string(), "ticket".to_string())
        );
        assert_eq!(headers[1].1, "1");
        let data = B64.decode(&headers[3].1).expect("payload");
        let payload: Value = serde_json::from_slice(&data).expect("json");
        assert_eq!(payload["req_content"], "ticket,path,timestamp");
        assert!(payload["req_sign"].as_str().unwrap_or("").len() > 10);
    }

    #[test]
    fn parses_guard_header() {
        let payload = json!({"ticket":"t1","ts_sign":"s1","client_cert":"c1"}).to_string();
        let raw = B64.encode(payload.as_bytes());
        let parsed = read_guard(&raw).expect("guard");
        assert_eq!(parsed.ticket, "t1");
        assert_eq!(parsed.ts_sign, "s1");
        assert_eq!(parsed.cert, "c1");
        assert!(read_guard("").is_err());
        assert!(read_guard("not-base64!!").is_err());
    }

    #[test]
    fn parses_cover_variants() {
        assert_eq!(
            cover_url(Some(&json!("https://cdn.example/cover.jpg"))).as_deref(),
            Some("https://cdn.example/cover.jpg")
        );
        assert_eq!(
            cover_url(Some(&json!({"uri":"p/cover","urls":["https://p3-luna.douyinpic.com/img/"],"template_prefix":"tpl"}))).as_deref(),
            Some("https://p3-luna.douyinpic.com/img/p/cover~tpl-resize:960:960.png")
        );
        assert_eq!(
            car_cover(Some(
                &json!({"urls":["https://p3-luna.douyinpic.com/img/"],"uri":"cover"})
            ))
            .as_deref(),
            Some("https://p3-luna.douyinpic.com/img/cover")
        );
        assert_eq!(
            car_cover(Some(&json!({"urls":["https://p3-luna.douyinpic.com/img/"],"uri":"cover","template_prefix":"tplv-x"}))).as_deref(),
            Some("https://p3-luna.douyinpic.com/img/cover~tplv-x-image.image")
        );
    }

    #[test]
    fn parses_cookie_session() {
        assert_eq!(
            qishui_session_id("sessionid=abc; sid_guard=g").as_deref(),
            Some("abc")
        );
        assert_eq!(qishui_session_id("passport_csrf_token=csrf"), None);
        assert!(cookie_has_session("sessionid=abc", Some("abc")));
        assert!(!cookie_has_session("sessionid=abc", Some("other")));
    }

    #[test]
    fn credential_expiry_accepts_seconds_and_millis() {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert_eq!(credential_expiry(&(now + 60_000).to_string()), now + 60_000);
        assert!(credential_expiry("") >= now + 6 * 3600 * 1000 - 1000);
        assert!(credential_expiry(&((now / 1000 + 120).to_string())) >= now + 119_000);
    }
}
