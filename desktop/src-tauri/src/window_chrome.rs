/// Hide macOS standard traffic lights while retaining AppKit's rounded window frame.
/// Called in Tauri setup on the main thread before the window is presented.
pub fn configure_chrome(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSWindow, NSWindowButton};

        let pointer = window.ns_window()?;
        // SAFETY: Tauri returns the live NSWindow owned by `window`; setup runs
        // on AppKit's main thread and this borrow does not escape the call.
        let native = unsafe { &*pointer.cast::<NSWindow>() };
        for kind in [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ] {
            if let Some(button) = native.standardWindowButton(kind) {
                button.setHidden(true);
            }
        }
    }
    Ok(())
}
