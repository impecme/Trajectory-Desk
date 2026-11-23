use tauri::{LogicalSize, PhysicalPosition, PhysicalSize, WebviewWindow};

fn startup_size(
    screen: PhysicalSize<u32>,
    work: PhysicalSize<u32>,
    minimum: PhysicalSize<u32>,
) -> PhysicalSize<u32> {
    let (w, h) = (f64::from(screen.width), f64::from(screen.height));
    let fit = (f64::from(work.width) / w).min(f64::from(work.height) / h);
    let minimum_scale = (f64::from(minimum.width) / w).max(f64::from(minimum.height) / h);
    let scale = (0.85 * fit).max(minimum_scale).min(fit);
    PhysicalSize::new((w * scale).round() as u32, (h * scale).round() as u32)
}

fn centered(
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        origin.x + (work.width.saturating_sub(outer.width) / 2) as i32,
        origin.y + (work.height.saturating_sub(outer.height) / 2) as i32,
    )
}

pub fn place(window: &WebviewWindow, minimum: LogicalSize<f64>) -> tauri::Result<()> {
    let current = window.current_monitor().ok().flatten();
    let under_cursor = window
        .cursor_position()
        .ok()
        .and_then(|p| window.monitor_from_point(p.x, p.y).ok().flatten());
    let Some(monitor) = under_cursor
        .or_else(|| current.clone())
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return window.center();
    };
    let screen = *monitor.size();
    let work = monitor.work_area();
    if screen.width == 0 || screen.height == 0 || work.size.width == 0 || work.size.height == 0 {
        return window.center();
    }

    if current.as_ref().map(|m| m.position()) != Some(monitor.position()) {
        // Move the hidden window fully onto the target before measuring its DPI-specific frame.
        window.set_min_size(None::<PhysicalSize<u32>>)?;
        window.set_size(PhysicalSize::new(160_u32, 120_u32))?;
        window.set_position(centered(work.position, work.size, window.outer_size()?))?;
    }
    let inner = window.inner_size()?;
    let outer = window.outer_size()?;
    let frame_w = outer.width.saturating_sub(inner.width);
    let frame_h = outer.height.saturating_sub(inner.height);
    let dpi = monitor.scale_factor();
    let min = minimum.to_physical::<u32>(dpi);
    let target = startup_size(
        screen,
        work.size,
        PhysicalSize::new(min.width + frame_w, min.height + frame_h),
    );
    let client = PhysicalSize::new(
        target.width.saturating_sub(frame_w).max(1),
        target.height.saturating_sub(frame_h).max(1),
    );
    // On a small or highly scaled display the normal minimum may exceed the work area.
    let min_client = PhysicalSize::new(min.width.min(client.width), min.height.min(client.height));
    window.set_min_size(Some(min_client.to_logical::<f64>(dpi)))?;
    window.set_size(client)?;
    window.set_position(centered(work.position, work.size, window.outer_size()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aspect_ratio_and_center_use_physical_screen_and_work_area_respectively() {
        for (screen, work, origin, dpi) in [
            ((2560, 1440), (2560, 1368), (0, 0), 1.5),
            ((1920, 1080), (1872, 1080), (-1872, 40), 1.0),
            ((3840, 2160), (3840, 2040), (1920, -120), 2.0),
            ((1080, 1920), (1080, 1872), (-1080, -500), 1.25),
            ((3440, 1440), (3440, 1392), (0, 48), 1.0),
            ((1280, 720), (1280, 648), (0, 0), 2.0),
        ] {
            let screen = PhysicalSize::from(screen);
            let work = PhysicalSize::from(work);
            let origin = PhysicalPosition::from(origin);
            let min = LogicalSize::new(796.0, 588.0).to_physical(dpi);
            let size = startup_size(screen, work, min);
            assert!(size.width <= work.width && size.height <= work.height);
            let expected_width =
                f64::from(size.height) * f64::from(screen.width) / f64::from(screen.height);
            assert!((f64::from(size.width) - expected_width).abs() <= 2.0);
            let pos = centered(origin, work, size);
            let left = pos.x - origin.x;
            let top = pos.y - origin.y;
            assert!((2 * left + size.width as i32 - work.width as i32).abs() <= 1);
            assert!((2 * top + size.height as i32 - work.height as i32).abs() <= 1);
        }
        assert_eq!(
            startup_size((2560, 1440).into(), (2560, 1368).into(), (1194, 882).into()),
            (2067, 1163).into()
        );
    }
}
