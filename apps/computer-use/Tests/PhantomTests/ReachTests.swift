import AppKit
import ComputerUseCore
@testable import Phantom
import Testing

/// The cursor's window is only as large as `reach` says, so a sign or ring past it would be cut off.
struct ReachTests {
    @MainActor
    @Test(arguments: PhantomState.allCases)
    func nothingIsDrawnPastTheReach(state: PhantomState) throws {
        let half: CGFloat = 100
        let directions: [ScrollDirection] = state == .scroll ? [.up, .down, .left, .right] : [.down]
        for direction in directions {
            for step in 0..<16 {
                var options = PhantomSnapshot.Options()
                options.time = Double(step) * 0.1
                options.scrollDirection = direction
                let image = try #require(PhantomSnapshot.render(size: CGSize(width: half * 2, height: half * 2), scale: 1) { stage in
                    stage.addSublayer(PhantomSnapshot.cursor(state, at: CGPoint(x: half, y: half), options: options))
                })
                #expect(farthest(in: image, from: half) <= PhantomCursor.reach, "\(state) at \(step)")
            }
        }
    }

    /// The largest horizontal or vertical distance of any painted pixel from the middle.
    private func farthest(in image: CGImage, from middle: CGFloat) -> CGFloat {
        guard let data = image.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else {
            return .infinity
        }
        var result: CGFloat = 0
        for y in 0..<image.height {
            for x in 0..<image.width where bytes[y * image.bytesPerRow + x * 4 + 3] > 0 {
                result = max(result, abs(CGFloat(x) + 0.5 - middle) + 0.5, abs(CGFloat(y) + 0.5 - middle) + 0.5)
            }
        }
        return result
    }
}

struct JourneyTests {
    private let journey = PhantomJourney(from: CGPoint(x: 0, y: 0), to: CGPoint(x: 300, y: 40), startedAt: 10, duration: 0.5)

    @Test func startsAndEndsWhereItShould() {
        #expect(journey.point(at: 10) == journey.start)
        #expect(journey.point(at: 10.5) == journey.end)
        #expect(journey.point(at: 60) == journey.end)
        #expect(journey.isUnderway(at: 10.4))
        #expect(!journey.isUnderway(at: 10.5))
    }

    @Test func movesAlongWithItsWindow() {
        let moved = journey.shifted(x: -40, y: 25)
        for time in [10, 10.2, 11] {
            let before = journey.point(at: time)
            let after = moved.point(at: time)
            #expect(abs(after.x - before.x + 40) < 0.001)
            #expect(abs(after.y - before.y - 25) < 0.001)
        }
    }

    @Test func aWayWithoutDurationIsAlreadyThere() {
        let there = PhantomJourney(from: .zero, to: CGPoint(x: 5, y: 5), startedAt: 10, duration: 0)
        #expect(there.point(at: 10) == there.end)
    }
}
