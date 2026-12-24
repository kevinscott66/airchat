# Voice and video media lifecycle

Call signaling remains in `src/core/social/callService.ts`: signed offer/answer
SDP, existing call IDs, peer checks, timeouts and generation-based cancellation.
Media travels over WebRTC; serving the website alone does not carry its audio
or video. Existing ICE/STUN/TURN configuration still determines connectivity.

## Preparation and consent

All UI outgoing entry points use `src/ui/callPreparation.ts`. Preparation is
local UI state, separate from the signaling call state. The overlay displays
`CallPrejoin` before starting an outgoing call or accepting an unlocked incoming
call in a compact themed sheet. Microphone and camera start OFF. Only an explicit switch requests the
selected device permissions and captures a local preview. The peer receives
nothing from that preview. Joining stops/releases the preview, then passes the
chosen media preferences to the call service. Camera changes release the previous
capture immediately while retaining the preview frame's dimensions with a loading
indicator; joining stays disabled until the new capture settles.
A locked incoming call uses the same explicit device chooser, with its caller
name and avatar redacted. Every incoming call starts with both devices OFF;
preview toggles do not accept it. Only the join action forwards the selected
media. An existing lock does not abort that acceptance on the connected-state
transition; applying a new lock still cancels pending unlocked acceptance.

The preparation request captures the active account and rejects stale, locked,
aborted or superseded joins. Preview cleanup owns only its own stream, including
late permission completions. A platform permission prompt already displayed
cannot be dismissed by application cancellation.

## Active media

Unified Plan sendrecv transceivers reserve the audio section and, for video
calls, the video section even when no local device is open. Later enable uses
`replaceTrack`; OFF disables immediately and invalidates pending same-kind
capture. Acquired replacement tracks remain disabled until replacement is
acknowledged and its call/request generation is still current. Setter results
represent the actual enabled state, so `false` is normal for a successful OFF.
Audio and video operations are independent; camera work must never block mute.

Camera switching is offered only after enumeration proves an alternate input
and local video is enabled. Native phones group lens/virtual-camera variants by
front versus rear facing. The native switch uses facing-only constraints and
retains current resolution/frame rate; on installed iOS M124 this selects the
SDK's default physical wide-angle device. Desktop camera IDs remain separate.
The selected facing direction and acknowledged device survive OFF/ON and the
preview-to-call transition. Switching awaits native constraints or
a browser track replacement. The selected device is retained across camera OFF/ON
within that call and reset at teardown; mirroring follows actual track facing
metadata rather than the number of flip presses. A single-camera computer has no
flip button.

Remote track events may be streamless, split across streams, or append video to
an existing stream. The service builds fresh aggregate wrappers while retaining
live receiver tracks. Replacing a wrapper releases its registration, never its
shared tracks. Native teardown stops capture, detaches owned stream wrappers while their tracks
are still registered, closes the connection, then disposes owned tracks.
RNWebRTC Android queues these operations: disposing a track before wrapper
detachment can leave a disposed Java track inside MediaStream.dispose and crash
outside JavaScript error handling. Preview cleanup follows the same order.

## Stable stream association and older receivers

Each connection owns one empty sender-association stream, separate from local
preview/render wrappers. Creating it captures no device. Initial enabled tracks
use standard `addTrack(track, association)`; initially absent tracks reserve
sendrecv transceivers associated with that same stream. Enabling later still
uses the existing sender and `replaceTrack`, preserving the negotiated sections.

An incoming offer's existing receiver transceivers cannot acquire stream IDs
through native M124 `replaceTrack`. Only our locally generated answer's proven
`msid:- <track>` shape is associated with the stable stream in the signed wire
copy. Native `setLocalDescription` receives the original answer. Already bound
initial-ON SDP and transport/fingerprint/ICE/BUNDLE/codec metadata remain
unchanged. Unproven missing/ambiguous streamless associations fail before an SDP
answer is signed; no generic remote SDP rewriting is performed. The empty
association wrapper is released before PC closure and never owns capture tracks.

This keeps older handlers that require `ontrack.streams[0]` and ignore repeat
events for the same stream compatible with device OFF/ON. An isolated synthetic
Chrome probe verified the first assigned stream already contains both media
tracks, subsequent replacement adds no transceiver, decoded audio energy and RTP
increase in both directions, and actual video sinks render changing pixels.
This browser result does not certify native/iPhone playback or physical sound.

## Setup deadline and optional relay

After authenticated SDP acceptance, a call whose ICE remains unconnected has a
60-second setup deadline. Its callback is tied to the exact PC, call ID,
generation and timer identity. Connected/completed ICE and every cleanup path
clear it. An established call, including an OFF/OFF call, has no duration limit
from this timer. Failure uses the existing signed hangup and failed/null-duration
call-log outcome; the local ended screen says “Не удалось соединиться”.

Optional authenticated relay credentials are appended to configured ICE servers
when preparing a connection. With an old server or disabled capability there is
no additional request or wait; existing direct/static paths remain available.
See [TURN contract and deployment/acceptance limits](turn-fallback.md). Preparing
this code does not deploy or enable a relay or certify native media connectivity.

## Rendering and browser playback

`callMediaView.ts` shares native/web RTCView loading and preview cleanup.
Local preview mute is explicit and independent of mirroring. On upright compact
screens, preparation and in-call self-preview use a 9:16 frame; wide layouts use
16:9. Both fit the entire local image with `contain`, instead of cropping the
face to fill the card. Frame height is bounded by the viewport, and preparation
controls can scroll while the join button remains available. Capture constraints,
sender tracks and negotiated video formats are unchanged by this presentation.
Browser voice calls
mount a remote audio playback element even without any video or local capture.
Autoplay denial exposes a user-gesture playback retry. Positive frame dimensions
hide the initial video placeholder; a negotiated receiver track alone is not
proof that the peer is sending video.

The web stream registry belongs to media ownership. Ending/replacing a stream
removes its entry; unmounting one view does not stop or unregister a stream that
another view may still use.

## Verification boundaries

Behavioral tests cover cancellation, permissions, late capture/replacement,
stream aggregation/registry cleanup, preview selection, browser voice playback
mounting, autoplay retry and control concurrency. Local browser fixtures use
synthetic devices and local signaling. These checks do not certify physical
Android decoding, iPhone audio routing, acoustic echo, restrictive-network TURN
reachability or background call notifications. Those require device acceptance.
