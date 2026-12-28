import SwiftUI

struct WidgetView: View {
    @ObservedObject var player: Player
    static let size = CGSize(width: 356, height: 60)
    static let expandedHeight: CGFloat = 440
    private let accent = Color(red: 0.95, green: 0.60, blue: 0.37)

    var body: some View {
        VStack(spacing: 0) {
            bar
            if player.isExpanded {
                Divider().opacity(0.6)
                InfoView(player: player)
            }
        }
        // Fills the window, so the shape grows together with it
        .frame(width: Self.size.width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Color(red: 0.09, green: 0.085, blue: 0.08).opacity(0.96))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(.white.opacity(0.12)))
        .environment(\.colorScheme, .dark)
    }

    private var bar: some View {
        HStack(spacing: 10) {
            Button { showYouTubeMusic() } label: { cover }
                .buttonStyle(.plain)
                .help("Show YouTube Music")
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(player.state?.song?.title ?? "Nothing playing").font(.system(size: 13, weight: .semibold)).lineLimit(1)
                    if player.state?.song?.isAi == true {
                        Text("AI").font(.system(size: 9, weight: .bold)).foregroundStyle(accent)
                            .padding(.horizontal, 4).overlay(RoundedRectangle(cornerRadius: 3).stroke(accent))
                    }
                }
                secondLine.font(.system(size: 11)).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 0) {
                if let song = player.state?.song {
                    iconButton(song.isLiked ? "heart.fill" : "heart", song.isLiked ? "Remove like" : "Like", color: song.isLiked ? accent : .primary) { player.send("toggle-like") }
                    iconButton(song.isPaused ? "play.fill" : "pause.fill", song.isPaused ? "Play" : "Pause") { player.send("toggle-play") }
                    iconButton("forward.fill", "Next song") { player.send("next") }
                }
                if let state = player.state { onAirButton(isOnAir: state.isOnAir) }
                if player.state?.song != nil || player.isExpanded {
                    iconButton(player.isExpanded ? "chevron.up" : "chevron.down", player.isExpanded ? "Hide info" : "Show info", size: 10, width: 20) {
                        player.isExpanded.toggle()
                        if player.isExpanded { Task { await player.refreshInfo() } }
                    }
                }
            }
        }
        .padding(.horizontal, 9)
        .frame(width: Self.size.width, height: Self.size.height)
    }

    private var cover: some View {
        AsyncImage(url: URL(string: player.state?.song?.imageUrl ?? "")) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            Color.white.opacity(0.08).overlay(Image(systemName: "radio").foregroundStyle(.secondary))
        }
        .frame(width: 42, height: 42)
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    @ViewBuilder private var secondLine: some View {
        if let state = player.state {
            if !state.talkingHost.isEmpty {
                HStack(spacing: 5) {
                    Circle().fill(.red).frame(width: 7, height: 7)
                    Text("\(state.talkingHost) is talking")
                }
            } else {
                Text(state.song?.artist ?? (state.isConnected ? "Play something in YouTube Music" : "YouTube Music is not open")).foregroundStyle(.secondary)
            }
        } else {
            Text("The radio service does not answer").foregroundStyle(.secondary)
        }
    }

    // Also starts the radio if it is not running yet
    private func onAirButton(isOnAir: Bool) -> some View {
        Button { player.send("on-air", isEnabled: !isOnAir) } label: {
            VStack(spacing: 3) {
                Circle().fill(isOnAir ? Color.red : Color.white.opacity(0.25)).frame(width: 8, height: 8)
                    .shadow(color: isOnAir ? .red : .clear, radius: 4)
                Text("ON AIR").font(.system(size: 7.5, weight: .bold)).foregroundStyle(isOnAir ? .primary : .secondary)
            }
            .frame(width: 36, height: 30).padding(.leading, 3).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(isOnAir ? "Hosts talk between the songs" : "Music only")
        .accessibilityLabel("On air").accessibilityValue(isOnAir ? "On" : "Off")
    }

    private func iconButton(_ symbol: String, _ label: String, color: Color = .primary, size: CGFloat = 12, width: CGFloat = 25, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: size)).foregroundStyle(color).frame(width: width, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(label).accessibilityLabel(label)
    }

    private func showYouTubeMusic() {
        player.send("show-tab")
        NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/Zen.app"))
    }
}
