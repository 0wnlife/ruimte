import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum PNG {
    public static func data(_ image: CGImage) -> Data? {
        ImageData.encoded(image, as: .png)
    }

    public static func write(_ image: CGImage, to url: URL) throws {
        guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
            throw AgentError("could not create \(url.path)")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw AgentError("could not write \(url.path)")
        }
    }
}

public enum JPEG {
    /// Enough to read small text in a window, at about a tenth of the bytes of a PNG.
    public static let quality = 0.7

    public static func data(_ image: CGImage) -> Data? {
        ImageData.encoded(image, as: .jpeg, options: [kCGImageDestinationLossyCompressionQuality: quality])
    }
}

private enum ImageData {
    static func encoded(_ image: CGImage, as type: UTType, options: [CFString: Any] = [:]) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}

public struct CaptureResult: Sendable {
    public let path: String
    public let pixelWidth: Int
    public let pixelHeight: Int
    /// Top-left of the captured area in global screen points, the space AX and CGEvent use.
    public let origin: CGPoint
    public let pointSize: CGSize

    public init(path: String, pixelWidth: Int, pixelHeight: Int, origin: CGPoint, pointSize: CGSize) {
        self.path = path
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.origin = origin
        self.pointSize = pointSize
    }

    /// Screenshot pixels per screen point.
    public var scale: Double {
        pointSize.width > 0 ? Double(pixelWidth) / Double(pointSize.width) : 1
    }

    public func screenPoint(pixelX: Double, pixelY: Double) -> CGPoint {
        CGPoint(x: origin.x + pixelX / scale, y: origin.y + pixelY / scale)
    }

    public var json: [String: Any] {
        [
            "path": path,
            "width": pixelWidth,
            "height": pixelHeight,
            "scale": (scale * 10_000).rounded() / 10_000,
            "origin": ["x": Double(origin.x), "y": Double(origin.y)],
        ]
    }
}
