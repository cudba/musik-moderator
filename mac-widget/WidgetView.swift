import AppKit
import SwiftUI

// Moves the window. SwiftUI keeps mouse clicks to itself, so the window doesn't notice them on its own.
struct DragArea: NSViewRepresentable {
    final class DragView: NSView {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    }

    func makeNSView(context: Context) -> DragView { DragView() }
    func updateNSView(_ view: DragView, context: Context) {}
}

struct WidgetView: View {
    @ObservedObject var player: Player
    private static let portraitWidth: CGFloat = 180
    private static let sideInfoWidth: CGFloat = 310

    static func size(isPortrait: Bool, isExpanded: Bool, showsCover: Bool) -> CGSize {
        if isPortrait {
            // The info opens next to the cover. Without the cover there is not enough height for that, so it opens below.
            if showsCover { return CGSize(width: portraitWidth + (isExpanded ? sideInfoWidth : 0), height: 256) }
            return isExpanded ? CGSize(width: sideInfoWidth, height: 440) : CGSize(width: portraitWidth, height: 92)
        }
        // Without the cover it is narrower, but the info keeps its width
        return CGSize(width: showsCover || isExpanded ? 344 : 292, height: isExpanded ? 440 : 60)
    }
    private let accent = Color(red: 0.95, green: 0.60, blue: 0.37)

    var body: some View {
        Group {
            if player.isPortrait { portraitLayout } else { landscapeLayout }
        }
        // Fills the window, so the shape grows together with it
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: player.isPortrait ? (player.opensToTheLeft ? .topTrailing : .topLeading) : .top)
        .background(Color(red: 0.09, green: 0.085, blue: 0.08).opacity(0.96))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(.white.opacity(0.12)))
        .environment(\.colorScheme, .dark)
    }

    private var landscapeLayout: some View {
        VStack(spacing: 0) {
            bar
            if player.isExpanded {
                Divider().opacity(0.6)
                InfoView(player: player)
            }
        }
    }

    @ViewBuilder private var portraitLayout: some View {
        if player.showsCover {
            HStack(spacing: 0) {
                if player.isExpanded && player.opensToTheLeft { sideInfo }
                card.frame(width: Self.portraitWidth)
                if player.isExpanded && !player.opensToTheLeft { sideInfo }
            }
        } else {
            VStack(spacing: 0) {
                card.frame(height: 92)
                if player.isExpanded {
                    Divider().opacity(0.6)
                    InfoView(player: player)
                }
            }
        }
    }

    // Always as wide as in the end, so the text doesn't rearrange while the window grows
    private var sideInfo: some View {
        InfoView(player: player)
            .frame(width: Self.sideInfoWidth)
            .overlay(alignment: player.opensToTheLeft ? .trailing : .leading) { Divider().opacity(0.6) }
    }

    private var card: some View {
        VStack(spacing: 6) {
            if player.showsCover { coverButton(size: 160) }
            texts
            buttons
        }
        .padding(10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(DragArea())
    }

    private var bar: some View {
        HStack(spacing: 10) {
            if player.showsCover { coverButton(size: 42) }
            texts
            buttons
        }
        .padding(.leading, player.showsCover ? 9 : 14)
        .padding(.trailing, 9)
        .frame(maxWidth: .infinity)
        .frame(height: 60)
        .background(DragArea())
    }

    private var texts: some View {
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
        .allowsHitTesting(false) // Clicks go through to the drag area
    }

    private var buttons: some View {
        HStack(spacing: 0) {
            if let song = player.state?.song {
                iconButton(song.isLiked ? "heart.fill" : "heart", song.isLiked ? "Remove like" : "Like", color: song.isLiked ? accent : .primary) { player.send("toggle-like") }
                iconButton(song.isPaused ? "play.fill" : "pause.fill", song.isPaused ? "Play" : "Pause") { player.send("toggle-play") }
                iconButton("forward.fill", "Next song") { player.send("next") }
            }
            if player.state?.song != nil || player.isExpanded {
                iconButton(player.isExpanded ? "info.circle.fill" : "info.circle", player.isExpanded ? "Hide info" : "Show info", color: player.isExpanded ? accent : .primary) {
                    player.isExpanded.toggle()
                    if player.isExpanded { Task { await player.refreshInfo() } }
                }
            }
            if let state = player.state { onAirButton(isOnAir: state.isOnAir) }
        }
    }

    private func coverButton(size: CGFloat) -> some View {
        Button { player.showYouTubeMusic() } label: { cover.frame(width: size, height: size).clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous)) }
            .buttonStyle(.plain)
            .help(player.state?.song.map { "\($0.title) – \($0.artist)" } ?? "Show YouTube Music")
    }

    private var cover: some View {
        AsyncImage(url: URL(string: player.state?.song?.imageUrl ?? "")) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            Color.white.opacity(0.08).overlay(Image(systemName: "radio").foregroundStyle(.secondary))
        }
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

    private func iconButton(_ symbol: String, _ label: String, color: Color = .primary, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 12)).foregroundStyle(color).frame(width: 25, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(label).accessibilityLabel(label)
    }
}
