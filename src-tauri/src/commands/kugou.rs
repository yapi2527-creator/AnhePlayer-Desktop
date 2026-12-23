//! 酷狗概念版账号凭据安全存储。
//!
//! 仅负责会话的本地加密落盘；请求签名、接口解析与账号状态由渲染层协议模块处理。
//! Windows 使用 DPAPI 绑定当前系统用户；其它平台使用仅当前用户可读的 0600 文件。

use serde_json::Value;
use std::fs;
use std::path::PathBuf;

const MAGIC: &[u8; 4] = b"AKS1";

fn write_session_file(path: &std::path::Path, payload: &[u8]) -> Result<(), String> {
    use std::io::Write;

    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|_| "酷狗账号保存失败".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| "酷狗账号保存失败".to_string())?;
    }
    file.write_all(payload)
        .map_err(|_| "酷狗账号保存失败".to_string())
}

fn session_file_path() -> PathBuf {
    let mut path = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    path.push("AnhePlayer");
    let _ = fs::create_dir_all(&path);
    path.push("kugou-session.bin");
    path
}

#[cfg(target_os = "windows")]
mod protect {
    use std::ffi::c_void;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    pub fn protect_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
        if data.is_empty() {
            return Ok(Vec::new());
        }
        let input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        // SAFETY: 输入缓冲区在调用期间有效；成功时由 LocalFree 释放系统分配的输出缓冲区。
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("酷狗账号加密保存失败".to_string());
        }
        let result = unsafe {
            if output.pb_data.is_null() || output.cb_data == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec()
            }
        };
        if !output.pb_data.is_null() {
            unsafe {
                LocalFree(output.pb_data as *mut c_void);
            }
        }
        Ok(result)
    }

    pub fn unprotect_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
        if data.is_empty() {
            return Ok(Vec::new());
        }
        let input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: std::ptr::null_mut(),
        };
        // SAFETY: 输入缓冲区在调用期间有效；成功时由 LocalFree 释放系统分配的输出缓冲区。
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("酷狗账号解密失败".to_string());
        }
        let result = unsafe {
            if output.pb_data.is_null() || output.cb_data == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec()
            }
        };
        if !output.pb_data.is_null() {
            unsafe {
                LocalFree(output.pb_data as *mut c_void);
            }
        }
        Ok(result)
    }
}

#[cfg(not(target_os = "windows"))]
mod protect {
    pub fn protect_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
        Ok(data.to_vec())
    }

    pub fn unprotect_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
        Ok(data.to_vec())
    }
}

#[tauri::command]
pub fn kugou_session_read() -> Result<Option<Value>, String> {
    let path = session_file_path();
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(_) => return Ok(None),
    };
    if raw.len() <= MAGIC.len() || &raw[..MAGIC.len()] != MAGIC {
        let _ = fs::remove_file(&path);
        return Ok(None);
    }
    let plain = match protect::unprotect_bytes(&raw[MAGIC.len()..]) {
        Ok(plain) => plain,
        Err(_) => {
            // 系统密钥丢失或文件损坏时不能当作有效会话继续使用。
            let _ = fs::remove_file(&path);
            return Ok(None);
        }
    };
    match serde_json::from_slice::<Value>(&plain) {
        Ok(value) if value.is_object() => Ok(Some(value)),
        _ => {
            let _ = fs::remove_file(&path);
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn kugou_session_write(session: Value) -> Result<(), String> {
    if !session.is_object() {
        return Err("酷狗账号数据格式不正确".to_string());
    }
    let plain = serde_json::to_vec(&session).map_err(|_| "酷狗账号序列化失败".to_string())?;
    let protected = protect::protect_bytes(&plain)?;
    let mut payload = Vec::with_capacity(MAGIC.len() + protected.len());
    payload.extend_from_slice(MAGIC);
    payload.extend_from_slice(&protected);
    let path = session_file_path();
    let tmp = path.with_extension("bin.tmp");
    write_session_file(&tmp, &payload)?;
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
        write_session_file(&path, &payload)?;
    }
    Ok(())
}

#[tauri::command]
pub fn kugou_session_clear() -> Result<(), String> {
    let path = session_file_path();
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "酷狗账号凭据清除失败".to_string())?;
    }
    Ok(())
}
