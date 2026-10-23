-- Previewer: images and video thumbnails scaled up to fill the preview pane.
-- Yazi itself only ever shrinks images, so small ones stay small even in a
-- maximized pane. Loading, video seeking and preloading defer to the built-in
-- image/video previewers; only the final picture is upscaled (lanczos, cached
-- per pane size next to yazi's own cache file).
local M = {}

local function is_video(job) return (job.mime or ""):find("^video/") ~= nil end
local function base(job) return require(is_video(job) and "video" or "image") end

-- Pane size in pixels, capped at [preview] max_width/max_height; nil when the
-- terminal does not report its cell size.
local function box(area)
	local cw, ch = rt.term.cell_size()
	if not cw then
		return
	end
	return math.min(math.floor(area.w * cw), rt.preview.max_width),
		math.min(math.floor(area.h * ch), rt.preview.max_height)
end

-- SRC upscaled to fit W x H, or SRC itself if it already reaches either edge.
local function fill(src, cache, w, h)
	local info = ya.image_info(src)
	if not info or info.w >= w or info.h >= h then
		return src
	end

	local out = Url(string.format("%s-fill%dx%d", tostring(cache), w, h))
	if fs.cha(out) then
		return out
	end

	-- stylua: ignore
	local output = Command("ffmpeg"):arg({
		"-v", "error", "-i", tostring(src), "-frames:v", 1,
		"-vf", string.format("scale=%d:%d:force_original_aspect_ratio=decrease:flags=lanczos", w, h),
		"-f", "image2", "-c:v", "png", "-y", tostring(out),
	}):output()
	return output and output.status.success and out or src
end

function M:peek(job)
	local start, cache = os.clock(), ya.file_cache(job)
	local src
	if is_video(job) then
		local ok, err = require("video"):preload(job)
		if not cache or not ok or err then
			return ya.preview_widget(job, err)
		end
		src = cache
	else
		src = (cache and fs.cha(cache)) and cache or job.file.url
	end

	local w, h = box(job.area)
	if w and cache then
		src = fill(src, cache, w, h)
	end

	ya.sleep(math.max(0, rt.preview.image_delay / 1000 + start - os.clock()))
	local _, err = ya.image_show(src, job.area)
	ya.preview_widget(job, err)
end

function M:seek(job) base(job):seek(job) end

function M:preload(job) return base(job):preload(job) end

return M
