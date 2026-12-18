// [INPUT]: Base app_data_dir and profile mutation requests (name, proxy mode/url/poolId).
// [OUTPUT]: Atomically persisted MailProfile list under <app_data_dir>/diehao-mail/profiles.json.
// [POS]: Multi-profile ("叠号") isolation metadata store; each profile maps to its own data directory and sidecar.
// [PROTOCOL]: Update this header and overlay/rust/CLAUDE.md when MailProfile fields or storage layout change.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static STORE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_store() -> std::sync::MutexGuard<'static, ()> {
  STORE_LOCK
    .get_or_init(|| Mutex::new(()))
    .lock()
    .unwrap_or_else(|e| e.into_inner())
}

pub const DEFAULT_PROFILE_ID: &str = "default";
const DEFAULT_PROFILE_NAME: &str = "默认邮箱";
const MAX_PROFILES: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
  System,
  Direct,
  Custom,
  Pool,
}

impl Default for ProxyMode {
  fn default() -> Self {
    Self::System
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailProfile {
  pub id: String,
  pub name: String,
  #[serde(default)]
  pub proxy_mode: ProxyMode,
  #[serde(default)]
  pub proxy_url: Option<String>,
  #[serde(default)]
  pub proxy_pool_id: Option<String>,
  pub created_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailProfileInput {
  pub name: String,
  #[serde(default)]
  pub proxy_mode: ProxyMode,
  #[serde(default)]
  pub proxy_url: Option<String>,
  #[serde(default)]
  pub proxy_pool_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesFile {
  version: u32,
  profiles: Vec<MailProfile>,
}

fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

pub fn root_dir(app_data_dir: &Path) -> PathBuf {
  app_data_dir.join("diehao-mail")
}

pub fn profile_data_dir(app_data_dir: &Path, profile_id: &str) -> Result<PathBuf, String> {
  validate_profile_id(profile_id)?;
  Ok(root_dir(app_data_dir).join("profiles").join(profile_id))
}

fn profiles_file_path(app_data_dir: &Path) -> PathBuf {
  root_dir(app_data_dir).join("profiles.json")
}

pub fn validate_profile_id(id: &str) -> Result<(), String> {
  if id.is_empty() || id.len() > 48 || id != id.trim() {
    return Err("邮箱空间 ID 长度必须在 1 到 48 个字符之间，且不能包含首尾空白".to_string());
  }
  if !id
    .bytes()
    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
  {
    return Err("邮箱空间 ID 仅支持字母、数字、下划线和连字符".to_string());
  }
  Ok(())
}

fn normalize_input(input: MailProfileInput) -> Result<MailProfileInput, String> {
  let name = input.name.trim().to_string();
  if name.is_empty() || name.chars().count() > 40 {
    return Err("邮箱空间名称不能为空，且不超过 40 个字".to_string());
  }
  let proxy_url = input
    .proxy_url
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());
  let proxy_pool_id = input
    .proxy_pool_id
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());

  match input.proxy_mode {
    ProxyMode::Custom => {
      let raw = proxy_url
        .as_deref()
        .ok_or_else(|| "自定义代理模式下必须填写代理地址".to_string())?;
      let parsed = url::Url::parse(raw).map_err(|e| format!("代理地址格式无效: {e}"))?;
      let scheme = parsed.scheme();
      if !matches!(scheme, "http" | "https" | "socks5" | "socks5h") {
        return Err("代理协议仅支持 http、https、socks5 或 socks5h".to_string());
      }
      if parsed.host_str().unwrap_or("").is_empty() || parsed.port_or_known_default().is_none() {
        return Err("代理地址必须包含主机名和端口号".to_string());
      }
    }
    ProxyMode::Pool => {
      if proxy_pool_id.is_none() {
        return Err("代理池模式下必须选择一个代理池".to_string());
      }
    }
    ProxyMode::System | ProxyMode::Direct => {}
  }

  Ok(MailProfileInput {
    name,
    proxy_mode: input.proxy_mode,
    proxy_url,
    proxy_pool_id,
  })
}

fn default_profile() -> MailProfile {
  MailProfile {
    id: DEFAULT_PROFILE_ID.to_string(),
    name: DEFAULT_PROFILE_NAME.to_string(),
    proxy_mode: ProxyMode::System,
    proxy_url: None,
    proxy_pool_id: None,
    created_at_ms: now_ms(),
  }
}

pub fn load_profiles(app_data_dir: &Path) -> Result<Vec<MailProfile>, String> {
  let path = profiles_file_path(app_data_dir);
  if !path.exists() {
    let initial = vec![default_profile()];
    save_profiles(app_data_dir, &initial)?;
    return Ok(initial);
  }
  let raw = fs::read_to_string(&path).map_err(|e| format!("读取邮箱空间配置失败: {e}"))?;
  let mut parsed: ProfilesFile =
    serde_json::from_str(&raw).map_err(|e| format!("解析邮箱空间配置失败: {e}"))?;
  parsed.profiles.retain(|p| validate_profile_id(&p.id).is_ok());
  if !parsed.profiles.iter().any(|p| p.id == DEFAULT_PROFILE_ID) {
    parsed.profiles.insert(0, default_profile());
    save_profiles(app_data_dir, &parsed.profiles)?;
  }
  Ok(parsed.profiles)
}

fn save_profiles(app_data_dir: &Path, profiles: &[MailProfile]) -> Result<(), String> {
  let dir = root_dir(app_data_dir);
  fs::create_dir_all(&dir).map_err(|e| format!("创建邮箱配置目录失败: {e}"))?;
  let payload = ProfilesFile {
    version: 1,
    profiles: profiles.to_vec(),
  };
  let bytes =
    serde_json::to_vec_pretty(&payload).map_err(|e| format!("序列化邮箱空间配置失败: {e}"))?;
  let path = profiles_file_path(app_data_dir);
  let tmp = dir.join(format!("profiles.{}.tmp", uuid::Uuid::new_v4().simple()));
  fs::write(&tmp, bytes).map_err(|e| format!("写入邮箱空间临时文件失败: {e}"))?;
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
  }
  fs::rename(&tmp, &path).map_err(|e| {
    let _ = fs::remove_file(&tmp);
    format!("保存邮箱空间配置失败: {e}")
  })
}

pub fn create_profile(app_data_dir: &Path, input: MailProfileInput) -> Result<MailProfile, String> {
  let norm = normalize_input(input)?;
  let _guard = lock_store();
  let mut list = load_profiles(app_data_dir)?;
  if list.len() >= MAX_PROFILES {
    return Err(format!("最多支持创建 {MAX_PROFILES} 个独立邮箱空间"));
  }
  let short = &uuid::Uuid::new_v4().simple().to_string()[..10];
  let profile = MailProfile {
    id: format!("p_{short}"),
    name: norm.name,
    proxy_mode: norm.proxy_mode,
    proxy_url: norm.proxy_url,
    proxy_pool_id: norm.proxy_pool_id,
    created_at_ms: now_ms(),
  };
  list.push(profile.clone());
  save_profiles(app_data_dir, &list)?;
  Ok(profile)
}

pub fn update_profile(
  app_data_dir: &Path,
  id: &str,
  input: MailProfileInput,
) -> Result<(MailProfile, bool), String> {
  validate_profile_id(id)?;
  let norm = normalize_input(input)?;
  let _guard = lock_store();
  let mut list = load_profiles(app_data_dir)?;
  let Some(item) = list.iter_mut().find(|p| p.id == id) else {
    return Err("未找到指定的邮箱空间".to_string());
  };
  let proxy_changed = item.proxy_mode != norm.proxy_mode
    || item.proxy_url != norm.proxy_url
    || item.proxy_pool_id != norm.proxy_pool_id;
  item.name = norm.name;
  item.proxy_mode = norm.proxy_mode;
  item.proxy_url = norm.proxy_url;
  item.proxy_pool_id = norm.proxy_pool_id;
  let updated = item.clone();
  save_profiles(app_data_dir, &list)?;
  Ok((updated, proxy_changed))
}

pub fn delete_profile(app_data_dir: &Path, id: &str) -> Result<Vec<MailProfile>, String> {
  validate_profile_id(id)?;
  if id == DEFAULT_PROFILE_ID {
    return Err("默认邮箱空间不可删除".to_string());
  }
  let _guard = lock_store();
  let mut list = load_profiles(app_data_dir)?;
  let before = list.len();
  list.retain(|p| p.id != id);
  if list.len() == before {
    return Err("未找到指定的邮箱空间".to_string());
  }
  save_profiles(app_data_dir, &list)?;
  let data_dir = profile_data_dir(app_data_dir, id)?;
  if data_dir.exists() {
    fs::remove_dir_all(&data_dir).map_err(|e| format!("清理邮箱空间数据目录失败: {e}"))?;
  }
  Ok(list)
}

pub fn get_profile(app_data_dir: &Path, id: &str) -> Result<MailProfile, String> {
  validate_profile_id(id)?;
  let list = load_profiles(app_data_dir)?;
  list
    .into_iter()
    .find(|p| p.id == id)
    .ok_or_else(|| "未找到指定的邮箱空间".to_string())
}
