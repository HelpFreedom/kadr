# Kadr

**A GPU-accelerated multitrack video editor with Codex and Claude Code built in.**

[Русский](README.md) · [Getting started](#getting-started) · [Feature guide (RU)](FEATURES.md) · [Video](https://www.youtube.com/watch?v=1RKRtRgzE24) · [Support Kadr](https://boosty.to/triangle_black/)

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL_3.0-blue.svg)](LICENSE)

<p>
  <a href="https://www.youtube.com/@Black_Triangle"><img src=".github/channels/youtube.svg" alt="YouTube · Black Triangle" width="132" height="36"></a>
  <a href="https://t.me/black_triangle_tg"><img src=".github/channels/telegram.svg" alt="Telegram · Black Triangle" width="132" height="36"></a>
  <a href="https://max.ru/black_triangle_tg"><img src=".github/channels/max.svg" alt="MAX · Black Triangle" width="132" height="36"></a>
  <a href="https://vkvideo.ru/@club236684424"><img src=".github/channels/vk-video-en.svg" alt="VK Video · Black Triangle" width="132" height="36"></a>
</p>

You and your assistant work on the same timeline. Select a range, open
the AI panel and ask for animated captions. Watch the result in the preview,
then adjust the timing, styling and position by hand. You can also edit
without connecting an assistant.

![Kadr demo](demo.gif)

## What's new in [0.9.0](https://github.com/HelpFreedom/kadr/releases/tag/v0.9.0)

- **Saving.** Kadr prompts you to save edits before closing or switching projects. Save As copies fragment sources and `kadr-lib` into the new folder. Video and audio still use their original paths.
- **Export.** Kadr replaces the destination only after the new file is complete. Cancel before that point and the previous version stays on disk.
- **Editing and audio.** Deleting a range leaves a gap and skips locked tracks. Beat and envelope analysis now run in a background worker.
- **Scripting.** `kadr_state` now sends pages and moves repeated clip settings into `clipDefaults`. [How to read a response](#mcp-090).

## Highlights

- 🎬 **Real multi-track editing** — video/audio/text tracks, trimming,
  looping, fades, linked AV clips, range deletion, undo and redo.
  Clip speed from ×0.02 to ×100 by Ctrl-dragging **either** clip edge
  (the left one anchors the right boundary), snapping to round
  multipliers and to neighbouring clips' edges, with a live ×N badge.
- 📥 **Media from anywhere** — drop files onto any spot of the window
  (onto a track they land as clips back-to-back at the drop point, audio
  routes to an audio track), drag a picture straight out of a browser
  (fetched by URL), or hit Ctrl+V — clipboard paste understands both
  copied files and "Copy image" (e.g. from Telegram, which won't let
  photos be dragged out at all). XDG-portal drags from sandboxed apps
  are supported too. The media bin gets multi-select and deletion that
  removes the files together with their timeline clips (single undo).
- ⚡ **GPU compositing (WebGL2)** — the preview *is* the render: the same
  compositor draws both, so export is pixel-exact WYSIWYG.
- 🔑 **Keyframes everywhere** — position, scale, rotation, opacity, volume,
  masks; AE-style workflow with easing.
- 🧊 **True 3D** — per-clip tilt/depth and whole-track camera motion with
  perspective-correct texturing.
- 🎭 **Masks** — animatable edge crop plus up to 8 feathered shapes
  (rect/ellipse/triangle, invertible).
- 🌫️ **Effects: smoky outer glow and blur** — a glow of billow-noise
  smoke, ragged tendrils and drifting embers, plus per-layer gaussian
  blur with an intensity slider; fully parametric, preset-able,
  identical in preview and export.
- ⏪ **Clip reverse** — right-click → “Reverse”: the used source range is
  rendered backwards (cached), the linked AV pair flips in sync, and a
  second click instantly restores the original.
- 🔀 **26 transitions** — 14 overlap transitions (Vegas-style: just overlap
  two clips) and 12 cinematic edge transitions (whip pans, blur zooms, RGB
  split, glitch…) with spectral motion blur.
- 🗣️ **Local speech-to-text** — faster-whisper (large-v3) with word-level
  timestamps and serious anti-hallucination guards (a pure tone yields
  *zero* cues — enforced by tests). SRT/TXT editing built in.
- ✨ **Auto-captions** — one dialog: transcribe → animated karaoke captions
  (word-precise highlight, pop/rise/fade entrances), drag & scale them with
  the mouse right in the preview.
- 🌊 **Neon wave** — an audio-reactive glowing line driven by the loudness
  of the selected range (whole mix or a single track); restyle it in the
  fragment's code, the envelope matches Blender's "Bake Sound" exactly.
- 🥁 **Cutting to the music** — «Биты» (Beats) finds the beats of any sound
  on the timeline (a port of librosa's `beat_track`, beat for beat) and lays
  them down as thin marks that clips, edges and the playhead snap to. Where
  librosa is systematically late — on a brickwalled track with an 808 it is
  ~110 ms, six visible frames — the grid moves itself onto the real attacks.
  Remotion fragments **hear the music**: the sound under a clip is baked
  into its folder (level, bass, mid, treble, beat pulses), so letters and
  light jump exactly on the bass, and a moved edit is re-baked before export.
  On top of the beats come **bars**: the meter, which beat is the "one",
  the song's sections (intro, build, verse, chorus, break), its pauses and
  the kick's offset. First beats are heavier and numbered on the timeline,
  and fragments get the bar's hierarchy: a big response on the "one", a
  small one on the other beats, stillness in the pauses and a swell once
  per bar.
- 🔊 **Sound and music library** — 260 effects (CC0) and five music beds
  (CC BY 4.0) right in the editor, plus your own sound folder. Every sound is
  labelled (brightness, harshness, envelope) and knows the moment of its
  **hit**, so an effect lands on the beat with its impact, not with its file
  start — a boom with a lead-in can hit a second and a half in. A "mechanism
  in frame" filter picks the clicks, latches and light knocks that sit under
  a song with vocals, where booms and whooshes fight it. Licences are in
  [resources/CREDITS.md](resources/CREDITS.md).
- 🗣️ **ElevenLabs voice-over** — any text (from the media bin, a file on
  disk, or typed into the dialog) becomes an audio clip on the timeline.
  Long text is cut at sentence boundaries under the model's limit and
  stitched with `previous_text`/`next_text`, so the intonation does not
  break at the seams; the optional speed-up is applied in the same ffmpeg
  pass as the decode, costing no extra generation. Output is FLAC and
  keeps the channel count the synthesis returned (mono stays mono —
  upmixing to stereo quietly cost 3 dB). Models: **Eleven v4 Turbo** (at
  Flash v2.5's price), **Eleven v4**, Flash v2.5 and Multilingual v2; the
  editor starts with the model of the last voice-over, and v4 shows only
  the settings it understands. **The API key never reaches the
  renderer** and never enters the project file: it lives in `<userData>`
  with mode 0600, and the page can only ask whether one is set.
- 🎯 **Voice-over defect detection and single-phrase regeneration** — a
  local detector (the author's own project, vendored into the editor)
  marks suspicious spots on the timeline as violet bands: left-click for
  "defect", right-click for "not a defect", double-click to hear the
  phrase. Confirmed spots are **regenerated together in one pass**: the
  new take is synthesised from the exact script substring with its
  surrounding context, matched in tempo and level, and spliced with an
  equal-power crossfade in the middle of the real silence between
  sentences — in the same voice, with the same model and settings as the
  rest of the voice-over. The new length is measured, never computed, and everything
  to the right shifts on every track, so picture and sound stay in sync.
  Your verdicts accumulate and retrain the detector on request.
- 🪟 **Preview in a window of its own** — the button next to the frame
  snapshot detaches the preview into a real OS window: resize it, move it
  to a second monitor, watch it full-screen while the timeline stays in
  the main window. The very same canvas moves across — no GPU context is
  rebuilt, no fragment reloads, and Space and the arrows drive the
  transport from either window. A second click brings it back.
- 🎨 **A real design system** — one token palette, icons instead of emoji
  (every OS ships its own emoji font, and they never lined up with the
  text beside them), contrast measured against WCAG 2.2 AA, a visible
  keyboard focus ring, one shell behind every dialog (Escape, a focus
  trap, and editor shortcuts that no longer fire through an open dialog),
  and a timeline scrollbar you can actually grab — with a minimum thumb
  size, because at high zoom on a 15-minute project it used to degenerate
  into a single pixel.
- 🧰 **Session log and storage.** The log shows errors from the current
  session. Before cleanup Kadr checks the open document, undo and redo
  history, recent projects and their autosaves. Review the list if other
  projects share these files. Files that cannot be rebuilt go to the
  system trash. Removing a fragment from the timeline is undoable and
  leaves its source files on disk.
- ⚛️ **Remotion fragments** are timeline clips built with React and TSX.
  The preview reloads as you edit. GL effects, 3D and transitions trigger
  pixel capture automatically. Fragment sources live in the project folder.
  Export renders the frames it needs and reuses matching cached renders.
  You can follow both rendering and encoding progress. Cancel stops the
  entire render process tree. Each fragment plays in its own process and loads
  only its own code, and 3D draws on demand at the size it is shown: the
  next scene's first frame arrives in 42–76 ms instead of 2.3 s, and
  snapshots of heavy 3D are no longer empty. A **project library**
  `kadr-lib` (shared code, models, video, fonts — `import … from '@lib/…'`)
  replaces copies in every fragment, and **fragment parameters** are
  sliders in the Inspector that the preview follows at once and the export
  uses.
- ✅ **Checks** — fragments declare their events, captions and camera, and
  «Проверка» (Check) holds them against the rhythm and the rules of
  readable motion: big events on the "one", reading time, moving or
  overlapping captions, contrast on the real pixels, invisible seams,
  camera jerks, 3D parts passing through each other.
- 🧩 **3D models** — STL, 3MF (with part placement and units, the way a
  slicer builds it), STEP, OBJ and GLB in the media bin with a thumbnail
  and sizes in mm, decimation of heavy meshes, a fragment around a model
  in one click, and the `@kadr/three` kit: one keyed camera, the print
  layer, outlines, callouts, exploded views, a "drawing → reality" reveal.
- 🧅 **Onion skin** — a video clip's frame laid translucently over the
  preview (or in difference mode) to line a 3D camera up with footage.
- 🌈 **HDR and rotation** — HLG/PQ phone video is tone-mapped to SDR (a 3D
  LUT, not a grey picture), portrait footage with rotation metadata stands
  upright in the preview and the export alike, and «Подготовить для
  фрагмента» (Prepare for a fragment) makes a copy fit for
  `<OffthreadVideo>`.
- ⏱️ **Big projects stay fast** — on a 19-minute, thousand-clip project the
  sound no longer starts to stutter towards the end (the preview kept, and
  wired into the audio graph, an element for every clip it had passed: 169
  stutters per playthrough → 7), and the timeline draws only what is near
  the view and zooms by stretching, redrawing sharply once the gesture
  stops.
- 🪟 **Alpha video** — transparent WebM (VP8/VP9+alpha), MOV (ProRes 4444)
  and HEVC with alpha keep their transparency in both preview and export:
  lower tracks show through, masks and effects behave as usual.
- 🤖 **Codex and Claude Code** — an interactive session with your chosen assistant in a
  terminal panel, wired to the live project over MCP: it reads the
  timeline, edits clips, transcribes, creates and iterates Remotion
  fragments while you watch the preview update. The panel is draggable,
  resizable and remembers its place across launches. Its skills are
  **composable** — a base plus music, motion and 3D, loaded as the project
  needs; their rules are defaults (questions and a storyboard first, no
  template tricks, a multi-scene piece is one film), your words win. Each
  skill is a short core plus reference files the agent reads when a task
  needs them, so a long session no longer loses the tail of its rules; the
  skills are checked automatically, including by a real Claude on typical
  tasks.
- 🧐 **A critic with fresh eyes** — before it shows you a finished scene,
  titles or a promo, the embedded Claude hands it to a critic subagent. The
  critic judges the frames only, never the intention, and names at most
  the three worst defects: when, what is visible, one fix. Kadr itself
  picks the frames it sees (both sides of every cut, transition middles,
  settled captions, big events, the start and the last frame), and
  declared events are lined up against the sound under them. After the
  repair it checks exactly those defects once — and that is it: one review
  and one verification per stretch until you write again, enforced in
  code rather than asked for in a prompt. Findings show in the «Проверка»
  (Checks) dialog with a click to each place, and as a report in the
  project folder.
- 📍 **Timeline markers** — press **M** to drop a numbered marker at the
  playhead: drag it, right-click to remove it, it lives in the project
  file and the embedded Claude can see and place them too ("retime
  everything between marker 3 and marker 4").
- 📤 **Uncompromised export** — video is encoded by ffmpeg x264 at the
  preset's true bitrate (Chromium's built-in encoder ignored the bitrate
  and softened the picture — measured and replaced; frames reach ffmpeg
  with zero copies), 8-sample motion blur, automatic frame blending for
  fps-mismatched sources, presets for YouTube/Shorts/WebM/MP3, a master
  limiter at −1 dBFS on the mix (a loud track under a hit no longer clips —
  it measured +9.8 dBFS; everything below the limit passes bit for bit), and
  a short chime when the render is done.
- 🚀 **Fast on every source** — seeking a `<video>` element costs ~0.2 s
  per frame, so the exporter avoids it everywhere: alpha video (every
  transparent Remotion fragment included) is read through a **lossless**
  colour-over-matte intermediate, MP4s with the index at the end of the
  file are picked up from their tail, undecodable codecs go through an
  H.264 intermediate. A real 11-minute project full of transparent
  fragments now exports in **13 minutes instead of hours** (58 fps at
  1080p60).
- 🛟 **Autosave** checks for changes every five minutes, even with the AI
  panel open. It pauses during export, project switches and voice checks.
  Open the `.autosave.kadr` file to recover your work.
- **Stack** — Electron 44, React, TypeScript, Vite 7.3.8 and Remotion 4.0.548
  ([dependency update](https://github.com/HelpFreedom/kadr/issues/1)).

## Requirements

Electron 44 supports x64 and ARM64 on Linux.

| Component | Needed for | Notes |
|---|---|---|
| Node.js ≥ 22.12 | install, launch and build | minimum for Electron and Vite |
| Python 3, make, C++ compiler | install on Linux | required to build `node-pty` |
| ffmpeg + ffprobe | import, audio mix, export | in PATH; the filter-graph-from-file syntax is picked per version (before 7.0 and from 7.0, 9.x included) |
| python3 + [faster-whisper](https://github.com/SYSTRAN/faster-whisper) | speech-to-text, auto-captions | `pip install faster-whisper "av<19"` (faster-whisper 1.2.1 does not work with PyAV 19); models download on first use |
| [Codex CLI](https://github.com/openai/codex) | the “AI” panel | optional, uses your existing login |
| [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) | the “AI” panel | optional; uses your existing login |
| network | Remotion fragments workspace | installs dependencies in `~/kadr-fragments` and downloads the render browser |
| an [ElevenLabs](https://elevenlabs.io) key | voice-over | optional; entered in the voice-over settings and kept outside the project |
| python ≥ 3.11 with torch | voice-over defect detection | optional; the interpreter is a setting, and without it the module degrades to plain voice-over instead of breaking |

## Getting started

```bash
git clone https://github.com/HelpFreedom/kadr.git && cd kadr
npm ci
npm run dev
```

The embedded terminal uses the native `node-pty` module. For npm 12,
the project enables its build script only for version 1.1.0 from `package-lock.json`.
On Linux, install Python 3, make and a C++ compiler first.

The first use of fragments updates the standard dependencies in an existing workspace. The first export after the update renders the fragments it needs again. Put custom render settings in the workspace's `remotion.config.ts`.

## Choosing an AI assistant

Install and sign in to the CLI you want to use. Click **AI** in the toolbar and choose **Claude Code** or **Codex**. Select **Use as default** to open that terminal directly next time. The gear beside AI lets you change the default or restore **Ask every time**. The setting takes effect the next time you open the panel.

Embedded Codex loads Kadr’s core skill on startup. It can add the music,
motion and 3D skills as needed. An independent critic examines rendered
frames and saves its report in Checks. The integration applies to the
session launched from the Kadr window. [Details](FEATURES.md#26-ai-ассистент)

![Kadr AI settings with Codex selected as the default assistant](docs/ai-settings.png)

Both CLIs inherit the editor’s proxy settings. An existing proxy override in `~/.config/kadr/claude-env.json` applies to both.

```json
{ "env": { "HTTPS_PROXY": "http://127.0.0.1:1080", "NO_PROXY": "127.0.0.1,localhost" } }
```

## NixOS

On NixOS (tested on Niri/Wayland), a plain `npm install`/`npm run dev` can
fail or render a blank window because of a few platform quirks (building
`node-pty`, no prebuilt Electron binary, Wayland/Ozone). A ready-made
`flake.nix` devShell handles this:

```bash
nix develop
npm install
npm run dev
```

See [docs/nixos.md](docs/nixos.md) for details and a non-flake fallback.

## How the AI integration works

Kadr starts a local HTTP bridge into the renderer and gives the selected assistant an MCP
server with its own set of tools:

| Tool | What it does |
|---|---|
| `kadr_state` | a page of the live project with tracks, clips, asset paths and presets |
| `kadr_eval` | run JS against the editor API (every edit lands in undo history) |
| `kadr_snapshot` | render the frame to a PNG — the agent's eyes: it sees what you see |
| `kadr_export` | export the whole project or provide both `start` and `end` in seconds |
| `kadr_transcribe` | local Whisper over a file or a timeline range |
| `kadr_fragment_create` | scaffold a Remotion composition as a timeline clip |
| `kadr_neon_wave` | an audio-reactive wave over a range |
| `kadr_sheet` | a contact sheet: many frames in one image, labelled with time and bar |
| `kadr_check` | check fragments: rhythm, reading, contrast, seams, camera, collisions |
| `kadr_typecheck` | type-check one fragment |
| `kadr_model_import` · `kadr_models` | import 3D models into the project · list them |
| `kadr_fragment_media` | prepare a video for `<OffthreadVideo>` in a fragment |
| `kadr_beats` | the music map: beats, meter, the "one", bars, sections, pauses |
| `kadr_audio_react` | bake the sound under a fragment so it moves with the music |
| `kadr_sounds` · `kadr_sound_add` | find an effect or music bed in the library · place it with its hit on a beat |
| `kadr_sound_label` | describe one of your own sounds: uses, tags, a note |
| `kadr_voice_speak` | synthesise text and drop the clip on the timeline |
| `kadr_voice_check` | run the defect detector over a voice-over |
| `kadr_voice_mark` · `kadr_voice_verdict` | place your own mark · rule on a finding |
| `kadr_voice_regenerate` | regenerate the confirmed phrases (only those) |
| `kadr_voice_learn` | report the labelled corpus, and retrain only on explicit confirmation |
| `kadr_review_begin` · `kadr_review_frames` · `kadr_review_submit` | for the critic subagent only: open a round, render its frames, hand in the verdict |

<a id="mcp-090"></a>

### Reading project state over MCP in 0.9.0

With the default compact `kadr_state` response, restore each clip using
the defaults from its own page. Explicit clip values take precedence.

```js
const tracks = reply.project.tracks.map(track => ({
  ...track,
  clips: track.clips.map(clip => ({ ...reply.clipDefaults, ...clip }))
}))
```

Use `{"mode":"full"}` to keep every field on each clip.
**Both modes use pages.** Pass `page.nextOffset` as the next `offset`
with the same filters until it is `null`. The default `limit` is 200 per
list, capped at 1000. A page may be smaller. The `trackId`, `clipIds`,
`start` and `end` filters apply only to tracks and clips.
[Details in Russian](FEATURES.md#kadr_state).

The scripting API rejects `openProject(path)` when there are unsaved
changes. Check that `await window.kadrEditor.saveProject()` returned `true`
before switching projects.

## Testing

```bash
npm run typecheck
npm run build
```

E2E tests control the real editor over the Chrome DevTools Protocol.
They can replace your project or close the window. Use an isolated profile
with an empty project. For example, open two terminals in the Kadr folder.

```bash
# Terminal 1
test_dir=$(mktemp -d) || exit 1
KADR_USER_DATA="$test_dir/profile" KADR_FRAGMENTS_DIR="$test_dir/fragments" \
  npm run dev -- --remoteDebuggingPort 9777
# Terminal 2
node scripts/e2e58.mjs
```

They cover transitions, glow, presets, proxies, export fidelity
(fast-vs-fallback PSNR), motion blur, frame blending cadence, the MCP
bridge, transcription anti-hallucination, fragments and capture mode,
autosave semantics, auto-captions, the design system (contrast, no emoji,
focus, the dialog contract), the session log, the storage panel (the
"wipe the proxies, open it a year later" promise is checked in pixels),
the detached preview window, voice-over, marking and phrase
regeneration, the shape of the training corpus, beats and the sound baked
into fragments, the sound library (e2e44), fragment layering in the preview
and hot reload of project-owned fragments (e2e45), preview speed at cuts
and 3D snapshots (e2e46), the project library and fonts (e2e47), the
checks (e2e48), 3D import and collisions (e2e49), fragment parameters and
the onion skin (e2e50), big projects — the preview pool, timeline
culling, zoom gestures (e2e51), rendering only the fragment frames the edit
uses, every frame checked by pixels (e2e52), and the critic end to end —
the session's flags, the hook, review → verification → refusal over the
real MCP bridge, without a single API request (e2e53).

Tests `e2e54`–`e2e58` cover export cleanup, capture windows, editing a
selection, unsaved changes and background audio analysis.

Selected checks that run without the app

```bash
node scripts/check-project-integrity.mjs
node scripts/check-export-integrity.mjs
node scripts/check-fragment-integrity.mjs --ffmpeg
node scripts/check-editing.mjs
node scripts/check-state-pages.mjs
node scripts/check-voice-integrity.mjs
node scripts/check-envelope.mjs   # loudness envelope (Blender's Bake Sound)
node scripts/check-ttstext.mjs    # cutting long text at real boundaries
node scripts/check-proxy.mjs      # which proxy is used, and how Chromium is told
node scripts/check-voicemap.mjs   # remapping times after a phrase is spliced in
node scripts/check-beats.mjs resources/music  # beats: librosa parity + attack alignment
node scripts/check-limiter.mjs    # the master limiter is transparent below the limit (ffmpeg)
node scripts/check-sfx-labels.mjs # sound labels against /brag's reference (ffmpeg)
node scripts/check-hdr.mjs        # HDR → SDR: the formula and ffmpeg's filter chain (ffmpeg)
node scripts/check-models.mjs     # 3D import: 3MF, STL, OBJ, GLB, decimation
node scripts/check-timeline.mjs   # timeline waveform and overlaps — exactly as the slow code
node scripts/check-critic.mjs     # the critic's limits: it cannot loop
node scripts/check-ttsmodels.mjs  # what each ElevenLabs model is sent
node scripts/check-skills.mjs     # Claude skills: budget, links, numbers that match the code
node scripts/check-ffmpegflags.mjs # filter-graph syntax per ffmpeg version (and a live run)
```

And one with a real Claude, which spends its usage (≈ $0.9 a run):
`node scripts/skill-plan-test.mjs` gives it four typical tasks and checks
which skills it loads, which reference files it reads and in what order
it acts.

## Documentation

- [FEATURES.md](FEATURES.md) — the full feature guide (Russian, 2200+ lines).
- [CLAUDE.md](CLAUDE.md) — architecture map (also read by Claude Code).

## Authors

- **[Black Triangle](https://github.com/HelpFreedom)** — repository owner and project creator, editing and audio.
- **Codex** (OpenAI) — development, testing and documentation.

## License

[GPL-3.0](LICENSE)
