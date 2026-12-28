import AppKit
import SwiftUI

struct Song: Decodable, Equatable {
    let videoId: String
    let title: String
    let artist: String
    let imageUrl: String
    let isPaused: Bool
    var isLiked: Bool
    let isAi: Bool
}

struct WidgetState: Decodable {
    let isConnected: Bool
    var song: Song?
    let isRadioRunning: Bool
    var isOnAir: Bool
    let talkingHost: String
}

struct Fact: Decodable, Hashable {
    let label: String
    let value: String
}

struct Article: Decodable {
    struct Section: Decodable {
        let heading: String
        let text: String
    }
    let title: String
    let source: String
    let sections: [Section]
}

struct SongInfo: Decodable {
    let videoId: String
    let isComplete: Bool
    let songFacts: [Fact]
    let artistFacts: [Fact]
    let songArticle: Article?
    let albumArticle: Article?
    let artistArticle: Article?
}

// Asks the local service once a second what is playing, and sends the buttons to it.
@MainActor
final class Player: ObservableObject {
    @Published var state: WidgetState?
    @Published var info: SongInfo?
    @Published var isExpanded = false {
        didSet { if isExpanded != oldValue { onSizeChange() } }
    }
    @Published var isPortrait = UserDefaults.standard.bool(forKey: "isPortrait") {
        didSet {
            UserDefaults.standard.set(isPortrait, forKey: "isPortrait")
            onSizeChange()
        }
    }
    @Published var showsCover = UserDefaults.standard.object(forKey: "showsCover") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(showsCover, forKey: "showsCover")
            onSizeChange()
        }
    }
    // In portrait mode the info opens to the side that has more room
    @Published var opensToTheLeft = false
    var onSizeChange: () -> Void = {}
    var onSongChange: () -> Void = {}
    private let baseUrl = ProcessInfo.processInfo.environment["RADIO_URL"] ?? "http://127.0.0.1:26540"
    private var ignoreLikeUntil = Date.distantPast

    func start() {
        Task {
            while true {
                await refresh()
                if isExpanded { await refreshInfo() }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func refresh() async {
        var request = URLRequest(url: URL(string: "\(baseUrl)/widget")!)
        request.timeoutInterval = 4
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              var newState = try? JSONDecoder().decode(WidgetState.self, from: data) else {
            state = nil
            return
        }
        let oldSong = state?.song
        // The page needs a moment to confirm a like, until then keep showing what was clicked
        if let oldSong, oldSong.videoId == newState.song?.videoId, Date() < ignoreLikeUntil {
            newState.song?.isLiked = oldSong.isLiked
        }
        state = newState
        if let newSong = newState.song, newSong.videoId != oldSong?.videoId { onSongChange() }
    }

    func refreshInfo() async {
        guard let videoId = state?.song?.videoId else {
            info = nil
            return
        }
        if info?.videoId != videoId { info = nil }
        if info?.isComplete == true { return }
        var request = URLRequest(url: URL(string: "\(baseUrl)/widget/info")!)
        request.timeoutInterval = 4
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let newInfo = try? JSONDecoder().decode(SongInfo.self, from: data), newInfo.videoId == state?.song?.videoId else { return }
        info = newInfo
    }

    func showYouTubeMusic() {
        send("show-tab")
        NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/Zen.app"))
    }

    func send(_ type: String, isEnabled: Bool? = nil) {
        if type == "on-air", let isEnabled { state?.isOnAir = isEnabled }
        if type == "toggle-like" {
            state?.song?.isLiked.toggle()
            ignoreLikeUntil = Date().addingTimeInterval(2.5)
        }
        var body: [String: Any] = ["type": type]
        if let isEnabled { body["isEnabled"] = isEnabled }
        var request = URLRequest(url: URL(string: "\(baseUrl)/widget")!)
        request.httpMethod = "POST"
        request.setValue(baseUrl, forHTTPHeaderField: "Origin")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        Task { _ = try? await URLSession.shared.data(for: request) }
    }
}
