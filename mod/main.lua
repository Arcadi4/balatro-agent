local mod = SMODS.current_mod
local mod_path = mod.path

local function load_module(name)
  return assert(load(
    NFS.read(mod_path .. 'src/' .. name .. '.lua'),
    ('=[SMODS %s "src/%s.lua"]'):format(mod.id, name)
  ))()
end

SMODS.current_mod.description_loc_vars = function()
  return {
    background_colour = G.C.CLEAR,
    text_colour = G.C.WHITE,
  }
end

local bridge_commands = load_module('commands')
local game_events = load_module('game_events')
local socket_module = jit.os == 'Windows' and 'socket_server_windows' or 'socket_server'
local card_ids = load_module('card_ids')
local round_eval = load_module('round_eval')
local actions = load_module('actions')
local state = load_module('state')
local game_controls = load_module('game_controls')
local instance = load_module('instance')
game_controls.configure(card_ids, state.decision_surface)
actions.configure(card_ids, round_eval, game_events, game_controls, mod.version)
state.configure(card_ids, game_controls, round_eval)
local bridge_active = bridge_commands.init({
  actions = actions,
  game_events = game_events,
  state = state,
  game_controls = game_controls,
  jsonrpc = load_module('jsonrpc'),
  socket = load_module(socket_module),
  socket_codec = load_module('socket_codec'),
  instance = instance,
})

local _original_love_update = love.update

function love.update(dt)
  if _original_love_update then
    _original_love_update(dt)
  end
  card_ids.update()

  local commands_ok, commands_err = pcall(bridge_commands.update)
  if not commands_ok then
    sendDebugMessage('MCP: Command bridge update failed: ' .. tostring(commands_err), mod.id)
  end
end

local _original_love_quit = love.quit

function love.quit()
  bridge_commands.shutdown()
  if _original_love_quit then
    return _original_love_quit()
  end
end

sendDebugMessage(
  'Loaded Balatro MCP Dev Mod (bridge ' .. (bridge_active and 'active' or 'unavailable') .. ')',
  mod.id
)
