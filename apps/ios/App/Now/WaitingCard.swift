import Foundation
import RuimtePulsar

/// A card of Ruimte's own that waits on a person: what an agent asks that only a person decides, or a launch that waits
/// for approval.
enum WaitingCard: Hashable, Identifiable {
    case proposal(ChatProposal)
    case secret(SecretRequest)

    var id: String {
        switch self {
        case .proposal(let proposal): proposal.id
        case .secret(let request): "secret:\(request.requestId)"
        }
    }

    var createdAt: Double {
        switch self {
        case .proposal(let proposal): proposal.createdAt
        case .secret(let request): request.createdAt
        }
    }

    /// The chat that asks; nil for a launch of the project.
    var chatID: String? {
        switch self {
        case .proposal(let proposal): proposal.chatID
        case .secret(let request): request.nodeId
        }
    }

    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// One thing an entry waits on: what its CLI asks, or a card.
enum WaitingAsk: Hashable {
    case request(NowRequest)
    case card(WaitingCard)

    var createdAt: Double {
        switch self {
        case .request(let request): request.createdAt
        case .card(let card): card.createdAt
        }
    }
}

extension ProjectViewEntry {
    /// Everything it waits on, the oldest first, so a card that comes in never takes the place of the one being read.
    var asks: [WaitingAsk] {
        (requests.map(WaitingAsk.request) + cards.map(WaitingAsk.card)).sorted { $0.createdAt < $1.createdAt }
    }

    /// The request its card shows; nil while an older card stands in its place.
    var shownRequest: NowRequest? {
        if kind == "chat", case .request(let request) = asks.first { return request }
        return nil
    }
}
