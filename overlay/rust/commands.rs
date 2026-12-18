// [INPUT]: Tauri IPC calls from the desktop manager webview (plugin:pro|mail_*).
// [OUTPUT]: JSON results for profile CRUD, sidecar status/RPC/media, attachment dialogs, and proxy pool listing.
// [POS]: Thin IPC command layer registered by mod.rs; must stay 1:1 with commands.txt and capabilities-patch.json.
// [PROTOCOL]: Update this header, commands.txt, capabilities-patch.json, and overlay/rust/CLAUDE.md on command changes.

use super::profiles::{self, MailProfileInput};
use super::proxy::{self, ProxyPoolOption};
use super::sidecar::{self, EngineStatus, ProfileView, StagedAttachment};
use crate::session_manager::SessionManager;
use serde_json::Value;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

#[tauri::command]
pub async fn mail_list_profiles(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
) -> Result<Vec<ProfileView>, String> {
  sidecar::list_profile_views(&app, &mgr).await
}

#[tauri::command]
pub async fn mail_create_profile(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  input: MailProfileInput,
) -> Result<Vec<ProfileView>, String> {
  let dir = sidecar::app_data_dir(&app)?;
  profiles::create_profile(&dir, input)?;
  sidecar::list_profile_views(&app, &mgr).await
}

#[tauri::command]
pub async fn mail_update_profile(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  id: String,
  input: MailProfileInput,
) -> Result<Vec<ProfileView>, String> {
  let dir = sidecar::app_data_dir(&app)?;
  let (_updated, proxy_changed) = profiles::update_profile(&dir, &id, input)?;
  if proxy_changed {
    sidecar::stop_profile_locked(&app, &id).await;
  }
  sidecar::list_profile_views(&app, &mgr).await
}

#[tauri::command]
pub async fn mail_delete_profile(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  id: String,
) -> Result<Vec<ProfileView>, String> {
  profiles::validate_profile_id(&id)?;
  if id == profiles::DEFAULT_PROFILE_ID {
    return Err("默认邮箱空间不可删除".to_string());
  }
  sidecar::stop_profile_locked(&app, &id).await;
  let dir = sidecar::app_data_dir(&app)?;
  profiles::delete_profile(&dir, &id)?;
  sidecar::list_profile_views(&app, &mgr).await
}

#[tauri::command]
pub async fn mail_status(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
) -> Result<EngineStatus, String> {
  sidecar::get_status(&app, &mgr, &profile_id).await
}

#[tauri::command]
pub async fn mail_restart(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
) -> Result<EngineStatus, String> {
  sidecar::restart_profile(&app, &mgr, &profile_id).await
}

#[tauri::command]
pub async fn mail_rpc(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
  method: String,
  params: Option<Value>,
) -> Result<Value, String> {
  let arr = match params {
    Some(Value::Array(items)) => Value::Array(items),
    Some(Value::Null) | None => Value::Array(Vec::new()),
    Some(_) => return Err("RPC params 必须为数组".to_string()),
  };
  sidecar::call_rpc(&app, &mgr, &profile_id, &method, arr).await
}

#[tauri::command]
pub async fn mail_fetch_media(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
  kind: String,
  value: String,
) -> Result<Option<String>, String> {
  sidecar::fetch_media_data_url(&app, &mgr, &profile_id, &kind, &value).await
}

#[tauri::command]
pub async fn mail_save_attachment(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
  attachment_id: i64,
  filename: String,
) -> Result<Option<String>, String> {
  use tauri_plugin_dialog::DialogExt;

  let (tx, rx) = tokio::sync::oneshot::channel();
  let mut dialog = app.dialog().file().set_file_name(&filename);
  if let Ok(dl) = app.path().download_dir() {
    dialog = dialog.set_directory(dl);
  }
  dialog.save_file(move |picked| {
    let _ = tx.send(picked);
  });
  let Some(picked) = rx.await.map_err(|_| "保存对话框已取消".to_string())? else {
    return Ok(None);
  };
  let dest = picked
    .into_path()
    .map_err(|e| format!("无法解析保存路径: {e}"))?;
  sidecar::download_attachment(&app, &mgr, &profile_id, attachment_id, &dest).await?;
  Ok(Some(dest.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn mail_pick_and_stage_attachment(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  profile_id: String,
) -> Result<Option<StagedAttachment>, String> {
  use tauri_plugin_dialog::DialogExt;

  let (tx, rx) = tokio::sync::oneshot::channel();
  app.dialog().file().pick_file(move |picked| {
    let _ = tx.send(picked);
  });
  let Some(picked) = rx.await.map_err(|_| "选择文件对话框已取消".to_string())? else {
    return Ok(None);
  };
  let src = picked
    .into_path()
    .map_err(|e| format!("无法解析所选文件路径: {e}"))?;
  let staged = sidecar::stage_attachment(&app, &mgr, &profile_id, &src).await?;
  Ok(Some(staged))
}

#[tauri::command]
pub async fn mail_list_proxy_pools(
  mgr: State<'_, Arc<SessionManager>>,
) -> Result<Vec<ProxyPoolOption>, String> {
  Ok(proxy::list_proxy_pools(&mgr).await)
}
