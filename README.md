# SaveKit – Social Media Downloader

Chrome extension that adds a **download button next to Share** on Instagram posts, reels, carousels and stories, and on Facebook posts, videos, reels and photos. On X (Twitter) it makes the Share menu's **Download video** work without Premium. On Reddit, video posts get a **Download** button next to Share that saves the video with its sound. On YouTube it adds a **Download** button with a **trimmer**: the whole video downloads directly (a small helper runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) for you), and parts of up to 10 minutes are cut on [clipscutter.com](https://www.clipscutter.com), which SaveKit fills in and starts for you. No copy-pasting links or page source into a third-party site.

For saving things for your own use. Respect the creators' rights and each site's terms.

## Install

SaveKit isn't on the Chrome Web Store. You install it from this page:

1. Open the [latest release](https://github.com/hawanx/SaveKit-Social-Media-Downloader/releases/latest) and download **Source code (zip)**
2. Extract it to a folder you'll keep. Chrome runs the extension from that folder, so don't delete or move it later
3. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`)
4. Turn on **Developer mode** (top right)
5. Click **Load unpacked** and select the extracted folder (the one with `manifest.json`)
6. Refresh any open Instagram, Facebook, X, Reddit and YouTube tabs
7. For downloading whole YouTube videos: the one-time helper setup under [YouTube](#youtube). Parts of up to 10 minutes work without it

**Updating:** download the new release and copy its files over the old folder (same place), then click **↻** on SaveKit in `chrome://extensions`. Keeping the same folder means the YouTube helper keeps working without running `install.bat` again.

The manifest has a fixed `key`, so the extension id is always `phenacomlajbojngchoaieieefdjinpp`; the helper only accepts that id. If you loaded SaveKit before the key was added, **Remove** it and **Load unpacked** again so it gets that id.

## Use

- **Single photo / video / reel**: click the download arrow and it saves immediately.
- **Private accounts**: Instagram hides the Share button on their posts, so the arrow sits right after Comment instead.
- **Carousel**: click the arrow and a picker opens. Tap any tile to save that one, or **Download all**.
- **Stories & highlights**: the arrow sits next to the story's Share icon. Click it to save the story on screen. **Shift+click** opens a picker with all of that person's stories. If the extension can't tell which story is showing, it opens the picker instead of guessing.
- **Fallback**: on any `/p/…`, `/reel/…` or `/stories/…` page, clicking the extension's toolbar icon downloads that post (all items) or the story on screen.

Files go straight into your Downloads folder (no per-site folders):
- posts and reels: `<username>_<shortcode>[_n].<ext>`
- stories: `<username>_story_<id>.<ext>`
- highlights: `<username>_highlight_<id>.<ext>`

### Facebook

- **Feed posts, video posts, the photo viewer**: the arrow sits right after Share. **Reel/video viewer** (Like · Comment · Share in a column): the arrow sits at the top of the column, above Like. Click it to save the video or photo. Videos download in HD when Facebook has an HD file, otherwise SD. You don't need to open the video first.
- **Alt+click** the arrow: copies a debug report (what the extension sees on that post). Paste it into an issue/chat when something doesn't work.
- **Posts with several photos/videos**: a picker opens with all of them, including the ones hidden behind the "+3" tile. Tap one, or **Download all**.
- **Shift+click** always opens the picker.
- **Posts without a Share button** (e.g. friends-only): the arrow goes after Comment.
- **Fallback**: if the extension can't find the Share button (for example in a non-English Facebook), a small arrow appears in the top-right corner of the video, or of the photo in the photo viewer.
- **Toolbar icon**: on a `/photo/…`, `/reel/…`, `/watch/?v=…` or `/…/videos/…` page, clicking the extension's icon downloads that photo or video.

Files go straight into Downloads as `<page or person>_<media id>.<ext>`.

### X (Twitter)

- **Share (⤴) → Download video**: normally a Premium feature. With the extension it downloads the video in the best quality (highest-bitrate mp4) and the Premium popup never opens.
- **Photo / GIF posts**: the Share menu gets an extra **Download image(s)** / **Download media** item.
- **Several photos/videos in one post**: a picker opens. Tap one, or **Download all**.
- **Reposts** save the original post's media. A post with no media of its own that **quotes** a post with media saves the quoted media.
- **Toolbar icon**: on a `/status/…` page, downloads that post's media.

Files go straight into Downloads as `<username>_<post id>[_n].<ext>`.

### Reddit

- **Video posts** (in the feed and on the post's page): a **Download** button sits right after Share. Click it and the button counts up (`0%` … `99%`) while the video downloads, then the video saves with its sound. Videos without sound (GIF-style) save as they are.
- If it fails, the button shows **Failed** for a few seconds (hover it for the reason) and a message pops up.
- Only videos hosted on Reddit (`v.redd.it`) get the button. Image and gallery posts, and links to other sites (YouTube, Imgur, …), don't.
- **Toolbar icon**: on a post's page (`/r/…/comments/…`), downloads that post's video.

Files go straight into Downloads as `<post title>.mp4` (the first 80 characters of the title; `reddit_<video id>.mp4` for a post without one).

### YouTube

YouTube blocks plain downloads of its streams, so SaveKit hands the work to tools that keep up with it:

- **Whole video**: **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** on your computer, started by a small helper (`native-host/`). Nothing plays and nothing is recorded. Speed is your connection's: a 147 s 1080p video downloaded in about 11 s in testing.
- **A part (up to 10 minutes)**: **[clipscutter.com](https://www.clipscutter.com)** cuts it on its server. SaveKit opens its page, fills in your times and format, starts the clip and downloads it when it's ready. This needs no setup. clipscutter's free plan allows parts of up to 10 minutes and a few clips a day, and qualities above 360p (marked 💎 there) are for its paid plan; SaveKit picks the best free one.

Without the helper, a whole video of up to 10 minutes also goes through clipscutter.

**One-time helper setup (Windows), for whole videos:**

1. Install yt-dlp, ffmpeg and Node.js if you don't have them (PowerShell):

   ```powershell
   winget install yt-dlp.yt-dlp; winget install Gyan.FFmpeg; winget install OpenJS.NodeJS.LTS
   ```

   Node does two jobs: it runs the helper, and current yt-dlp uses it as the JavaScript runtime YouTube now requires (`--js-runtimes node`).
2. Double-click **`native-host\install.bat`**. It finds the three programs and registers the helper for Chrome, Edge and Brave. It only writes to your user registry, so no admin is needed. `uninstall.bat` removes the registration.
3. Reload SaveKit in `chrome://extensions` and refresh YouTube.

Keep yt-dlp up to date. YouTube changes often, and an old yt-dlp is the usual reason a download fails:

```powershell
winget upgrade yt-dlp.yt-dlp
```

**Use:**

- A **Download** button sits next to Share under the video. On **Shorts** it's a round **Download** button right after Share in the column beside the Short; the panel opens next to it. Either one opens a trimmer:
  - drag the two handles on the timeline (the video jumps to that frame so you can see where you are), or type the times (`1:15`, `1:02:05.5`), or press **Now** to use the current playback time;
  - **Whole video** resets to the full length;
  - **Video (MP4)**, **Audio (M4A)** or **Audio (MP3)**;
  - quality: **Best**, or the highest resolution to allow (the list shows the resolutions this video has). H.264 + AAC is preferred so the MP4 plays everywhere;
  - **Preview** plays the selected part once.
  - A line under the options says what **Download** will do. A part longer than 10 minutes shows **Can't trim more than 10 minutes** in red and Download stays off until you make it shorter.
- **Whole video** → **Download**: the panel closes and the video downloads in the background, so you can keep watching or browsing. The Download button next to Share shows how far it is (`Download 45%`), and so does a badge on SaveKit's toolbar icon (`2↓` when two are running). When it's done, a message says **Saved ✓ \<name\>** and the badge shows ✓. Open the panel again on that video to see the speed and time left, **Cancel** it, or (once it's done) **Show in folder**. Several videos can download at once. The file goes straight into Downloads as `<video title>.mp4`; a cancelled download leaves no partial files behind.
- **A part** → **Download** opens clipscutter.com in a new tab. Leave it open: SaveKit chooses the format and quality, types the start and end, clicks **Create**, and clicks the clip's **Download** once it's cut. The file lands in Downloads with clipscutter's name. If a step can't be done (for example clipscutter changed its page), a message on that page says what's left to do by hand.

## How it works

Sites like fastdl/indown send your link to **their server** (fastdl POSTs `{target_url}` to `api-wh.fastdl.app/api/convert`). That server scrapes Instagram and hands back CDN links.

This extension skips the middleman, because it already runs inside instagram.com with your login:

1. The shortcode in the URL (`/p/Df_6S6wNZOI/`) is just the numeric media id written in base64 (`A-Z a-z 0-9 - _`). Decoding it gives `4035200177881322376`.
2. `GET /api/v1/media/<id>/info/` with header `X-IG-App-ID: 936619743392459` is the same call instagram.com makes. It returns `video_versions` / `image_versions2` / `carousel_media` with full-resolution CDN URLs.
3. The background worker saves the highest-resolution URL with `chrome.downloads`.

**Stories** don't have a shortcode, and the URL often has no story id (`/stories/chitraaraj/`). Instagram has also retired the username → user-id lookup (`web_profile_info` now returns 404). So stories are resolved in this order:

1. **What Instagram already loaded.** `src/page-hook.js` runs inside Instagram's own page and keeps a copy of the story data the viewer receives, from its GraphQL/XHR responses and from the server-rendered `<script type="application/json">` data. This needs no extra requests and doesn't depend on any lookup endpoint.
2. **Story id in the URL** (`/stories/<user>/<id>/`): `GET /api/v1/media/<id>/info/`, the same endpoint posts use.
3. **Last resort**: `web_profile_info` → `feed/reels_media`.

The story on screen is matched against the list, in this order: the story id in the URL, then the header timestamp (`<time datetime>` = the story's `taken_at`), then the image/video file name on screen. The screen is read the moment you click, so auto-advancing doesn't change which story you get.

Because it uses your session, posts and stories from **private accounts you follow** work too.

### Facebook

For private videos, fdownloader ("Download private video") has you open the video page's **source** (`view-source:`), copy all of it, and paste it into their form. That HTML contains the video's direct CDN links as JSON (`browser_native_hd_url` / `browser_native_sd_url`), and their server pulls them out.

This extension already runs inside facebook.com with your login, so it reads the same data without the copy-paste:

1. **`src/fb-hook.js`** runs inside Facebook's own page. It keeps a read-only index of the media Facebook loads, from two sources: the `<script type="application/json">` blocks in the page HTML (the "page source" above) and Facebook's GraphQL responses as you scroll. For videos it reads `browser_native_hd_url` / `browser_native_sd_url` (older: `playable_url_quality_hd` / `playable_url`, `progressive_urls`). For photos it reads the largest `image` / `viewer_image` on each `Photo`. For multi-photo posts it reads `all_subattachments`.
2. **Which media is in this post?** Photos: their `/photo/?fbid=<id>` links. On a photo/reel/video page, the URL names it. Videos in a feed are tried in this order:
   - the player's React props and hook state (`videoFBID` / `videoId`, Relay data, permalink props);
   - an indexed video with the same length as the `<video>` element;
   - the video files the player has been downloading (`video*.fbcdn.net`; their `efg` parameter names the video);
   - the post's own link. Facebook leaves the timestamp link as `href="#"` until you hover it, so the extension reads the link's React props and hovers it for a moment. A video link gives the id; a post link gets fetched (step 3) and its video is matched by length.
3. **Not in the index?** The extension fetches that photo, video or post page's HTML with your login (the same page source fdownloader asks for), indexes it, and looks again. You don't have to open the video yourself.
4. The background worker saves the file with `chrome.downloads`.

Some Facebook videos only exist as **separate video and audio tracks** (DASH). There's no single file to save, so the extension saves both (`…_video.mp4` + `…_audio.mp4`). Merging them would take ffmpeg; fdownloader's "render" option does this on their server.

### X (Twitter)

X's "Download video" is only a Premium gate: the files themselves are already in the data the page loads.

1. **`src/x-hook.js`** runs inside x.com and keeps a read-only index of every post X's GraphQL API returns (`HomeTimeline`, `TweetDetail`, `UserTweets`, …). For each post id it reads `legacy.extended_entities.media`: photos from `media_url_https` (saved at `?name=orig`), videos and GIFs from `video_info.variants` (the highest-bitrate `video/mp4`). It also follows reposts, quoted posts and video cards (`unified_card`).
2. **`src/x-content.js`** remembers which post's Share button you pressed. A window-level capture listener takes the clicks on "Download video" before X's own handler sees them, so X never opens its Premium popup. Then it looks the post up in the index.
3. **Not in the index?** The background worker asks X's public embed API (`cdn.syndication.twimg.com/tweet-result`, the one embedded posts on other sites use). This needs the one host permission in the manifest, because that API doesn't allow x.com pages to read it.

### Reddit

Reddit plays its own videos (`v.redd.it`) as DASH: a manifest plus separate video and audio files, with no single MP4 that has sound. Downloader sites merge the two on their server with ffmpeg. SaveKit does the merge inside the tab:

1. **`src/reddit-content.js`** finds video posts: a `<shreddit-post>` whose `content-href`, or whose player's `src`, is a `v.redd.it/<id>` link. It adds the button right after the post's Share button. Share can sit inside Reddit's shadow DOM, so the button copies its styles in there.
2. It fetches `v.redd.it/<id>/DASHPlaylist.mpd`, picks the highest-bandwidth video and audio `Representation`, and downloads both files straight from `v.redd.it`. `v.redd.it` lets reddit.com pages read them, so this needs no extra permission.
3. **`src/reddit-mux.js`** joins the two fragmented MP4s into one without re-encoding. The audio `trak` goes into the video's `moov` with a new track id, and both files' `moof`+`mdat` fragments are written in time order. It takes milliseconds and needs no ffmpeg.
4. The joined file only exists in the tab, so it's saved with a normal browser download (`<a download>` on a Blob). It lands in Downloads like the others.

### YouTube

YouTube streams video and audio separately, through signed links that need proof-of-origin tokens. Asked from outside YouTube's own player, its servers hand out the first few MB of a stream and then answer 403. Getting past that means working around YouTube's anti-bot checks, so SaveKit doesn't download from YouTube itself: whole videos go to yt-dlp, which keeps up with those changes, and parts go to clipscutter.com, which cuts them on its server.

1. **`src/yt-content.js`** adds the button and the trimmer, and decides what **Download** does:
   - whole video and the helper answers → `{ video id, kind, max height }` to the background worker, and the panel closes (steps 2–4);
   - a part of up to 10 minutes (or, without the helper, a whole video of up to 10 minutes) → `{ video id, start, end, kind, max height }` to the background worker, which opens `https://www.clipscutter.com/cutter/<video id>` in a new tab next to YouTube and keeps the pick for that tab (step 5);
   - anything longer → the red note, nothing is sent.
2. **`src/background.js`** opens a [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) port to the helper `com.savekit.ytdlp` for each download (a separate helper process each, so several can run; an open native port also keeps the service worker alive). It sends the progress to the toolbar badge, to the tab that started the download (its button's percentage, the "Saved ✓" message) and to any panel opened on that video.
3. **`native-host/savekit-host.js`** (Node) checks the job, runs yt-dlp without a shell (plain argument lists, so a title or id can't inject commands), and sends back progress, the finished file's path, or the error. yt-dlp options: `-S "res:H,vcodec:h264,acodec:aac"` + `--merge-output-format mp4` (best stream up to height H, H.264/AAC first), `-N 4` (parallel connections), `--js-runtimes node` (YouTube's JS challenge). The helper can also cut parts with ffmpeg; the panel doesn't use that any more.
4. **`native-host/install.js`** writes `config.json` (paths of node / yt-dlp / ffmpeg), the launcher `savekit-host.bat` and the host manifest `com.savekit.ytdlp.json`. The host manifest's `allowed_origins` names only SaveKit's id. The registry entries are under `HKCU\Software\{Google\Chrome, Microsoft\Edge, BraveSoftware\Brave-Browser}\NativeMessagingHosts`.
5. **`src/cc-content.js`** runs on clipscutter's cutter pages and asks the background worker for that tab's pick. Only a tab SaveKit opened has one, and it's handed out once, so a tab you open yourself, or a reload, is left alone. (The pick isn't put in the URL: a `#hash` there makes the page treat Trim Now as a hash change, and the video never loads.) It does on the page what you'd do by hand:
   - opened by link, the cutter page doesn't load the video by itself, so it pastes the video's link into the page's box and presses **Trim Now**;
   - picks the format (MP4 / M4A / MP3) in clipscutter's dropdown, then the highest quality up to your pick that isn't marked 💎;
   - waits for the page's own default selection to settle, then types the times into its time boxes (hours, minutes, seconds, tenths) and checks they stuck;
   - clicks **Create**, waits for the new clip in the list to finish, and clicks its **Download**.

   It never calls clipscutter's API directly: the page makes its own requests, with its own captcha when clipscutter turns that on, as it would for you. (clipscutter's official developer API is paid per clip with a private key, which can't ship inside a public extension.) Tested live on 2026-12-01: an 8 s part and a 20 s part of a 10-minute video were cut and downloaded in about 20 s each. On the free plan the best quality was 360p.
6. **`src/yt-hook.js`** runs in YouTube's page world and reads the player API (`getAvailableQualityData`, `getVideoData`). It's used for the quality list and the title.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest. Permissions: `downloads`, `nativeMessaging` (the YouTube helper), host access to X's embed API (`cdn.syndication.twimg.com`) only. Fixed `key` → fixed extension id |
| `src/common.js` | Shared by all sites: button, toast, picker, download call |
| `src/content.js` | Instagram: injects buttons, resolves the post/story, calls the IG API |
| `src/page-hook.js` | Runs in Instagram's page world; read-only index of story data Instagram loads |
| `src/fb-content.js` | Facebook: injects buttons, works out the post's photos/videos, page-source fallback |
| `src/fb-hook.js` | Runs in Facebook's page world; read-only index of photo/video links Facebook loads, reads `<video>` React props |
| `src/x-content.js` | X: takes over Share → Download video, adds a download item to photo posts' Share menu |
| `src/x-hook.js` | Runs in X's page world; read-only index of post media from X's GraphQL responses |
| `src/reddit-content.js` | Reddit: Download button next to Share on video posts, fetches the video and audio tracks from v.redd.it |
| `src/reddit-mux.js` | Reddit: joins v.redd.it's separate video and audio tracks into one MP4 (no re-encoding) |
| `src/yt-content.js` | YouTube: Download button, trimmer panel, progress; sends whole videos to the helper and parts to clipscutter |
| `src/cc-content.js` | clipscutter.com: fills in the part SaveKit sent (format, quality, times), clicks Create, then the clip's Download |
| `native-host/savekit-host.js` | The helper (Node): runs yt-dlp for whole YouTube videos |
| `native-host/install.bat` / `install.js` | Registers the helper for Chrome, Edge, Brave (writes `config.json`, `savekit-host.bat`, `com.savekit.ytdlp.json`, which are generated per computer) |
| `native-host/uninstall.bat` | Removes the helper registration |
| `src/yt-hook.js` | Runs in YouTube's page world; player quality list and title |
| `src/yt.css` | YouTube button and trimmer styles (uses YouTube's theme colours) |
| `src/content.css` | Button, picker and toast styles (all sites) |
| `src/background.js` | Performs downloads, X embed-API fallback, toolbar-icon fallback |

## Troubleshooting

- **No button showing**: refresh the tab. If Instagram changed its markup, use the toolbar icon on the post page and open an issue/fix the selectors in `scan()` / `injectAfterShare()`.
- **"Instagram refused the request"**: log in again. If it says rate-limited, wait a minute.
- **A save dialog pops up for every file**: turn off *Settings → Downloads → Ask where to save each file*.
- **"SaveKit was updated"**: you reloaded the extension; refresh the Instagram tab.
- **Story picker opens instead of downloading**: the extension couldn't tell which story is on screen. Tap the right thumbnail.
- **"Couldn't load @user's stories … Refresh the page"**: the tab was open before the extension was (re)loaded, so `page-hook.js` isn't running in it yet. Refresh and open the story again.
- **Photo story with music saved without sound**: Instagram may store the photo and the song separately, in which case the API only gives back the photo.
- **Facebook: no arrow next to Share** (only the corner arrow on the video): the Share button is matched by its English `aria-label` (`Share`, `Send this to friends or post it on your profile.`), and it must sit in a row with a Like button. Alt+click the corner arrow and send the report; its `labelled` list shows what Facebook calls the buttons. Other languages: add the labels to `SHARE_RE` / `COMMENT_RE` / `LIKE_RE` in `src/fb-content.js`.
- **Facebook: "Couldn't get this video's download link"**: Alt+click the arrow and send the report. Its `hook.tree` and `hook.probe` show where the video id was looked for, and `hook.index` shows whether Facebook's data was captured.
- **X: the Premium popup still opens**: X changed how its menu reacts to clicks. The item is matched by its text (`Download video`, English UI); check `DOWNLOAD_ITEM` in `src/x-content.js`.
- **X: "Couldn't find a video or photo in this post"**: refresh the tab (the hook only sees posts loaded after it started), then try again. Posts from private accounts can't use the embed-API fallback.
- **YouTube: no Download button**: it's matched next to the Share button (English label `Share`). Otherwise it goes at the end of the button row. Refresh the page if it's missing.
- **YouTube: "SaveKit was updated. Refresh the page"**: the tab was open before SaveKit was (re)loaded. Refresh it.
- **YouTube: a whole video says the helper "isn't set up on this computer" although you ran install.bat**: refresh the YouTube tab first. Then check SaveKit's id is `phenacomlajbojngchoaieieefdjinpp` (see `chrome://extensions`); if it isn't, Remove SaveKit and Load unpacked again. If you moved the SaveKit folder, or yt-dlp isn't installed, run `install.bat` again.
- **YouTube: "The following content is not available on this app", `HTTP Error 403`, or "Sign in to confirm you're not a bot"**: yt-dlp is out of date. Run `winget upgrade yt-dlp.yt-dlp`.
- **YouTube parts: clipscutter opened but nothing was filled in**: clipscutter may have changed its page; the message on that page says which step failed. Set the times there yourself and click **Create**.
- **YouTube parts: "You have reached the free usage limit"** (on clipscutter): its free plan allows a few clips a day. Try again later.
- **YouTube parts: the clip isn't in the quality you picked**: higher qualities are for clipscutter's paid plan (💎), so SaveKit took the best free one.
- **Facebook: got two files, `_video` and `_audio`**: that video only exists as separate tracks (see *How it works*).
- **Reddit: no Download button**: only posts with a Reddit-hosted video get one, and only on the current Reddit design (`www.reddit.com`, not `old.reddit.com`). The button goes right after Share, matched by its `shreddit-post-share-button` element or a button labelled `Share`. Refresh the tab if it's missing.
