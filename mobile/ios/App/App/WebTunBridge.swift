import Foundation
import LocalAuthentication
import SafariServices
import UIKit
import UserNotifications
import WebKit

private struct DownloadMeta {
    let bridgeId: String
    let jobId: String
    let name: String
    var lastEmit: TimeInterval
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class WebTunBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate, URLSessionDownloadDelegate {
    private static let handlerName = "webtunMobile"
    private static let launcherOrigin = "capacitor://localhost"
    private static let prefsGraceKey = "webtun_bio_grace"
    private static let prefsBgAtKey = "webtun_bg_at"
    private static let staleAgeSeconds: TimeInterval = 3600
    private static let blockedQueryKeys: Set<String> = ["pin", "token", "access_token", "auth", "safetoken"]
    private static let allowedDownloadHeaders: Set<String> = ["x-pin-token", "range", "accept", "if-range"]

    private weak var webView: WKWebView?
    private weak var hostViewController: UIViewController?
    private weak var previousNavDelegate: WKNavigationDelegate?
    private var activeHostOrigin: String = WebTunBridge.launcherOrigin
    private var activeDownloads: [String: URLSessionDownloadTask] = [:]
    private var downloadMetaByTask: [Int: DownloadMeta] = [:]
    private let downloadLock = NSLock()
    private let storeBuild: Bool
    private var bioInFlight = false
    private lazy var downloadSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 3600
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    init(webView: WKWebView, viewController: UIViewController, storeBuild: Bool = true) {
        self.webView = webView
        self.hostViewController = viewController
        self.storeBuild = storeBuild
        super.init()
        cleanupStaleTempFiles()
        registerLifecycleObservers()
        configure()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        downloadSession.invalidateAndCancel()
        let wv = webView
        DispatchQueue.main.async {
            wv?.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
        }
    }

    private func registerLifecycleObservers() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    @objc private func onDidEnterBackground() {
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.prefsBgAtKey)
        cleanupStaleTempFiles()
    }

    @objc private func onDidBecomeActive() {
        enforceBiometricLockIfDue()
    }

    private func enforceBiometricLockIfDue() {
        guard !bioInFlight else { return }
        let graceStr = UserDefaults.standard.string(forKey: Self.prefsGraceKey) ?? "off"
        guard graceStr != "off", let graceSec = TimeInterval(graceStr) else { return }
        let bgAt = UserDefaults.standard.double(forKey: Self.prefsBgAtKey)
        guard bgAt > 0, (Date().timeIntervalSince1970 - bgAt) >= graceSec else { return }

        let ctx = LAContext()
        var error: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return }
        bioInFlight = true
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock your WebTun session") { success, _ in
            DispatchQueue.main.async {
                self.bioInFlight = false
                if success {
                    UserDefaults.standard.set(0, forKey: Self.prefsBgAtKey)
                } else {
                    UserDefaults.standard.set(0, forKey: Self.prefsBgAtKey)
                    self.openHostLauncher(offlineMessage: nil)
                }
            }
        }
    }

    private func cleanupStaleTempFiles() {
        let tmp = FileManager.default.temporaryDirectory
        guard let urls = try? FileManager.default.contentsOfDirectory(at: tmp, includingPropertiesForKeys: [.contentModificationDateKey]) else {
            return
        }
        let cutoff = Date().addingTimeInterval(-Self.staleAgeSeconds)
        for u in urls {
            let name = u.lastPathComponent
            guard name.hasPrefix("wt_dl_") || name.hasPrefix("wt_exp_") else { continue }
            if let mod = try? u.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, mod < cutoff {
                try? FileManager.default.removeItem(at: u)
            }
        }
    }

    private func configure() {
        guard let webView else { return }
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "2.5.1"
        let controller = webView.configuration.userContentController
        // Remove before re-adding so switchHost/openHostLauncher never throws duplicate handler exception.
        controller.removeScriptMessageHandler(forName: Self.handlerName)
        controller.add(WeakScriptMessageHandler(self), name: Self.handlerName)

        // Inject frozen bridge only on the launcher or exact active server origin.
        let source = """
        (function(){
          if (window.webtunMobile) return;
          var _allowed = [\(Self.jsonString(Self.launcherOrigin)), \(Self.jsonString(activeHostOrigin))];
          if (_allowed.indexOf(window.location.origin) === -1) return;
          var _p = Object.create(null);
          var _id = 0;
          function _call(cmd, args) {
            return new Promise(function(res, rej) {
              var id = String(++_id);
              _p[id] = { res: res, rej: rej };
              try {
                window.webkit.messageHandlers.\(Self.handlerName).postMessage({ id: id, cmd: cmd, args: args || {} });
              } catch (e) {
                delete _p[id];
                rej(e);
              }
            });
          }
          window.__webtunMobileResolve = function(id, ok, val) {
            var h = _p[id];
            if (!h) return;
            delete _p[id];
            if (ok) h.res(val); else h.rej(new Error(String(val || 'Bridge error')));
          };
          var api = {
            platform: 'ios',
            appVersion: \(Self.jsonString(version)),
            storeBuild: \(storeBuild ? "true" : "false"),
            openHostLauncher: function() { return _call('openHostLauncher'); },
            switchHost: function(url) { return _call('switchHost', { url: String(url || '') }); },
            probeHost: function(url) { return _call('probeHost', { url: String(url || '') }); },
            haptic: function(kind) { return _call('haptic', { kind: String(kind || 'light') }); },
            setKeepAwake: function(enabled) { return _call('setKeepAwake', { enabled: !!enabled }); },
            setBiometricGrace: function(grace) { return _call('setBiometricGrace', { grace: String(grace || 'off') }); },
            downloadUrl: function(url, name, mime, headers, opts) {
              return _call('downloadUrl', {
                url: String(url || ''),
                name: String(name || 'download'),
                mime: String(mime || ''),
                headers: headers || {},
                jobId: (opts && opts.jobId) || ''
              });
            },
            cancelDownload: function(jobId) { return _call('cancelDownload', { jobId: String(jobId || '') }); },
            saveFile: function(name, base64, mime, opts) {
              return _call('saveFile', {
                name: String(name || 'export'),
                base64: String(base64 || ''),
                mime: String(mime || 'application/octet-stream'),
                sensitive: !!(opts && opts.sensitive)
              });
            },
            shareText: function(title, text) { return _call('shareText', { title: String(title || ''), text: String(text || '') }); },
            notify: function(title, body) { return _call('notify', { title: String(title || ''), body: String(body || '') }); },
            openExternal: function(url) { return _call('openExternal', { url: String(url || '') }); },
            clearCache: function() { return _call('clearCache'); }
          };
          Object.defineProperty(window, 'webtunMobile', { value: Object.freeze(api), writable: false, configurable: false });
        })();
        """

        controller.removeAllUserScripts()
        let script = WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        controller.addUserScript(script)

        // Preserve Capacitor's existing navigationDelegate so unhandled callbacks still forward.
        if previousNavDelegate == nil && webView.navigationDelegate !== self {
            previousNavDelegate = webView.navigationDelegate
        }
        webView.navigationDelegate = self
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard navigationAction.targetFrame?.isMainFrame == true,
              let url = navigationAction.request.url else {
            if let prev = previousNavDelegate, prev.responds(to: #selector(WKNavigationDelegate.webView(_:decidePolicyFor:decisionHandler:))) {
                prev.webView?(webView, decidePolicyFor: navigationAction, decisionHandler: decisionHandler)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        if url.scheme?.lowercased() == "mailto" {
            DispatchQueue.main.async {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
            decisionHandler(.cancel)
            return
        }
        guard let origin = Self.extractOrigin(url) else {
            decisionHandler(.cancel)
            return
        }
        if origin == Self.launcherOrigin {
            if let prev = previousNavDelegate, prev.responds(to: #selector(WKNavigationDelegate.webView(_:decidePolicyFor:decisionHandler:))) {
                prev.webView?(webView, decidePolicyFor: navigationAction, decisionHandler: decisionHandler)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        if origin == activeHostOrigin {
            decisionHandler(.allow)
            return
        }
        openSafariSheet(url: url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        previousNavDelegate?.webView?(webView, didFinish: navigation)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        previousNavDelegate?.webView?(webView, didFail: navigation, withError: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        previousNavDelegate?.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName,
              message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let cmd = body["cmd"] as? String else {
            return
        }

        let secOrigin = message.frameInfo.securityOrigin
        let callerOrigin = Self.formatOrigin(scheme: secOrigin.protocol, host: secOrigin.host, port: secOrigin.port)
        guard callerOrigin == Self.launcherOrigin || callerOrigin == activeHostOrigin else {
            return
        }

        let args = body["args"] as? [String: Any] ?? [:]

        switch cmd {
        case "openHostLauncher":
            openHostLauncher(offlineMessage: nil)
            reply(id: id, ok: true, json: "true")

        case "switchHost":
            guard let raw = args["url"] as? String,
                  let validated = Self.validateHttpOrigin(raw) else {
                reply(id: id, ok: false, error: "Invalid or unsafe server URL")
                return
            }
            let targetString = Self.hasNewTermShortcut(raw) ? (validated + "/?newTerm=1") : validated
            guard let url = URL(string: targetString) else {
                reply(id: id, ok: false, error: "Invalid server URL")
                return
            }
            activeHostOrigin = validated
            DispatchQueue.main.async {
                self.configure()
                self.webView?.load(URLRequest(url: url))
            }
            reply(id: id, ok: true, json: "true")

        case "setBiometricGrace":
            let grace = args["grace"] as? String ?? "off"
            if ["off", "0", "60", "300"].contains(grace) {
                UserDefaults.standard.set(grace, forKey: Self.prefsGraceKey)
            }
            reply(id: id, ok: true, json: "true")

        case "probeHost":
            guard let raw = args["url"] as? String,
                  let validated = Self.validateHttpOrigin(raw),
                  let url = URL(string: validated + "/api/auth/required") else {
                reply(id: id, ok: true, json: #"{"online":false,"error":"Invalid URL"}"#)
                return
            }
            probeHost(id: id, url: url)

        case "haptic":
            let kind = args["kind"] as? String ?? "light"
            DispatchQueue.main.async {
                switch kind {
                case "warning":
                    UINotificationFeedbackGenerator().notificationOccurred(.warning)
                case "heavy":
                    UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
                case "medium":
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                default:
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
            }
            reply(id: id, ok: true, json: "true")

        case "setKeepAwake":
            let enabled = args["enabled"] as? Bool ?? false
            DispatchQueue.main.async {
                UIApplication.shared.isIdleTimerDisabled = enabled
            }
            reply(id: id, ok: true, json: "true")

        case "downloadUrl":
            guard let urlStr = args["url"] as? String,
                  let url = URL(string: urlStr),
                  let origin = Self.extractOrigin(url),
                  origin == callerOrigin else {
                reply(id: id, ok: true, json: #"{"ok":false,"error":"Cross-origin download blocked"}"#)
                return
            }
            let name = Self.sanitizeFilename(args["name"] as? String ?? "download")
            let jobId = args["jobId"] as? String ?? ""
            let headers = args["headers"] as? [String: String] ?? [:]
            downloadUrl(id: id, url: url, name: name, headers: headers, jobId: jobId)

        case "cancelDownload":
            let jobId = args["jobId"] as? String ?? ""
            downloadLock.lock()
            let task = activeDownloads.removeValue(forKey: jobId)
            downloadLock.unlock()
            task?.cancel()
            reply(id: id, ok: true, json: "true")

        case "saveFile":
            let name = Self.sanitizeFilename(args["name"] as? String ?? "export")
            let b64 = args["base64"] as? String ?? ""
            let sensitive = args["sensitive"] as? Bool ?? false
            guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
                reply(id: id, ok: false, error: "Invalid file encoding")
                return
            }
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("wt_exp_\(UUID().uuidString)_\(name)")
            do {
                try data.write(to: tmp, options: .atomic)
                presentShareSheet(items: [tmp], title: name, sensitive: sensitive) { cancelled in
                    if cancelled {
                        self.reply(id: id, ok: true, json: #"{"ok":false,"cancelled":true}"#)
                    } else {
                        self.reply(id: id, ok: true, json: "true")
                    }
                }
            } catch {
                reply(id: id, ok: false, error: "Failed to save file")
            }

        case "shareText":
            let text = args["text"] as? String ?? ""
            presentShareSheet(items: [text], title: nil, sensitive: false) { _ in
                self.reply(id: id, ok: true, json: "true")
            }

        case "notify":
            let title = args["title"] as? String ?? "WebTun"
            let bodyText = args["body"] as? String ?? ""
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = bodyText
            let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
            reply(id: id, ok: true, json: "true")

        case "openExternal":
            guard let raw = args["url"] as? String,
                  let url = URL(string: raw),
                  Self.extractOrigin(url) != nil else {
                reply(id: id, ok: false, error: "Blocked external URL scheme")
                return
            }
            openSafariSheet(url: url)
            reply(id: id, ok: true, json: "true")

        case "clearCache":
            // Only remove HTTP/SW caches — preserve localStorage, IndexedDB, and cookies.
            let cacheOnlyTypes: Set<String> = [
                WKWebsiteDataTypeDiskCache,
                WKWebsiteDataTypeMemoryCache,
                WKWebsiteDataTypeFetchCache,
                WKWebsiteDataTypeServiceWorkerRegistrations,
            ]
            WKWebsiteDataStore.default().removeData(ofTypes: cacheOnlyTypes, modifiedSince: .distantPast) {
                self.reply(id: id, ok: true, json: "true")
            }

        default:
            reply(id: id, ok: false, error: "Unknown bridge method")
        }
    }

    func openHostLauncher(offlineMessage: String?) {
        activeHostOrigin = Self.launcherOrigin
        var components = URLComponents(string: Self.launcherOrigin + "/index.html")
        if let msg = offlineMessage, !msg.isEmpty {
            components?.queryItems = [URLQueryItem(name: "offline", value: msg)]
        }
        guard let url = components?.url else { return }
        DispatchQueue.main.async {
            self.configure()
            self.webView?.load(URLRequest(url: url))
        }
    }

    private func probeHost(id: String, url: URL) {
        let start = Date()
        var req = URLRequest(url: url, timeoutInterval: 5)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { _, resp, err in
            let ms = Int(Date().timeIntervalSince(start) * 1000)
            if err != nil {
                self.reply(id: id, ok: true, json: #"{"online":false,"error":"Unreachable"}"#)
                return
            }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let ok = (200..<400).contains(code)
            let json = ok
                ? "{\"online\":true,\"ms\":\(ms)}"
                : "{\"online\":false,\"error\":\"HTTP \(code)\"}"
            self.reply(id: id, ok: true, json: json)
        }.resume()
    }

    private func downloadUrl(id: String, url: URL, name: String, headers: [String: String], jobId: String) {
        var req = URLRequest(url: url, timeoutInterval: 60)
        for (k, v) in headers {
            if Self.allowedDownloadHeaders.contains(k.lowercased()) && !v.contains("\r") && !v.contains("\n") {
                req.setValue(v, forHTTPHeaderField: k)
            }
        }
        let task = downloadSession.downloadTask(with: req)
        downloadLock.lock()
        downloadMetaByTask[task.taskIdentifier] = DownloadMeta(bridgeId: id, jobId: jobId, name: name, lastEmit: 0)
        if !jobId.isEmpty { activeDownloads[jobId] = task }
        downloadLock.unlock()
        task.resume()
    }

    // MARK: - URLSessionDownloadDelegate (live progress events)
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        downloadLock.lock()
        guard var meta = downloadMetaByTask[downloadTask.taskIdentifier] else {
            downloadLock.unlock()
            return
        }
        let now = Date().timeIntervalSince1970
        let shouldEmit = !meta.jobId.isEmpty && (now - meta.lastEmit) > 0.15
        if shouldEmit {
            meta.lastEmit = now
            downloadMetaByTask[downloadTask.taskIdentifier] = meta
        }
        downloadLock.unlock()
        if shouldEmit {
            emitProgress(jobId: meta.jobId, loaded: totalBytesWritten, total: max(0, totalBytesExpectedToWrite))
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        downloadLock.lock()
        guard let meta = downloadMetaByTask.removeValue(forKey: downloadTask.taskIdentifier) else {
            downloadLock.unlock()
            return
        }
        if !meta.jobId.isEmpty { activeDownloads.removeValue(forKey: meta.jobId) }
        downloadLock.unlock()

        let http = downloadTask.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            reply(id: meta.bridgeId, ok: true, json: "{\"ok\":false,\"error\":\"HTTP \(code)\"}")
            return
        }
        var finalName = meta.name
        let ct = http?.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        let disp = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        if (ct.contains("application/zip") || disp.contains(".zip")) && !finalName.lowercased().hasSuffix(".zip") {
            finalName += ".zip"
        }
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("wt_dl_\(UUID().uuidString)_\(finalName)")
        do {
            try FileManager.default.moveItem(at: location, to: dest)
            let size = (try? FileManager.default.attributesOfItem(atPath: dest.path)[.size] as? Int64) ?? 0
            if !meta.jobId.isEmpty {
                emitProgress(jobId: meta.jobId, loaded: size, total: size)
            }
            presentShareSheet(items: [dest], title: finalName, sensitive: false) { _ in
                self.reply(id: meta.bridgeId, ok: true, json: "{\"ok\":true,\"bytes\":\(size)}")
            }
        } catch {
            reply(id: meta.bridgeId, ok: true, json: #"{"ok":false,"error":"Failed to store download"}"#)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        downloadLock.lock()
        guard let meta = downloadMetaByTask.removeValue(forKey: task.taskIdentifier) else {
            downloadLock.unlock()
            return
        }
        if !meta.jobId.isEmpty { activeDownloads.removeValue(forKey: meta.jobId) }
        downloadLock.unlock()

        let nsErr = error as NSError
        if nsErr.code == NSURLErrorCancelled {
            reply(id: meta.bridgeId, ok: true, json: #"{"ok":false,"cancelled":true}"#)
        } else {
            reply(id: meta.bridgeId, ok: true, json: #"{"ok":false,"error":"Download failed"}"#)
        }
    }

    private func emitProgress(jobId: String, loaded: Int64, total: Int64) {
        let js = "window.dispatchEvent(new CustomEvent('webtun-mobile-download-progress',{detail:{jobId:\(Self.jsonString(jobId)),loaded:\(loaded),total:\(total)}}));"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func presentShareSheet(items: [Any], title: String?, sensitive: Bool, completion: @escaping (Bool) -> Void) {
        DispatchQueue.main.async {
            guard let vc = self.hostViewController else {
                completion(false)
                return
            }
            let show = {
                let activity = UIActivityViewController(activityItems: items, applicationActivities: nil)
                // Required on iPadOS to prevent NSGenericException crash.
                if let pop = activity.popoverPresentationController {
                    pop.sourceView = vc.view
                    pop.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 1, height: 1)
                    pop.permittedArrowDirections = []
                }
                vc.present(activity, animated: true) { completion(false) }
            }
            if sensitive {
                let label = title ?? "this file"
                let alert = UIAlertController(
                    title: "Sensitive File",
                    message: "This file (\(label)) may contain an unencrypted private key. Share only to a trusted destination.",
                    preferredStyle: .alert
                )
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in
                    for case let url as URL in items where url.lastPathComponent.hasPrefix("wt_exp_") {
                        try? FileManager.default.removeItem(at: url)
                    }
                    completion(true)
                })
                alert.addAction(UIAlertAction(title: "Continue", style: .default) { _ in show() })
                vc.present(alert, animated: true)
            } else {
                show()
            }
        }
    }

    private func openSafariSheet(url: URL) {
        DispatchQueue.main.async {
            let sf = SFSafariViewController(url: url)
            self.hostViewController?.present(sf, animated: true)
        }
    }

    private func reply(id: String, ok: Bool, json: String) {
        let js = "window.__webtunMobileResolve&&window.__webtunMobileResolve(\(Self.jsonString(id)),\(ok ? "true" : "false"),\(json));"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func reply(id: String, ok: Bool, error: String) {
        reply(id: id, ok: ok, json: Self.jsonString(error))
    }

    private static func jsonString(_ str: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [str]),
              let raw = String(data: data, encoding: .utf8),
              raw.count >= 2 else {
            return "\"\""
        }
        return String(raw.dropFirst().dropLast())
    }

    private static func formatOrigin(scheme: String, host: String, port: Int) -> String {
        let s = scheme.lowercased()
        let h = host.lowercased()
        let isDefault = (port == 0) || (s == "http" && port == 80) || (s == "https" && port == 443)
        return isDefault ? "\(s)://\(h)" : "\(s)://\(h):\(port)"
    }

    private static func extractOrigin(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              scheme == "https" || scheme == "http" || scheme == "capacitor" else {
            return nil
        }
        return formatOrigin(scheme: scheme, host: host, port: url.port ?? 0)
    }

    private static func validateHttpOrigin(_ raw: String) -> String? {
        guard let url = URL(string: raw),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            return nil
        }
        if let items = components.queryItems {
            for item in items where blockedQueryKeys.contains(item.name.lowercased()) {
                return nil
            }
        }
        return extractOrigin(url)
    }

    private static func hasNewTermShortcut(_ raw: String) -> Bool {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return false
        }
        guard components.path.isEmpty || components.path == "/" else { return false }
        return components.queryItems?.contains(where: { $0.name == "newTerm" && $0.value == "1" }) ?? false
    }

    private static func sanitizeFilename(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let cleaned = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let s = String(cleaned)
        return s.isEmpty ? "download" : s
    }
}
