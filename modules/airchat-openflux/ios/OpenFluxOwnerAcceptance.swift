import CryptoKit
import Foundation
import Network

#if AIRCHAT_OWNER_ACCEPTANCE
/** Bounded operator-only routing matrix; normal app startup never runs it. */
enum OpenFluxOwnerAcceptance {
  private static let onceLock = NSLock()
  private static var scheduled = false
  static func scheduleIfRequested() {
    let arguments = ProcessInfo.processInfo.arguments
    guard arguments.contains("--airchat-openflux-acceptance") || arguments.contains("--airchat-openflux-isolated") else { return }
    onceLock.lock(); let duplicate = scheduled; scheduled = true; onceLock.unlock()
    guard !duplicate else { return }
    Task.detached(priority: .utility) { await run() }
  }

  private static func run() async {
    guard #available(iOS 17.0, *), let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
    let source = documents.appendingPathComponent("airchat-config.json")
    let output = documents.appendingPathComponent("openflux-owner-acceptance.json")
    let before = try? Data(contentsOf: source)
    var result: [String: Any] = ["v": 1, "startedAt": Date().timeIntervalSince1970 * 1000, "build": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""]
    var ownsCore = false
    var activatedRouting = false
    defer {
      if activatedRouting { OpenFluxRouting.shared.deactivate() }
      if ownsCore { OpenFluxCore.stop() }
      result["coreStopped"] = !OpenFluxCore.isRunning()
      result["configUnchanged"] = before == (try? Data(contentsOf: source))
      result["finishedAt"] = Date().timeIntervalSince1970 * 1000
      if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) { try? data.write(to: output, options: .atomic) }
    }
    let isolated = ProcessInfo.processInfo.arguments.contains("--airchat-openflux-isolated")
    let environment = ProcessInfo.processInfo.environment
    var isolatedProfile: String?
    if isolated {
      let file = documents.appendingPathComponent("openflux-owner-profile.json")
      if let info = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
         info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? Int.max) <= 256 * 1024,
         let value = try? String(contentsOf: file, encoding: .utf8), !value.isEmpty { isolatedProfile = value }
    }
    guard let before, let object = (try? JSONSerialization.jsonObject(with: before)) as? [String: Any], let config = object["openflux"] as? [String: Any],
          (isolated ? isolatedProfile != nil : config["enabled"] as? Bool == false && config["transport"] as? String == "official"),
          let profile = isolated ? isolatedProfile : config["profileJSON"] as? String, !profile.isEmpty, !OpenFluxCore.isRunning() else {
      result["refused"] = "requires stopped optional channel"; return
    }
    let topic = "airchat-accept-" + UUID().uuidString.lowercased()
    result["directWebSocket"] = await webSocket(topic: topic, proxy: nil)
    guard OpenFluxCore.start(transport: "official", docURL: profile, socksAddr: "127.0.0.1:0", dns: "1.1.1.1:53") == nil else { result["coreStartFailed"] = true; return }
    ownsCore = true
    guard let address = OpenFluxCore.currentAddr(), let port = NWEndpoint.Port(rawValue: address.port) else { result["coreAddressMissing"] = true; return }
    var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(address.host), port: port))
    proxy.allowFailover = false
    if let runID = environment["OPENFLUX_TEST_RUN_ID"] {
      do {
        result.merge(try await OpenFluxNativeTrafficCheck.transfer(proxy: proxy, documents: documents)) { _, new in new }
        result["runID"] = runID
      } catch { result["transferFailed"] = true; return }
    }
    result["proxiedHTTPS"] = await https(url: URL(string: "https://www.cloudflare.com/cdn-cgi/trace")!, proxy: proxy)
    result["proxiedCloudVault"] = await https(url: URL(string: "https://vault.dobropalm.tech/health")!, proxy: proxy)
    result["proxiedWebSocket"] = await webSocket(topic: topic, proxy: proxy)
    let endpoint = "\(address.host):\(address.port)"
    result["replacementWithoutGlobal"] = await replacement(topic: topic, endpoint: endpoint)
    activatedRouting = true
    OpenFluxRouting.shared.activate(host: address.host, port: address.port)
    result["plainWithGlobal"] = await webSocket(topic: topic, proxy: nil)
    result["replacementWithGlobal"] = await replacement(topic: topic, endpoint: endpoint)
    if let runID = environment["OPENFLUX_TEST_RUN_ID"] {
      OpenFluxRouting.shared.deactivate(); activatedRouting = false
      result["stage"] = "await_gateway_stop"
      if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) { try? data.write(to: output, options: .atomic) }
      do {
        result["closedGatewayNoFallback"] = try await OpenFluxNativeTrafficCheck.closedGateway(proxy: proxy, documents: documents, runID: runID)
        try Task.checkCancellation()
        result["stage"] = "complete"
      } catch { result["closedGatewayNoFallback"] = false }
    }
  }

  private static func replacement(topic: String, endpoint: String) async -> [String: Any] {
    await withCheckedContinuation { continuation in
      AirChatOpenFluxRunWebSocketAcceptance(endpoint, topic) { result in
        continuation.resume(returning: result as? [String: Any] ?? ["ok": false])
      }
    }
  }

  @available(iOS 17.0, *)
  private static func configuration(proxy: ProxyConfiguration?) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 10
    config.timeoutIntervalForResource = 12
    if let proxy { config.proxyConfigurations = [proxy] }
    return config
  }

  @available(iOS 17.0, *)
  private static func https(url: URL, proxy: ProxyConfiguration) async -> [String: Any] {
    let started = Date()
    let session = URLSession(configuration: configuration(proxy: proxy))
    defer { session.invalidateAndCancel() }
    do {
      let (data, response) = try await session.data(from: url)
      var out: [String: Any] = ["status": (response as? HTTPURLResponse)?.statusCode ?? 0, "bytes": data.count, "elapsedMs": Date().timeIntervalSince(started) * 1000]
      if data.count < 8192, let text = String(data: data, encoding: .utf8), let line = text.split(separator: "\n").first(where: { $0.hasPrefix("ip=") }) { out["exitIP"] = String(line.dropFirst(3)) }
      return out
    } catch { return failure(error, started: started) }
  }

  @available(iOS 17.0, *)
  private static func webSocket(topic: String, proxy: ProxyConfiguration?) async -> [String: Any] {
    let started = Date()
    let session = URLSession(configuration: configuration(proxy: proxy))
    let socket = session.webSocketTask(with: URL(string: "wss://ntfy.sh/" + topic + "/ws")!)
    let timeout = Task { try? await Task.sleep(nanoseconds: 12_000_000_000); if !Task.isCancelled { socket.cancel(with: .goingAway, reason: nil) } }
    defer { timeout.cancel(); socket.cancel(with: .normalClosure, reason: nil); session.invalidateAndCancel() }
    socket.resume()
    do {
      let message = try await socket.receive()
      let data: Data
      switch message { case .data(let value): data = value; case .string(let value): data = Data(value.utf8); @unknown default: return ["ok": false] }
      let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      return ["ok": event?["event"] as? String == "open", "status": (socket.response as? HTTPURLResponse)?.statusCode ?? 0, "elapsedMs": Date().timeIntervalSince(started) * 1000]
    } catch {
      var out = failure(error, started: started)
      out["status"] = (socket.response as? HTTPURLResponse)?.statusCode ?? 0
      return out
    }
  }

  private static func failure(_ error: Error, started: Date) -> [String: Any] {
    let error = error as NSError
    return ["ok": false, "domain": error.domain, "code": error.code, "elapsedMs": Date().timeIntervalSince(started) * 1000]
  }
}

// Operator fixture only: public deterministic data, explicit non-fallback proxy.
@available(macOS 14.0, iOS 17.0, *)
enum OpenFluxNativeTrafficCheck {
#if DEBUG
    static var testSession: ((ProxyConfiguration?, TimeInterval) -> URLSession)?
#endif
    static func fixture(_ name: String, size: Int, documents: URL) throws -> Data {
        let url = documents.appendingPathComponent(name)
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true, info.fileSize == size else {
            throw NSError(domain: "OpenFluxAcceptance", code: 1)
        }
        let data = try Data(contentsOf: url)
        guard data.count == size else { throw NSError(domain: "OpenFluxAcceptance", code: 2) }
        return data
    }
    static func session(_ proxy: ProxyConfiguration?, seconds: TimeInterval = 35) -> URLSession {
#if DEBUG
        if let testSession { return testSession(proxy, seconds) }
#endif
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil; config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = seconds; config.timeoutIntervalForResource = seconds
        config.proxyConfigurations = proxy.map { [$0] } ?? []
        return URLSession(configuration: config)
    }
    static func transfer(proxy: ProxyConfiguration, documents: URL) async throws -> [String:Any] {
        let expected = try fixture("openflux-public-download.bin", size: 131072, documents: documents)
        let upload = try fixture("openflux-public-upload.bin", size: 65536, documents: documents)
        let network = session(proxy); defer { network.invalidateAndCancel() }
        let (download, response) = try await network.data(from: URL(string: "https://httpbingo.org/bytes/131072?seed=42")!)
        guard (response as? HTTPURLResponse)?.statusCode == 200, download.count == expected.count, SHA256.hash(data: download) == SHA256.hash(data: expected) else {
            throw NSError(domain: "OpenFluxAcceptance", code: 3)
        }
        var request = URLRequest(url: URL(string: "https://httpbingo.org/anything")!)
        request.httpMethod = "POST"; request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (echo, uploadResponse) = try await network.upload(for: request, from: upload)
        guard (uploadResponse as? HTTPURLResponse)?.statusCode == 200, echo.count <= 262144,
              let object = try JSONSerialization.jsonObject(with: echo) as? [String:Any],
              let encoded = object["data"] as? String, let part = encoded.split(separator: ",", maxSplits: 1).last,
              let decoded = Data(base64Encoded: String(part).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")), decoded.count == upload.count, SHA256.hash(data: decoded) == SHA256.hash(data: upload) else {
            throw NSError(domain: "OpenFluxAcceptance", code: 4)
        }
        let (trace, identityResponse) = try await network.data(from: URL(string: "https://www.cloudflare.com/cdn-cgi/trace")!)
        guard (identityResponse as? HTTPURLResponse)?.statusCode == 200, trace.count <= 8192,
              let text = String(data: trace, encoding: .utf8), text.split(separator: "\n").contains("loc=NL"),
              text.split(separator: "\n").contains("ip=150.237.70.21") else {
            throw NSError(domain: "OpenFluxAcceptance", code: 5)
        }
        return ["downloadBytes":download.count,"uploadBytes":upload.count,"downloadHashVerified":true,
                "uploadHashVerified":true,"expectedIdentity":true,"country":"NL"]
    }
    static func closedGateway(proxy: ProxyConfiguration, documents: URL, runID: String) async throws -> Bool {
        try Task.checkCancellation()
        guard UUID(uuidString: runID) != nil else { throw NSError(domain: "OpenFluxAcceptance", code: 6) }
        let marker = documents.appendingPathComponent("openflux-gateway-stopped.json")
        var confirmed = false
        for _ in 0..<70 {
            if let info = try? marker.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
               info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? 99999) < 4096,
               let data = try? Data(contentsOf: marker), let value = try? JSONSerialization.jsonObject(with: data) as? [String:Any],
               value["runID"] as? String == runID, value["gatewayStopped"] as? Bool == true { confirmed = true; break }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        guard confirmed else { throw NSError(domain: "OpenFluxAcceptance", code: 7) }
        try Task.checkCancellation()
        let network = session(proxy, seconds: 5); defer { network.invalidateAndCancel() }
        do {
            _ = try await network.data(from: URL(string: "https://www.cloudflare.com/cdn-cgi/trace?closed=" + UUID().uuidString)!)
            return false
        } catch {
            try Task.checkCancellation()
            let failure = error as NSError
            let expected = [URLError.cannotConnectToHost.rawValue, URLError.networkConnectionLost.rawValue,
                            URLError.timedOut.rawValue, URLError.cannotFindHost.rawValue, URLError.dnsLookupFailed.rawValue]
            guard !(error is CancellationError), failure.domain == NSURLErrorDomain, expected.contains(failure.code) else { throw error }
            // A proxy failure is inconclusive if ordinary internet also failed.
            let direct = session(nil, seconds: 5); defer { direct.invalidateAndCancel() }
            let (body, response) = try await direct.data(from: URL(string: "https://www.cloudflare.com/cdn-cgi/trace?control=" + UUID().uuidString)!)
            try Task.checkCancellation()
            guard (response as? HTTPURLResponse)?.statusCode == 200, !body.isEmpty, body.count <= 8192 else {
                throw NSError(domain: "OpenFluxAcceptance", code: 8)
            }
            return true
        }
    }
}

#endif
