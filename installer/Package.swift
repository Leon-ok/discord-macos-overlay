// swift-tools-version: 6.0
// The Discord Mac Overlay app: installs, updates and uninstalls the mod. Build it with scripts/build-app.sh.
import PackageDescription

let package = Package(
    name: "OverlayInstaller",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "OverlayInstaller",
            path: "Sources/OverlayInstaller",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
