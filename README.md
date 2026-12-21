# Homebridge Epson projector plugin

A Homebridge plugin that adds an Epson projector to Apple Home (HomeKit) as a Television, with its power state, a power off designed not to turn it on by mistake, and a guarded power on. I wrote it for an Epson Pro EX9240. This published version has run against a mock projector only, and the [limits](#limits-and-safety-notes) say what is and isn't confirmed on the hardware.

![Terminal output of the demo against the mock projector: an Off in standby sends nothing, then an On is answered ERR and falls back to one press of the power key](docs/img/demo-run.png)

The name ends in "webcontrol" because it uses the projector's own web control page, over the local network. It signs in with HTTP Digest, sends Epson's ESC/VP21 power commands, and has no dependencies beyond Node.

## Try it without a projector

You need Node 22 or 24. There is nothing to install. From a clone of this repo:

```bash
node demo/run.js
```

This starts a pretend Epson projector on your own machine, starts the plugin against it and plays three requests from Apple Home, on a pretend clock. Lines beginning `Projector:` are the plugin's own log. An excerpt, without the start-up and the last step:

```text
1. Home asks for Off while the projector is already in standby
     0.0 s  Projector: Off requested: the projector is already in standby; nothing sent
   => projector standby, Home tile Off, key presses 0, commands 0

2. Home asks for On
     5.0 s  Projector: On requested: the projector is in standby
     5.0 s  Projector: sending PWR ON
     5.0 s  Projector: PWR ON was not accepted (the projector answered ERR)
     5.0 s  Projector: On: the explicit command did not work, trying the power key
     5.0 s  Projector: pressing the power key (On, the only press)
     5.0 s  Projector: the power key page asks for sign-in to realm "Web Control" (signing in as EPSONWEB)
     7.0 s  Projector: the projector is warming up
     7.0 s  Projector: turned on with the power key: the projector is warming up
     7.0 s  Projector: remembering that the power key works for On; it is tried first from now on
   => projector warming up, Home tile On, key presses 1, commands 1

3. Home asks for Off 10 s later, during warm-up
    15.0 s  Projector: Off requested: the projector is warming up
    15.0 s  Projector: Off is waiting: the projector is warming up
    40.0 s  Projector: the projector is on
    40.0 s  Projector: sending PWR OFF
    42.0 s  Projector: the projector is cooling down
    42.0 s  Projector: turned off with PWR OFF: the projector is cooling down
    42.0 s  Projector: remembering that the explicit command works for Off; it is tried first from now on
   => projector cooling down, Home tile Off, key presses 1, commands 2
```

The first request sent nothing, because the projector was already off. The second was told `ERR` by this pretend model and fell back to one press of the power key. The third waited for the warm-up to end before sending `PWR OFF`.

## Why an Epson projector needs a careful HomeKit plugin

The power key on an Epson projector is a toggle. Pressed while the projector is on, it turns it off, after a second press to confirm on models that ask. Pressed in standby, it turns it on. A scene that sends "off" to everything doesn't know which of the two it is about to do. If the projector is already off, a blind press starts the lamp.

My notes also record that the EX9240 refused every ESC/VP.net request and had its PJLink port closed. Its web control answered, behind a sign-in.

## How the projector's power state decides what Apple Home sends

The plugin reads the power state first, and sends only from the one state the action is meant for.

![Diagram of the projector's power states, standby, warming up, on and cooling down, with what Apple Home's On and Off send in each](docs/img/power-states.svg)

| Projector is | Apple Home shows | Off asked | On asked |
|---|---|---|---|
| in standby | Off | nothing sent | power on sent |
| warming up | On | waits until it is on, then turns it off | nothing sent |
| on | On | power off sent | nothing sent |
| cooling down | Off | nothing sent | waits for standby, then turns it on |
| in error standby | Off | nothing sent | refused, nothing sent |
| unknown, or not answering | No Response | refused, nothing sent | refused, nothing sent |

There are two ways to switch power. The explicit `PWR OFF` or `PWR ON` command goes first, because it isn't a toggle. If the projector answers that it won't take it, or nothing changes within 10 seconds, the plugin falls back to the power key. A command whose answer is lost is never followed by the key. Once `PWR OFF` has worked, the key is no longer used for Off.

A command or key press is sent only within 5 seconds of a read that showed the right state, and every result is checked by reading again. A request that has to wait gives up after two minutes. A waiting request survives a Homebridge restart.

On is guarded because Siri's "turn everything on" may reach a Television. `allowOn: false` ignores On from Home. The optional On guard sends On only when the Philips Hue lights you list are off a few seconds later. An On that is ignored or refused leaves a waiting Off in place.

The full rules, the power codes and the timings are in [docs/how-it-works.md](docs/how-it-works.md).

## Running it on Homebridge

This repository is published to be read. All rights are reserved, so ask me before you run it. If you do run it, that is at your own risk. The steps, the projector settings, the password files and every option are in [docs/configuration.md](docs/configuration.md).

The platform block looks like this. The passwords are never in it. Each sits in its own owner-only file.

```json
{
    "platform": "EpsonProjectorWebControl",
    "host": "<projector-address>",
    "passwordFile": "~/.config/epson-projector/web-control-password",
    "keyUser": "EPSONREMOTE",
    "keyPasswordFile": "~/.config/epson-projector/remote-password",
    "dryRun": true
}
```

| Option | Default | Meaning |
|---|---|---|
| `host` | required | Projector IPv4 address or host name |
| `passwordFile` | `~/.config/epson-projector/web-control-password` | File holding only the Web Control Password |
| `keyUser` | same as `user` | Account for the power key page |
| `keyPasswordFile` | same as `passwordFile` | File holding only that account's password |
| `powerMethod` | `auto` | `auto`, `command` or `key` |
| `dryRun` | `false` | `true` reads and logs, and never sends anything |

## What the reviews and the projector caught

The first version's Off was two blind presses. It was caught in review before that version met the projector, and rewritten.

In standby the tile showed No Response. The EX9240 answered power code 09, and the plugin only knew 00 to 05. Epson's command list gives 09 as A/V standby.

An expired sign-in looked like a wrong password. The page was then left alone for five minutes, so a key press could fail and leave the projector on. A lost answer could also have led to a second action, because a command that timed out fell through to the toggle key, though the projector may have received it.

The longer version is in [NOTES.txt](NOTES.txt), taken from the project's change log.

## Tests

```bash
node test/run.js
```

The tests run the plugin against the mock projector on 127.0.0.1, with a fake clock driving every timer. No test needs a projector, Homebridge or a network. They cover the Digest sign-in (also checked against the worked example in RFC 2617), each power code, Off and On from every state, both ways of switching, slow and lost answers, the On guard, restarts and bad config.

After every test a safety check reads the mock's record: each key press must follow a read no older than 5 seconds that showed on or standby. Another test reads every log line for passwords and sign-in headers.

GitHub runs the tests and the demo on every push to `main`, on Node 22 and 24.

## Limits and safety notes

This version has run against the mock only. The mock's "power off?" prompt and its timings are assumptions that were never measured on a projector.

Earlier private versions read the EX9240's power state. My notes leave open whether that projector accepts the explicit power commands and which account its power key page wants.

If you run it, you do so at your own risk, including wear or damage to the projector's lamp.

The plugin can't see whether a "power off?" prompt is open, so a key Off is one press by default. `keyOffConfirm` adds a confirming second press when the projector still reads on within 4 seconds. On a model that turns off on one press but shows it late, that second press could turn it back on. Someone using the projector's own remote between the plugin's read and its press can also change the outcome.

The web control is plain HTTP on the local network. Its answers are unauthenticated, so someone already on the same network could feed the plugin false states. Use a different password for each of the two accounts, and keep the projector off the public internet. The passwords live in files outside the Homebridge folder and are never logged.

The Hue bridge's certificate is pinned the first time it is seen, so that first connection is trusted as it comes.

This project isn't affiliated with Epson, Apple, Signify or Homebridge. Their names are their trademarks. The `json_query` request form comes from [IrateNinja/homebridge-epson-projector](https://github.com/IrateNinja/homebridge-epson-projector).

## Who wrote what

I set the goal and the safety rules and made the calls on each trade-off. The JavaScript and the tests were mostly written by Claude Code, to my direction.

This is a snapshot from December 21, 2026. The private history stays private.

## Licence

All rights reserved. The source is here to be read, and no licence is granted to use, copy or change it. If you'd like to use any of it, ask me first on [LinkedIn](https://www.linkedin.com/in/itswillgordon). See [LICENSE](LICENSE).
