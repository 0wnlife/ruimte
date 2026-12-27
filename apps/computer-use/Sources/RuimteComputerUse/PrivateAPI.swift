import ApplicationServices

/// Functions of macOS without a header, looked up once. Each is optional: a macOS that drops one leaves the helper
/// with what the public API can do.
enum PrivateAPI {
    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

    private static let getWindow: GetWindow? = {
        // RTLD_DEFAULT, which Swift does not import.
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
            return nil
        }
        return unsafeBitCast(symbol, to: GetWindow.self)
    }()

    /// The window server's number of an accessibility window.
    static func windowNumber(of element: AXUIElement) -> CGWindowID? {
        var number: CGWindowID = 0
        guard let getWindow, getWindow(element, &number) == .success, number != 0 else {
            return nil
        }
        return number
    }
}
