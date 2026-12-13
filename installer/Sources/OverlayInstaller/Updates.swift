import Foundation

// Updates come from the GitHub releases of the repository named in Info.plist (OverlayRepository), which
// scripts/build-app.sh fills in from the git remote. Each release has a mod.zip with the mod folder.

struct Release {
    let version: String
    let modZip: URL
    let page: URL
}

enum Updates {
    static var repository: String? {
        let value = Bundle.main.object(forInfoDictionaryKey: "OverlayRepository") as? String
        return value?.isEmpty == false ? value : nil
    }

    /// The newest release, or nil if there is none (or the repository is private).
    static func latestRelease() async throws -> Release? {
        guard let repository, let url = URL(string: "https://api.github.com/repos/\(repository)/releases/latest") else { return nil }
        var request = URLRequest(url: url)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("DiscordMacOverlay", forHTTPHeaderField: "User-Agent")
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }

        struct Asset: Decodable {
            let name: String
            let browser_download_url: URL
        }
        struct Payload: Decodable {
            let tag_name: String
            let html_url: URL
            let assets: [Asset]
        }
        let payload = try JSONDecoder().decode(Payload.self, from: data)
        guard let zip = payload.assets.first(where: { $0.name == "mod.zip" }) else { return nil }
        let version = payload.tag_name.hasPrefix("v") ? String(payload.tag_name.dropFirst()) : payload.tag_name
        return Release(version: version, modZip: zip.browser_download_url, page: payload.html_url)
    }

    /// Downloads and unpacks a release's mod; returns the mod folder.
    static func download(_ release: Release) async throws -> URL {
        let (file, response) = try await URLSession.shared.download(from: release.modZip)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw InstallerError.badDownload("the download failed.") }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("DiscordMacOverlay-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

        let unzip = Process()
        unzip.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        unzip.arguments = ["-x", "-k", file.path, folder.path]
        try unzip.run()
        unzip.waitUntilExit()
        guard unzip.terminationStatus == 0 else { throw InstallerError.badDownload("the download couldn't be unpacked.") }

        let mod = folder.appendingPathComponent("mod")
        guard let version = Installer.modVersion(at: mod), version != "unknown" else {
            throw InstallerError.badDownload("the download doesn't contain the overlay.")
        }
        return mod
    }
}
