# Proof of concept: one shared calendar sync flow

This folder shows how calendar sync could look with one shared flow and a thin adapter per provider.
The app does not load it, and nothing outside this folder has changed.

```mermaid
flowchart TB
  subgraph adapters["Adapters: translate and talk to one server"]
    G["Google"]
    D["CalDAV and iCloud"]
    O["Outlook<br/>send only"]
    I["ICS feeds<br/>read only"]
  end
  subgraph shared["Shared flow: no provider names in here"]
    R["run.ts<br/>lock, time limit, waits, last result"]
    N["send.ts"]
    S["store.ts"]
  end
  G & D & O & I <--> R
  R --> N & S
  N & S --> E[("calendar_events")]
```

## Try it

```bash
npm ci
node poc/calendar-sync/demo.ts                 # a household, five faults at once, and the recovery
node --test poc/calendar-sync/contract.test.ts # the same rules against all five providers
```

Both use the app's real schema in memory. CalDAV and iCloud run the real `tsdav` client against the fake server
of the existing tests. The contract test is not part of `npm test`. Google, Outlook and the feeds are answered by test servers in memory. No real provider is contacted.

## Where to look

| File | What it does |
|---|---|
| `types.ts` | The contract: what an adapter must offer |
| `run.ts` | One run, the same for every provider |
| `store.ts` | Turns what came in into rows of `calendar_events` |
| `send.ts` | Sends what waits, counts attempts, reports refusals |
| `outbox.ts` | Reads what waits from the columns the app already fills |
| `state.ts` | Last result, waiting time and read position per connection |
| `registry.ts` | The only list of providers |
| `adapters/` | One file per protocol |
| `contract.test.ts` | The rules, each written once |
| `fakes.ts`, `household.ts` | Test servers and a household to try it with |

An adapter offers `calendars` and, if the provider supports it, `read` and `write`. The flow looks at what is there
and never asks for a name. A new provider is one adapter file and one line in `registry.ts`; to join the
contract test it also needs a test server.

## What is kept from today

- The schema of `calendar_events`, `outlook_event_links` and `calendar_pending_deletions`, so routes and dialogs stay as they are.
- The existing translation code: ICS parser and patcher, Google fields, Outlook payload, default assignees.
- Files on a CalDAV server are patched in place, so guests and alarms survive.

New are three small tables for the last result, the read position and failed attempts. The proof of concept creates them
itself; in the app they would be a migration.

## What is left out

This is an illustration, not a replacement for the current sync. Missing are:

- moving an event to another calendar
- changed dates of a series: Google's are skipped, and editing or deleting one on CalDAV or iCloud is refused
- colours from and to Google, and recognising the provider's rounding of our own times
- taking over events after an account is removed, and other special cases of the current modules
- changes made directly in Outlook, which the current sync resets
- sign-in and token refresh
- a bell message or settings entry for refused changes; they are only stored
- pauses while an ICS file is parsed; only storing and sending pause
