// swift-tools-version:5.9
// macOS 原生 spike：SwiftUI/AppKit 壳 + Vision 检测 + 复用 v1 浮窗组件。
import PackageDescription

let package = Package(
    name: "KeepMyEyesNative",
    platforms: [.macOS(.v13)],
    targets: [
        // v1 的 FloatingPanel.m 原样复用（贴顶浮窗/多屏跟随/像素机器人）
        .target(
            name: "NativePanel",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("QuartzCore"),
            ]
        ),
        .executableTarget(
            name: "KeepMyEyesNative",
            dependencies: ["NativePanel"]
        ),
    ]
)
