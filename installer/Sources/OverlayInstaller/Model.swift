import AppKit

/// State and actions behind the window.
@MainActor
final class Model: ObservableObject {
    enum UpdateCheck: Equatable {
        case checking
        case done
        case unavailable // no releases, offline, or a private repository
    }

    enum Notice: Equatable {
        case restartDiscord(String) // "Restart Discord to finish installing."
        case openDiscord(String)
        case done(String)
    }

    @Published private(set) var status = Installer.status()
    @Published private(set) var latest: Release?
    @Published private(set) var updateCheck = UpdateCheck.checking
    @Published private(set) var busy: String?
    @Published private(set) var notice: Notice?
    @Published private(set) var accessProblem = false
    @Published var errorMessage: String?

    /// The mod that ships inside this app.
    let bundledMod = Bundle.main.resourceURL?.appendingPathComponent("mod")
    var bundledVersion: String? { bundledMod.flatMap { Installer.modVersion(at: $0) } }

    init() {
        Task { await checkForUpdates() }
    }

    func refresh() {
        status = Installer.status()
        if status.discord != .noAccess { accessProblem = false }
    }

    func checkForUpdates() async {
        updateCheck = .checking
        do {
            latest = try await Updates.latestRelease()
            updateCheck = latest == nil ? .unavailable : .done
        } catch {
            updateCheck = .unavailable
        }
    }

    /// The newest version on offer: from GitHub, or the one inside this app.
    var newestVersion: String? {
        [latest?.version, bundledVersion].compactMap { $0 }.max { compareVersions($0, $1) == .orderedAscending }
    }

    var updateAvailable: Bool {
        guard status.isInstalled, let installed = status.modVersion, let newest = newestVersion else { return false }
        return installed == "unknown" || compareVersions(installed, newest) == .orderedAscending
    }

    var discordRunning: Bool { !Discord.running.isEmpty }

    // MARK: Actions

    /// Asks for access to Discord's folder: macOS blocks it without asking, but lets an app in once the
    /// user picks the folder in an Open panel. Returns whether access works now.
    @discardableResult
    func requestAccess() -> Bool {
        let panel = NSOpenPanel()
        panel.message = "Click Allow to let Discord Mac Overlay make its one change to Discord's files."
        panel.prompt = "Allow"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.directoryURL = Paths.discord
        guard panel.runModal() == .OK else { return false }
        refresh()
        if status.discord == .noAccess {
            accessProblem = true
            return false
        }
        accessProblem = false
        return true
    }

    var needsAccess: Bool { status.discord == .noAccess || accessProblem }

    func install() async {
        if status.discord == .noAccess, !requestAccess() { return }
        let updating = status.isInstalled
        await perform(updating ? "Updating…" : "Installing…") {
            let source = try await self.newestSource()
            try await Task.detached { try Installer.install(from: source) }.value
        }
        guard errorMessage == nil, !accessProblem else { return }
        let verb = updating ? "updating" : "installing"
        notice = discordRunning ? .restartDiscord("Restart Discord to finish \(verb).") : .openDiscord("Done. Open Discord to try it.")
    }

    func uninstall() async {
        if status.discord == .noAccess, !requestAccess() { return }
        await perform("Uninstalling…") {
            try await Task.detached { try Installer.uninstall() }.value
        }
        guard errorMessage == nil, !accessProblem else { return }
        notice = discordRunning ? .restartDiscord("Restart Discord to finish uninstalling.") : .done("Uninstalled. Discord is back to normal.")
    }

    func restartDiscord() async {
        busy = "Restarting Discord…"
        await Discord.restart()
        busy = nil
        notice = nil
    }

    func openDiscord() {
        Discord.open()
        notice = nil
    }

    private func perform(_ label: String, _ work: @escaping () async throws -> Void) async {
        busy = label
        errorMessage = nil
        notice = nil
        defer {
            busy = nil
            refresh()
        }
        do {
            try await work()
            accessProblem = false
        } catch InstallerError.accessDenied {
            accessProblem = true
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The mod folder to install: the newest release if it's newer than the one inside this app.
    private func newestSource() async throws -> URL {
        if let latest, let bundled = bundledVersion, compareVersions(bundled, latest.version) == .orderedAscending {
            return try await Updates.download(latest)
        }
        if let bundledMod, bundledVersion != nil { return bundledMod }
        if let latest { return try await Updates.download(latest) }
        throw InstallerError.badDownload("this app doesn't include the overlay.")
    }
}

/// The Discord app: finding, quitting and opening it.
enum Discord {
    static let bundleID = "com.hnc.Discord"

    static var running: [NSRunningApplication] { NSRunningApplication.runningApplications(withBundleIdentifier: bundleID) }

    static var appURL: URL? {
        let standard = URL(fileURLWithPath: "/Applications/Discord.app")
        if FileManager.default.fileExists(atPath: standard.path) { return standard }
        return NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
    }

    static func open() {
        guard let appURL else { return }
        NSWorkspace.shared.openApplication(at: appURL, configuration: NSWorkspace.OpenConfiguration())
    }

    static func restart() async {
        for app in running { app.terminate() }
        var waited = 0
        while !running.isEmpty, waited < 100 { // up to 10 seconds
            try? await Task.sleep(nanoseconds: 100_000_000)
            waited += 1
        }
        try? await Task.sleep(nanoseconds: 500_000_000)
        open()
    }
}
