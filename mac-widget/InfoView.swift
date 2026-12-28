import SwiftUI

// The background info about the song and the artist, like in the radio view
struct InfoView: View {
    @ObservedObject var player: Player

    var body: some View {
        ScrollView {
            if player.state?.song == nil {
                hint("Info shows up here once a song is playing.")
            } else if let info = player.info {
                InfoContent(info: info, artist: player.state?.song?.artist ?? "")
            } else {
                loading
            }
        }
        .id(player.state?.song?.videoId) // Starts at the top again for every song
    }

    private var loading: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            hint("Loading info …")
        }
        .frame(maxWidth: .infinity).padding(.top, 30)
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(.system(size: 12)).foregroundStyle(.secondary).padding(14)
    }
}

struct InfoContent: View {
    let info: SongInfo
    let artist: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            heading("Song")
            factList(info.songFacts)
            articleText(info.songArticle)
            if let album = info.albumArticle {
                heading("Album: \(album.title)")
                articleText(album)
            }
            heading(artist)
            factList(info.artistFacts)
            articleText(info.artistArticle)
            if !info.isComplete {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading more …").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            } else if info.songArticle == nil && info.albumArticle == nil && info.artistArticle == nil {
                Text("No texts found about this song or artist.").font(.system(size: 12)).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func heading(_ text: String) -> some View {
        Text(text).font(.system(size: 13, weight: .semibold)).padding(.top, 2).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private func factList(_ facts: [Fact]) -> some View {
        if !facts.isEmpty {
            Grid(alignment: .topLeading, horizontalSpacing: 12, verticalSpacing: 3) {
                ForEach(facts, id: \.self) { fact in
                    GridRow {
                        Text(fact.label).foregroundStyle(.secondary)
                        Text(fact.value).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .font(.system(size: 12))
        }
    }

    @ViewBuilder private func articleText(_ article: Article?) -> some View {
        if let article {
            ForEach(Array(article.sections.enumerated()), id: \.offset) { index, section in
                // The first section is the overview and needs no heading
                if index > 0 { Text(section.heading).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary) }
                Text(section.text).font(.system(size: 12)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            }
            Text("Source: \(article.source)").font(.system(size: 10)).foregroundStyle(.tertiary)
        }
    }
}
