Files Kadr writes into the fragment workspace (`~/kadr-fragments/src/_kadr/`)
and keeps up to date there — they run in the fragment pages and in
`remotion render`, not in the editor, so they are excluded from the editor's
typecheck (tsconfig.node.json) and bundled into main as text (`?raw`).

- `runtime.ts` → `@kadr/runtime`: fonts (and, later, declarations for checks).
- `three-preview.tsx` → what `@remotion/three` resolves to in the PREVIEW only.
- `webpack.ts` → Kadr's part of the render's webpack config.

<p>
  <a href="https://www.youtube.com/@Black_Triangle"><img src="../../.github/channels/youtube.svg" alt="YouTube · Black Triangle" width="132" height="36"></a>
  <a href="https://t.me/black_triangle_tg"><img src="../../.github/channels/telegram.svg" alt="Telegram · Black Triangle" width="132" height="36"></a>
  <a href="https://max.ru/black_triangle_tg"><img src="../../.github/channels/max.svg" alt="MAX · Black Triangle" width="132" height="36"></a>
  <a href="https://vkvideo.ru/@club236684424"><img src="../../.github/channels/vk-video-en.svg" alt="VK Video · Black Triangle" width="132" height="36"></a>
</p>
