# Setting up the Homebridge Epson projector plugin

Read the licence note in the [README](../README.md) first. This repository is published to be read. Ask me before you run it, and if you do, it is at your own risk.

These steps were written for one setup: Homebridge 2 installed with npm on a Mac or Linux machine and run as a service by its own user. They don't cover Docker or a Homebridge appliance image, where the plugin folder, the service user and its home folder are all different. This version has run against the mock projector only, so treat the first run on a projector as a test and keep dry run on until the log reads right.

## 1. Projector settings

The projector's menu has to allow three things. The names differ by model, so check your manual.

- The network stays on in standby, so the projector keeps answering when it is off. If it stops answering in standby, the tile shows No Response.
- A web control password and a remote password are set, each different from the factory default, different from each other, and used nowhere else.
- The projector's own automatic power on is set up, if you want it to start when a source wakes. `allowOn: false` and the On guard both lean on that as the other way to turn on.

## 2. Password files

The passwords never go in the Homebridge config, the log or the Homebridge folder. Each lives in its own file that only the Homebridge user can read. `~` in the config means the home folder of the user Homebridge runs as, which is usually not your own login. Run these as that user:

```bash
mkdir -p -m 700 ~/.config/epson-projector
read -rs -p 'Projector web control password: ' pw; printf '%s' "$pw" > ~/.config/epson-projector/web-control-password; unset pw; echo
chmod 600 ~/.config/epson-projector/web-control-password
```

Do the same for the remote password in `~/.config/epson-projector/remote-password`. The power key page uses it, with `keyUser` set to `EPSONREMOTE`.

The plugin warns once if a password file can be read by other users, belongs to a different user, or sits inside the Homebridge folder, where it would be copied into every backup. It still uses the file. A file that is missing, empty, not a plain file or larger than 4 kB is not used, and the tile shows No Response until it is fixed. A file created or changed later is picked up without a restart.

## 3. Install with dry run on

From a clone of this repository:

```bash
npm pack
sudo npm install -g ./homebridge-epson-projector-webcontrol-1.0.0.tgz
```

Add the block from [`config.example.json`](../config.example.json) to the `platforms` array of the Homebridge config, with your projector's address in `host`. The example has `"dryRun": true`. Give the plugin its own child bridge in the Homebridge UI, so a problem here can't hold up other accessories.

Restart Homebridge. The Television is an external accessory, so add it by hand: in Home, Add Accessory, More options, pick the projector and use the setup code from the Homebridge log.

The log should show lines like these, with your own address:

```text
Projector: published at <projector-address>, DRY RUN: no command is ever sent and the power key is never pressed; power method auto; On is allowed
Projector: the status page asks for sign-in to realm "Web Control" (signing in as EPSONWEB)
Projector: the projector is in standby
```

Turn the projector on and off with its own remote and watch the log follow it: in standby, warming up, on, cooling down, in standby. If you see `power code XX, which this plugin does not know`, stop there. The plugin sends nothing from a state it doesn't know.

Still in dry run, ask for On and Off from Home. Each request logs what it would have sent and sends nothing.

## 4. Turn dry run off

Set `"dryRun": false` and restart. With the projector on, ask Home for Off. The log tells you which way your model takes:

- `sending PWR OFF`, then `turned off with PWR OFF`. From then on the power key is not used for Off.
- `PWR OFF was not accepted`, `trying the power key`, one press, then `turned off with one press of the power key`.
- The same, ending in `one press of the power key did not turn it off`. If your projector asks "power off?" and wants a second press, set `keyOffConfirm` to `true`. Read the note on it in the README's limits first.

If the log says the power key page refused `EPSONREMOTE` and, five minutes later, that it accepted `EPSONWEB`, your model wants the web control sign-in on both pages. Remove `keyUser` and `keyPasswordFile` from the config.

## Every option

| Option | Default | Meaning |
|---|---|---|
| `platform` | required | `EpsonProjectorWebControl` |
| `name` | `Epson Projector` | Platform name, used in the Homebridge log only |
| `accessoryName` | `Projector` | Name in Home. A rename in Home lasts until the next restart |
| `accessoryId` | the host | Leave empty. Set it to the old address if the projector's address changes, so Home keeps the same accessory |
| `host` | required | Projector IPv4 address or host name, with no `http://`, sign-in, port or path |
| `user` | `EPSONWEB` | Account for the status page |
| `passwordFile` | `~/.config/epson-projector/web-control-password` | File holding only the web control password |
| `keyUser` | same as `user` | Account for the power key page, `EPSONREMOTE` on models with a second account |
| `keyPasswordFile` | same as `passwordFile` | File holding only the password for `keyUser` |
| `powerMethod` | `auto` | `auto`: the explicit command first, the power key as the fallback. `command` or `key`: only that way |
| `keyOffConfirm` | `false` | `true`: a key Off presses a second time if the projector still reads on within 4 seconds |
| `offKeyFallback` | `false` | `true`: the power key stays a fallback for Off even after `PWR OFF` has worked |
| `dryRun` | `false` | `true` reads and logs, and never sends a command or presses the key |
| `allowOn` | `true` | `false` ignores On from Home |
| `onGuard.hueHost` | none | Hue Bridge IPv4 address or host name |
| `onGuard.hueKeyFile` | none | File holding only the Hue application key |
| `onGuard.lights` | none | Hue lights that must be off, by v1 number, v2 id or name |
| `onGuard.delaySeconds` | `4` (1 to 30) | Wait before checking the lights |
| `pollOnSeconds` | `15` (5 to 300) | Check interval while on or changing |
| `pollStandbySeconds` | `60` (15 to 600) | Check interval in standby |
| `pollUnreachableMaxSeconds` | `300` (60 to 3600) | Longest gap between checks when not answering |
| `commandWaitSeconds` | `120` (30 to 600) | How long a request may wait for warm-up or cool-down |
| `port` | `80` | Only changed for testing |

After any config change, check the Homebridge log for error lines from the plugin. An error line names the option and the kind of value found, never the value. A value of the wrong type falls to the safe side:

| Wrong value | Treated as |
|---|---|
| `dryRun` not `true` or `false` | a dry run |
| `allowOn` not `true` or `false` | On is ignored |
| `keyOffConfirm` or `offKeyFallback` not `true` or `false` | `false` |
| an incomplete or mistyped `onGuard` | On is blocked |
| an unknown `powerMethod` | `auto` |
| any other option | its default |
| `host` with `http://`, a sign-in, a port, a path or a space | nothing is published |

## The On guard

Add this to the platform block only if you have a Philips Hue bridge and want On to depend on the room's lights:

```json
"onGuard": {
    "hueHost": "<hue-bridge-address>",
    "hueKeyFile": "~/.config/epson-projector/hue-key",
    "lights": ["<light id or name>"],
    "delaySeconds": 4
}
```

`lights` takes Hue v1 numbers, v2 ids or names. Ids survive a rename in the Hue app. The key file holds a Hue application key and nothing else, with the same permissions as the password files.

The first time the plugin reaches the bridge it saves the SHA-256 fingerprint of the bridge's certificate in its state file and logs that it did. After that the Hue key is sent only to a bridge that shows the same certificate. A different one blocks On, with a log line that says so. If you replaced or reset the bridge, stop Homebridge, remove the `huePin` entry from `epson-projector-webcontrol.json` in the Homebridge storage folder (or delete the file) and start again. A changed `hueHost` starts with its own first use.

## Undo

Remove the platform block, run `sudo npm uninstall -g homebridge-epson-projector-webcontrol`, restart Homebridge and remove the tile in Home. The state file `epson-projector-webcontrol.json` in the Homebridge storage folder can be deleted. The password files stay in `~/.config/epson-projector/` until you delete them.
