// AirChatOpenFlux для iOS — туннель через документ: ядро на Go внутри процесса
// плюс три слоя перехвата трафика (OpenFluxRouting).
//
// Модуль намеренно почти не содержит логики повторов и расписаний — этим
// занимается openFluxController на стороне JS, где видно и настройки, и
// состояние сети, и экран. Здесь только то, чего из JS не сделать: поднять
// ядро и увести в него сокеты приложения.
//
// Отличие от Android-близнеца — в том, чего здесь нет. Нет foreground-сервиса:
// iOS такого понятия не знает, и туннель живёт ровно столько, сколько живёт
// процесс. Зато есть счётчик соединений (OpenFluxTunnelLog): на Android можно
// посмотреть на ProxySelector и быть уверенным, что трафик пошёл в прокси, а
// здесь это надо доказывать.
import ExpoModulesCore
import Foundation
import Network

/// Ядра нет в сборке или iOS слишком старая — не ошибка, а состояние.
internal final class OpenFluxUnavailableException: Exception, @unchecked Sendable {
  override var code: String { "ERR_OPENFLUX_UNAVAILABLE" }
  override var reason: String { "Ядро OpenFlux недоступно в этой сборке" }
}

/// Текст сюда приходит от ядра — он и попадает пользователю в «Повторить».
internal final class OpenFluxStartException: GenericException<String>, @unchecked Sendable {
  override var code: String { "ERR_OPENFLUX_START" }
  override var reason: String { param }
}

/**
 * Значения по умолчанию совпадают с DEFAULT_CONFIG.openflux (src/core/config.ts)
 * и с Android-версией записи. Дублирование осознанное: JS может прислать запись
 * без поля, и тогда лучше поднять туннель на разумных значениях, чем упасть на
 * пустой строке.
 *
 * socksAddr от JS на iOS не используется: адрес выбирает OpenFluxRouting, и там
 * же объяснено, почему порт обязан быть постоянным на весь процесс. Поле
 * оставлено, чтобы запись совпадала с Android и не заставляла JS знать про
 * платформу.
 */
struct OpenFluxStartOptions: Record {
  @Field var transport: String = "yandex"
  @Field var docUrl: String = ""
  @Field var socksAddr: String = "127.0.0.1:0"
  @Field var dns: String = "1.1.1.1:53"
}

public class AirChatOpenFluxModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AirChatOpenFlux")

    // Перехват HTTP ставится сразу, а не при первом старте туннеля, и это не
    // перестраховка: React Native спрашивает конфигурацию своей сессии один
    // раз, на первом же запросе. Опоздать сюда — значит остаться без второго
    // слоя до перезапуска приложения. Подробности в OpenFluxRouting.
    OnCreate {
      OpenFluxRouting.shared.prepare()
#if AIRCHAT_OWNER_ACCEPTANCE
      OpenFluxOwnerAcceptance.scheduleIfRequested()
#endif
    }

    AsyncFunction("isSupported") {
      OpenFluxCore.isAvailable && OpenFluxRouting.shared.isPlatformCapable
    }

    // AsyncFunction по умолчанию выполняется не на главном потоке, и здесь это
    // принципиально: OpenFluxStart ходит в сеть (открывает документ, ждёт
    // ответа Яндекса) и на главном потоке заморозил бы интерфейс.
    AsyncFunction("start") { (options: OpenFluxStartOptions) -> String in
      try self.startTunnel(options)
    }

    AsyncFunction("verifyHTTPS") { () async -> Bool in
      guard #available(iOS 17.0, *), let addr = OpenFluxCore.currentAddr(), let port = NWEndpoint.Port(rawValue: addr.port) else { return false }
      let config = URLSessionConfiguration.ephemeral
      var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: NWEndpoint.Host(addr.host), port: port)); proxy.allowFailover = false
      config.proxyConfigurations = [proxy]; config.timeoutIntervalForRequest = 15; config.timeoutIntervalForResource = 20
      let session = URLSession(configuration: config); defer { session.invalidateAndCancel() }
      do {
        let (data, response) = try await session.data(from: URL(string: "https://www.cloudflare.com/cdn-cgi/trace")!)
        return (response as? HTTPURLResponse)?.statusCode == 200 && data.count < 8192 && String(data: data, encoding: .utf8)?.contains("ip=") == true
      } catch { return false }
    }

    AsyncFunction("authorizeSession") { (document: String, renew: Bool) async -> Bool in
      guard OpenFluxCore.isAvailable, #available(iOS 17.0, *) else { return false }
      if !renew, FluxSessionStore.load(document: document) != nil { return true }
      return await FluxSessionPresenter.shared.authorize(document: document)
    }

    AsyncFunction("stop") {
      self.stopTunnel()
    }

    AsyncFunction("isRunning") {
      OpenFluxCore.isRunning()
    }

    AsyncFunction("socksAddr") { () -> String? in
      guard let addr = OpenFluxCore.currentAddr() else { return nil }
      return "\(addr.host):\(addr.port)"
    }

    // Односторонне: ядро умеет только включить отладку (utils/debug.go).
    AsyncFunction("enableTunnelStats") {
      guard OpenFluxCore.isAvailable else { throw OpenFluxUnavailableException() }
      OpenFluxTunnelLog.shared.enable()
    }

    AsyncFunction("tunnelStats") { () -> [String: Any] in
      let log = OpenFluxTunnelLog.shared.snapshot()
      let routing = OpenFluxRouting.shared.state()
      return [
        "counting": log.enabled,
        "connections": log.connections,
        "failures": log.failures,
        "lastTarget": log.lastTarget as Any,
        "lastAt": log.lastAt.map { $0.timeIntervalSince1970 * 1000 } as Any,
        "systemProxy": routing.systemProxy,
        "httpProxy": routing.httpProxy
      ]
    }

    OnDestroy {
      // Перезагрузка JS (dev-reload, смена пользователя) пересоздаёт модуль, но
      // не процесс: ядро осталось бы поднятым и на следующий start ответило бы
      // «клиент уже запущен».
      if OpenFluxCore.isRunning() {
        self.stopTunnel()
      }
    }
  }

  private func startTunnel(_ options: OpenFluxStartOptions) throws -> String {
    guard OpenFluxCore.isAvailable, OpenFluxRouting.shared.isPlatformCapable else {
      throw OpenFluxUnavailableException()
    }

    // Ссылка на документ — это ключ к нему, а не настройка: в репозиторий она
    // не кладётся и в сборке без EXPO_PUBLIC_OPENFLUX_DOC_URL приходит пустой.
    // Отвечаем внятно, а не невнятной ошибкой ядра.
    let docUrl = options.docUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !docUrl.isEmpty else {
      throw OpenFluxStartException("В этой сборке не задана ссылка на документ OpenFlux")
    }

    let transport = nonEmpty(options.transport, or: "yandex")
    let dns = nonEmpty(options.dns, or: "1.1.1.1:53")
    let routing = OpenFluxRouting.shared

    // Ни docUrl, ни текста ошибки с ним в лог не пишем: он даёт право писать в
    // документ, а логи с устройства достаёт кто угодно.
    func launchCore(at socksAddr: String) -> String? {
      OpenFluxCore.start(transport: transport, docURL: docUrl, socksAddr: socksAddr, dns: dns)
    }

    var error = launchCore(at: routing.preferredSocksAddr())

    // Зарезервированный порт мог за это время кто-то занять. Туннель важнее
    // второго слоя перехвата: поднимаемся на любом свободном порту, а про то,
    // что слой 2 в этот раз мимо, честно скажет tunnelStats. Повторяем только
    // на занятом порту — на любой другой ошибке (документ недоступен, нет
    // сети) второй заход просто удвоил бы ожидание.
    if let first = error,
       first.contains("address already in use"),
       routing.preferredSocksAddr() != routing.fallbackSocksAddr() {
      error = launchCore(at: routing.fallbackSocksAddr())
    }

    if let error {
      throw OpenFluxStartException(error)
    }

    guard let addr = OpenFluxCore.currentAddr() else {
      // Без адреса туннель бесполезен — трафик в него не увести. Оставлять
      // ядро поднятым в таком виде нельзя, иначе следующий старт упрётся в
      // «клиент уже запущен».
      OpenFluxCore.stop()
      throw OpenFluxStartException("Ядро поднялось, но не сообщило адрес SOCKS5")
    }

    routing.activate(host: addr.host, port: addr.port)
    return "\(addr.host):\(addr.port)"
  }

  private func stopTunnel() {
    // Сначала возвращаем трафик напрямую и только потом гасим ядро: наоборот —
    // это окно, в котором новые соединения идут в уже мёртвый SOCKS5.
    OpenFluxRouting.shared.deactivate()
    OpenFluxCore.stop()
  }

  private func nonEmpty(_ value: String, or fallback: String) -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? fallback : trimmed
  }
}

#if AIRCHAT_OWNER_ACCEPTANCE
/** Bounded operator probe; explicit sessions never activate app-wide routing. */
private enum OpenFluxOwnerAcceptance {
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
