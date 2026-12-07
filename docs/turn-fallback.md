# Optional authenticated TURN fallback (prepared; not deployed)

TURN extends existing direct WebRTC calls. The signed Socket.IO registration,
offer/answer/candidate payloads and default ICE policy remain unchanged. Clients
continue to try direct paths. A missing, disabled or malformed TURN configuration
leaves the legacy registration ACK and `registered` event exactly unchanged.
Malformed configuration logs only `turn_disabled / invalid_turn_config` once at
server creation; signaling continues. No public deployment is implied by this doc.

## Server contract

Only after the existing Ed25519 challenge proof succeeds may a registration ACK add:

```js
{
  ok: true, roomId, peerId, // existing fields
  capabilities: { iceServers: 1 },
  iceServers: { // may be absent when the optional credential budget is exhausted
    servers: [{ urls: 'turn:public-name:3478?transport=udp', username, credential }],
    expiresAt: 1800003600000, // absolute epoch milliseconds
    refreshAfter: 1800003300000
  }
}
```

`registered` still emits only `{roomId, peerId}`. Old clients can ignore all new
ACK fields. When the capability is advertised, a registered socket can request
`ice-servers` with exactly `{}` and an ACK callback. Success is
`{ok:true, iceServers:<lease>}`; failure is `{ok:false,error}` where error is
`not_registered`, `invalid_payload`, `rate_limited` or `turn_unavailable`. The
socket's current verified registration selects the identity; payloads cannot select
a peer or change URLs. The existing per-socket signaling limit also applies.
No handler/capability is installed while disabled, so clients must not probe an
old server and wait for an ACK timeout before creating a direct connection.

`signaling-server/turn.env.example` describes opt-in operator configuration. The
default is OFF. URLs are a bounded JSON array of 1–4 unique explicit-port public
DNS `turn:` or `turns:` URLs; TLS requires TCP. The secret is 32 or more random
bytes encoded canonical base64url and remains server-side. TTL is 600–86400
seconds, default3600. The literal secret text, rather than decoded bytes, is the
HMAC key, matching coturn. Usernames contain expiry seconds plus a 128-bit keyed
peer hash, not the public peer identity. Credentials and peer/IP identifiers are
never logged by this provider.

Credential responses are cached per peer until `refreshAfter` (five minutes before
expiry, or half TTL if shorter). All requests including cached responses and
registration-issued leases count toward independent 60-second quotas: 8 per
socket, 8 per verified peer across reconnects, and32 per resolved client IP. IP
resolution reuses existing trusted-proxy validation. IP/peer buckets and lease
cache each cap at1024 entries; full maps reject the optional feature instead of
evicting rate history. Expired entries are pruned on demand, with no background
timers. Registration and ordinary signaling continue when a lease is unavailable.
These are abuse bounds, not a defense against arbitrary distributed Sybil identities;
the TURN service also needs allocation and bandwidth quotas.

## Client behavior and compatibility

The client consumes optional lease data only in the successful signed-registration
ACK, before registration readiness resolves. It does not interpret the earlier
`registered` event as readiness. Without the capability it makes no extra request
and adds no network wait to the existing call path. Only an advertised capability
loads the optional credential module; import failure or a 2.5-second import
limit preserves registration and configured/direct routes. Disconnect cancels the
pending load, and late completion cannot attach a lease to another registration.
Static configured STUN/TURN
entries remain in their original order; validated leased TURN entries are appended.
The production ICE transport policy continues to allow direct candidates.

For this first implementation dynamic TURN URLs must use the exact hostname of
the configured signaling URL, with an explicit valid port. Cross-host, literal-IP,
malformed, duplicated or oversized leases are ignored. Credentials, timestamps and
TTL are bounded and checked before passing them to WebRTC; no response body or
credential is logged. Operator URLs must therefore use the existing signaling
hostname. Separately configured static TURN remains supported.

A cached lease is refreshed only when preparing another peer connection, at most
once per minute on failure. Concurrent callers share the same bounded 2.5-second
request. A failed refresh retains a still-valid lease; expired leases are omitted.
Disconnect cancels pending requests and clears leases/capabilities; stale ACKs
cannot refill another connection's state. No timer changes an established call's
peer connection, routes or media. Active-call TTL renewal is an acceptance gate
below, not an implemented reliability guarantee.

## Deployment and rollback gates

The private task report holds current host/capacity observations and a placeholder
service/config plan. No production changes may run before approval for the concrete
reviewed commit and server plan. Deployment packaging must include `turn.js`.

Before selecting a daemon artifact, check the exact distribution build and any
verified backports against [upstream security advisories](https://github.com/coturn/coturn/security/advisories).
Repository availability and a matching upstream version string do not establish
patch status. The investigated distribution candidate is not approved by this
preparation; package/source security and selected-release compatibility remain
separate gates. Preserve shared system libraries/services when staging a runtime.

Use a separate nonprivileged TURN service, explicit public listening/relay address,
UDP/TCP3478, TLS5349, a bounded UDP relay range, authenticated TURN REST, allocation
quotas and capacity limits. Existing nginx443 and signaling routes stay unchanged.
Use the existing public-name certificate through a separate restricted copy and
renewal hook; never relax the certificate/private-key permissions globally.

Restrict relay destinations to public media peers. Deny private, loopback,
link-local/metadata, admin mesh and multicast ranges, including IPv6/mapped forms.
Additionally enforce a service-UID-scoped egress policy against public admin
addresses and this host's nonrelay ports. Preserve same-server relay-to-relay UDP
traffic in the bounded relay range: blanket denial of the TURN host's public IP
would break two relayed peers using this same server. Disable TCP *relay endpoints*
while retaining TCP/TLS *client listeners*. Validate the selected coturn version's
configuration and SSRF controls before enabling public access.

First stage server code with TURN disabled and verify old clients/direct calls.
Then validate coturn and signed credentials privately; enable only after listeners,
TLS, egress restrictions and quotas pass. Reverting TURN_ENABLED to0 restores the
legacy contract on next signaling start; stop only the isolated TURN unit and
remove only the task-added ingress/egress rules. Revert signaling code via its
existing rollback procedure if needed. No shared nginx, VPN or unrelated unit
should be restarted. Restarting signaling interrupts sockets, so coordinate the
short maintenance window rather than claiming zero disruption.

## Acceptance required before release

Local Node/Socket.IO tests verify lease format, authentication, rate limits and
backward compatibility; they do not prove a real coturn allocation or working
media. Obtain real relay candidates and a selected relay pair, and sustained
bidirectional audio/video on physical Android↔browser and iPhone↔Android across
separate networks. Exercise microphone/video toggles, reconnect, hangup and calls
where direct paths work, TURN is disabled/unreachable or a lease request fails.
Use relay-only ICE only in acceptance fixtures; leave production policy allowing
direct candidates.

Refreshing the credential lease does not by itself update a running peer
connection or prove a coturn allocation survives credential expiry. Test an actual
call across TTL and allocation/channel refresh boundaries, plus network changes
and ICE restarts with a newly fetched lease. Decide active-call renewal/ICE-restart
behavior from those observations before advertising long-call reliability.

References: current coturn [TURN REST authentication documentation](https://github.com/coturn/coturn/blob/master/README.turnserver)
and [configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf).
