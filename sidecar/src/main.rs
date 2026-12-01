//! The sidecar: one process the extension starts, driven by JSON lines on standard input.
//!
//! Usage: `minesect-window [--client-exe NAME] [--host-exe NAME]... [--host-pid PID]`
//!
//! `--host-pid` defaults to `VSCODE_PID`, else to the nearest ancestor process whose executable
//! is one of `--host-exe` (default `Code.exe`, `Code - Insiders.exe`).

mod protocol;
#[cfg(windows)]
mod win;

use protocol::{Command, Reply};
use std::io::BufRead;
use std::io::Write;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{VERSION}");
        return;
    }

    #[cfg(windows)]
    {
        win::init(win::Config::from_args(&args));
        win::emit(&Reply::Ready {
            version: VERSION,
            platform: std::env::consts::OS,
        });
        win::start_watchdog();
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        emit(&Reply::Error {
            message: "this build only runs on Windows".into(),
        });
        std::process::exit(1);
    }

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let quit = match serde_json::from_str::<Command>(line) {
            Ok(command) => {
                let quit = matches!(command, Command::Quit);
                #[cfg(windows)]
                win::emit(&win::handle(command));
                #[cfg(not(windows))]
                {
                    let _ = command;
                    emit(&Reply::Error {
                        message: "unsupported platform".into(),
                    });
                }
                quit
            }
            Err(error) => {
                emit(&Reply::Error {
                    message: format!("bad command: {error}"),
                });
                false
            }
        };
        if quit {
            return;
        }
    }
}

#[cfg_attr(windows, allow(dead_code))]
fn emit(reply: &Reply) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", serde_json::to_string(reply).unwrap_or_default());
    let _ = out.flush();
}
