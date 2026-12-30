import Capacitor
import UIKit

final class WebTunViewController: CAPBridgeViewController {
    private var webTunBridge: WebTunBridge?

    override open func capacitorDidLoad() {
        super.capacitorDidLoad()
        if let webView = bridge?.webView {
            #if DEBUG
            let isStoreBuild = false
            #elseif SIDELOAD_BUILD
            let isStoreBuild = false
            #else
            let isStoreBuild = true
            #endif
            webTunBridge = WebTunBridge(webView: webView, viewController: self, storeBuild: isStoreBuild)
        }
    }
}
