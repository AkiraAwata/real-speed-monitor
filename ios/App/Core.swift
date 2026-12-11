import Foundation

// 計測値の集計。Web 版の core.js と同じ考え方で書いている。

enum Kind: String, Codable { case ping, dl, ul }

struct Sample: Codable {
    var t: Double  // 1970年からのミリ秒
    var kind: Kind
    var ok: Bool
    var ms: Int? = nil
    var mbps: Double? = nil
    var bytes: Int? = nil
    var capped: Bool? = nil  // 測れる上限以上だった
    var lt: Bool? = nil  // この値より遅かった
    var lat: Double? = nil
    var lon: Double? = nil
    var kmh: Double? = nil  // 移動の速さ

    var date: Date { Date(timeIntervalSince1970: t / 1000) }
}

struct Mode: Identifiable, Equatable {
    let id: String
    let label: String
    let pingEvery: Double  // ミリ秒
    let dlEvery: Double
    let dlBytes: Int
    let dlMax: Int
    let ulEvery: Double
    let ulBytes: Int

    static let watch = Mode(id: "watch", label: "定期", pingEvery: 10_000, dlEvery: 300_000, dlBytes: 100_000, dlMax: 100_000, ulEvery: 900_000, ulBytes: 50_000)
    static let eco = Mode(id: "eco", label: "節約", pingEvery: 2_000, dlEvery: 20_000, dlBytes: 200_000, dlMax: 200_000, ulEvery: 60_000, ulBytes: 100_000)
    static let std = Mode(id: "std", label: "標準", pingEvery: 1_000, dlEvery: 10_000, dlBytes: 500_000, dlMax: 2_000_000, ulEvery: 30_000, ulBytes: 200_000)
    static let all = [watch, eco, std]
    static func named(_ id: String) -> Mode { all.first { $0.id == id } ?? watch }
}

struct Outage: Identifiable {
    var start: Double
    var end: Double
    var ongoing = false
    var id: Double { start }
    var duration: Double { end - start }
}

struct Bucket: Identifiable {
    var t: Double
    var dlMedian: Double?
    var rttMedian: Double?
    var lossPct: Double?
    var id: Double { t }
}

struct Stats {
    var dlCount = 0
    var dlMedian: Double?
    var dlMin: Double?
    var dlMax: Double?
    var ulMedian: Double?
    var rttMedian: Double?
    var jitter: Double?
    var lossPct: Double?
    var outages: [Outage] = []
    var outageTotalMs = 0.0
    var outageLongestMs = 0.0
    var measuredMs = 0.0
    var availability: Double?
    var effective: Double?
    var dlMedianAtLeast = false
    var dlMaxAtLeast = false
    var ulMedianAtLeast = false
}

enum LinkState { case idle, good, unstable, down }

enum Core {
    static let pingCost = 1500  // 応答確認1回あたりの通信量の見積もり（バイト）
    static let pingTimeout = 3000.0
    static let maxGap = 30_000.0  // これ以上あいた区間は「計測していなかった」とみなす
    static let minDuration = 30.0  // これより短い転送時間は測れない（ミリ秒）

    static func hourlyBytes(_ m: Mode, dlBytes: Int? = nil) -> Double {
        let h = 3_600_000.0
        return h / m.pingEvery * Double(pingCost) + h / m.dlEvery * Double(dlBytes ?? m.dlBytes) + h / m.ulEvery * Double(m.ulBytes)
    }

    static func ceilingMbps(_ bytes: Int) -> Double { Double(bytes) * 8 / minDuration / 1000 }

    static func rate(bytes: Int, ms: Double) -> (mbps: Double, capped: Bool) {
        (Double(bytes) * 8 / max(ms, minDuration) / 1000, ms < minDuration)
    }

    /// 下りの速度。最初のデータが届いてからの区間で測る（待ち時間を速度に混ぜない）。
    static func downloadRate(total: Int, first: Int, tResp: Double, tFirst: Double, tEnd: Double) -> (mbps: Double, capped: Bool) {
        var bytes = total - first
        var ms = tEnd - tFirst
        if Double(bytes) < Double(total) * 0.5 || ms < minDuration {
            bytes = total
            ms = tEnd - tResp
        }
        return rate(bytes: bytes, ms: ms)
    }

    /// 次に受け取る量。上限に張り付いたら4倍に増やし、遅くなったら元へ戻す。
    static func nextDlBytes(_ m: Mode, bytes: Int, sample: Sample) -> Int {
        if !sample.ok { return m.dlBytes }
        if sample.capped == true { return min(bytes * 4, m.dlMax) }
        if bytes > m.dlBytes, (sample.mbps ?? 0) < ceilingMbps(bytes / 4) / 2 { return max(bytes / 4, m.dlBytes) }
        return bytes
    }

    static func median(_ a: [Double]) -> Double? {
        if a.isEmpty { return nil }
        let s = a.sorted()
        let m = s.count / 2
        return s.count % 2 == 1 ? s[m] : (s[m - 1] + s[m]) / 2
    }

    static func outages(_ pings: [Sample], now: Double) -> [Outage] {
        var out: [Outage] = []
        var cur: Outage?
        var prev: Sample?
        for p in pings {
            if var c = cur, let pv = prev, p.t - pv.t > maxGap {
                c.end = pv.t + pingTimeout
                out.append(c)
                cur = nil
            }
            if !p.ok {
                if cur == nil { cur = Outage(start: p.t, end: p.t) }
            } else if var c = cur {
                c.end = p.t
                out.append(c)
                cur = nil
            }
            prev = p
        }
        if var c = cur, let pv = prev {
            let ongoing = now - pv.t <= maxGap
            c.end = ongoing ? max(now, pv.t) : pv.t + pingTimeout
            c.ongoing = ongoing
            out.append(c)
        }
        return out
    }

    static func stats(_ samples: [Sample], now: Double, running: Bool) -> Stats {
        var st = Stats()
        let pings = samples.filter { $0.kind == .ping }
        let dl = samples.filter { $0.kind == .dl }
        let ul = samples.filter { $0.kind == .ul }
        let dlV = dl.compactMap(\.mbps)
        let ulV = ul.compactMap(\.mbps)
        let rtts = pings.filter(\.ok).compactMap { $0.ms.map(Double.init) }
        st.dlCount = dlV.count
        st.dlMedian = median(dlV)
        st.dlMin = dlV.min()
        st.dlMax = dlV.max()
        st.ulMedian = median(ulV)
        st.rttMedian = median(rtts)
        if rtts.count > 1 {
            var sum = 0.0
            for i in 1..<rtts.count { sum += abs(rtts[i] - rtts[i - 1]) }
            st.jitter = sum / Double(rtts.count - 1)
        }
        if !pings.isEmpty { st.lossPct = Double(pings.count - rtts.count) / Double(pings.count) * 100 }
        st.outages = outages(pings, now: now)
        st.outageTotalMs = st.outages.reduce(0) { $0 + $1.duration }
        st.outageLongestMs = st.outages.map(\.duration).max() ?? 0
        var total = 0.0
        if pings.count > 1 {
            for i in 1..<pings.count {
                let d = pings[i].t - pings[i - 1].t
                if d <= maxGap { total += d }
            }
        }
        if running, let last = pings.last {
            let d = now - last.t
            if d > 0, d <= maxGap { total += d }
        }
        st.measuredMs = total
        if total > 0 { st.availability = max(0, min(1, 1 - st.outageTotalMs / total)) }
        if !dlV.isEmpty, let a = st.availability { st.effective = dlV.reduce(0, +) / Double(dlV.count) * a }
        // 上限に張り付いた計測値がその値以下にあれば、その値は「以上」
        func atLeast(_ list: [Sample], _ v: Double?) -> Bool {
            guard let v else { return false }
            return list.contains { $0.capped == true && ($0.mbps ?? 0) <= v }
        }
        st.dlMedianAtLeast = atLeast(dl, st.dlMedian)
        st.dlMaxAtLeast = atLeast(dl, st.dlMax)
        st.ulMedianAtLeast = atLeast(ul, st.ulMedian)
        return st
    }

    /// 時間帯ごとのまとめ（新しい順）
    static func buckets(_ samples: [Sample], size: Double) -> [Bucket] {
        var dl: [Double: [Double]] = [:]
        var rtt: [Double: [Double]] = [:]
        var count: [Double: (pings: Int, lost: Int)] = [:]
        for s in samples {
            let k = (s.t / size).rounded(.down) * size
            switch s.kind {
            case .dl: dl[k, default: []].append(s.mbps ?? 0)
            case .ping:
                var c = count[k] ?? (0, 0)
                c.pings += 1
                if s.ok, let ms = s.ms { rtt[k, default: []].append(Double(ms)) } else { c.lost += 1 }
                count[k] = c
            case .ul: break
            }
        }
        let keys = Set(dl.keys).union(count.keys).sorted(by: >)
        return keys.map { k in
            let c = count[k]
            return Bucket(t: k, dlMedian: median(dl[k] ?? []), rttMedian: median(rtt[k] ?? []),
                          lossPct: c.map { $0.pings > 0 ? Double($0.lost) / Double($0.pings) * 100 : 0 })
        }
    }

    static func linkState(_ pings: [Sample]) -> LinkState {
        guard let last = pings.last else { return .idle }
        let recent = pings.suffix(10)
        if !last.ok { return .down }
        let ok = recent.filter(\.ok)
        let loss = 1 - Double(ok.count) / Double(recent.count)
        if loss >= 0.2 || (median(ok.compactMap { $0.ms.map(Double.init) }) ?? 0) > 600 { return .unstable }
        return .good
    }

    static func verdict(_ state: LinkState, dl: Double?) -> String {
        switch state {
        case .idle: return "「計測を始める」を押すと、画面を消していても測り続けます。"
        case .down: return "通信できません。つながるまで測り続けます。"
        default: break
        }
        guard let dl else { return "下りの速度を測っています。" }
        var v: String
        if dl < 0.3 { v = "文字のチャットがやっと送れる程度です。" }
        else if dl < 1.5 { v = "メールや文字中心のページなら使えます。" }
        else if dl < 5 { v = "Web の閲覧や音声通話ができます。" }
        else if dl < 15 { v = "ビデオ会議や HD の動画が使えます。" }
        else { v = "大きなファイルのやり取りも快適です。" }
        if state == .unstable { v += " ただし途切れやすく、通話や会議は乱れます。" }
        return v
    }

    static func csv(_ samples: [Sample]) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var rows = ["時刻,種類,成功,応答時間(ms),速度(Mbps),転送量(バイト),緯度,経度,移動の速さ(km/h),備考"]
        for s in samples {
            let kind = s.kind == .ping ? "応答確認" : s.kind == .dl ? "下り" : "上り"
            let note = s.capped == true ? "測定上限以上" : s.lt == true ? "この値未満" : ""
            let cols: [String] = [
                f.string(from: s.date), kind, s.ok ? "1" : "0",
                s.kind == .ping && s.ok ? "\(s.ms ?? 0)" : "",
                s.kind == .ping ? "" : String(format: "%.3f", s.mbps ?? 0),
                s.bytes.map(String.init) ?? "",
                s.lat.map { String(format: "%.5f", $0) } ?? "",
                s.lon.map { String(format: "%.5f", $0) } ?? "",
                s.kmh.map { String(format: "%.0f", $0) } ?? "",
                note,
            ]
            rows.append(cols.joined(separator: ","))
        }
        return rows.joined(separator: "\n") + "\n"
    }
}

enum Fmt {
    static func mbps(_ v: Double?) -> String {
        guard let v, !v.isNaN else { return "—" }
        if v < 1 { return String(format: "%.2f", v) }
        if v < 100 { return String(format: "%.1f", v) }
        return String(format: "%.0f", v)
    }

    static func speed(_ s: Sample?) -> String {
        guard let s else { return "—" }
        return (s.lt == true ? "<" : s.capped == true ? "≥" : "") + mbps(s.mbps)
    }

    static func bytes(_ b: Double) -> String {
        if b < 1e6 { return String(format: "%.0f KB", b / 1e3) }
        if b < 1e9 { return String(format: b < 1e7 ? "%.1f MB" : "%.0f MB", b / 1e6) }
        return String(format: "%.1f GB", b / 1e9)
    }

    static func dur(_ ms: Double) -> String {
        let s = Int((ms / 1000).rounded())
        if s < 60 { return "\(s)秒" }
        let m = s / 60
        if m < 60 { return "\(m)分" + (s % 60 > 0 ? "\(s % 60)秒" : "") }
        return "\(m / 60)時間" + (m % 60 > 0 ? "\(m % 60)分" : "")
    }

    static func time(_ t: Double, seconds: Bool = true) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "ja_JP")
        f.dateFormat = seconds ? "HH:mm:ss" : "HH:mm"
        return f.string(from: Date(timeIntervalSince1970: t / 1000))
    }
}
