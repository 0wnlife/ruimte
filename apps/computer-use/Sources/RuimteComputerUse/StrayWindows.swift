import ApplicationServices
import ComputerUseCore

/// The windows a person let stick out past the edge of a screen. An app pulls such a window back in when any screen
/// comes or goes, also one that is nowhere near it, so the agents' screen puts them back after it does either.
@MainActor
struct StrayWindows {
    /// An app moves its windows a moment after the screens changed, and may do so again.
    private static let watching = 30

    private let windows: [StackedWindow]

    init(past screens: [CGRect], except guests: Set<CGWindowID>) {
        windows = WindowCapture.stack(includingOtherSpaces: true).filter {
            $0.layer == 0 && $0.alpha > 0 && $0.frame.width > 50 && $0.frame.height > 50 && $0.pid != getpid()
                && !guests.contains($0.id) && AgentScreenPlan.sticksOut($0.frame, of: screens)
        }
    }

    func putBack() async {
        var elements: [CGWindowID: HeldElement] = [:]
        for _ in 0..<Self.watching where !windows.isEmpty {
            for window in windows {
                // Another size is no pull back into view but something the app or the person did.
                guard let now = WindowCapture.window(id: window.id, pid: window.pid)?.frame, now.size == window.frame.size,
                      now.origin != window.frame.origin else {
                    continue
                }
                if elements[window.id] == nil {
                    let (pid, id) = (window.pid, window.id)
                    elements[id] = await AX.offMain { WindowKeeper.windows(of: pid, hidden: [id])[id] }
                }
                if let element = elements[window.id] {
                    let origin = window.frame.origin
                    _ = await AX.offMain { AX.place(element.element, at: origin) }
                }
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }
}
