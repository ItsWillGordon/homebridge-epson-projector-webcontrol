# How the plugin decides what to send

This is the reference behind the short table in the [README](../README.md). The code is in `lib/`, and each rule here has a test in `test/run.js`. The tests run against a mock projector. Where a timing below is an assumption, it says so.

## The protocol: Epson web control with ESC/VP21 commands

The plugin talks to the projector's built-in web control over plain HTTP on port 80, signed in with HTTP Digest. It uses two pages.

| Page | Request | What it does |
|---|---|---|
| Status page | `GET /cgi-bin/json_query?jsoncallback=PWR?` | Reads the power code |
| Status page | `GET /cgi-bin/json_query?jsoncallback=PWR%20OFF` or `PWR%20ON` | Epson's explicit ESC/VP21 power commands |
| Power key page | `GET /cgi-bin/directsend?KEY=3B` | Presses the power key, like the remote |

Every request carries a `Referer` of `http://<projector-address>/cgi-bin/webconf`. A `403` is logged with a hint that the Referer may need changing.

The `json_query` request form comes from [IrateNinja/homebridge-epson-projector](https://github.com/IrateNinja/homebridge-epson-projector). `PWR ON`, `PWR OFF` and `PWR?` are from Epson's ESC/VP21 command list.

## Power codes

The projector answers `PWR?` with a two-digit code. The meanings are Epson's, from the ESC/VP21 command list in the EB-810E/EB-815E specifications.

| Code | Epson's meaning | Plugin state | Home tile | Off asked | On asked |
|---|---|---|---|---|---|
| 00 | Standby, network off | standby | Off | nothing sent | sent |
| 01 | Normal operation | on | On | sent | nothing sent |
| 02 | Warming up | warming | On | waits | nothing sent |
| 03 | Cooling down | cooling | Off | nothing sent | waits for standby |
| 04 | Monitoring or communication standby | standby | Off | nothing sent | sent |
| 05 | Error standby | error standby | Off | nothing sent | refused, nothing sent |
| 09 | A/V standby (A/V Output set to Always On) | standby | Off | nothing sent | sent |
| anything else | not in Epson's list | unknown | No Response | refused, nothing sent | refused, nothing sent |

My notes record the EX9240 answering 09 in standby. An unknown code is logged once and never treated as off.

## Two ways to switch power

Whether a given Epson model accepts the explicit commands over its web control isn't documented, so the plugin doesn't depend on knowing.

1. **Explicit command first.** `PWR OFF` isn't a toggle, so it is the first choice. An answer of `ERR`, `"error": true`, an HTTP error status, an unreadable answer, or no move to cooling down within 10 s all count as "did not work". The answer alone is never trusted. Only the state read afterwards is.
2. **Power key as the fallback**, under the rules in the next section.

With `powerMethod: "auto"` the way that worked is remembered for On and for Off separately, in the state file, and tried first next time. `"command"` or `"key"` uses only that way and learns nothing.

Two limits keep the toggle key away from a command that may have worked:

- A command that gets no answer at all (a timeout, a dropped connection) is not followed by the key. The projector may have received it. The state is read again and the request is decided afresh.
- Once `PWR OFF` has turned the projector off, a later failure of it doesn't bring in the key. It is more likely a passing fault than a model that lost the command. `offKeyFallback: true` changes that.

## Rules for every command and key press

- Nothing is sent without a status read that shows the one state the action is meant for: "on" for Off, "standby" for On.
- That read has a 5 s life, and the request carries it as a deadline. If a slow sign-in leaves less than 2 s, the request is not sent and the state is read again first. A request still unanswered at the deadline is abandoned.
- On presses the key once, and only from standby.
- Off by the key is one press, then the result is checked for 12 s. If the projector is still on, the plugin gives up, says so, and Home shows the true state.
- With `keyOffConfirm: true`, Off re-reads 1.5 s after the first press and presses a confirming second time if the projector still reads on and the first press was less than 4 s ago. An Off that didn't take is retried once, 10 s later. The plugin can't see a "power off?" prompt. The 4 s and 10 s are assumptions about how long one stays open. They were never measured, which is why this is off by default.
- Every result is checked by reading the state again. On must show warming up within 20 s.
- In standby, warming up, cooling down, error standby, an unknown state or with no answer, an Off sends nothing.

Someone using the projector's own remote between the read and the press can still change the outcome.

## Requests that have to wait

An Off that arrives during warm-up waits until the projector is on, then turns it off. An On during cool-down waits for standby. The limit is `commandWaitSeconds` (120 by default), counted from when Home asked. After that the plugin logs a warning and sends nothing.

The latest request that is accepted wins. An Off that arrives while an On is being carried out is kept and done once the projector shows on. An On that is ignored (`allowOn: false`) or refused by the On guard changes nothing, so a waiting Off stays.

A waiting request is saved, so it survives a Homebridge restart. It keeps its original time limit. A restored On asks the On guard again and re-reads the state before anything is sent.

While a request is waiting or being carried out, the Home tile shows the requested state. Otherwise it shows the state last read.

## Polling

| Projector is | Read every |
|---|---|
| on, warming up or cooling down | `pollOnSeconds` (15 s) |
| in standby or error standby | `pollStandbySeconds` (60 s) |
| answering with an unknown code or an unreadable answer | `pollOnSeconds` (15 s) |
| not answering | 60, 120, 240 s, then `pollUnreachableMaxSeconds` (300 s) |
| refusing the sign-in, or the password file is missing | `pollUnreachableMaxSeconds` |
| any state, while a request waits | 5 s |

Only one request to the projector is in flight at a time. Each has a 5 s limit, and an answer longer than 64 kB is dropped unread.

## Sign-in

Digest sessions are kept per realm and user, so the two pages never share a nonce or a counter. Each page has its own account: `user` with `passwordFile` for the status page, `keyUser` with `keyPasswordFile` for the power key page.

- A refused sign-in closes that page for 5 minutes, so a wrong password costs at most 2 requests per page per 5 minutes whatever the poll settings.
- If a page refuses its own sign-in and the other page's is different, the other one is tried at the next attempt. Whichever works is kept until a restart, with a warning asking for the config to be corrected.
- A request signed with an old nonce and refused is signed once more with the new challenge before anything counts as a wrong password. That covers a projector that restarted or that expires nonces without saying "stale".
- Only MD5 with `qop="auth"` is supported, because that is what the projector asks for. Anything else is reported as unsupported.
- A page that names a new realm drops the session kept under the old one, and the list of sessions is capped.

No password, `Authorization` header, nonce or Hue key is ever logged. A test reads every log line of the whole run to check. Config error lines name the option and the kind of value, never the value.

Digest keeps the passwords off the wire. It doesn't prove that an answer came from the projector, so anyone already on the same network could answer in its place.

## The On guard

Siri's "turn everything on" may reach a Television. I couldn't check whether it does, so the design is the same either way. With `onGuard` set, an On request waits `delaySeconds`, then asks a Philips Hue bridge whether the listed lights are off. A scene that dims the room turns those lights off, and a blanket "on" turns them on. On goes ahead only if every listed light is off.

Anything that stops the check blocks On and says why: a bridge that doesn't answer within 10 s, a light it doesn't know, an incomplete `onGuard`, a certificate that isn't the pinned one. The projector's own automatic power on still works, so a blocked On is the cautious side.

The bridge is reached over TLS. Its certificate is signed by Hue's own authority for the bridge's id, so the usual check against its address doesn't apply. The plugin pins it on first use: the SHA-256 fingerprint is saved in the state file, and the Hue key is sent only on a connection that shows that certificate. The first connection is trusted as it comes.

`allowOn: false` is the blunt version. On from Home is ignored entirely.

## Why a Television and not a Switch

| | Television (chosen) | Switch |
|---|---|---|
| Home tile | TV tile and icon | generic power button |
| Scenes | On or Off per scene | On or Off per scene |
| "Hey Siri, turn off the projector" | yes | yes |

Both together would give two tiles with the same name and ambiguous Siri matches. The Television has one input that does nothing when selected, because a Television with one input is the commonly used form. It is published as an external accessory, which is Homebridge's standard way to publish a Television, so it is added to Home on its own.

## The state file

`<Homebridge storage>/epson-projector-webcontrol.json` holds a waiting request, the time of the last key press, which way last worked for On and for Off, and the pinned fingerprint of the Hue bridge's certificate. It holds no secrets. Delete it to make `auto` start again with the command and to pin the bridge afresh.

Every interval and limit inside a run uses the monotonic clock, so setting the system clock back or forward changes none of them. Only the times kept in the state file are wall-clock times.

## What the mock projector covers

`test/mock-projector.js` is an HTTP server on 127.0.0.1 that stands in for the web control as the notes describe it:

- Digest checked exactly, per realm and account, and the Referer check
- the power state machine: standby, warming up (30 s), on, a "power off?" prompt (5 s), cooling down (20 s), with a 0.3 s lag before a change shows. These lengths are made up for the tests.
- five models for the explicit command: supported, answers `ERR`, answers but does nothing, `PWR OFF` only, HTTP 404
- lost and ignored key presses, slow answers, a slow power key page, garbage answers, answers cut off part-way, oversized answers, and a command that is carried out but never answered
- nonces that expire with or without "stale", a projector that forgets them, and one that names a new realm every time
- going offline on demand

`test/fake-clock.js` drives every timer by hand, and can move the wall clock without moving time itself. `test/self-signed.js` makes a throwaway TLS certificate in memory for the stand-in Hue bridge.
