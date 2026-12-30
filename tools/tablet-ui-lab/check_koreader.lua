-- Optional smoke test for the four-page example in KOReader's Linux emulator.
-- Run only in the disposable offline container in docs/tablet-ui-extensions.md.
assert(os.getenv("SDL_VIDEODRIVER") == "dummy" and os.getenv("KO_HOME") == "/tmp/home")
assert(io.open("/.dockerenv", "r")):close()
require("setupkoenv")
G_defaults = require("luadefaults"):open()
G_reader_settings = require("luasettings"):open("/tmp/home/reader.lua")
G_reader_settings:saveSetting("plugins_disabled", { coverbrowser = true })
local device = require("device")
assert(device.model == "Emulator")
require("document/canvascontext"):init(device)
local ui = require("ui/uimanager")
local Event = require("ui/event")
local document = assert(require("document/documentregistry"):openDocument("/tmp/meeting.pdf"))
local reader = require("apps/reader/readerui"):new{
    dimen = device.screen:getSize(),
    document = document,
}
ui:show(reader)
reader:handleEvent(Event:new("SetScrollMode", false))
reader:handleEvent(Event:new("SetZoomMode", "page"))
assert(document.provider == "mupdf" and document:getPageCount() == 4)

for page = 1, 4 do
    assert(#document:getPageLinks(page) == 3)
    for tab = 1, 4 do
        reader.paging:onGotoPage(page)
        ui:forceRePaint()
        -- Use the drawn page, including any letterboxing. Do not take the
        -- expected hit positions from the annotations being tested.
        local box = reader.view:getScreenPageArea(page)
        local function point(dx)
            local x = 54 + 129 * (tab - 1) + 52.5 + dx
            return {pos = {x = box.x + box.w * x / 600, y = box.y + box.h * 99 / 800}}
        end
        for _, dx in ipairs({-51, 0, 51}) do
            local hit = reader.link:getLinkFromGes(point(dx))
            if tab == page then
                assert(not hit, "active tab must be inert")
            else
                assert(hit and hit.link.page == tab - 1, "wrong or missing target")
            end
        end
        if page ~= tab then
            assert(reader.link:onTap(nil, point(0)))
            -- Finish the viewer's delayed link highlight and navigation.
            ui:shiftScheduledTasksBy(-1000000)
            ui:setInputTimeout(0)
            ui:handleInput()
            assert(reader.paging.current_page == tab)
        end
    end
end
print("12 jumps and 32 edge checks passed", device.screen:getWidth(), device.screen:getHeight())
reader:onClose()
