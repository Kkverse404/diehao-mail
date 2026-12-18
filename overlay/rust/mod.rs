// [INPUT]: Upstream Diehao crate::extensions contract, AppHandle, and SessionManager.
// [OUTPUT]: Community-safe stubs for Pro-only hooks plus desktop "pro" Tauri plugin hosting Diehao Mail.
// [POS]: Entrypoint injected at src-tauri/src/extensions_local/mod.rs; zero upstream Rust files modified.
// [PROTOCOL]: Update this header and overlay/rust/CLAUDE.md whenever upstream src-tauri/src/extensions.rs changes.

#[cfg(desktop)]
mod commands;
#[cfg(desktop)]
mod profiles;
#[cfg(desktop)]
mod proxy;
#[cfg(desktop)]
mod sidecar;

pub mod remote_control {
  pub fn is_official_sync_server(_sync_url: &str) -> bool {
    false
  }

  pub async fn verify_access(_app: &tauri::AppHandle, _sync_url: &str) -> Result<(), String> {
    Err("开源版与自建同步服务不支持远程指令控制电脑，仅支持同步账号、Cookie、代理池与聊天记录".to_string())
  }

  pub fn spawn_inbound_tool_call(
    _app: tauri::AppHandle,
    _webdav: crate::storage::WebDavConfig,
    _rt: std::sync::Arc<crate::self_hosted_sync::SelfHostedRealtimeRuntime>,
    _cu_settings: crate::storage::ComputerUseSettings,
    _local_dev_id: String,
    _call: crate::extensions::InboundRemoteToolCall,
  ) {
  }
}

pub mod group_tasks {
  pub async fn is_group_automation_allowed(_app: &tauri::AppHandle) -> bool {
    false
  }

  pub fn clean_task_card_title(_raw: &str) -> String {
    String::new()
  }

  pub fn extract_deliverables_from_reply(
    _content: &str,
    _media: &[crate::storage::GroupMediaAttachment],
    _owner: Option<&crate::storage::AccountKey>,
    _owner_name: &str,
    _now_ms: u64,
  ) -> Vec<crate::storage::TaskDeliverable> {
    Vec::new()
  }
}

pub mod studio {
  pub fn is_manual_approval(_approval_id: &str, _session_id: Option<&str>) -> bool {
    false
  }
}

#[cfg(desktop)]
pub mod local_gateway {
  pub async fn start_if_enabled(
    _app: tauri::AppHandle,
    _mgr: std::sync::Arc<crate::session_manager::SessionManager>,
  ) {
  }

  pub fn stop_global() {}
}

pub async fn start_background_services(
  app: tauri::AppHandle,
  mgr: std::sync::Arc<crate::session_manager::SessionManager>,
) {
  #[cfg(desktop)]
  sidecar::init_runtime(&app, mgr);
  #[cfg(not(desktop))]
  let _ = (app, mgr);
}

pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
  #[cfg(desktop)]
  {
    let plugin: tauri::plugin::TauriPlugin<tauri::Wry> = tauri::plugin::Builder::new("pro")
      .invoke_handler(tauri::generate_handler![
        commands::mail_list_profiles,
        commands::mail_create_profile,
        commands::mail_update_profile,
        commands::mail_delete_profile,
        commands::mail_status,
        commands::mail_restart,
        commands::mail_rpc,
        commands::mail_fetch_media,
        commands::mail_save_attachment,
        commands::mail_pick_and_stage_attachment,
        commands::mail_list_proxy_pools,
      ])
      .build();
    builder.plugin(plugin)
  }
  #[cfg(not(desktop))]
  {
    builder
  }
}

pub fn on_app_exit() {
  #[cfg(desktop)]
  sidecar::shutdown_all();
}
