//! Observe global Linux input events.
//! - On X11: uses XInput2 raw events on an independent X11 connection.
//! - On Wayland: uses non-blocking reads on `/dev/input/event*` (evdev) when the
//!   current user has read permission (e.g., member of the `input` group), and
//!   falls back gracefully to in-window input otherwise.
//!
//! No device grabs, text decoding, or root privileges are used.

use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use x11_dl::{xinput2, xlib};

use super::{MouseButton, PetAction};
use crate::desktop::Desktop;

const EVENT_INTERVAL: Duration = Duration::from_millis(8);
const MOUSE_INTERVAL: Duration = Duration::from_millis(16);
const RESCAN_INTERVAL: Duration = Duration::from_secs(2);
const O_NONBLOCK_FLAG: i32 = 0o4000;
const TOUCHPAD_DELTA_SCALE: f64 = 0.25;
const TOUCHPAD_DELTA_CLAMP: f64 = 40.0;

const EV_SYN: u16 = 0x00;
const EV_KEY: u16 = 0x01;
const EV_REL: u16 = 0x02;
const EV_ABS: u16 = 0x03;

const REL_X: u16 = 0x00;
const REL_Y: u16 = 0x01;
const REL_HWHEEL: u16 = 0x06;
const REL_WHEEL: u16 = 0x08;
const REL_WHEEL_HI_RES: u16 = 0x0b;

const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;
const ABS_MT_POSITION_X: u16 = 0x35;
const ABS_MT_POSITION_Y: u16 = 0x36;
const ABS_MT_TRACKING_ID: u16 = 0x39;

const BTN_LEFT: u16 = 0x110;
const BTN_RIGHT: u16 = 0x111;
const BTN_MIDDLE: u16 = 0x112;
const BTN_TOUCH: u16 = 0x14a;

const EVENT_TIME_BYTES: usize = std::mem::size_of::<isize>() * 2;
const EVENT_SIZE: usize = EVENT_TIME_BYTES + 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InputStatus {
    Running,
    WaylandEvdev,
    Wayland,
    Unavailable,
}

pub fn is_wayland() -> bool {
    session_is_wayland(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty()),
    )
}

fn session_is_wayland(session: Option<&str>, wayland_display: bool) -> bool {
    session == Some("wayland") || (session != Some("x11") && wayland_display)
}

pub struct PetInput {
    stop: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
    status: InputStatus,
}

impl PetInput {
    pub fn start(app: AppHandle) -> Self {
        let mut input = Self {
            stop: Arc::new(AtomicBool::new(false)),
            worker: Mutex::new(None),
            status: InputStatus::Unavailable,
        };
        let stop = input.stop.clone();
        if is_wayland() {
            let (ready, started) = mpsc::sync_channel(1);
            match thread::Builder::new().name("pet-input-evdev".into()).spawn(move || {
                let mut connection = match EvdevConnection::open() {
                    Ok(connection) => connection,
                    Err(error) => {
                        eprintln!("Wayland evdev input unavailable ({error}); using in-window input");
                        let _ = ready.send(false);
                        return;
                    }
                };
                let _ = ready.send(true);
                connection.run(&app, &stop);
            }) {
                Ok(worker) => {
                    if started.recv().unwrap_or(false) {
                        input.status = InputStatus::WaylandEvdev;
                        *input.worker.lock().unwrap() = Some(worker);
                    } else {
                        let _ = worker.join();
                        input.status = InputStatus::Wayland;
                    }
                }
                Err(error) => {
                    eprintln!("failed to create Wayland evdev input thread: {error}");
                    input.status = InputStatus::Wayland;
                }
            }
            return input;
        }
        let (ready, started) = mpsc::sync_channel(1);
        match thread::Builder::new().name("pet-input-x11".into()).spawn(move || {
            let connection = match XInputConnection::open() {
                Ok(connection) => connection,
                Err(error) => {
                    eprintln!("failed to start Linux background input: {error}");
                    let _ = ready.send(false);
                    return;
                }
            };
            let _ = ready.send(true);
            connection.run(&app, &stop);
        }) {
            Ok(worker) => {
                if started.recv().unwrap_or(false) {
                    input.status = InputStatus::Running;
                }
                *input.worker.lock().unwrap() = Some(worker);
            }
            Err(error) => eprintln!("failed to create Linux input thread: {error}"),
        }
        input
    }

    pub fn status(&self) -> InputStatus {
        self.status
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
    }
}

impl Drop for PetInput {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Default)]
struct TouchpadState {
    use_multitouch: bool,
    last_x: Option<i32>,
    last_y: Option<i32>,
    pending_x: Option<i32>,
    pending_y: Option<i32>,
}

impl TouchpadState {
    fn new(use_multitouch: bool) -> Self {
        Self {
            use_multitouch,
            ..Self::default()
        }
    }

    fn reset(&mut self) {
        self.last_x = None;
        self.last_y = None;
        self.pending_x = None;
        self.pending_y = None;
    }

    fn handle_abs(&mut self, code: u16, value: i32) {
        if code == ABS_MT_TRACKING_ID && value < 0 {
            self.reset();
            return;
        }
        let is_x = if self.use_multitouch {
            code == ABS_MT_POSITION_X
        } else {
            code == ABS_X
        };
        let is_y = if self.use_multitouch {
            code == ABS_MT_POSITION_Y
        } else {
            code == ABS_Y
        };
        if is_x {
            self.pending_x = Some(value);
        } else if is_y {
            self.pending_y = Some(value);
        }
    }

    fn flush_sync(&mut self) -> Option<(f64, f64)> {
        let mut dx = 0.0;
        let mut dy = 0.0;
        let mut moved = false;

        if let Some(x) = self.pending_x.take() {
            if let Some(prev) = self.last_x {
                let delta = (f64::from(x - prev) * TOUCHPAD_DELTA_SCALE)
                    .clamp(-TOUCHPAD_DELTA_CLAMP, TOUCHPAD_DELTA_CLAMP);
                if delta.abs() > f64::EPSILON {
                    dx = delta;
                    moved = true;
                }
            }
            self.last_x = Some(x);
        }
        if let Some(y) = self.pending_y.take() {
            if let Some(prev) = self.last_y {
                let delta = (f64::from(y - prev) * TOUCHPAD_DELTA_SCALE)
                    .clamp(-TOUCHPAD_DELTA_CLAMP, TOUCHPAD_DELTA_CLAMP);
                if delta.abs() > f64::EPSILON {
                    dy = delta;
                    moved = true;
                }
            }
            self.last_y = Some(y);
        }

        moved.then_some((dx, dy))
    }
}

struct EvdevDevice {
    name: String,
    file: File,
    touchpad: Option<TouchpadState>,
}

struct EvdevConnection {
    devices: Vec<EvdevDevice>,
    known_names: HashSet<String>,
    last_scan: Instant,
}

impl EvdevConnection {
    fn open() -> Result<Self, String> {
        let mut connection = Self {
            devices: Vec::new(),
            known_names: HashSet::new(),
            last_scan: Instant::now(),
        };
        let denied = connection.scan_devices(Path::new("/sys/class/input"), Path::new("/dev/input"));
        if connection.devices.is_empty() {
            if denied {
                return Err("permission denied reading /dev/input/event*; add user to `input` group".into());
            }
            return Err("no readable keyboard or pointer evdev devices found".into());
        }
        Ok(connection)
    }

    fn scan_devices(&mut self, sysfs_dir: &Path, dev_dir: &Path) -> bool {
        let mut permission_denied = false;
        let Ok(entries) = fs::read_dir(sysfs_dir) else {
            return false;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if !name.starts_with("event") || self.known_names.contains(name) {
                continue;
            }
            let Some(kind) = classify_sysfs_device(&entry.path()) else {
                continue;
            };
            let dev_path = dev_dir.join(name);
            match OpenOptions::new()
                .read(true)
                .custom_flags(O_NONBLOCK_FLAG)
                .open(&dev_path)
            {
                Ok(file) => {
                    let touchpad = match kind {
                        EvdevKind::Touchpad { multitouch } => Some(TouchpadState::new(multitouch)),
                        EvdevKind::KeyboardOrMouse => None,
                    };
                    self.known_names.insert(name.to_string());
                    self.devices.push(EvdevDevice {
                        name: name.to_string(),
                        file,
                        touchpad,
                    });
                }
                Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                    permission_denied = true;
                }
                Err(_) => {}
            }
        }
        permission_denied
    }

    fn run(&mut self, app: &AppHandle, stop: &AtomicBool) {
        let desktop = app.state::<Desktop>();
        let mut mouse = (0.0, 0.0);
        let mut mouse_activity = false;
        let mut last_mouse = Instant::now();
        let mut enabled = desktop.input_enabled();
        let mut buf = [0u8; EVENT_SIZE * 64];

        while !stop.load(Ordering::Relaxed) {
            let next_enabled = desktop.input_enabled();
            if next_enabled != enabled {
                enabled = next_enabled;
                mouse = (0.0, 0.0);
                mouse_activity = false;
                for device in &mut self.devices {
                    if let Some(tp) = &mut device.touchpad {
                        tp.reset();
                    }
                }
                PetAction::Reset.emit(app);
            }

            if self.last_scan.elapsed() >= RESCAN_INTERVAL {
                self.scan_devices(Path::new("/sys/class/input"), Path::new("/dev/input"));
                self.last_scan = Instant::now();
            }

            let mut disconnected = Vec::new();
            for (index, device) in self.devices.iter_mut().enumerate() {
                // Bound reads per tick so rapid movement never starves shutdown or rescanning.
                for _ in 0..8 {
                    match device.file.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let valid_bytes = n - (n % EVENT_SIZE);
                            for chunk in buf[..valid_bytes].chunks_exact(EVENT_SIZE) {
                                let Some((kind, code, value)) = parse_input_event(chunk) else {
                                    continue;
                                };
                                if !enabled {
                                    if kind == EV_KEY && code == BTN_TOUCH && value == 0 {
                                        if let Some(tp) = &mut device.touchpad {
                                            tp.reset();
                                        }
                                    }
                                    continue;
                                }
                                match kind {
                                    EV_KEY => {
                                        if code == BTN_TOUCH && value == 0 {
                                            if let Some(tp) = &mut device.touchpad {
                                                tp.reset();
                                            }
                                            continue;
                                        }
                                        // value == 2 is kernel auto-repeat; keep matching X11's XIKeyRepeat skip.
                                        if value == 2 {
                                            continue;
                                        }
                                        let down = value != 0;
                                        if let Some(button) = evdev_mouse_button(code) {
                                            mouse_activity |= down;
                                            PetAction::MouseButton { button, down }.emit(app);
                                        } else if let Some(key) = evdev_key_code(code) {
                                            PetAction::Key {
                                                code: key.into(),
                                                down,
                                            }
                                            .emit(app);
                                        } else if down && code != BTN_TOUCH && code < 0x140 {
                                            PetAction::Activity.emit(app);
                                        }
                                    }
                                    EV_REL => match code {
                                        REL_X => {
                                            mouse.0 += f64::from(value);
                                            mouse_activity = true;
                                        }
                                        REL_Y => {
                                            mouse.1 += f64::from(value);
                                            mouse_activity = true;
                                        }
                                        REL_WHEEL | REL_HWHEEL | REL_WHEEL_HI_RES => {
                                            mouse_activity = true;
                                        }
                                        _ => {}
                                    },
                                    EV_ABS => {
                                        if let Some(tp) = &mut device.touchpad {
                                            tp.handle_abs(code, value);
                                        }
                                    }
                                    EV_SYN => {
                                        if let Some(tp) = &mut device.touchpad {
                                            if let Some((dx, dy)) = tp.flush_sync() {
                                                mouse.0 += dx;
                                                mouse.1 += dy;
                                                mouse_activity = true;
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            if n < buf.len() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                        Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => {
                            disconnected.push(index);
                            break;
                        }
                    }
                }
            }

            for index in disconnected.into_iter().rev() {
                let removed = self.devices.swap_remove(index);
                self.known_names.remove(&removed.name);
            }

            if enabled && mouse_activity && last_mouse.elapsed() >= MOUSE_INTERVAL {
                PetAction::Mouse {
                    dx: mouse.0,
                    dy: mouse.1,
                }
                .emit(app);
                mouse = (0.0, 0.0);
                mouse_activity = false;
                last_mouse = Instant::now();
            }
            thread::sleep(EVENT_INTERVAL);
        }
        PetAction::Reset.emit(app);
    }
}

enum EvdevKind {
    KeyboardOrMouse,
    Touchpad { multitouch: bool },
}

fn classify_sysfs_device(sysfs_event_dir: &Path) -> Option<EvdevKind> {
    let caps_dir = sysfs_event_dir.join("device/capabilities");
    let ev = fs::read_to_string(caps_dir.join("ev")).ok()?;
    let key = fs::read_to_string(caps_dir.join("key")).unwrap_or_default();
    let rel = fs::read_to_string(caps_dir.join("rel")).unwrap_or_default();
    let abs = fs::read_to_string(caps_dir.join("abs")).unwrap_or_default();

    let is_keyboard = has_capability_bit(&ev, usize::from(EV_KEY))
        && (has_capability_bit(&key, 30) || has_capability_bit(&key, 57) || has_capability_bit(&key, 28));
    let is_mouse = has_capability_bit(&ev, usize::from(EV_REL))
        && (has_capability_bit(&rel, usize::from(REL_X))
            || has_capability_bit(&rel, usize::from(REL_Y))
            || has_capability_bit(&rel, usize::from(REL_WHEEL)));
    if is_keyboard || is_mouse {
        return Some(EvdevKind::KeyboardOrMouse);
    }

    let is_touchpad = has_capability_bit(&ev, usize::from(EV_ABS))
        && (has_capability_bit(&key, usize::from(BTN_TOUCH))
            || has_capability_bit(&key, usize::from(BTN_LEFT)))
        && (has_capability_bit(&abs, usize::from(ABS_MT_POSITION_X))
            || has_capability_bit(&abs, usize::from(ABS_X)));
    if is_touchpad {
        return Some(EvdevKind::Touchpad {
            multitouch: has_capability_bit(&abs, usize::from(ABS_MT_POSITION_X))
                && has_capability_bit(&abs, usize::from(ABS_MT_POSITION_Y)),
        });
    }
    None
}

fn has_capability_bit(sysfs_hex_words: &str, bit: usize) -> bool {
    let word_bits = usize::BITS as usize;
    let target_word = bit / word_bits;
    let target_bit = bit % word_bits;
    sysfs_hex_words
        .split_whitespace()
        .rev()
        .nth(target_word)
        .and_then(|word| usize::from_str_radix(word, 16).ok())
        .is_some_and(|value| (value >> target_bit) & 1 != 0)
}

fn parse_input_event(bytes: &[u8]) -> Option<(u16, u16, i32)> {
    if bytes.len() < EVENT_SIZE {
        return None;
    }
    let kind = u16::from_ne_bytes([bytes[EVENT_TIME_BYTES], bytes[EVENT_TIME_BYTES + 1]]);
    let code = u16::from_ne_bytes([bytes[EVENT_TIME_BYTES + 2], bytes[EVENT_TIME_BYTES + 3]]);
    let value = i32::from_ne_bytes([
        bytes[EVENT_TIME_BYTES + 4],
        bytes[EVENT_TIME_BYTES + 5],
        bytes[EVENT_TIME_BYTES + 6],
        bytes[EVENT_TIME_BYTES + 7],
    ]);
    Some((kind, code, value))
}

struct XInputConnection {
    xlib: xlib::Xlib,
    // Keep libXi loaded for the lifetime of the connection.
    xi: xinput2::XInput2,
    display: *mut xlib::Display,
    opcode: i32,
}

impl XInputConnection {
    fn open() -> Result<Self, String> {
        let xlib = xlib::Xlib::open().map_err(|error| error.to_string())?;
        let xi = xinput2::XInput2::open().map_err(|error| error.to_string())?;
        // This display is opened, used, and closed on this worker only; no Xlib
        // pointer is shared with GTK or another thread.
        let display = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
        if display.is_null() {
            return Err("cannot open DISPLAY; use an Ubuntu on Xorg session".into());
        }
        let mut connection = Self { xlib, xi, display, opcode: 0 };
        let (mut event, mut error, mut major, mut minor) = (0, 0, 2, 1);
        let available = unsafe {
            (connection.xlib.XQueryExtension)(
                display,
                c"XInputExtension".as_ptr(),
                &mut connection.opcode,
                &mut event,
                &mut error,
            ) != 0
                && (connection.xi.XIQueryVersion)(display, &mut major, &mut minor) == 0
                && (major, minor) >= (2, 1)
        };
        if !available {
            return Err("XInput 2.1 is unavailable".into());
        }
        let mut mask = [0u8; 4];
        for event in [
            xinput2::XI_RawKeyPress,
            xinput2::XI_RawKeyRelease,
            xinput2::XI_RawButtonPress,
            xinput2::XI_RawButtonRelease,
            xinput2::XI_RawMotion,
        ] {
            xinput2::XISetMask(&mut mask, event);
        }
        let mut selection = xinput2::XIEventMask {
            deviceid: xinput2::XIAllMasterDevices,
            mask_len: mask.len() as i32,
            mask: mask.as_mut_ptr(),
        };
        let selected = unsafe {
            let root = (connection.xlib.XDefaultRootWindow)(display);
            let result = (connection.xi.XISelectEvents)(display, root, &mut selection, 1);
            (connection.xlib.XSync)(display, 0);
            result == 0
        };
        if !selected {
            return Err("cannot subscribe to XInput raw events".into());
        }
        Ok(connection)
    }

    fn run(&self, app: &AppHandle, stop: &AtomicBool) {
        let desktop = app.state::<Desktop>();
        let mut mouse = (0.0, 0.0);
        let mut mouse_activity = false;
        let mut last_mouse = Instant::now();
        let mut enabled = desktop.input_enabled();
        while !stop.load(Ordering::Relaxed) {
            let next_enabled = desktop.input_enabled();
            if next_enabled != enabled {
                enabled = next_enabled;
                mouse = (0.0, 0.0);
                mouse_activity = false;
                PetAction::Reset.emit(app);
            }
            // XPending buffers actual events, so short key presses are retained
            // between wakeups. Bound the batch to keep shutdown responsive.
            for _ in 0..256 {
                if unsafe { (self.xlib.XPending)(self.display) } == 0 {
                    break;
                }
                let mut event: xlib::XEvent = unsafe { std::mem::zeroed() };
                unsafe { (self.xlib.XNextEvent)(self.display, &mut event) };
                if event.get_type() != xlib::GenericEvent {
                    continue;
                }
                // Cookie data remains valid until XFreeEventData below.
                unsafe {
                    let cookie = &mut event.generic_event_cookie;
                    if cookie.extension != self.opcode
                        || (self.xlib.XGetEventData)(self.display, cookie) == 0
                    {
                        continue;
                    }
                    if enabled && !cookie.data.is_null() {
                        let raw = &*cookie.data.cast::<xinput2::XIRawEvent>();
                        match cookie.evtype {
                            xinput2::XI_RawKeyPress | xinput2::XI_RawKeyRelease => {
                                let down = cookie.evtype == xinput2::XI_RawKeyPress;
                                if !down || raw.flags & xinput2::XIKeyRepeat == 0 {
                                    if let Some(code) = key_code(raw.detail) {
                                        PetAction::Key { code: code.into(), down }.emit(app);
                                    } else if down {
                                        PetAction::Activity.emit(app);
                                    }
                                }
                            }
                            xinput2::XI_RawMotion => {
                                let (dx, dy) = raw_motion(raw);
                                mouse.0 += dx;
                                mouse.1 += dy;
                                // Smooth scrolling can use valuators beyond X/Y.
                                mouse_activity = true;
                            }
                            xinput2::XI_RawButtonPress => {
                                mouse_activity = true;
                                if let Some(button) = mouse_button(raw.detail) {
                                    PetAction::MouseButton { button, down: true }.emit(app);
                                }
                            }
                            xinput2::XI_RawButtonRelease => {
                                if let Some(button) = mouse_button(raw.detail) {
                                    PetAction::MouseButton { button, down: false }.emit(app);
                                } else {
                                    PetAction::Activity.emit(app);
                                }
                            }
                            _ => {}
                        }
                    }
                    (self.xlib.XFreeEventData)(self.display, cookie);
                }
            }
            if enabled && mouse_activity && last_mouse.elapsed() >= MOUSE_INTERVAL {
                PetAction::Mouse { dx: mouse.0, dy: mouse.1 }.emit(app);
                mouse = (0.0, 0.0);
                mouse_activity = false;
                last_mouse = Instant::now();
            }
            thread::sleep(EVENT_INTERVAL);
        }
        PetAction::Reset.emit(app);
    }
}

impl Drop for XInputConnection {
    fn drop(&mut self) {
        unsafe { (self.xlib.XCloseDisplay)(self.display) };
    }
}

// XInput packs values only for set bits. Y can be the first value when X is
// absent; scroll-only devices may supply neither axis.
unsafe fn raw_motion(raw: &xinput2::XIRawEvent) -> (f64, f64) {
    if raw.valuators.mask_len <= 0 || raw.valuators.mask.is_null() || raw.raw_values.is_null() {
        return (0.0, 0.0);
    }
    let mask = unsafe { *raw.valuators.mask };
    let x = if mask & 1 != 0 { unsafe { *raw.raw_values } } else { 0.0 };
    let y = if mask & 2 != 0 {
        unsafe { *raw.raw_values.add(usize::from(mask & 1 != 0)) }
    } else { 0.0 };
    (x, y)
}

fn mouse_button(detail: i32) -> Option<MouseButton> {
    match detail {
        1 => Some(MouseButton::Left),
        2 => Some(MouseButton::Middle),
        3 => Some(MouseButton::Right),
        _ => None,
    }
}

fn evdev_mouse_button(code: u16) -> Option<MouseButton> {
    match code {
        BTN_LEFT => Some(MouseButton::Left),
        BTN_RIGHT => Some(MouseButton::Right),
        BTN_MIDDLE => Some(MouseButton::Middle),
        _ => None,
    }
}

// Ubuntu's Xorg evdev/libinput keycodes are Linux input codes plus eight.
// Physical positions match DOM KeyboardEvent.code regardless of text layout.
fn key_code(xcode: i32) -> Option<&'static str> {
    xcode
        .checked_sub(8)
        .and_then(|code| u16::try_from(code).ok())
        .and_then(evdev_key_code)
}

fn evdev_key_code(code: u16) -> Option<&'static str> {
    Some(match code {
        1 => "Escape",
        2 => "Digit1", 3 => "Digit2", 4 => "Digit3", 5 => "Digit4", 6 => "Digit5",
        7 => "Digit6", 8 => "Digit7", 9 => "Digit8", 10 => "Digit9", 11 => "Digit0",
        12 => "Minus", 13 => "Equal", 14 => "Backspace", 15 => "Tab",
        16 => "KeyQ", 17 => "KeyW", 18 => "KeyE", 19 => "KeyR", 20 => "KeyT",
        21 => "KeyY", 22 => "KeyU", 23 => "KeyI", 24 => "KeyO", 25 => "KeyP",
        26 => "BracketLeft", 27 => "BracketRight", 28 => "Enter", 29 => "ControlLeft",
        30 => "KeyA", 31 => "KeyS", 32 => "KeyD", 33 => "KeyF", 34 => "KeyG",
        35 => "KeyH", 36 => "KeyJ", 37 => "KeyK", 38 => "KeyL",
        39 => "Semicolon", 40 => "Quote", 41 => "Backquote", 42 => "ShiftLeft",
        43 => "Backslash", 44 => "KeyZ", 45 => "KeyX", 46 => "KeyC", 47 => "KeyV",
        48 => "KeyB", 49 => "KeyN", 50 => "KeyM", 51 => "Comma", 52 => "Period",
        53 => "Slash", 54 => "ShiftRight", 55 => "NumpadMultiply", 56 => "AltLeft",
        57 => "Space", 58 => "CapsLock",
        59 => "F1", 60 => "F2", 61 => "F3", 62 => "F4", 63 => "F5",
        64 => "F6", 65 => "F7", 66 => "F8", 67 => "F9", 68 => "F10",
        69 => "NumLock", 70 => "ScrollLock",
        71 => "Numpad7", 72 => "Numpad8", 73 => "Numpad9", 74 => "NumpadSubtract",
        75 => "Numpad4", 76 => "Numpad5", 77 => "Numpad6", 78 => "NumpadAdd",
        79 => "Numpad1", 80 => "Numpad2", 81 => "Numpad3",
        82 => "Numpad0", 83 => "NumpadDecimal",
        87 => "F11", 88 => "F12",
        96 => "NumpadEnter", 97 => "ControlRight", 98 => "NumpadDivide",
        99 => "PrintScreen", 100 => "AltRight",
        102 => "Home", 103 => "ArrowUp", 104 => "PageUp",
        105 => "ArrowLeft", 106 => "ArrowRight",
        107 => "End", 108 => "ArrowDown", 109 => "PageDown",
        110 => "Insert", 111 => "Delete",
        113 => "AudioVolumeMute", 114 => "AudioVolumeDown", 115 => "AudioVolumeUp",
        119 => "Pause",
        125 => "MetaLeft", 126 => "MetaRight", 127 => "ContextMenu",
        140 => "LaunchApp2",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wayland_does_not_masquerade_as_global_x11_input() {
        assert!(session_is_wayland(Some("wayland"), false));
        assert!(session_is_wayland(None, true));
        assert!(!session_is_wayland(Some("x11"), true));
        assert!(!session_is_wayland(None, false));
    }

    #[test]
    fn maps_physical_keys_and_modifier_sides() {
        assert_eq!(key_code(38), Some("KeyA"));
        assert_eq!(key_code(24), Some("KeyQ"));
        assert_eq!(key_code(50), Some("ShiftLeft"));
        assert_eq!(key_code(62), Some("ShiftRight"));
        assert_eq!(key_code(105), Some("ControlRight"));
        assert_eq!(key_code(113), Some("ArrowLeft"));
        assert_eq!(key_code(67), Some("F1"));
        assert_eq!(key_code(96), Some("F12"));
        assert_eq!(key_code(90), Some("Numpad0"));
        assert_eq!(evdev_key_code(30), Some("KeyA"));
        assert_eq!(evdev_key_code(57), Some("Space"));
        assert_eq!(evdev_key_code(127), Some("ContextMenu"));
        assert_eq!(key_code(0), None);
        assert_eq!(key_code(i32::MIN), None);
        assert_eq!(key_code(255), None);
    }

    #[test]
    fn parses_sysfs_capability_bitmaps() {
        assert!(has_capability_bit("120013", usize::from(EV_KEY)));
        assert!(!has_capability_bit("120013", usize::from(EV_REL)));
        assert!(has_capability_bit("e520 10000 0 0 0 0", usize::from(BTN_LEFT)));
        assert!(has_capability_bit("e520 10000 0 0 0 0", usize::from(BTN_TOUCH)));
        assert!(!has_capability_bit("10000000000000 0", 30));
    }

    #[test]
    fn parses_evdev_binary_input_event() {
        let mut bytes = vec![0u8; EVENT_SIZE];
        bytes[EVENT_TIME_BYTES..EVENT_TIME_BYTES + 2].copy_from_slice(&EV_KEY.to_ne_bytes());
        bytes[EVENT_TIME_BYTES + 2..EVENT_TIME_BYTES + 4].copy_from_slice(&30u16.to_ne_bytes());
        bytes[EVENT_TIME_BYTES + 4..EVENT_TIME_BYTES + 8].copy_from_slice(&1i32.to_ne_bytes());
        assert_eq!(parse_input_event(&bytes), Some((EV_KEY, 30, 1)));
        assert_eq!(parse_input_event(&bytes[..4]), None);
    }

    #[test]
    fn smooths_touchpad_deltas_and_avoids_jump_after_lift() {
        let mut tp = TouchpadState::new(true);
        tp.handle_abs(ABS_MT_POSITION_X, 100);
        tp.handle_abs(ABS_MT_POSITION_Y, 200);
        assert_eq!(tp.flush_sync(), None);

        tp.handle_abs(ABS_MT_POSITION_X, 120);
        tp.handle_abs(ABS_MT_POSITION_Y, 208);
        assert_eq!(tp.flush_sync(), Some((5.0, 2.0)));

        tp.reset();
        tp.handle_abs(ABS_MT_POSITION_X, 900);
        tp.handle_abs(ABS_MT_POSITION_Y, 900);
        assert_eq!(tp.flush_sync(), None);
    }

    #[test]
    fn decodes_sparse_motion_valuators() {
        let mut values = [2.5, -4.0];
        for (mut mask, expected) in [
            (0b11, (2.5, -4.0)),
            (0b10, (0.0, 2.5)),
            (0b01, (2.5, 0.0)),
            (0b100, (0.0, 0.0)),
        ] {
            let mut raw = xinput2::XIRawEvent::default();
            raw.valuators.mask_len = 1;
            raw.valuators.mask = &mut mask;
            raw.raw_values = values.as_mut_ptr();
            assert_eq!(unsafe { raw_motion(&raw) }, expected);
        }
        assert_eq!(unsafe { raw_motion(&xinput2::XIRawEvent::default()) }, (0.0, 0.0));
    }

    #[test]
    #[ignore = "requires an isolated X11 display; run under xvfb-run"]
    fn receives_raw_keys_on_x11() {
        let connection = XInputConnection::open().expect("XInput 2.1 on DISPLAY");
        let injected = std::process::Command::new("xdotool")
            .args(["key", "--delay", "20", "a"])
            .status()
            .expect("xdotool installed for isolated input test");
        assert!(injected.success());
        let deadline = Instant::now() + Duration::from_secs(2);
        let (mut pressed, mut released) = (false, false);
        while Instant::now() < deadline && !(pressed && released) {
            unsafe {
                if (connection.xlib.XPending)(connection.display) == 0 {
                    thread::sleep(EVENT_INTERVAL);
                    continue;
                }
                let mut event: xlib::XEvent = std::mem::zeroed();
                (connection.xlib.XNextEvent)(connection.display, &mut event);
                if event.get_type() != xlib::GenericEvent {
                    continue;
                }
                let cookie = &mut event.generic_event_cookie;
                if cookie.extension != connection.opcode
                    || (connection.xlib.XGetEventData)(connection.display, cookie) == 0
                {
                    continue;
                }
                if !cookie.data.is_null()
                    && matches!(cookie.evtype, xinput2::XI_RawKeyPress | xinput2::XI_RawKeyRelease)
                {
                    let raw = &*cookie.data.cast::<xinput2::XIRawEvent>();
                    if key_code(raw.detail) == Some("KeyA") {
                        pressed |= cookie.evtype == xinput2::XI_RawKeyPress;
                        released |= cookie.evtype == xinput2::XI_RawKeyRelease;
                    }
                }
                (connection.xlib.XFreeEventData)(connection.display, cookie);
            }
        }
        assert!(pressed && released, "did not receive both raw key transitions");
    }
}
