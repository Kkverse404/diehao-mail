// [INPUT]: Diehao SessionManager proxy pools and a MailProfile's proxy selection.
// [OUTPUT]: Sanitized ProxyPoolOption summaries and resolved sidecar proxy arguments (never leaking passwords).
// [POS]: Bridge reusing SessionManager::resolve_external_proxy_url so mail profiles share Diehao's proxy pool.
// [PROTOCOL]: Update this header and overlay/rust/CLAUDE.md if SessionManager proxy resolution signatures change.

use super::profiles::{MailProfile, ProxyMode};
use crate::session_manager::SessionManager;
use serde::Serialize;
use url::Url;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyPoolOption {
  pub id: String,
  pub name: String,
  pub manual_count: usize,
  pub subscription_count: usize,
  pub active_local_count: usize,
  pub dynamic_rotating: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedProxy {
  pub cli_mode: &'static str,
  pub cli_url: Option<String>,
  pub label: String,
}

pub fn redact_proxy_label(u: &Url) -> String {
  let host = u.host_str().unwrap_or("proxy");
  match u.port_or_known_default() {
    Some(port) => format!("{}://{}:{}", u.scheme(), host, port),
    None => format!("{}://{}", u.scheme(), host),
  }
}

pub fn describe_profile_proxy(profile: &MailProfile, pool_name: Option<&str>) -> String {
  match profile.proxy_mode {
    ProxyMode::System => "系统代理".to_string(),
    ProxyMode::Direct => "直连".to_string(),
    ProxyMode::Custom => match profile.proxy_url.as_deref().and_then(|s| Url::parse(s).ok()) {
      Some(u) => redact_proxy_label(&u),
      None => "自定义代理".to_string(),
    },
    ProxyMode::Pool => match pool_name {
      Some(name) if !name.trim().is_empty() => format!("代理池 · {name}"),
      _ => "代理池".to_string(),
    },
  }
}

pub async fn list_proxy_pools(mgr: &SessionManager) -> Vec<ProxyPoolOption> {
  let snapshot = mgr.get_snapshot().await;
  snapshot
    .proxy_pools
    .into_iter()
    .map(|pool| {
      let active_local_count = crate::singbox_sidecar::get_pool_local_proxies(&pool.id).len();
      ProxyPoolOption {
        id: pool.id,
        name: pool.name,
        manual_count: pool.proxies.len(),
        subscription_count: pool.subscription_nodes.len(),
        active_local_count,
        dynamic_rotating: pool.dynamic_rotating,
      }
    })
    .collect()
}

pub async fn resolve_profile_proxy(
  mgr: &SessionManager,
  profile: &MailProfile,
) -> Result<ResolvedProxy, String> {
  let scope_id = format!("mail:{}", profile.id);
  match profile.proxy_mode {
    ProxyMode::System => Ok(ResolvedProxy {
      cli_mode: "system",
      cli_url: None,
      label: "系统代理".to_string(),
    }),
    ProxyMode::Direct => Ok(ResolvedProxy {
      cli_mode: "direct",
      cli_url: None,
      label: "直连".to_string(),
    }),
    ProxyMode::Custom => {
      let raw = profile
        .proxy_url
        .as_deref()
        .ok_or_else(|| "自定义代理地址为空".to_string())?;
      let resolved = mgr
        .resolve_external_proxy_url(&scope_id, "mail", Some(&profile.name), None, Some(raw))
        .await?
        .ok_or_else(|| "未能解析自定义代理地址".to_string())?;
      let label = redact_proxy_label(&resolved);
      Ok(ResolvedProxy {
        cli_mode: "custom",
        cli_url: Some(resolved.to_string()),
        label,
      })
    }
    ProxyMode::Pool => {
      let pool_id = profile
        .proxy_pool_id
        .as_deref()
        .ok_or_else(|| "未选择代理池".to_string())?;
      let pools = list_proxy_pools(mgr).await;
      let pool_name = pools
        .iter()
        .find(|p| p.id == pool_id)
        .map(|p| p.name.as_str());
      let resolved = mgr
        .resolve_external_proxy_url(&scope_id, "mail", Some(&profile.name), Some(pool_id), None)
        .await
        .map_err(|err| {
          format!("{err}（订阅节点需先在「代理池」启用并至少被一个活跃路由拉起，或填写手动代理地址）")
        })?
        .ok_or_else(|| "代理池未返回可用出口地址".to_string())?;
      let label = describe_profile_proxy(profile, pool_name);
      Ok(ResolvedProxy {
        cli_mode: "custom",
        cli_url: Some(resolved.to_string()),
        label,
      })
    }
  }
}
