---
name: talk
description: Turn Claude's voice (talkback) on or off, show its status, or adjust how it talks. Use when the user runs /talkback:talk or asks to start or stop talking.
argument-hint: "[on | off | status | <how to talk>]"
---

The user ran `/talkback:talk` with: `$ARGUMENTS`

- `on` (or empty): call the talkback `set_talk` tool with `enabled: true`, then `speak` one short line confirming the voice is on. If `set_talk` reports a problem, tell the user in text and offer to run the talkback `check_setup` tool for install steps.
- `off`: call `set_talk` with `enabled: false` and confirm in text only. From now on, don't call `speak` until the user turns voice on again.
- `status`: call `voice_status` and report the result in one line. If talk is off because something is missing, offer to run the `check_setup` tool.
- Anything else: a free-form request ("shorter", "only at the end") or, if your talking instructions define named modes, one of those. Apply it from now on, together with the talking instructions you already have. If voice is off, turn it on with `set_talk` first. Confirm in one short spoken line.
