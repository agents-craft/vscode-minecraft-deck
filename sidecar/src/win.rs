//! Windows: find the game's window and the VS Code window, and put one on the other.
//!
//! Two ways to put the game where the editor area is:
//!
//! * **embed** — `SetParent` makes the game a child of the VS Code window, so it is clipped to
//!   that window, follows it when minimised, and loses its own title bar and taskbar entry. The
//!   editor area's rectangle arrives in physical screen pixels and is converted to the host's
//!   client coordinates.
//! * **follow** — the game stays a top-level window moved onto the editor area and kept just
//!   above VS Code, cut to that rectangle with a window region, and hidden whenever another
//!   application is in front. Used when embedding is refused.

use crate::protocol::{Body, ModeRequest, Rect, Reply, WindowInfo};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, FALSE, HWND, LPARAM, POINT, RECT, TRUE};
use windows_sys::Win32::Graphics::Gdi::{
    ClientToScreen, CreateRectRgn, GetMonitorInfoW, MonitorFromWindow, ScreenToClient,
    SetWindowRgn, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW, GetClientRect, GetForegroundWindow,
    GetParent, GetWindowLongPtrW, GetWindowPlacement, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    SetForegroundWindow, SetParent, SetWindowLongPtrW, SetWindowPlacement, SetWindowPos, ShowWindow,
    GWL_EXSTYLE, GWL_STYLE, GA_ROOT, HWND_TOPMOST, HWND_TOP, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_SHOW, SW_SHOWNOACTIVATE,
    WINDOWPLACEMENT, WM_MOUSEMOVE, WS_CAPTION, WS_CHILD, WS_EX_APPWINDOW, WS_EX_CLIENTEDGE,
    WS_EX_DLGMODALFRAME, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX,
    WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME, WS_VISIBLE,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Embed,
    Follow,
}

/// What the extension asked for when it attached.
type Request = ModeRequest;

pub struct Config {
    client_exe: String,
    host_exe: Vec<String>,
    host_pid: Option<u32>,
}

impl Config {
    pub fn from_args(args: &[String]) -> Self {
        let mut config = Config {
            client_exe: "horizon-client.exe".into(),
            host_exe: vec!["Code.exe".into(), "Code - Insiders.exe".into()],
            host_pid: None,
        };
        let mut args = args.iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--client-exe" => {
                    if let Some(value) = args.next() {
                        config.client_exe = value.clone();
                    }
                }
                "--host-exe" => {
                    if let Some(value) = args.next() {
                        config.host_exe = vec![value.clone()];
                    }
                }
                "--host-pid" => {
                    config.host_pid = args.next().and_then(|v| v.trim().parse().ok());
                }
                _ => {}
            }
        }
        if config.host_pid.is_none() {
            config.host_pid = std::env::var("VSCODE_PID")
                .ok()
                .and_then(|v| v.trim().parse().ok());
        }
        config
    }
}

struct Original {
    parent: isize,
    style: isize,
    exstyle: isize,
    placement: WINDOWPLACEMENT,
}

struct State {
    mode: Option<Mode>,
    game: isize,
    host: isize,
    rect: Option<Rect>,
    original: Option<Original>,
    hidden: bool,
    lost: bool,
}

impl Default for State {
    fn default() -> Self {
        State {
            mode: None,
            game: 0,
            host: 0,
            rect: None,
            original: None,
            hidden: false,
            lost: false,
        }
    }
}

static CONFIG: OnceLock<Config> = OnceLock::new();
static STATE: OnceLock<Mutex<State>> = OnceLock::new();
static OUT: OnceLock<Mutex<std::io::Stdout>> = OnceLock::new();

fn config() -> &'static Config {
    CONFIG.get_or_init(|| Config {
        client_exe: "horizon-client.exe".into(),
        host_exe: vec!["Code.exe".into(), "Code - Insiders.exe".into()],
        host_pid: None,
    })
}

fn state() -> &'static Mutex<State> {
    STATE.get_or_init(|| Mutex::new(State::default()))
}

/// Writes one reply or event line to standard output, for the extension to read.
pub fn emit(reply: &Reply) {
    let out = OUT.get_or_init(|| Mutex::new(std::io::stdout()));
    if let Ok(mut out) = out.lock() {
        use std::io::Write;
        let _ = writeln!(out, "{}", serde_json::to_string(reply).unwrap_or_default());
        let _ = out.flush();
    }
}

pub fn init(config: Config) {
    CONFIG.set(config).ok();
    // Physical pixels everywhere: the rectangle from the extension is in device pixels.
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn handle(command: crate::protocol::Command) -> Reply {
    use crate::protocol::Command;
    let result = match command {
        Command::Pick => pick(),
        Command::Attach { rect, mode } => attach(rect, mode.unwrap_or(Request::Auto)),
        Command::Move { rect } => move_to(rect),
        Command::Detach => detach(),
        Command::Status { rect } => status(rect),
        Command::Focus => focus(),
        Command::Probe { rect } => probe(rect),
        Command::Quit => Ok(Body::default()),
    };
    match result {
        Ok(body) => Reply::Ok { body },
        Err(message) => Reply::Error { message },
    }
}

/// Keeps what is attached where it belongs: above the editor area (or hidden while it is not
/// showing), and reports it lost when the game closes its window or opens a new one.
pub fn start_watchdog() {
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_millis(100));
        tick();
    });
}

fn tick() {
    let Ok(mut st) = state().lock() else { return };
    let Some(mode) = st.mode else { return };
    let (game, host) = (st.game as HWND, st.host as HWND);
    unsafe {
        if IsWindow(game) == 0 || (mode == Mode::Embed && GetParent(game) != host) {
            if !st.lost {
                st.lost = true;
                drop(st);
                emit(&Reply::WindowLost {
                    reason: "the game window closed or was replaced",
                });
            }
            return;
        }
        match mode {
            Mode::Embed => {
                if IsIconic(host) != 0 {
                    if !st.hidden {
                        ShowWindow(game, SW_HIDE);
                        st.hidden = true;
                    }
                } else {
                    if st.hidden {
                        ShowWindow(game, SW_SHOWNOACTIVATE);
                        st.hidden = false;
                    }
                    // Electron raises its own render widget when it is focused.
                    SetWindowPos(game, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                }
            }
            Mode::Follow => {
                // The game sits over the editor area while VS Code is the window in front, and
                // the host being minimised hides it with `IsIconic`. Anything else in front is
                // left to cover it, which is what a window placed in the workbench should do —
                // no hiding, so the picture is never lost to a wrong guess about the foreground.
                if IsIconic(host) != 0 {
                    if !st.hidden {
                        ShowWindow(game, SW_HIDE);
                        st.hidden = true;
                    }
                } else if st.hidden {
                    ShowWindow(game, SW_SHOWNOACTIVATE);
                    st.hidden = false;
                }
            }
        }
    }
}

fn pick() -> Result<Body, String> {
    let host = find_host().ok_or_else(|| "could not find the VS Code window".to_string())?;
    Ok(Body {
        mode: None,
        host_client: Some(client_rect(host)),
        host: Some(window_info(host)),
        game: find_game().map(window_info),
        rect: None,
    })
}

fn attach(rect: Rect, request: Request) -> Result<Body, String> {
    let game = find_game().ok_or_else(|| {
        format!(
            "no visible {} window: start the game, and keep it windowed rather than fullscreen",
            config().client_exe
        )
    })?;
    let host = find_host().ok_or_else(|| "could not find the VS Code window".to_string())?;
    unsafe {
        if IsIconic(game) != 0 {
            ShowWindow(game, SW_SHOWNOACTIVATE);
        }
    }
    let mut st = state().lock().map_err(|_| "state poisoned".to_string())?;
    if st.mode.is_some() {
        restore(&mut st);
    }
    let (mode, original) = match request {
        Request::Embed => (Mode::Embed, embed(game, host, rect)?),
        // The default: the game stays a top-level window placed on the editor area.
        //
        // Making it a child of the VS Code window (`SetParent`) loses the picture: the game
        // renders through Vulkan, and a swapchain belongs to the window that created it as a
        // top-level one. Measured on Windows with an Intel Arc GPU, the window moved and clipped
        // exactly right but showed nothing, and only came back when it was unparented again.
        // Following keeps the swapchain valid, which is what a playable picture needs.
        Request::Follow | Request::Auto => (Mode::Follow, follow(game, rect)?),
    };
    st.original = Some(original);
    st.mode = Some(mode);
    st.game = game as isize;
    st.host = host as isize;
    st.rect = Some(rect);
    st.hidden = false;
    st.lost = false;
    Ok(Body {
        mode: Some(mode_name(mode)),
        host_client: Some(client_rect(host)),
        host: Some(window_info(host)),
        game: Some(window_info(game)),
        rect: Some(rect),
    })
}

fn move_to(rect: Rect) -> Result<Body, String> {
    let mut st = state().lock().map_err(|_| "state poisoned".to_string())?;
    let Some(mode) = st.mode else {
        return Err("nothing is attached".into());
    };
    let (game, host) = (st.game as HWND, st.host as HWND);
    unsafe {
        if IsWindow(game) == 0 {
            return Err("the game window closed".into());
        }
    }
    match mode {
        Mode::Embed => place_embed(game, host, rect)?,
        Mode::Follow => place_follow(game, rect)?,
    }
    st.rect = Some(rect);
    Ok(Body {
        mode: Some(mode_name(mode)),
        rect: Some(rect),
        ..Body::default()
    })
}

fn detach() -> Result<Body, String> {
    let mut st = state().lock().map_err(|_| "state poisoned".to_string())?;
    let attached = st.mode.is_some();
    restore(&mut st);
    Ok(Body {
        mode: Some(if attached { "detached" } else { "idle" }),
        ..Body::default()
    })
}

fn status(rect: Option<Rect>) -> Result<Body, String> {
    let mut st = state().lock().map_err(|_| "state poisoned".to_string())?;
    if let (Some(mode), Some(rect)) = (st.mode, rect) {
        let (game, host) = (st.game as HWND, st.host as HWND);
        unsafe {
            if IsWindow(game) != 0 {
                let _ = match mode {
                    Mode::Embed => place_embed(game, host, rect),
                    Mode::Follow => place_follow(game, rect),
                };
            }
        }
        st.rect = Some(rect);
    }
    Ok(Body {
        mode: Some(match st.mode {
            None => "idle",
            Some(mode) => mode_name(mode),
        }),
        game: (st.game != 0).then(|| window_info(st.game as HWND)),
        host_client: (st.host != 0).then(|| client_rect(st.host as HWND)),
        host: (st.host != 0).then(|| window_info(st.host as HWND)),
        rect: st.rect,
    })
}

fn focus() -> Result<Body, String> {
    let st = state().lock().map_err(|_| "state poisoned".to_string())?;
    if st.mode.is_none() {
        return Err("nothing is attached".into());
    }
    let (game, host) = (st.game as HWND, st.host as HWND);
    unsafe {
        if IsWindow(game) == 0 {
            return Err("the game window closed".into());
        }
        SetForegroundWindow(host);
        // A child window in another process takes the focus only while the two input queues
        // are attached; otherwise `SetFocus` silently does nothing.
        let mut pid = 0u32;
        let game_thread = GetWindowThreadProcessId(game, &mut pid);
        let mine = GetCurrentThreadId();
        if game_thread != mine {
            AttachThreadInput(mine, game_thread, TRUE);
            SetFocus(game);
            AttachThreadInput(mine, game_thread, FALSE);
        } else {
            SetFocus(game);
        }
    }
    Ok(Body {
        mode: Some("focused"),
        ..Body::default()
    })
}

/// Moves the pointer to the middle of `rect` and back, so the webview there sees a pointer
/// event. A webview cannot work out where it sits on screen by itself: inside an iframe its
/// element rectangle starts at the viewport origin, and `window.screenX` is the whole window's
/// position, so only a pointer carries both coordinates. This is what lets the extension learn
/// the editor area's true place without asking the user to wave the mouse.
fn probe(rect: Rect) -> Result<Body, String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;
    let host = find_host().ok_or_else(|| "could not find the VS Code window".to_string())?;
    let render = find_render(host)
        .ok_or_else(|| "could not find the renderer window".to_string())?;
    // Client coordinates of the point, relative to the renderer, which spans the client area.
    let mut client = POINT {
        x: rect.x + rect.w / 2,
        y: rect.y + rect.h / 2,
    };
    unsafe {
        let mut origin = POINT { x: 0, y: 0 };
        ClientToScreen(render, &mut origin);
        client.x -= origin.x;
        client.y -= origin.y;
        // `SendInput` is filtered by the input queue the caller belongs to, and a test run or a
        // service has no such queue, so the move never reaches the renderer. Posting the
        // message to the renderer itself goes straight there: the page turns it into a pointer
        // event, which is all the calibration needs.
        let lparam = ((client.y as isize) << 16) | (client.x as isize & 0xFFFF);
        for step in 0..3 {
            let x = client.x - 6 + step * 6;
            let y = client.y - 4 + step * 4;
            let lp = ((y as isize) << 16) | (x as isize & 0xFFFF);
            PostMessageW(render, WM_MOUSEMOVE, 0, lp);
            std::thread::sleep(Duration::from_millis(40));
        }
        PostMessageW(render, WM_MOUSEMOVE, 0, lparam);
    }
    Ok(Body::default())
}

/// The Chromium renderer child window: everything the page draws and receives input on.
fn find_render(host: HWND) -> Option<HWND> {
    struct Search {
        found: Option<HWND>,
    }
    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> i32 {
        let search = &mut *(lparam as *mut Search);
        let mut class = [0u16; 64];
        let len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        let name = String::from_utf16_lossy(&class[..len.max(0) as usize]);
        if name.contains("Chrome_RenderWidgetHostHWND") {
            search.found = Some(hwnd);
            return FALSE;
        }
        TRUE
    }
    let mut search = Search { found: None };
    unsafe {
        EnumChildWindows(host, Some(callback), &mut search as *mut Search as LPARAM);
    }
    search.found
}

fn mode_name(mode: Mode) -> &'static str {
    match mode {
        Mode::Embed => "embed",
        Mode::Follow => "follow",
    }
}

// -- embedding ---------------------------------------------------------------------------

/// Makes the game a child of the host and places it, returning what to undo that.
fn embed(game: HWND, host: HWND, rect: Rect) -> Result<Original, String> {
    unsafe {
        let style = GetWindowLongPtrW(game, GWL_STYLE);
        let exstyle = GetWindowLongPtrW(game, GWL_EXSTYLE);
        let parent = GetParent(game);
        let mut placement = std::mem::zeroed::<WINDOWPLACEMENT>();
        placement.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
        GetWindowPlacement(game, &mut placement);
        let original = Original {
            parent: parent as isize,
            style,
            exstyle,
            placement,
        };
        if parent == host {
            place_embed(game, host, rect)?;
            return Ok(original);
        }

        // A top-most window cannot be a well-behaved child.
        if exstyle & WS_EX_TOPMOST as isize != 0 {
            SetWindowLongPtrW(game, GWL_EXSTYLE, exstyle & !(WS_EX_TOPMOST as isize));
        }
        let child_exstyle = (exstyle & !frame_exstyle_mask()) | WS_EX_TOOLWINDOW as isize;
        let child_style = (style & !frame_style_mask()) | WS_CHILD as isize | WS_VISIBLE as isize;
        // WS_CHILD and WS_POPUP are exclusive, so POPUP leaves before CHILD arrives.
        SetWindowLongPtrW(game, GWL_STYLE, style & !(WS_POPUP as isize));
        SetWindowLongPtrW(game, GWL_EXSTYLE, child_exstyle);
        SetWindowLongPtrW(game, GWL_STYLE, child_style);

        SetParent(game, host);
        if GetParent(game) != host {
            SetWindowLongPtrW(game, GWL_STYLE, style);
            SetWindowLongPtrW(game, GWL_EXSTYLE, exstyle);
            return Err("the VS Code window refused the game as a child window".into());
        }
        if let Err(error) = place_embed(game, host, rect) {
            SetParent(game, parent);
            SetWindowLongPtrW(game, GWL_STYLE, style);
            SetWindowLongPtrW(game, GWL_EXSTYLE, exstyle);
            return Err(error);
        }
        ShowWindow(game, SW_SHOWNOACTIVATE);
        Ok(original)
    }
}

fn frame_style_mask() -> isize {
    (WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize
}

fn frame_exstyle_mask() -> isize {
    (WS_EX_APPWINDOW | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_DLGMODALFRAME | WS_EX_TOPMOST)
        as isize
}

/// Sets the window's rectangle from physical pixels, in the coordinates the window itself uses.
///
/// `SetWindowPos` takes physical pixels, and the sidecar is per-monitor DPI aware, so the
/// rectangle goes through unchanged whatever the window's own DPI awareness is. The region,
/// however, is cut in the window's own client coordinates, which are physical pixels too.
fn set_physical_rect(game: HWND, after: HWND, rect: Rect, flags: u32) -> bool {
    unsafe {
        SetWindowPos(
            game,
            after,
            rect.x,
            rect.y,
            rect.w.max(1),
            rect.h.max(1),
            flags | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        ) != 0
    }
}

fn place_embed(game: HWND, host: HWND, rect: Rect) -> Result<(), String> {
    let (x, y) = to_client(host, rect.x, rect.y)?;
    let local = Rect {
        x,
        y,
        w: rect.w,
        h: rect.h,
    };
    if !set_physical_rect(game, HWND_TOP, local, SWP_SHOWWINDOW) {
        return Err("could not move the game window into the editor area".into());
    }
    Ok(())
}

/// Moves the game onto the editor area as an independent window, returning what to undo that.
fn follow(game: HWND, rect: Rect) -> Result<Original, String> {
    unsafe {
        let style = GetWindowLongPtrW(game, GWL_STYLE);
        let exstyle = GetWindowLongPtrW(game, GWL_EXSTYLE);
        let mut placement = std::mem::zeroed::<WINDOWPLACEMENT>();
        placement.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
        GetWindowPlacement(game, &mut placement);
        let original = Original {
            parent: GetParent(game) as isize,
            style,
            exstyle,
            placement,
        };
        let popup_exstyle = (exstyle & !frame_exstyle_mask()) | WS_EX_TOOLWINDOW as isize;
        let popup_style = (style & !frame_style_mask()) | WS_POPUP as isize | WS_VISIBLE as isize;
        SetWindowLongPtrW(game, GWL_STYLE, style & !(WS_CHILD as isize));
        SetWindowLongPtrW(game, GWL_EXSTYLE, popup_exstyle);
        SetWindowLongPtrW(game, GWL_STYLE, popup_style);
        place_follow(game, rect)?;
        Ok(original)
    }
}

fn place_follow(game: HWND, rect: Rect) -> Result<(), String> {
    // Above the host, without focus: a top-most window keeps the game over the workbench's
    // render widget, which Electron raises again whenever the VS Code window is focused.
    if !set_physical_rect(game, HWND_TOPMOST, rect, SWP_SHOWWINDOW) {
        return Err("could not move the game window onto the editor area".into());
    }
    // The editor area is not the whole window: cut whatever falls outside it.
    unsafe {
        let region = CreateRectRgn(0, 0, rect.w.max(1), rect.h.max(1));
        SetWindowRgn(game, region, TRUE);
    }
    Ok(())
}

fn restore(st: &mut State) {
    let Some(original) = st.original.take() else {
        clear(st);
        return;
    };
    let game = st.game as HWND;
    unsafe {
        if IsWindow(game) == 0 {
            clear(st);
            return;
        }
        if st.mode == Some(Mode::Follow) {
            SetWindowRgn(game, std::ptr::null_mut(), TRUE);
        } else {
            SetParent(game, original.parent as HWND);
        }
        SetWindowLongPtrW(game, GWL_EXSTYLE, original.exstyle);
        SetWindowLongPtrW(game, GWL_STYLE, original.style);
        SetWindowPlacement(game, &original.placement);
        ShowWindow(game, SW_SHOW);
        SetWindowPos(
            game,
            HWND_TOP,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
    clear(st);
}

fn clear(st: &mut State) {
    st.mode = None;
    st.game = 0;
    st.host = 0;
    st.rect = None;
    st.hidden = false;
    st.lost = false;
}

fn to_client(host: HWND, x: i32, y: i32) -> Result<(i32, i32), String> {
    let mut point = POINT { x, y };
    unsafe {
        if ScreenToClient(host, &mut point) == 0 {
            return Err("could not convert the editor area to the window's coordinates".into());
        }
    }
    Ok((point.x, point.y))
}

// -- finding windows ---------------------------------------------------------------------

fn find_host() -> Option<HWND> {
    let pid = host_pid()?;
    let foreground = unsafe { GetForegroundWindow() };
    let mut best: Option<(HWND, i64, bool)> = None;
    enum_windows(|h| unsafe {
        let mut owner = 0u32;
        GetWindowThreadProcessId(h, &mut owner);
        if owner != pid || IsWindowVisible(h) == 0 {
            return;
        }
        if GetWindowLongPtrW(h, GWL_STYLE) & WS_CHILD as isize != 0 {
            return;
        }
        if !class_name(h).starts_with("Chrome_WidgetWin") || GetWindowTextLengthW(h) == 0 {
            return;
        }
        let rect = window_rect(h);
        let area = rect.w as i64 * rect.h as i64;
        let front = !foreground.is_null() && GetAncestor(foreground, GA_ROOT) == h;
        let better = match best {
            None => true,
            Some((_, best_area, best_front)) => {
                (front && !best_front) || (!best_front && area > best_area)
            }
        };
        if better {
            best = Some((h, area, front));
        }
    });
    best.map(|(h, _, _)| h)
}

fn host_pid() -> Option<u32> {
    if let Some(pid) = config().host_pid {
        return Some(pid);
    }
    // The outermost ancestor that is an editor process: the one that owns the window.
    let parents = parent_map();
    let mut pid = std::process::id();
    let mut found = None;
    for _ in 0..32 {
        let Some(&parent) = parents.get(&pid) else {
            break;
        };
        if parent == 0 || parent == pid {
            break;
        }
        if let Some(name) = exe_name(parent) {
            if config()
                .host_exe
                .iter()
                .any(|known| known.eq_ignore_ascii_case(&name))
            {
                found = Some(parent);
            }
        }
        pid = parent;
    }
    found
}

fn find_game() -> Option<HWND> {
    let wanted = config().client_exe.to_ascii_lowercase();
    let mine = std::process::id();
    let mut best: Option<(HWND, i64)> = None;
    enum_windows(|h| unsafe {
        if IsWindowVisible(h) == 0 || GetWindowLongPtrW(h, GWL_STYLE) & WS_CHILD as isize != 0 {
            return;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, &mut pid);
        if pid == 0 || pid == mine {
            return;
        }
        let Some(name) = exe_name(pid) else { return };
        if !name.to_ascii_lowercase().ends_with(&wanted) || GetWindowTextLengthW(h) == 0 {
            return;
        }
        let rect = window_rect(h);
        let area = rect.w as i64 * rect.h as i64;
        if area <= 0 {
            return;
        }
        if best.map_or(true, |(_, best_area)| area > best_area) {
            best = Some((h, area));
        }
    });
    best.map(|(h, _)| h)
}

fn window_info(h: HWND) -> WindowInfo {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, &mut pid);
        WindowInfo {
            handle: h as isize,
            pid,
            exe: exe_name(pid).unwrap_or_default(),
            title: title(h),
            rect: window_rect(h),
            minimized: IsIconic(h) != 0,
            alive: IsWindow(h) != 0,
        }
    }
}

fn window_rect(h: HWND) -> Rect {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe {
        GetWindowRect(h, &mut rect);
    }
    Rect {
        x: rect.left,
        y: rect.top,
        w: rect.right - rect.left,
        h: rect.bottom - rect.top,
    }
}

fn title(h: HWND) -> String {
    unsafe {
        let length = GetWindowTextLengthW(h);
        if length <= 0 {
            return String::new();
        }
        let mut buffer = vec![0u16; length as usize + 1];
        let written = GetWindowTextW(h, buffer.as_mut_ptr(), buffer.len() as i32);
        String::from_utf16_lossy(&buffer[..written.max(0) as usize])
    }
}

fn class_name(h: HWND) -> String {
    let mut buffer = [0u16; 128];
    unsafe {
        let written = GetClassNameW(h, buffer.as_mut_ptr(), buffer.len() as i32);
        String::from_utf16_lossy(&buffer[..written.max(0) as usize])
    }
}

fn enum_windows<F: FnMut(HWND)>(mut visit: F) {
    struct Ctx<'a> {
        visit: &'a mut dyn FnMut(HWND),
    }
    unsafe extern "system" fn callback(h: HWND, param: LPARAM) -> i32 {
        let ctx = &mut *(param as *mut Ctx);
        (ctx.visit)(h);
        TRUE
    }
    let mut ctx = Ctx { visit: &mut visit };
    unsafe {
        EnumWindows(Some(callback), &mut ctx as *mut Ctx as LPARAM);
    }
}

fn exe_name(pid: u32) -> Option<String> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if process.is_null() {
            return None;
        }
        let mut buffer = [0u16; 1024];
        let mut length = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length);
        CloseHandle(process);
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buffer[..length as usize]);
        Some(
            path.rsplit(['\\', '/'])
                .next()
                .unwrap_or(path.as_str())
                .to_string(),
        )
    }
}

fn parent_map() -> HashMap<u32, u32> {
    let mut parents = HashMap::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot.is_null() {
            return parents;
        }
        let mut entry = std::mem::zeroed::<PROCESSENTRY32W>();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    parents
}

#[allow(dead_code)]
fn monitor_rect(h: HWND) -> Rect {
    unsafe {
        let monitor = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
        let mut info = std::mem::zeroed::<MONITORINFO>();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return window_rect(h);
        }
        Rect {
            x: info.rcMonitor.left,
            y: info.rcMonitor.top,
            w: info.rcMonitor.right - info.rcMonitor.left,
            h: info.rcMonitor.bottom - info.rcMonitor.top,
        }
    }
}

#[allow(dead_code)]
fn client_rect(h: HWND) -> Rect {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe {
        GetClientRect(h, &mut rect);
        let mut origin = POINT { x: 0, y: 0 };
        ClientToScreen(h, &mut origin);
        Rect {
            x: origin.x,
            y: origin.y,
            w: rect.right - rect.left,
            h: rect.bottom - rect.top,
        }
    }
}
