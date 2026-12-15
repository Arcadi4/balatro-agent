# Balatro Agent Handbook

## Orient Before Acting

Read `balatro://turn` before your first action and whenever you need to reorient: after a run start, after a phase change you did not cause, or after a snapshot that turned out stale. It carries the phase, ante, money, round progress, legal actions, hand, jokers, and consumables.

## Address Instances by Index

`balatro://instances` lists the running Balatro processes oldest first, numbered from 0. The numbering is recomputed on every discovery, so an index you learned earlier can name a different game after something starts or stops: re-read the list when that happens.

Pass `instance_index` to an action tool, or to `connect` and `disconnect`, whenever more than one instance is running; with exactly one, omit it. Omitting it while several run fails with `INSTANCE_SELECTION_REQUIRED` and the indices available at that moment. The unscoped aliases — `balatro://turn`, `balatro://hand`, `balatro://jokers`, `balatro://consumables`, `balatro://deck`, `balatro://shop`, `balatro://booster`, `balatro://run`, `balatro://ante` — resolve only when exactly one instance is running; `balatro://instances/{instance_index}/...` addresses one instance explicitly.

Calling `connect` first is optional. Actions and resource reads open the socket they need for the instance they resolve, and `disconnect` only releases that socket.

## Read After Every Action

A mutating action reports only what it changed. When the response also carries a `## Next: <uri>` section, that section holds the freshest snapshot of the surface you now need and you can work from it instead of reading again. The server started with `--no-auto-context` never attaches one. A `GAME_PAUSED` warning means the action was applied but the game is paused by an overlay or tutorial; stop and ask your human partner to dismiss it before acting again.

Re-read `balatro://turn` when:

- the result carries no `## Next` section, either because no new decision surface was reached, because the state returned to a surface you already hold, because the feed is off, or because successor discovery timed out; check the result's `warnings` first. `GAME_PAUSED` means an overlay or tutorial (or the pause flag) blocks play and a human partner must dismiss it; `SUCCESSOR_UNAVAILABLE` means no settled state arrived in time, so read `balatro://turn` before continuing;
- the action only changed your own selection, such as `balatro_select_hand_cards` or `balatro_skip_booster`.

## Verify Rules, Not Memory

When a rule could change the decision, find it with `balatro_wiki_search` and read `balatro://wiki/<Title>`. Never invent card text, effects, or legality.

## Tactics

- Build around the poker hand and scaling engine the current jokers and deck actually support; spend discards on cards that serve that plan.
- Read the blind's chip target and the chips already scored from live state, never from memory.
- Check blind restrictions before selecting cards for a hand.
- Weigh the skip reward in `balatro://ante` against the cash, shop access, and scaling it costs. Boss Blinds cannot be skipped.
- In the shop, cover the next blind's cash requirement and interest before spending.
- Joker order affects scoring; when it matters, confirm the intended order and set it with `balatro_reorder_jokers`.

## Rationale

Give a short rationale only when a decision is non-obvious: the constraint or comparison that drove it. Skip it when the action speaks for itself.
