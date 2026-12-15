//! macOS 实现：CGWindowList（全屏/前台）+ CGEventSource（空闲）+ CoreAudio（麦克风）。
//! 全部本地查询，无权限弹窗需求（CGWindowList 只读窗口元数据）。

use super::DndInfo;
use core_foundation::base::TCFType;

// ---------- CoreGraphics: 全屏检测 + 前台应用 ----------

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 4;
const K_CG_NULL_WINDOW_ID: u32 = 0;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state_id: i32, mask: u64) -> f64;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGWindowListCopyWindowInfo(
        option: u32,
        relative_to: u32,
    ) -> core_foundation::array::CFArrayRef;
}

/// 判定某层窗口矩形是否覆盖整个屏幕（全屏视频/游戏）
fn rect_covers(bounds: (f64, f64, f64, f64), screen: (f64, f64, f64, f64)) -> bool {
    let (bx, by, bw, bh) = bounds;
    let (sx, sy, sw, sh) = screen;
    bw >= sw * 0.98 && bh >= sh * 0.98 && bx >= sx - 8.0 && by >= sy - 8.0
}

fn query_window_state() -> (bool, String) {
    // 屏幕总尺寸（物理→点）：用 CGDisplayBounds
    let screen = unsafe {
        let b = CGDisplayBounds(CGMainDisplayID());
        (b.origin.x, b.origin.y, b.size.width, b.size.height)
    };

    let list = unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            K_CG_NULL_WINDOW_ID,
        )
    };
    if list.is_null() {
        return (false, String::new());
    }

    let mut fullscreen = false;
    let mut foreground = String::new();
    // CFDictionary 的 ConcreteCFType 只实现于 V=*const c_void 的非泛型形态；
    // 取值走 wrap_under_get_rule 手动包回具体类型再 downcast。
    type UntypedDict = core_foundation::dictionary::CFDictionary;
    type UntypedArr = core_foundation::array::CFArray<UntypedDict>;
    unsafe {
        let arr = UntypedArr::wrap_under_create_rule(list);
        for (i, win) in arr.iter().enumerate() {
            // ItemRef<T> deref 到 *const c_void；按 get 规则包回具体类型
            let owner = win
                .find(core_foundation::string::CFString::new("kCGWindowOwnerName").as_CFTypeRef())
                .map(|v| {
                    core_foundation::string::CFString::wrap_under_get_rule(
                        *v as *const core_foundation::string::__CFString,
                    )
                    .to_string()
                })
                .unwrap_or_default();
            if i == 0 {
                foreground = owner;
            }
            if fullscreen {
                continue;
            }
            if let Some(bdict) = win
                .find(core_foundation::string::CFString::new("kCGWindowBounds").as_CFTypeRef())
                .map(|v| {
                    UntypedDict::wrap_under_get_rule(*v as *const core_foundation::dictionary::__CFDictionary)
                })
            {
                let get = |k: &str| -> f64 {
                    bdict
                        .find(core_foundation::string::CFString::new(k).as_CFTypeRef())
                        .and_then(|v| {
                            core_foundation::number::CFNumber::wrap_under_get_rule(
                                *v as *const core_foundation::number::__CFNumber,
                            )
                            .to_f64()
                        })
                        .unwrap_or(0.0)
                };
                let bounds = (get("X"), get("Y"), get("Width"), get("Height"));
                if rect_covers(bounds, screen) {
                    fullscreen = true;
                }
            }
        }
    }
    (fullscreen, foreground.to_lowercase())
}

#[repr(C)]
struct CGPoint {
    x: f64,
    y: f64,
}
#[repr(C)]
struct CGSize {
    width: f64,
    height: f64,
}
#[repr(C)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

// ---------- CoreAudio: 麦克风是否被占用 ----------

const K_AUDIO_OBJECT_SYSTEM_OBJECT: u32 = 1;
const K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL: u32 = 0x676C_6F62; // 'glob'
const K_AUDIO_DEVICE_PROPERTY_DEVICES: u32 = 0x6465_7623; // 'dev#'
const K_AUDIO_DEVICE_PROPERTY_IS_RUNNING_SOMEWHERE: u32 = 0x676F_696E; // 'goin'

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct AudioObjectPropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        id: u32,
        addr: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const std::ffi::c_void,
        out_size: *mut u32,
    ) -> i32;
    fn AudioObjectGetPropertyData(
        id: u32,
        addr: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const std::ffi::c_void,
        io_size: *mut u32,
        out_data: *mut std::ffi::c_void,
    ) -> i32;
}

fn query_mic_in_use() -> bool {
    unsafe {
        let devices_addr = AudioObjectPropertyAddress {
            selector: K_AUDIO_DEVICE_PROPERTY_DEVICES,
            scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            element: 0,
        };
        let mut size = 0u32;
        let st = AudioObjectGetPropertyDataSize(
            K_AUDIO_OBJECT_SYSTEM_OBJECT,
            &devices_addr,
            0,
            std::ptr::null(),
            &mut size,
        );
        if st != 0 || size == 0 {
            return false;
        }
        let count = (size / std::mem::size_of::<u32>() as u32) as usize;
        let mut devices = vec![0u32; count];
        let mut io_size = size;
        let st = AudioObjectGetPropertyData(
            K_AUDIO_OBJECT_SYSTEM_OBJECT,
            &devices_addr,
            0,
            std::ptr::null(),
            &mut io_size,
            devices.as_mut_ptr() as *mut std::ffi::c_void,
        );
        if st != 0 {
            return false;
        }
        let running_addr = AudioObjectPropertyAddress {
            selector: K_AUDIO_DEVICE_PROPERTY_IS_RUNNING_SOMEWHERE,
            scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            element: 0,
        };
        for dev in devices {
            // 只关心输入设备：query transport scope 太重，简化为「设备 running 即占用」
            // （输出设备播放时也 running → 会误报，因此再过滤：读 kAudioDevicePropertyStreams(input scope) 数>0 才算输入设备）
            if is_input_device(dev) && device_is_running(dev, &running_addr) {
                return true;
            }
        }
        false
    }
}

const K_AUDIO_DEVICE_PROPERTY_STREAMS: u32 = 0x7374_726D; // 'strm'

/// input scope 下 stream 数 > 0 = 输入设备
unsafe fn is_input_device(dev: u32) -> bool {
    let addr = AudioObjectPropertyAddress {
        selector: K_AUDIO_DEVICE_PROPERTY_STREAMS,
        scope: 0x696E_7075, // 'inpu'
        element: 0,
    };
    let mut size = 0u32;
    let st = AudioObjectGetPropertyDataSize(dev, &addr, 0, std::ptr::null(), &mut size);
    st == 0 && size > 0
}

unsafe fn device_is_running(dev: u32, addr: &AudioObjectPropertyAddress) -> bool {
    let mut running: u32 = 0;
    let mut io_size = 4u32;
    let st = AudioObjectGetPropertyData(
        dev,
        addr,
        0,
        std::ptr::null(),
        &mut io_size,
        &mut running as *mut u32 as *mut std::ffi::c_void,
    );
    st == 0 && running != 0
}

/// 列出当前有窗口的应用名（小写、去重、排序），用于白名单点选。
/// 这些值就是 DND 实际匹配的 foreground_app，选中后零误差。
pub fn list_running_apps() -> Vec<String> {
    let list = unsafe {
        CGWindowListCopyWindowInfo(
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            K_CG_NULL_WINDOW_ID,
        )
    };
    if list.is_null() {
        return Vec::new();
    }
    type UntypedDict = core_foundation::dictionary::CFDictionary;
    type UntypedArr = core_foundation::array::CFArray<UntypedDict>;
    let mut names = std::collections::BTreeSet::new();
    unsafe {
        let arr = UntypedArr::wrap_under_create_rule(list);
        for win in arr.iter() {
            if let Some(v) = win.find(
                core_foundation::string::CFString::new("kCGWindowOwnerName").as_CFTypeRef(),
            ) {
                let owner = core_foundation::string::CFString::wrap_under_get_rule(
                    *v as *const core_foundation::string::__CFString,
                )
                .to_string()
                .to_lowercase();
                // 排除空名与自身（应用显示名 + 二进制名）
                if owner.is_empty() || owner == "护眼之伴" || owner == "keepmyeyes-desktop" {
                    continue;
                }
                names.insert(owner);
            }
        }
    }
    names.into_iter().collect()
}

// ---------- 组装 ----------

pub fn query_dnd() -> DndInfo {
    let (fullscreen, foreground_app) = query_window_state();
    let idle_seconds = unsafe { CGEventSourceSecondsSinceLastEventType(-1, u64::MAX) } as u64;
    DndInfo {
        fullscreen,
        mic_in_use: query_mic_in_use(),
        idle_seconds,
        foreground_app,
    }
}
