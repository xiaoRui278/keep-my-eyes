fn main() {
    // 关键：监听原生源码变更，否则 cargo 用缓存，改了 .m 也不会重新编译
    println!("cargo:rerun-if-changed=src/platform/macos/FloatingPanel.m");

    // macOS：编译原生 NSPanel 浮窗（贴顶 + 左右拖动 + 不抢焦点）
    #[cfg(target_os = "macos")]
    {
        cc::Build::new()
            .file("src/platform/macos/FloatingPanel.m")
            .flag("-fobjc-arc")
            .flag("-fno-objc-msgsend-selector-stubs")
            .compile("kme_floating_panel");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
    }
    tauri_build::build()
}
