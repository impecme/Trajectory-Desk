use tauri::{utils::platform::WINDOWS_APP_ICON_RESOURCE_ID, WebviewWindow};
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    UI::WindowsAndMessaging::{
        LoadImageW, SendMessageW, ICON_BIG, IMAGE_ICON, LR_SHARED, WM_SETICON,
    },
};

pub fn set_taskbar_icon(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    // A shell large icon is 32 logical pixels. The window has already been placed on its monitor.
    let size = (32.0 * window.scale_factor().unwrap_or(1.0)).round() as i32;
    unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        if module.is_null() {
            return;
        }
        let resource = usize::from(WINDOWS_APP_ICON_RESOURCE_ID) as *const u16;
        // USER32 owns the shared resource for the lifetime of the process.
        let icon = LoadImageW(module, resource, IMAGE_ICON, size, size, LR_SHARED);
        if !icon.is_null() {
            SendMessageW(hwnd.0, WM_SETICON, ICON_BIG as usize, icon as isize);
        }
    }
}
