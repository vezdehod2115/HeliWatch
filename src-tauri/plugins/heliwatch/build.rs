const COMMANDS: &[&str] = &[
    "site_init",
    "site_load",
    "site_nav",
    "site_cmd",
    "site_regions",
    "site_info",
    "pip_update",
    "pip_enter",
    "session_start",
    "session_update",
    "session_stop",
    "session_info",
    "keep_screen_on",
    "register_listener",
    "remove_listener",
    "app_update_check",
    "app_update_install",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
