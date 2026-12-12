fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "open_workspace_dir",
                "enter_failsafe",
                "reload_canvas",
                "restart_core",
                "get_shell_info",
                "get_core_logs",
                "start_bootstrap",
                "failsafe_list_snapshots",
                "failsafe_rollback",
                "capture_screen",
                "window_minimize",
                "window_toggle_maximize",
                "window_is_maximized",
                "window_close",
                "window_start_dragging",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
