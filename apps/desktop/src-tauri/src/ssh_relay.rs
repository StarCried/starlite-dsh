use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::hub::{is_valid_remote_host, list_open_antigravity_ssh_hosts, HubServer};

const MAX_SSH_CONFIG_BYTES: usize = 256 * 1024;
const MAX_INCLUDE_DEPTH: usize = 4;
const MAX_CONCURRENT_SSH_HOSTS: usize = 8;
const MAX_RELAY_LINE_BYTES: usize = 40 * 1024;
const MAX_IN_FLIGHT_PER_HOST: usize = 16;
const WINDOW_CLOSE_GRACE: Duration = Duration::from_secs(10);
const NOT_INSTALLED_COOLDOWN: Duration = Duration::from_secs(60);
const AUTH_ERROR_COOLDOWN: Duration = Duration::from_secs(180);
const RECONNECT_BASE_DELAY: Duration = Duration::from_secs(5);
const RECONNECT_MAX_DELAY: Duration = Duration::from_secs(120);

const REMOTE_RELAY_SHELL_CMD: &str = concat!(
    "sh -lc '",
    "P=\"$HOME/.gemini/config/plugins/starlite/bridge.mjs\"; ",
    "[ -f \"$P\" ] || exit 42; ",
    "N=$(command -v node 2>/dev/null || true); ",
    "if [ -z \"$N\" ]; then for c in ",
    "\"$HOME\"/.antigravity-hub-server/*/node ",
    "\"$HOME\"/.antigravity-hub-server/*/bin/node ",
    "\"$HOME\"/.antigravity-server/*/node ",
    "\"$HOME\"/.antigravity-server/*/bin/node ",
    "\"$HOME\"/.nvm/versions/node/*/bin/node ",
    "/usr/local/bin/node /usr/bin/node; ",
    "do if [ -x \"$c\" ]; then N=\"$c\"; break; fi; done; fi; ",
    "[ -n \"$N\" ] || exit 43; ",
    "exec \"$N\" \"$P\" relay'"
);

struct ActiveRelay {
    host: String,
    stop: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    finished: Arc<AtomicBool>,
    missing_since: Option<Instant>,
}

struct HostBackoff {
    retry_after: Instant,
    failures: u32,
}

struct RelayOutcome {
    key: String,
    exit_code: Option<i32>,
    was_ready: bool,
}

type OutcomeQueue = Arc<Mutex<Vec<RelayOutcome>>>;

#[derive(Default)]
pub(crate) struct SshRelayManager {
    relays: HashMap<String, ActiveRelay>,
    backoffs: HashMap<String, HostBackoff>,
    completed_outcomes: OutcomeQueue,
}

impl SshRelayManager {
    pub(crate) fn reconcile(&mut self, server: &Arc<HubServer>) {
        // Process any exited relay threads first.
        let outcomes: Vec<RelayOutcome> = self
            .completed_outcomes
            .lock()
            .map(|mut q| std::mem::take(&mut *q))
            .unwrap_or_default();
        let now = Instant::now();
        for RelayOutcome {
            key,
            exit_code,
            was_ready,
        } in outcomes
        {
            if let Some(active) = self.relays.get(&key) {
                if active.finished.load(Ordering::Acquire) {
                    let host = active.host.clone();
                    self.relays.remove(&key);
                    server.remove_remote_host_sources(&host);
                }
            }
            let prev_failures = self.backoffs.get(&key).map(|b| b.failures).unwrap_or(0);
            let (failures, delay) = if was_ready {
                (1, RECONNECT_BASE_DELAY)
            } else if matches!(exit_code, Some(42) | Some(43)) {
                (prev_failures.saturating_add(1), NOT_INSTALLED_COOLDOWN)
            } else {
                let next_failures = prev_failures.saturating_add(1);
                let exp = RECONNECT_BASE_DELAY
                    .saturating_mul(1u32 << next_failures.min(5))
                    .min(RECONNECT_MAX_DELAY);
                let cooldown = if exit_code == Some(255) {
                    exp.max(AUTH_ERROR_COOLDOWN)
                } else {
                    exp
                };
                (next_failures, cooldown)
            };
            self.backoffs.insert(
                key,
                HostBackoff {
                    retry_after: now + delay,
                    failures,
                },
            );
        }

        let open_window_hosts = list_open_antigravity_ssh_hosts();
        let configured_hosts = if open_window_hosts.is_empty() {
            Vec::new()
        } else {
            load_default_ssh_config_hosts()
        };
        let desired_hosts = resolve_target_ssh_hosts(&open_window_hosts, &configured_hosts);
        let desired_keys: HashSet<String> = desired_hosts
            .iter()
            .map(|h| h.to_ascii_lowercase())
            .collect();

        // Gracefully retire relays whose SSH windows have all been closed.
        let mut to_stop = Vec::new();
        for (key, relay) in &mut self.relays {
            if desired_keys.contains(key) {
                relay.missing_since = None;
            } else {
                let since = *relay.missing_since.get_or_insert(now);
                if now.saturating_duration_since(since) >= WINDOW_CLOSE_GRACE {
                    to_stop.push(key.clone());
                }
            }
        }
        for key in to_stop {
            if let Some(relay) = self.relays.remove(&key) {
                stop_active_relay(&relay);
                server.remove_remote_host_sources(&relay.host);
                // Clear backoff on explicit window close so reopening connects immediately.
                self.backoffs.remove(&key);
            }
        }

        // Clear stale backoffs for hosts whose windows are no longer open.
        self.backoffs.retain(|key, _| desired_keys.contains(key));

        // Spawn on-demand relays for open SSH windows matching ~/.ssh/config.
        for host in desired_hosts {
            let key = host.to_ascii_lowercase();
            if self.relays.contains_key(&key) {
                continue;
            }
            if let Some(backoff) = self.backoffs.get(&key) {
                if now < backoff.retry_after {
                    continue;
                }
            }
            if let Some(relay) = spawn_ssh_relay(
                &host,
                Arc::clone(server),
                Arc::clone(&self.completed_outcomes),
            ) {
                self.relays.insert(key, relay);
            } else {
                self.backoffs.insert(
                    key,
                    HostBackoff {
                        retry_after: now + AUTH_ERROR_COOLDOWN,
                        failures: 1,
                    },
                );
            }
        }
    }

    pub(crate) fn stop_all(&mut self, server: &HubServer) {
        let relays: Vec<ActiveRelay> = self.relays.drain().map(|(_, v)| v).collect();
        self.backoffs.clear();
        for relay in relays {
            stop_active_relay(&relay);
            server.remove_remote_host_sources(&relay.host);
        }
    }
}

fn stop_active_relay(relay: &ActiveRelay) {
    relay.stop.store(true, Ordering::SeqCst);
    // Drop stdin first so remote relay.ts sees EOF and cleans up its Unix socket cleanly.
    if let Ok(mut slot) = relay.stdin.lock() {
        let _ = slot.take();
    }
    if let Ok(mut slot) = relay.child.lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        *slot = None;
    }
}

fn spawn_ssh_relay(
    host: &str,
    server: Arc<HubServer>,
    outcomes: OutcomeQueue,
) -> Option<ActiveRelay> {
    if !is_valid_remote_host(host) {
        return None;
    }

    let mut cmd = Command::new("ssh");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "--",
        host,
        REMOTE_RELAY_SHELL_CMD,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        for (key, value) in compute_windows_ssh_env_fallbacks(|k| std::env::var(k).ok()) {
            cmd.env(key, value);
        }
    }

    let mut child = cmd.spawn().ok()?;
    let stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;

    let stop = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let child_arc = Arc::new(Mutex::new(Some(child)));
    let stdin_arc = Arc::new(Mutex::new(Some(stdin)));

    let host_owned = host.to_owned();
    let key = host.to_ascii_lowercase();
    let thread_stop = Arc::clone(&stop);
    let thread_finished = Arc::clone(&finished);
    let thread_child = Arc::clone(&child_arc);
    let thread_stdin = Arc::clone(&stdin_arc);

    let spawn_res = thread::Builder::new()
        .name(format!(
            "starlite-ssh-{}",
            key.chars().take(20).collect::<String>()
        ))
        .spawn(move || {
            let was_ready = pump_relay_stream(
                stdout,
                Arc::clone(&thread_stdin),
                &host_owned,
                Arc::clone(&server),
                Arc::clone(&thread_stop),
            );
            // Close stdin and reap child exit status.
            if let Ok(mut slot) = thread_stdin.lock() {
                let _ = slot.take();
            }
            let exit_code = if let Ok(mut slot) = thread_child.lock() {
                slot.as_mut()
                    .and_then(|c| c.wait().ok())
                    .and_then(|status| status.code())
            } else {
                None
            };
            thread_finished.store(true, Ordering::Release);
            if !thread_stop.load(Ordering::Acquire) {
                if let Ok(mut queue) = outcomes.lock() {
                    queue.push(RelayOutcome {
                        key,
                        exit_code,
                        was_ready,
                    });
                }
            }
        });

    if spawn_res.is_err() {
        if let Ok(mut slot) = child_arc.lock() {
            if let Some(c) = slot.as_mut() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        return None;
    }

    Some(ActiveRelay {
        host: host.to_owned(),
        stop,
        child: child_arc,
        stdin: stdin_arc,
        finished,
        missing_since: None,
    })
}

#[cfg(any(windows, test))]
fn compute_windows_ssh_env_fallbacks<F>(get_env: F) -> Vec<(&'static str, String)>
where
    F: Fn(&str) -> Option<String>,
{
    let non_empty = |key: &str| {
        get_env(key).and_then(|v| {
            let trimmed = v.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        })
    };

    let drive_prefix = |path: &str| -> Option<String> {
        let bytes = path.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            Some(format!("{}:", (bytes[0] as char).to_ascii_uppercase()))
        } else {
            None
        }
    };

    let mut additions = Vec::new();
    let system_root = non_empty("SystemRoot").or_else(|| non_empty("WINDIR"));
    let user_profile = non_empty("USERPROFILE");
    let existing_system_drive = non_empty("SystemDrive");
    let derived_system_drive = existing_system_drive
        .clone()
        .or_else(|| system_root.as_deref().and_then(drive_prefix))
        .or_else(|| user_profile.as_deref().and_then(drive_prefix))
        .unwrap_or_else(|| "C:".to_owned());

    if existing_system_drive.is_none() {
        additions.push(("SystemDrive", derived_system_drive.clone()));
    }

    if non_empty("ProgramData").is_none() {
        let program_data = non_empty("ALLUSERSPROFILE")
            .unwrap_or_else(|| format!("{derived_system_drive}\\ProgramData"));
        additions.push(("ProgramData", program_data));
    }

    if non_empty("ComSpec").is_none() {
        if let Some(root) = system_root.as_deref() {
            let trimmed = root.trim_end_matches(['\\', '/']);
            additions.push(("ComSpec", format!("{trimmed}\\system32\\cmd.exe")));
        }
    }

    if let Some(profile) = user_profile.as_deref() {
        if let Some(drive) = drive_prefix(profile) {
            if non_empty("HOMEDRIVE").is_none() {
                additions.push(("HOMEDRIVE", drive));
            }
            if non_empty("HOMEPATH").is_none() {
                let rest = &profile[2..];
                if !rest.is_empty() {
                    additions.push(("HOMEPATH", rest.to_owned()));
                }
            }
        }
    }

    additions
}

fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    let mut buf = Vec::new();
    let mut overflow = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() && !overflow {
                return Ok(None);
            }
            break;
        }
        if let Some(nl) = available.iter().position(|&b| b == b'\n') {
            let take = nl + 1;
            if !overflow && buf.len() + nl <= max_bytes {
                buf.extend_from_slice(&available[..nl]);
            } else {
                overflow = true;
            }
            reader.consume(take);
            break;
        }
        let len = available.len();
        if !overflow && buf.len() + len <= max_bytes {
            buf.extend_from_slice(available);
        } else {
            overflow = true;
        }
        reader.consume(len);
    }
    if overflow {
        return Ok(Some(String::new()));
    }
    if buf.ends_with(b"\r") {
        buf.pop();
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn write_relay_response<W: Write>(
    writer: &Arc<Mutex<Option<W>>>,
    id: u64,
    status: u16,
    body: Option<Value>,
) {
    let mut frame = json!({ "type": "res", "id": id, "status": status });
    if let Some(val) = body {
        frame["body"] = val;
    }
    let Ok(mut line) = serde_json::to_string(&frame) else {
        return;
    };
    line.push('\n');
    if let Ok(mut guard) = writer.lock() {
        if let Some(w) = guard.as_mut() {
            let _ = w.write_all(line.as_bytes());
            let _ = w.flush();
        }
    }
}

fn pump_relay_stream<R: Read, W: Write + Send + 'static>(
    reader_src: R,
    writer: Arc<Mutex<Option<W>>>,
    host: &str,
    server: Arc<HubServer>,
    stop: Arc<AtomicBool>,
) -> bool {
    let mut reader = BufReader::new(reader_src);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let mut saw_ready = false;

    while !stop.load(Ordering::Acquire) {
        let line = match read_bounded_line(&mut reader, MAX_RELAY_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) | Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(kind) = map.get("type").and_then(Value::as_str) else {
            continue;
        };
        if kind == "ready" {
            saw_ready = true;
            continue;
        }
        if kind != "req" {
            continue;
        }
        let Some(id) = map.get("id").and_then(Value::as_u64) else {
            continue;
        };
        let Some(method) = map.get("method").and_then(Value::as_str).map(str::to_owned) else {
            write_relay_response(&writer, id, 400, None);
            continue;
        };
        let Some(path) = map.get("path").and_then(Value::as_str).map(str::to_owned) else {
            write_relay_response(&writer, id, 400, None);
            continue;
        };
        let body = map.get("body").cloned();

        // Spawn a bounded worker thread for potentially blocking control commands so
        // animations never stall heartbeats or concurrent hook events on the same host.
        if path == "/v1/control/command" {
            if in_flight.fetch_add(1, Ordering::SeqCst) >= MAX_IN_FLIGHT_PER_HOST {
                in_flight.fetch_sub(1, Ordering::SeqCst);
                write_relay_response(&writer, id, 503, None);
                continue;
            }
            let server_clone = Arc::clone(&server);
            let writer_clone = Arc::clone(&writer);
            let in_flight_clone = Arc::clone(&in_flight);
            let host_clone = host.to_owned();
            let spawn_res = thread::Builder::new()
                .name("starlite-ssh-cmd".into())
                .spawn(move || {
                    let (status, resp) =
                        server_clone.dispatch_remote_request(&host_clone, &method, &path, body);
                    write_relay_response(&writer_clone, id, status, resp);
                    in_flight_clone.fetch_sub(1, Ordering::SeqCst);
                });
            if spawn_res.is_err() {
                in_flight.fetch_sub(1, Ordering::SeqCst);
                write_relay_response(&writer, id, 503, None);
            }
        } else {
            let (status, resp) = server.dispatch_remote_request(host, &method, &path, body);
            write_relay_response(&writer, id, status, resp);
        }
    }

    saw_ready
}

pub(crate) fn resolve_target_ssh_hosts(
    open_window_hosts: &[String],
    configured_hosts: &[String],
) -> Vec<String> {
    let mut targets = Vec::new();
    for open in open_window_hosts {
        if !is_valid_remote_host(open) {
            continue;
        }
        if let Some(canonical) = configured_hosts
            .iter()
            .find(|cfg| cfg.eq_ignore_ascii_case(open))
        {
            if !targets
                .iter()
                .any(|t: &String| t.eq_ignore_ascii_case(canonical))
            {
                targets.push(canonical.clone());
                if targets.len() >= MAX_CONCURRENT_SSH_HOSTS {
                    break;
                }
            }
        }
    }
    targets
}

fn load_default_ssh_config_hosts() -> Vec<String> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let Some(home) = home else {
        return Vec::new();
    };
    let ssh_dir = home.join(".ssh");
    let config_path = ssh_dir.join("config");
    load_ssh_config_hosts_from(&config_path, &ssh_dir)
}

pub(crate) fn load_ssh_config_hosts_from(config_path: &Path, ssh_dir: &Path) -> Vec<String> {
    let mut visited = HashSet::new();
    let mut hosts = Vec::new();
    collect_ssh_config_hosts(config_path, ssh_dir, 0, &mut visited, &mut hosts);
    hosts
}

fn collect_ssh_config_hosts(
    path: &Path,
    ssh_dir: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    out: &mut Vec<String>,
) {
    if depth > MAX_INCLUDE_DEPTH {
        return;
    }
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !visited.insert(canonical) {
        return;
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() as usize > MAX_SSH_CONFIG_BYTES {
        return;
    }
    let Ok(content) = std::fs::read_to_string(path) else {
        return;
    };

    let (parsed_hosts, includes) = parse_ssh_config_str(&content);
    for host in parsed_hosts {
        if !out.iter().any(|h| h.eq_ignore_ascii_case(&host)) {
            out.push(host);
        }
    }
    for include_pat in includes {
        for include_file in expand_ssh_include_pattern(&include_pat, ssh_dir) {
            collect_ssh_config_hosts(&include_file, ssh_dir, depth + 1, visited, out);
        }
    }
}

pub(crate) fn parse_ssh_config_str(content: &str) -> (Vec<String>, Vec<String>) {
    let mut hosts = Vec::new();
    let mut includes = Vec::new();
    for raw_line in content.lines() {
        let line = strip_ssh_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        let (keyword, rest) = split_ssh_directive(line);
        if keyword.eq_ignore_ascii_case("host") {
            for token in split_ssh_tokens(rest) {
                if token.starts_with('!') || token.contains('*') || token.contains('?') {
                    continue;
                }
                if is_valid_remote_host(&token)
                    && !hosts
                        .iter()
                        .any(|h: &String| h.eq_ignore_ascii_case(&token))
                {
                    hosts.push(token);
                }
            }
        } else if keyword.eq_ignore_ascii_case("include") {
            for token in split_ssh_tokens(rest) {
                if !token.is_empty() {
                    includes.push(token);
                }
            }
        }
    }
    (hosts, includes)
}

fn strip_ssh_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (idx, ch) in line.char_indices() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if ch == '#' && !in_quotes {
            return &line[..idx];
        }
    }
    line
}

fn split_ssh_directive(line: &str) -> (&str, &str) {
    let mut split_idx = None;
    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() || ch == '=' {
            split_idx = Some(idx);
            break;
        }
    }
    let Some(idx) = split_idx else {
        return (line, "");
    };
    let keyword = &line[..idx];
    let rest = line[idx..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
    (keyword, rest)
}

fn split_ssh_tokens(rest: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    for ch in rest.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if ch.is_whitespace() && !in_quotes {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn expand_ssh_include_pattern(pattern: &str, ssh_dir: &Path) -> Vec<PathBuf> {
    let expanded = if let Some(stripped) = pattern.strip_prefix("~/") {
        ssh_dir
            .parent()
            .map(|home| home.join(stripped))
            .unwrap_or_else(|| PathBuf::from(pattern))
    } else {
        let p = PathBuf::from(pattern);
        if p.is_absolute() {
            p
        } else {
            ssh_dir.join(p)
        }
    };

    let Some(file_name) = expanded.file_name().and_then(|s| s.to_str()) else {
        return Vec::new();
    };
    if !file_name.contains('*') && !file_name.contains('?') {
        return if expanded.is_file() {
            vec![expanded]
        } else {
            Vec::new()
        };
    }
    let Some(parent) = expanded.parent() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut matched = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            if simple_glob_match(file_name, name) {
                matched.push(path);
            }
        }
    }
    matched.sort();
    matched
}

fn simple_glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi].eq_ignore_ascii_case(&t[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use uuid::Uuid;

    #[test]
    fn parses_ssh_config_hosts_ignores_wildcards_and_supports_includes() {
        let temp = std::env::temp_dir().join(format!("starlite-ssh-cfg-{}", Uuid::new_v4()));
        let ssh_dir = temp.join(".ssh");
        let conf_d = ssh_dir.join("config.d");
        std::fs::create_dir_all(&conf_d).unwrap();

        std::fs::write(
            ssh_dir.join("config"),
            r#"
# Global defaults
Include config.d/*.conf

Host *
  ServerAliveInterval 60

Host gpu-1 gpu-2 !gpu-bad *.internal
  User alice

Host=prod.box_01 # inline comment
  HostName 10.0.0.10

Host -oBadFlag
  HostName 10.0.0.99
"#,
        )
        .unwrap();

        std::fs::write(
            conf_d.join("lab.conf"),
            r#"
Host A100-Node
  HostName 10.0.0.20
"#,
        )
        .unwrap();

        let hosts = load_ssh_config_hosts_from(&ssh_dir.join("config"), &ssh_dir);
        assert_eq!(hosts, vec!["gpu-1", "gpu-2", "prod.box_01", "A100-Node"]);

        // Matching open Antigravity window titles against ~/.ssh/config preserves canonical alias
        // and rejects unknown hosts not listed in ~/.ssh/config.
        let targets = resolve_target_ssh_hosts(
            &[
                "a100-node".to_owned(),
                "unconfigured-host".to_owned(),
                "GPU-1".to_owned(),
                "gpu-1".to_owned(),
            ],
            &hosts,
        );
        assert_eq!(targets, vec!["A100-Node", "gpu-1"]);

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn pumps_ndjson_relay_frames_into_hub_server_with_host_enforcement() {
        let server = crate::hub::start_test_hub_server();
        let source_id = Uuid::new_v4().to_string();

        let input_lines = [
            json!({ "type": "ready", "protocolVersion": 1 }).to_string(),
            json!({ "type": "req", "id": 1, "method": "GET", "path": "/v1/health" }).to_string(),
            json!({
                "type": "req",
                "id": 2,
                "method": "POST",
                "path": "/v1/event",
                "body": {
                    "protocolVersion": 1,
                    "sourceId": source_id,
                    "agent": "antigravity",
                    "name": "Antigravity",
                    "state": "working",
                    "activity": "command",
                    "sessionTitle": "gpu-proj",
                    "pid": 12345
                }
            })
            .to_string(),
            json!({
                "type": "req",
                "id": 3,
                "method": "POST",
                "path": "/v1/dsh/connect",
                "body": { "protocolVersion": 1, "url": "starlite://connect?port=1&token=a&instance=b" }
            })
            .to_string(),
            "x".repeat(MAX_RELAY_LINE_BYTES + 1024),
        ]
        .join("\n")
            + "\n";

        let out_buf: Arc<Mutex<Option<Vec<u8>>>> = Arc::new(Mutex::new(Some(Vec::new())));
        let stop = Arc::new(AtomicBool::new(false));
        let saw_ready = pump_relay_stream(
            Cursor::new(input_lines.into_bytes()),
            Arc::clone(&out_buf),
            "gpu-1",
            Arc::clone(&server),
            stop,
        );
        assert!(saw_ready);

        let raw_out = out_buf.lock().unwrap().take().unwrap();
        let responses: Vec<Value> = String::from_utf8(raw_out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();

        assert_eq!(responses.len(), 3);
        assert_eq!(
            responses[0],
            json!({ "type": "res", "id": 1, "status": 204 })
        );
        assert_eq!(
            responses[1],
            json!({ "type": "res", "id": 2, "status": 204 })
        );
        assert_eq!(
            responses[2],
            json!({ "type": "res", "id": 3, "status": 403 })
        );

        let sources = server.active_sources();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].remote_host.as_deref(), Some("gpu-1"));
        assert_eq!(sources[0].session_title.as_deref(), Some("gpu-proj"));

        server.stop();
    }

    #[test]
    fn computes_windows_ssh_env_fallbacks_when_parent_env_is_stripped() {
        let env: HashMap<&str, &str> = [
            ("SystemRoot", "D:\\Windows"),
            ("USERPROFILE", "D:\\Users\\Alice"),
        ]
        .into_iter()
        .collect();

        let additions = compute_windows_ssh_env_fallbacks(|k| env.get(k).map(|v| (*v).to_owned()));
        assert_eq!(
            additions,
            vec![
                ("SystemDrive", "D:".to_owned()),
                ("ProgramData", "D:\\ProgramData".to_owned()),
                ("ComSpec", "D:\\Windows\\system32\\cmd.exe".to_owned()),
                ("HOMEDRIVE", "D:".to_owned()),
                ("HOMEPATH", "\\Users\\Alice".to_owned()),
            ]
        );

        let complete: HashMap<&str, &str> = [
            ("SystemDrive", "C:"),
            ("ProgramData", "C:\\ProgramData"),
            ("ComSpec", "C:\\Windows\\system32\\cmd.exe"),
            ("USERPROFILE", "C:\\Users\\Bob"),
            ("HOMEDRIVE", "C:"),
            ("HOMEPATH", "\\Users\\Bob"),
        ]
        .into_iter()
        .collect();
        assert!(
            compute_windows_ssh_env_fallbacks(|k| complete.get(k).map(|v| (*v).to_owned()))
                .is_empty()
        );
    }
}
