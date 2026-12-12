-- PSXForge emulator test driver for PCSX-Redux (loaded with -dofile).
-- Expects globals set with -exec beforehand:
--   OUT  = output prefix (path + name start)
--   PLAN = { {frame, action, arg}, ... }
--     actions: "down"/"up" <button name> (PCSX.CONSTS.PAD.BUTTON: START, CROSS, LEFT, ...),
--              "vram" <name> (dumps the whole 1024x512 VRAM), "quit"
local frame = 0
local pad = PCSX.SIO0.slots[1].pads[1]
local B = PCSX.CONSTS.PAD.BUTTON
local function vram(name)
  local v = PCSX.GPU.getVRAM()
  local f = io.open(OUT .. name .. ".vram", "wb")
  f:write(tostring(v)); f:close()
  print("emutest: vram " .. name)
end
EmutestListener = PCSX.Events.createEventListener("GPU::Vsync", function()
  frame = frame + 1
  for _, p in ipairs(PLAN) do
    if p[1] == frame then
      if p[2] == "vram" then vram(p[3])
      elseif p[2] == "down" then pad.setOverride(B[p[3]])
      elseif p[2] == "up" then pad.clearOverride(B[p[3]])
      elseif p[2] == "quit" then PCSX.quit(0) end
    end
  end
end)
