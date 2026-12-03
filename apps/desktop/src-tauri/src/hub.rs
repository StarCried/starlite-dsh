use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use atomic_write_file::AtomicWriteFile;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

const HUB_PROTOCOL_VERSION: u8 = 1;
const MAX_REQUEST_HEADER_BYTES: usize = 8 * 1024;
const MAX_HUB_BODY_BYTES: usize = 32 * 1024;
const MAX_CONCURRENT_CONNECTIONS: usize = 32;
const MAX_LISTEN_ATTEMPTS: usize = 16;
const PERSISTENT_HEARTBEAT_TTL: Duration = Duration::from_secs(45);
const DEFAULT_TRANSIENT_TTL: Duration = Duration::from_secs(180);
const MIN_TRANSIENT_TTL_MS: u64 = 1_000;
const MAX_TRANSIENT_TTL_MS: u64 = 600_000;
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(2);
const CONTROL_LEASE_MS: u64 = 300_000;
const ACK_START_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_COMMAND_TIMEOUT: Duration = Duration::from_secs(35);

const BROWSER_BLOCKED_PORTS: &[u16] = &[
    0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
    102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
    465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990,
    993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
    6668, 6669, 6697, 10080,
];

const PET_STATES: &[&str] = &[
    "idle",
    "thinking",
    "working",
    "completed",
    "error",
    "blocked",
    "approval",
];

const PET_ACTIVITIES: &[&str] = &[
    "thinking",
    "responding",
    "command",
    "editing",
    "reading",
    "searching",
    "compacting",
    "tool",
    "waiting",
    "completed",
    "error",
    "blocked",
    "idle",
];

const BUBBLE_KINDS: &[&str] = &["reasoning", "response", "tool", "notice"];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubRuntimeDescriptor {
    pub protocol_version: u8,
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub started_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSourceSummary {
    pub source_id: String,
    pub agent: String,
    pub name: String,
    pub persistent: bool,
    pub session_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_host: Option<String>,
    pub can_focus: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStateEventPayload {
    pub source_id: String,
    pub agent: String,
    pub name: String,
    pub persistent: bool,
    pub can_focus: bool,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bubble: Option<HubBubble>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_host: Option<String>,
    pub emitted_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBubble {
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSourceRemovedPayload {
    pub source_id: String,
    pub reason: &'static str,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlAckPayload {
    pub control_version: u8,
    pub lease_id: String,
    pub command_id: String,
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlReleasePayload {
    pub lease_id: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlDesktopReportPayload {
    pub control_version: u8,
    pub enabled: bool,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ControlModelReport>,
    pub preferences: ControlPreferencesReport,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlModelReport {
    pub revision: String,
    pub title: String,
    pub animations: Vec<ControlAnimationReport>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlAnimationReport {
    pub name: String,
    pub duration_ms: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPreferencesReport {
    pub bubbles_visible: bool,
    pub pointer_enabled: bool,
    pub scale: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ControlResult {
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Clone, Default)]
struct ProcessFocusHints {
    ancestor_pids: Vec<u32>,
    app_exes: Vec<String>,
}

#[derive(Clone)]
struct HubSourceRecord {
    source_id: String,
    agent: String,
    name: String,
    persistent: bool,
    pid: Option<u32>,
    window_pid: Option<u32>,
    focus_hints: ProcessFocusHints,
    session_title: Option<String>,
    remote_host: Option<String>,
    last_seen: Instant,
    ttl: Duration,
}

struct ControlLease {
    source_id: String,
    lease_id: String,
    title: String,
    last_activity: Instant,
}

struct PendingCommand {
    kind: String,
    lease_id: String,
    tx: mpsc::Sender<AckEvent>,
}

enum AckEvent {
    Started,
    Done(ControlResult),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAgentPresence {
    pub agent: String,
    pub name: String,
    pub can_focus: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundAgentContext {
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_host: Option<String>,
    pub scoped_by_host: bool,
}

#[derive(Default)]
struct HubInner {
    sources: HashMap<String, HubSourceRecord>,
    desktop_agents: Vec<DesktopAgentPresence>,
    dsh_connected: bool,
    desktop: Option<ControlDesktopReportPayload>,
    external_control_busy: bool,
    owner: Option<ControlLease>,
    sequence: u64,
    pending: HashMap<String, PendingCommand>,
}

trait HubEmitter: Send + Sync + 'static {
    fn emit_json(&self, event: &str, payload: Value);
}

struct TauriEmitter(AppHandle);

impl HubEmitter for TauriEmitter {
    fn emit_json(&self, event: &str, payload: Value) {
        let _ = self.0.emit(event, payload);
    }
}

pub struct HubServer {
    pub port: u16,
    pub token: String,
    descriptor_path: Option<PathBuf>,
    scan_desktop: bool,
    shutdown: Arc<AtomicBool>,
    inner: Arc<Mutex<HubInner>>,
    ssh_relays: Mutex<crate::ssh_relay::SshRelayManager>,
    emitter: Arc<dyn HubEmitter>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentIconAsset {
    pub dark_url: String,
    pub light_url: String,
}

#[derive(Default)]
pub struct HubState {
    server: Mutex<Option<Arc<HubServer>>>,
    icons: Mutex<HashMap<String, AgentIconAsset>>,
}

impl HubState {
    pub fn start(&self, app: &AppHandle) -> Result<(), String> {
        let descriptor_path = resolve_hub_descriptor_path(app)?;
        let emitter: Arc<dyn HubEmitter> = Arc::new(TauriEmitter(app.clone()));
        let server = HubServer::start(Some(descriptor_path), emitter)?;
        if let Ok(mut slot) = self.server.lock() {
            *slot = Some(server);
        }
        Ok(())
    }

    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.server.lock() {
            if let Some(server) = slot.take() {
                server.stop();
            }
        }
    }

    fn current(&self) -> Option<Arc<HubServer>> {
        self.server.lock().ok().and_then(|slot| slot.clone())
    }
}

impl HubServer {
    fn start(
        descriptor_path: Option<PathBuf>,
        emitter: Arc<dyn HubEmitter>,
    ) -> Result<Arc<Self>, String> {
        let listener = bind_safe_loopback()?;
        let port = listener
            .local_addr()
            .map_err(|_| "hub loopback address unavailable")?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|_| "hub socket setup failed")?;
        let token = generate_token();
        let started_at = now_ms();
        let descriptor = HubRuntimeDescriptor {
            protocol_version: HUB_PROTOCOL_VERSION,
            port,
            token: token.clone(),
            pid: std::process::id(),
            started_at,
        };
        if let Some(path) = &descriptor_path {
            write_descriptor(path, &descriptor)?;
        }

        let scan_desktop = descriptor_path.is_some();
        let initial_desktop_agents = if scan_desktop {
            detect_running_desktop_agents()
        } else {
            Vec::new()
        };
        let server = Arc::new(Self {
            port,
            token,
            descriptor_path,
            scan_desktop,
            shutdown: Arc::new(AtomicBool::new(false)),
            inner: Arc::new(Mutex::new(HubInner {
                desktop_agents: initial_desktop_agents,
                ..HubInner::default()
            })),
            ssh_relays: Mutex::new(crate::ssh_relay::SshRelayManager::default()),
            emitter,
        });

        let accept_server = Arc::clone(&server);
        let active_connections = Arc::new(AtomicUsize::new(0));
        thread::Builder::new()
            .name("starlite-hub-accept".into())
            .spawn(move || accept_loop(listener, accept_server, active_connections))
            .map_err(|_| "failed to spawn hub listener")?;

        let watchdog_server = Arc::clone(&server);
        thread::Builder::new()
            .name("starlite-hub-watchdog".into())
            .spawn(move || watchdog_loop(watchdog_server))
            .map_err(|_| "failed to spawn hub watchdog")?;

        Ok(server)
    }

    pub fn stop(&self) {
        if self.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut relays) = self.ssh_relays.lock() {
            relays.stop_all(self);
        }
        let frames = self.release_lease_locked("unavailable");
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
        if let Some(path) = &self.descriptor_path {
            let _ = std::fs::remove_file(path);
        }
        // Wake non-blocking accept loop promptly if needed.
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
    }

    pub fn report_desktop(&self, report: ControlDesktopReportPayload, external_busy: bool) {
        let frames = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let prev_revision = inner
                .desktop
                .as_ref()
                .and_then(|d| d.model.as_ref())
                .map(|m| m.revision.clone());
            let next_revision = report.model.as_ref().map(|m| m.revision.clone());
            let enabled = report.enabled;
            let available = report.available;
            inner.desktop = Some(report);
            inner.external_control_busy = external_busy;
            if inner.owner.is_some() {
                if !enabled {
                    release_owner_inner(&mut inner, "disabled")
                } else if !available {
                    release_owner_inner(&mut inner, "unavailable")
                } else if prev_revision != next_revision {
                    release_owner_inner(&mut inner, "model-changed")
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
    }

    pub fn acknowledge_control(&self, ack: ControlAckPayload) {
        if ack.control_version != 1 {
            return;
        }
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        let Some(owner) = &inner.owner else {
            return;
        };
        if owner.lease_id != ack.lease_id {
            return;
        }
        if ack.status == "started" {
            if let Some(pending) = inner.pending.get(&ack.command_id) {
                if pending.lease_id == ack.lease_id {
                    let _ = pending.tx.send(AckEvent::Started);
                }
            }
            return;
        }
        if let Some(pending) = inner.pending.remove(&ack.command_id) {
            if pending.lease_id == ack.lease_id {
                let _ = pending.tx.send(AckEvent::Done(ControlResult {
                    status: ack.status,
                    reason: ack.reason,
                }));
            }
        }
    }

    pub fn release_control_from_desktop(&self, release: ControlReleasePayload) {
        let frames = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner
                .owner
                .as_ref()
                .is_some_and(|owner| owner.lease_id == release.lease_id)
            {
                release_owner_inner(&mut inner, &release.reason)
            } else {
                Vec::new()
            }
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
    }

    pub fn active_sources(&self) -> Vec<HubSourceSummary> {
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };
        inner
            .sources
            .values()
            .map(|source| HubSourceSummary {
                source_id: source.source_id.clone(),
                agent: source.agent.clone(),
                name: source.name.clone(),
                persistent: source.persistent,
                session_title: source.session_title.clone(),
                remote_host: source.remote_host.clone(),
                can_focus: source.remote_host.is_some()
                    || source.window_pid.or(source.pid).is_some(),
            })
            .collect()
    }

    pub fn desktop_agents(&self) -> Vec<DesktopAgentPresence> {
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };
        inner.desktop_agents.clone()
    }

    fn reconcile_ssh_relays(self: &Arc<Self>) {
        if !self.scan_desktop || self.shutdown.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut relays) = self.ssh_relays.lock() {
            relays.reconcile(self);
        }
    }

    fn refresh_desktop_agents(&self) {
        if !self.scan_desktop {
            return;
        }
        let next = detect_running_desktop_agents();
        let changed = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.desktop_agents == next {
                false
            } else {
                inner.desktop_agents = next.clone();
                true
            }
        };
        if changed {
            self.emitter.emit_json(
                "hub-desktop-agents",
                serde_json::to_value(next).unwrap_or(Value::Null),
            );
        }
    }

    pub fn focus_agent(
        &self,
        agent: &str,
        session_title: Option<&str>,
        remote_host: Option<&str>,
    ) -> Result<(), String> {
        let mut hints = ProcessFocusHints::default();
        let mut fallback_title: Option<(Instant, String)> = None;
        let normalized_remote = remote_host
            .map(str::trim)
            .filter(|h| !h.is_empty() && is_valid_remote_host(h));
        if let Ok(inner) = self.inner.lock() {
            for source in inner.sources.values() {
                if source.agent != agent {
                    continue;
                }
                if let Some(target_host) = normalized_remote {
                    if !source
                        .remote_host
                        .as_deref()
                        .is_some_and(|h| h.eq_ignore_ascii_case(target_host))
                    {
                        continue;
                    }
                }
                let mut seeds = Vec::new();
                if let Some(pid) = source.window_pid {
                    seeds.push(pid);
                }
                if let Some(pid) = source.pid {
                    if !seeds.contains(&pid) {
                        seeds.push(pid);
                    }
                }
                let live_hints = resolve_focus_hints(&seeds);
                hints = merge_focus_hints(hints, &live_hints);
                hints = merge_focus_hints(hints, &source.focus_hints);
                if let Some(title) = &source.session_title {
                    let lower = title.trim().to_ascii_lowercase();
                    if !lower.is_empty() && !is_generic_agent_title(&lower, agent) {
                        let newer = fallback_title
                            .as_ref()
                            .is_none_or(|(seen, _)| source.last_seen > *seen);
                        if newer {
                            fallback_title = Some((source.last_seen, title.clone()));
                        }
                    }
                }
            }
        }
        let target_title = session_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| fallback_title.as_ref().map(|(_, t)| t.as_str()));
        focus_agent_window(&hints, agent, target_title, normalized_remote)
    }

    pub fn focus_source(&self, source_id: &str) -> Result<(), String> {
        let (agent, hints, session_title, remote_host) = {
            let Ok(inner) = self.inner.lock() else {
                return Err("hub unavailable".into());
            };
            let Some(source) = inner.sources.get(source_id) else {
                return Err("source not found".into());
            };
            let mut seeds = Vec::new();
            if let Some(pid) = source.window_pid {
                seeds.push(pid);
            }
            if let Some(pid) = source.pid {
                if !seeds.contains(&pid) {
                    seeds.push(pid);
                }
            }
            let live_hints = resolve_focus_hints(&seeds);
            let merged = merge_focus_hints(live_hints, &source.focus_hints);
            (
                source.agent.clone(),
                merged,
                source.session_title.clone(),
                source.remote_host.clone(),
            )
        };
        focus_agent_window(
            &hints,
            &agent,
            session_title.as_deref(),
            remote_host.as_deref(),
        )
    }

    pub(crate) fn dispatch_remote_request(
        &self,
        host: &str,
        method: &str,
        path: &str,
        mut body: Option<Value>,
    ) -> (u16, Option<Value>) {
        if !is_valid_remote_host(host) {
            return (400, None);
        }
        // Remote SSH relays may never hijack the local DSH connection endpoint.
        if path == "/v1/dsh/connect" {
            return (403, None);
        }
        if matches!(path, "/v1/source/register" | "/v1/event") {
            if let Some(Value::Object(ref mut map)) = body {
                map.insert("remoteHost".into(), Value::String(host.to_owned()));
                map.remove("pid");
                map.remove("windowPid");
            }
        }
        self.handle_request(method, path, body)
    }

    pub(crate) fn remove_remote_host_sources(&self, host: &str) {
        let (removed_ids, frames) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let removed_ids: Vec<String> = inner
                .sources
                .iter()
                .filter(|(_, s)| {
                    s.remote_host
                        .as_deref()
                        .is_some_and(|h| h.eq_ignore_ascii_case(host))
                })
                .map(|(id, _)| id.clone())
                .collect();
            let mut frames = Vec::new();
            for id in &removed_ids {
                inner.sources.remove(id);
                if inner
                    .owner
                    .as_ref()
                    .is_some_and(|owner| &owner.source_id == id)
                {
                    frames.extend(release_owner_inner(&mut inner, "disconnected"));
                }
            }
            (removed_ids, frames)
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
        for source_id in removed_ids {
            self.emitter.emit_json(
                "hub-source-removed",
                serde_json::to_value(HubSourceRemovedPayload {
                    source_id,
                    reason: "stopped",
                })
                .unwrap_or(Value::Null),
            );
        }
    }

    pub fn set_dsh_connected(&self, connected: bool) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.dsh_connected = connected;
        }
    }

    fn release_lease_locked(&self, reason: &str) -> Vec<Value> {
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        release_owner_inner(&mut inner, reason)
    }

    fn handle_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Option<Value>) {
        match (method, path) {
            ("GET", "/v1/health") => (204, None),
            ("POST", "/v1/source/register") => match self.handle_register(body) {
                Ok(()) => (204, None),
                Err(_) => (400, None),
            },
            ("POST", "/v1/source/heartbeat") => match self.handle_heartbeat(body) {
                Ok(()) => (204, None),
                Err(_) => (409, None),
            },
            ("POST", "/v1/source/unregister") => match self.handle_unregister(body) {
                Ok(()) => (204, None),
                Err(_) => (400, None),
            },
            ("POST", "/v1/event") => match self.handle_event(body) {
                Ok(()) => (204, None),
                Err(_) => (400, None),
            },
            ("POST", "/v1/control/inspect") => match self.handle_control_inspect(body) {
                Ok(value) => (200, Some(value)),
                Err(_) => (400, None),
            },
            ("POST", "/v1/control/command") => match self.handle_control_command(body) {
                Ok(value) => (200, Some(value)),
                Err(_) => (400, None),
            },
            ("POST", "/v1/dsh/connect") => self.handle_dsh_connect(body),
            _ => (404, None),
        }
    }

    fn handle_dsh_connect(&self, body: Option<Value>) -> (u16, Option<Value>) {
        let Ok(row) = as_object(body.as_ref()) else {
            return (400, None);
        };
        if check_version(row).is_err() {
            return (400, None);
        }
        let Some(url) = row.get("url").and_then(Value::as_str) else {
            return (400, None);
        };
        if !crate::startup::is_valid_connection_url(url) {
            return (400, None);
        }
        let already_connected = self
            .inner
            .lock()
            .map(|inner| inner.dsh_connected)
            .unwrap_or(true);
        if already_connected {
            return (409, None);
        }
        self.emitter
            .emit_json("hub-dsh-connect", json!({ "url": url }));
        (204, None)
    }

    fn handle_register(&self, body: Option<Value>) -> Result<(), String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let agent = parse_slug_field(row, "agent")?;
        let name = parse_text_field(row, "name", 60)?;
        let persistent = row
            .get("persistent")
            .and_then(Value::as_bool)
            .ok_or("missing persistent")?;
        let remote_host = parse_optional_remote_host(row, "remoteHost")?;
        let (pid, window_pid) = if remote_host.is_some() {
            (None, None)
        } else {
            (
                parse_optional_pid(row, "pid")?,
                parse_optional_pid(row, "windowPid")?,
            )
        };
        let session_title = parse_optional_text_field(row, "sessionTitle", 120)?;
        let can_focus = remote_host.is_some() || window_pid.or(pid).is_some();
        let focus_seeds: Vec<u32> = [window_pid, pid].into_iter().flatten().collect();
        let focus_hints = resolve_focus_hints(&focus_seeds);

        {
            let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
            inner.sources.insert(
                source_id.clone(),
                HubSourceRecord {
                    source_id: source_id.clone(),
                    agent: agent.clone(),
                    name: name.clone(),
                    persistent,
                    pid,
                    window_pid,
                    focus_hints,
                    session_title: session_title.clone(),
                    remote_host: remote_host.clone(),
                    last_seen: Instant::now(),
                    ttl: if persistent {
                        PERSISTENT_HEARTBEAT_TTL
                    } else {
                        DEFAULT_TRANSIENT_TTL
                    },
                },
            );
        }

        let payload = HubStateEventPayload {
            source_id,
            agent,
            name,
            persistent,
            can_focus,
            state: "idle".into(),
            activity: Some("idle".into()),
            bubble: None,
            tool_name: None,
            session_title,
            remote_host,
            emitted_at: now_ms(),
        };
        self.emitter.emit_json(
            "hub-state-event",
            serde_json::to_value(payload).unwrap_or(Value::Null),
        );
        Ok(())
    }

    fn handle_heartbeat(&self, body: Option<Value>) -> Result<(), String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
        let source = inner.sources.get_mut(&source_id).ok_or("unknown source")?;
        source.last_seen = Instant::now();
        Ok(())
    }

    fn handle_unregister(&self, body: Option<Value>) -> Result<(), String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let (removed, frames) = {
            let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
            let removed = inner.sources.remove(&source_id).is_some();
            let frames = if inner
                .owner
                .as_ref()
                .is_some_and(|owner| owner.source_id == source_id)
            {
                release_owner_inner(&mut inner, "session-ended")
            } else {
                Vec::new()
            };
            (removed, frames)
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
        if removed {
            self.emitter.emit_json(
                "hub-source-removed",
                serde_json::to_value(HubSourceRemovedPayload {
                    source_id,
                    reason: "stopped",
                })
                .unwrap_or(Value::Null),
            );
        }
        Ok(())
    }

    fn handle_event(&self, body: Option<Value>) -> Result<(), String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let agent = parse_slug_field(row, "agent")?;
        let name = parse_text_field(row, "name", 60)?;
        let state = row
            .get("state")
            .and_then(Value::as_str)
            .filter(|s| PET_STATES.contains(s))
            .ok_or("invalid state")?
            .to_owned();
        let activity = match row.get("activity") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if PET_ACTIVITIES.contains(&s.as_str()) => Some(s.clone()),
            _ => return Err("invalid activity".into()),
        };
        let bubble = match row.get("bubble") {
            None | Some(Value::Null) => None,
            Some(Value::Object(map)) => {
                let kind = map
                    .get("kind")
                    .and_then(Value::as_str)
                    .filter(|k| BUBBLE_KINDS.contains(k))
                    .ok_or("invalid bubble kind")?
                    .to_owned();
                let text = map
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(|s| sanitize_single_line(s, 120))
                    .ok_or("invalid bubble text")?;
                Some(HubBubble { kind, text })
            }
            _ => return Err("invalid bubble".into()),
        };
        let tool_name = match row.get("toolName") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(sanitize_single_line(s, 60).ok_or("invalid tool")?),
            _ => return Err("invalid toolName".into()),
        };
        let session_title = match row.get("sessionTitle") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                Some(sanitize_single_line(s, 120).ok_or("invalid sessionTitle")?)
            }
            _ => return Err("invalid sessionTitle".into()),
        };
        let remote_host = parse_optional_remote_host(row, "remoteHost")?;
        let persistent_opt = row.get("persistent").and_then(Value::as_bool);
        let (pid, window_pid) = if remote_host.is_some() {
            (None, None)
        } else {
            (
                parse_optional_pid(row, "pid")?,
                parse_optional_pid(row, "windowPid")?,
            )
        };
        let ttl = match row.get("ttlMs") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let ms = v.as_u64().ok_or("invalid ttlMs")?;
                if !(MIN_TRANSIENT_TTL_MS..=MAX_TRANSIENT_TTL_MS).contains(&ms) {
                    return Err("ttlMs out of range".into());
                }
                Some(Duration::from_millis(ms))
            }
        };

        let fresh_seeds: Vec<u32> = [window_pid, pid].into_iter().flatten().collect();
        let fresh_hints = resolve_focus_hints(&fresh_seeds);

        let (persistent, can_focus, merged_remote_host, activity_frame) = {
            let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
            let existing = inner.sources.get(&source_id);
            let persistent =
                persistent_opt.unwrap_or_else(|| existing.is_some_and(|s| s.persistent));
            let merged_remote_host = remote_host
                .clone()
                .or_else(|| existing.and_then(|s| s.remote_host.clone()));
            let (merged_pid, merged_window_pid, merged_hints) = if merged_remote_host.is_some() {
                (None, None, ProcessFocusHints::default())
            } else {
                let merged_pid = pid.or_else(|| existing.and_then(|s| s.pid));
                let merged_window_pid = window_pid.or_else(|| existing.and_then(|s| s.window_pid));
                let merged_hints = match existing {
                    Some(prev) => merge_focus_hints(fresh_hints, &prev.focus_hints),
                    None => fresh_hints,
                };
                (merged_pid, merged_window_pid, merged_hints)
            };
            let merged_title = session_title
                .clone()
                .or_else(|| existing.and_then(|s| s.session_title.clone()));
            let merged_ttl = if persistent {
                PERSISTENT_HEARTBEAT_TTL
            } else {
                ttl.or_else(|| existing.map(|s| s.ttl))
                    .unwrap_or(DEFAULT_TRANSIENT_TTL)
            };
            inner.sources.insert(
                source_id.clone(),
                HubSourceRecord {
                    source_id: source_id.clone(),
                    agent: agent.clone(),
                    name: name.clone(),
                    persistent,
                    pid: merged_pid,
                    window_pid: merged_window_pid,
                    focus_hints: merged_hints,
                    session_title: merged_title,
                    remote_host: merged_remote_host.clone(),
                    last_seen: Instant::now(),
                    ttl: merged_ttl,
                },
            );
            // Renew active lease if the owning source reported fresh work activity.
            let activity_frame = if matches!(state.as_str(), "thinking" | "working")
                && inner
                    .owner
                    .as_ref()
                    .is_some_and(|owner| owner.source_id == source_id)
            {
                if let Some(owner) = inner.owner.as_mut() {
                    owner.last_activity = Instant::now();
                }
                Some(build_control_frame(&mut inner, "activity", json!({})))
            } else {
                None
            };
            (
                persistent,
                merged_remote_host.is_some() || merged_window_pid.or(merged_pid).is_some(),
                merged_remote_host,
                activity_frame,
            )
        };

        if let Some(frame) = activity_frame {
            self.emitter.emit_json("hub-control-frame", frame);
        }

        let payload = HubStateEventPayload {
            source_id,
            agent,
            name,
            persistent,
            can_focus,
            state,
            activity,
            bubble,
            tool_name,
            session_title,
            remote_host: merged_remote_host,
            emitted_at: now_ms(),
        };
        self.emitter.emit_json(
            "hub-state-event",
            serde_json::to_value(payload).unwrap_or(Value::Null),
        );
        Ok(())
    }

    fn handle_control_inspect(&self, body: Option<Value>) -> Result<Value, String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
        let enabled = inner.desktop.as_ref().is_some_and(|d| d.enabled);
        let ready = enabled
            && inner
                .desktop
                .as_ref()
                .is_some_and(|d| d.available && d.model.is_some());
        let controlled_by_self = inner
            .owner
            .as_ref()
            .is_some_and(|owner| owner.source_id == source_id);
        let busy = inner.external_control_busy
            || inner
                .owner
                .as_ref()
                .is_some_and(|owner| owner.source_id != source_id);
        let mut response = json!({
            "enabled": enabled,
            "available": ready,
            "controlledBySelf": controlled_by_self,
            "busy": busy,
            "leaseMs": CONTROL_LEASE_MS,
        });
        if let Some(desktop) = &inner.desktop {
            if let Some(model) = &desktop.model {
                response["model"] = json!({
                    "title": model.title,
                    "animations": model.animations,
                });
            }
            response["preferences"] = json!({
                "bubblesVisible": desktop.preferences.bubbles_visible,
                "pointerEnabled": desktop.preferences.pointer_enabled,
                "scale": desktop.preferences.scale,
            });
        }
        Ok(response)
    }

    fn handle_control_command(&self, body: Option<Value>) -> Result<Value, String> {
        let row = as_object(body.as_ref())?;
        check_version(row)?;
        let source_id = parse_uuid_field(row, "sourceId")?;
        let session_title = parse_optional_text_field(row, "sessionTitle", 120)?;
        let action = row
            .get("action")
            .and_then(Value::as_str)
            .ok_or("missing action")?;

        match action {
            "release" => {
                let (result, frames) = {
                    let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
                    match &inner.owner {
                        None => (control_result("completed", None), Vec::new()),
                        Some(owner) if owner.source_id != source_id => {
                            (control_result("rejected", Some("not-owner")), Vec::new())
                        }
                        Some(_) => (
                            control_result("completed", None),
                            release_owner_inner(&mut inner, "user"),
                        ),
                    }
                };
                for frame in frames {
                    self.emitter.emit_json("hub-control-frame", frame);
                }
                Ok(serde_json::to_value(result).unwrap_or(Value::Null))
            }
            "acquire" | "renew" => {
                let is_renew = action == "renew";
                let prepared = {
                    let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
                    let enabled = inner.desktop.as_ref().is_some_and(|d| d.enabled);
                    let ready = enabled
                        && inner
                            .desktop
                            .as_ref()
                            .is_some_and(|d| d.available && d.model.is_some());
                    if !ready {
                        return Ok(json!(control_result(
                            "rejected",
                            Some(if enabled { "unavailable" } else { "disabled" })
                        )));
                    }
                    if inner.external_control_busy {
                        return Ok(json!(control_result("rejected", Some("busy"))));
                    }
                    if is_renew {
                        match &inner.owner {
                            None => {
                                return Ok(json!(control_result("rejected", Some("not-owner"))))
                            }
                            Some(owner) if owner.source_id != source_id => {
                                return Ok(json!(control_result("rejected", Some("busy"))));
                            }
                            _ => {}
                        }
                    } else if inner
                        .owner
                        .as_ref()
                        .is_some_and(|owner| owner.source_id != source_id)
                    {
                        return Ok(json!(control_result("rejected", Some("busy"))));
                    }
                    if inner.pending.values().any(|p| p.kind == "acquire") {
                        return Ok(json!(control_result("rejected", Some("busy"))));
                    }
                    let fallback_title = inner
                        .sources
                        .get(&source_id)
                        .map(|s| s.name.clone())
                        .unwrap_or_else(|| "Agent session".into());
                    let title = session_title.unwrap_or(fallback_title);
                    if let Some(owner) = inner.owner.as_mut() {
                        owner.title = title.clone();
                        owner.last_activity = Instant::now();
                    } else {
                        inner.owner = Some(ControlLease {
                            source_id: source_id.clone(),
                            lease_id: Uuid::new_v4().to_string(),
                            title: title.clone(),
                            last_activity: Instant::now(),
                        });
                    }
                    let lease_id = inner.owner.as_ref().unwrap().lease_id.clone();
                    let frame = build_control_frame(
                        &mut inner,
                        "acquire",
                        json!({ "sessionTitle": title }),
                    );
                    let command_id = frame["commandId"].as_str().unwrap().to_owned();
                    let (tx, rx) = mpsc::channel();
                    inner.pending.insert(
                        command_id.clone(),
                        PendingCommand {
                            kind: "acquire".into(),
                            lease_id: lease_id.clone(),
                            tx,
                        },
                    );
                    (lease_id, command_id, frame, rx)
                };
                let (lease_id, command_id, frame, rx) = prepared;
                self.emitter.emit_json("hub-control-frame", frame);
                let outcome =
                    self.await_command(&lease_id, &command_id, "acquire", rx, ACK_START_TIMEOUT);
                if outcome.status == "rejected" {
                    let frames = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return Ok(json!(outcome));
                        };
                        if inner
                            .owner
                            .as_ref()
                            .is_some_and(|owner| owner.lease_id == lease_id)
                        {
                            release_owner_inner(&mut inner, "unavailable")
                        } else {
                            Vec::new()
                        }
                    };
                    for release_frame in frames {
                        self.emitter.emit_json("hub-control-frame", release_frame);
                    }
                }
                Ok(json!(outcome))
            }
            "perform" => {
                let perform = row
                    .get("perform")
                    .and_then(Value::as_object)
                    .ok_or("missing perform")?;
                let ValidatedPerform {
                    stop,
                    animation,
                    text,
                    duration_ms,
                } = validate_perform(perform)?;
                let (cancel_frames, lease_id, command_id, frame, rx, total_timeout) = {
                    let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
                    if let Some(denied) = authorize_owner(&inner, &source_id) {
                        return Ok(json!(denied));
                    }
                    let anim_duration_ms = if let Some(anim_name) = &animation {
                        let Some(anim) = inner
                            .desktop
                            .as_ref()
                            .and_then(|d| d.model.as_ref())
                            .and_then(|m| m.animations.iter().find(|a| &a.name == anim_name))
                        else {
                            return Ok(json!(control_result(
                                "rejected",
                                Some("unknown-animation")
                            )));
                        };
                        if anim.duration_ms > 30_000.0 {
                            return Ok(json!(control_result(
                                "rejected",
                                Some("animation-too-long")
                            )));
                        }
                        anim.duration_ms as u64
                    } else {
                        0
                    };
                    if text.is_some()
                        && !inner
                            .desktop
                            .as_ref()
                            .is_some_and(|d| d.preferences.bubbles_visible)
                    {
                        return Ok(json!(control_result("rejected", Some("user-preference"))));
                    }
                    let cancel_frames = interrupt_pending_kind(&mut inner, "perform");
                    if let Some(owner) = inner.owner.as_mut() {
                        owner.last_activity = Instant::now();
                    }
                    let mut extra = serde_json::Map::new();
                    if stop {
                        extra.insert("stop".into(), Value::Bool(true));
                    } else {
                        if let Some(a) = &animation {
                            extra.insert("animation".into(), Value::String(a.clone()));
                        }
                        if let Some(t) = &text {
                            extra.insert("text".into(), Value::String(t.clone()));
                        }
                        if let Some(d) = duration_ms {
                            extra.insert("durationMs".into(), json!(d));
                        }
                    }
                    let frame = build_control_frame(&mut inner, "perform", Value::Object(extra));
                    let command_id = frame["commandId"].as_str().unwrap().to_owned();
                    let lease_id = inner.owner.as_ref().unwrap().lease_id.clone();
                    let (tx, rx) = mpsc::channel();
                    inner.pending.insert(
                        command_id.clone(),
                        PendingCommand {
                            kind: "perform".into(),
                            lease_id: lease_id.clone(),
                            tx,
                        },
                    );
                    let text_ms = duration_ms.unwrap_or(if text.is_some() { 6_000 } else { 0 });
                    let total_ms = anim_duration_ms.max(text_ms).saturating_add(5_000);
                    let total_timeout = Duration::from_millis(total_ms)
                        .clamp(ACK_START_TIMEOUT, MAX_COMMAND_TIMEOUT);
                    (
                        cancel_frames,
                        lease_id,
                        command_id,
                        frame,
                        rx,
                        total_timeout,
                    )
                };
                for cancel_frame in cancel_frames {
                    self.emitter.emit_json("hub-control-frame", cancel_frame);
                }
                self.emitter.emit_json("hub-control-frame", frame);
                let outcome =
                    self.await_command(&lease_id, &command_id, "perform", rx, total_timeout);
                Ok(json!(outcome))
            }
            "stage" => {
                let stage = row
                    .get("stage")
                    .and_then(Value::as_object)
                    .ok_or("missing stage")?;
                let stage_payload = validate_stage(stage)?;
                let (lease_id, command_id, frame, rx) = {
                    let mut inner = self.inner.lock().map_err(|_| "hub lock poisoned")?;
                    if let Some(denied) = authorize_owner(&inner, &source_id) {
                        return Ok(json!(denied));
                    }
                    if inner.pending.values().any(|p| p.kind == "stage") {
                        return Ok(json!(control_result("rejected", Some("busy"))));
                    }
                    if let Some(owner) = inner.owner.as_mut() {
                        owner.last_activity = Instant::now();
                    }
                    let frame = build_control_frame(&mut inner, "stage", stage_payload);
                    let command_id = frame["commandId"].as_str().unwrap().to_owned();
                    let lease_id = inner.owner.as_ref().unwrap().lease_id.clone();
                    let (tx, rx) = mpsc::channel();
                    inner.pending.insert(
                        command_id.clone(),
                        PendingCommand {
                            kind: "stage".into(),
                            lease_id: lease_id.clone(),
                            tx,
                        },
                    );
                    (lease_id, command_id, frame, rx)
                };
                self.emitter.emit_json("hub-control-frame", frame);
                let outcome =
                    self.await_command(&lease_id, &command_id, "stage", rx, ACK_START_TIMEOUT);
                Ok(json!(outcome))
            }
            _ => Err("invalid control action".into()),
        }
    }

    fn await_command(
        &self,
        lease_id: &str,
        command_id: &str,
        kind: &str,
        rx: mpsc::Receiver<AckEvent>,
        total_timeout: Duration,
    ) -> ControlResult {
        let start = Instant::now();
        let mut started = false;
        loop {
            let elapsed = start.elapsed();
            let remaining = if started {
                total_timeout.saturating_sub(elapsed)
            } else {
                ACK_START_TIMEOUT.min(total_timeout).saturating_sub(elapsed)
            };
            if remaining.is_zero() {
                break;
            }
            match rx.recv_timeout(remaining) {
                Ok(AckEvent::Started) => {
                    started = true;
                }
                Ok(AckEvent::Done(result)) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return control_result("interrupted", Some("disconnected"));
                }
            }
        }
        // Timed out: cancel target command on WebView and release lease if acquire/stage failed.
        let frames = {
            let Ok(mut inner) = self.inner.lock() else {
                return control_result("rejected", Some("timeout"));
            };
            inner.pending.remove(command_id);
            let mut frames = Vec::new();
            if inner
                .owner
                .as_ref()
                .is_some_and(|owner| owner.lease_id == lease_id)
            {
                frames.push(build_control_frame(
                    &mut inner,
                    "cancel",
                    json!({ "targetId": command_id }),
                ));
                if kind == "acquire" || kind == "stage" {
                    frames.extend(release_owner_inner(&mut inner, "unavailable"));
                }
            }
            frames
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
        control_result("rejected", Some("timeout"))
    }

    fn sweep_expired(&self) {
        let (removed, frames) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let now = Instant::now();
            let mut expired_ids = Vec::new();
            for (id, source) in &inner.sources {
                let timed_out = now.saturating_duration_since(source.last_seen) > source.ttl;
                let dead_pid = source.pid.is_some_and(|pid| !is_pid_alive(pid));
                if timed_out || dead_pid {
                    expired_ids.push((id.clone(), if dead_pid { "stopped" } else { "expired" }));
                }
            }
            let mut frames = Vec::new();
            for (id, reason) in &expired_ids {
                inner.sources.remove(id);
                if inner
                    .owner
                    .as_ref()
                    .is_some_and(|owner| &owner.source_id == id)
                {
                    frames.extend(release_owner_inner(
                        &mut inner,
                        if *reason == "stopped" {
                            "disconnected"
                        } else {
                            "expired"
                        },
                    ));
                }
            }
            if inner.owner.as_ref().is_some_and(|owner| {
                now.saturating_duration_since(owner.last_activity)
                    .as_millis()
                    >= CONTROL_LEASE_MS as u128
            }) {
                frames.extend(release_owner_inner(&mut inner, "expired"));
            }
            (expired_ids, frames)
        };
        for frame in frames {
            self.emitter.emit_json("hub-control-frame", frame);
        }
        for (source_id, reason) in removed {
            self.emitter.emit_json(
                "hub-source-removed",
                serde_json::to_value(HubSourceRemovedPayload { source_id, reason })
                    .unwrap_or(Value::Null),
            );
        }
    }
}

impl Drop for HubServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn accept_loop(listener: TcpListener, server: Arc<HubServer>, active: Arc<AtomicUsize>) {
    while !server.shutdown.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                if server.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONCURRENT_CONNECTIONS {
                    active.fetch_sub(1, Ordering::SeqCst);
                    let _ = write_http_response(&stream, 429, None);
                    continue;
                }
                let server = Arc::clone(&server);
                let active = Arc::clone(&active);
                let _ = thread::Builder::new()
                    .name("starlite-hub-req".into())
                    .spawn(move || {
                        handle_connection(stream, &server);
                        active.fetch_sub(1, Ordering::SeqCst);
                    });
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

fn watchdog_loop(server: Arc<HubServer>) {
    server.reconcile_ssh_relays();
    while !server.shutdown.load(Ordering::Relaxed) {
        thread::sleep(WATCHDOG_INTERVAL);
        if server.shutdown.load(Ordering::Relaxed) {
            break;
        }
        server.sweep_expired();
        server.refresh_desktop_agents();
        server.reconcile_ssh_relays();
    }
}

fn handle_connection(stream: TcpStream, server: &HubServer) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(&stream);

    let mut request_line = String::new();
    let Ok(n) = reader.read_line(&mut request_line) else {
        return;
    };
    if n == 0 || request_line.len() > 2048 {
        let _ = write_http_response(&stream, 400, None);
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        let _ = write_http_response(&stream, 400, None);
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or("/");

    let mut auth_header: Option<String> = None;
    let mut content_type: Option<String> = None;
    let mut content_length: usize = 0;
    let mut header_bytes = request_line.len();
    loop {
        let mut line = String::new();
        let Ok(read) = reader.read_line(&mut line) else {
            return;
        };
        if read == 0 {
            return;
        }
        header_bytes += read;
        if header_bytes > MAX_REQUEST_HEADER_BYTES {
            let _ = write_http_response(&stream, 431, None);
            return;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            let key = key.trim().to_ascii_lowercase();
            let value = value.trim();
            if key == "authorization" {
                auth_header = Some(value.to_owned());
            } else if key == "content-type" {
                content_type = Some(value.to_owned());
            } else if key == "content-length" {
                match value.parse::<usize>() {
                    Ok(len) if len <= MAX_HUB_BODY_BYTES => content_length = len,
                    _ => {
                        let _ = write_http_response(&stream, 413, None);
                        return;
                    }
                }
            }
        }
    }

    if !matches!(method, "GET" | "POST") || !authorized(auth_header.as_deref(), &server.token) {
        let _ = write_http_response(&stream, 401, None);
        return;
    }

    let body = if method == "POST" {
        let ct = content_type
            .as_deref()
            .and_then(|s| s.split(';').next())
            .map(|s| s.trim().to_ascii_lowercase());
        if ct.as_deref() != Some("application/json") || content_length == 0 {
            let _ = write_http_response(&stream, 400, None);
            return;
        }
        let mut buf = vec![0u8; content_length];
        if reader.read_exact(&mut buf).is_err() {
            let _ = write_http_response(&stream, 400, None);
            return;
        }
        match serde_json::from_slice::<Value>(&buf) {
            Ok(v) => Some(v),
            Err(_) => {
                let _ = write_http_response(&stream, 400, None);
                return;
            }
        }
    } else {
        None
    };

    let (status, payload) = server.handle_request(method, path, body);
    let _ = write_http_response(&stream, status, payload.as_ref());
}

fn write_http_response(
    mut stream: &TcpStream,
    status: u16,
    payload: Option<&Value>,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    };
    if let Some(value) = payload {
        let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        write!(
            stream,
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(&body)?;
    } else {
        write!(
            stream,
            "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
        )?;
    }
    stream.flush()
}

fn bind_safe_loopback() -> Result<TcpListener, String> {
    for _ in 0..MAX_LISTEN_ATTEMPTS {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "failed to bind loopback")?;
        let port = listener
            .local_addr()
            .map_err(|_| "failed to inspect loopback port")?
            .port();
        if !BROWSER_BLOCKED_PORTS.contains(&port) {
            return Ok(listener);
        }
    }
    Err("could not allocate a browser-safe loopback port".into())
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    base64url_encode(&bytes)
}

fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

fn authorized(header: Option<&str>, expected_token: &str) -> bool {
    let Some(raw) = header else {
        return false;
    };
    let Some(supplied) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    constant_time_eq(supplied.as_bytes(), expected_token.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn resolve_hub_descriptor_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(override_path) = std::env::var("STARLITE_HUB_FILE") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_absolute() {
                return Ok(path);
            }
        }
    }
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "local app data directory unavailable")?;
    Ok(dir.join("hub.json"))
}

fn write_descriptor(path: &Path, descriptor: &HubRuntimeDescriptor) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "failed to create hub directory")?;
    }
    let bytes = serde_json::to_vec(descriptor).map_err(|_| "failed to encode hub descriptor")?;
    let mut file = AtomicWriteFile::options()
        .open(path)
        .map_err(|_| "failed to open hub descriptor")?;
    file.write_all(&bytes)
        .map_err(|_| "failed to write hub descriptor")?;
    file.commit()
        .map_err(|_| "failed to commit hub descriptor")?;
    Ok(())
}

fn authorize_owner(inner: &HubInner, source_id: &str) -> Option<ControlResult> {
    let enabled = inner.desktop.as_ref().is_some_and(|d| d.enabled);
    let ready = enabled
        && inner
            .desktop
            .as_ref()
            .is_some_and(|d| d.available && d.model.is_some());
    if !ready {
        return Some(control_result(
            "rejected",
            Some(if enabled { "unavailable" } else { "disabled" }),
        ));
    }
    if inner.external_control_busy {
        return Some(control_result("rejected", Some("busy")));
    }
    match &inner.owner {
        None => Some(control_result("rejected", Some("not-owner"))),
        Some(owner) if owner.source_id != source_id => {
            Some(control_result("rejected", Some("busy")))
        }
        Some(_) => None,
    }
}

fn build_control_frame(inner: &mut HubInner, kind: &str, extra: Value) -> Value {
    inner.sequence = inner.sequence.saturating_add(1);
    let lease_id = inner
        .owner
        .as_ref()
        .map(|owner| owner.lease_id.clone())
        .unwrap_or_default();
    let mut map = serde_json::Map::new();
    map.insert("controlVersion".into(), json!(1));
    map.insert("sequence".into(), json!(inner.sequence));
    map.insert("leaseId".into(), Value::String(lease_id));
    map.insert(
        "commandId".into(),
        Value::String(Uuid::new_v4().to_string()),
    );
    map.insert("leaseMs".into(), json!(CONTROL_LEASE_MS));
    map.insert("kind".into(), Value::String(kind.into()));
    if let Value::Object(extra_map) = extra {
        for (k, v) in extra_map {
            map.insert(k, v);
        }
    }
    Value::Object(map)
}

fn interrupt_pending_kind(inner: &mut HubInner, kind: &str) -> Vec<Value> {
    let ids: Vec<String> = inner
        .pending
        .iter()
        .filter(|(_, p)| p.kind == kind)
        .map(|(id, _)| id.clone())
        .collect();
    let mut frames = Vec::new();
    for id in ids {
        if let Some(pending) = inner.pending.remove(&id) {
            let _ = pending.tx.send(AckEvent::Done(control_result(
                "interrupted",
                Some("superseded"),
            )));
            frames.push(build_control_frame(
                inner,
                "cancel",
                json!({ "targetId": id }),
            ));
        }
    }
    frames
}

fn release_owner_inner(inner: &mut HubInner, reason: &str) -> Vec<Value> {
    if inner.owner.is_none() {
        return Vec::new();
    }
    let pending: Vec<_> = inner.pending.drain().collect();
    for (_, item) in pending {
        let _ = item
            .tx
            .send(AckEvent::Done(control_result("interrupted", Some(reason))));
    }
    let frame = build_control_frame(inner, "release", json!({ "reason": reason }));
    inner.owner = None;
    vec![frame]
}

struct ValidatedPerform {
    stop: bool,
    animation: Option<String>,
    text: Option<String>,
    duration_ms: Option<u64>,
}

fn validate_perform(row: &serde_json::Map<String, Value>) -> Result<ValidatedPerform, String> {
    for key in row.keys() {
        if !matches!(key.as_str(), "animation" | "text" | "durationMs" | "stop") {
            return Err("unknown perform field".into());
        }
    }
    if let Some(stop) = row.get("stop") {
        if stop.as_bool() == Some(true) && row.len() == 1 {
            return Ok(ValidatedPerform {
                stop: true,
                animation: None,
                text: None,
                duration_ms: None,
            });
        }
        return Err("invalid stop".into());
    }
    let animation = match row.get("animation") {
        None => None,
        Some(Value::String(s)) => Some(validate_control_text(s, 160)?),
        _ => return Err("invalid animation".into()),
    };
    let text = match row.get("text") {
        None => None,
        Some(Value::String(s)) => Some(validate_control_text(s, 1000)?),
        _ => return Err("invalid text".into()),
    };
    let duration_ms = match row.get("durationMs") {
        None => None,
        Some(v) => {
            let n = v.as_f64().ok_or("invalid durationMs")?;
            if !n.is_finite() || !(1_000.0..=30_000.0).contains(&n) {
                return Err("durationMs out of range".into());
            }
            Some(n.round() as u64)
        }
    };
    if (animation.is_none() && text.is_none()) || (duration_ms.is_some() && text.is_none()) {
        return Err("empty perform".into());
    }
    Ok(ValidatedPerform {
        stop: false,
        animation,
        text,
        duration_ms,
    })
}

fn validate_stage(row: &serde_json::Map<String, Value>) -> Result<Value, String> {
    for key in row.keys() {
        if !matches!(key.as_str(), "position" | "scale" | "pointerEnabled") {
            return Err("unknown stage field".into());
        }
    }
    let mut out = serde_json::Map::new();
    if let Some(pos) = row.get("position") {
        let pos_map = pos.as_object().ok_or("invalid position")?;
        if pos_map.len() != 2 {
            return Err("invalid position fields".into());
        }
        let x = pos_map
            .get("x")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
            .ok_or("invalid x")?;
        let y = pos_map
            .get("y")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
            .ok_or("invalid y")?;
        out.insert("position".into(), json!({ "x": x, "y": y }));
    }
    if let Some(scale) = row.get("scale") {
        let s = scale
            .as_f64()
            .filter(|v| v.is_finite() && (0.5..=1.5).contains(v))
            .ok_or("invalid scale")?;
        out.insert("scale".into(), json!(s));
    }
    if let Some(pointer) = row.get("pointerEnabled") {
        let p = pointer.as_bool().ok_or("invalid pointerEnabled")?;
        out.insert("pointerEnabled".into(), json!(p));
    }
    if out.is_empty() {
        return Err("empty stage".into());
    }
    Ok(Value::Object(out))
}

fn validate_control_text(s: &str, max_len: usize) -> Result<String, String> {
    if s.trim().is_empty() || s.chars().count() > max_len {
        return Err("invalid control text".into());
    }
    if s.chars().any(|c| {
        matches!(c, '\u{0000}'..='\u{0008}' | '\u{000b}' | '\u{000c}' | '\u{000e}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return Err("control characters rejected".into());
    }
    Ok(s.to_owned())
}

fn as_object(value: Option<&Value>) -> Result<&serde_json::Map<String, Value>, String> {
    value
        .and_then(Value::as_object)
        .ok_or_else(|| "expected JSON object".into())
}

fn check_version(row: &serde_json::Map<String, Value>) -> Result<(), String> {
    if row.get("protocolVersion").and_then(Value::as_u64) != Some(HUB_PROTOCOL_VERSION as u64) {
        return Err("unsupported protocol version".into());
    }
    Ok(())
}

fn parse_uuid_field(row: &serde_json::Map<String, Value>, key: &str) -> Result<String, String> {
    let value = row
        .get(key)
        .and_then(Value::as_str)
        .ok_or("missing uuid field")?;
    let parsed = Uuid::parse_str(value).map_err(|_| "invalid uuid")?;
    if parsed.get_version_num() != 4 || parsed.get_variant() != uuid::Variant::RFC4122 {
        return Err("invalid uuid v4".into());
    }
    Ok(value.to_owned())
}

fn parse_slug_field(row: &serde_json::Map<String, Value>, key: &str) -> Result<String, String> {
    let value = row.get(key).and_then(Value::as_str).ok_or("missing slug")?;
    if value.is_empty()
        || value.len() > 32
        || !value.as_bytes()[0].is_ascii_lowercase() && !value.as_bytes()[0].is_ascii_digit()
        || !value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    {
        return Err("invalid slug".into());
    }
    Ok(value.to_owned())
}

fn parse_text_field(
    row: &serde_json::Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<String, String> {
    let value = row
        .get(key)
        .and_then(Value::as_str)
        .ok_or("missing text field")?;
    sanitize_single_line(value, max).ok_or_else(|| "invalid text field".into())
}

fn parse_optional_text_field(
    row: &serde_json::Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, String> {
    match row.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(
            sanitize_single_line(s, max).ok_or("invalid optional text")?,
        )),
        _ => Err("invalid optional text".into()),
    }
}

pub(crate) fn is_valid_remote_host(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn parse_optional_remote_host(
    row: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<String>, String> {
    match row.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if !is_valid_remote_host(trimmed) {
                return Err("invalid remoteHost".into());
            }
            Ok(Some(trimmed.to_owned()))
        }
        _ => Err("invalid remoteHost".into()),
    }
}

fn parse_optional_pid(
    row: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<u32>, String> {
    match row.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_u64().ok_or("invalid pid")?;
            if n == 0 || n > i32::MAX as u64 {
                return Err("pid out of range".into());
            }
            Ok(Some(n as u32))
        }
    }
}

fn sanitize_single_line(raw: &str, max_chars: usize) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > max_chars {
        return None;
    }
    Some(collapsed)
}

fn control_result(status: &str, reason: Option<&str>) -> ControlResult {
    ControlResult {
        status: status.into(),
        reason: reason.map(str::to_owned),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn is_pid_alive(_pid: u32) -> bool {
    true
}

const SYSTEM_ANCESTOR_EXES: &[&str] = &[
    "explorer.exe",
    "services.exe",
    "wininit.exe",
    "svchost.exe",
    "smss.exe",
    "csrss.exe",
    "lsass.exe",
    "system",
    "runtimebroker.exe",
];

const NON_GUI_HELPER_EXES: &[&str] = &[
    "node.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "conhost.exe",
    "language_server.exe",
    "codex.exe",
    "wsl.exe",
    "wslhost.exe",
];

fn collect_ancestor_chain(
    start_pids: &[u32],
    table: &HashMap<u32, (u32, String)>,
) -> ProcessFocusHints {
    let mut ancestor_pids = Vec::new();
    let mut app_exes = Vec::new();
    for &seed in start_pids {
        let mut current = seed;
        let mut hops = 0usize;
        while current != 0 && current != 4 && hops < 12 {
            hops += 1;
            let Some((parent_pid, exe)) = table.get(&current) else {
                if !ancestor_pids.contains(&current) {
                    ancestor_pids.push(current);
                }
                break;
            };
            if SYSTEM_ANCESTOR_EXES.contains(&exe.as_str()) {
                break;
            }
            if !ancestor_pids.contains(&current) {
                ancestor_pids.push(current);
            }
            if !exe.is_empty()
                && !NON_GUI_HELPER_EXES.contains(&exe.as_str())
                && !app_exes.contains(exe)
            {
                app_exes.push(exe.clone());
            }
            if *parent_pid == current {
                break;
            }
            current = *parent_pid;
        }
    }
    ProcessFocusHints {
        ancestor_pids,
        app_exes,
    }
}

fn merge_focus_hints(
    primary: ProcessFocusHints,
    fallback: &ProcessFocusHints,
) -> ProcessFocusHints {
    let mut ancestor_pids = primary.ancestor_pids;
    for &pid in &fallback.ancestor_pids {
        if !ancestor_pids.contains(&pid) {
            ancestor_pids.push(pid);
        }
    }
    let mut app_exes = primary.app_exes;
    for exe in &fallback.app_exes {
        if !app_exes.contains(exe) {
            app_exes.push(exe.clone());
        }
    }
    ProcessFocusHints {
        ancestor_pids,
        app_exes,
    }
}

fn known_agent_fallback_exes(agent: &str) -> &'static [&'static str] {
    match agent {
        "dsh" => &["deepseek harness.exe", "dsh.exe"],
        "codex" => &["chatgpt.exe", "codex.exe"],
        "antigravity" => &["antigravity.exe"],
        _ => &[],
    }
}

#[cfg(windows)]
fn is_codex_process_path(pid: u32) -> bool {
    query_process_image_path(pid)
        .map(|p| {
            let lower = p.to_string_lossy().to_ascii_lowercase();
            lower.contains("openai.codex") || lower.ends_with("\\codex.exe")
        })
        .unwrap_or(true)
}

#[cfg(windows)]
fn is_agent_integrated(agent: &str) -> bool {
    let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) else {
        return false;
    };
    match agent {
        "dsh" => {
            let profiles = home.join(".dsh").join("profiles");
            if let Ok(entries) = std::fs::read_dir(&profiles) {
                for entry in entries.flatten() {
                    if entry
                        .path()
                        .join("node_modules")
                        .join("dsh-starlite")
                        .exists()
                    {
                        return true;
                    }
                }
            }
            home.join(".dsh")
                .join("plugins")
                .join("dsh-starlite")
                .exists()
        }
        "codex" => {
            let codex_home = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| home.join(".codex"));
            for file in ["config.toml", "hooks.json"] {
                if let Ok(text) = std::fs::read_to_string(codex_home.join(file)) {
                    if text.to_ascii_lowercase().contains("starlite") {
                        return true;
                    }
                }
            }
            false
        }
        "antigravity" => home
            .join(".gemini")
            .join("config")
            .join("plugins")
            .join("starlite")
            .exists(),
        _ => false,
    }
}

#[cfg(windows)]
fn detect_running_desktop_agents() -> Vec<DesktopAgentPresence> {
    let table = snapshot_processes();
    let mut out = Vec::new();
    let has_dsh = table
        .values()
        .any(|(_, exe)| matches!(exe.as_str(), "deepseek harness.exe" | "dsh.exe"));
    if has_dsh && is_agent_integrated("dsh") {
        out.push(DesktopAgentPresence {
            agent: "dsh".into(),
            name: "DSH".into(),
            can_focus: true,
        });
    }
    let has_codex = table.iter().any(|(&pid, (_, exe))| {
        exe == "codex.exe" || (exe == "chatgpt.exe" && is_codex_process_path(pid))
    });
    if has_codex && is_agent_integrated("codex") {
        out.push(DesktopAgentPresence {
            agent: "codex".into(),
            name: "Codex".into(),
            can_focus: true,
        });
    }
    let has_ag = table.values().any(|(_, exe)| exe == "antigravity.exe");
    if has_ag && is_agent_integrated("antigravity") {
        out.push(DesktopAgentPresence {
            agent: "antigravity".into(),
            name: "Antigravity".into(),
            can_focus: true,
        });
    }
    out
}

#[cfg(not(windows))]
fn detect_running_desktop_agents() -> Vec<DesktopAgentPresence> {
    Vec::new()
}

#[cfg(windows)]
fn snapshot_processes() -> HashMap<u32, (u32, String)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut table = HashMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return table;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe = String::from_utf16_lossy(&entry.szExeFile[..len]).to_ascii_lowercase();
                table.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe));
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    table
}

#[cfg(not(windows))]
fn snapshot_processes() -> HashMap<u32, (u32, String)> {
    HashMap::new()
}

fn resolve_focus_hints(start_pids: &[u32]) -> ProcessFocusHints {
    if start_pids.is_empty() {
        return ProcessFocusHints::default();
    }
    let table = snapshot_processes();
    collect_ancestor_chain(start_pids, &table)
}

fn is_generic_agent_title(title_lower: &str, agent: &str) -> bool {
    title_lower == agent
        || matches!(
            title_lower,
            "antigravity"
                | "codex"
                | "dsh"
                | "deepseek harness"
                | "claude code"
                | "opencode"
                | "workbuddy"
        )
}

fn is_title_delimiter(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '-' | '—' | '–' | '·' | '|' | '/' | '\\' | '(' | ')' | '[' | ']' | ':' | ','
        )
}

fn title_has_exact_segment(title_lower: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return false;
    }
    let mut offset = 0;
    while let Some(pos) = title_lower[offset..].find(needle_lower) {
        let start = offset + pos;
        let end = start + needle_lower.len();
        let left_ok = title_lower[..start]
            .chars()
            .next_back()
            .is_none_or(is_title_delimiter);
        let right_ok = title_lower[end..]
            .chars()
            .next()
            .is_none_or(is_title_delimiter);
        if left_ok && right_ok {
            return true;
        }
        offset = start + needle_lower.len();
    }
    false
}

pub(crate) fn extract_ssh_host_from_title(title: &str) -> Option<String> {
    let lower = title.to_ascii_lowercase();
    for (open, close) in [("(ssh:", ')'), ("[ssh:", ']')] {
        let mut offset = 0usize;
        while let Some(pos) = lower[offset..].find(open) {
            let start = offset + pos + open.len();
            if let Some(rel_end) = title[start..].find(close) {
                let candidate = title[start..start + rel_end].trim();
                if is_valid_remote_host(candidate) {
                    return Some(candidate.to_owned());
                }
            }
            offset = start;
        }
    }
    None
}

#[cfg(windows)]
pub(crate) fn list_open_antigravity_ssh_hosts() -> Vec<String> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW,
    };

    let table = snapshot_processes();
    let ag_pids: Vec<u32> = table
        .iter()
        .filter(|(_, (_, exe))| exe == "antigravity.exe")
        .map(|(&pid, _)| pid)
        .collect();
    if ag_pids.is_empty() {
        return Vec::new();
    }

    struct Collector {
        ag_pids: Vec<u32>,
        hosts: Vec<String>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        let state = &mut *(lparam as *mut Collector);
        if !GetWindow(hwnd, GW_OWNER).is_null() {
            return 1;
        }
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return 1;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || !state.ag_pids.contains(&pid) {
            return 1;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return 1;
        }
        let cap = (len as usize).min(255) + 1;
        let mut buf = vec![0u16; cap];
        let read = GetWindowTextW(hwnd, buf.as_mut_ptr(), cap as i32);
        if read > 0 {
            let title = String::from_utf16_lossy(&buf[..read as usize]);
            if let Some(host) = extract_ssh_host_from_title(&title) {
                if !state.hosts.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
                    state.hosts.push(host);
                }
            }
        }
        1
    }

    let mut collector = Collector {
        ag_pids,
        hosts: Vec::new(),
    };
    unsafe {
        EnumWindows(Some(enum_proc), &mut collector as *mut Collector as LPARAM);
    }
    collector.hosts
}

#[cfg(not(windows))]
pub(crate) fn list_open_antigravity_ssh_hosts() -> Vec<String> {
    Vec::new()
}

/// Picks the best matching window among Z-ordered `(pid, lowercase_title)`
/// candidates for one Agent. Remote SSH host matching disambiguates local vs
/// SSH windows (and multiple SSH hosts opening identically named folders),
/// title matching disambiguates multi-window single-process Electron hosts,
/// and ancestor PID proximity disambiguates multi-process terminal hosts.
fn select_best_window_index(
    candidates: &[(u32, String)],
    preferred_pids: &[u32],
    session_title: Option<&str>,
    agent: &str,
    remote_host: Option<&str>,
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    let needle = session_title
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && !is_generic_agent_title(s, agent));
    let target_host = remote_host
        .map(str::trim)
        .filter(|h| !h.is_empty() && is_valid_remote_host(h));

    let mut best_idx = 0usize;
    let mut best_score = (0u8, 0u8, 0usize);
    for (idx, (pid, title)) in candidates.iter().enumerate() {
        let window_host = extract_ssh_host_from_title(title);
        let host_score = match (target_host, window_host.as_deref()) {
            (Some(want), Some(actual)) if actual.eq_ignore_ascii_case(want) => 3u8,
            (Some(_), _) => 0u8,
            (None, None) => 2u8,
            (None, Some(_)) => 0u8,
        };
        let title_score = match &needle {
            Some(n) if title_has_exact_segment(title, n) => 3u8,
            Some(n) if title.contains(n.as_str()) => 2u8,
            _ => 0u8,
        };
        let pid_score = preferred_pids
            .iter()
            .position(|&p| p == *pid)
            .map(|pos| preferred_pids.len().saturating_sub(pos))
            .unwrap_or(0);
        let score = (host_score, title_score, pid_score);
        if idx == 0 || score > best_score {
            best_score = score;
            best_idx = idx;
        }
    }
    Some(best_idx)
}

fn extract_msix_package_family_name(exe_path: &Path) -> Option<String> {
    let mut saw_windows_apps = false;
    for component in exe_path.components() {
        let part = component.as_os_str().to_str()?;
        if saw_windows_apps {
            let (prefix, publisher_id) = part.split_once("__")?;
            let package_name = prefix.split('_').next()?;
            if package_name.is_empty() || publisher_id.is_empty() {
                return None;
            }
            let family = format!("{package_name}_{publisher_id}");
            if family
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                return Some(family);
            }
            return None;
        }
        if part.eq_ignore_ascii_case("WindowsApps") {
            saw_windows_apps = true;
        }
    }
    None
}

#[cfg(windows)]
fn shell_execute_open(target: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: HWND,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let op: Vec<u16> = std::ffi::OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let file: Vec<u16> = std::ffi::OsStr::new(target)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    result > 32
}

#[cfg(windows)]
fn activate_running_tray_agent(
    agent: &str,
    hints: &ProcessFocusHints,
    table: &HashMap<u32, (u32, String)>,
) -> bool {
    // Only wake an already-running process out of the system tray; never cold-launch a closed app.
    let mut matching_pids: Vec<u32> = hints
        .ancestor_pids
        .iter()
        .copied()
        .filter(|pid| table.contains_key(pid))
        .collect();
    for (&pid, (_, name)) in table {
        let matches_hint = hints.app_exes.iter().any(|exe| exe == name);
        let matches_known = known_agent_fallback_exes(agent).iter().any(|&exe| {
            name == exe && (agent != "codex" || exe != "chatgpt.exe" || is_codex_process_path(pid))
        });
        if (matches_hint || matches_known) && !matching_pids.contains(&pid) {
            matching_pids.push(pid);
        }
    }
    if matching_pids.is_empty() {
        return false;
    }

    if agent == "dsh" {
        if shell_execute_open("dsh://open") {
            return true;
        }
        for pid in &matching_pids {
            if let Some(path) = query_process_image_path(*pid) {
                if let Some(s) = path.to_str() {
                    if shell_execute_open(s) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    if agent == "codex" {
        for pid in &matching_pids {
            if let Some(path) = query_process_image_path(*pid) {
                if let Some(family) = extract_msix_package_family_name(&path) {
                    if shell_execute_open(&format!("shell:AppsFolder\\{family}!App")) {
                        return true;
                    }
                }
            }
        }
        if shell_execute_open("shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App") {
            return true;
        }
        return shell_execute_open("codex://");
    }

    false
}

#[cfg(windows)]
fn focus_agent_window(
    hints: &ProcessFocusHints,
    agent: &str,
    session_title: Option<&str>,
    remote_host: Option<&str>,
) -> Result<(), String> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindow,
        GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
        IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, GWL_EXSTYLE, GWL_STYLE,
        GW_OWNER, SW_RESTORE, SW_SHOW, WS_CAPTION, WS_EX_TOOLWINDOW,
    };

    let table = snapshot_processes();
    let live_chain = collect_ancestor_chain(&hints.ancestor_pids, &table);
    let merged = merge_focus_hints(live_chain, hints);

    // Collect every unowned, titled, non-toolwindow top-level window once in Z-order,
    // separating visible windows from tray-hidden app windows (`SW_HIDE`).
    struct EnumBucket {
        visible: Vec<(u32, HWND, String)>,
        hidden: Vec<(u32, HWND, String)>,
    }
    let mut buckets = EnumBucket {
        visible: Vec::new(),
        hidden: Vec::new(),
    };
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        let buckets = &mut *(lparam as *mut EnumBucket);
        if !GetWindow(hwnd, GW_OWNER).is_null() {
            return 1;
        }
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return 1;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return 1;
        }
        let visible = IsWindowVisible(hwnd) != 0;
        if !visible {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            if (style & WS_CAPTION) == 0 {
                return 1;
            }
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != 0 {
            let cap = (len as usize).min(255) + 1;
            let mut buf = vec![0u16; cap];
            let read = GetWindowTextW(hwnd, buf.as_mut_ptr(), cap as i32);
            let title = if read > 0 {
                String::from_utf16_lossy(&buf[..read as usize]).to_ascii_lowercase()
            } else {
                String::new()
            };
            if visible {
                buckets.visible.push((pid, hwnd, title));
            } else {
                buckets.hidden.push((pid, hwnd, title));
            }
        }
        1
    }

    unsafe {
        EnumWindows(Some(enum_proc), &mut buckets as *mut EnumBucket as LPARAM);
    }

    let collect_pool = |windows: &[(u32, HWND, String)]| -> Vec<(u32, HWND, String)> {
        let mut pool: Vec<(u32, HWND, String)> = windows
            .iter()
            .filter(|(w_pid, _, _)| {
                merged.ancestor_pids.contains(w_pid)
                    || table
                        .get(w_pid)
                        .is_some_and(|(_, name)| merged.app_exes.iter().any(|exe| exe == name))
            })
            .cloned()
            .collect();

        if pool.is_empty() {
            for &exe in known_agent_fallback_exes(agent) {
                let matched: Vec<(u32, HWND, String)> = if agent == "codex" && exe == "chatgpt.exe"
                {
                    let exact: Vec<_> = windows
                        .iter()
                        .filter(|(w_pid, _, _)| {
                            table.get(w_pid).is_some_and(|(_, name)| name == exe)
                                && is_codex_process_path(*w_pid)
                        })
                        .cloned()
                        .collect();
                    if !exact.is_empty() {
                        exact
                    } else {
                        windows
                            .iter()
                            .filter(|(w_pid, _, _)| {
                                table.get(w_pid).is_some_and(|(_, name)| name == exe)
                            })
                            .cloned()
                            .collect()
                    }
                } else {
                    windows
                        .iter()
                        .filter(|(w_pid, _, _)| {
                            table.get(w_pid).is_some_and(|(_, name)| name == exe)
                        })
                        .cloned()
                        .collect()
                };
                if !matched.is_empty() {
                    pool = matched;
                    break;
                }
            }
        }
        pool
    };

    let mut was_hidden = false;
    let mut pool = collect_pool(&buckets.visible);
    if pool.is_empty() {
        // When an Electron/MSIX Agent is minimized to the system tray, official
        // single-instance activation cleanly restores or recreates its main window.
        if activate_running_tray_agent(agent, &merged, &table) {
            return Ok(());
        }
        pool = collect_pool(&buckets.hidden);
        was_hidden = !pool.is_empty();
    }

    let pool_meta: Vec<(u32, String)> = pool
        .iter()
        .map(|(pid, _, title)| (*pid, title.clone()))
        .collect();
    let Some(best_idx) = select_best_window_index(
        &pool_meta,
        &merged.ancestor_pids,
        session_title,
        agent,
        remote_host,
    ) else {
        return Err("no matching window".into());
    };
    let (target_pid, hwnd, _) = pool[best_idx];

    unsafe {
        if was_hidden {
            ShowWindow(hwnd, SW_SHOW);
        }
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        AllowSetForegroundWindow(target_pid);
        BringWindowToTop(hwnd);
        if SetForegroundWindow(hwnd) != 0 {
            return Ok(());
        }
        // Fallback when Windows foreground lock blocks direct activation:
        // temporarily attach to the current foreground window's input thread.
        let fg = GetForegroundWindow();
        let current_tid = GetCurrentThreadId();
        let fg_tid = if fg.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg, std::ptr::null_mut())
        };
        if fg_tid != 0 && fg_tid != current_tid {
            let attached = AttachThreadInput(fg_tid, current_tid, 1) != 0;
            BringWindowToTop(hwnd);
            let focused = SetForegroundWindow(hwnd) != 0;
            if attached {
                AttachThreadInput(fg_tid, current_tid, 0);
            }
            if focused {
                return Ok(());
            }
        }
    }
    Err("could not focus window".into())
}

#[cfg(not(windows))]
fn focus_agent_window(
    _hints: &ProcessFocusHints,
    _agent: &str,
    _session_title: Option<&str>,
    _remote_host: Option<&str>,
) -> Result<(), String> {
    Err("window focus requires Windows".into())
}

#[tauri::command]
pub fn hub_report_control_desktop(
    app: AppHandle,
    report: ControlDesktopReportPayload,
    external_busy: bool,
) {
    if let Some(server) = app.state::<HubState>().current() {
        server.report_desktop(report, external_busy);
    }
}

#[tauri::command]
pub fn hub_ack_control(app: AppHandle, ack: ControlAckPayload) {
    if let Some(server) = app.state::<HubState>().current() {
        server.acknowledge_control(ack);
    }
}

#[tauri::command]
pub fn hub_release_control(app: AppHandle, release: ControlReleasePayload) {
    if let Some(server) = app.state::<HubState>().current() {
        server.release_control_from_desktop(release);
    }
}

#[tauri::command]
pub fn hub_active_sources(app: AppHandle) -> Vec<HubSourceSummary> {
    app.state::<HubState>()
        .current()
        .map(|server| server.active_sources())
        .unwrap_or_default()
}

#[tauri::command]
pub fn hub_desktop_agents(app: AppHandle) -> Vec<DesktopAgentPresence> {
    app.state::<HubState>()
        .current()
        .map(|server| server.desktop_agents())
        .unwrap_or_default()
}

#[tauri::command]
pub fn hub_focus_source(app: AppHandle, source_id: String) -> Result<(), String> {
    let server = app.state::<HubState>().current().ok_or("hub unavailable")?;
    server.focus_source(&source_id)
}

#[tauri::command]
pub fn hub_focus_agent(
    app: AppHandle,
    agent: String,
    session_title: Option<String>,
    remote_host: Option<String>,
) -> Result<(), String> {
    let server = app.state::<HubState>().current().ok_or("hub unavailable")?;
    server.focus_agent(&agent, session_title.as_deref(), remote_host.as_deref())
}

#[tauri::command]
pub fn hub_set_dsh_connected(app: AppHandle, connected: bool) {
    if let Some(server) = app.state::<HubState>().current() {
        server.set_dsh_connected(connected);
    }
}

#[tauri::command]
pub fn get_foreground_agent_ids(app: AppHandle) -> Vec<String> {
    get_foreground_agent_contexts(app)
        .into_iter()
        .map(|ctx| ctx.agent)
        .collect()
}

#[tauri::command]
pub fn get_foreground_agent_contexts(app: AppHandle) -> Vec<ForegroundAgentContext> {
    let sources: Vec<(String, ProcessFocusHints)> = app
        .state::<HubState>()
        .current()
        .and_then(|server| {
            server.inner.lock().ok().map(|inner| {
                inner
                    .sources
                    .values()
                    .map(|s| (s.agent.clone(), s.focus_hints.clone()))
                    .collect()
            })
        })
        .unwrap_or_default();
    detect_foreground_contexts(&sources)
}

#[tauri::command]
pub fn get_agent_icons(app: AppHandle, agents: Vec<String>) -> HashMap<String, AgentIconAsset> {
    let hub_state = app.state::<HubState>();
    let mut result = HashMap::new();
    let mut missing = Vec::new();
    if let Ok(cache) = hub_state.icons.lock() {
        for id in &agents {
            if let Some(asset) = cache.get(id) {
                result.insert(id.clone(), asset.clone());
            } else if id.len() <= 32 {
                missing.push(id.clone());
            }
        }
    }
    if missing.is_empty() {
        return result;
    }
    let sources: Vec<(String, ProcessFocusHints)> = hub_state
        .current()
        .and_then(|server| {
            server.inner.lock().ok().map(|inner| {
                inner
                    .sources
                    .values()
                    .map(|s| (s.agent.clone(), s.focus_hints.clone()))
                    .collect()
            })
        })
        .unwrap_or_default();
    let resolved = resolve_agent_icon_assets(&missing, &sources);
    if let Ok(mut cache) = hub_state.icons.lock() {
        for (id, asset) in resolved {
            cache.insert(id.clone(), asset.clone());
            result.insert(id, asset);
        }
    }
    result
}

#[cfg(windows)]
fn detect_foreground_contexts(
    sources: &[(String, ProcessFocusHints)],
) -> Vec<ForegroundAgentContext> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    };

    let (fg_pid, fg_title) = unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return Vec::new();
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut pid);
        let len = GetWindowTextLengthW(fg);
        let title = if len > 0 {
            let cap = (len as usize).min(255) + 1;
            let mut buf = vec![0u16; cap];
            let read = GetWindowTextW(fg, buf.as_mut_ptr(), cap as i32);
            if read > 0 {
                String::from_utf16_lossy(&buf[..read as usize])
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        (pid, title)
    };
    if fg_pid == 0 {
        return Vec::new();
    }
    let table = snapshot_processes();
    let fg_exe = table
        .get(&fg_pid)
        .map(|(_, exe)| exe.as_str())
        .unwrap_or("");
    let fg_ssh_host = extract_ssh_host_from_title(&fg_title);

    let mut matched: Vec<ForegroundAgentContext> = Vec::new();
    let mut push = |id: &str| {
        if matched.iter().any(|existing| existing.agent == id) {
            return;
        }
        let scoped_by_host = id == "antigravity";
        matched.push(ForegroundAgentContext {
            agent: id.to_owned(),
            remote_host: if scoped_by_host {
                fg_ssh_host.clone()
            } else {
                None
            },
            scoped_by_host,
        });
    };

    if matches!(fg_exe, "deepseek harness.exe" | "dsh.exe") {
        push("dsh");
    }
    if fg_exe == "codex.exe" || (fg_exe == "chatgpt.exe" && is_codex_process_path(fg_pid)) {
        push("codex");
    }
    if fg_exe == "antigravity.exe" {
        push("antigravity");
    }

    for (agent, hints) in sources {
        if hints.ancestor_pids.contains(&fg_pid)
            || (!fg_exe.is_empty() && hints.app_exes.iter().any(|e| e == fg_exe))
            || (!fg_exe.is_empty() && known_agent_fallback_exes(agent).contains(&fg_exe))
        {
            push(agent);
        }
    }
    matched
}

#[cfg(not(windows))]
fn detect_foreground_contexts(
    _sources: &[(String, ProcessFocusHints)],
) -> Vec<ForegroundAgentContext> {
    Vec::new()
}

fn standard_base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn wrap_bgra_as_ico(width: u8, height: u8, bgra_bottom_up: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let mask_row_bytes = (w.div_ceil(32)) * 4;
    let mask_len = mask_row_bytes * h;
    let dib_size = 40 + bgra_bottom_up.len() + mask_len;
    let mut ico = Vec::with_capacity(22 + dib_size);
    // ICONDIR (6 bytes)
    ico.extend_from_slice(&0u16.to_le_bytes());
    ico.extend_from_slice(&1u16.to_le_bytes());
    ico.extend_from_slice(&1u16.to_le_bytes());
    // ICONDIRENTRY (16 bytes)
    ico.push(width);
    ico.push(height);
    ico.push(0);
    ico.push(0);
    ico.extend_from_slice(&1u16.to_le_bytes());
    ico.extend_from_slice(&32u16.to_le_bytes());
    ico.extend_from_slice(&(dib_size as u32).to_le_bytes());
    ico.extend_from_slice(&22u32.to_le_bytes());
    // BITMAPINFOHEADER (40 bytes; height doubled per ICO spec for XOR+AND masks)
    ico.extend_from_slice(&40u32.to_le_bytes());
    ico.extend_from_slice(&(w as i32).to_le_bytes());
    ico.extend_from_slice(&((h as i32) * 2).to_le_bytes());
    ico.extend_from_slice(&1u16.to_le_bytes());
    ico.extend_from_slice(&32u16.to_le_bytes());
    ico.extend_from_slice(&0u32.to_le_bytes());
    ico.extend_from_slice(&(bgra_bottom_up.len() as u32).to_le_bytes());
    ico.extend_from_slice(&0i32.to_le_bytes());
    ico.extend_from_slice(&0i32.to_le_bytes());
    ico.extend_from_slice(&0u32.to_le_bytes());
    ico.extend_from_slice(&0u32.to_le_bytes());
    ico.extend_from_slice(bgra_bottom_up);
    ico.resize(22 + dib_size, 0u8);
    ico
}

fn png_file_to_data_url(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() < 24 || meta.len() > 512 * 1024 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    Some(format!(
        "data:image/png;base64,{}",
        standard_base64_encode(&bytes)
    ))
}

#[cfg(windows)]
fn resolve_agent_icon_assets(
    agents: &[String],
    sources: &[(String, ProcessFocusHints)],
) -> HashMap<String, AgentIconAsset> {
    let table = snapshot_processes();
    let mut out = HashMap::new();
    for agent in agents {
        if let Some(asset) = resolve_single_agent_icon(agent, sources, &table) {
            out.insert(agent.clone(), asset);
        }
    }
    out
}

#[cfg(not(windows))]
fn resolve_agent_icon_assets(
    _agents: &[String],
    _sources: &[(String, ProcessFocusHints)],
) -> HashMap<String, AgentIconAsset> {
    HashMap::new()
}

#[cfg(windows)]
fn resolve_single_agent_icon(
    agent: &str,
    sources: &[(String, ProcessFocusHints)],
    table: &HashMap<u32, (u32, String)>,
) -> Option<AgentIconAsset> {
    // 1. Check live process executable paths first (covers MSIX Codex, Antigravity, custom Agents).
    let mut candidate_exes: Vec<PathBuf> = Vec::new();
    for (src_agent, hints) in sources {
        if src_agent != agent {
            continue;
        }
        for &pid in &hints.ancestor_pids {
            if let Some((_, exe_name)) = table.get(&pid) {
                if !NON_GUI_HELPER_EXES.contains(&exe_name.as_str()) {
                    if let Some(path) = query_process_image_path(pid) {
                        if !candidate_exes.contains(&path) {
                            candidate_exes.push(path);
                        }
                    }
                }
            }
        }
        for exe_name in &hints.app_exes {
            for (&pid, (_, name)) in table {
                if name == exe_name {
                    if let Some(path) = query_process_image_path(pid) {
                        if !candidate_exes.contains(&path) {
                            candidate_exes.push(path);
                        }
                        break;
                    }
                }
            }
        }
    }

    for &fallback_name in known_agent_fallback_exes(agent) {
        for (&pid, (_, name)) in table {
            if name == fallback_name {
                if let Some(path) = query_process_image_path(pid) {
                    if !candidate_exes.contains(&path) {
                        candidate_exes.push(path);
                    }
                    break;
                }
            }
        }
    }

    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let programs = PathBuf::from(&local_app_data).join("Programs");
        if agent == "dsh" {
            let dsh_png = programs
                .join("DeepSeek Harness")
                .join("resources")
                .join("icon.png");
            if let Some(url) = png_file_to_data_url(&dsh_png) {
                return Some(AgentIconAsset {
                    dark_url: url.clone(),
                    light_url: url,
                });
            }
            let dsh_exe = programs
                .join("DeepSeek Harness")
                .join("DeepSeek Harness.exe");
            if dsh_exe.is_file() {
                candidate_exes.push(dsh_exe);
            }
        } else if agent == "antigravity" {
            let ag_exe = programs.join("antigravity").join("Antigravity.exe");
            if ag_exe.is_file() && !candidate_exes.contains(&ag_exe) {
                candidate_exes.push(ag_exe);
            }
        }
    }

    for exe_path in &candidate_exes {
        // Check MSIX `assets\` unplated dark/light tile icons across up to 3 ancestor dirs
        // (covers both `OpenAI.Codex_*\app\ChatGPT.exe` and `OpenAI.Codex_*\app\resources\codex.exe`).
        for ancestor in exe_path.ancestors().skip(1).take(3) {
            let assets_dir = ancestor.join("assets");
            if assets_dir.is_dir() {
                let dark = png_file_to_data_url(
                    &assets_dir.join("Square44x44Logo.targetsize-64_altform-unplated.png"),
                )
                .or_else(|| png_file_to_data_url(&assets_dir.join("Square44x44Logo.png")));
                let light = png_file_to_data_url(
                    &assets_dir.join("Square44x44Logo.targetsize-64_altform-lightunplated.png"),
                )
                .or_else(|| dark.clone());
                if let (Some(dark_url), Some(light_url)) = (dark, light) {
                    return Some(AgentIconAsset {
                        dark_url,
                        light_url,
                    });
                }
            }
        }
        if let Some(exe_dir) = exe_path.parent() {
            // Check Electron `resources\icon.png`.
            let electron_png = exe_dir.join("resources").join("icon.png");
            if let Some(url) = png_file_to_data_url(&electron_png) {
                return Some(AgentIconAsset {
                    dark_url: url.clone(),
                    light_url: url,
                });
            }
        }
        // Extract 64x64 32-bit alpha application icon directly from the Windows executable.
        if let Some(url) = extract_exe_icon_data_url(exe_path) {
            return Some(AgentIconAsset {
                dark_url: url.clone(),
                light_url: url,
            });
        }
    }
    None
}

#[cfg(windows)]
fn query_process_image_path(pid: u32) -> Option<PathBuf> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return None;
        }
        Some(PathBuf::from(String::from_utf16_lossy(
            &buf[..size as usize],
        )))
    }
}

#[cfg(windows)]
fn extract_exe_icon_data_url(exe_path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    #[link(name = "user32")]
    extern "system" {
        fn PrivateExtractIconsW(
            sz_file_name: *const u16,
            n_icon_index: i32,
            cx_icon: i32,
            cy_icon: i32,
            phicon: *mut HICON,
            piconid: *mut u32,
            n_icons: u32,
            flags: u32,
        ) -> u32;
    }

    const SIZE: usize = 64;
    let wide: Vec<u16> = exe_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let mut hicon: HICON = std::ptr::null_mut();
        let mut icon_id: u32 = 0;
        let extracted = PrivateExtractIconsW(
            wide.as_ptr(),
            0,
            SIZE as i32,
            SIZE as i32,
            &mut hicon,
            &mut icon_id,
            1,
            0,
        );
        if extracted == 0 || extracted == u32::MAX || hicon.is_null() {
            return None;
        }

        let mut info: ICONINFO = std::mem::zeroed();
        if GetIconInfo(hicon, &mut info) == 0 {
            DestroyIcon(hicon);
            return None;
        }

        let hdc = GetDC(std::ptr::null_mut());
        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = SIZE as i32;
        bmi.bmiHeader.biHeight = SIZE as i32; // bottom-up DIB as required by ICO format
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut pixels = vec![0u8; SIZE * SIZE * 4];
        let ok = if !hdc.is_null() && !info.hbmColor.is_null() {
            GetDIBits(
                hdc,
                info.hbmColor,
                0,
                SIZE as u32,
                pixels.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        // If the icon uses a legacy 1-bit mask without per-pixel alpha, synthesize opaque alpha
        // where the mask is 0 so it never renders completely transparent.
        if ok != 0 && pixels.chunks_exact(4).all(|px| px[3] == 0) && !info.hbmMask.is_null() {
            let mut mask_pixels = vec![0u8; SIZE * SIZE * 4];
            if GetDIBits(
                hdc,
                info.hbmMask,
                0,
                SIZE as u32,
                mask_pixels.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            ) != 0
            {
                for (px, mask) in pixels.chunks_exact_mut(4).zip(mask_pixels.chunks_exact(4)) {
                    if mask[0] == 0 {
                        px[3] = 255;
                    }
                }
            }
        }

        if !hdc.is_null() {
            ReleaseDC(std::ptr::null_mut(), hdc);
        }
        if !info.hbmColor.is_null() {
            DeleteObject(info.hbmColor as _);
        }
        if !info.hbmMask.is_null() {
            DeleteObject(info.hbmMask as _);
        }
        DestroyIcon(hicon);

        if ok == 0 {
            return None;
        }
        let ico = wrap_bgra_as_ico(SIZE as u8, SIZE as u8, &pixels);
        Some(format!(
            "data:image/x-icon;base64,{}",
            standard_base64_encode(&ico)
        ))
    }
}

#[cfg(test)]
pub(crate) fn start_test_hub_server() -> Arc<HubServer> {
    struct NoopEmitter;
    impl HubEmitter for NoopEmitter {
        fn emit_json(&self, _event: &str, _payload: Value) {}
    }
    HubServer::start(None, Arc::new(NoopEmitter)).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct RecordingEmitter {
        events: Mutex<Vec<(String, Value)>>,
    }

    impl HubEmitter for RecordingEmitter {
        fn emit_json(&self, event: &str, payload: Value) {
            self.events
                .lock()
                .unwrap()
                .push((event.to_owned(), payload));
        }
    }

    fn http_request(
        port: u16,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let encoded = body.map(|v| serde_json::to_vec(v).unwrap());
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n");
        if let Some(tok) = token {
            req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
        }
        if let Some(bytes) = &encoded {
            req.push_str("Content-Type: application/json\r\n");
            req.push_str(&format!("Content-Length: {}\r\n", bytes.len()));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        if let Some(bytes) = &encoded {
            stream.write_all(bytes).unwrap();
        }
        stream.flush().unwrap();
        let mut raw = String::new();
        stream.read_to_string(&mut raw).unwrap();
        let (head, rest) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        (status, rest.to_owned())
    }

    #[test]
    fn hub_authenticates_writes_and_cleans_descriptor_and_tracks_sources() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hub.json");
        let emitter = Arc::new(RecordingEmitter::default());
        let server = HubServer::start(Some(path.clone()), emitter.clone()).unwrap();

        let disk: HubRuntimeDescriptor =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(disk.port, server.port);
        assert_eq!(disk.token, server.token);
        assert_eq!(disk.token.len(), 43);

        assert_eq!(
            http_request(server.port, "GET", "/v1/health", None, None).0,
            401
        );
        assert_eq!(
            http_request(server.port, "GET", "/v1/health", Some("wrong"), None).0,
            401
        );
        assert_eq!(
            http_request(server.port, "GET", "/v1/health", Some(&server.token), None).0,
            204
        );

        let source_id = Uuid::new_v4().to_string();
        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/source/register",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_id,
                "agent": "codex",
                "name": "Codex",
                "persistent": true,
                "pid": std::process::id(),
                "sessionTitle": "starlite-dsh"
            })),
        );
        assert_eq!(status, 204);
        assert_eq!(server.active_sources().len(), 1);

        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/event",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_id,
                "agent": "codex",
                "name": "Codex",
                "state": "working",
                "activity": "editing",
                "toolName": "edit_file"
            })),
        );
        assert_eq!(status, 204);

        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/source/unregister",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_id
            })),
        );
        assert_eq!(status, 204);
        assert!(server.active_sources().is_empty());

        server.stop();
        assert!(!path.exists());
    }

    #[test]
    fn hub_control_enforces_single_owner_and_awaits_desktop_ack() {
        let emitter = Arc::new(RecordingEmitter::default());
        let server = HubServer::start(None, emitter.clone()).unwrap();
        server.report_desktop(
            ControlDesktopReportPayload {
                control_version: 1,
                enabled: true,
                available: true,
                model: Some(ControlModelReport {
                    revision: Uuid::new_v4().to_string(),
                    title: "Weiguang".into(),
                    animations: vec![ControlAnimationReport {
                        name: "HappyWave".into(),
                        duration_ms: 1500.0,
                    }],
                }),
                preferences: ControlPreferencesReport {
                    bubbles_visible: true,
                    pointer_enabled: true,
                    scale: 1.0,
                },
            },
            false,
        );

        let source_a = Uuid::new_v4().to_string();
        let source_b = Uuid::new_v4().to_string();

        // Spawn a mock desktop ACKer that replies to hub-control-frame events.
        let ack_server = Arc::clone(&server);
        let ack_emitter = Arc::clone(&emitter);
        let stop_acker = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop_acker);
        let ack_thread = thread::spawn(move || {
            let mut cursor = 0usize;
            while !stop_flag.load(Ordering::Relaxed) {
                let pending: Vec<Value> = {
                    let events = ack_emitter.events.lock().unwrap();
                    if cursor < events.len() {
                        let slice = events[cursor..]
                            .iter()
                            .filter(|(name, _)| name == "hub-control-frame")
                            .map(|(_, v)| v.clone())
                            .collect();
                        cursor = events.len();
                        slice
                    } else {
                        Vec::new()
                    }
                };
                for frame in pending {
                    let lease_id = frame["leaseId"].as_str().unwrap().to_owned();
                    let command_id = frame["commandId"].as_str().unwrap().to_owned();
                    ack_server.acknowledge_control(ControlAckPayload {
                        control_version: 1,
                        lease_id: lease_id.clone(),
                        command_id: command_id.clone(),
                        status: "started".into(),
                        reason: None,
                    });
                    ack_server.acknowledge_control(ControlAckPayload {
                        control_version: 1,
                        lease_id,
                        command_id,
                        status: "completed".into(),
                        reason: None,
                    });
                }
                thread::sleep(Duration::from_millis(10));
            }
        });

        let (status, body) = http_request(
            server.port,
            "POST",
            "/v1/control/command",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_a,
                "sessionTitle": "Antigravity",
                "action": "acquire"
            })),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["status"], "completed");

        // Second source gets rejected as busy.
        let (status, body) = http_request(
            server.port,
            "POST",
            "/v1/control/command",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_b,
                "action": "acquire"
            })),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["status"], "rejected");
        assert_eq!(parsed["reason"], "busy");

        // Owner performs a catalogued animation + bubble.
        let (status, body) = http_request(
            server.port,
            "POST",
            "/v1/control/command",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_a,
                "action": "perform",
                "perform": { "animation": "HappyWave", "text": "Hello!", "durationMs": 2000 }
            })),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["status"], "completed");

        // Unknown animation is rejected before reaching desktop.
        let (status, body) = http_request(
            server.port,
            "POST",
            "/v1/control/command",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_a,
                "action": "perform",
                "perform": { "animation": "NotInCatalog" }
            })),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["status"], "rejected");
        assert_eq!(parsed["reason"], "unknown-animation");

        // External busy (DSH owns pet) blocks inspect/acquire for Hub sources after release.
        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/control/command",
            Some(&server.token),
            Some(&json!({
                "protocolVersion": 1,
                "sourceId": source_a,
                "action": "release"
            })),
        );
        assert_eq!(status, 200);

        stop_acker.store(true, Ordering::Relaxed);
        let _ = ack_thread.join();
        server.stop();
    }

    #[test]
    fn ancestor_chain_walks_codex_and_antigravity_trees_and_stops_before_explorer() {
        let mut table = HashMap::new();
        // Codex tree: node(14856) -> codex(7888) -> chatgpt(42588) -> chatgpt(36584) -> explorer(11624)
        table.insert(14856, (7888, "node.exe".into()));
        table.insert(7888, (42588, "codex.exe".into()));
        table.insert(42588, (36584, "chatgpt.exe".into()));
        table.insert(36584, (11624, "chatgpt.exe".into()));
        table.insert(11624, (1000, "explorer.exe".into()));

        let codex = collect_ancestor_chain(&[7888, 14856], &table);
        assert_eq!(codex.ancestor_pids, vec![7888, 42588, 36584, 14856]);
        assert_eq!(codex.app_exes, vec!["chatgpt.exe".to_owned()]);

        // Antigravity tree: node(38680) -> language_server(36576) -> antigravity(24044) -> explorer(11624)
        table.insert(38680, (36576, "node.exe".into()));
        table.insert(36576, (24044, "language_server.exe".into()));
        table.insert(24044, (11624, "antigravity.exe".into()));

        let ag = collect_ancestor_chain(&[36576, 38680], &table);
        assert_eq!(ag.ancestor_pids, vec![36576, 24044, 38680]);
        assert_eq!(ag.app_exes, vec!["antigravity.exe".to_owned()]);
    }

    #[test]
    fn encodes_valid_ico_data_urls_and_extracts_windows_exe_icon() {
        assert_eq!(standard_base64_encode(b"StarLite"), "U3RhckxpdGU=");
        let pixels = vec![255u8; 4 * 4 * 4];
        let ico = wrap_bgra_as_ico(4, 4, &pixels);
        assert_eq!(&ico[..6], &[0, 0, 1, 0, 1, 0]);
        assert_eq!(ico[6], 4);
        assert_eq!(ico[7], 4);

        #[cfg(windows)]
        {
            if let Ok(windir) = std::env::var("WINDIR") {
                let explorer = PathBuf::from(windir).join("explorer.exe");
                if explorer.is_file() {
                    let url = extract_exe_icon_data_url(&explorer).unwrap();
                    assert!(url.starts_with("data:image/x-icon;base64,"));
                }
            }
        }
    }

    #[test]
    fn hub_dsh_connect_accepts_when_disconnected_and_rejects_when_dsh_is_live() {
        let emitter = Arc::new(RecordingEmitter::default());
        let server = HubServer::start(None, emitter.clone()).unwrap();
        let valid_url = format!(
            "dsh-inochi2d-pet://connect?port=41234&token={}&instance={}",
            "a".repeat(43),
            Uuid::new_v4()
        );

        // Rejects invalid URLs fail-closed.
        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/dsh/connect",
            Some(&server.token),
            Some(&json!({ "protocolVersion": 1, "url": "https://example.com" })),
        );
        assert_eq!(status, 400);

        // Accepts valid deep link when no DSH Host is connected and emits hub-dsh-connect.
        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/dsh/connect",
            Some(&server.token),
            Some(&json!({ "protocolVersion": 1, "url": valid_url })),
        );
        assert_eq!(status, 204);
        assert!(emitter
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(name, payload)| name == "hub-dsh-connect" && payload["url"] == valid_url));

        // Silently rejects with 409 when a DSH Host is already connected.
        server.set_dsh_connected(true);
        let before = emitter.events.lock().unwrap().len();
        let (status, _) = http_request(
            server.port,
            "POST",
            "/v1/dsh/connect",
            Some(&server.token),
            Some(&json!({ "protocolVersion": 1, "url": valid_url })),
        );
        assert_eq!(status, 409);
        assert_eq!(emitter.events.lock().unwrap().len(), before);

        server.stop();
    }

    #[test]
    fn selects_exact_workspace_window_for_multi_window_electron_and_multi_process_hosts() {
        // Single-process multi-window Electron host (e.g. Antigravity with two workspaces).
        let windows = vec![
            (24044, "quant - antigravity".to_owned()),
            (24044, "pet.ts - starcried - antigravity".to_owned()),
        ];
        assert_eq!(
            select_best_window_index(&windows, &[24044], Some("StarCried"), "antigravity", None),
            Some(1)
        );
        // Generic agent title falls back to Z-order (index 0 = most recently active).
        assert_eq!(
            select_best_window_index(&windows, &[24044], Some("Antigravity"), "antigravity", None),
            Some(0)
        );

        // Multi-process terminal host with identical window titles falls back to closest ancestor PID.
        let terminals = vec![
            (5001, "windows powershell".to_owned()),
            (5002, "windows powershell".to_owned()),
        ];
        assert_eq!(
            select_best_window_index(&terminals, &[5002, 1000], Some("proj-b"), "codex", None),
            Some(1)
        );
    }

    #[test]
    fn disambiguates_local_and_multiple_ssh_antigravity_windows_with_same_project_name() {
        assert_eq!(
            extract_ssh_host_from_title("StarCried - Antigravity (SSH: gpu-1)"),
            Some("gpu-1".to_owned())
        );
        assert_eq!(
            extract_ssh_host_from_title("main.py - StarCried [SSH: prod.lab_02] - Antigravity"),
            Some("prod.lab_02".to_owned())
        );
        assert_eq!(extract_ssh_host_from_title("StarCried - Antigravity"), None);
        assert_eq!(
            extract_ssh_host_from_title("StarCried (SSH: -oBadFlag)"),
            None
        );

        // SSH gpu-1 is higher in Z-order, local StarCried is second, SSH gpu-2 is third.
        let windows = vec![
            (24044, "starcried - antigravity (ssh: gpu-1)".to_owned()),
            (24044, "starcried - antigravity".to_owned()),
            (24044, "starcried - antigravity [ssh: gpu-2]".to_owned()),
        ];
        // Local session picks local window (idx 1), not higher Z-order SSH window.
        assert_eq!(
            select_best_window_index(&windows, &[24044], Some("StarCried"), "antigravity", None),
            Some(1)
        );
        // SSH gpu-2 session picks gpu-2 window (idx 2).
        assert_eq!(
            select_best_window_index(
                &windows,
                &[],
                Some("StarCried"),
                "antigravity",
                Some("gpu-2")
            ),
            Some(2)
        );
        // SSH gpu-1 session picks gpu-1 window (idx 0).
        assert_eq!(
            select_best_window_index(
                &windows,
                &[],
                Some("StarCried"),
                "antigravity",
                Some("gpu-1")
            ),
            Some(0)
        );
    }

    #[test]
    fn dispatch_remote_request_stamps_host_strips_pids_blocks_dsh_connect_and_cleans_up() {
        let emitter = Arc::new(RecordingEmitter::default());
        let server = HubServer::start(None, emitter.clone()).unwrap();
        let source_id = Uuid::new_v4().to_string();

        // Remote SSH relays cannot hijack local DSH connection endpoint.
        let (status, _) = server.dispatch_remote_request(
            "gpu-1",
            "POST",
            "/v1/dsh/connect",
            Some(json!({ "protocolVersion": 1, "url": "dsh-inochi2d-pet://connect?port=1&token=a&instance=b" })),
        );
        assert_eq!(status, 403);

        // Remote event forcibly stamps remoteHost="gpu-1", ignores spoofed host and Linux PIDs.
        let (status, _) = server.dispatch_remote_request(
            "gpu-1",
            "POST",
            "/v1/event",
            Some(json!({
                "protocolVersion": 1,
                "sourceId": source_id,
                "agent": "antigravity",
                "name": "Antigravity",
                "state": "working",
                "activity": "editing",
                "sessionTitle": "ml-lab",
                "remoteHost": "spoofed-host",
                "pid": 999999,
                "windowPid": 888888
            })),
        );
        assert_eq!(status, 204);

        let sources = server.active_sources();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].remote_host.as_deref(), Some("gpu-1"));
        assert!(sources[0].can_focus);
        // Linux PIDs must not be stored (otherwise Windows is_pid_alive would reap remote sources).
        {
            let inner = server.inner.lock().unwrap();
            let rec = inner.sources.get(&source_id).unwrap();
            assert_eq!(rec.pid, None);
            assert_eq!(rec.window_pid, None);
        }

        // Removing remote host sources cleans up everything for gpu-1.
        server.remove_remote_host_sources("gpu-1");
        assert!(server.active_sources().is_empty());
        assert!(emitter
            .events
            .lock()
            .unwrap()
            .iter()
            .any(
                |(name, payload)| name == "hub-source-removed" && payload["sourceId"] == source_id
            ));

        server.stop();
    }

    #[test]
    fn extracts_msix_package_family_name_from_codex_executable_path() {
        let p = Path::new(
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
        );
        assert_eq!(
            extract_msix_package_family_name(p).as_deref(),
            Some("OpenAI.Codex_2p2nqsd0c76g0")
        );
        assert_eq!(
            extract_msix_package_family_name(Path::new(r"C:\Program Files\Other\app.exe")),
            None
        );
    }
}
