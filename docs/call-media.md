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
chosen media preferences to the call service. A locked incoming call retains its
redacted caller display and can be accepted with devices OFF.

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

Camera switching is offered only after enumeration proves at least two unique
video inputs and local video is enabled. Switching awaits native constraints or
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

## Rendering and browser playback

`callMediaView.ts` shares native/web RTCView loading and preview cleanup.
Local preview mute is explicit and independent of mirroring. Browser voice calls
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
