import Charts
import SwiftUI
import UIKit

@main
struct KaisenMonitorApp: App {
    @State private var monitor = Monitor()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            ContentView(monitor: monitor)
                .onChange(of: phase) { _, p in
                    if p == .active { monitor.refresh() } else { monitor.save() }
                }
        }
    }
}

private extension Color {
    init(light: UInt32, dark: UInt32) {
        func ui(_ h: UInt32) -> UIColor {
            UIColor(red: CGFloat((h >> 16) & 255) / 255, green: CGFloat((h >> 8) & 255) / 255, blue: CGFloat(h & 255) / 255, alpha: 1)
        }
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? ui(dark) : ui(light) })
    }

    static let dl = Color(light: 0x257DE0, dark: 0x338CED)
    static let ul = Color(light: 0xF47230, dark: 0xE76624)
    static let rtt = Color(light: 0x00B894, dark: 0x00A888)
    static let good = Color(light: 0x0AAC23, dark: 0x0AAC23)
    static let warn = Color(light: 0xFBB315, dark: 0xFBB315)
    static let crit = Color(light: 0xDC3C3D, dark: 0xDC3C3D)
    static let card = Color(light: 0xFFFFFF, dark: 0x191919)
    static let page = Color(light: 0xF4F4F2, dark: 0x0F0F0F)
}

private struct Card<Content: View>: View {
    var title: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { Text(title).font(.headline) }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color.card, in: RoundedRectangle(cornerRadius: 14))
    }
}

private struct Swatch: View {
    var color: Color
    var body: some View { RoundedRectangle(cornerRadius: 3).fill(color).frame(width: 10, height: 10) }
}

private struct Value: View {
    var label: String
    var value: String
    var unit = ""
    var color: Color?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 5) {
                if let color { Swatch(color: color) }
                Text(label).font(.caption).foregroundStyle(.secondary)
            }
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(value).font(.title3.weight(.semibold)).monospacedDigit()
                Text(unit).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct ContentView: View {
    @Bindable var monitor: Monitor
    @State private var range = 3_600_000.0
    @State private var shareURL: URL?
    @State private var confirmReset = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { _ in
            ScrollView {
                VStack(spacing: 12) {
                    header
                    hero
                    controls
                    charts
                    summary
                    bucketTable
                    outageTable
                    footer
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 32)
            }
            .background(Color.page)
        }
        .sheet(item: $shareURL) { ShareSheet(url: $0) }
        .confirmationDialog("いまの計測を消して、新しく始めますか？", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("消して新しく始める", role: .destructive) { monitor.reset() }
            Button("やめる", role: .cancel) {}
        }
    }

    // MARK: いまの値

    private var stateLabel: (text: String, mark: String, color: Color) {
        switch monitor.state {
        case .idle: return (monitor.running ? "確認中" : "待機中", "minus", .secondary)
        case .good: return ("安定", "checkmark", .good)
        case .unstable: return ("不安定", "exclamationmark", .warn)
        case .down: return ("切断中", "xmark", .crit)
        }
    }

    private var header: some View {
        HStack {
            Text("実測回線モニター").font(.title3.bold())
            Spacer()
            let s = stateLabel
            Label(s.text, systemImage: s.mark)
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal, 12).padding(.vertical, 5)
                .background(s.color.opacity(0.18), in: Capsule())
                .overlay(Capsule().stroke(s.color, lineWidth: 1))
        }
        .padding(.top, 8)
    }

    private func fresh(_ s: Sample?, every: Double) -> Sample? {
        guard monitor.running, monitor.state != .down, let s else { return nil }
        return Date().timeIntervalSince1970 * 1000 - s.t < max(every * 3, 30_000) ? s : nil
    }

    private var hero: some View {
        let dl = fresh(monitor.last(.dl), every: monitor.mode.dlEvery)
        let ul = fresh(monitor.last(.ul), every: monitor.mode.ulEvery)
        let ping = monitor.running ? monitor.last(.ping) : nil
        return Card {
            HStack(alignment: .bottom) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 5) {
                        Swatch(color: .dl)
                        Text("下り（直近の計測）").font(.caption).foregroundStyle(.secondary)
                    }
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(Fmt.speed(dl)).font(.system(size: 64, weight: .bold)).monospacedDigit().minimumScaleFactor(0.5).lineLimit(1)
                        Text("Mbps").font(.callout).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                VStack(alignment: .leading, spacing: 6) {
                    Value(label: "上り", value: Fmt.speed(ul), unit: "Mbps", color: .ul)
                    Value(label: "応答時間", value: ping.flatMap { $0.ok ? $0.ms.map(String.init) : nil } ?? "—", unit: "ms", color: .rtt)
                    Value(label: "移動の速さ", value: monitor.kmh.map { String(format: "%.0f", $0) } ?? "—", unit: "km/h")
                }
            }
            Divider()
            Text(monitor.running ? Core.verdict(monitor.state, dl: dl?.mbps)
                : monitor.samples.isEmpty ? Core.verdict(.idle, dl: nil)
                : "計測を止めています。「計測を続ける」で同じ記録に続けて測ります。")
            if monitor.running, monitor.serverTrouble {
                Text("計測用サーバーが速度の計測を受け付けていません。応答時間と途切れだけを記録しています。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    // MARK: 操作

    private var controls: some View {
        let m = monitor.mode
        return Card {
            Button {
                monitor.running ? monitor.stop() : monitor.start()
            } label: {
                Text(monitor.running ? "計測を止める" : monitor.samples.isEmpty ? "計測を始める" : "計測を続ける")
                    .font(.headline).frame(maxWidth: .infinity).padding(.vertical, 8)
            }
            .buttonStyle(.borderedProminent)
            .tint(monitor.running ? Color.secondary : Color.dl)

            Picker("測り方", selection: Binding(get: { monitor.mode.id }, set: { monitor.mode = Mode.named($0) })) {
                ForEach(Mode.all) { Text($0.label).tag($0.id) }
            }
            .pickerStyle(.segmented)

            Text("下りを\(Fmt.dur(m.dlEvery))ごとに測ります。通信量は1時間で約\(Fmt.bytes(Core.hourlyBytes(m)))まで"
                + (m.dlMax > m.dlBytes ? "（速い回線では最大 約\(Fmt.bytes(Core.hourlyBytes(m, dlBytes: m.dlMax)))）。" : "。")
                + "測れる下りの上限は 約\(Int(Core.ceilingMbps(m.dlMax).rounded())) Mbps。")
                .font(.footnote).foregroundStyle(.secondary)
            Text("使った通信量: \(Fmt.bytes(Double(monitor.bytesUsed)))　計測時間: \(Fmt.dur(monitor.stats.measuredMs))")
                .font(.footnote).monospacedDigit()
            if monitor.locationDenied {
                Text("位置情報が許可されていないため、画面を消すと計測が止まります。「設定」でこのアプリの位置情報を「使用中のみ」にすると、画面を消していても測り続けます。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    // MARK: グラフ

    private struct Point: Identifiable {
        var id: String
        var date: Date
        var value: Double
        var series: String
        var segment: String
    }

    private var window: (start: Double, end: Double) {
        let now = Date().timeIntervalSince1970 * 1000
        let end = monitor.running || monitor.samples.isEmpty ? now : (monitor.samples.last?.t ?? now) + 1000
        let first = monitor.samples.first?.t ?? end - 60_000
        let start = min(range > 0 ? max(end - range, first) : first, end - 60_000)
        return (start, end)
    }

    /// 計測があいた所と切断をまたぐ所で線を切るため、区切りの番号を付ける
    private func points(_ kind: Kind, name: String, gap: Double, in w: (start: Double, end: Double)) -> [Point] {
        var seg = 0
        var prev: Sample?
        var out: [Point] = []
        for s in monitor.samples where s.kind == kind && s.t >= w.start && s.t <= w.end {
            if let p = prev, s.t - p.t > gap || monitor.stats.outages.contains(where: { $0.start < s.t && $0.end > p.t }) { seg += 1 }
            out.append(Point(id: "\(name)\(s.t)", date: s.date, value: s.mbps ?? 0, series: name, segment: "\(name)\(seg)"))
            prev = s
        }
        return out
    }

    /// 応答時間は点が多いので、区間ごとの最大値にまとめて山を残す
    private func rttPoints(in w: (start: Double, end: Double)) -> [Point] {
        let pings = monitor.samples.filter { $0.kind == .ping && $0.t >= w.start && $0.t <= w.end }
        let step = max(1, pings.count / 300)
        var out: [Point] = []
        var seg = 0
        var prevT: Double?
        var i = 0
        while i < pings.count {
            let chunk = pings[i..<min(i + step, pings.count)]
            i += step
            let ok = chunk.filter(\.ok)
            guard let top = ok.max(by: { ($0.ms ?? 0) < ($1.ms ?? 0) }) else {
                seg += 1
                continue
            }
            if let p = prevT, top.t - p > Core.maxGap * Double(step) { seg += 1 }
            out.append(Point(id: "r\(top.t)", date: top.date, value: Double(top.ms ?? 0), series: "応答時間", segment: "r\(seg)"))
            prevT = top.t
        }
        return out
    }

    @ChartContentBuilder
    private func outageMarks(_ w: (start: Double, end: Double)) -> some ChartContent {
        ForEach(monitor.stats.outages.filter { $0.end >= w.start && $0.start <= w.end }) { o in
            RectangleMark(xStart: .value("始まり", Date(timeIntervalSince1970: max(o.start, w.start) / 1000)),
                          xEnd: .value("終わり", Date(timeIntervalSince1970: min(o.end, w.end) / 1000)))
                .foregroundStyle(Color.crit.opacity(0.22))
        }
    }

    private var charts: some View {
        let w = window
        let domain = Date(timeIntervalSince1970: w.start / 1000)...Date(timeIntervalSince1970: w.end / 1000)
        let m = monitor.mode
        let speed = points(.dl, name: "下り", gap: m.dlEvery * 3 + 10_000, in: w) + points(.ul, name: "上り", gap: m.ulEvery * 3 + 10_000, in: w)
        let rtt = rttPoints(in: w)
        return Card(title: "速度の推移") {
            Picker("表示する範囲", selection: $range) {
                Text("15分").tag(900_000.0)
                Text("1時間").tag(3_600_000.0)
                Text("6時間").tag(21_600_000.0)
                Text("全体").tag(0.0)
            }
            .pickerStyle(.segmented)
            HStack(spacing: 14) {
                HStack(spacing: 5) { Swatch(color: .dl); Text("下り") }
                HStack(spacing: 5) { Swatch(color: .ul); Text("上り") }
                HStack(spacing: 5) { Swatch(color: Color.crit.opacity(0.35)); Text("切断") }
                Spacer()
                Text("Mbps")
            }
            .font(.caption).foregroundStyle(.secondary)
            Chart {
                outageMarks(w)
                ForEach(speed) { p in
                    LineMark(x: .value("時刻", p.date), y: .value("Mbps", p.value), series: .value("区間", p.segment))
                        .foregroundStyle(p.series == "下り" ? Color.dl : Color.ul)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                    if speed.count < 150 {
                        PointMark(x: .value("時刻", p.date), y: .value("Mbps", p.value))
                            .foregroundStyle(p.series == "下り" ? Color.dl : Color.ul)
                            .symbolSize(28)
                    }
                }
            }
            .chartXScale(domain: domain)
            .chartLegend(.hidden)
            .frame(height: 200)
            .accessibilityLabel("下りと上りの速度の推移")

            HStack(spacing: 5) {
                Swatch(color: .rtt)
                Text("応答時間（ms）")
            }
            .font(.caption).foregroundStyle(.secondary)
            Chart {
                outageMarks(w)
                ForEach(rtt) { p in
                    LineMark(x: .value("時刻", p.date), y: .value("ms", p.value), series: .value("区間", p.segment))
                        .foregroundStyle(Color.rtt)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                }
            }
            .chartXScale(domain: domain)
            .chartLegend(.hidden)
            .frame(height: 110)
            .accessibilityLabel("応答時間の推移")
        }
    }

    // MARK: まとめと記録

    private var summary: some View {
        let st = monitor.stats
        let hasPing = st.lossPct != nil
        return Card(title: "この計測のまとめ") {
            LazyVGrid(columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)], alignment: .leading, spacing: 12) {
                Value(label: "下りの中央値", value: st.dlCount > 0 ? (st.dlMedianAtLeast ? "≥" : "") + Fmt.mbps(st.dlMedian) : "—", unit: "Mbps")
                Value(label: "下りの最低〜最高", value: st.dlCount > 0 ? "\(Fmt.mbps(st.dlMin))〜\(st.dlMaxAtLeast ? "≥" : "")\(Fmt.mbps(st.dlMax))" : "—", unit: "Mbps")
                Value(label: "上りの中央値", value: st.ulMedian == nil ? "—" : (st.ulMedianAtLeast ? "≥" : "") + Fmt.mbps(st.ulMedian), unit: "Mbps")
                Value(label: "応答時間の中央値", value: st.rttMedian.map { String(format: "%.0f", $0) } ?? "—", unit: "ms")
                Value(label: "応答時間のゆらぎ", value: st.jitter.map { String(format: "%.0f", $0) } ?? "—", unit: "ms")
                Value(label: "つながっていた割合", value: st.availability.map { String(format: "%.1f", $0 * 100) } ?? "—", unit: "%")
                Value(label: "切断の回数と合計", value: hasPing ? "\(st.outages.count)回・\(Fmt.dur(st.outageTotalMs))" : "—")
                Value(label: "いちばん長い切断", value: st.outages.isEmpty ? "—" : Fmt.dur(st.outageLongestMs))
            }
            Divider()
            Value(label: "切断も含めた実質の下り速度", value: Fmt.mbps(st.effective), unit: "Mbps")
        }
    }

    private func tableRow(_ cells: [String], header: Bool = false) -> some View {
        HStack {
            ForEach(Array(cells.enumerated()), id: \.offset) { i, c in
                Text(c).frame(maxWidth: .infinity, alignment: i == 0 ? .leading : .trailing)
            }
        }
        .font(header ? .caption : .subheadline)
        .foregroundStyle(header ? .secondary : .primary)
        .monospacedDigit()
    }

    private var bucketTable: some View {
        let hourly = monitor.stats.measuredMs > 7_200_000
        let rows = Array(Core.buckets(monitor.samples, size: hourly ? 3_600_000 : 600_000).prefix(24))
        return Card(title: hourly ? "1時間ごとの記録" : "10分ごとの記録") {
            if rows.isEmpty {
                Text("計測を始めると、時間帯ごとの速度と品質がここに並びます。").font(.footnote).foregroundStyle(.secondary)
            } else {
                tableRow(["時間帯", "下り中央値", "応答時間", "途切れ"], header: true)
                ForEach(rows) { b in
                    Divider()
                    tableRow([
                        Fmt.time(b.t, seconds: false) + "〜",
                        b.dlMedian.map { Fmt.mbps($0) + " Mbps" } ?? "—",
                        b.rttMedian.map { String(format: "%.0f ms", $0) } ?? "—",
                        b.lossPct.map { String(format: $0 > 0 && $0 < 10 ? "%.1f%%" : "%.0f%%", $0) } ?? "—",
                    ])
                }
            }
        }
    }

    private var outageTable: some View {
        let rows = Array(monitor.stats.outages.suffix(50).reversed())
        return Card(title: "切断の記録") {
            if rows.isEmpty {
                Text("切断はまだありません。").font(.footnote).foregroundStyle(.secondary)
            } else {
                tableRow(["始まり", "終わり", "長さ"], header: true)
                ForEach(rows) { o in
                    Divider()
                    tableRow([Fmt.time(o.start), o.ongoing ? "続いています" : Fmt.time(o.end), Fmt.dur(o.duration)])
                }
            }
        }
    }

    private var footer: some View {
        Card {
            HStack {
                Button("計測値を CSV で保存") { shareURL = monitor.csvFile() }
                    .disabled(monitor.samples.isEmpty)
                Spacer()
                Button("消して新しく始める", role: .destructive) { confirmReset = true }
                    .disabled(monitor.samples.isEmpty)
            }
            .buttonStyle(.bordered)
            .font(.subheadline)
            Text("画面を消していても、ほかのアプリを使っていても測り続けます。そのために位置情報を使い、計測中は画面の上に位置情報の印が出ます。計測値と位置は端末の中だけに保存し、外へ送りません。計測の相手は Cloudflare の速度計測用サーバーです。")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }
}

extension URL: @retroactive Identifiable {
    public var id: String { absoluteString }
}

private struct ShareSheet: UIViewControllerRepresentable {
    var url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
