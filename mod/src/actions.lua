local handlers = {}
local card_ids
local mod_version
local game_events

local round_eval
local game_controls

local function err(error_code, message)
  return { ok = false, error_code = error_code, error_message = message }
end

local function ok(data)
  return { ok = true, data = data or {} }
end

local function card_id(card)
  return card.sort_id or (card.config and card.config.card_id)
end
local function serialize_played_card(card)
  if card.facing == 'back' or card.sprite_facing == 'back' then return { faced_down = true } end
  local enhancement
  if card.ability and card.ability.name then
    local enhancements = {
      ['Bonus Card'] = 'bonus',
      ['Mult Card'] = 'mult',
      ['Wild Card'] = 'wild',
      ['Glass Card'] = 'glass',
      ['Steel Card'] = 'steel',
      ['Stone Card'] = 'stone',
      ['Gold Card'] = 'gold',
      ['Lucky Card'] = 'lucky',
    }
    enhancement = enhancements[card.ability.name]
  end
  local edition
  if card.edition then
    if card.edition.foil then edition = 'foil'
    elseif card.edition.holo then edition = 'holo'
    elseif card.edition.polychrome then edition = 'polychrome'
    elseif card.edition.negative then edition = 'negative' end
  end
  return {
    rank = card.base and card.base.value,
    suit = card.base and card.base.suit,
    enhancement = enhancement,
    edition = edition,
    seal = card.seal,
  }
end


-- Mirrors state.lua's phase naming so errors name the phase instead of
-- leaking the raw G.STATE integer.
local function phase_name()
  if not G or not G.STATE or not G.STATES then return 'UNKNOWN' end
  for name, value in pairs(G.STATES) do
    if value == G.STATE then return name end
  end
  return 'STATE_' .. tostring(G.STATE)
end

-- SMODS routes every booster through the generic SMODS_BOOSTER_OPENED
-- pseudo-state, which carries no pack identity. The live phase says a pack
-- screen is up; the booster object says which pack. Both are required:
-- SMODS.OPENED_BOOSTER is only reset when SMODS initialises, so trusting it
-- alone would report a phantom pack long after the pack closed.
local PACK_STATE_NAME = 'SMODS_BOOSTER_OPENED'

local VANILLA_PACK_STATES = {
  TAROT_PACK = true,
  PLANET_PACK = true,
  SPECTRAL_PACK = true,
  STANDARD_PACK = true,
  BUFFOON_PACK = true,
}

local function pack_center()
  if type(booster_obj) == 'table' then return booster_obj end
  local booster = SMODS and SMODS.OPENED_BOOSTER or nil
  if booster and booster.config and type(booster.config.center) == 'table' then
    return booster.config.center
  end
  return nil
end

local function is_pack_phase()
  if not G or not G.STATE or not G.STATES then return false end
  if pack_center() == nil then return false end
  local smods_state = G.STATES[PACK_STATE_NAME]
  if smods_state and G.STATE == smods_state then return true end
  -- Vanilla pack states only exist when SMODS is not installed.
  for name in pairs(VANILLA_PACK_STATES) do
    if G.STATES[name] and G.STATE == G.STATES[name] then return true end
  end
  return false
end

-- A phase target is a G.STATES name, or { name, match } for a phase the game
-- marks with live state instead of a state name.
local function target_name(target)
  if type(target) == 'string' then return target end
  return target.name
end

local function target_matches(target)
  if type(target) == 'string' then
    if not G or not G.STATE or not G.STATES then return false end
    return G.STATE == G.STATES[target] and true or false
  end
  return target.match() and true or false
end

local function check_phase(allowed_phases, hint)
  if not G or not G.STATE or not G.STATES then
    return err("WRONG_PHASE", "Game state not available")
  end
  local names = {}
  for _, phase in ipairs(allowed_phases) do
    if target_matches(phase) then return nil end
    names[#names + 1] = target_name(phase)
  end
  local message = "Action not allowed in phase " .. phase_name() .. "; allowed: " .. table.concat(names, ", ")
  if hint then message = message .. "; " .. hint end
  return err("WRONG_PHASE", message)
end

-- Pack targeting rides on select_booster_card's targets argument; the hand
-- selection and slot-use actions are refused while a pack is open.
local PACK_TARGET_HINT = "during a booster pack, hand targeting rides on balatro_select_booster_card's targets argument"

local function find_card_in(area, target_card_id)
  return card_ids.resolve(area, target_card_id)
end

local function find_card_in_hand(card_id)
  return find_card_in(G.hand, card_id)
end

local function find_card_in_jokers(card_id)
  return find_card_in(G.jokers, card_id)
end

local function find_card_in_consumables(card_id)
  return find_card_in(G.consumeables, card_id)
end

local function find_card_in_shop(card_id)
  local card = find_card_in(G.shop_jokers, card_id)
  if card then return card, "joker" end
  card = find_card_in(G.shop_vouchers, card_id)
  if card then return card, "voucher" end
  card = find_card_in(G.shop_booster, card_id)
  if card then return card, "booster" end
  return nil, nil
end

local function find_card_in_pack(card_id)
  return find_card_in(G.pack_cards, card_id)
end

local function contains_card(cards, target)
  for _, card in ipairs(cards) do
    if card == target then return true end
  end
  return false
end

local function resolve_hand_cards(card_ids)
  local cards = {}
  local requested = {}
  for _, target_id in ipairs(card_ids) do
    local card = find_card_in_hand(target_id)
    if not card then
      return nil, nil, err("INVALID_TARGET", "Card not found in hand: " .. tostring(target_id))
    end
    local key = tostring(card_id(card))
    if requested[key] then
      return nil, nil, err("INVALID_TARGET", "Duplicate hand card ID: " .. key)
    end
    requested[key] = true
    cards[#cards + 1] = card
  end
  return cards, requested
end

local function copy_highlights()
  local cards = {}
  for _, card in ipairs(G.hand.highlighted) do cards[#cards + 1] = card end
  return cards
end

local function replace_highlights(cards)
  G.hand:unhighlight_all()
  for _, card in ipairs(cards) do
    if not contains_card(G.hand.highlighted, card) then G.hand:add_to_highlighted(card) end
  end
end

-- Cerulean Bell pins a card to the selection and vanilla refuses to drop it,
-- so a request that omits it succeeds with the card still held. Only a card
-- the game refused outright is an error; vanilla silently discards a card
-- added past the highlight limit, so completeness is verified by membership.
local function replace_requested_highlights(cards, requested)
  local previous = copy_highlights()
  replace_highlights(cards)

  local selected = {}
  for _, card in ipairs(G.hand.highlighted) do
    selected[tostring(card_id(card))] = true
  end
  for key in pairs(requested) do
    if not selected[key] then
      replace_highlights(previous)
      return nil, nil, err("INVALID_TARGET", "Balatro did not accept the complete hand selection")
    end
  end

  local selected_ids = {}
  for _, card in ipairs(G.hand.highlighted) do
    selected_ids[#selected_ids + 1] = card_ids.public(G.hand, card)
  end
  return selected_ids, previous
end

local function prepare_consumable_targets(card, args, shop_context)
  if not game_controls.can_accept_input() then return err('CANNOT_USE_NOW', 'Game input is not ready') end
  local previous
  if args.targets ~= nil then
    local targets, requested, resolve_err = resolve_hand_cards(args.targets)
    if resolve_err then return resolve_err end
    if not G.hand then return err('INVALID_TARGET', 'No hand is available for targets') end
    local _, old, selection_err = replace_requested_highlights(targets, requested)
    if selection_err then return selection_err end
    previous = old
  end
  if not game_controls.consumable_can_be_used(card) then
    if previous then replace_highlights(previous) end
    if shop_context then
      return err('CANNOT_USE_NOW', 'The game refused immediate use of this consumable. No money was charged.')
    end
    return err('CANNOT_USE_NOW', 'The game refused this consumable with the current hand selection')
  end
  return nil, previous
end


local function available_funds()
  if not G or not G.GAME then return 0 end
  return (G.GAME.dollars or 0) - (G.GAME.bankrupt_at or 0)
end

local function require_shop_phase(action_name)
  local phase_err = check_phase({ 'SHOP' })
  if phase_err then
    return err(
      'WRONG_PHASE',
      action_name .. ' is only available during the SHOP phase; current phase is ' .. phase_name()
    )
  end
  return nil
end


local function check_funds(cost)
  local available = available_funds()
  if cost > available then
    return err(
      'INSUFFICIENT_FUNDS',
      'Cannot afford card (cost=' .. tostring(cost) .. ', available=' .. tostring(available) .. ')'
    )
  end
  return nil
end

local function purchase_from_shop(card, buy_and_use)
  local config = { config = { ref_table = card } }
  if buy_and_use then
    config.config.id = 'buy_and_use'
  end

  local result = G.FUNCS.buy_from_shop(config)
  if result == false then
    return err('SLOTS_FULL', 'The shop refused the purchase: no free slot for this card type.')
  end
  return nil
end

local PACK_TARGETS = {
  { name = PACK_STATE_NAME, match = is_pack_phase },
}

-- Restored saves can resume in any of these run phases; the SMODS pack state
-- resolves through the live booster object.
local RUN_PHASES = {
  "BLIND_SELECT", "SELECTING_HAND", "HAND_PLAYED", "DRAW_TO_HAND",
  "SHOP", "ROUND_EVAL", "GAME_OVER",
  { name = PACK_STATE_NAME, match = is_pack_phase },
}

-- A named state still needs G.STATE_COMPLETE to reject transition frames; a
-- live phase (booster pack) is the game's own state and settles on a match.
local function target_settled(target)
  if type(target) ~= 'string' then return target_matches(target) end
  if not G or not G.STATE or not G.STATES then return false end
  return G.STATE == G.STATES[target] and G.STATE_COMPLETE and true or false
end

local PHASE_STAGE = {
  QUEUED_WORK = 'queued_work',
  AWAITING_TARGET = 'awaiting_target',
  COMPLETED = 'completed',
}

local function phase_settle(target_phases, data)
  local stage = PHASE_STAGE.QUEUED_WORK
  return {
    ok = true,
    settle = {
      on_game_update = function(work_mark)
        if stage == PHASE_STAGE.COMPLETED then return nil end
        if not G then return nil end
        if stage == PHASE_STAGE.QUEUED_WORK then
          -- The pre-action phase still matches until the queued work drains,
          -- so a target phase only counts from a later update.
          if game_events.work_settled(work_mark) then
            stage = PHASE_STAGE.AWAITING_TARGET
            return nil
          end
        else
          for _, target in ipairs(target_phases) do
            if target_settled(target) then
              stage = PHASE_STAGE.COMPLETED
              return ok(data)
            end
          end
        end
        -- Events stay frozen while paused, so queued work never drains and the
        -- handler's already-applied action would stall. commands.lua tags the
        -- released result with GAME_PAUSED.
        if game_controls.pause_reason() then
          stage = PHASE_STAGE.COMPLETED
          return ok(data)
        end
        return nil
      end,
    },
  }
end

local function anim_settle(data)
  return {
    ok = true,
    settle = {
      on_game_update = function(work_mark)
        if game_events.work_settled(work_mark) then return ok(data) end
        if game_controls.pause_reason() then return ok(data) end
        return nil
      end,
    },
  }
end

handlers.connect = function()
  return ok({ version = mod_version })
end

handlers.select_blind = function(args)
  local phase_err = check_phase({ "BLIND_SELECT" })
  if phase_err then return phase_err end

  if not G.GAME or not G.GAME.round_resets or not G.GAME.round_resets.blind_choices then
    return err("CANNOT_USE_NOW", "Blind select UI is not ready; no blind choices are available")
  end

  local blind_key = G.GAME.blind_on_deck

  if not G.GAME.round_resets.blind_choices[blind_key] then
    return err("INVALID_TARGET", "Blind slot '" .. tostring(blind_key) .. "' not available in current choices")
  end

  local blind_ui = G.blind_select_opts and G.blind_select_opts[string.lower(blind_key)]
  local select_button = blind_ui and blind_ui.get_UIE_by_ID and blind_ui:get_UIE_by_ID("select_blind_button")
  if not select_button or not select_button.UIBox or not select_button.config or not select_button.config.ref_table then
    return err("CANNOT_USE_NOW", "Blind select UI is not ready for slot: " .. tostring(blind_key))
  end

  G.FUNCS.select_blind(select_button)

  return phase_settle(
    { "SELECTING_HAND" },
    {
      blind_selected = string.lower(blind_key),
      blind_id = G.GAME.round_resets.blind_choices[blind_key],
    }
  )
end

handlers.skip_blind = function(args)
  local phase_err = check_phase({ "BLIND_SELECT" })
  if phase_err then return phase_err end

  local round_resets = G.GAME and G.GAME.round_resets
  local blind_key = G.GAME and G.GAME.blind_on_deck
  if blind_key ~= "Small" and blind_key ~= "Big" then
    return err("INVALID_TARGET", "Only Small and Big blinds can be skipped; blind_on_deck=" .. tostring(blind_key))
  end

  local tag_key = round_resets and round_resets.blind_tags and round_resets.blind_tags[blind_key]
  if not tag_key then
    return err("INVALID_TARGET", "No skip tag is available for blind slot: " .. tostring(blind_key))
  end

  local blind_ui = G.blind_select_opts and G.blind_select_opts[string.lower(blind_key)]
  local select_button = blind_ui and blind_ui.get_UIE_by_ID and blind_ui:get_UIE_by_ID("select_blind_button")
  local tag_container = select_button and select_button.UIBox and select_button.UIBox.get_UIE_by_ID
      and select_button.UIBox:get_UIE_by_ID("tag_container")
  if not select_button or not select_button.UIBox or not tag_container then
    return err("CANNOT_USE_NOW", "Blind skip UI is not ready for slot: " .. tostring(blind_key))
  end

  -- The base-game callback reads e.UIBox to resolve the tag reward.
  G.FUNCS.skip_blind(select_button)

  return anim_settle({
    skipped = true,
    blind = string.lower(blind_key),
    tag = tag_key,
  })
end

handlers.reroll_boss = function(args)
  local phase_err = check_phase({ "BLIND_SELECT" })
  if phase_err then return phase_err end

  local button = game_controls.boss_reroll_button()
  if not game_controls.action_button_is_enabled(button, 'reroll_boss') then
    return err('CANNOT_USE_NOW', 'The boss reroll control is not available')
  end

  local previous_boss = G.GAME.round_resets.blind_choices.Boss
  button:click()
  return anim_settle({ rerolled = true, previous_boss = previous_boss, cost = 10 })
end

-- Native hand evaluation: the game resolves the poker hand from the live
-- highlight through get_poker_hand_info, so the preview cannot drift from what
-- play_hand will actually score.
local function hand_preview()
  if not G.hand or not G.hand.highlighted or #G.hand.highlighted == 0 then return nil end
  if not G.FUNCS or type(G.FUNCS.get_poker_hand_info) ~= 'function' then return nil end

  local evaluated, hand_name, display_name, _, _, plain_name =
    pcall(G.FUNCS.get_poker_hand_info, G.hand.highlighted)
  if not evaluated or not hand_name then return nil end

  local hand = G.GAME and G.GAME.hands and G.GAME.hands[hand_name]
  return {
    selected = #G.hand.highlighted,
    hand_name = hand_name,
    hand_display = display_name or plain_name or hand_name,
    hand_level = hand and hand.level or nil,
    hand_chips = hand and hand.chips or nil,
    hand_mult = hand and hand.mult or nil,
  }
end
handlers.select_hand_cards = function(args)
  local phase_err = check_phase({ "SELECTING_HAND" }, is_pack_phase() and PACK_TARGET_HINT or nil)
  if phase_err then return phase_err end

  local card_ids = args.card_ids

  local limit = G.hand.config.highlighted_limit
  if #card_ids > limit then
    return err("INVALID_TARGET", "Cannot select more than " .. tostring(limit) .. " cards")
  end

  local cards_to_select, requested, resolve_err = resolve_hand_cards(card_ids)
  if resolve_err then return resolve_err end

  local selected_ids, _, selection_err = replace_requested_highlights(cards_to_select, requested)
  if selection_err then return selection_err end

  return ok(hand_preview())
end

handlers.sort_hand = function(args)
  local phase_err = check_phase({ "SELECTING_HAND" })
  if phase_err then return phase_err end

  local callback = args.order == 'rank' and G.FUNCS.sort_hand_value or G.FUNCS.sort_hand_suit
  callback()
  return ok()
end

handlers.reorder_hand = function(args)
  local phase_err = check_phase({ "SELECTING_HAND" })
  if phase_err then return phase_err end

  local requested_ids = args.card_ids
  card_ids.sync(G.hand)

  local current_count = #G.hand.cards
  if #requested_ids ~= current_count then
    return err("INVALID_TARGET", "card_ids count (" .. #requested_ids .. ") does not match hand card count (" .. current_count .. ")")
  end

  local id_to_card = {}
  for _, card in ipairs(G.hand.cards) do
    local key = tostring(card_ids.public(G.hand, card))
    id_to_card[key] = card
  end

  local seen = {}
  for _, cid in ipairs(requested_ids) do
    local key = tostring(cid)
    if not id_to_card[key] then
      return err("INVALID_TARGET", "Hand card ID not found: " .. tostring(cid))
    end
    if seen[key] then
      return err("INVALID_TARGET", "Duplicate hand card ID in reorder: " .. tostring(cid))
    end
    seen[key] = true
  end

  local new_order = {}
  for _, cid in ipairs(requested_ids) do
    new_order[#new_order + 1] = id_to_card[tostring(cid)]
  end
  G.hand.cards = new_order
  card_ids.sync(G.hand)

  G.hand:set_ranks()

  return ok()
end

local function current_score()
  return G and G.GAME and G.GAME.chips or 0
end

local function current_hands_played()
  return G and G.GAME and G.GAME.current_round and G.GAME.current_round.hands_played or 0
end

local function current_blind_chips()
  return G and G.GAME and G.GAME.blind and G.GAME.blind.chips or nil
end

-- Scoring plays out across many frames of HAND_PLAYED, and the game credits
-- G.GAME.chips through a queued ease that only runs after it, so every score
-- field is only meaningful once the state leaves HAND_PLAYED.
local HAND_STAGE = {
  AWAITING_HAND_PLAYED = 'awaiting_hand_played',
  RESOLVING = 'resolving',
  COMPLETED = 'completed',
}

local function play_hand_settle(seed)
  -- The game is still in SELECTING_HAND until the click takes effect, so the
  -- wait only completes after HAND_PLAYED has been observed and left.
  local stage = HAND_STAGE.AWAITING_HAND_PLAYED
  -- The game zeroes current_hand as the hand resolves, so the final chip
  -- total has to be sampled while the hand is still on the table.
  local chip_total_sampled

  local function scoring_result()
    local game = G and G.GAME
    local current_hand = game and game.current_round and game.current_round.current_hand
    local preview = seed.preview
    -- The pre-play evaluation is authoritative; the post-play fields are only
    -- a fallback for when the highlight could not be resolved beforehand.
    local hand_key = preview and preview.hand_name or game and game.last_hand_played
    if hand_key == nil or hand_key == '' then
      hand_key = current_hand and current_hand.handname
    end
    if hand_key == '' then hand_key = nil end
    local hand = game and hand_key and game.hands and game.hands[hand_key]
    local score_after = current_score()
    local blind_chips = current_blind_chips() or seed.blind_chips
    return ok({
      cards_played = seed.cards_played,
      played_cards = seed.played_cards,
      points_gained = chip_total_sampled or (score_after - seed.score_before),
      score_before = seed.score_before,
      score_after = score_after,
      blind_chips = blind_chips,
      blind_defeated = blind_chips ~= nil and score_after >= blind_chips or nil,
      hands_played_before = seed.hands_played_before,
      hands_played_after = current_hands_played(),
      final_phase = G and phase_name() or nil,
      hand_name = hand_key,
      hand_level = hand and hand.level or nil,
      hand_chips = hand and hand.chips or nil,
      hand_mult = hand and hand.mult or nil,
      chip_total = chip_total_sampled,
    })
  end

  -- Scoring cannot resolve while an overlay freezes the game, so only what was
  -- known before the play is reported.
  local function unscored_result()
    return ok({
      cards_played = seed.cards_played,
      played_cards = seed.played_cards,
      score_before = seed.score_before,
      hands_played_before = seed.hands_played_before,
      hand_name = seed.preview and seed.preview.hand_name or nil,
    })
  end

  return { ok = true, settle = {
    on_game_update = function()
      if stage == HAND_STAGE.COMPLETED then return nil end
      if not G or not G.STATES then return nil end
      if stage == HAND_STAGE.AWAITING_HAND_PLAYED then
        if G.STATE ~= G.STATES.HAND_PLAYED then
          if game_controls.pause_reason() then
            stage = HAND_STAGE.COMPLETED
            return unscored_result()
          end
          return nil
        end
        stage = HAND_STAGE.RESOLVING
      end
      if G.STATE == G.STATES.HAND_PLAYED then
        local round = G.GAME and G.GAME.current_round
        local total = round and round.current_hand and round.current_hand.chip_total
        -- Latch the first positive total: the game eases chip_total back to
        -- zero once the hand resolves, so later frames would overwrite the
        -- real value with the post-ease zero.
        if chip_total_sampled == nil and type(total) == 'number' and total > 0 then
          chip_total_sampled = total
        end
        if game_controls.pause_reason() then
          stage = HAND_STAGE.COMPLETED
          return unscored_result()
        end
        return nil
      end
      stage = HAND_STAGE.COMPLETED
      return scoring_result()
    end,
  } }
end

handlers.play_hand = function(args)
  local phase_err = check_phase({ "SELECTING_HAND" })
  if phase_err then return phase_err end

  if not game_controls.hand_controls_ready() then
    return err("CANNOT_USE_NOW", "Hand controls are not ready")
  end
  if not G.hand or not G.hand.highlighted or #G.hand.highlighted == 0 then
    return err("INVALID_TARGET", "No cards selected to play")
  end
  local hands_left = G.GAME and G.GAME.current_round and G.GAME.current_round.hands_left or 0
  if hands_left <= 0 then
    return err("CANNOT_USE_NOW", "No hands remaining")
  end
  local play_button = game_controls.play_hand_button()
  if not game_controls.action_button_is_enabled(play_button, 'play_cards_from_highlighted') then
    return err("CANNOT_USE_NOW", "The selected cards cannot be played right now")
  end

  local cards_played = #G.hand.highlighted
  local played_cards = {}
  for _, card in ipairs(G.hand.highlighted) do
    played_cards[#played_cards + 1] = serialize_played_card(card)
  end
  local score_before = G.GAME and G.GAME.chips or 0
  local hands_played_before = G.GAME and G.GAME.current_round and G.GAME.current_round.hands_played or 0
  local blind_chips = G.GAME and G.GAME.blind and G.GAME.blind.chips or nil

  -- Resolve the hand from the live highlight before it is consumed, so the
  -- reported name and level come from the game's own evaluation rather than
  -- from whatever survives the play animation.
  local preview = hand_preview()

  play_button:click()

  return play_hand_settle({
    cards_played = cards_played,
    played_cards = played_cards,
    score_before = score_before,
    hands_played_before = hands_played_before,
    blind_chips = blind_chips,
    preview = preview,
  })
end

handlers.discard_hand = function(args)
  local phase_err = check_phase({ "SELECTING_HAND" })
  if phase_err then return phase_err end

  if not game_controls.hand_controls_ready() then
    return err("CANNOT_USE_NOW", "Hand controls are not ready")
  end
  if not G.hand or not G.hand.highlighted or #G.hand.highlighted == 0 then
    return err("INVALID_TARGET", "No cards selected to discard")
  end
  local discard_button = game_controls.discard_hand_button()
  if not game_controls.action_button_is_enabled(discard_button, 'discard_cards_from_highlighted') then
    return err("CANNOT_USE_NOW", "The selected cards cannot be discarded right now")
  end

  local cards_discarded = #G.hand.highlighted
  discard_button:click()

  return anim_settle({ cards_discarded = cards_discarded })
end

handlers.use_consumable = function(args)
  local card = find_card_in_consumables(args.card_id)
  if not card then
    return err('INVALID_TARGET', 'Consumable not found: ' .. tostring(args.card_id))
  end
  local target_err, previous = prepare_consumable_targets(card, args)
  if target_err then return target_err end
  local button, created, highlighted = game_controls.ensure_card_action_button(card, 'use_card')
  if not game_controls.action_button_is_enabled(button, 'use_card') then
    if previous then replace_highlights(previous) end
    game_controls.remove_created_card_action_button(card, created, highlighted)
    return err('CANNOT_USE_NOW', 'The game refused this consumable')
  end
  button:click()
  return anim_settle({})
end

handlers.sell_card = function(args)
  local card_id = args.card_id

  local card = find_card_in_jokers(card_id)
  if not card then
    card = find_card_in_consumables(card_id)
  end
  if not card then
    return err("INVALID_TARGET", "Card not found in jokers or consumables: " .. tostring(card_id))
  end

  local allowed, reason = game_controls.card_can_be_sold(card)
  if not allowed then
    if reason == 'hidden' then
      return err("CANNOT_USE_NOW", "Face-down Jokers cannot be sold while their identity is hidden")
    end
    if reason == 'no_run' or reason == 'no_screen' or reason == 'game_over' then
      return err("WRONG_PHASE", "Action not allowed in phase " .. phase_name())
    end
    return err("CANNOT_SELL", "Card cannot be sold right now")
  end

  local sell_value = card.sell_cost
  G.FUNCS.sell_card({ config = { ref_table = card } })

  return anim_settle({ sell_value = sell_value })
end

handlers.buy_card = function(args)
  local phase_err = require_shop_phase('balatro_buy_card')
  if phase_err then return phase_err end

  local card_id = args.card_id

  local card = find_card_in_shop(card_id)
  if not card then
    return err("INVALID_TARGET", "Card not found in shop: " .. tostring(card_id))
  end

  local set = card.config and card.config.center and card.config.center.set
  local is_joker = set == "Joker"
  local is_playing_card = set == "Default" or set == "Enhanced"
  if not (is_joker or is_playing_card) then
    return err(
      "INVALID_TARGET",
      "balatro_buy_card only buys Jokers and regular playing cards; found a " .. tostring(set)
    )
  end

  local cost = card.cost or 0
  local funds_err = check_funds(cost)
  if funds_err then return funds_err end

  local buy_err = purchase_from_shop(card, false)
  if buy_err then return buy_err end

  return anim_settle({ cost = cost, kind = is_joker and "joker" or "playing_card" })
end

handlers.buy_consumable = function(args)
  local phase_err = require_shop_phase('balatro_buy_consumable')
  if phase_err then return phase_err end

  local card_id = args.card_id

  local card = find_card_in_shop(card_id)
  if not card then
    return err("INVALID_TARGET", "Card not found in shop: " .. tostring(card_id))
  end

  local set = card.config and card.config.center and card.config.center.set
  if set ~= "Tarot" and set ~= "Planet" and set ~= "Spectral" then
    return err(
      "INVALID_TARGET",
      "balatro_buy_consumable only buys Tarot, Planet, and Spectral cards; found a " .. tostring(set)
    )
  end

  if not args.use and args.targets then
    return err("INVALID_TARGET", "targets is only valid when use=true")
  end

  local cost = card.cost or 0
  local funds_err = check_funds(cost)
  if funds_err then return funds_err end

  local previous_highlights
  if args.use then
    local target_err, previous = prepare_consumable_targets(card, args, true)
    previous_highlights = previous
    if target_err then return target_err end
  end

  -- Purchase before applying; vanilla's delayed use_card path expects the shop card to be gone.
  local buy_err = purchase_from_shop(card, args.use)
  if buy_err then
    if previous_highlights then replace_highlights(previous_highlights) end
    return buy_err
  end

  return anim_settle({ cost = cost })
end

handlers.buy_voucher = function(args)
  local phase_err = require_shop_phase('balatro_buy_voucher')
  if phase_err then return phase_err end

  local card_id = args.card_id

  local card, shop_area = find_card_in_shop(card_id)
  if not card then
    return err("INVALID_TARGET", "Voucher not found in shop: " .. tostring(card_id))
  end

  local set = card.config and card.config.center and card.config.center.set
  if shop_area ~= "voucher" or set ~= "Voucher" then
    return err(
      "INVALID_TARGET",
      "balatro_buy_voucher only buys Vouchers; found a " .. tostring(set)
    )
  end

  local voucher_key = card.config.center.key
  if card.config.center.requires and G.GAME and G.GAME.used_vouchers then
    local reqs = type(card.config.center.requires) == "table" and card.config.center.requires or { card.config.center.requires }
    for _, req in ipairs(reqs) do
      if not G.GAME.used_vouchers[req] then
        return err("VOUCHER_DEPENDENCY", "Requires voucher not yet purchased: " .. tostring(req))
      end
    end
  end

  local cost = card.cost or 0
  local funds_err = check_funds(cost)
  if funds_err then return funds_err end

  G.FUNCS.use_card({ config = { ref_table = card } })

  return anim_settle({ cost = cost, voucher_key = voucher_key })
end

handlers.reroll_shop = function(args)
  local phase_err = check_phase({ "SHOP" })
  if phase_err then return phase_err end

  local free_rerolls = G.GAME.current_round.free_rerolls
  if free_rerolls <= 0 then
    local reroll_cost = G.GAME.current_round.reroll_cost
    if reroll_cost > available_funds() then
      return err("INSUFFICIENT_FUNDS", "Cannot afford reroll (cost=" .. tostring(reroll_cost) .. ", available=" .. tostring(available_funds()) .. ")")
    end
  end

  G.FUNCS.reroll_shop()

  return anim_settle({ rerolled = true })
end


handlers.leave_shop = function(args)
  local phase_err = check_phase({ "SHOP" })
  if phase_err then return phase_err end
  -- Leaving before the shop box lands crashes vanilla, which still holds a
  -- pending event dereferencing G.shop.
  if not game_controls.shop_ready() then
    return err("CANNOT_USE_NOW", "Shop is still opening; retry shortly")
  end

  G.FUNCS.toggle_shop()

  return phase_settle({ "BLIND_SELECT" }, { left_shop = true })
end

-- G.FUNCS.cash_out leaves the pressed button's UIBox attached; drop it so
-- the shop does not retain round-eval moveables.
local function release_cash_out_ui(button)
  local button_ui = button.UIBox
  if button_ui and button_ui ~= G.round_eval and type(button_ui.remove) == "function" then
    button_ui:remove()
  end
end

-- Waits for the cash-out button to render (the round-eval UI builds across
-- frames), presses it once, then holds until the shop settles. The deadline
-- is a stall watchdog: if another mod breaks the round-eval UI the button may
-- never render, and that must surface as an error rather than a hanging call.
local CASH_OUT_STAGE = {
  AWAITING_BUTTON = 'awaiting_button',
  AWAITING_SHOP = 'awaiting_shop',
  COMPLETED = 'completed',
  FAILED = 'failed',
}

local function cash_out_settle(stage)
  return {
    ok = true,
    settle = {
      timeout_seconds = 15,
      on_game_update = function()
        if stage == CASH_OUT_STAGE.COMPLETED or stage == CASH_OUT_STAGE.FAILED then return nil end
        if not G or not G.STATES then
          stage = CASH_OUT_STAGE.FAILED
          return err("WRONG_PHASE", "Game state is not available")
        end
        -- Cash-out settles on the state transition itself; leave_shop
        -- independently refuses until the shop is ready, so neither waits
        -- on the other.
        if G.STATE == G.STATES.SHOP and G.STATE_COMPLETE then
          stage = CASH_OUT_STAGE.COMPLETED
          return ok({ cashed_out = true })
        end
        if stage == CASH_OUT_STAGE.AWAITING_BUTTON then
          if G.STATE ~= G.STATES.ROUND_EVAL then
            stage = CASH_OUT_STAGE.FAILED
            return err("WRONG_PHASE", "Round evaluation ended before cash-out")
          end
          local button = round_eval and round_eval.cash_out_button()
          if button then
            G.FUNCS.cash_out(button)
            release_cash_out_ui(button)
            stage = CASH_OUT_STAGE.AWAITING_SHOP
          end
        end
        local pause_reason = game_controls.pause_reason()
        if pause_reason then
          if stage == CASH_OUT_STAGE.AWAITING_SHOP then
            stage = CASH_OUT_STAGE.COMPLETED
            return ok({ cashed_out = true })
          end
          -- The button was never pressed, so this action must not report success.
          stage = CASH_OUT_STAGE.FAILED
          return err("CANNOT_USE_NOW", "Cash-out was not pressed because the game is paused ("
            .. tostring(pause_reason) .. "); a human must dismiss it and retry")
        end
        return nil
      end,
      on_timeout = function()
        if stage == CASH_OUT_STAGE.COMPLETED or stage == CASH_OUT_STAGE.FAILED then return nil end
        local stalled_at = stage
        stage = CASH_OUT_STAGE.FAILED
        if stalled_at == CASH_OUT_STAGE.AWAITING_SHOP then
          return err("CANNOT_USE_NOW", "Cash-out did not reach the shop")
        end
        return err("CANNOT_USE_NOW", "Cash-out button did not become ready")
      end,
    },
  }
end

handlers.cash_out = function(args)
  local phase_err = check_phase({ "ROUND_EVAL" })
  if phase_err then return phase_err end

  local button = round_eval and round_eval.cash_out_button()
  if button then
    G.FUNCS.cash_out(button)
    release_cash_out_ui(button)
    return cash_out_settle(CASH_OUT_STAGE.AWAITING_SHOP)
  end

  return cash_out_settle(CASH_OUT_STAGE.AWAITING_BUTTON)
end

handlers.restart = function(args)
  if not G or not G.STAGE or not G.STAGES or G.STAGE ~= G.STAGES.RUN then
    return err("WRONG_PHASE", "Restart is only available during a run")
  end
  if not G.GAME then
    return err("GAME_NOT_RUNNING", "No run in progress")
  end

  -- Mirrors holding R in the run: reset the streak, preserve the current
  -- deck/stake/seed, and start a new run without opening the setup screen.
  if not G.GAME.won and not G.GAME.seeded and not G.GAME.challenge then
    G.PROFILES[G.SETTINGS.profile].high_scores.current_streak.amt = 0
  end
  G:save_settings()
  G.SETTINGS.current_setup = 'New Run'
  G.GAME.viewed_back = nil
  G.run_setup_seed = G.GAME.seeded
  G.challenge_tab = G.GAME and G.GAME.challenge and G.GAME.challenge_tab or nil
  G.forced_seed, G.setup_seed = nil, nil
  if G.GAME.seeded then G.forced_seed = G.GAME.pseudorandom.seed end
  G.forced_stake = G.GAME.stake
  G.FUNCS.start_setup_run()
  G.forced_stake = nil
  G.challenge_tab = nil
  G.forced_seed = nil

  return phase_settle({ "BLIND_SELECT" }, { restarted = true })
end

handlers.continue_game = function(args)
  if not G or not G.STAGE or not G.STAGES or G.STAGE ~= G.STAGES.MAIN_MENU
      or not G.STATE or not G.STATES or G.STATE ~= G.STATES.MENU then
    return err("WRONG_PHASE", "Continue game is only available from the main menu")
  end
  if not G.FUNCS or type(G.FUNCS.can_continue) ~= "function"
      or type(G.FUNCS.start_run) ~= "function" then
    return err("CANNOT_USE_NOW", "Continue game action is not ready")
  end

  local profile = G.SETTINGS and G.SETTINGS.profile
  if profile == nil or not love.filesystem.getInfo(tostring(profile) .. "/save.jkr") then
    return err("CANNOT_USE_NOW", "No saved game is available")
  end

  local can_continue = G.FUNCS.can_continue({ config = { func = true } })
  if not can_continue or not G.SAVED_GAME then
    return err("CANNOT_USE_NOW", "No valid saved game is available")
  end

  G.FUNCS.start_run(nil, { savetext = G.SAVED_GAME })
  return phase_settle(RUN_PHASES, { continued = true })
end
 
handlers.new_game = function(args)
  if not G or not G.GAME then
    return err("GAME_NOT_RUNNING", "Game not ready")
  end
  if not G.FUNCS or type(G.FUNCS.start_setup_run) ~= "function" then
    return err("CANNOT_USE_NOW", "New game action is not ready")
  end

  local challenge = args.challenge
  local deck = args.deck
  local stake = args.stake
  local seed = args.seed

  if challenge then
    local challenge_obj = SMODS.Challenges[challenge]
    if not challenge_obj then
      return err("INVALID_TARGET", "Unknown challenge: " .. tostring(challenge))
    end
    if not (G.PROFILES[G.SETTINGS.profile].all_unlocked or challenge_obj:unlocked()) then
      return err("LOCKED", "Challenge not unlocked: " .. tostring(challenge))
    end
  else
    local deck_center = G.P_CENTERS[deck]
    if not deck_center or deck_center.set ~= 'Back' or deck_center.omit then
      return err("INVALID_TARGET", "Unknown deck: " .. tostring(deck))
    end
    if not deck_center.unlocked and not G.PROFILES[G.SETTINGS.profile].all_unlocked then
      return err("LOCKED", "Deck not unlocked: " .. tostring(deck))
    end
    if not SMODS.stake_is_unlocked(SMODS.stake_from_index(stake), deck) then
      return err("LOCKED", "Stake not unlocked for this deck: " .. tostring(stake))
    end
  end

  -- start_setup_run resets the win streak and persists settings itself.
  G.SETTINGS.current_setup = 'New Run'
  G.GAME.viewed_back = nil
  G.run_setup_seed = nil
  G.challenge_tab = nil
  G.forced_seed, G.setup_seed = nil, nil
  G.forced_stake = nil

  if challenge then
    G.forced_stake = 1
    G.challenge_tab = SMODS.Challenges[challenge]
  else
    G.GAME.viewed_back = Back(G.P_CENTERS[deck])
    G.forced_stake = stake
    if seed then G.forced_seed = seed end
  end

  G.FUNCS.start_setup_run()
  G.forced_stake = nil
  G.challenge_tab = nil
  G.forced_seed = nil

  return phase_settle({ "BLIND_SELECT" }, { started = true })
end

handlers.buy_booster = function(args)
  local phase_err = require_shop_phase('balatro_buy_booster')
  if phase_err then return phase_err end

  local card_id = args.card_id

  local card = find_card_in(G.shop_booster, card_id)
  if not card then
    return err("INVALID_TARGET", "Booster not found in shop: " .. tostring(card_id))
  end

  local cost = card.cost or 0
  local funds_err = check_funds(cost)
  if funds_err then return funds_err end

  G.FUNCS.use_card({ config = { ref_table = card } })

  return phase_settle(
    PACK_TARGETS,
    { cost = cost, pack = card.ability and card.ability.name }
  )
end

handlers.select_booster_card = function(args)
  local phase_err = check_phase(PACK_TARGETS)
  if phase_err then return phase_err end

  local card_id = args.card_id

  local picks_remaining = G.GAME.pack_choices
  if picks_remaining <= 0 then
    return err("PACK_LIMIT_REACHED", "All picks from booster pack already used")
  end

  local card = find_card_in_pack(card_id)
  if not card then
    return err("INVALID_TARGET", "Card not found in pack: " .. tostring(card_id))
  end

  local button, created, previous = game_controls.ensure_card_action_button(card, 'use_card')
  if not button then
    game_controls.remove_created_card_action_button(card, created, previous)
    return err('CANNOT_USE_NOW', 'This card has no pack selection control')
  end

  local previous_highlights
  local consumes = card.ability and card.ability.consumeable
  local takes_card = card.selectable_from_pack and card:selectable_from_pack(pack_center())
  if consumes and not takes_card then
    local target_err, saved_selection = prepare_consumable_targets(card, args)
    if target_err then
      game_controls.remove_created_card_action_button(card, created, previous)
      return target_err
    end
    previous_highlights = saved_selection
  elseif args.targets and #args.targets > 0 then
    game_controls.remove_created_card_action_button(card, created, previous)
    return err('INVALID_TARGET', 'This pack choice takes a card without using hand targets')
  end

  if not game_controls.action_button_is_enabled(button, 'use_card') then
    if previous_highlights then replace_highlights(previous_highlights) end
    game_controls.remove_created_card_action_button(card, created, previous)
    return err('CANNOT_USE_NOW', 'The game refused this pack choice')
  end

  button:click()
  if created then card.highlighted = previous end

  return anim_settle({})
end

handlers.skip_booster = function(args)
  local phase_err = check_phase(PACK_TARGETS)
  if phase_err then return phase_err end

  G.FUNCS.skip_booster()

  return anim_settle({ skipped_booster = true })
end

handlers.reorder_jokers = function(args)
  local phase_err = check_phase({ "SELECTING_HAND", "SHOP" })
  if phase_err then return phase_err end

  local requested_ids = args.card_ids
  card_ids.sync(G.jokers)

  local current_count = #G.jokers.cards
  if #requested_ids ~= current_count then
    return err("INVALID_TARGET", "card_ids count (" .. #requested_ids .. ") does not match joker count (" .. current_count .. ")")
  end

  local id_to_card = {}
  for _, card in ipairs(G.jokers.cards) do
    local key = tostring(card_ids.public(G.jokers, card))
    id_to_card[key] = card
  end

  local seen = {}
  for _, cid in ipairs(requested_ids) do
    local key = tostring(cid)
    if not id_to_card[key] then
      return err("INVALID_TARGET", "Joker ID not found: " .. tostring(cid))
    end
    if seen[key] then
      return err("INVALID_TARGET", "Duplicate joker ID in reorder: " .. tostring(cid))
    end
    seen[key] = true
  end

  local new_order = {}
  for _, cid in ipairs(requested_ids) do
    new_order[#new_order + 1] = id_to_card[tostring(cid)]
  end
  G.jokers.cards = new_order
  card_ids.sync(G.jokers)

  G.jokers:set_ranks()

  return ok()
end

function handlers.configure(ids, eval, events, controls, version)
  card_ids = ids
  round_eval = eval
  game_events = events
  game_controls = controls
  mod_version = version
end

return handlers
