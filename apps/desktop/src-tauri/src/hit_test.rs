use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HitMask {
    width: usize,
    height: usize,
    left: f64,
    top: f64,
    display_width: f64,
    display_height: f64,
    viewport_width: f64,
    viewport_height: f64,
    bits: Vec<u8>,
}

impl HitMask {
    fn validate(&self) -> Result<(), String> {
        if !(1..=512).contains(&self.width)
            || !(1..=512).contains(&self.height)
            || self.bits.len() != (self.width * self.height).div_ceil(8)
            || ![
                self.left,
                self.top,
                self.display_width,
                self.display_height,
                self.viewport_width,
                self.viewport_height,
            ]
            .iter()
            .all(|v| v.is_finite())
            || [
                self.display_width,
                self.display_height,
                self.viewport_width,
                self.viewport_height,
            ]
            .iter()
            .any(|v| *v <= 0.0 || *v > 16384.0)
            || self.left.abs() > 16384.0
            || self.top.abs() > 16384.0
        {
            return Err("invalid model interaction mask".into());
        }
        Ok(())
    }

    fn contains(&self, x: f64, y: f64, physical_width: u32, physical_height: u32) -> bool {
        if physical_width == 0 || physical_height == 0 || !x.is_finite() || !y.is_finite() {
            return false;
        }
        let x =
            (x * self.viewport_width / f64::from(physical_width) - self.left) / self.display_width;
        let y = (y * self.viewport_height / f64::from(physical_height) - self.top)
            / self.display_height;
        if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
            return false;
        }
        let pixel =
            (y * self.height as f64) as usize * self.width + (x * self.width as f64) as usize;
        self.bits[pixel >> 3] & (1 << (pixel & 7)) != 0
    }

    fn visible_bounds(&self) -> Option<EnvironmentBounds> {
        let (mut left, mut top, mut right, mut bottom) = (self.width, self.height, 0, 0);
        for pixel in 0..self.width * self.height {
            if self.bits[pixel >> 3] & (1 << (pixel & 7)) != 0 {
                let (x, y) = (pixel % self.width, pixel / self.width);
                left = left.min(x);
                top = top.min(y);
                right = right.max(x + 1);
                bottom = bottom.max(y + 1);
            }
        }
        if right == 0 || bottom == 0 {
            return None;
        }
        // The display rectangle is the padded canvas, not the visible model.
        // Include whole alpha cells plus one cell for downsampling/edge coverage.
        let x = self.left + left.saturating_sub(1) as f64 * self.display_width / self.width as f64;
        let y = self.top + top.saturating_sub(1) as f64 * self.display_height / self.height as f64;
        let right =
            self.left + (right + 1).min(self.width) as f64 * self.display_width / self.width as f64;
        let bottom = self.top
            + (bottom + 1).min(self.height) as f64 * self.display_height / self.height as f64;
        let left = x.max(0.0);
        let top = y.max(0.0);
        let right = right.min(self.viewport_width);
        let bottom = bottom.min(self.viewport_height);
        (right > left && bottom > top).then_some(EnvironmentBounds {
            left,
            top,
            width: right - left,
            height: bottom - top,
            viewport_width: self.viewport_width,
            viewport_height: self.viewport_height,
        })
    }
}

/// Validated model-only alpha bounds in webview CSS coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct EnvironmentBounds {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

#[derive(Default)]
pub struct HitTestState {
    pub(crate) window_geometry: Mutex<()>,
    mask: Mutex<Option<HitMask>>,
    bubble: Mutex<Option<BubbleRegion>>,
    menu: Mutex<Option<BubbleRegion>>,
    agent_bar: Mutex<Option<BubbleRegion>>,
    drag: Mutex<Option<DragOrigin>>,
}

impl HitTestState {
    pub(crate) fn environment_bounds(&self) -> Option<EnvironmentBounds> {
        // Never retain this mutex while calling window APIs or reading the screen.
        let mask = self.mask.lock().ok()?.as_ref()?.clone();
        mask.visible_bounds()
    }

    pub(crate) fn rebase_viewport(
        &self,
        delta: tauri::PhysicalPosition<i32>,
    ) -> Result<(), String> {
        *self
            .mask
            .lock()
            .map_err(|_| "interaction state unavailable")? = None;
        *self
            .bubble
            .lock()
            .map_err(|_| "interaction state unavailable")? = None;
        *self
            .menu
            .lock()
            .map_err(|_| "interaction state unavailable")? = None;
        *self
            .agent_bar
            .lock()
            .map_err(|_| "interaction state unavailable")? = None;
        if let Some(drag) = self
            .drag
            .lock()
            .map_err(|_| "drag state unavailable")?
            .as_mut()
        {
            drag.position.x = drag.position.x.saturating_add(delta.x);
            drag.position.y = drag.position.y.saturating_add(delta.y);
        }
        Ok(())
    }

    fn controls_contain(&self, x: f64, y: f64, width: u32, height: u32) -> bool {
        [&self.bubble, &self.menu, &self.agent_bar]
            .iter()
            .any(|region| {
                region.lock().is_ok_and(|region| {
                    region
                        .as_ref()
                        .is_some_and(|r| r.contains(x, y, width, height))
                })
            })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BubbleRegion {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
}
impl BubbleRegion {
    fn validate(&self) -> Result<(), String> {
        if ![
            self.left,
            self.top,
            self.width,
            self.height,
            self.viewport_width,
            self.viewport_height,
        ]
        .iter()
        .all(|v| v.is_finite())
            || self.left < 0.0
            || self.top < 0.0
            || self.width <= 0.0
            || self.height <= 0.0
            || self.viewport_width <= 0.0
            || self.viewport_height <= 0.0
            || self.viewport_width > 16384.0
            || self.viewport_height > 16384.0
            || self.left + self.width > self.viewport_width
            || self.top + self.height > self.viewport_height
        {
            return Err("invalid interaction region".into());
        }
        Ok(())
    }
    fn contains(&self, x: f64, y: f64, width: u32, height: u32) -> bool {
        if width == 0 || height == 0 {
            return false;
        }
        let x = x * self.viewport_width / f64::from(width);
        let y = y * self.viewport_height / f64::from(height);
        x >= self.left && x < self.left + self.width && y >= self.top && y < self.top + self.height
    }
}

#[tauri::command]
pub fn set_bubble_interaction_region(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    region: Option<BubbleRegion>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("bubble interaction belongs to the pet window".into());
    }
    let mut current = state
        .bubble
        .lock()
        .map_err(|_| "interaction state unavailable")?;
    *current = None;
    if let Some(region) = region {
        region.validate()?;
        *current = Some(region);
    }
    Ok(())
}

#[tauri::command]
pub fn set_menu_interaction_region(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    region: Option<BubbleRegion>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("menu interaction belongs to the pet window".into());
    }
    let mut current = state
        .menu
        .lock()
        .map_err(|_| "interaction state unavailable")?;
    // A malformed or removed card must never leave an invisible click blocker.
    *current = None;
    if let Some(region) = region {
        region.validate()?;
        *current = Some(region);
    }
    Ok(())
}

#[tauri::command]
pub fn set_agent_bar_interaction_region(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    region: Option<BubbleRegion>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("agent bar interaction belongs to the pet window".into());
    }
    let mut current = state
        .agent_bar
        .lock()
        .map_err(|_| "interaction state unavailable")?;
    *current = None;
    if let Some(region) = region {
        region.validate()?;
        *current = Some(region);
    }
    Ok(())
}

struct DragOrigin {
    x: f64,
    y: f64,
    position: tauri::PhysicalPosition<i32>,
    threshold: f64,
}
impl DragOrigin {
    fn destination(&self, x: f64, y: f64) -> Option<tauri::PhysicalPosition<i32>> {
        let dx = x - self.x;
        let dy = y - self.y;
        if !dx.is_finite() || !dy.is_finite() || dx.hypot(dy) <= self.threshold {
            return None;
        }
        Some(tauri::PhysicalPosition::new(
            self.position.x.saturating_add(dx.round() as i32),
            self.position.y.saturating_add(dy.round() as i32),
        ))
    }
}

#[tauri::command]
pub fn begin_model_drag(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    app: AppHandle,
    x: f64,
    y: f64,
) -> Result<(), String> {
    if window.label() != "main" || app.state::<crate::tray::UiState>().click_through() {
        return Err("model interaction unavailable".into());
    }
    let _movement = state
        .window_geometry
        .lock()
        .map_err(|_| "window geometry unavailable")?;
    let origin = window
        .inner_position()
        .map_err(|_| "window position unavailable")?;
    let position = window
        .outer_position()
        .map_err(|_| "window position unavailable")?;
    let size = window.inner_size().map_err(|_| "window size unavailable")?;
    let mask = state
        .mask
        .lock()
        .map_err(|_| "interaction state unavailable")?;
    let mask = mask.as_ref().ok_or("model interaction unavailable")?;
    let px = x * f64::from(size.width) / mask.viewport_width;
    let py = y * f64::from(size.height) / mask.viewport_height;
    if !mask.contains(px, py, size.width, size.height) {
        return Err("pointer is outside the model".into());
    }
    *state.drag.lock().map_err(|_| "drag state unavailable")? = Some(DragOrigin {
        x: f64::from(origin.x) + px,
        y: f64::from(origin.y) + py,
        position,
        threshold: 6.0 * f64::from(size.width) / mask.viewport_width,
    });
    Ok(())
}

#[tauri::command]
pub fn move_model_drag(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    app: AppHandle,
) -> Result<(), String> {
    if window.label() != "main" || app.state::<crate::tray::UiState>().click_through() {
        return Err("model interaction unavailable".into());
    }
    let _movement = state
        .window_geometry
        .lock()
        .map_err(|_| "window geometry unavailable")?;
    let cursor = window
        .cursor_position()
        .map_err(|_| "cursor position unavailable")?;
    let position = state
        .drag
        .lock()
        .map_err(|_| "drag state unavailable")?
        .as_ref()
        .and_then(|drag| drag.destination(cursor.x, cursor.y));
    if let Some(position) = position {
        window
            .set_position(position)
            .map_err(|_| "window movement unavailable")?;
    }
    Ok(())
}

#[tauri::command]
pub fn end_model_drag(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("model interaction unavailable".into());
    }
    *state.drag.lock().map_err(|_| "drag state unavailable")? = None;
    Ok(())
}

#[tauri::command]
pub fn set_model_hit_mask(
    window: tauri::WebviewWindow,
    state: tauri::State<HitTestState>,
    mask: Option<HitMask>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("interaction masks belong to the pet window".into());
    }
    let mut current = state
        .mask
        .lock()
        .map_err(|_| "interaction state unavailable")?;
    // Invalid updates remove stale coverage rather than keeping an old model active.
    *current = None;
    if mask.is_none() {
        *state.drag.lock().map_err(|_| "drag state unavailable")? = None;
    }
    if let Some(mask) = mask {
        if let Err(error) = mask.validate() {
            *state.drag.lock().map_err(|_| "drag state unavailable")? = None;
            return Err(error);
        }
        *current = Some(mask);
    }
    Ok(())
}

#[derive(Default)]
struct PointerLatch {
    down: bool,
    on_model: bool,
}
impl PointerLatch {
    fn ignore(&mut self, hit: bool, down: bool, force: bool) -> bool {
        if down && !self.down {
            self.on_model = hit && !force;
        }
        if !down || force {
            self.on_model = false;
        }
        self.down = down;
        force || if down { !self.on_model } else { !hit }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CursorPoint {
    x: f64,
    y: f64,
}

#[cfg(windows)]
fn model_button_down() -> bool {
    use windows_sys::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
    };
    // Read only the current high bit, not the unreliable "pressed since last call" bit.
    // Both body dragging and middle-button camera inspection retain capture.
    // Respect the user's logical primary-button mapping.
    unsafe {
        GetAsyncKeyState(if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
            VK_LBUTTON
        } else {
            VK_RBUTTON
        } as i32)
            < 0
            || GetAsyncKeyState(VK_MBUTTON as i32) < 0
    }
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.set_ignore_cursor_events(true)?;
    }
    #[cfg(windows)]
    {
        let app = app.clone();
        std::thread::spawn(move || {
            let mut ignored = true;
            let mut latch = PointerLatch::default();
            let mut last_gaze = std::time::Instant::now();
            loop {
                let Some(window) = app.get_webview_window("main") else {
                    break;
                };
                if !window.is_visible().unwrap_or(false) {
                    latch.down = model_button_down();
                    latch.on_model = false;
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    continue;
                }
                if let (Ok(cursor), Ok(origin), Ok(size)) = (
                    window.cursor_position(),
                    window.inner_position(),
                    window.inner_size(),
                ) {
                    let x = cursor.x - f64::from(origin.x);
                    let y = cursor.y - f64::from(origin.y);
                    let state = app.state::<HitTestState>();
                    let coverage = state.mask.lock().ok().map(|mask| {
                        let hit = mask
                            .as_ref()
                            .is_some_and(|m| m.contains(x, y, size.width, size.height));
                        let gaze = mask
                            .as_ref()
                            .filter(|_| size.width > 0 && size.height > 0)
                            .map(|mask| CursorPoint {
                                x: x * mask.viewport_width / f64::from(size.width),
                                y: y * mask.viewport_height / f64::from(size.height),
                            });
                        (hit, gaze)
                    });
                    // Never dispatch window/IPC work while holding the mask mutex.
                    if let Some((hit, gaze)) = coverage {
                        let hit = hit || state.controls_contain(x, y, size.width, size.height);
                        let force = app.state::<crate::tray::UiState>().click_through();
                        let down = model_button_down();
                        let active_drag = state.drag.lock().is_ok_and(|drag| drag.is_some());
                        let ignore =
                            latch.ignore(hit, down, force) && !(active_drag && down && !force);
                        if ignore != ignored && window.set_ignore_cursor_events(ignore).is_ok() {
                            ignored = ignore;
                        }
                        if last_gaze.elapsed().as_millis() >= 32 {
                            if let Some(point) = gaze {
                                let _ = window.emit("pet-cursor", point);
                            }
                            last_gaze = std::time::Instant::now();
                        }
                    };
                }
                std::thread::sleep(std::time::Duration::from_millis(16));
            }
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn viewport_rebase_clears_stale_regions_and_preserves_drag_displacement() {
        let state = HitTestState::default();
        *state.mask.lock().unwrap() = Some(mask());
        *state.bubble.lock().unwrap() = Some(BubbleRegion {
            left: 16.0,
            top: 10.0,
            width: 288.0,
            height: 200.0,
            viewport_width: 320.0,
            viewport_height: 480.0,
        });
        *state.menu.lock().unwrap() = Some(BubbleRegion {
            left: 0.0,
            top: 250.0,
            width: 200.0,
            height: 200.0,
            viewport_width: 320.0,
            viewport_height: 480.0,
        });
        *state.drag.lock().unwrap() = Some(DragOrigin {
            x: 500.0,
            y: 300.0,
            position: tauri::PhysicalPosition::new(100, 200),
            threshold: 5.0,
        });
        state
            .rebase_viewport(tauri::PhysicalPosition::new(-80, -120))
            .unwrap();
        assert!(state.mask.lock().unwrap().is_none());
        assert!(state.bubble.lock().unwrap().is_none());
        assert!(state.menu.lock().unwrap().is_none());
        let drag = state.drag.lock().unwrap();
        let drag = drag.as_ref().unwrap();
        assert_eq!(
            drag.destination(550.0, 325.0).unwrap(),
            tauri::PhysicalPosition::new(70, 105)
        );
        assert_eq!((drag.x, drag.y), (500.0, 300.0));
    }
    #[test]
    fn interactive_bubble_is_bounded_and_respects_dpi() {
        let mut r = BubbleRegion {
            left: 16.0,
            top: 10.0,
            width: 288.0,
            height: 200.0,
            viewport_width: 320.0,
            viewport_height: 480.0,
        };
        r.validate().unwrap();
        assert!(r.contains(100.0, 100.0, 640, 960));
        assert!(!r.contains(30.0, 100.0, 640, 960));
        assert!(!r.contains(100.0, 430.0, 640, 960));
        assert!(!r.contains(f64::NAN, 100.0, 640, 960));
        assert!(!r.contains(100.0, 100.0, 0, 960));
        r.width = 500.0;
        assert!(r.validate().is_err());
        r.width = f64::INFINITY;
        assert!(r.validate().is_err());
    }

    #[test]
    fn menu_and_bubble_coverage_coexist_without_capturing_transparent_background() {
        let state = HitTestState::default();
        *state.bubble.lock().unwrap() = Some(BubbleRegion {
            left: 16.0,
            top: 10.0,
            width: 200.0,
            height: 100.0,
            viewport_width: 576.0,
            viewport_height: 1204.0,
        });
        *state.menu.lock().unwrap() = Some(BubbleRegion {
            left: 250.0,
            top: 550.0,
            width: 280.0,
            height: 400.0,
            viewport_width: 576.0,
            viewport_height: 1204.0,
        });
        assert!(state.controls_contain(100.0, 100.0, 1152, 2408));
        assert!(state.controls_contain(600.0, 1200.0, 1152, 2408));
        assert!(!state.controls_contain(450.0, 800.0, 1152, 2408));
        assert!(!state.controls_contain(1100.0, 1200.0, 1152, 2408));
        *state.menu.lock().unwrap() = None;
        assert!(!state.controls_contain(600.0, 1200.0, 1152, 2408));
        assert!(state.controls_contain(100.0, 100.0, 1152, 2408));
        *state.agent_bar.lock().unwrap() = Some(BubbleRegion {
            left: 220.0,
            top: 260.0,
            width: 120.0,
            height: 36.0,
            viewport_width: 576.0,
            viewport_height: 1204.0,
        });
        // Agent bar captures its own pill without bridging transparent space to bubble or menu.
        assert!(state.controls_contain(500.0, 550.0, 1152, 2408));
        assert!(!state.controls_contain(500.0, 420.0, 1152, 2408));
    }
    #[test]
    fn drag_uses_the_original_physical_cursor_and_window_position() {
        let d = DragOrigin {
            x: 500.0,
            y: 300.0,
            position: tauri::PhysicalPosition::new(-200, 100),
            threshold: 7.5,
        };
        assert!(d.destination(503.0, 301.0).is_none());
        assert_eq!(
            d.destination(650.0, 400.0).unwrap(),
            tauri::PhysicalPosition::new(-50, 200)
        );
        assert_eq!(
            d.destination(650.0, 400.0).unwrap(),
            tauri::PhysicalPosition::new(-50, 200)
        );
        assert!(d.destination(f64::NAN, 400.0).is_none());
    }
    #[test]
    fn drag_threshold_matches_the_shared_six_css_pixel_boundary() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let d = DragOrigin {
                x: 0.0,
                y: 0.0,
                position: tauri::PhysicalPosition::new(100, 200),
                threshold: 6.0 * scale,
            };
            assert!(d.destination(6.0 * scale, 0.0).is_none());
            assert!(d.destination(6.01 * scale, 0.0).is_some());
        }
    }
    fn mask() -> HitMask {
        HitMask {
            width: 4,
            height: 2,
            left: 10.0,
            top: 20.0,
            display_width: 80.0,
            display_height: 40.0,
            viewport_width: 100.0,
            viewport_height: 100.0,
            bits: vec![0b00100110],
        }
    }
    #[test]
    fn environment_bounds_follow_alpha_cells_not_padded_canvas() {
        let mut m = HitMask {
            width: 8,
            height: 8,
            left: 100.0,
            top: 200.0,
            display_width: 400.0,
            display_height: 400.0,
            viewport_width: 800.0,
            viewport_height: 1200.0,
            bits: vec![0; 8],
        };
        // A small character in the middle of a much larger transparent canvas.
        for pixel in [3 + 8 * 2, 4 + 8 * 5] {
            m.bits[pixel >> 3] |= 1 << (pixel & 7);
        }
        m.validate().unwrap();
        let bounds = m.visible_bounds().unwrap();
        assert_eq!(
            (bounds.left, bounds.top, bounds.width, bounds.height),
            (200.0, 250.0, 200.0, 300.0)
        );
        assert!(bounds.width < m.display_width);
        m.bits.fill(0);
        assert!(m.visible_bounds().is_none());
    }

    #[test]
    fn environment_bounds_clip_to_client_and_snapshot_clears_with_mask() {
        let mut m = mask();
        m.left = -80.0;
        assert!(m.visible_bounds().is_none());
        m.left = -40.0;
        let visible = m.visible_bounds().unwrap();
        assert_eq!(visible.left, 0.0);
        assert_eq!(visible.width, 40.0);
        let state = HitTestState::default();
        *state.mask.lock().unwrap() = Some(m);
        assert_eq!(state.environment_bounds(), Some(visible));
        state
            .rebase_viewport(tauri::PhysicalPosition::new(0, 0))
            .unwrap();
        assert!(state.environment_bounds().is_none());
    }
    #[test]
    fn coverage_respects_alpha_holes_offsets_dpi_and_outside_points() {
        let m = mask();
        m.validate().unwrap();
        assert!(m.contains(70.0, 50.0, 200, 200));
        assert!(!m.contains(30.0, 50.0, 200, 200));
        assert!(m.contains(70.0, 110.0, 200, 200));
        assert!(!m.contains(110.0, 110.0, 200, 200));
        assert!(!m.contains(180.0, 50.0, 200, 200));
        assert!(!m.contains(f64::NAN, 0.0, 200, 200));
        assert!(!m.contains(0.0, 0.0, 0, 200));
    }
    #[test]
    fn rejects_malformed_or_unbounded_masks() {
        let mut m = mask();
        m.bits.clear();
        assert!(m.validate().is_err());
        let mut m = mask();
        m.width = 513;
        assert!(m.validate().is_err());
        let mut m = mask();
        m.display_width = f64::INFINITY;
        assert!(m.validate().is_err());
        let mut m = mask();
        m.viewport_width = 0.0;
        assert!(m.validate().is_err());
    }
    #[test]
    fn model_press_keeps_capture_until_release_even_if_pose_moves() {
        let mut p = PointerLatch::default();
        assert!(!p.ignore(true, false, false));
        assert!(!p.ignore(true, true, false));
        assert!(!p.ignore(false, true, false));
        assert!(p.ignore(false, false, false));
    }
    #[test]
    fn background_press_never_steals_an_underlying_drag_and_manual_passthrough_wins() {
        let mut p = PointerLatch::default();
        assert!(p.ignore(false, true, false));
        assert!(p.ignore(true, true, false));
        assert!(!p.ignore(true, false, false));
        assert!(!p.ignore(true, true, false));
        assert!(p.ignore(true, true, true));
        assert!(p.ignore(true, true, false));
        assert!(!p.ignore(true, false, false));
    }
}
