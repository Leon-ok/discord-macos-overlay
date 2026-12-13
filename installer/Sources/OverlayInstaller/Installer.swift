import Foundation

// Installs and removes the mod. Matches scripts/install-mod.sh and scripts/uninstall-mod.sh: the only
// change inside Discord is a three-line loader in discord_desktop_core/index.js (the original is kept
// next to it); the mod itself lives in ~/Library/Application Support/DiscordMacOverlay/mod.

enum InstallerError: LocalizedError {
    case accessDenied
    case discordNotFound
    case badDownload(String)

    var errorDescription: String? {
        switch self {
        case .accessDenied: "macOS didn't allow access to Discord's files."
        case .discordNotFound: "Discord isn't installed. Install it from discord.com, open it once, then try again."
        case .badDownload(let reason): "The update couldn't be installed: \(reason)"
        }
    }
}

enum Paths {
    static let support = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
    static let discord = support.appendingPathComponent("discord")
    static let data = support.appendingPathComponent("DiscordMacOverlay")
    static let mod = data.appendingPathComponent("mod")
    static let devFlag = data.appendingPathComponent("dev")
    static let devServer = data.appendingPathComponent("dev-server.json")
}

/// What's installed right now.
struct InstallStatus {
    enum Discord: Equatable {
        case notInstalled
        case noAccess
        case found(version: String, loaderInstalled: Bool)
    }

    var discord: Discord
    var modVersion: String? // nil when the mod isn't installed; "unknown" for installs from before versions
    var devMode: Bool // the mod is linked to a development folder

    var loaderInstalled: Bool {
        if case .found(_, true) = discord { return true }
        return false
    }

    var isInstalled: Bool { loaderInstalled && modVersion != nil }
    var hasAnything: Bool { loaderInstalled || modVersion != nil }
}

enum Installer {
    static let marker = "discord-mac-overlay loader"
    static let originalSuffix = ".mac-overlay-original"
    static let plainLoader = "module.exports = require(\"./core.asar\");\n"

    static var loaderSource: String {
        let target = Paths.mod.appendingPathComponent("main.js").path
        let quoted = "\"" + target.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
        return """
        // \(marker)
        try { require(\(quoted)); } catch (e) { console.error("[MacOverlay] failed to load", e); }
        module.exports = require("./core.asar");

        """
    }

    // MARK: Status

    static func status() -> InstallStatus {
        let discord: InstallStatus.Discord
        do {
            if let install = try scanDiscord() {
                let latest = install.loaders.filter { $0.version == install.latestVersion }
                let patched = !latest.isEmpty && latest.allSatisfy { (try? isPatched($0.url)) == true }
                discord = .found(version: install.latestVersion, loaderInstalled: patched)
            } else {
                discord = .notInstalled
            }
        } catch {
            discord = .noAccess
        }
        return InstallStatus(discord: discord, modVersion: modVersion(at: Paths.mod), devMode: isSymlink(Paths.mod))
    }

    static func modVersion(at folder: URL) -> String? {
        guard FileManager.default.fileExists(atPath: folder.appendingPathComponent("main.js").path) else { return nil }
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("manifest.json")),
              let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = manifest["version"] as? String
        else { return "unknown" }
        return version
    }

    // MARK: Install and uninstall

    /// Installs the mod from `source` (a folder with main.js) and adds the loader to every Discord version.
    static func install(from source: URL) throws {
        guard let install = try scanDiscord(), !install.loaders.isEmpty else { throw InstallerError.discordNotFound }
        for loader in install.loaders {
            try addLoader(loader.url)
        }
        try copyMod(from: source)
    }

    static func uninstall() throws {
        if let install = try scanDiscord() {
            for loader in install.loaders {
                try removeLoader(loader.url)
            }
        }
        let fm = FileManager.default
        for url in [Paths.mod, Paths.devFlag, Paths.devServer] where fm.fileExists(atPath: url.path) || isSymlink(url) {
            try fm.removeItem(at: url)
        }
    }

    private static func addLoader(_ index: URL) throws {
        let current = try readText(index)
        guard !current.contains(marker) else { return }
        try access { try current.write(toFile: index.path + originalSuffix, atomically: true, encoding: .utf8) }
        try access { try loaderSource.write(to: index, atomically: true, encoding: .utf8) }
    }

    private static func removeLoader(_ index: URL) throws {
        guard try readText(index).contains(marker) else { return }
        let fm = FileManager.default
        let original = index.path + originalSuffix
        if fm.fileExists(atPath: original) {
            try access {
                try fm.removeItem(at: index)
                try fm.moveItem(atPath: original, toPath: index.path)
            }
        } else {
            try access { try plainLoader.write(to: index, atomically: true, encoding: .utf8) }
        }
    }

    /// Replaces the installed mod with a copy of `source`, and leaves development mode.
    private static func copyMod(from source: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: Paths.data, withIntermediateDirectories: true)
        let staging = Paths.data.appendingPathComponent("mod.new")
        try? fm.removeItem(at: staging)
        try fm.copyItem(at: source, to: staging)
        if fm.fileExists(atPath: Paths.mod.path) || isSymlink(Paths.mod) {
            try fm.removeItem(at: Paths.mod)
        }
        try fm.moveItem(at: staging, to: Paths.mod)
        try? fm.removeItem(at: Paths.devFlag)
        try? fm.removeItem(at: Paths.devServer)
    }

    // MARK: Discord's files

    struct Loader {
        let version: String
        let url: URL
    }

    struct DiscordInstall {
        let latestVersion: String
        let loaders: [Loader]
    }

    /// Every discord_desktop_core/index.js, per installed Discord version (Discord keeps old versions
    /// around after updating). nil when Discord isn't installed.
    static func scanDiscord() throws -> DiscordInstall? {
        let fm = FileManager.default
        let entries: [String]
        do {
            entries = try fm.contentsOfDirectory(atPath: Paths.discord.path)
        } catch {
            if isAccessError(error) { throw InstallerError.accessDenied }
            return nil
        }
        let versions = entries.filter { $0.hasPrefix("app-") }.map { String($0.dropFirst(4)) }.sorted { compareVersions($0, $1) == .orderedAscending }
        guard let latest = versions.last else { return nil }
        var loaders: [Loader] = []
        for version in versions {
            let modules = Paths.discord.appendingPathComponent("app-\(version)/modules")
            let names = (try? fm.contentsOfDirectory(atPath: modules.path)) ?? []
            for name in names where name.hasPrefix("discord_desktop_core") {
                let index = modules.appendingPathComponent("\(name)/discord_desktop_core/index.js")
                if fm.fileExists(atPath: index.path) { loaders.append(Loader(version: version, url: index)) }
            }
        }
        return DiscordInstall(latestVersion: latest, loaders: loaders)
    }

    private static func isPatched(_ index: URL) throws -> Bool {
        try readText(index).contains(marker)
    }

    private static func readText(_ url: URL) throws -> String {
        try access { try String(contentsOf: url, encoding: .utf8) }
    }

    /// Runs a file operation, reporting macOS privacy blocks as `.accessDenied`.
    private static func access<T>(_ operation: () throws -> T) throws -> T {
        do {
            return try operation()
        } catch {
            if isAccessError(error) { throw InstallerError.accessDenied }
            throw error
        }
    }

    private static func isAccessError(_ error: Error) -> Bool {
        let error = error as NSError
        if error.domain == NSCocoaErrorDomain, [NSFileReadNoPermissionError, NSFileWriteNoPermissionError].contains(error.code) { return true }
        if error.domain == NSPOSIXErrorDomain, [Int(EPERM), Int(EACCES)].contains(error.code) { return true }
        if let underlying = error.userInfo[NSUnderlyingErrorKey] as? Error { return isAccessError(underlying) }
        return false
    }

    static func isSymlink(_ url: URL) -> Bool {
        (try? FileManager.default.destinationOfSymbolicLink(atPath: url.path)) != nil
    }
}

/// Compares dotted version numbers: "0.0.427" < "0.0.1000", "1.2" == "1.2.0".
func compareVersions(_ a: String, _ b: String) -> ComparisonResult {
    let left = a.split(separator: ".").map { Int($0) ?? 0 }
    let right = b.split(separator: ".").map { Int($0) ?? 0 }
    for i in 0 ..< max(left.count, right.count) {
        let x = i < left.count ? left[i] : 0
        let y = i < right.count ? right[i] : 0
        if x != y { return x < y ? .orderedAscending : .orderedDescending }
    }
    return .orderedSame
}
