#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

mod ai;
mod character_packs;
mod desktop;
#[cfg(target_os = "linux")]
mod linux_presentation;
#[cfg(target_os = "macos")]
mod dock_menu;
#[cfg(windows)]
mod game_mode;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
mod music;
#[cfg(windows)]
mod windows_autostart;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
mod pet_input;
mod updater;

fn main() {
    #[cfg(target_os = "linux")]
    {
        // Wayland's xdg-shell has no client-side always-on-top or screen positioning
        // protocol, and GNOME Mutter does not implement wlr-layer-shell. Defaulting
        // GTK to XWayland when DISPLAY is available enables _NET_WM_STATE_ABOVE
        // and position restore while PetInput still uses evdev for global input.
        let wayland_session = pet_input::linux::is_wayland();
        if linux_presentation::should_use_xwayland_gtk(wayland_session) {
            std::env::set_var("GDK_BACKEND", "x11");
        }
        // Virtual GPUs can corrupt paths and controls with Skia's GPU rasterizer.
        if linux_presentation::should_use_cpu_rendering()
            && std::env::var_os("WEBKIT_SKIA_ENABLE_CPU_RENDERING").is_none()
        {
            std::env::set_var("WEBKIT_SKIA_ENABLE_CPU_RENDERING", "1");
        }
        // X11 presents frames through GTK/Cairo. Select this mode before any WebView
        // is created, as changing the compositing policy mid-load can kill WebKit.
        if !wayland_session && std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }

    #[cfg(windows)]
    {
        let panic_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            game_mode::log_startup("panic", info);
            game_mode::request_startup_retry();
            panic_hook(info);
        }));
        if let Err(error) = game_mode::prepare_startup() {
            game_mode::fail_startup("prepare game mode", &error);
        }
        game_mode::log_startup("Tauri build", "begin");
    }

    let builder = tauri::Builder::default()
        .manage(ai::Monitor::default())
        .manage(updater::UpdaterManager::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            desktop::focus_existing(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        None,
    ));
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    let builder = builder.manage(music::MusicMonitor::default());
    // Showing the pet must not move typing away from the active editor.
    // The settings and menu windows can still explicitly request focus.
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(false);
    #[cfg(windows)]
    let builder = builder.device_event_filter(tauri::DeviceEventFilter::Always);

    let build = builder
        .setup(|app| {
            #[cfg(windows)]
            game_mode::log_startup("desktop setup", "begin");
            let result = desktop::setup(app);
            #[cfg(windows)]
            {
                if let Err(error) = &result {
                    game_mode::fail_startup("desktop setup", error.as_ref());
                }
                game_mode::finish_startup();
                game_mode::log_startup("desktop setup", "ok");
            }
            result
        })
        .invoke_handler(tauri::generate_handler![
            ai::ai_status,
            ai::set_ai_preferences,
            ai::clear_ai_sessions,
            desktop::get_pet_settings,
            desktop::set_pet_preference,
            desktop::request_character_selection,
            desktop::set_character_selection,
            desktop::confirm_pet_exit,
            desktop::pick_character_pack_file,
            desktop::list_character_packs,
            desktop::install_character_pack,
            desktop::uninstall_character_pack,
            desktop::load_character_pack,
            desktop::set_autostart,
            desktop::open_pet_settings,
            desktop::open_pet_menu,
            desktop::start_pet_dragging,
            desktop::enter_rest_reminder_window,
            desktop::leave_rest_reminder_window,
            desktop::set_rest_status,
            desktop::get_rest_status,
            updater::check_for_updates,
            updater::get_update_state,
            updater::install_pending_update,
            updater::dismiss_update,
            updater::ignore_current_update_version,
            #[cfg(target_os = "linux")]
            linux_presentation::present_pet_frame,
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            music::set_music_monitor,
            #[cfg(windows)]
            game_mode::restart_in_game_mode,
            #[cfg(any(windows, target_os = "macos"))]
            desktop::pet_menu_state,
            #[cfg(any(windows, target_os = "macos"))]
            desktop::fit_pet_menu,
            #[cfg(any(windows, target_os = "macos"))]
            desktop::close_pet_menu,
            #[cfg(target_os = "macos")]
            desktop::set_macos_input,
        ])
        .on_window_event(|window, event| {
            #[cfg(any(windows, target_os = "macos"))]
            if window.label() == "pet-menu" {
                match event {
                    tauri::WindowEvent::Focused(true) => {
                        desktop::note_pet_menu_focus(window.app_handle());
                    }
                    tauri::WindowEvent::Focused(false) => {
                        if desktop::should_destroy_pet_menu_on_blur(window.app_handle()) {
                            let app = window.app_handle().clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                desktop::destroy_pet_menu(&app);
                            });
                        }
                    }
                    _ => {}
                }
            }
            if window.label() == "main" {
                match event {
                    #[cfg(target_os = "macos")]
                    tauri::WindowEvent::ScaleFactorChanged { .. } => {
                        // A backing-scale change need not include a move in screen points.
                        if let Ok(at) = window.outer_position() {
                            desktop::remember_position(window.app_handle(), at);
                        }
                    }
                    tauri::WindowEvent::Moved(position) => {
                        desktop::remember_position(window.app_handle(), *position);
                    }
                    tauri::WindowEvent::CloseRequested { .. } => window.app_handle().exit(0),
                    _ => {}
                }
            }
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            if window.label() == "settings" {
                match event {
                    tauri::WindowEvent::Focused(focused) => {
                        desktop::set_settings_focus(window.app_handle(), *focused);
                    }
                    tauri::WindowEvent::Destroyed => {
                        desktop::set_settings_focus(window.app_handle(), false);
                    }
                    _ => {}
                }
            }
            if window.label() == "update" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        if updater::is_busy(window.app_handle()) {
                            api.prevent_close();
                        }
                    }
                    tauri::WindowEvent::Destroyed => {
                        updater::on_update_window_destroyed(window.app_handle());
                    }
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!());
    #[cfg(windows)]
    let app = build.unwrap_or_else(|error| game_mode::fail_startup("Tauri build", &error));
    #[cfg(windows)]
    game_mode::log_startup("Tauri build", "ok");
    #[cfg(not(windows))]
    let app = build.expect("failed to build YIERBUBU");
    #[cfg(target_os = "macos")]
    let app = desktop::with_launch_policy(app);
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = &event
        {
            if !has_visible_windows || desktop::pet_needs_recovery(app) {
                desktop::focus_existing(app);
            }
        }
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<ai::Monitor>().stop();
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            app.state::<music::MusicMonitor>().stop();
            #[cfg(windows)]
            desktop::shutdown_windows_topmost(app);
            #[cfg(windows)]
            if let Some(input) = app.try_state::<pet_input::PetInput>() {
                input.stop();
            }
            #[cfg(target_os = "macos")]
            pet_input::macos::stop();
            #[cfg(target_os = "linux")]
            if let Some(input) = app.try_state::<pet_input::linux::PetInput>() {
                input.stop();
            }
            desktop::flush_settings(app);
        }
    });
}
