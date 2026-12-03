# Administrative verification

AirChat administrators can issue official account badges and attest external
GitHub/X links without asking the recipient to publish a proof. These are separate
signed claim kinds. A link attestation is displayed as **«Подтверждено AirChat»**;
it does not assert verification by X or GitHub. Normal public-post proofs retain
their original provenance. The X interface uses X branding and x.com links.

## Authority and compatibility

`officialKeys.ts` and `server/cloud-vault/official-badge.js` pin the public roots.
The legacy issuer remains valid for existing v1 grants. The new server root can
only sign v2 claims with a maximum seven-day lifetime. Every badge binds the full
profile DID and current username. Social attestations additionally bind the
platform and handle. A recipient checks the signature locally; an unsigned
`verified` flag or `source` label grants no authority.

The root-only `verification-admin.js` CLI is the sole issuance interface. The
HTTP service has no issuance endpoint and cannot read the issuer private key or
approval policy. It serves only pre-signed public statements from
`GET /v1/verification/:base64urlProfileKey`. Issuance rechecks the exact username,
profile key, account and profile ID against readonly SQLite, rejecting group
subjects and identity drift. Reserved-name claims verify the profile's own proof
before using its badge, including secondary profiles.

V2-aware clients refresh their own statements on profile/broadcast reads, preserve
existing authority when the service is unavailable, and check account/name/current
field snapshots before applying an asynchronous reply. Signed revocations are
remembered in encrypted device-only storage to prevent replay. Older clients keep
working with legacy v1; they cannot validate new v2 signatures. Valid legacy
authority is retained when a new server grant becomes available.

Revocation stops renewal and publishes signed revocation statements. Previously
received offline signatures may remain valid until expiration, at most seven
days. Cached badges and administrative link marks expire without a new message.
Recipients learn newer authority through ordinary authenticated profile exchange.

## Installation and operations

Do not deploy automatically. Follow the production approval rule in the private
access map. The example service paths must be adapted to the actual installation.
Use the same Node 22+ runtime as cloud-vault (including `node:sqlite`).

Root configuration `/etc/airchat-verification/config.json` is mode 0600 and has
absolute `databaseFile`, `keyFile`, `policyFile`, `publicFile`, `auditFile` paths.
Optional `usernamePepperFile` must be a root-only file containing raw pepper bytes;
otherwise the existing database `sync_meta.username_pepper` hex value is used.
Create the issuer Ed25519 key on the server and keep it there (root 0600). Its
public key must exactly match the pinned server root; replacing it requires an
explicit client/server trust-root migration.

Recommended directories:

| Path | Owner / mode | Purpose |
| --- | --- | --- |
| `/etc/airchat-verification` | root / 0700 | config and issuer key |
| `/var/lib/airchat-verification` | root / 0700 | private approvals and audit |
| `/var/lib/airchat-verification-public` | root / 0755 | signed public index, 0644 |
| `/run/airchat-verification` | root / 0700 | exclusive CLI lock |

Set only `AIRCHAT_VERIFICATION_PUBLIC_FILE` for cloud-vault. The web service
requires read access to that public index; it needs no access to the other paths.
Install the provided root refresh service/timer after adapting code/runtime paths.
Install the CLI, its local modules and npm dependencies in a separate
`/usr/local/lib/airchat-verification` tree owned by root, with no group/world write
access. Do not execute root code or load dependencies from a web-service-writable
checkout. Verify every parent directory and loaded dependency before enabling
the timer. The HTTP copy of the public verifier remains in the ordinary service.
It renews approvals daily, including link attestations, and revokes drifted
bindings. Monitor timer failures: signatures eventually expire if renewal stops.
Private policy and public projection use atomic, fsynced writes; approval intent
is audited before publication. Keep private backups before any deployment.

Example commands (public profile key is required to avoid issuing by name alone):

```sh
sudo /path/to/node verification-admin.js issue --username founder --public-key PROFILE_BASE64 --role owner
sudo /path/to/node verification-admin.js attest-link --username founder --public-key PROFILE_BASE64 --platform x --handle dobropalm
sudo /path/to/node verification-admin.js revoke-link --public-key PROFILE_BASE64 --platform x
sudo /path/to/node verification-admin.js revoke --public-key PROFILE_BASE64
sudo /path/to/node verification-admin.js list
sudo /path/to/node verification-admin.js refresh
```

CLI roles are `official`, `owner`, `support`, `service`; all represent an official
AirChat account badge. Issuing a badge preserves existing link approvals for the
same exact target. Never print or commit private key/config/policy contents.

Rollback: stop the new refresh timer, restore the previous cloud-vault code and
service environment, and verify health/ordinary signed sync. Preserve the issuer
key, approvals and audit. Removing the lookup endpoint does not invalidate already
issued signatures; use signed revocations and allow their lifetime to elapse when
withdrawing authority.

## Accepted installation — 2026-12-03

The owner approved `3cca8775c058dffd638350514e439af1cee27e59`. Its verification
changes were applied to the existing production release, preserving that release's
other routes and database implementation. The complete checkout's startup file
also depended on unrelated unreleased changes, so it was not used for the final
installation. The compatible artifact was independently reconstructed from the
four approved edit blocks and tested with the actual production modules.

Public HTTPS lookup and client signature validation passed. Official owner and X
link statements were issued for the migrated founder profile; the existing valid
legacy badge remains usable. Daily renewal is enabled. The web account cannot
read the issuer or private policy. Native Recovery1094 received the signed X
attestation. Exact protected deployment/rollback and device evidence are linked
from `CURRENT_STATE.md`; keys and account backups stay outside Git.
