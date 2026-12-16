fn main() {
    // 监听原生源码变更，否则 cargo 用缓存，改了原生代码也不会重新编译
    println!("cargo:rerun-if-changed=src/platform/macos/FloatingPanel.m");
    println!("cargo:rerun-if-changed=src/platform/windows/FloatingPanel.cpp");

    // 关键：build script 运行在宿主机上，cfg!(target_os) 判断的是宿主机，
    // 交叉编译（mac 上编 windows target）会误判。必须用 cargo 注入的目标平台。
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();

    if target_os == "macos" {
        cc::Build::new()
            .file("src/platform/macos/FloatingPanel.m")
            .flag("-fobjc-arc")
            .flag("-fno-objc-msgsend-selector-stubs")
            .compile("kme_floating_panel");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
    } else if target_os == "windows" {
        cc::Build::new()
            .cpp(true)
            .file("src/platform/windows/FloatingPanel.cpp")
            .flag_if_supported("/std:c++17")
            .flag_if_supported("-std=c++17")
            .compile("kme_floating_panel");
        // GDI+ 绘制
        println!("cargo:rustc-link-lib=gdiplus");
    }

    tauri_build::build()
}
