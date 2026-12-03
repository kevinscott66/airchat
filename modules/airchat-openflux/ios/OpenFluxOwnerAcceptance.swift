import Foundation
import Network

#if AIRCHAT_OWNER_ACCEPTANCE
/** Bounded operator-only routing matrix; normal app startup never runs it. */
enum OpenFluxOwnerAcceptance {
  private static let onceLock = NSLock()
  private static var scheduled = false
  static func scheduleIfRequested() {
    guard ProcessInfo.processInfo.arguments.contains("--airchat-openflux-acceptance") else { return }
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
    guard let before, let object = (try? JSONSerialization.jsonObject(with: before)) as? [String: Any], let config = object["openflux"] as? [String: Any], config["enabled"] as? Bool == false, config["transport"] as? String == "official", let profile = config["profileJSON"] as? String, !profile.isEmpty, !OpenFluxCore.isRunning() else {
      result["refused"] = "requires stopped optional channel"; return
    }
    let topic = "airchat-accept-" + UUID().uuidString.lowercased()
    result["directWebSocket"] = await webSocket(topic: topic, proxy: nil)
    guard OpenFluxCore.start(transport: "official", docURL: profile, socksAddr: "127.0.0.1:0", dns: "1.1.1.1:53") == nil else { result["coreStartFailed"] = true; return }
    ownsCore = true
    guard let address = OpenFluxCore.currentAddr(), let port = NWEndpoint.Port(rawValue: address.port) else { result["coreAddressMissing"] = true; return }
    var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(address.host), port: port))
    proxy.allowFailover = false
    result["proxiedHTTPS"] = await https(url: URL(string: "https://www.cloudflare.com/cdn-cgi/trace")!, proxy: proxy)
    result["proxiedCloudVault"] = await https(url: URL(string: "https://vault.dobropalm.tech/health")!, proxy: proxy)
    result["proxiedWebSocket"] = await webSocket(topic: topic, proxy: proxy)
    let endpoint = "\(address.host):\(address.port)"
    result["replacementWithoutGlobal"] = await replacement(topic: topic, endpoint: endpoint)
    activatedRouting = true
    OpenFluxRouting.shared.activate(host: address.host, port: address.port)
    result["plainWithGlobal"] = await webSocket(topic: topic, proxy: nil)
    result["replacementWithGlobal"] = await replacement(topic: topic, endpoint: endpoint)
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
#endif
