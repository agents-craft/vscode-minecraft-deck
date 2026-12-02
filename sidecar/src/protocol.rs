//! The line protocol between the VS Code extension and this sidecar.
//!
//! One JSON object per line in each direction: the extension sends a command, the sidecar
//! answers with one reply, and events (the attached window vanishing) arrive unprompted.

use serde::{Deserialize, Serialize};

/// A rectangle in physical screen pixels.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// How to put the game on the editor area.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModeRequest {
    /// Embed, and fall back to following when the window refuses to be a child.
    Auto,
    /// Only embed.
    Embed,
    /// Only follow, never parent.
    Follow,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Command {
    /// Report the game and the VS Code window without touching either.
    Pick,
    /// Put the game window on the editor area at `rect`.
    Attach {
        rect: Rect,
        #[serde(default)]
        mode: Option<ModeRequest>,
    },
    /// Move and resize the attached window (the editor area changed).
    Move { rect: Rect },
    /// Put the game window back where it was and stop following it.
    Detach,
    /// What is attached right now; `rect` also moves it there first.
    Status {
        #[serde(default)]
        rect: Option<Rect>,
    },
    /// Give the keyboard to the attached game window.
    Focus,
    /// Move the pointer into `rect` for a moment, so the webview there can learn its own screen
    /// position from a pointer event, then put the pointer back.
    Probe { rect: Rect },
    /// Exit.
    Quit,
}

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Reply {
    Ready {
        version: &'static str,
        platform: &'static str,
    },
    Ok {
        #[serde(flatten)]
        body: Body,
    },
    Error {
        message: String,
    },
    /// The attached window vanished (the world closed, or the game rebuilt its window).
    WindowLost {
        reason: &'static str,
    },
}

#[derive(Debug, Default, Serialize)]
pub struct Body {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub game: Option<WindowInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<WindowInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_client: Option<Rect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rect: Option<Rect>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WindowInfo {
    pub handle: isize,
    pub pid: u32,
    pub exe: String,
    pub title: String,
    pub rect: Rect,
    pub minimized: bool,
    pub alive: bool,
}
