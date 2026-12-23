use std::{cell::RefCell, fs, path::Path};

use gtk::{
    cairo::{Context, Format, ImageSurface, Operator},
    glib::prelude::*,
    prelude::{DisplayExtManual, WidgetExt},
};
use tauri::{
    ipc::{InvokeBody, Request},
    WebviewWindow,
};
use webkit2gtk::WebViewExt;

struct Frame {
    surface: ImageSurface,
    opacity: f64,
}

thread_local! {
    // Cairo surfaces belong to the GTK thread. Only validated pixel bytes
    // cross the IPC boundary.
    static FRAME: RefCell<Option<Frame>> = const { RefCell::new(None) };
}

pub fn should_use_xwayland_gtk(is_wayland: bool) -> bool {
    should_use_xwayland_gtk_from(
        is_wayland,
        std::env::var_os("GDK_BACKEND").is_some_and(|value| !value.is_empty()),
        std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty()),
    )
}

fn should_use_xwayland_gtk_from(
    is_wayland: bool,
    has_gdk_backend: bool,
    has_display: bool,
) -> bool {
    is_wayland && !has_gdk_backend && has_display
}

pub fn is_gtk_wayland() -> bool {
    gtk::gdk::Display::default().is_some_and(|display| display.backend().is_wayland())
}

pub fn should_use_cpu_rendering() -> bool {
    if let Some(value) = std::env::var_os("YIERBUBU_FORCE_CPU_RENDERING") {
        return value == "1" || value.eq_ignore_ascii_case("true");
    }
    if std::env::var_os("WEBKIT_SKIA_ENABLE_CPU_RENDERING")
        .is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
    {
        return true;
    }
    has_virtual_or_unknown_gpu(Path::new("/sys/class/drm"))
}

fn has_virtual_or_unknown_gpu(drm_dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(drm_dir) else {
        return true;
    };
    let mut found_physical = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("card") || name_str.contains('-') {
            continue;
        }
        let Ok(vendor) = fs::read_to_string(entry.path().join("device/vendor")) else {
            continue;
        };
        match vendor.trim().to_ascii_lowercase().as_str() {
            // Virtio/RedHat, VMware, VirtualBox, QEMU/Bochs, Cirrus, QXL
            "0x1af4" | "0x15ad" | "0x80ee" | "0x1234" | "0x1013" | "0x1b36" => return true,
            // AMD, Intel, NVIDIA physical GPUs
            "0x1002" | "0x8086" | "0x10de" => found_physical = true,
            _ => {}
        }
    }
    !found_physical
}

pub fn install(window: &WebviewWindow, use_native_frames: bool) -> tauri::Result<()> {
    let cpu_rendering = should_use_cpu_rendering();
    window.with_webview(move |view| {
        let view = view.inner();
        if cpu_rendering {
            if let Some(settings) = WebViewExt::settings(&view) {
                // WebKitGTK's accelerated canvas can drop filled paths on virtual GPUs.
                // The runtime property is available from WebKitGTK 2.46 onward.
                if settings.find_property("enable-2d-canvas-acceleration").is_some() {
                    settings.set_property("enable-2d-canvas-acceleration", false);
                }
            }
        }
        if !use_native_frames {
            return;
        }
        view.connect_local("draw", true, |values| {
            let widget = values[0].get::<gtk::Widget>().expect("GTK draw widget");
            let context = values[1].get::<Context>().expect("GTK draw context");
            FRAME.with_borrow(|frame| {
                if let Some(frame) = frame {
                    let _ = frame.paint(
                        &context,
                        widget.allocated_width(),
                        widget.allocated_height(),
                    );
                }
            });
            Some(false.to_value())
        });
    })
}

impl Frame {
    fn paint(&self, context: &Context, width: i32, height: i32) -> Result<(), gtk::cairo::Error> {
        context.save()?;
        let result = (|| {
            // Zero alpha must erase old pixels, even for a translucent pet.
            context.set_operator(Operator::Clear);
            context.paint()?;
            context.set_operator(Operator::Over);
            // A zero-sized allocation would make the scale matrix singular.
            if width <= 0 || height <= 0 {
                return Ok(());
            }
            context.scale(
                f64::from(width) / f64::from(self.surface.width()),
                f64::from(height) / f64::from(self.surface.height()),
            );
            context.set_source_surface(&self.surface, 0., 0.)?;
            context.paint_with_alpha(self.opacity)
        })();
        result.and(context.restore())
    }
}

#[tauri::command]
pub fn present_pet_frame(window: WebviewWindow, request: Request<'_>) -> Result<(), String> {
    if window.label() != "main" || crate::pet_input::linux::is_wayland() {
        return Err("桌宠原生帧仅支持 X11 主窗口".into());
    }
    let InvokeBody::Raw(data) = request.body() else {
        return Err("缺少原始帧数据".into());
    };
    let frame = if data.is_empty() {
        None
    } else {
        let [w0, w1, w2, w3, h0, h1, h2, h3, opacity, pixels @ ..] = data.as_slice() else {
            return Err("桌宠帧头不完整".into());
        };
        let width = u32::from_le_bytes([*w0, *w1, *w2, *w3]);
        let height = u32::from_le_bytes([*h0, *h1, *h2, *h3]);
        if !(1..=2048).contains(&width)
            || !(1..=2048).contains(&height)
            || pixels.len() != (width * height * 4) as usize
            || *opacity > 100
        {
            return Err("桌宠帧尺寸或透明度无效".into());
        }

        let mut pixels = pixels.to_vec();
        for rgba in pixels.chunks_exact_mut(4) {
            let [r, g, b, a] = [rgba[0], rgba[1], rgba[2], rgba[3]];
            let premultiply = |channel| (u32::from(channel) * u32::from(a) + 127) / 255;
            let argb =
                u32::from(a) << 24 | premultiply(r) << 16 | premultiply(g) << 8 | premultiply(b);
            rgba.copy_from_slice(&argb.to_ne_bytes());
        }
        Some((
            width as i32,
            height as i32,
            f64::from(*opacity) / 100.,
            pixels,
        ))
    };

    window
        .with_webview(move |view| {
            let frame = frame.and_then(|(width, height, opacity, pixels)| {
                let surface =
                    ImageSurface::create_for_data(pixels, Format::ARgb32, width, height, width * 4);
                surface.ok().map(|surface| Frame { surface, opacity })
            });
            FRAME.replace(frame);
            view.inner().queue_draw();
        })
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paint_erases_old_pixels_and_preserves_translucency() {
        let frame = Frame {
            surface: ImageSurface::create_for_data(
                [0u32, 0xff0000ff]
                    .into_iter()
                    .flat_map(u32::to_ne_bytes)
                    .collect::<Vec<_>>(),
                Format::ARgb32,
                2,
                1,
                8,
            )
            .unwrap(),
            opacity: 0.5,
        };
        let mut target = ImageSurface::create(Format::ARgb32, 2, 1).unwrap();
        {
            let context = Context::new(&target).unwrap();
            context.set_source_rgb(1., 0., 0.);
            context.paint().unwrap();
            frame.paint(&context, 2, 1).unwrap();
        }
        let data = target.data().unwrap();
        assert_eq!(u32::from_ne_bytes(data[..4].try_into().unwrap()), 0);
        assert_eq!(
            u32::from_ne_bytes(data[4..8].try_into().unwrap()),
            0x80000080
        );
    }

    #[test]
    fn selects_xwayland_gtk_only_when_wayland_has_display_and_no_override() {
        assert!(should_use_xwayland_gtk_from(true, false, true));
        assert!(!should_use_xwayland_gtk_from(true, true, true));
        assert!(!should_use_xwayland_gtk_from(true, false, false));
        assert!(!should_use_xwayland_gtk_from(false, false, true));
    }
}
