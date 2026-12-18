// [INPUT]: AppHandle, SessionManager, profile IDs, and RPC/media requests from Tauri commands.
// [OUTPUT]: Per-profile godwit-maild process lifecycle, loopback HTTP calls, and "diehao-mail://event" pushes.
// [POS]: Process supervisor isolating each mail profile in its own OS process with stdin-EOF and exit cleanup.
// [PROTOCOL]: Update this header and overlay/rust/CLAUDE.md when sidecar CLI flags, binary name, or events change.

use super::profiles;
use super::proxy;
use crate::session_manager::SessionManager;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const MAIL_EVENT_NAME: &str = "diehao-mail://event";
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(90);
const OAUTH_RPC_TIMEOUT: Duration = Duration::from_secs(300);
const MEDIA_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_MEDIA_BYTES: usize = 20 * 1024 * 1024;
const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 4096;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
  pub id: String,
  pub name: String,
  pub proxy_mode: profiles::ProxyMode,
  pub proxy_url: Option<String>,
  pub proxy_pool_id: Option<String>,
  pub proxy_label: String,
  pub running: bool,
  pub version: Option<String>,
  pub data_dir: String,
  pub created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
  pub profile_id: String,
  pub running: bool,
  pub version: Option<String>,
  pub proxy_label: String,
  pub data_dir: String,
  pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachment {
  pub path: String,
  pub filename: String,
  pub size: u64,
}

#[derive(Debug, Deserialize)]
struct ReadyLine {
  port: u16,
  version: String,
  #[allow(dead_code)]
  pid: u32,
}

#[derive(Clone)]
struct ConnectionHandle {
  port: u16,
  token: String,
  version: String,
  proxy_label: String,
}

struct RunningInstance {
  child: Child,
  _stdin: Option<ChildStdin>,
  handle: ConnectionHandle,
  sse_abort: tauri::async_runtime::JoinHandle<()>,
}

impl RunningInstance {
  fn stop(mut self) {
    self.sse_abort.abort();
    // Dropping stdin wakes godwit-maild's parent-death watchdog for clean SQLite shutdown.
    self._stdin = None;
    let deadline = Instant::now() + Duration::from_millis(2500);
    while Instant::now() < deadline {
      if matches!(self.child.try_wait(), Ok(Some(_))) {
        return;
      }
      std::thread::sleep(Duration::from_millis(40));
    }
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

struct MailRuntime {
  app_data_dir: PathBuf,
  http: reqwest::Client,
  sse_http: reqwest::Client,
  spawn_lock: tokio::sync::Mutex<()>,
  instances: Mutex<HashMap<String, RunningInstance>>,
  last_errors: Mutex<HashMap<String, String>>,
}

static RUNTIME: OnceLock<Arc<MailRuntime>> = OnceLock::new();

fn build_loopback_client(timeout: Option<Duration>) -> reqwest::Client {
  let mut builder = reqwest::Client::builder()
    .no_proxy()
    .connect_timeout(Duration::from_secs(5));
  if let Some(t) = timeout {
    builder = builder.timeout(t);
  }
  builder.build().expect("build loopback reqwest client")
}

pub fn init_runtime(app: &AppHandle, _mgr: Arc<SessionManager>) {
  if let Ok(dir) = app.path().app_data_dir() {
    let _ = RUNTIME.get_or_init(|| {
      Arc::new(MailRuntime {
        app_data_dir: dir,
        http: build_loopback_client(Some(RPC_TIMEOUT)),
        sse_http: build_loopback_client(None),
        spawn_lock: tokio::sync::Mutex::new(()),
        instances: Mutex::new(HashMap::new()),
        last_errors: Mutex::new(HashMap::new()),
      })
    });
  }
}

fn runtime(app: &AppHandle) -> Result<Arc<MailRuntime>, String> {
  if let Some(rt) = RUNTIME.get() {
    return Ok(Arc::clone(rt));
  }
  let dir = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
  Ok(Arc::clone(RUNTIME.get_or_init(|| {
    Arc::new(MailRuntime {
      app_data_dir: dir,
      http: build_loopback_client(Some(RPC_TIMEOUT)),
      sse_http: build_loopback_client(None),
      spawn_lock: tokio::sync::Mutex::new(()),
      instances: Mutex::new(HashMap::new()),
      last_errors: Mutex::new(HashMap::new()),
    })
  })))
}

fn resolve_sidecar_binary() -> Result<PathBuf, String> {
  if let Ok(override_path) = std::env::var("DIEHAO_MAIL_SIDECAR") {
    let p = PathBuf::from(override_path.trim());
    if p.is_file() {
      return Ok(p);
    }
  }

  #[cfg(windows)]
  let exe_name = "godwit-maild.exe";
  #[cfg(not(windows))]
  let exe_name = "godwit-maild";

  if let Ok(cur_exe) = std::env::current_exe() {
    if let Some(dir) = cur_exe.parent() {
      let bundled = dir.join(exe_name);
      if bundled.is_file() {
        return Ok(bundled);
      }
    }
  }

  let target_triple = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "aarch64-apple-darwin"
  } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
    "x86_64-apple-darwin"
  } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
    "x86_64-pc-windows-msvc"
  } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
    "aarch64-pc-windows-msvc"
  } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    "x86_64-unknown-linux-gnu"
  } else {
    ""
  };
  if !target_triple.is_empty() {
    let dev_name = if cfg!(windows) {
      format!("godwit-maild-{target_triple}.exe")
    } else {
      format!("godwit-maild-{target_triple}")
    };
    let dev_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
      .join("binaries")
      .join(dev_name);
    if dev_path.is_file() {
      return Ok(dev_path);
    }
  }

  if let Some(path_var) = std::env::var_os("PATH") {
    for dir in std::env::split_paths(&path_var) {
      let cand = dir.join(exe_name);
      if cand.is_file() {
        return Ok(cand);
      }
    }
  }

  Err("未找到内置邮箱引擎 (godwit-maild)，请确认安装包完整或先运行 scripts/build-sidecar.mjs".to_string())
}

fn resolve_sqlitecore_library(app: &AppHandle) -> Option<PathBuf> {
  if let Ok(override_path) = std::env::var("MYGO_NATIVE_SQLITECORE") {
    let p = PathBuf::from(override_path.trim());
    if p.is_file() {
      return Some(p);
    }
  }
  #[cfg(windows)]
  let lib_name = "Sqlitecore.dll";
  #[cfg(target_os = "macos")]
  let lib_name = "libSqlitecore.dylib";
  #[cfg(all(not(windows), not(target_os = "macos")))]
  let lib_name = "libSqlitecore.so";

  if let Ok(res_dir) = app.path().resource_dir() {
    let cand = res_dir.join("native").join(lib_name);
    if cand.is_file() {
      return Some(cand);
    }
  }
  if let Ok(cur_exe) = std::env::current_exe() {
    if let Some(dir) = cur_exe.parent() {
      for cand in [dir.join("native").join(lib_name), dir.join(lib_name)] {
        if cand.is_file() {
          return Some(cand);
        }
      }
    }
  }
  let dev_cand = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    .join("resources")
    .join("native")
    .join(lib_name);
  if dev_cand.is_file() {
    return Some(dev_cand);
  }
  None
}

fn spawn_and_wait_ready(
  bin: PathBuf,
  sqlite_lib: Option<PathBuf>,
  profile_id: String,
  data_dir: PathBuf,
  proxy_mode: String,
  proxy_url: Option<String>,
  lang: String,
  token: String,
) -> Result<(Child, Option<ChildStdin>, ReadyLine), String> {
  std::fs::create_dir_all(&data_dir).map_err(|e| format!("创建邮箱数据目录失败: {e}"))?;

  let mut cmd = Command::new(&bin);
  cmd
    .arg("--profile")
    .arg(&profile_id)
    .arg("--data-dir")
    .arg(&data_dir)
    .arg("--lang")
    .arg(&lang)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
  if let Some(ref lib_path) = sqlite_lib {
    cmd.env("MYGO_NATIVE_SQLITECORE", lib_path);
  }
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }

  let mut child = cmd.spawn().map_err(|e| format!("启动邮箱引擎失败: {e}"))?;
  #[cfg(windows)]
  crate::platform::assign_child_to_kill_on_close_job(&child);

  let mut stdin = child
    .stdin
    .take()
    .ok_or_else(|| "无法打开邮箱引擎输入通道".to_string())?;
  let init_payload = json!({
    "token": token,
    "proxyMode": proxy_mode,
    "proxyUrl": proxy_url.unwrap_or_default(),
  });
  let init_line = format!("{init_payload}\n");
  if let Err(e) = stdin.write_all(init_line.as_bytes()).and_then(|_| stdin.flush()) {
    let _ = child.kill();
    let _ = child.wait();
    return Err(format!("写入邮箱引擎初始化配置失败: {e}"));
  }
  let stdin = Some(stdin);
  let stdout = child
    .stdout
    .take()
    .ok_or_else(|| "无法读取邮箱引擎输出通道".to_string())?;
  let stderr = child.stderr.take();

  let stderr_tail = Arc::new(Mutex::new(String::new()));
  if let Some(mut err_reader) = stderr {
    let tail_ref = Arc::clone(&stderr_tail);
    std::thread::spawn(move || {
      let mut buf = [0u8; 1024];
      loop {
        match err_reader.read(&mut buf) {
          Ok(0) | Err(_) => break,
          Ok(n) => {
            if let Ok(mut guard) = tail_ref.lock() {
              guard.push_str(&String::from_utf8_lossy(&buf[..n]));
              if guard.len() > MAX_STDERR_BYTES {
                let mut trim = guard.len() - MAX_STDERR_BYTES;
                while trim < guard.len() && !guard.is_char_boundary(trim) {
                  trim += 1;
                }
                guard.drain(..trim);
              }
            }
          }
        }
      }
    });
  }

  let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
  std::thread::spawn(move || {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    match reader.read_line(&mut line) {
      Ok(0) => {
        let _ = tx.send(Err("邮箱引擎在就绪前退出".to_string()));
      }
      Ok(_) => {
        let _ = tx.send(Ok(line));
        // Drain remaining stdout so the child never blocks on a full pipe.
        let mut sink = [0u8; 1024];
        while let Ok(n) = reader.read(&mut sink) {
          if n == 0 {
            break;
          }
        }
      }
      Err(e) => {
        let _ = tx.send(Err(format!("读取邮箱引擎就绪信号失败: {e}")));
      }
    }
  });

  let start = Instant::now();
  let line = loop {
    if let Ok(res) = rx.recv_timeout(Duration::from_millis(100)) {
      break res;
    }
    if start.elapsed() >= READY_TIMEOUT {
      break Err("等待邮箱引擎启动超时".to_string());
    }
  };

  match line {
    Ok(raw) => {
      let ready: ReadyLine = match serde_json::from_str(raw.trim()) {
        Ok(parsed) => parsed,
        Err(e) => {
          let _ = child.kill();
          let _ = child.wait();
          return Err(format!("解析邮箱引擎就绪信号失败: {e}"));
        }
      };
      if ready.port == 0 {
        let _ = child.kill();
        let _ = child.wait();
        return Err("邮箱引擎返回了无效端口".to_string());
      }
      Ok((child, stdin, ready))
    }
    Err(reason) => {
      let _ = child.kill();
      let _ = child.wait();
      let detail = stderr_tail
        .lock()
        .map(|g| g.trim().to_string())
        .unwrap_or_default();
      if detail.is_empty() {
        Err(reason)
      } else {
        let snippet: String = detail.chars().take(280).collect();
        Err(format!("{reason}: {snippet}"))
      }
    }
  }
}

fn spawn_sse_forwarder(
  app: AppHandle,
  client: reqwest::Client,
  profile_id: String,
  handle: ConnectionHandle,
) -> tauri::async_runtime::JoinHandle<()> {
  let url = format!("http://127.0.0.1:{}/events", handle.port);
  let auth = format!("Bearer {}", handle.token);
  tauri::async_runtime::spawn(async move {
    let Ok(mut resp) = client.get(&url).header("Authorization", auth).send().await else {
      return;
    };
    if !resp.status().is_success() {
      return;
    }
    let mut pending: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
      pending.extend_from_slice(&chunk);
      while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
        let mut raw_line: Vec<u8> = pending.drain(..=pos).collect();
        while matches!(raw_line.last(), Some(b'\n' | b'\r')) {
          raw_line.pop();
        }
        let line = String::from_utf8_lossy(&raw_line);
        if let Some(data) = line.strip_prefix("data:") {
          let trimmed = data.trim();
          if trimmed.is_empty() || trimmed == "{}" {
            continue;
          }
          if let Ok(event) = serde_json::from_str::<Value>(trimmed) {
            let _ = app.emit_to(
              "manager",
              MAIL_EVENT_NAME,
              json!({ "profileId": profile_id, "event": event }),
            );
          }
        }
      }
    }
  })
}

fn get_live_handle(rt: &MailRuntime, profile_id: &str) -> Option<ConnectionHandle> {
  let mut guard = rt.instances.lock().ok()?;
  let is_alive = match guard.get_mut(profile_id) {
    Some(inst) => matches!(inst.child.try_wait(), Ok(None)),
    None => return None,
  };
  if !is_alive {
    if let Some(dead) = guard.remove(profile_id) {
      dead.sse_abort.abort();
    }
    return None;
  }
  guard.get(profile_id).map(|inst| inst.handle.clone())
}

async fn ensure_running(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
) -> Result<(Arc<MailRuntime>, ConnectionHandle), String> {
  profiles::validate_profile_id(profile_id)?;
  let rt = runtime(app)?;
  if let Some(handle) = get_live_handle(&rt, profile_id) {
    return Ok((rt, handle));
  }

  let _guard = rt.spawn_lock.lock().await;
  if let Some(handle) = get_live_handle(&rt, profile_id) {
    drop(_guard);
    return Ok((rt, handle));
  }

  let profile = profiles::get_profile(&rt.app_data_dir, profile_id)?;
  let resolved_proxy = match proxy::resolve_profile_proxy(mgr, &profile).await {
    Ok(p) => p,
    Err(err) => {
      if let Ok(mut errs) = rt.last_errors.lock() {
        errs.insert(profile_id.to_string(), err.clone());
      }
      return Err(err);
    }
  };
  let bin = resolve_sidecar_binary()?;
  let sqlite_lib = resolve_sqlitecore_library(app);
  let data_dir = profiles::profile_data_dir(&rt.app_data_dir, profile_id)?;
  let token = crate::browser_bridge::generate_bridge_token();
  let lang_tag = "zh-CN".to_string();

  let pid_owned = profile_id.to_string();
  let mode_owned = resolved_proxy.cli_mode.to_string();
  let url_owned = resolved_proxy.cli_url.clone();
  let token_owned = token.clone();

  let spawn_res = tokio::task::spawn_blocking(move || {
    spawn_and_wait_ready(
      bin, sqlite_lib, pid_owned, data_dir, mode_owned, url_owned, lang_tag, token_owned,
    )
  })
  .await
  .map_err(|e| format!("启动邮箱引擎任务异常: {e}"))?;

  let (child, stdin, ready) = match spawn_res {
    Ok(v) => v,
    Err(err) => {
      if let Ok(mut errs) = rt.last_errors.lock() {
        errs.insert(profile_id.to_string(), err.clone());
      }
      return Err(err);
    }
  };

  let handle = ConnectionHandle {
    port: ready.port,
    token,
    version: ready.version,
    proxy_label: resolved_proxy.label,
  };
  let sse_abort = spawn_sse_forwarder(
    app.clone(),
    rt.sse_http.clone(),
    profile_id.to_string(),
    handle.clone(),
  );
  if let Ok(mut map) = rt.instances.lock() {
    if let Some(prev) = map.insert(
      profile_id.to_string(),
      RunningInstance {
        child,
        _stdin: stdin,
        handle: handle.clone(),
        sse_abort,
      },
    ) {
      prev.stop();
    }
  }
  if let Ok(mut errs) = rt.last_errors.lock() {
    errs.remove(profile_id);
  }
  drop(_guard);
  Ok((rt, handle))
}

pub fn stop_profile(app: &AppHandle, profile_id: &str) {
  let Some(rt) = RUNTIME.get() else {
    let _ = app;
    return;
  };
  let removed = rt
    .instances
    .lock()
    .ok()
    .and_then(|mut map| map.remove(profile_id));
  if let Some(inst) = removed {
    inst.stop();
  }
}

pub async fn stop_profile_locked(app: &AppHandle, profile_id: &str) {
  let Ok(rt) = runtime(app) else {
    return;
  };
  let _guard = rt.spawn_lock.lock().await;
  let app_clone = app.clone();
  let pid_owned = profile_id.to_string();
  let _ = tokio::task::spawn_blocking(move || stop_profile(&app_clone, &pid_owned)).await;
}

pub fn shutdown_all() {
  let Some(rt) = RUNTIME.get() else {
    return;
  };
  let drained: Vec<RunningInstance> = rt
    .instances
    .lock()
    .ok()
    .map(|mut map| map.drain().map(|(_, v)| v).collect())
    .unwrap_or_default();
  for inst in drained {
    inst.stop();
  }
}

pub async fn list_profile_views(
  app: &AppHandle,
  mgr: &SessionManager,
) -> Result<Vec<ProfileView>, String> {
  let rt = runtime(app)?;
  let list = profiles::load_profiles(&rt.app_data_dir)?;
  let pools = proxy::list_proxy_pools(mgr).await;
  let pool_names: HashMap<String, String> = pools.into_iter().map(|p| (p.id, p.name)).collect();

  let mut out = Vec::with_capacity(list.len());
  for p in list {
    let live = get_live_handle(&rt, &p.id);
    let data_dir = profiles::profile_data_dir(&rt.app_data_dir, &p.id)?;
    let pool_name = p.proxy_pool_id.as_deref().and_then(|id| pool_names.get(id)).map(String::as_str);
    let proxy_label = live
      .as_ref()
      .map(|h| h.proxy_label.clone())
      .unwrap_or_else(|| proxy::describe_profile_proxy(&p, pool_name));
    out.push(ProfileView {
      running: live.is_some(),
      version: live.map(|h| h.version),
      proxy_label,
      data_dir: data_dir.to_string_lossy().to_string(),
      id: p.id,
      name: p.name,
      proxy_mode: p.proxy_mode,
      proxy_url: p.proxy_url,
      proxy_pool_id: p.proxy_pool_id,
      created_at_ms: p.created_at_ms,
    });
  }
  Ok(out)
}

pub fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(runtime(app)?.app_data_dir.clone())
}

pub async fn get_status(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
) -> Result<EngineStatus, String> {
  let rt = runtime(app)?;
  let profile = profiles::get_profile(&rt.app_data_dir, profile_id)?;
  let live = get_live_handle(&rt, profile_id);
  let data_dir = profiles::profile_data_dir(&rt.app_data_dir, profile_id)?;
  let pools = proxy::list_proxy_pools(mgr).await;
  let pool_name = profile
    .proxy_pool_id
    .as_deref()
    .and_then(|id| pools.iter().find(|p| p.id == id))
    .map(|p| p.name.as_str());
  let last_error = rt
    .last_errors
    .lock()
    .ok()
    .and_then(|m| m.get(profile_id).cloned());
  Ok(EngineStatus {
    profile_id: profile.id.clone(),
    running: live.is_some(),
    version: live.as_ref().map(|h| h.version.clone()),
    proxy_label: live
      .as_ref()
      .map(|h| h.proxy_label.clone())
      .unwrap_or_else(|| proxy::describe_profile_proxy(&profile, pool_name)),
    data_dir: data_dir.to_string_lossy().to_string(),
    last_error,
  })
}

pub async fn restart_profile(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
) -> Result<EngineStatus, String> {
  profiles::validate_profile_id(profile_id)?;
  stop_profile_locked(app, profile_id).await;
  let _ = ensure_running(app, mgr, profile_id).await?;
  get_status(app, mgr, profile_id).await
}

pub async fn call_rpc(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
  method: &str,
  params: Value,
) -> Result<Value, String> {
  let (rt, handle) = ensure_running(app, mgr, profile_id).await?;
  let url = format!("http://127.0.0.1:{}/rpc", handle.port);
  let timeout = if method == "AwaitOAuth" {
    OAUTH_RPC_TIMEOUT
  } else {
    RPC_TIMEOUT
  };
  let resp = rt
    .http
    .post(&url)
    .timeout(timeout)
    .header("Authorization", format!("Bearer {}", handle.token))
    .json(&json!({ "method": method, "params": params }))
    .send()
    .await
    .map_err(|e| format!("调用邮箱引擎失败 ({method}): {e}"))?;
  let status = resp.status();
  let body: Value = resp
    .json()
    .await
    .map_err(|e| format!("解析邮箱引擎响应失败 ({method}): {e}"))?;
  if !status.is_success() || body.get("ok").and_then(Value::as_bool) != Some(true) {
    let msg = body
      .get("error")
      .and_then(|e| e.get("message").and_then(Value::as_str).or_else(|| e.as_str()))
      .unwrap_or("邮箱引擎返回错误");
    return Err(msg.to_string());
  }
  Ok(body.get("result").cloned().unwrap_or(Value::Null))
}

pub async fn fetch_media_data_url(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
  kind: &str,
  value: &str,
) -> Result<Option<String>, String> {
  let (rt, handle) = ensure_running(app, mgr, profile_id).await?;
  let (path, param_key) = match kind {
    "image" => ("/media/image", "url"),
    "avatar_msg" => ("/media/avatar", "msg"),
    "avatar_addr" => ("/media/avatar", "addr"),
    _ => return Err("不支持的媒体类型".to_string()),
  };
  let url = format!("http://127.0.0.1:{}{}", handle.port, path);
  let resp = rt
    .http
    .get(&url)
    .timeout(MEDIA_TIMEOUT)
    .header("Authorization", format!("Bearer {}", handle.token))
    .query(&[(param_key, value)])
    .send()
    .await
    .map_err(|e| format!("拉取媒体失败: {e}"))?;
  if resp.status() == reqwest::StatusCode::NO_CONTENT {
    return Ok(None);
  }
  if !resp.status().is_success() {
    return Err(format!("拉取媒体失败 (HTTP {})", resp.status().as_u16()));
  }
  let content_type = resp
    .headers()
    .get(reqwest::header::CONTENT_TYPE)
    .and_then(|v| v.to_str().ok())
    .unwrap_or("application/octet-stream")
    .to_string();
  let bytes = resp
    .bytes()
    .await
    .map_err(|e| format!("读取媒体数据失败: {e}"))?;
  if bytes.is_empty() || bytes.len() > MAX_MEDIA_BYTES {
    return Ok(None);
  }
  let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
  Ok(Some(format!("data:{content_type};base64,{encoded}")))
}

pub async fn download_attachment(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
  attachment_id: i64,
  dest_path: &Path,
) -> Result<(), String> {
  let (rt, handle) = ensure_running(app, mgr, profile_id).await?;
  let url = format!("http://127.0.0.1:{}/media/attachment", handle.port);
  let resp = rt
    .http
    .get(&url)
    .timeout(Duration::from_secs(180))
    .header("Authorization", format!("Bearer {}", handle.token))
    .query(&[("id", attachment_id.to_string())])
    .send()
    .await
    .map_err(|e| format!("下载附件失败: {e}"))?;
  if !resp.status().is_success() {
    return Err(format!("下载附件失败 (HTTP {})", resp.status().as_u16()));
  }
  let bytes = resp
    .bytes()
    .await
    .map_err(|e| format!("读取附件数据失败: {e}"))?;
  let dest_owned = dest_path.to_path_buf();
  tokio::task::spawn_blocking(move || std::fs::write(&dest_owned, &bytes))
    .await
    .map_err(|e| format!("保存附件任务异常: {e}"))?
    .map_err(|e| format!("写入附件失败: {e}"))
}

pub async fn stage_attachment(
  app: &AppHandle,
  mgr: &SessionManager,
  profile_id: &str,
  src_path: &Path,
) -> Result<StagedAttachment, String> {
  let (rt, handle) = ensure_running(app, mgr, profile_id).await?;
  let filename = src_path
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("attachment")
    .to_string();
  let src_owned = src_path.to_path_buf();
  let bytes = tokio::task::spawn_blocking(move || {
    let meta = std::fs::metadata(&src_owned).map_err(|e| format!("读取本地附件信息失败: {e}"))?;
    if meta.len() > MAX_UPLOAD_BYTES {
      return Err("附件大小超过 25 MB 上限".to_string());
    }
    std::fs::read(&src_owned).map_err(|e| format!("读取本地附件失败: {e}"))
  })
  .await
  .map_err(|e| format!("读取本地附件任务异常: {e}"))??;
  let encoded_name = url::form_urlencoded::Serializer::new(String::new())
    .append_pair("n", &filename)
    .finish()
    .trim_start_matches("n=")
    .to_string();
  let url = format!("http://127.0.0.1:{}/media/upload", handle.port);
  let resp = rt
    .http
    .post(&url)
    .header("Authorization", format!("Bearer {}", handle.token))
    .header("X-Filename", encoded_name)
    .body(bytes)
    .send()
    .await
    .map_err(|e| format!("暂存附件失败: {e}"))?;
  if !resp.status().is_success() {
    let text = resp.text().await.unwrap_or_default();
    return Err(if text.trim().is_empty() {
      "暂存附件失败".to_string()
    } else {
      text.trim().to_string()
    });
  }
  let body: Value = resp
    .json()
    .await
    .map_err(|e| format!("解析附件暂存响应失败: {e}"))?;
  Ok(StagedAttachment {
    path: body
      .get("path")
      .and_then(Value::as_str)
      .ok_or_else(|| "缺少附件暂存路径".to_string())?
      .to_string(),
    filename: body
      .get("filename")
      .and_then(Value::as_str)
      .unwrap_or(&filename)
      .to_string(),
    size: body.get("size").and_then(Value::as_u64).unwrap_or(0),
  })
}
