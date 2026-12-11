import CoreLocation
import Foundation
import Observation

private let base = "https://speed.cloudflare.com"  // 速度計測用の公開サーバー
private func uptimeMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
private func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

/// 下りの計測1回分。届いたデータの量と時刻を受け取る。
private final class DownloadProbe: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var total = 0, first = 0, status = 0
    private var tResp = 0.0, tFirst = 0.0, tEnd = 0.0
    private var cont: CheckedContinuation<Void, Never>?
    private var finished = false

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        lock.withLock {
            tResp = uptimeMs()
            status = (response as? HTTPURLResponse)?.statusCode ?? 0
        }
        // 応答が始まってから最長4秒だけ受け取る
        DispatchQueue.global().asyncAfter(deadline: .now() + 4) { dataTask.cancel() }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.withLock {
            if total == 0 {
                first = data.count
                tFirst = uptimeMs()
            }
            total += data.count
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let c: CheckedContinuation<Void, Never>? = lock.withLock {
            tEnd = uptimeMs()
            finished = true
            defer { cont = nil }
            return cont
        }
        c?.resume()
    }

    func run(_ session: URLSession, bytes: Int) async -> (total: Int, first: Int, status: Int, tResp: Double, tFirst: Double, tEnd: Double) {
        var req = URLRequest(url: URL(string: "\(base)/__down?bytes=\(bytes)&r=\(UUID().uuidString)")!)
        req.timeoutInterval = 5  // 応答が始まるまで待つ時間
        let task = session.dataTask(with: req)
        task.delegate = self
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            let done = lock.withLock { () -> Bool in
                if finished { return true }
                cont = c
                return false
            }
            if done { c.resume() } else { task.resume() }
        }
        return lock.withLock { (total, first, status, tResp, tFirst, tEnd) }
    }
}

/// 画面を消している間もアプリを動かし続けるために、位置情報の更新を受け続ける。
private final class LocationKeeper: NSObject, CLLocationManagerDelegate {
    let manager = CLLocationManager()
    var last: CLLocation?
    var onAuthChange: ((CLAuthorizationStatus) -> Void)?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.distanceFilter = 50
        manager.pausesLocationUpdatesAutomatically = false
        manager.activityType = .otherNavigation
    }

    func start() {
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        manager.startUpdatingLocation()
    }

    func stop() {
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
        last = nil
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) { last = locations.last }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { onAuthChange?(manager.authorizationStatus) }
}

private struct Saved: Codable {
    var startedAt: Double
    var mode: String
    var bytes: Int
    var running: Bool
    var samples: [Sample]
}

@MainActor
@Observable
final class Monitor {
    private(set) var samples: [Sample] = []
    private(set) var running = false
    private(set) var bytesUsed = 0
    private(set) var startedAt = nowMs()
    private(set) var stats = Stats()
    private(set) var state: LinkState = .idle
    private(set) var serverTrouble = false
    private(set) var locationDenied = false
    private(set) var kmh: Double?
    var mode = Mode.watch { didSet { if oldValue != mode { save() } } }

    @ObservationIgnored private var loopTask: Task<Void, Never>?
    @ObservationIgnored private var lastSave = 0.0
    @ObservationIgnored private let location = LocationKeeper()
    @ObservationIgnored private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.urlCache = nil
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()
    private static let maxSamples = 60_000
    private static var file: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("session.json")
    }

    init() {
        location.onAuthChange = { [weak self] s in
            Task { @MainActor in self?.locationDenied = (s == .denied || s == .restricted) }
        }
        if let data = try? Data(contentsOf: Self.file), let s = try? JSONDecoder().decode(Saved.self, from: data) {
            samples = s.samples
            bytesUsed = s.bytes
            startedAt = s.startedAt
            mode = Mode.named(s.mode)
            refresh()
            if s.running { start() }  // 計測中に終了したときは、開き直すと続きから測る
        }
    }

    // MARK: 操作

    func start() {
        guard !running else { return }
        running = true
        serverTrouble = false
        location.start()
        loopTask = Task { await loop() }
        refresh()
        save()
    }

    func stop() {
        running = false
        loopTask?.cancel()
        loopTask = nil
        location.stop()
        kmh = nil
        refresh()
        save()
    }

    func reset() {
        if running { stop() }
        samples = []
        bytesUsed = 0
        startedAt = nowMs()
        refresh()
        save()
    }

    func save() {
        lastSave = uptimeMs()
        let s = Saved(startedAt: startedAt, mode: mode.id, bytes: bytesUsed, running: running, samples: samples)
        if let data = try? JSONEncoder().encode(s) { try? data.write(to: Self.file, options: .atomic) }
    }

    func csvFile() -> URL? {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd_HHmm"
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("回線計測_\(f.string(from: Date(timeIntervalSince1970: startedAt / 1000))).csv")
        guard let data = ("\u{feff}" + Core.csv(samples)).data(using: .utf8), (try? data.write(to: url)) != nil else { return nil }
        return url
    }

    /// 画面に出す値を作り直す
    func refresh() {
        let now = nowMs()
        stats = Core.stats(samples, now: now, running: running)
        state = running ? Core.linkState(samples.filter { $0.kind == .ping && now - $0.t < 60_000 }) : .idle
        if let s = location.last?.speed, s >= 0 { kmh = s * 3.6 } else { kmh = nil }
    }

    func last(_ kind: Kind) -> Sample? { samples.last { $0.kind == kind } }

    // MARK: 計測

    private func record(_ sample: Sample?) {
        guard var s = sample else {
            serverTrouble = true
            return
        }
        if s.kind != .ping { serverTrouble = false }
        if let loc = location.last, -loc.timestamp.timeIntervalSinceNow < 120 {
            s.lat = loc.coordinate.latitude
            s.lon = loc.coordinate.longitude
            if loc.speed >= 0 { s.kmh = loc.speed * 3.6 }
        }
        samples.append(s)
        bytesUsed += s.kind == .ping ? Core.pingCost : (s.bytes ?? 0)
        if samples.count > Self.maxSamples { samples.removeFirst(samples.count - Self.maxSamples) }
        refresh()
        if uptimeMs() - lastSave > 60_000 { save() }
    }

    private func loop() async {
        // 開き直したときに測り直して通信量を増やさないよう、前回の計測時刻から数える
        func since(_ kind: Kind) -> Double? { last(kind).map { uptimeMs() - (nowMs() - $0.t) } }
        var lastDl = since(.dl) ?? -.infinity
        var lastUl = since(.ul) ?? uptimeMs() - mode.ulEvery + 4000
        var dlBytes = mode.dlBytes
        while !Task.isCancelled {
            let m = mode
            let c0 = uptimeMs()
            let p = await ping()
            if Task.isCancelled { return }
            record(p)
            if p.ok {
                if c0 - lastDl >= m.dlEvery {
                    lastDl = c0
                    dlBytes = min(max(dlBytes, m.dlBytes), m.dlMax)
                    let d = await download(dlBytes)
                    if Task.isCancelled { return }
                    record(d)
                    if let d { dlBytes = Core.nextDlBytes(m, bytes: dlBytes, sample: d) }
                } else if c0 - lastUl >= m.ulEvery {
                    lastUl = c0
                    let u = await upload(m.ulBytes, rtt: Double(p.ms ?? 0))
                    if Task.isCancelled { return }
                    record(u)
                }
            }
            let wait = max(0, m.pingEvery - (uptimeMs() - c0))
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000))
        }
    }

    private func ping() async -> Sample {
        let t = nowMs()
        let p0 = uptimeMs()
        var req = URLRequest(url: URL(string: "\(base)/__down?bytes=0&r=\(UUID().uuidString)")!)
        req.timeoutInterval = Core.pingTimeout / 1000
        let ok = (try? await session.data(for: req)) != nil
        return Sample(t: t, kind: .ping, ok: ok, ms: Int((uptimeMs() - p0).rounded()))
    }

    /// 返り値が nil のときは、サーバーが計測を受け付けなかった
    private func download(_ bytes: Int) async -> Sample? {
        let t = nowMs()
        let r = await DownloadProbe().run(session, bytes: bytes)
        if r.status != 0, !(200..<300).contains(r.status) { return nil }
        if r.total == 0 { return Sample(t: t, kind: .dl, ok: false, mbps: 0, bytes: 0) }
        let v = Core.downloadRate(total: r.total, first: r.first, tResp: r.tResp, tFirst: r.tFirst, tEnd: r.tEnd)
        return Sample(t: t, kind: .dl, ok: true, mbps: v.mbps, bytes: r.total, capped: v.capped ? true : nil)
    }

    private func upload(_ bytes: Int, rtt: Double) async -> Sample? {
        let t = nowMs()
        let p0 = uptimeMs()
        var req = URLRequest(url: URL(string: "\(base)/__up?r=\(UUID().uuidString)")!)
        req.httpMethod = "POST"
        req.setValue("text/plain", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 10
        do {
            let (_, resp) = try await session.upload(for: req, from: Data(count: bytes))
            if let h = resp as? HTTPURLResponse, !(200..<300).contains(h.statusCode) { return nil }
            // 返事が戻る時間（応答時間）を引いて、送るのにかかった時間にする
            let v = Core.rate(bytes: bytes, ms: uptimeMs() - p0 - rtt)
            return Sample(t: t, kind: .ul, ok: true, mbps: v.mbps, bytes: bytes, capped: v.capped ? true : nil)
        } catch let e as URLError where e.code == .timedOut {
            // 時間切れのときは「この速度より遅い」ことだけが分かる
            return Sample(t: t, kind: .ul, ok: true, mbps: Core.rate(bytes: bytes, ms: 10_000).mbps, bytes: bytes, lt: true)
        } catch {
            return Sample(t: t, kind: .ul, ok: false, mbps: 0, bytes: 0)
        }
    }
}
