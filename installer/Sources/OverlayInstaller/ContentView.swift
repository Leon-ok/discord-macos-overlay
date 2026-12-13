import SwiftUI

struct ContentView: View {
    @ObservedObject var model: Model
    @State private var confirmingUninstall = false
    @State private var confirmingRestart = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            header
            GroupBox {
                VStack(spacing: 0) {
                    StatusRow(title: "Overlay", value: overlayText, color: overlayColor)
                    Divider().padding(.vertical, 8)
                    StatusRow(title: "Discord", value: discordText, color: discordColor)
                    Divider().padding(.vertical, 8)
                    StatusRow(title: "Updates", value: updatesText, color: nil)
                }
                .padding(6)
            }
            if model.needsAccess { permissionHelp }
            if let notice = model.notice { noticeView(notice) }
            if let error = model.errorMessage {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
            buttons
        }
        .padding(20)
        .frame(width: 440)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.refresh()
        }
        .confirmationDialog("Uninstall Discord Mac Overlay?", isPresented: $confirmingUninstall) {
            Button("Uninstall", role: .destructive) { Task { await model.uninstall() } }
        } message: {
            Text("This puts Discord's own files back the way they were.")
        }
        .confirmationDialog("Restart Discord?", isPresented: $confirmingRestart) {
            Button("Restart Discord") { Task { await model.restartDiscord() } }
        } message: {
            Text("If you're in a call, you'll leave it for a moment.")
        }
    }

    // MARK: Parts

    private var header: some View {
        HStack(spacing: 14) {
            Image(nsImage: NSApp.applicationIconImage)
                .resizable()
                .frame(width: 64, height: 64)
            VStack(alignment: .leading, spacing: 3) {
                Text("Discord Mac Overlay")
                    .font(.title2.weight(.semibold))
                Text("Shows a floating call window when you switch away from Discord.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var permissionHelp: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                Label("Needs permission to change Discord's files", systemImage: "lock.fill")
                    .font(.headline)
                Text("macOS protects Discord's files. Click Allow Access, then Allow in the window that opens.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("Allow Access…") { model.requestAccess() }
                    Spacer()
                    Button("Use Full Disk Access Instead") {
                        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!)
                    }
                    .buttonStyle(.link)
                }
                if model.accessProblem {
                    Text("That didn't work. Turn on Discord Mac Overlay under Full Disk Access (click + to add it if it isn't listed), then open this app again.")
                        .font(.callout)
                        .foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(6)
        }
    }

    @ViewBuilder
    private func noticeView(_ notice: Model.Notice) -> some View {
        HStack(spacing: 12) {
            switch notice {
            case .restartDiscord(let text):
                Label(text, systemImage: "arrow.clockwise.circle.fill").foregroundStyle(.blue).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button("Restart Discord") { confirmingRestart = true }
            case .openDiscord(let text):
                Label(text, systemImage: "checkmark.circle.fill").foregroundStyle(.green).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button("Open Discord") { model.openDiscord() }
            case .done(let text):
                Label(text, systemImage: "checkmark.circle.fill").foregroundStyle(.green).fixedSize(horizontal: false, vertical: true)
                Spacer()
            }
        }
    }

    private var buttons: some View {
        HStack {
            if model.status.hasAnything {
                Button("Uninstall…") { confirmingUninstall = true }
                    .disabled(model.busy != nil)
                    .focusable(false)
            }
            Spacer()
            if let busy = model.busy {
                ProgressView().controlSize(.small)
                Text(busy).foregroundStyle(.secondary)
            }
            Button(primaryTitle) { Task { await model.install() } }
                .keyboardShortcut(.defaultAction)
                .disabled(model.busy != nil || model.status.discord == .notInstalled)
        }
    }

    // MARK: Text

    private var primaryTitle: String {
        if model.updateAvailable, let version = model.newestVersion { return "Update to \(version)" }
        return model.status.isInstalled ? "Reinstall" : "Install"
    }

    private var overlayText: String {
        let status = model.status
        guard let version = status.modVersion else {
            return status.loaderInstalled ? "Partly installed" : "Not installed"
        }
        let shown = version == "unknown" ? "" : " · version \(version)"
        if status.devMode { return "Development copy\(shown)" }
        if case .found(_, false) = status.discord { return "Needs reinstalling\(shown)" }
        return "Installed\(shown)"
    }

    private var overlayColor: Color {
        if model.status.isInstalled { return .green }
        return model.status.hasAnything ? .orange : .secondary
    }

    private var discordText: String {
        switch model.status.discord {
        case .notInstalled: "Not found. Install it from discord.com."
        case .noAccess: "Found, waiting for permission"
        case .found(let version, _): "Version \(version)\(model.discordRunning ? " · running" : "")"
        }
    }

    private var discordColor: Color {
        switch model.status.discord {
        case .notInstalled: .red
        case .noAccess: .orange
        case .found: .green
        }
    }

    private var updatesText: String {
        switch model.updateCheck {
        case .checking: return "Checking…"
        case .unavailable where !model.updateAvailable: return "Couldn't check for updates"
        default:
            if model.updateAvailable, let version = model.newestVersion { return "Version \(version) is available" }
            return model.status.isInstalled ? "Up to date" : "Latest version: \(model.newestVersion ?? "unknown")"
        }
    }
}

struct StatusRow: View {
    let title: String
    let value: String
    let color: Color?

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
            Spacer()
            if let color {
                Circle().fill(color).frame(width: 8, height: 8).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
            }
            Text(value)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
        }
    }
}
