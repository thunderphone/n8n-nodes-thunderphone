# Changelog

## 0.2.0

- ThunderPhone Trigger verifies `X-ThunderPhone-Signature-V2` (timestamp, method, path and body)
  and rejects a request whose timestamp is more than 5 minutes from the n8n server's clock, so a
  captured delivery cannot be replayed later. Requests that carry only the body-only
  `X-ThunderPhone-Signature` now get `401`; ThunderPhone sends both headers on every delivery.
- The trigger drops repeats of a ThunderPhone `event_id`: a copy whose signature it has already
  seen (a replay inside the 5-minute window) or one that arrives within 20 seconds of an accepted
  copy gets `200` without starting the workflow. A ThunderPhone retry after that (sent only when an
  attempt got no `2xx`, at least 30 seconds after it failed) starts the workflow again, so an
  execution n8n failed to create is not lost; when n8n did run it and only the `200` was lost, the
  run repeats. Recent signatures are kept in the workflow's static data for about 10 minutes (at
  most 5,000 events) and cleared when the workflow is deactivated. The check is atomic within one
  n8n process only, so with several webhook processes, or for side effects that must not repeat,
  key them on `event_id` downstream (see the README).
- Keep the n8n server's clock in sync (NTP): a clock more than 5 minutes off rejects every
  delivery.

## 0.1.1

- Published from the public repository `thunderphone/n8n-nodes-thunderphone` through GitHub
  Actions with an npm provenance attestation. No functional changes.

## 0.1.0

- Initial release: ThunderPhone node (Place Outbound Call, Get Call, Add Contacts to Campaign,
  Start Campaign, Find Call, List Agents, List Phone Numbers) and ThunderPhone Trigger
  (Call Completed, Call Graded).
