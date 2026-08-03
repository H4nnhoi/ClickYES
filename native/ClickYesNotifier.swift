import AppKit
import Foundation
import UserNotifications

private enum ActionID {
    static let yes = "CLICKYES_YES"
    static let yesAnd = "CLICKYES_YES_AND"
    static let no = "CLICKYES_NO"
    static let category = "CLICKYES_APPROVAL"
}

private struct Request {
    let id: String
    let agent: String
    let title: String
    let body: String
    let risk: String
    let baseURL: String
    let lifetime: TimeInterval

    init?(arguments: [String]) {
        var values: [String: String] = [:]
        var index = 1
        while index + 1 < arguments.count {
            if arguments[index].hasPrefix("--") {
                values[arguments[index]] = arguments[index + 1]
                index += 2
            } else {
                index += 1
            }
        }
        guard let id = values["--id"], !id.isEmpty else { return nil }
        self.id = id
        self.agent = values["--agent"] ?? "Agent"
        self.title = values["--title"] ?? "Approval Request"
        self.body = values["--body"] ?? "A tool needs your approval."
        self.risk = values["--risk"] ?? "medium"
        self.baseURL = values["--base-url"] ?? "http://127.0.0.1:4756"
        self.lifetime = TimeInterval(values["--lifetime"] ?? "310") ?? 310
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private let center = UNUserNotificationCenter.current()
    private var request: Request?
    private var expiryTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        center.delegate = self
        registerActions()
        request = Request(arguments: CommandLine.arguments)

        guard let request else {
            // macOS may relaunch the app to deliver an action from Notification Center.
            scheduleExit(after: 30)
            return
        }

        if request.lifetime > 0 {
            scheduleExit(after: request.lifetime)
        }
        center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, error in
            if let error {
                fputs("ClickYes notification authorization failed: \(error)\n", stderr)
            }
            guard granted else {
                fputs("ClickYes notifications are disabled in System Settings.\n", stderr)
                self?.finish()
                return
            }
            self?.deliver(request)
        }
    }

    private func registerActions() {
        let yes = UNNotificationAction(identifier: ActionID.yes, title: "Yes", options: [])
        let yesAnd = UNNotificationAction(identifier: ActionID.yesAnd, title: "Yes, and…", options: [.foreground])
        let no = UNNotificationAction(identifier: ActionID.no, title: "No", options: [.destructive])
        let category = UNNotificationCategory(
            identifier: ActionID.category,
            actions: [yes, yesAnd, no],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        center.setNotificationCategories([category])
    }

    private func deliver(_ request: Request) {
        let content = UNMutableNotificationContent()
        content.title = "ClickYes — \(request.agent)"
        content.subtitle = "\(request.title) · \(request.risk.uppercased()) risk"
        content.body = request.body
        content.sound = .default
        content.categoryIdentifier = ActionID.category
        content.threadIdentifier = "clickyes-approvals"
        content.userInfo = [
            "id": request.id,
            "baseURL": request.baseURL,
        ]

        center.add(UNNotificationRequest(identifier: request.id, content: content, trigger: nil)) { error in
            if let error {
                fputs("ClickYes could not post notification: \(error)\n", stderr)
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        guard let id = info["id"] as? String,
              let baseURL = info["baseURL"] as? String else {
            completionHandler()
            finish()
            return
        }

        switch response.actionIdentifier {
        case ActionID.yes:
            decide(id: id, baseURL: baseURL, action: "yes", note: "", completionHandler: completionHandler)
        case ActionID.no:
            decide(id: id, baseURL: baseURL, action: "no", note: "", completionHandler: completionHandler)
        case ActionID.yesAnd:
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let note = self.askForInstruction()
                if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    self.decide(id: id, baseURL: baseURL, action: "yesand", note: note, completionHandler: completionHandler)
                } else {
                    completionHandler()
                }
            }
        case UNNotificationDismissActionIdentifier:
            completionHandler()
            finish()
        default:
            if let url = URL(string: baseURL) {
                NSWorkspace.shared.open(url)
            }
            completionHandler()
            finish()
        }
    }

    private func askForInstruction() -> String? {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Approve with instructions"
        alert.informativeText = "Tell the agent what to adjust before continuing."
        alert.alertStyle = .informational
        alert.addButton(withTitle: "Approve & Send")
        alert.addButton(withTitle: "Cancel")

        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 24))
        field.placeholderString = "e.g. Create a backup first, then proceed"
        alert.accessoryView = field
        alert.window.initialFirstResponder = field

        return alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil
    }

    private func decide(
        id: String,
        baseURL: String,
        action: String,
        note: String,
        completionHandler: @escaping () -> Void
    ) {
        guard let url = URL(string: "\(baseURL)/api/decide") else {
            completionHandler()
            finish()
            return
        }

        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = "POST"
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.timeoutInterval = 5
        urlRequest.httpBody = try? JSONSerialization.data(withJSONObject: [
            "id": id,
            "action": action,
            "note": note,
        ])

        URLSession.shared.dataTask(with: urlRequest) { [weak self] _, _, error in
            if let error {
                fputs("ClickYes decision delivery failed: \(error)\n", stderr)
            }
            completionHandler()
            self?.finish()
        }.resume()
    }

    private func scheduleExit(after seconds: TimeInterval) {
        DispatchQueue.main.async { [weak self] in
            self?.expiryTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { _ in
                self?.finish()
            }
        }
    }

    private func finish() {
        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
