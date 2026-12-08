use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, TryRecvError};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{Emitter, State};

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct PtyManager(Mutex<HashMap<String, PtySession>>);

#[derive(Clone, Serialize)]
struct PtyDataPayload {
    id: String,
    data: String,
}

#[derive(Clone, Serialize)]
struct PtyExitPayload {
    id: String,
}

const FRAME_INTERVAL: Duration = Duration::from_millis(16);
const MAX_BATCH_BYTES: usize = 64 * 1024;
const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard RFC 4648 base64 encoding with `=` padding so PTY chunks avoid JSON integer array overhead.
fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_TABLE[(n >> 18) & 0x3f] as char);
        out.push(BASE64_TABLE[(n >> 12) & 0x3f] as char);
        out.push(if chunk.len() > 1 { BASE64_TABLE[(n >> 6) & 0x3f] as char } else { '=' });
        out.push(if chunk.len() > 2 { BASE64_TABLE[n & 0x3f] as char } else { '=' });
    }
    out
}

impl PtyManager {
    pub fn kill_all(&self) {
        let mut guard = self.0.lock().expect("pty manager lock");
        for (_, mut session) in guard.drain() {
            let _ = session.child.kill();
        }
    }
}

#[tauri::command]
pub fn pty_spawn(
    app: tauri::AppHandle,
    state: State<PtyManager>,
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if !Path::new(&cwd).is_dir() {
        return Err(format!("Working directory does not exist: {cwd}"));
    }

    // Replace any existing session with this id cleanly.
    if let Some(mut old) = state.0.lock().expect("pty manager lock").remove(&id) {
        let _ = old.child.kill();
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(4),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to open PTY: {e}"))?;

    #[cfg(unix)]
    let mut cmd = {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
        let mut c = CommandBuilder::new(shell);
        c.arg("-l");
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let shell = std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string());
        CommandBuilder::new(shell)
    };

    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Failed to spawn shell: {e}"))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

    state.0.lock().expect("pty manager lock").insert(
        id.clone(),
        PtySession {
            master: pair.master,
            writer,
            child,
        },
    );

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);

    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    std::thread::spawn(move || {
        let mut batch = Vec::with_capacity(MAX_BATCH_BYTES);
        let mut last_flush: Option<Instant> = None;

        while let Ok(first) = rx.recv() {
            batch.extend_from_slice(&first);
            let mut disconnected = false;

            while batch.len() < MAX_BATCH_BYTES {
                match rx.try_recv() {
                    Ok(chunk) => batch.extend_from_slice(&chunk),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }

            if !disconnected {
                if let Some(prev) = last_flush {
                    while batch.len() < MAX_BATCH_BYTES {
                        let remaining = FRAME_INTERVAL.saturating_sub(prev.elapsed());
                        if remaining.is_zero() {
                            break;
                        }
                        match rx.recv_timeout(remaining) {
                            Ok(chunk) => {
                                batch.extend_from_slice(&chunk);
                                while batch.len() < MAX_BATCH_BYTES {
                                    match rx.try_recv() {
                                        Ok(more) => batch.extend_from_slice(&more),
                                        Err(TryRecvError::Empty) => break,
                                        Err(TryRecvError::Disconnected) => {
                                            disconnected = true;
                                            break;
                                        }
                                    }
                                }
                                if disconnected {
                                    break;
                                }
                            }
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => {
                                disconnected = true;
                                break;
                            }
                        }
                    }
                }
            }

            let _ = app.emit(
                "pty-data",
                PtyDataPayload {
                    id: id.clone(),
                    data: encode_base64(&batch),
                },
            );
            batch.clear();
            last_flush = Some(Instant::now());

            if disconnected {
                break;
            }
        }
        let _ = app.emit("pty-exit", PtyExitPayload { id });
    });

    Ok(())
}

#[tauri::command]
pub fn pty_write(state: State<PtyManager>, id: String, data: String) -> Result<(), String> {
    let mut guard = state.0.lock().expect("pty manager lock");
    let session = guard.get_mut(&id).ok_or_else(|| "Terminal session not found".to_string())?;
    session
        .writer
        .write_all(data.as_bytes())
        .and_then(|_| session.writer.flush())
        .map_err(|e| format!("Failed to write to terminal: {e}"))
}

#[tauri::command]
pub fn pty_resize(state: State<PtyManager>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let guard = state.0.lock().expect("pty manager lock");
    let session = guard.get(&id).ok_or_else(|| "Terminal session not found".to_string())?;
    session
        .master
        .resize(PtySize {
            rows: rows.max(4),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to resize terminal: {e}"))
}

#[tauri::command]
pub fn pty_kill(state: State<PtyManager>, id: String) -> Result<(), String> {
    if let Some(mut session) = state.0.lock().expect("pty manager lock").remove(&id) {
        let _ = session.child.kill();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::encode_base64;

    #[test]
    fn encodes_empty_and_padding_variants() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"a"), "YQ==");
        assert_eq!(encode_base64(b"ab"), "YWI=");
        assert_eq!(encode_base64(b"abc"), "YWJj");
        assert_eq!(encode_base64(b"hello world"), "aGVsbG8gd29ybGQ=");
    }

    #[test]
    fn encodes_ansi_and_binary_bytes() {
        let ansi = b"\x1b[38;2;255;72;20mOK\x1b[0m\r\n";
        assert_eq!(encode_base64(ansi), "G1szODsyOzI1NTs3MjsyMG1PSxtbMG0NCg==");
        assert_eq!(encode_base64(&[0x00, 0x7f, 0x80, 0xff]), "AH+A/w==");
    }
}
