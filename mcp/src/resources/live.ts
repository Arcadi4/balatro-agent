import { ResourceTemplate } from "@modelcontextprotocol/server"
import type { McpServer } from "@modelcontextprotocol/server"
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server"

import type { BridgeInstance } from "../bridge/registry.js"
import { BridgeError, type BridgeClient } from "../bridge/socket-client.js"
import { sessionWarnings } from "../bridge/version.js"
import { pauseLabel, pauseReasonOf } from "../pause.js"
import { asRecord, asText, withWarningsMarkdown, type ToolWarning } from "../response.js"
import type { ResourceDefinition } from "./catalog.js"

type LiveRenderer = (payload: Record<string, unknown>, uri: string) => string

const STATE_TIMEOUT_MS = 1_500

const MENU_PHASES: ReadonlySet<string> = new Set(["MENU", "SPLASH", "TUTORIAL", "DEMO_CTA"])

function phaseOf(payload: Record<string, unknown>): string {
  return typeof payload.phase === "string" ? payload.phase : "UNKNOWN"
}

function unavailable(uri: string, phase: string, message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InternalError, message, {
    error_code: "UNAVAILABLE",
    phase,
    uri,
  })
}

/**
 * A game snapshot plus the instance it was taken from, so a batch of live
 * reads reuses one bridge round-trip without ever serving another
 * instance's state under the wrong URI.
 */
export interface CachedLiveState {
  instanceId: string
  payload: Record<string, unknown>
}

function markdownContents(uri: URL, markdown: string) {
  return { contents: [{ uri: uri.toString(), mimeType: "text/markdown", text: markdown }] }
}

export async function readLiveResource(
  bridge: BridgeClient,
  uri: URL,
  instanceIndex: number | undefined,
  render: LiveRenderer,
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  const uriString = uri.toString()
  let warnings: ToolWarning[] = []
  try {
    const target = await bridge.resolveInstance(instanceIndex)
    await bridge.connect(target.instance)
    warnings = sessionWarnings(bridge, target.instance.instance_id)
    const payload = await bridge.getState(STATE_TIMEOUT_MS, target.instance.instance_id)
    const phase = phaseOf(payload)
    if (MENU_PHASES.has(phase)) {
      throw unavailable(
        uriString,
        phase,
        "Balatro is not in a run; start or continue a game to read this resource.",
      )
    }
    return markdownContents(uri, withWarningsMarkdown(render(payload, uriString), warnings))
  } catch (error) {
    const failure =
      error instanceof BridgeError
        ? new ProtocolError(
            error.code === "INSTANCE_SELECTION_REQUIRED" || error.code === "GAME_NOT_FOUND"
              ? ProtocolErrorCode.InvalidParams
              : ProtocolErrorCode.InternalError,
            error.message,
            { error_code: error.code, uri: uriString, ...error.details },
          )
        : error
    // A failed read through a mismatched session still has to report the mismatch.
    if (warnings.length === 0 || !(failure instanceof ProtocolError)) throw failure
    throw new ProtocolError(failure.code, withWarningsMarkdown(failure.message, warnings), {
      ...asRecord(failure.data),
      warnings,
    })
  }
}


export async function readLiveResourceUri(
  bridge: BridgeClient,
  uri: string,
  cachedState?: CachedLiveState,
): Promise<
  { uri: string; markdown: string; state: Record<string, unknown>; instanceId: string } | undefined
> {
  const scoped = SCOPED_SECTION.exec(uri)
  const section = scoped?.[2] ?? UNSCOPED_SECTION.exec(uri)?.[1]
  const definition = liveResourceFor(section)
  if (!definition) return undefined

  const scopedInstance = scoped?.[1]
  let instanceId: string
  if (scopedInstance !== undefined && Number.isSafeInteger(Number(scopedInstance))) {
    const index = Number(scopedInstance)
    if (typeof bridge.resolveInstance === "function") {
      const target = await bridge.resolveInstance(index)
      if (typeof bridge.connect === "function") await bridge.connect(target.instance)
      instanceId = target.instance.instance_id
    } else {
      instanceId = scopedInstance
    }
  } else if (scopedInstance !== undefined) {
    instanceId = scopedInstance
  } else if (cachedState?.instanceId !== undefined) {
    instanceId = cachedState.instanceId
  } else if (typeof bridge.resolveInstance === "function") {
    const target = await bridge.resolveInstance(undefined)
    if (typeof bridge.connect === "function") await bridge.connect(target.instance)
    instanceId = target.instance.instance_id
  } else {
    const selected = legacySelectedInstanceId(bridge)
    if (selected !== undefined) {
      instanceId = selected
    } else {
      instanceId = "0"
    }
  }

  let payload: Record<string, unknown>
  if (cachedState?.instanceId === instanceId) {
    payload = cachedState.payload
  } else {
    try {
      payload = await bridge.getState(STATE_TIMEOUT_MS, instanceId)
    } catch (error) {
      if (error instanceof BridgeError) {
        throw new ProtocolError(ProtocolErrorCode.InternalError, error.message, {
          error_code: error.code,
          uri,
          instance_id: instanceId,
        })
      }
      throw error
    }
  }

  const phase = phaseOf(payload)
  if (MENU_PHASES.has(phase)) {
    throw unavailable(
      uri,
      phase,
      "Balatro is not in a run; start or continue a game to read this resource.",
    )
  }
  return { uri, markdown: definition.render(payload, uri), state: payload, instanceId }
}

const EDITION_NAMES: Record<string, string> = {
  foil: "Foil",
  holo: "Holographic",
  holographic: "Holographic",
  polychrome: "Polychrome",
  negative: "Negative",
}

function displayCardRank(value: unknown): string {
  const rank = asText(value ?? "?")
  const ranks: Record<string, string> = {
    Ace: "A",
    King: "K",
    Queen: "Q",
    Jack: "J",
  }
  return ranks[rank] ?? rank
}

function displayCardSuit(value: unknown): string {
  const suit = asText(value ?? "").toLowerCase()
  const suits: Record<string, string> = {
    spades: "♠",
    hearts: "♥",
    clubs: "♣",
    diamonds: "♦",
  }
  return suits[suit] ?? "?"
}

function displayCardModifier(value: unknown, names: Record<string, string>): string | undefined {
  if (value === undefined || value === null) return undefined
  const key = asText(value).toLowerCase()
  return names[key] ?? asText(value)
}

function displayHandCard(card: Record<string, unknown>): string {
  if (card.faced_down === true) return "Face-down card"
  const enhancements: Record<string, string> = {
    bonus: "Bonus",
    mult: "Mult",
    wild: "Wild",
    glass: "Glass",
    steel: "Steel",
    stone: "Stone",
    gold: "Gold",
    lucky: "Lucky",
  }
  const seals: Record<string, string> = {
    red: "Red Seal",
    blue: "Blue Seal",
    purple: "Purple Seal",
    gold: "Gold Seal",
  }
  const isStone = card.enhancement === "stone"
  const enhancement = isStone ? undefined : displayCardModifier(card.enhancement, enhancements)
  const seal = displayCardModifier(card.seal, seals)
  const edition = displayCardModifier(card.edition, EDITION_NAMES)
  const modifiers = [enhancement, seal, edition].filter(
    (value): value is string => value !== undefined,
  )
  if (card.debuffed !== undefined) modifiers.push("Debuffed")

  const base = isStone ? "Stone Card" : `${displayCardRank(card.rank)}${displayCardSuit(card.suit)}`
  const labelled = modifiers.length > 0 ? `${base} (${modifiers.join(", ")})` : base
  return [labelled, ...displayStickers(card.stickers)].join(" ")
}

function displayHandCardLine(card: Record<string, unknown>): string {
  return `[${asText(card.card_id ?? "?")}] ${displayHandCard(card)}`
}

function displayJokerName(card: Record<string, unknown>): string {
  return asText(card.name ?? card.entity_id ?? card.card_id ?? "Unknown Joker")
}

const RARITY_LABELS: Record<string, string> = {
  "1": "[Common]",
  common: "[Common]",
  "2": "[Uncommon]",
  uncommon: "[Uncommon]",
  "3": "[Rare]",
  rare: "[Rare]",
  "4": "[Legendary]",
  legendary: "[Legendary]",
}

function displayJokerRarity(value: unknown): string {
  if (value === undefined || value === null) return ""
  return RARITY_LABELS[asText(value).toLowerCase()] ?? ""
}

function displayCardPrice(card: Record<string, unknown>): string | undefined {
  if (card.cost === undefined && card.sell_value === undefined) return undefined
  const buy = card.cost === undefined ? "?" : asText(card.cost)
  const sell = card.sell_value === undefined ? "?" : asText(card.sell_value)
  return `Buy $${buy} / Sell $${sell}`
}

// A buy price is only truthful in the shop, the one place a purchase can happen.
function displaySellPrice(card: Record<string, unknown>): string | undefined {
  if (card.sell_value === undefined) return undefined
  return `Sell $${asText(card.sell_value)}`
}

function displayJokerLine(
  card: Record<string, unknown>,
  index: number,
  price: string | undefined = displaySellPrice(card),
): string {
  if (card.faced_down === true) {
    return `${index}. [${asText(card.card_id ?? "?")}] Face-down Joker`
  }
  const rarity = displayJokerRarity(card.rarity)
  const edition = displayCardModifier(card.edition, EDITION_NAMES)
  const status = [
    edition,
    ...displayStickers(card.stickers),
    card.debuffed !== undefined ? "(Debuffed)" : undefined,
    card.active === true ? "(active)" : undefined,
  ].filter((value): value is string => value !== undefined)
  const name = [displayJokerName(card), rarity].filter((part) => part.length > 0).join(" ")
  const parts = [`${index}. [${asText(card.card_id ?? "?")}]`, name, price, ...status].filter(
    (value): value is string => value !== undefined,
  )
  return parts.join(" ")
}

const STICKER_LABELS: Record<string, string> = {
  eternal: "Eternal",
  perishable: "Perishable",
  rental: "Rental",
}

function displayStickers(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : typeof value === "string" ? [value] : []
  const labels: string[] = []
  for (const entry of entries) {
    const name = STICKER_LABELS[asText(entry).toLowerCase()]
    if (name !== undefined) labels.push(`[${name}]`)
  }
  return labels
}

function appendLiveDescription(lines: string[], card: Record<string, unknown>): void {
  const description = card.live_description ?? card.description ?? card.effect_text
  if (description === undefined || description === null) return
  if (Array.isArray(description)) {
    for (const line of description) {
      if (line !== undefined && line !== null) lines.push(`   ${asText(line)}`)
    }
    return
  }
  lines.push(`   ${asText(description)}`)
}

function displayConsumableType(value: unknown): string {
  const kind = asText(value ?? "").toLowerCase()
  const kinds: Record<string, string> = {
    tarot: "Tarot",
    planet: "Planet",
    spectral: "Spectral",
  }
  return kinds[kind] ?? "Consumable"
}

function displayConsumableLine(
  card: Record<string, unknown>,
  index: number,
  price: string | undefined = displaySellPrice(card),
): string {
  const edition = displayCardModifier(card.edition, EDITION_NAMES)
  const status = [
    edition !== undefined ? `(${edition})` : undefined,
    card.usable === false ? "(unusable)" : undefined,
  ].filter((value): value is string => value !== undefined)
  const parts = [
    `${index}. [${asText(card.card_id ?? "?")}]`,
    `${displayConsumableType(card.kind)} ${asText(card.name ?? card.entity_id ?? "Unknown Consumable")}`,
    price,
    ...displayStickers(card.stickers),
    ...status,
  ].filter((value): value is string => value !== undefined && value.length > 0)
  return parts.join(" ")
}

function isJokerCard(card: Record<string, unknown>): boolean {
  return (
    card.kind === "joker" || (typeof card.entity_id === "string" && card.entity_id.startsWith("j_"))
  )
}

function isConsumableCard(card: Record<string, unknown>): boolean {
  return card.kind === "tarot" || card.kind === "planet" || card.kind === "spectral"
}

function displayShopCardLine(card: Record<string, unknown>): string {
  if (isJokerCard(card)) return displayJokerLine(card, 1, displayCardPrice(card))
  if (isConsumableCard(card)) return displayConsumableLine(card, 1, displayCardPrice(card))
  if (card.kind === "playing_card") {
    const cost = card.cost !== undefined ? ` — $${asText(card.cost)}` : ""
    return `${displayHandCardLine(card)}${cost}`
  }

  const label = card.name ?? card.entity_id ?? "Unknown Card"
  const details = [card.kind, displayCardModifier(card.edition, EDITION_NAMES)].filter(
    (value): value is string => value !== undefined,
  )
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : ""
  const cost = card.cost !== undefined ? ` — $${asText(card.cost)}` : ""
  return `[${asText(card.card_id ?? "?")}] ${asText(label)}${suffix}${cost}`
}

function displayPackCardLine(card: Record<string, unknown>): string {
  if (card.kind === "playing_card") return displayHandCardLine(card)
  if (isJokerCard(card)) return displayJokerLine(card, 1)
  if (isConsumableCard(card)) return displayConsumableLine(card, 1)

  const label = card.name ?? card.entity_id ?? "Unknown Card"
  const details = [card.kind, displayCardModifier(card.edition, EDITION_NAMES)].filter(
    (value): value is string => value !== undefined,
  )
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : ""
  return `[${asText(card.card_id ?? "?")}] ${asText(label)}${suffix}`
}

function appendCompactCardLine(
  lines: string[],
  card: Record<string, unknown>,
  index: number,
  price: (card: Record<string, unknown>) => string | undefined = displaySellPrice,
): void {
  if (isJokerCard(card)) {
    lines.push(displayJokerLine(card, index, price(card)))
    appendLiveDescription(lines, card)
    return
  }
  if (isConsumableCard(card)) {
    lines.push(displayConsumableLine(card, index, price(card)))
    appendLiveDescription(lines, card)
    return
  }
  lines.push(`- ${displayPackCardLine(card)}`)
}

function appendShopSection(lines: string[], shop: Record<string, unknown>): void {
  lines.push("# Shop\n")
  appendField(lines, "Dollars", shop.dollars)
  appendField(lines, "Reroll Cost", shop.reroll_cost)
  appendField(lines, "Free Rerolls", shop.free_rerolls)
  appendField(lines, "Shop Card Slots", shop.slots)

  const sections = [
    ["Cards", shop.cards ?? shop.jokers],
    ["Vouchers", shop.vouchers],
    ["Boosters", shop.boosters],
  ] as const

  for (const [label, items] of sections) {
    if (!Array.isArray(items) || items.length === 0) continue
    lines.push(`\n### ${label}\n`)
    let index = 1
    for (const item of items) {
      const card = asRecord(item)
      if (!card) continue
      if (isJokerCard(card) || isConsumableCard(card)) {
        appendCompactCardLine(lines, card, index, displayCardPrice)
      } else {
        lines.push(`- ${displayShopCardLine(card)}`)
      }
      index += 1
    }
  }

  lines.push("")
}

function appendPackSection(lines: string[], pack: Record<string, unknown>): void {
  lines.push("# Booster Pack\n")
  if (pack.name !== undefined) appendField(lines, "Pack", pack.name)
  appendField(lines, "Picks Remaining", pack.picks_remaining)

  if (Array.isArray(pack.options) && pack.options.length > 0) {
    lines.push("\n### Options\n")
    let index = 1
    for (const item of pack.options) {
      const card = asRecord(item)
      if (!card) continue
      appendCompactCardLine(lines, card, index)
      index += 1
    }
  }

  lines.push("")
}

function appendField(lines: string[], label: string, value: unknown): void {
  if (value !== undefined) lines.push(`- **${label}:** ${asText(value)}`)
}

function appendRoundSection(lines: string[], round: Record<string, unknown>): void {
  lines.push("## Round\n")

  const blind = asRecord(round.blind)
  if (blind) {
    const scored =
      round.chips_scored !== undefined && blind.chips !== undefined
        ? `${asText(round.chips_scored)} / `
        : ""
    const target = blind.chips !== undefined ? ` — ${scored}${asText(blind.chips)} chips` : ""
    lines.push(`- **Blind:** ${asText(blind.name ?? "?")}${target}`)
    if (blind.description !== undefined) lines.push(`  - ${asText(blind.description)}`)
  }
  appendField(lines, "Hands Left", round.hands_left)
  appendField(lines, "Discards Left", round.discards_left)
  appendField(lines, "Round Dollars", round.dollars)
  lines.push("")
}

function displaySkipReward(reward: Record<string, unknown>): string {
  const name = asText(reward.name ?? reward.entity_id ?? "?")
  if (reward.dollars !== undefined) return `${name} (+$${asText(reward.dollars)})`
  if (reward.poker_hand !== undefined) return `${name} (upgrade ${asText(reward.poker_hand)})`
  return name
}

function appendBlindSelectSection(
  lines: string[],
  selection: Record<string, unknown>,
  tags: unknown,
): void {
  lines.push("## Blind Select\n")

  if (Array.isArray(selection.blinds)) {
    for (const entry of selection.blinds) {
      const blind = asRecord(entry)
      if (!blind) continue
      const chips = blind.chips !== undefined ? ` — ${asText(blind.chips)} chips` : ""
      const markers: string[] = []
      if (typeof blind.state === "string" && blind.state !== "Select") {
        markers.push(blind.state.toLowerCase())
      }
      if (selection.current !== undefined && selection.current === blind.slot) {
        markers.push("on deck")
      }
      const markerText = markers.length > 0 ? ` (${markers.join(", ")})` : ""
      const reward = asRecord(blind.skip_reward)
      const skip = reward ? ` — skip: ${displaySkipReward(reward)}` : ""
      lines.push(
        `- **${asText(blind.name ?? blind.blind_id ?? "?")}** (${asText(blind.slot ?? "?")})${chips}${skip}${markerText}`,
      )
      if (blind.description !== undefined) lines.push(`  - ${asText(blind.description)}`)
    }
  }
  if (selection.boss_reroll_cost !== undefined) {
    lines.push(`\n- **Boss reroll:** $${asText(selection.boss_reroll_cost)}`)
  }

  if (Array.isArray(tags) && tags.length > 0) {
    lines.push("\n### Queued Tags\n")
    for (const entry of tags) {
      const tag = asRecord(entry)
      if (tag) lines.push(`- ${asText(tag.name ?? tag.entity_id ?? "?")}`)
    }
  }
  lines.push("")
}

function slotLabel(items: unknown, slots: unknown): string {
  const count = Array.isArray(items) ? items.length : 0
  return slots === undefined ? "" : ` (${count}/${asText(slots)})`
}

function selectedCardIds(payload: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  if (Array.isArray(payload.selected_hand_card_ids)) {
    for (const id of payload.selected_hand_card_ids) ids.add(asText(id))
  }
  return ids
}

function appendHandEntries(lines: string[], payload: Record<string, unknown>): void {
  const hand = Array.isArray(payload.hand) ? payload.hand : []
  if (hand.length === 0) {
    lines.push("(empty)")
    lines.push("")
    return
  }
  const selected = selectedCardIds(payload)
  for (const entry of hand) {
    const card = asRecord(entry)
    if (!card) continue
    const flags: string[] = []
    if (selected.has(asText(card.card_id ?? "?"))) flags.push("selected")
    if (card.forced_selection !== undefined) flags.push("forced")
    const marker = flags.length > 0 ? ` *(${flags.join(", ")})*` : ""
    lines.push(`- ${displayHandCardLine(card)}${marker}`)
  }
  lines.push("")
}

function appendCompactEntries(lines: string[], items: unknown): void {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) {
    lines.push("(empty)")
    lines.push("")
    return
  }
  let index = 1
  for (const entry of list) {
    const card = asRecord(entry)
    if (!card) continue
    appendCompactCardLine(lines, card, index)
    index += 1
  }
  lines.push("")
}

function turnToMarkdown(payload: Record<string, unknown>, _uri: string): string {
  const lines: string[] = []

  lines.push("# Turn\n")

  if (payload.phase !== undefined) lines.push(`**Phase:** ${asText(payload.phase)}  `)
  if (payload.ante !== undefined) lines.push(`**Ante:** ${asText(payload.ante)}  `)
  if (payload.money !== undefined) lines.push(`**Money:** $${asText(payload.money)}  `)
  const pauseReason = pauseReasonOf(payload)
  if (pauseReason !== undefined) {
    lines.push(
      `**Paused:** ${pauseLabel(pauseReason)} (\`${pauseReason}\`); a human must dismiss it before play continues.  `,
    )
  }
  lines.push("")

  const round = asRecord(payload.round)
  if (round) appendRoundSection(lines, round)

  if (Array.isArray(payload.legal_actions) && payload.legal_actions.length > 0) {
    lines.push("## Legal Actions\n")
    for (const action of payload.legal_actions) {
      lines.push(`- \`${asText(action)}\``)
    }
    lines.push("")
  }

  lines.push("## Hand (left to right)\n")
  appendHandEntries(lines, payload)

  lines.push(`## Jokers${slotLabel(payload.jokers, payload.joker_slots)}\n`)
  appendCompactEntries(lines, payload.jokers)

  lines.push(`## Consumables${slotLabel(payload.consumables, payload.consumable_slots)}\n`)
  appendCompactEntries(lines, payload.consumables)

  return lines.join("\n")
}

function handToMarkdown(payload: Record<string, unknown>, _uri: string): string {
  const lines: string[] = ["# Hand\n"]

  appendField(lines, "Hand Size", payload.hand_size)
  if (Array.isArray(payload.selected_hand_card_ids) && payload.selected_hand_card_ids.length > 0) {
    const ids = payload.selected_hand_card_ids.map((id) => `\`${asText(id)}\``).join(", ")
    lines.push(`- **Selected:** ${ids}`)
  }
  lines.push("")

  lines.push("## Cards (left to right)\n")
  appendHandEntries(lines, payload)

  return lines.join("\n")
}

function jokersToMarkdown(payload: Record<string, unknown>, _uri: string): string {
  const lines: string[] = [`# Jokers${slotLabel(payload.jokers, payload.joker_slots)}\n`]
  appendCompactEntries(lines, payload.jokers)
  return lines.join("\n")
}

function consumablesToMarkdown(payload: Record<string, unknown>, _uri: string): string {
  const lines: string[] = [
    `# Consumables${slotLabel(payload.consumables, payload.consumable_slots)}\n`,
  ]
  appendCompactEntries(lines, payload.consumables)
  return lines.join("\n")
}

function deckToMarkdown(payload: Record<string, unknown>, uri: string): string {
  const deck = asRecord(payload.deck_summary)
  if (!deck) {
    throw unavailable(uri, phaseOf(payload), "No deck summary is available for the current state.")
  }
  const lines = [
    "# Deck\n",
    "`b/e` = base/effective; `?N` = N face-down cards omitted from tallies. Card identities are listed once, for the cards still in the deck.\n",
  ]
  appendDeckView(lines, "Remaining", deck.remaining)
  appendDeckView(lines, "Full Deck", deck.full_deck)
  return lines.join("\n")
}

function shopToMarkdown(payload: Record<string, unknown>, uri: string): string {
  const shop = asRecord(payload.shop)
  if (!shop) {
    throw unavailable(
      uri,
      phaseOf(payload),
      "The shop is not open; this resource only exists during the SHOP phase.",
    )
  }
  const lines: string[] = []
  appendShopSection(lines, shop)
  return lines.join("\n")
}

function boosterToMarkdown(payload: Record<string, unknown>, uri: string): string {
  const pack = asRecord(payload.pack)
  if (!pack) {
    throw unavailable(
      uri,
      phaseOf(payload),
      "No booster pack is open; this resource only exists while a pack is being opened.",
    )
  }
  const lines: string[] = []
  appendPackSection(lines, pack)
  return lines.join("\n")
}

function displayVoucher(entry: unknown): string {
  const voucher = asRecord(entry)
  if (!voucher) return asText(entry)
  const name = voucher.name ?? voucher.key
  const label = name === undefined ? asText(entry) : `**${asText(name)}**`
  const description = voucher.description
  if (description === undefined || description === null || description === "") return label
  return `${label} — ${asText(description)}`
}

function runToMarkdown(payload: Record<string, unknown>, _uri: string): string {
  const lines: string[] = []

  lines.push("# Run\n")

  appendField(lines, "Ante", payload.ante)
  if (payload.money !== undefined) lines.push(`- **Money:** $${asText(payload.money)}`)
  const deck = asRecord(payload.deck)
  if (deck) appendField(lines, "Deck", deck.name ?? deck.key)
  const stake = asRecord(payload.stake)
  if (stake) appendField(lines, "Stake", stake.name ?? stake.key)
  if (typeof payload.active_challenge === "string") {
    lines.push(`- **Active Challenge:** ${payload.active_challenge}`)
  }
  if (Array.isArray(payload.disabled_entities) && payload.disabled_entities.length > 0) {
    const names = payload.disabled_entities.map((entry) => asText(entry)).join(", ")
    lines.push(`- **Disabled Entities:** ${names}`)
  }
  if (payload.endless_mode === true) lines.push("- **Endless Mode:** true")
  lines.push("")

  // Every hand is listed: the native hand-select panel shows them all, so the agent needs them all.
  const handLevels = (Array.isArray(payload.hand_levels) ? payload.hand_levels : [])
    .map(asRecord)
    .filter((level): level is Record<string, unknown> => level !== undefined)
  if (handLevels.length > 0) {
    lines.push("## Hand Levels\n")
    for (const level of handLevels) {
      const played = Number(level.played) > 0 ? ` — played ${asText(level.played)}x` : ""
      lines.push(
        `- **${asText(level.name ?? "?")}**: Lv.${asText(level.level ?? "?")} — ${asText(level.chips ?? "?")} chips × ${asText(level.mult ?? "?")} mult${played}`,
      )
    }
    lines.push("")
  }

  if (Array.isArray(payload.used_vouchers) && payload.used_vouchers.length > 0) {
    lines.push("## Vouchers\n")
    for (const entry of payload.used_vouchers) lines.push(`- ${displayVoucher(entry)}`)
    lines.push("")
  }

  if (Array.isArray(payload.tags) && payload.tags.length > 0) {
    lines.push("## Tags\n")
    for (const entry of payload.tags) {
      const tag = asRecord(entry)
      if (tag) lines.push(`- ${asText(tag.name ?? tag.entity_id ?? "?")}`)
    }
    lines.push("")
  }

  const discard = asRecord(payload.discard_summary)
  if (discard) {
    lines.push(`## Discard Pile (${asText(discard.count ?? 0)})\n`)
    if (Array.isArray(discard.cards) && discard.cards.length > 0) {
      for (const card of discard.cards) {
        const record = asRecord(card)
        if (record) lines.push(`- ${displayHandCard(record)}`)
      }
    }
    lines.push("")
  }

  return lines.join("\n").trimEnd() + "\n"
}

function anteToMarkdown(payload: Record<string, unknown>, uri: string): string {
  const selection = asRecord(payload.blind_select)
  if (!selection) {
    throw unavailable(
      uri,
      phaseOf(payload),
      "No blind overview is available for the current state.",
    )
  }

  const lines: string[] = []

  lines.push("# Ante\n")

  appendField(lines, "Ante", payload.ante)
  if (payload.endless_mode === true) lines.push("- **Endless Mode:** true")
  lines.push("")

  appendBlindSelectSection(lines, selection, payload.tags)

  return lines.join("\n")
}

function displayTally(value: unknown): string {
  const tally = asRecord(value)
  if (!tally) return "0"
  const base = asText(tally.base ?? 0)
  return tally.effective !== undefined && tally.effective !== tally.base
    ? `${base}/${asText(tally.effective)}`
    : base
}

const SUIT_ORDER = ["Spades", "Hearts", "Clubs", "Diamonds"] as const
const RANK_ORDER = [
  "Ace",
  "King",
  "Queen",
  "Jack",
  "10",
  "9",
  "8",
  "7",
  "6",
  "5",
  "4",
  "3",
  "2",
] as const

function orderedEntries(
  value: Record<string, unknown>,
  order: readonly string[],
): Array<[string, unknown]> {
  const positions: Record<string, number> = Object.fromEntries(
    order.map((key, index) => [key, index]),
  )
  return Object.entries(value).sort(
    ([a], [b]) =>
      (positions[a] ?? order.length) - (positions[b] ?? order.length) || a.localeCompare(b),
  )
}

function appendDeckCards(lines: string[], cards: unknown[], remainingOnly: boolean): void {
  const groups: Record<string, string[]> = {}
  let unknown = 0
  for (const value of cards) {
    const card = asRecord(value)
    if (!card || (remainingOnly && card.remaining === false)) continue
    if (card.faced_down === true) {
      unknown += 1
      continue
    }
    const suit = asText(card.suit ?? "Other")
    const label = displayHandCard(card).replace(displayCardSuit(card.suit), "")
    const group = groups[suit] ?? []
    group.push(label)
    groups[suit] = group
  }
  if (Object.keys(groups).length === 0 && unknown === 0) return
  lines.push("\n### Cards\n")
  for (const [suit, cardsInSuit] of orderedEntries(groups, SUIT_ORDER)) {
    lines.push(`- ${displayCardSuit(suit)}: ${(cardsInSuit as string[]).join(", ")}`)
  }
  if (unknown > 0) lines.push(`- ?: ×${unknown}`)
}

function appendDeckView(lines: string[], title: string, value: unknown): void {
  const view = asRecord(value)
  if (!view) return
  const unknownCount = typeof view.unknown_count === "number" ? view.unknown_count : 0
  const drawPile =
    title === "Remaining" && view.draw_pile_count !== undefined
      ? ` (${asText(view.draw_pile_count)} deck`
      : ""
  const unknown = unknownCount > 0 ? `${drawPile ? " + " : " ("}?${unknownCount}` : ""
  const suffix = drawPile || unknown ? `${drawPile}${unknown})` : ""
  lines.push(`## ${title} — ${asText(view.count ?? 0)}${suffix}\n`)

  const tallies = asRecord(view.tallies)
  if (tallies) {
    const categories = asRecord(tallies.categories)
    if (categories) {
      const stones = asText(tallies.stone_cards ?? 0)
      lines.push(
        `- **Types:** A ${displayTally(categories.aces)} · F ${displayTally(categories.face_cards)} · # ${displayTally(categories.numbered_cards)} · Stone ${stones}`,
      )
    }
    const suits = asRecord(tallies.by_suit)
    if (suits) {
      lines.push(
        `- **Suits:** ${orderedEntries(suits, SUIT_ORDER)
          .map(([suit, tally]) => `${displayCardSuit(suit)} ${displayTally(tally)}`)
          .join(" · ")}`,
      )
    }
    const ranks = asRecord(tallies.by_rank)
    if (ranks && Object.keys(ranks).length > 0) {
      lines.push(
        `- **Ranks:** ${orderedEntries(ranks, RANK_ORDER)
          .map(([rank, tally]) => `${displayCardRank(rank)} ${displayTally(tally)}`)
          .join(" · ")}`,
      )
    }
  }
  // The full deck is a superset of the remaining cards, so identities are listed once.
  if (title === "Remaining" && Array.isArray(view.cards)) appendDeckCards(lines, view.cards, true)
  lines.push("")
}

interface LiveResourceDefinition {
  name: string
  title: string
  description: string
  render: LiveRenderer
}

const LIVE_RESOURCES: LiveResourceDefinition[] = [
  {
    name: "turn",
    title: "Turn",
    description:
      "Live turn snapshot: phase, pause state, ante, money, round progress, legal actions, hand with selected cards, jokers, and consumables.",
    render: turnToMarkdown,
  },
  {
    name: "hand",
    title: "Hand",
    description:
      "Current hand cards with card IDs, modifiers, and selection state, listed left to right in play/scoring order; face-down cards are hidden.",
    render: handToMarkdown,
  },
  {
    name: "jokers",
    title: "Jokers",
    description:
      "Owned jokers with editions, costs, and live effect descriptions; face-down jokers are hidden.",
    render: jokersToMarkdown,
  },
  {
    name: "consumables",
    title: "Consumables",
    description: "Held Tarot, Planet, and Spectral cards with usability status.",
    render: consumablesToMarkdown,
  },
  {
    name: "deck",
    title: "Deck",
    description:
      "Balatro-style Remaining and Full Deck views with base/effective rank, suit, and card-type tallies; face-down remaining cards count as unknown.",
    render: deckToMarkdown,
  },
  {
    name: "shop",
    title: "Shop",
    description:
      "Shop contents while the shop is open: cards, vouchers, boosters, and reroll cost. Errors UNAVAILABLE outside the SHOP phase.",
    render: shopToMarkdown,
  },
  {
    name: "booster",
    title: "Booster Pack",
    description:
      "Currently open booster pack: kind, picks remaining, and options. Errors UNAVAILABLE when no pack is open.",
    render: boosterToMarkdown,
  },
  {
    name: "run",
    title: "Run",
    description:
      "Run-level facts: ante, money, poker-hand levels with play counts, vouchers, queued tags, discard pile, challenge, disabled entities, and endless mode.",
    render: runToMarkdown,
  },
  {
    name: "ante",
    title: "Ante",
    description:
      "Ante overview readable throughout a run: the Small, Big, and Boss blinds with chip targets, skip rewards, on-deck blind, boss reroll cost, and queued tags.",
    render: anteToMarkdown,
  },
]

const SCOPED_SECTION = /^balatro:\/\/instances\/([^/]+)\/([^/]+)$/
const UNSCOPED_SECTION = /^balatro:\/\/([^/]+)$/

function liveResourceFor(section: string | undefined): LiveResourceDefinition | undefined {
  return LIVE_RESOURCES.find((definition) => definition.name === section)
}

function instanceResourceUri(instanceIndex: number, section: string): string {
  return `balatro://instances/${instanceIndex}/${section}`
}

function instancesToMarkdown(
  instances: Array<{ instance_index: number; connected: boolean }>,
): string {
  if (instances.length === 0)
    return "# Balatro Instances\n\nNo running Balatro instances were found."
  return [
    "# Balatro Instances",
    "",
    "Indices are 0-based and oldest-first; they can change when instances appear or exit.",
    "Omit instance_index only when one live instance is available.",
    "",
    ...instances.map(
      ({ instance_index, connected }) =>
        `- **${instance_index}**${connected ? " (connected)" : ""} — balatro://instances/${instance_index}/turn`,
    ),
  ].join("\n")
}

export function renderSuccessor(
  uri: string,
  payload: Record<string, unknown>,
): { uri: string; markdown: string } {
  const scoped = SCOPED_SECTION.exec(uri)
  const section = scoped?.[2] ?? UNSCOPED_SECTION.exec(uri)?.[1]
  const render = liveResourceFor(section)?.render
  if (render !== undefined) {
    try {
      return { uri, markdown: render(payload, uri) }
    } catch {
      // Fall through to the always-available turn snapshot.
    }
  }
  const instanceIndex = scoped?.[1]
  return {
    uri:
      instanceIndex === undefined
        ? "balatro://turn"
        : instanceResourceUri(Number(instanceIndex), "turn"),
    markdown: turnToMarkdown(payload, uri),
  }
}

export type DiscoverInstances = () => Promise<BridgeInstance[]>

/** Builds the live resource definitions without registering or observing them. */
export function liveResources(
  bridge: BridgeClient,
  discover: DiscoverInstances = () => bridge.listInstances(),
): ResourceDefinition[] {
  const template = new ResourceTemplate("balatro://instances/{instance_index}/{section}", {
    list: async () => ({
      resources: (await discover()).flatMap((_instance, instanceIndex) =>
        LIVE_RESOURCES.map((definition) => ({
          uri: instanceResourceUri(instanceIndex, definition.name),
          name: `${definition.name}-${instanceIndex}`,
          title: `${definition.title} — ${instanceIndex}`,
          description: definition.description,
          mimeType: "text/markdown",
        })),
      ),
    }),
  })

  return [
    ...LIVE_RESOURCES.map((definition) => ({
      name: `${definition.name}-single`,
      uri: `balatro://${definition.name}`,
      metadata: {
        title: definition.title,
        description: `${definition.description} Requires exactly one live Balatro instance.`,
        mimeType: "text/markdown",
      },
      read: (uri: URL) => readLiveResource(bridge, uri, undefined, definition.render),
    })),
    {
      name: "instances",
      uri: "balatro://instances",
      metadata: {
        title: "Balatro Instances",
        description:
          "Live Balatro instances numbered oldest-first from 0, with connected instances marked. Indices are recomputed on discovery.",
        mimeType: "text/markdown",
      },
      read: async (uri: URL) => {
        // Listing never dials: only sessions a tool or read already opened
        // report a version, so the connected marks stay meaningful.
        const instances = await discover()
        const warnings = new Map(
          instances
            .flatMap((instance) => sessionWarnings(bridge, instance.instance_id))
            .map((warning) => [warning.message, warning]),
        )
        const listing = instancesToMarkdown(
          instances.map((instance, instance_index) => ({
            instance_index,
            connected: bridge.isConnected(instance.instance_id),
          })),
        )
        return markdownContents(uri, withWarningsMarkdown(listing, [...warnings.values()]))
      },
    },
    {
      name: "live",
      uri: template,
      metadata: {
        title: "Live Balatro State",
        description: "Live state for a discovery-relative, 0-based Balatro instance index.",
        mimeType: "text/markdown",
      },
      read: (uri, variables) => {
        const instanceIndex = variables.instance_index
        const section = variables.section
        if (
          typeof instanceIndex !== "string" ||
          !/^(0|[1-9]\d*)$/.test(instanceIndex) ||
          !Number.isSafeInteger(Number(instanceIndex)) ||
          typeof section !== "string"
        ) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "A nonnegative integer instance index and a section are required",
          )
        }
        const definition = liveResourceFor(section)
        if (definition === undefined) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown live resource section")
        }
        return readLiveResource(bridge, uri, Number(instanceIndex), definition.render)
      },
    },
  ]
}

/**
 * Opts the MCP server into live discovery: polls the registry and emits
 * `resources/list_changed` when the instance set changes. Standalone readers
 * use the returned discover function without any polling or notifications.
 */
export function observeLiveInstances(server: McpServer, bridge: BridgeClient): DiscoverInstances {
  let previousInstances: string | undefined
  // onclose may close while a tick awaits, so the promise callbacks re-read this state.
  let discoveryState: "idle" | "refreshing" | "closed" = "idle"
  const discover: DiscoverInstances = async () => {
    const instances = await bridge.listInstances()
    const signature = instances.map(({ instance_id }) => instance_id).join("\n")
    if (discoveryState !== "closed") {
      if (previousInstances !== undefined && previousInstances !== signature) {
        server.sendResourceListChanged()
      }
      previousInstances = signature
    }
    return instances
  }
  const refresh = async () => {
    if (discoveryState !== "idle") return
    discoveryState = "refreshing"
    await discover()
      .catch((error: unknown) => {
        if (discoveryState !== "closed") {
          server.server.onerror?.(error instanceof Error ? error : new Error(String(error)))
        }
      })
      .finally(() => {
        if (discoveryState === "refreshing") discoveryState = "idle"
      })
  }
  // Registry heartbeats and expiry change template listings without SDK registrations.
  const discoveryTimer = setInterval(() => void refresh(), 1_000)
  discoveryTimer.unref()
  const onclose = server.server.onclose
  server.server.onclose = () => {
    if (discoveryState === "closed") return
    discoveryState = "closed"
    clearInterval(discoveryTimer)
    onclose?.()
  }
  void refresh()
  return discover
}

function legacySelectedInstanceId(bridge: BridgeClient): string | undefined {
  const legacy = bridge as unknown as { getSelectedInstanceId?: () => string | undefined }
  return typeof legacy.getSelectedInstanceId === "function"
    ? legacy.getSelectedInstanceId()
    : undefined
}
