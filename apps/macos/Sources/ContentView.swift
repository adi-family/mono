import SwiftUI

/// The window, which is whichever of three things the install still needs.
///
/// The order is a gate, not a preference. Until the app is somewhere its services may point at,
/// nothing can be installed — so nothing is offered. Until both privileged grants exist, the
/// services can be started but the names they serve go nowhere — so the switch is not offered
/// either: a stack reporting "Running" while `app.adi` fails to load is worse than one that has
/// not started. Only past both does the app become the app.
///
/// One surface (`ADI.bgSide`, the bar and panel surface — this window is all chrome), hairlines
/// between the bands, one filled orange per step (`design/DESIGN.md` §2.4, §5).
struct ContentView: View {
    @ObservedObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Hairline()
                .padding(.vertical, 16)

            switch model.stage {
            case .mustMove: moveStep
            case .needsPermissions: permissionsStep
            case .ready: readyStep
            }

            // Below every step, including the two the gate above has not let past yet. The
            // gate is about what can be *installed*; reporting needs none of it, and a
            // person stuck on a permission they cannot grant has exactly two useful moves
            // left — take a version that fixes it, or send somebody the evidence.
            MaintenanceFooter(model: model, offerUpdate: model.stage != .mustMove)
                .padding(.top, 16)
        }
        // The title bar is hidden, so the traffic lights sit over the content's top edge; the
        // header starts below them.
        .padding(.top, 36)
        .padding([.horizontal, .bottom], 24)
        .frame(width: 340)
        .background(ADI.bgSide.ignoresSafeArea())
        // How often the model asks for the status depends on whether this window can be seen.
        .background(WindowReader { model.window = $0 }.allowsHitTesting(false))
        .preferredColorScheme(.dark)
        // The model asks for the panel — after starting the services, if they were not up — and
        // this is the view that can open it. `openWindow` on an already-open window brings it
        // forward, so pressing the button twice does what pressing it twice means.
        .onReceive(model.showPanel) { openWindow(id: PanelWindow.sceneID) }
        .sheet(isPresented: $model.showApprovalGuide) {
            BackgroundApprovalSheet(
                openSettings: { HelperClient.openBackgroundSettings() },
                continueSetup: {
                    model.showApprovalGuide = false
                    model.setupDNSAndSecurity()
                },
                cancel: { model.showApprovalGuide = false }
            )
        }
        .alert(model.notice?.title ?? "",
               isPresented: Binding(get: { model.notice != nil },
                                    set: { if !$0 { model.notice = nil } })) {
            Button("OK") { model.notice = nil }
        } message: {
            Text(model.notice?.body ?? "")
        }
    }

    /// The mark at 18 beside the wordmark at 15/600 (§10), and the version at the right.
    private var header: some View {
        HStack(spacing: 8) {
            ADILogo(size: 18)
            Text("adi")
                .font(ADI.TextStyle.wordmark)
                .foregroundStyle(ADI.ink)
            Spacer(minLength: 0)
            Text(model.installedVersion)
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("ADI \(model.installedVersion)")
    }

    // MARK: step 1 — be somewhere durable

    private var moveStep: some View {
        MoveStep(reason: InstallLocation.current().reason, moving: model.moving) {
            model.moveToApplications()
        }
    }

    // MARK: step 2 — the two grants

    private var permissionsStep: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Two permissions to set up")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text("Each asks for your password once. ADI starts itself as soon as both are done.")
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .fixedSize(horizontal: false, vertical: true)

            VStack(spacing: 0) {
                PermissionRow(
                    title: "Local names",
                    detail: "Lets .\(Core.domain) addresses resolve on this Mac.",
                    granted: model.hasDNS,
                    busy: model.busy
                ) { model.grantDNS() }

                Hairline()

                PermissionRow(
                    title: "Network access",
                    detail: "Lets ADI answer those addresses on port 80.",
                    granted: model.hasNetwork,
                    busy: model.busy
                ) { model.grantNetwork() }
            }
            .padding(.top, 8)
        }
    }

    // MARK: step 3 — the app

    private var readyStep: some View {
        // One thing to read, one thing to change, one thing to press — in that order. The state
        // is information and has no button; the switch and mode are settings; the panel is the
        // action.
        VStack(alignment: .leading, spacing: 12) {
            StatusLine(state: model.powerState, title: model.statusSummary)
            ServicesToggle(isOn: model.servicesOn, busy: model.busy)
            PanelModePicker(selection: $model.panelMode)
            DashboardButton(busy: model.launching, accent: !model.updateAvailable) {
                model.openDashboard()
            }
            .padding(.top, 8)
            if !model.dnsAndSSLReady {
                Button(action: { model.setupDNSAndSecurity() }) {
                    HStack(spacing: 6) {
                        if model.settingUpDNS {
                            ProgressView().controlSize(.small)
                        }
                        Text(model.settingUpDNS ? "Setting up DNS and SSL…" : "Setup DNS and security (SSL)")
                    }
                }
                .buttonStyle(.adi(.normal, wide: true))
                .disabled(model.busy || model.settingUpDNS)
            }
        }
    }
}

/// Step one, driven by plain values rather than by the model.
///
/// Split out for the same reason `PermissionRow` is: a view that takes `moving` as an argument
/// can be rendered in both states without a running app, which is the only way to actually look
/// at the in-progress state — the copy it reports on finishes in a second or two and then
/// relaunches the process out from under you.
struct MoveStep: View {
    let reason: String
    let moving: Bool
    let move: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Move ADI to Applications")
                .font(ADI.TextStyle.section)
                .foregroundStyle(ADI.ink)
            Text(reason)
                .font(ADI.TextStyle.small)
                .foregroundStyle(ADI.ink2)
                .fixedSize(horizontal: false, vertical: true)

            // The one thing this step is for, so it is the step's orange. The spinner sits inside
            // the button rather than beside it, so the layout does not jump at the moment the
            // user is watching it.
            Button(action: move) {
                HStack(spacing: 8) {
                    if moving {
                        ProgressView().controlSize(.small)
                    }
                    Text(moving ? "Moving to Applications…" : "Move to Applications")
                }
            }
            .buttonStyle(.adi(.accent, wide: true))
            .disabled(moving)
            .padding(.top, 8)

            if moving {
                Text("Copying the app, then reopening it from Applications.")
                    .font(ADI.TextStyle.label)
                    .foregroundStyle(ADI.ink3)
            }
        }
    }
}

/// One permission: what it is for, and a button that becomes a granted mark once it is.
///
/// Granted is a status, so it is a 6px dot and a word (§9), not an icon and not a colour on
/// the row.
struct PermissionRow: View {
    let title: String
    let detail: String
    let granted: Bool
    let busy: Bool
    let grant: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(ADI.TextStyle.row)
                    .foregroundStyle(ADI.ink)
                Text(detail)
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)

            if granted {
                HStack(spacing: 7) {
                    StatusDot(color: ADI.ok)
                    Text("Granted")
                        .font(ADI.TextStyle.small)
                        .foregroundStyle(ADI.ink2)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(title) granted")
            } else if busy {
                // Something is running — probably this grant, and the moment after the password
                // prompt is dismissed is exactly when there is otherwise nothing to look at.
                ProgressView().controlSize(.small)
            } else {
                Button("Allow", action: grant)
                    .buttonStyle(.adi(.normal, .small))
            }
        }
        .padding(.vertical, 10)
    }
}

/// Two-mode segmented control choosing whether *Open control panel* opens the built-in app window
/// or the system default browser (§6: raised surface, chosen segment a tone change).
private struct PanelModePicker: View {
    @Binding var selection: PanelMode

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Open in")
                .font(ADI.TextStyle.label)
                .foregroundStyle(ADI.ink3)

            HStack(spacing: 2) {
                ForEach(PanelMode.allCases) { mode in
                    let active = selection == mode
                    Button {
                        selection = mode
                    } label: {
                        Text(mode.title)
                            .font(active ? ADI.sans(13, .medium) : ADI.sans(13, .regular))
                            .foregroundStyle(active ? ADI.ink : ADI.ink2)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                            .background(
                                active ? ADI.bgActive : Color.clear,
                                in: RoundedRectangle(cornerRadius: ADI.Radius.sm)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: ADI.Radius.sm))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(2)
            .background(ADI.bgRaise, in: RoundedRectangle(cornerRadius: ADI.Radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: ADI.Radius.md)
                    .stroke(ADI.line, lineWidth: 1)
            )
        }
    }
}

/// Visual guide shown before opening System Settings → Login Items so the user can see the exact
/// **Background App Activity → ADI** toggle to enable.
private struct BackgroundApprovalSheet: View {
    let openSettings: () -> Void
    let continueSetup: () -> Void
    let cancel: () -> Void

    private static let guideImage: NSImage? = {
        guard let url = Bundle.main.url(forResource: "background-activity-guide", withExtension: "png") else {
            return nil
        }
        return NSImage(contentsOf: url)
    }()

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Allow ADI in the background")
                    .font(ADI.TextStyle.section)
                    .foregroundStyle(ADI.ink)
                Text("In System Settings, turn on ADI under Background App Activity, then click Continue.")
                    .font(ADI.TextStyle.small)
                    .foregroundStyle(ADI.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let image = Self.guideImage {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: ADI.Radius.md))
                    .overlay(
                        RoundedRectangle(cornerRadius: ADI.Radius.md)
                            .stroke(ADI.lineStrong, lineWidth: 1)
                    )
            }

            HStack(spacing: 8) {
                Button("Cancel", action: cancel)
                    .buttonStyle(.adi(.quiet))
                Spacer(minLength: 0)
                Button("Open System Settings", action: openSettings)
                    .buttonStyle(.adi(.normal))
                Button("Continue", action: continueSetup)
                    .buttonStyle(.adi(.accent))
            }
            .padding(.top, 2)
        }
        .padding(20)
        .frame(width: 440)
        .background(ADI.bgSide)
        .preferredColorScheme(.dark)
    }
}

/// Hands over the `NSWindow` a view is in, which SwiftUI has no name for.
private struct WindowReader: NSViewRepresentable {
    let found: (NSWindow) -> Void

    final class Probe: NSView {
        var found: ((NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            // Only a window, never the loss of one: a view being taken down late would otherwise
            // take away the window that has replaced its own.
            if let window { found?(window) }
        }
    }

    func makeNSView(context: Context) -> Probe {
        let probe = Probe()
        probe.found = found
        return probe
    }

    func updateNSView(_ probe: Probe, context: Context) {}
}
