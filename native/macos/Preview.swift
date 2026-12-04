// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

import AppKit
import WebKit

// Stdout is a JSON-lines protocol consumed by quicklook.js; diagnostics use messages
// instead of arbitrary stdout text so the Node adapter can parse each complete line.
func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

final class PreviewPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func cancelOperation(_ sender: Any?) { close() }
}

// AppKit owns the window and WKWebView. The injected acquireVsCodeApi shim keeps
// panel.js portable by forwarding its narrow message protocol through WebKit.
final class PreviewHost: NSObject, NSApplicationDelegate, NSWindowDelegate,
                         WKScriptMessageHandler, WKNavigationDelegate {
    private var panel: PreviewPanel!
    private var webview: WKWebView!
    private var input = Data()
    private var pending: [[String: Any]] = []
    private var loaded = false
    private var shuttingDown = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let controller = WKUserContentController()
        controller.add(self, name: "devicePreview")
        let bridge = """
        window.acquireVsCodeApi = () => ({
          postMessage: value => window.webkit.messageHandlers.devicePreview.postMessage(value)
        });
        """
        controller.addUserScript(WKUserScript(source: bridge,
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = controller
        configuration.websiteDataStore = .nonPersistent()
        webview = WKWebView(frame: .zero, configuration: configuration)
        webview.navigationDelegate = self
        panel = PreviewPanel(contentRect: NSRect(x: 0, y: 0, width: 760, height: 660),
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered, defer: false)
        panel.title = "Zephyr Build Lens"
        panel.delegate = self
        panel.contentView = webview
        panel.minSize = NSSize(width: 480, height: 360)
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
        panel.center()
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                guard let self = self else { return }
                if data.isEmpty { self.shutdown(); return }
                self.input.append(data)
                while let end = self.input.firstIndex(of: 10) {
                    let line = self.input[..<end]
                    self.input.removeSubrange(...end)
                    guard let object = try? JSONSerialization.jsonObject(with: line),
                          let message = object as? [String: Any] else {
                        emit(["type": "host-error", "text": "Invalid preview protocol message"])
                        self.shutdown()
                        return
                    }
                    self.receive(message)
                }
            }
        }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53 { self?.panel.close(); return nil }
            return event
        }
        emit(["type": "host-ready", "surface": "macos-panel", "protocol": 1])
    }

    private func receive(_ message: [String: Any]) {
        switch message["command"] as? String {
        case "render":
            guard let html = message["html"] as? String else { return }
            loaded = false
            pending.removeAll()
            panel.title = message["title"] as? String ?? "Zephyr Build Lens"
            webview.loadHTMLString(html, baseURL: nil)
            panel.orderFrontRegardless()
        case "post":
            guard let value = message["value"] as? [String: Any] else { return }
            if loaded { post(value) } else { pending.append(value) }
        case "show": panel.orderFrontRegardless()
        case "close": panel.close()
        default: emit(["type": "host-error", "text": "Unknown preview command"])
        }
    }

    private func post(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value),
              let json = String(data: data, encoding: .utf8) else { return }
        webview.evaluateJavaScript("window.dispatchEvent(new MessageEvent('message',{data:\(json)}))")
    }

    func userContentController(_ controller: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let value = message.body as? [String: Any] else { return }
        emit(["type": "webview-message", "value": value])
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        pending.forEach(post)
        pending.removeAll()
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // The renderer is self-contained. Source navigation goes through the validated IPC bridge.
        decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        emit(["type": "host-error", "text": "Preview renderer terminated; open Preview again"])
        shutdown()
    }

    func windowWillClose(_ notification: Notification) { shutdown() }

    private func shutdown() {
        if shuttingDown { return }
        shuttingDown = true
        FileHandle.standardInput.readabilityHandler = nil
        emit(["type": "closed"])
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let host = PreviewHost()
app.delegate = host
app.run()
