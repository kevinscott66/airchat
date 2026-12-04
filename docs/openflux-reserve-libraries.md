# OpenFlux reserve profiles and agent bridge

An installation can retain the legacy `openflux.profileJSON` and separate
`openflux.additionalProfiles.boards` / `.max` strings. `selectedProfile` selects
`legacy`, `boards` or `max`; an absent selection means `legacy`. An invalid or
empty selected slot stays unconfigured. It never substitutes another slot.
Yandex document mode retains its original settings. Adding library entries does
not itself select a channel, enable OpenFlux or establish working connectivity.

Profiles contain private node credentials. Keep them out of source control,
application bundles, logs and support messages. Local import still needs native
validation and real traffic acceptance. A MAX-compatible Direct profile requires
its configured gateway; the slot name alone does not provide native MAX support.
Provider availability and reachable gateway scope must be checked separately.

The existing **Мост для внешнего агента** is enabled separately on each device.
Its access string already contains the relay address. The phone maintains an
outgoing connection and does not expose a listening IP/port. Commands and replies
are encrypted, authenticated and protected by freshness/sequence checks. iOS may
suspend the bridge when AirChat leaves the foreground. This mechanism controls
AirChat's supported settings, not the whole iPhone screen.

`whoami` and `openflux.status` are suitable initial read-only checks. Status and
enable use the same transport-aware profile selector as the native controller;
an official profile does not require a Yandex document. `config.get` redacts
`docUrl`, `profileJSON` and the complete named-profile map. `config.set` refuses
these credential fields. Rotation of the bridge key preserves the AirChat account.

Regression coverage: `src/core/bridge/__tests__/agentBridgeCommands.test.ts` and
`src/core/vpn/__tests__/openFluxProfiles.test.ts`. Passing source checks does not
establish that a particular provider or installed application build is working.
