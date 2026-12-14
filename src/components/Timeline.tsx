import { create } from 'zustand'
import { type WaveBins, waveColumns, trackOverlaps, tipSpans } from '@/engine/timelineMath'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync, createPortal } from 'react-dom'
import type { AudioDefect, Clip, MediaAsset, TimelineMarker, Track } from '@shared/types'
import {
  useEditor, useSettings, projectDuration, minClipDuration, snapPoints, findClip, withLinked, MAX_ZOOM
} from '@/state/store'
import { useT, type TKey } from '@/i18n'
import { TRANSITIONS } from '@/gl/transitions'
import { EDGE_TRANSITIONS } from '@/gl/edges'
import { CtxMenu } from './CtxMenu'
import { reverseClip, useReverseUi } from '@/engine/reverse'
import { normalizeClip, useNormalizeUi } from '@/engine/normalize'
import { dropPayload, dragHasMedia, dropUsable, importDrop } from '@/engine/mediaImport'
import { useTextUi } from './TextTools'
import { useCaptionsUi } from './CaptionsDialog'
import { useNeonWaveUi } from './NeonWaveDialog'
import { useSoundsUi } from './SoundsDialog'
import { useBeatsUi } from '@/engine/beats'
import { useChecksUi } from '@/engine/checks'
import { useTtsUi } from './TtsDialog'
import { evalAnim } from '@/engine/anim'
import { spanToProject, projectToSrc, type VisibleSpan } from '@/engine/voiceDefects'
import { useVoiceUi, setVerdict, clearVerdict, addUserDefect, setDefectsHidden } from '@/engine/voiceCheck'
import { confirmDefect } from '@/engine/voiceRegen'
import { useDefectsUi, targetRun } from './DefectsDialog'
import { Icon, Spinner } from './icons'
import { token } from '@/theme'
import { logWarn } from '@/engine/log'

/** Neon wave (audio-reactive fragment) from the selected range. */
function NeonWaveButton() {
  const t = useT()
  const range = useEditor((s) => s.range)
  return (
    <button
      disabled={!range}
      data-act="neon-wave"
      title={t('nwButtonHint')}
      onClick={() => useNeonWaveUi.getState().setOpen(true)}
    >
      <Icon name="wave" /> {t('nwButton')}
    </button>
  )
}

/** Transcribe the selected range (Shift-drag on the ruler) into SRT/TXT. */
function TranscribeRangeButton() {
  const t = useT()
  const range = useEditor((s) => s.range)
  return (
    <button
      disabled={!range}
      title={t('transcribeRangeHint')}
      onClick={() => {
        const r = useEditor.getState().range
        if (r) useTextUi.getState().openTranscribe({ kind: 'range', start: r.start, end: r.end })
      }}
      data-act="transcribe-range"
    >
      <Icon name="captions" /> {t('transcribeRange')}
    </button>
  )
}

const HEADER_W = 150
const RULER_H = 28

function niceStep(zoom: number): number {
  // a major tick roughly every 90px
  const raw = 90 / zoom
  const steps = [0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  return steps.find((s) => s >= raw) ?? 600
}

function tickLabel(t: number): string {
  if (t >= 60) return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
  return `${parseFloat(t.toFixed(2))}s`
}

function snapTime(t: number, points: number[], zoom: number): number {
  const threshold = 10 / zoom
  let best = t
  let bestD = threshold
  for (const p of points) {
    const d = Math.abs(p - t)
    if (d < bestD) {
      bestD = d
      best = p
    }
  }
  return best
}

/** window-level drag helper: calls move(dx, ev) until pointerup */
function windowDrag(
  e: { clientX: number },
  move: (dx: number, ev: PointerEvent) => void,
  done?: () => void
) {
  const startX = e.clientX
  const session = useEditor.getState().projectSession
  // Pointer events can arrive much faster than display frames. Geometry
  // is calculated from the original press, so only the last sample matters.
  let frame: number | undefined
  let pending: PointerEvent | undefined
  const flush = () => {
    frame = undefined
    const ev = pending
    pending = undefined
    if (ev && useEditor.getState().projectSession === session) move(ev.clientX - startX, ev)
  }
  const onMove = (ev: PointerEvent) => {
    pending = ev
    frame ??= requestAnimationFrame(flush)
  }
  // a gesture the system takes over (touch, pen) ends with pointercancel and
  // never sends pointerup: without this the drag went on following the
  // pointer with no button held (kadr#24, e2e56)
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    if (frame !== undefined) cancelAnimationFrame(frame)
    flush() // don't lose the last movement when released before the next rAF
    if (useEditor.getState().projectSession === session) done?.()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

// ---------------------------------------------------------------------------
// decoded waveform cache (per asset)

/** a decoded waveform + its display gain (quiet recordings stay visible, Audacity-like) */
interface Wf extends WaveBins {
  norm: number
}

// A project's clip edits and history share waveform objects. Keyed by
// the object, entries can be reclaimed when all those references are gone.
const wfCache = new WeakMap<NonNullable<MediaAsset['waveform']>, Wf>()

function getWaveform(asset: MediaAsset): Wf | null {
  if (!asset.waveform) return null
  let wf = wfCache.get(asset.waveform)
  if (!wf) {
    const decode = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const max = decode(asset.waveform.max)
    const rms = decode(asset.waveform.rms)
    let peak = 0
    for (const v of max) if (v > peak) peak = v
    wf = {
      rate: asset.waveform.rate,
      max,
      rms,
      norm: Math.min(8, 230 / Math.max(16, peak)),
      windows: new Map()
    }
    wfCache.set(asset.waveform, wf)
  }
  return wf
}

/** Drag the playhead, or — with Shift — select an export range, snapped. */
function startScrubOrRange(e: React.PointerEvent<HTMLDivElement>, lane: HTMLElement) {
  const timeAt = (clientX: number) => {
    const rect = lane.getBoundingClientRect()
    return Math.max(0, (clientX - rect.left) / useEditor.getState().zoom)
  }
  if (e.shiftKey) {
    const st = useEditor.getState()
    const points = snapPoints(st.project, '', st.playhead)
    const anchor = snapTime(timeAt(e.clientX), points, st.zoom)
    windowDrag(e, (_dx, ev) => {
      const s = useEditor.getState()
      const cur = snapTime(timeAt(ev.clientX), points, s.zoom)
      s.setRange({ start: Math.min(anchor, cur), end: Math.max(anchor, cur) })
    })
    return
  }
  useEditor.getState().setPlayhead(timeAt(e.clientX))
  windowDrag(e, (_dx, ev) => {
    useEditor.getState().setPlayhead(timeAt(ev.clientX))
  })
}

interface MenuState {
  x: number
  y: number
  kind: 'track' | 'clip' | 'transition' | 'edge' | 'junction'
  trackId?: string
  trackKind?: Track['kind']
  clipId?: string
  linked?: boolean
  /** edge menus: which clip tip was clicked */
  edge?: 'in' | 'out'
  /** junction menus: [outgoing clip, incoming clip] */
  clipIds?: [string, string]
}


export function Timeline({ height }: { height: number }) {
  const t = useT()
  const tracks = useEditor((s) => s.project.tracks)
  const zoom = useEditor((s) => s.zoom)
  const trackH = useSettings((s) => s.trackH)
  const duration = useEditor((s) => projectDuration(s.project))
  const scrollRef = useRef<HTMLDivElement>(null)
  // the scroll position in PIXELS; the visible seconds are derived from it and
  // the zoom in the same render — keeping seconds in state meant a zoom was
  // rendered once with the old view and then again, i.e. two layouts a frame
  const [sv, setSv] = useState({ left: 0, width: 0 })
  // a zoom gesture in progress (see the timeline effect): the zoom it started
  // at, where it is now, and the time under the anchor (off px into the lanes)
  const gestureRef = useRef<{ z0: number; nz: number; anchorT: number; off: number } | null>(null)
  const zoomGestureRef = useRef<((target: number, anchorClientX: number, playhead?: number) => void) | null>(null)
  const commitGestureRef = useRef<(() => void) | null>(null)
  const zoomSliderRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (zoomSliderRef.current) zoomSliderRef.current.value = String(Math.log(zoom))
  }, [zoom])
  const view = useMemo(() => ({ start: sv.left / zoom, end: (sv.left + sv.width - HEADER_W) / zoom }), [sv, zoom])
  const [menu, setMenu] = useState<MenuState | null>(null)

  const contentW = Math.max(800, (duration + 30) * zoom)

  // a layout effect: the first measure lands before the first paint (no empty frame)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    // the same numbers → the same state object: no re-render of every track
    const setSvIf = (v: { left: number; width: number }) =>
      setSv((cur) => (cur.left === v.left && cur.width === v.width ? cur : v))
    const updateView = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setSvIf({ left: el.scrollLeft, width: el.clientWidth }))
    }
    setSvIf({ left: el.scrollLeft, width: el.clientWidth }) // no empty first frame
    el.addEventListener('scroll', updateView)
    const ro = new ResizeObserver(updateView)
    ro.observe(el)

    // ZOOM GESTURES STRETCH, THEN COMMIT. Re-laying out and re-rasterising
    // the whole visible timeline on every step cost 70–90 ms a frame zoomed
    // out on an 1100-clip project (the GPU raster, not the JS). During a
    // gesture only a transform changes — the lanes, the ruler and the overlay
    // layer are scaled about the anchor (see .tl-content.zooming in the CSS),
    // which is composited, not drawn — and the real zoom is committed when
    // the gesture pauses (or stretches too far): one render, with the anchor
    // landing exactly where the stretched picture had it.
    const content = el.querySelector('.tl-content') as HTMLElement
    const commit = () => {
      clearTimeout(gestureTimer)
      const g = gestureRef.current
      if (!g) return
      gestureRef.current = null
      const s = useEditor.getState()
      const nz = g.nz
      // commit the new content width AND the view it will show in one go:
      // scrollLeft set against the stale (narrower) width gets clamped by the
      // browser (zooming near the end of a long timeline anchored left of the
      // cursor), and a view left over from the old zoom would leave the edges
      // of the new one empty for a frame
      const dur = projectDuration(s.project)
      const maxLeft = Math.max(0, HEADER_W + Math.max(800, (dur + 30) * nz) - el.clientWidth)
      const left = Math.min(maxLeft, Math.max(0, g.anchorT * nz - g.off))
      settleAtOnce = true
      try {
        flushSync(() => {
          s.setZoom(nz)
          setSvIf({ left, width: el.clientWidth })
        })
      } finally {
        settleAtOnce = false
      }
      el.scrollLeft = left
      lastAnchor = { anchorT: g.anchorT, off: g.off, zoom: nz, at: performance.now() }
      content.classList.remove('zooming')
      content.style.removeProperty('--zs')
    }
    commitGestureRef.current = commit
    let gestureTimer: ReturnType<typeof setTimeout> | undefined
    let lastAnchor: { anchorT: number; off: number; zoom: number; at: number } | null = null
    zoomGestureRef.current = (target, anchorClientX, playhead) => {
      const s = useEditor.getState()
      let g = gestureRef.current
      if (!g) {
        const rect = el.getBoundingClientRect()
        const x = Math.max(0, Math.min(el.clientWidth - HEADER_W, anchorClientX - rect.left - HEADER_W))
        // scrollLeft is rounded to device pixels. Keep both the time and
        // the original screen position across slider commits, or each
        // pause can shift the playhead by another fraction of a pixel.
        const prev = lastAnchor
        const left = el.scrollLeft
        const sameView = prev && prev.zoom === s.zoom &&
          Math.abs(prev.anchorT * s.zoom - prev.off - left) < 1
        const pinned = sameView && playhead !== undefined && prev.anchorT === playhead && Math.abs(prev.off - x) < 1
        const off = pinned ? prev.off : x
        const resumeWheel = sameView && performance.now() - prev.at < 400 && Math.abs(prev.off - off) < 2
        const anchorT = playhead ?? (resumeWheel ? prev.anchorT : (off + left) / s.zoom)
        g = { z0: s.zoom, nz: s.zoom, anchorT, off }
        gestureRef.current = g
        content.style.setProperty('--zo', `${HEADER_W + g.anchorT * g.z0}px`)
        content.classList.add('zooming')
      }
      g.nz = Math.min(MAX_ZOOM, Math.max(4, target))
      const k = g.nz / g.z0
      content.style.setProperty('--zs', String(k))
      clearTimeout(gestureTimer)
      // a long stretch gets blurry (in) or leaves empty edges (out): redraw
      if (k > 2 || k < 0.5) commit()
      else gestureTimer = setTimeout(commit, 150)
    }
    const onWheel = (e: WheelEvent) => {
      // plain wheel (and Ctrl+wheel) zooms around the cursor; Shift+wheel pans
      if (e.shiftKey) return
      // the gain/opacity slider row has its own precise ±1% wheel
      if ((e.target as HTMLElement).closest?.('.track-gain-row')) return
      e.preventDefault()
      const cur = gestureRef.current?.nz ?? useEditor.getState().zoom
      zoomGestureRef.current?.(cur * Math.exp(-e.deltaY * 0.0015), e.clientX)
    }
    // anything else on the timeline sees the committed zoom: a click during
    // the stretch would otherwise land where the picture is not
    const onDown = () => commit()
    el.addEventListener('pointerdown', onDown, true)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onDown, true)
      el.removeEventListener('scroll', updateView)
      ro.disconnect()
      cancelAnimationFrame(raf)
      // no commit here (flushSync is not allowed while React unmounts)
      clearTimeout(gestureTimer)
      gestureRef.current = null
      zoomGestureRef.current = null
      commitGestureRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [menu])

  // fallback drop target for the WHOLE timeline: the ruler and the empty
  // space below the tracks must accept media too, not just the lanes
  // (a lane that took the drop leaves the event defaultPrevented)
  const onAnyDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return
    if (e.dataTransfer.types.includes('kadr/asset') || dragHasMedia(e)) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }
  const onAnyDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return
    const sc = e.currentTarget
    const rect = sc.getBoundingClientRect()
    const time = Math.max(0,
      (e.clientX - rect.left + sc.scrollLeft - HEADER_W) / useEditor.getState().zoom)
    const assetId = e.dataTransfer.getData('kadr/asset')
    if (assetId) {
      e.preventDefault()
      useEditor.getState().insertClipFromAsset(assetId, null, time)
      return
    }
    const payload = dropPayload(e)
    if (dropUsable(payload)) {
      e.preventDefault()
      void importDrop(payload, { trackId: null, at: time })
    }
  }

  return (
    <div className="timeline" style={{ height }}>
      <div className="tl-toolbar">
        <button data-act="add-video" onClick={() => useEditor.getState().addTrack('video')}>
          <Icon name="plus" size={13} /> {t('addVideoTrack')}
        </button>
        <button data-act="add-audio" onClick={() => useEditor.getState().addTrack('audio')}>
          <Icon name="plus" size={13} /> {t('addAudioTrack')}
        </button>
        <TranscribeRangeButton />
        <button
          data-act="captions"
          title={t('capButtonHint')}
          onClick={() => useCaptionsUi.getState().setOpen(true)}
        >
          <Icon name="glow" /> {t('capButton')}
        </button>
        <BeatButtons />
        <ChecksButton />
        <button data-act="sounds" title={t('soundsButtonHint')}
                onClick={() => useSoundsUi.getState().setOpen(true)}>
          <Icon name="sfx" /> {t('soundsButton')}
        </button>
        <NeonWaveButton />
        <button data-act="tts" title={t('ttsButtonHint')}
                onClick={() => useTtsUi.getState().openSettings()}>
          <Icon name="speech" /> {t('ttsButton')}
        </button>
        <DefectButtons />
        <span className="dim hint-inline" title={t('dropHint')}>{t('dropHint')}</span>
        <span className="flex1" />
        <label className="zoom-ctl">
          {t('trackHeight')}
          <input
            type="range"
            min={32}
            max={140}
            step={2}
            value={trackH}
            onChange={(e) => useSettings.getState().setTrackH(Number(e.target.value))}
          />
        </label>
        <label className="zoom-ctl">
          {t('zoom')}
          <input
            type="range"
            ref={zoomSliderRef}
            min={Math.log(4)}
            max={Math.log(MAX_ZOOM)}
            step={0.01}
            defaultValue={Math.log(zoom)}
            onChange={(e) => {
              // the same stretch-then-commit as the wheel, anchored at the
              // playhead when it is on screen, else at the middle
              const el = scrollRef.current
              const fn = zoomGestureRef.current
              if (!el || !fn) { useEditor.getState().setZoom(Math.exp(Number(e.target.value))); return }
              const st = useEditor.getState()
              const rect = el.getBoundingClientRect()
              const g = gestureRef.current
              const z = g ? g.z0 : st.zoom
              const px = rect.left + HEADER_W + st.playhead * z - el.scrollLeft
              const onScreen = px >= rect.left + HEADER_W && px <= rect.right
              fn(Math.exp(Number(e.target.value)), onScreen ? px : rect.left + HEADER_W + (el.clientWidth - HEADER_W) / 2,
                onScreen ? st.playhead : undefined)
            }}
            onPointerUp={() => commitGestureRef.current?.()}
          />
        </label>
      </div>
      <div className="tl-scroll" ref={scrollRef} onDragOver={onAnyDragOver} onDrop={onAnyDrop}>
        <div className="tl-content" style={{ width: HEADER_W + contentW, ['--z' as string]: zoom, ['--hw' as string]: `${HEADER_W}px` }}>
          <RulerRow contentW={contentW} view={view} />
          {tracks.map((track) => (
            <TrackRow
              key={track.id}
              track={track}
              trackH={trackH}
              contentW={contentW}
              view={view}
              onMenu={setMenu}
            />
          ))}
          {/* zero width, full height: takes no pointer events itself and changes
              no coordinates — it exists so a zoom gesture can scale all of
              these together (.tl-content.zooming) */}
          <div className="tl-overlays">
            <RangeOverlay />
            <KfMarker />
            <BeatLines view={view} />
            <Markers />
            <Playhead />
          </div>
        </div>
      </div>
      {menu && <TrackMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  )
}

function TrackMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const t = useT()
  const selCount = useEditor((s) => s.selection.length)
  const transCur = useEditor((s) => {
    if (menu.kind !== 'transition' || !menu.clipId) return null
    const f = findClip(s.project, menu.clipId)
    if (!f) return null
    const tin = f.clip.transitionIn
    // a transitionIn with a duration is an edge tip — the overlap blends as default
    return tin && tin.duration <= 0.001 ? tin.type : 'crossfade'
  })
  const edgeCur = useEditor((s) => {
    if (menu.kind === 'edge' && menu.clipId) {
      const f = findClip(s.project, menu.clipId)
      const tr = menu.edge === 'in' ? f?.clip.transitionIn : f?.clip.transitionOut
      return tr && tr.duration > 0.001 ? { type: tr.type, duration: tr.duration } : null
    }
    if (menu.kind === 'junction' && menu.clipIds) {
      const b = findClip(s.project, menu.clipIds[1])
      const tr = b?.clip.transitionIn
      return tr && tr.duration > 0.001 ? { type: tr.type, duration: tr.duration } : null
    }
    return null
  })
  if (menu.kind === 'transition') {
    const pick = (type: string) => {
      useEditor.getState().setTransition(menu.clipId!, type)
      onClose()
    }
    return (
      <CtxMenu x={menu.x} y={menu.y} className="trans-menu">
        <div className="ctx-title dim">{t('transition')}</div>
        {TRANSITIONS.map((tr) => (
          <button key={tr.id} onClick={() => pick(tr.id)}>
            <span className="ctx-check">
              {transCur === tr.id && <Icon name="check" size={13} />}
            </span>
            {t(tr.nameKey)}
          </button>
        ))}
        <button onClick={() => pick('none')}>
          <span className="ctx-check">
            {transCur === 'none' && <Icon name="check" size={13} />}
          </span>
          {t('trNone')}
        </button>
      </CtxMenu>
    )
  }
  if (menu.kind === 'edge' || menu.kind === 'junction') {
    const apply = (type: string | null, duration?: number) => {
      const st = useEditor.getState()
      if (menu.kind === 'junction' && menu.clipIds) {
        st.setEdgeTransitions([
          { clipId: menu.clipIds[0], edge: 'out', type, duration },
          { clipId: menu.clipIds[1], edge: 'in', type, duration }
        ])
      } else if (menu.clipId && menu.edge) {
        st.setEdgeTransitions([{ clipId: menu.clipId, edge: menu.edge, type, duration }])
      }
    }
    const title =
      menu.kind === 'junction' ? t('edgeJunction') : menu.edge === 'in' ? t('edgeIn') : t('edgeOut')
    return (
      <CtxMenu x={menu.x} y={menu.y} className="trans-menu">
        <div className="ctx-title dim">{title}</div>
        {EDGE_TRANSITIONS.map((ed) => (
          <button key={ed.id} onClick={() => { apply(ed.id); onClose() }}>
            <span className="ctx-check">
              {edgeCur?.type === ed.id && <Icon name="check" size={13} />}
            </span>
            {t(ed.nameKey)}
          </button>
        ))}
        <div className="ctx-dur-row">
          <span className="dim">{t('edgeDuration')}</span>
          {[0.3, 0.5, 1].map((d) => (
            <button
              key={d}
              className={Math.abs((edgeCur?.duration ?? 0.5) - d) < 0.01 ? 'dur-on' : ''}
              onClick={() => {
                if (edgeCur) apply(edgeCur.type, d)
                onClose()
              }}
            >
              {d}s
            </button>
          ))}
        </div>
        {edgeCur && (
          <button className="danger" onClick={() => { apply(null); onClose() }}>
            {t('edNone')}
          </button>
        )}
      </CtxMenu>
    )
  }
  return (
    <CtxMenu x={menu.x} y={menu.y}>
      {menu.kind === 'track' ? (
        <>
          <button
            onClick={() => {
              useEditor.getState().addTrackNear(menu.trackId!)
              onClose()
            }}
          >
            {menu.trackKind === 'video' ? t('addVideoTrack') : t('addAudioTrack')}
          </button>
          <button
            className="danger"
            onClick={() => {
              useEditor.getState().removeTrack(menu.trackId!)
              onClose()
            }}
          >
            {t('deleteTrack')}
          </button>
        </>
      ) : (
        <>
          {menu.linked ? (
            <button
              onClick={() => {
                const st = useEditor.getState()
                st.select(withLinked(st.project, [menu.clipId!]))
                st.toggleLinkSelection()
                onClose()
              }}
            >
              {t('unlinkAV')}
            </button>
          ) : (
            selCount === 2 && (
              <button
                onClick={() => {
                  useEditor.getState().toggleLinkSelection()
                  onClose()
                }}
              >
                {t('linkAV')}
              </button>
            )
          )}
          <button
            onClick={() => {
              const st = useEditor.getState()
              st.setAnimClip(menu.clipId!)
              onClose()
            }}
          >
            {t('animTab')}…
          </button>
          {(() => {
            const p = useEditor.getState().project
            const f = findClip(p, menu.clipId!)
            const a = f?.clip.assetId ? p.assets.find((x) => x.id === f.clip.assetId) : null
            if (!a || a.kind === 'image' || !a.duration) return null
            const busy = useReverseUi.getState().busy[menu.clipId!]
            if (busy !== undefined) {
              return (
                <button disabled>
                  <Spinner size={14} /> {t('reversing')} {Math.round(busy * 100)}%
                </button>
              )
            }
            return (
              <button
                onClick={() => {
                  void reverseClip(menu.clipId!).catch((err) =>
                    logWarn('реверс', 'Не удалось развернуть клип', err))
                  onClose()
                }}
              >
                {a.reverseOf ? t('unreverse') : t('reverse')}
              </button>
            )
          })()}
          {(() => {
            const p = useEditor.getState().project
            const f = findClip(p, menu.clipId!)
            const a = f?.clip.assetId ? p.assets.find((x) => x.id === f.clip.assetId) : null
            if (!a?.hasAudio) return null
            if (useNormalizeUi.getState().busy[menu.clipId!]) {
              return <button disabled><Spinner size={14} /> {t('normalizing')}…</button>
            }
            return (
              <button
                onClick={() => {
                  normalizeClip(menu.clipId!).catch((err) =>
                    logWarn('громкость', 'нормализовать не удалось', err)
                  )
                  onClose()
                }}
              >
                {t('normalize')}
              </button>
            )
          })()}
          <button
            className="danger"
            onClick={() => {
              const st = useEditor.getState()
              // the menu acts on the selection it was opened on (right-click
              // keeps one that holds the clip), as the Delete key does — it
              // used to narrow it to this clip first (kadr#24)
              if (!st.selection.includes(menu.clipId!)) st.select(withLinked(st.project, [menu.clipId!]))
              st.deleteSelection()
              onClose()
            }}
          >
            {t('clipDelete')}
          </button>
        </>
      )}
    </CtxMenu>
  )
}

function RulerRow({ contentW, view }: { contentW: number; view: ViewWindow }) {
  const zoom = useEditor((s) => s.zoom)
  const step = niceStep(zoom)
  // labels for the visible stretch only (half a screen either side): the
  // whole length was one element per step — tens of thousands zoomed in on a
  // long project. The grid lines are the CSS background and cost nothing.
  const pad = (view.end - view.start) * 0.5
  const from = Math.max(0, Math.floor((view.start - pad) / step))
  const to = Math.min(Math.ceil(contentW / (step * zoom)), Math.ceil((view.end + pad) / step))
  const ticks = useMemo(() => {
    const out: number[] = []
    for (let x = from; x < to; x++) out.push(x * step)
    return out
  }, [step, from, to])

  return (
    <div className="tl-row" style={{ height: RULER_H }}>
      <div className="tl-head" style={{ width: HEADER_W, height: RULER_H }} />
      <div
        className="ruler"
        style={{ width: contentW, backgroundSize: `${step * zoom}px 100%` }}
        onPointerDown={(e) => startScrubOrRange(e, e.currentTarget)}
      >
        {ticks.map((tt) => (
          <span key={tt} style={{ left: tt * zoom }}>{tickLabel(tt)}</span>
        ))}
      </div>
    </div>
  )
}

function Playhead() {
  const playhead = useEditor((s) => s.playhead)
  const zoom = useEditor((s) => s.zoom)
  return <div className="playhead" style={{ left: HEADER_W + playhead * zoom }} />
}

/** Track-independent user markers: M adds one at the playhead, the flag
    drags along the timeline (snapping), right-click removes. */
function Markers() {
  const all = useEditor((s) => s.project.markers)
  const zoom = useEditor((s) => s.zoom)
  const t = useT()
  // the analysis' markers are drawn by BeatLines; only the user's own get a flag
  const markers = useMemo(() => (all ?? []).filter((m) => !m.kind), [all])
  if (!markers.length) return null
  return (
    <>
      {markers.map((m) => (
        <div
          key={m.id}
          className="tl-marker"
          style={{ left: HEADER_W + m.time * zoom }}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            e.stopPropagation()
            const st = useEditor.getState()
            let moved = false
            // not its own spot: markers are snap targets now, and a marker
            // would otherwise stick to where it started
            const points = snapPoints(st.project, m.id, st.playhead)
            const startX = e.clientX
            const t0 = m.time
            windowDrag(e, (_dx, ev) => {
              const s = useEditor.getState()
              const next = snapTime(t0 + (ev.clientX - startX) / s.zoom, points, s.zoom)
              if (!moved && Math.max(0, next) === t0) return
              if (!moved) s.pushHistory('hMarkerMove')
              moved = true
              s.moveMarker(m.id, next)
            })
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            useEditor.getState().removeMarker(m.id)
          }}
        >
          <span className="tl-marker-flag" title={t('markerTip')}>{m.label}</span>
        </div>
      ))}
    </>
  )
}

/**
 * Detected beats: a thin pink line each; with a bar analysis the first beat
 * of every bar is a heavier line and carries its bar number on the ruler
 * (numbers thin out when bars crowd). Only the visible stretch is drawn, and
 * when beats crowd closer than 5 px only the downbeats (or, without bars, the
 * accents) are — at that zoom every beat would just paint the lanes pink.
 * Sections of the song are a labelled band along the bottom of the ruler,
 * pauses a light hatch through the lanes. All passive: they are snap targets,
 * not handles.
 */
function BeatLines({ view }: { view: ViewWindow }) {
  const t = useT()
  const markers = useEditor((s) => s.project.markers)
  const zoom = useEditor((s) => s.zoom)
  const beats = useMemo(() => (markers ?? []).filter((m) => m.kind === 'beat'), [markers])
  const spans = useMemo(() => (markers ?? []).filter((m) => m.kind === 'section' || m.kind === 'pause'), [markers])
  if (!beats.length && !spans.length) return null
  const margin = 50 / zoom
  const visible = beats.filter((b) => b.time >= view.start - margin && b.time <= view.end + margin)
  const hasBars = beats.some((b) => b.beatInBar !== undefined)
  const isDown = (b: TimelineMarker) => b.beatInBar === 1 && (b.bar ?? 0) > 0
  let gap = Infinity
  for (let i = 1; i < beats.length; i++) gap = Math.min(gap, beats[i].time - beats[i - 1].time)
  const shown = gap * zoom < 5 ? visible.filter((b) => (hasBars ? isDown(b) : b.strong)) : visible
  // bar numbers: every bar when there is room, else every 2nd / 4th / 8th / 16th
  const downs = beats.filter(isDown)
  let barGap = Infinity
  for (let i = 1; i < downs.length; i++) barGap = Math.min(barGap, downs[i].time - downs[i - 1].time)
  const every = [1, 2, 4, 8, 16, 32].find((n) => barGap * n * zoom >= 26) ?? 64
  const inView = (m: TimelineMarker) => (m.end ?? m.time) >= view.start - margin && m.time <= view.end + margin
  return (
    <>
      {spans.filter(inView).map((m) => m.kind === 'section'
        ? (
          <div key={m.id} className={`tl-section sec-${m.section ?? 'verse'}`}
               style={{ left: HEADER_W + m.time * zoom, width: Math.max(1, ((m.end ?? m.time) - m.time) * zoom) }}
               title={`${t(`section_${m.section ?? 'verse'}` as TKey)} · ${t('sectionEnergy')} ${Math.round((m.energy ?? 0) * 100)}%`}>
            <span>{t(`section_${m.section ?? 'verse'}` as TKey)}</span>
          </div>
          )
        : (
          <div key={m.id} className="tl-pause" title={t('musicPause')}
               style={{ left: HEADER_W + m.time * zoom, width: Math.max(2, ((m.end ?? m.time) - m.time) * zoom) }} />
          ))}
      {shown.map((b) => (
        <div key={b.id}
             className={`tl-beat${hasBars ? (isDown(b) ? ' down' : '') : b.strong ? ' strong' : ''}`}
             style={{ left: HEADER_W + b.time * zoom }}>
          {isDown(b) && (b.bar! - 1) % every === 0 && <span className="tl-bar-num">{b.bar}</span>}
        </div>
      ))}
    </>
  )
}

/** «Проверка» — opens the checks dialog (src/engine/checks.ts). */
function ChecksButton() {
  const t = useT()
  const running = useChecksUi((s) => s.running)
  const hasFragments = useEditor((s) => s.project.tracks.some((tr) => tr.clips.some((c) => c.kind === 'remotion')))
  if (!hasFragments) return null
  return (
    <button data-act="checks" title={t('checksButtonHint')} onClick={() => useChecksUi.getState().setOpen(true)}>
      {running ? <Spinner /> : <Icon name="check" />} {t('checksButton')}
    </button>
  )
}

/**
 * What a fragment declared it does (fragment.inspect events), as ticks along
 * the bottom of its clip — tall for a big event, short for a small one — and a
 * warning mark where the last check found a problem. From the last «Проверка»;
 * passive like the beats (a drag on the clip goes through).
 */
function EventTicks({ track }: { track: Track }) {
  const zoom = useEditor((s) => s.zoom)
  const result = useChecksUi((s) => s.result)
  if (!result) return null
  const evs = result.events.filter((e) => e.trackId === track.id)
  const ids = new Set(track.clips.map((c) => c.id))
  const probs = result.issues.filter((i) => i.level === 'warn' && i.clipId && ids.has(i.clipId))
  if (!evs.length && !probs.length) return null
  return (
    <>
      {evs.map((e, k) => (
        <div key={`e${k}`} className={`tl-event ${e.kind}`} style={{ left: e.t * zoom }} />
      ))}
      {probs.map((p, k) => (
        <div key={`p${k}`} className="tl-event-warn" title={p.message}
             style={{ left: p.t * zoom, width: Math.max(3, ((p.end ?? p.t) - p.t) * zoom) }} />
      ))}
    </>
  )
}

/** «Биты» — opens the beat dialog; the magnet next to it toggles snapping to them. */
function BeatButtons() {
  const t = useT()
  const busy = useBeatsUi((s) => s.busy)
  const hasBeats = useEditor((s) => (s.project.markers ?? []).some((m) => m.kind === 'beat'))
  const snap = useSettings((s) => s.snapBeats)
  return (
    <>
      <button data-act="beats" title={t('beatsButtonHint')}
              onClick={() => useBeatsUi.getState().setOpen(true)}>
        {busy ? <Spinner /> : <Icon name="beat" />} {t('beatsButton')}
      </button>
      {hasBeats && (
        <button className="icon-only beat-snap" data-act="beat-snap"
                title={t('beatSnap')} aria-label={t('beatSnap')} aria-pressed={snap}
                onClick={() => useSettings.getState().setSnapBeats(!snap)}>
          <Icon name="magnet" />
        </button>
      )}
    </>
  )
}

/** Yellow marker mirroring a keyframe being dragged in a mini-timeline. */
function KfMarker() {
  const kfMarker = useEditor((s) => s.kfMarker)
  const zoom = useEditor((s) => s.zoom)
  if (kfMarker === null) return null
  return (
    <div className="kf-marker" style={{ left: HEADER_W + kfMarker * zoom }}>
      <div className="kf-marker-diamond" />
    </div>
  )
}

function RangeOverlay() {
  const range = useEditor((s) => s.range)
  const zoom = useEditor((s) => s.zoom)
  if (!range) return null

  const dragEdge = (edge: 'start' | 'end') => (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    e.preventDefault()
    const st = useEditor.getState()
    const points = snapPoints(st.project, '', st.playhead)
    const overlay = e.currentTarget.parentElement as HTMLElement
    const contentLeft = overlay.parentElement!.getBoundingClientRect().left
    windowDrag(e, (_dx, ev) => {
      const s = useEditor.getState()
      const r = s.range
      if (!r) return
      const time = snapTime(
        Math.max(0, (ev.clientX - contentLeft - HEADER_W) / s.zoom),
        points,
        s.zoom
      )
      const next = edge === 'start' ? { start: time, end: r.end } : { start: r.start, end: time }
      if (next.end < next.start) [next.start, next.end] = [next.end, next.start]
      s.setRange(next)
    })
  }

  return (
    <div
      className="range-overlay"
      style={{ left: HEADER_W + range.start * zoom, width: (range.end - range.start) * zoom }}
    >
      <div className="range-edge left" onPointerDown={dragEdge('start')} />
      <div className="range-edge right" onPointerDown={dragEdge('end')} />
      <button
        className="range-clear"
        title="Esc"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => useEditor.getState().setRange(null)}
      >
        ×
      </button>
    </div>
  )
}

interface ViewWindow {
  start: number
  end: number
}

// groups a burst of wheel notches over one gain slider into a single undo entry
const gainWheelMark = { id: '', ts: 0 }

// Ctrl-drag speed range and the round multipliers the drag snaps to.
// Preview playback is clamped to Chromium's 0.0625–16× element range and
// relies on resync seeks beyond it; export is exact at any speed.
const SPEED_MIN = 0.02
const SPEED_MAX = 100
const SPEED_SNAPS = [
  0.05, 0.1, 0.2, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10,
  12, 16, 20, 25, 32, 50, 64, 100
]

function TrackRow({
  track, trackH, contentW, view, onMenu
}: {
  track: Track
  trackH: number
  contentW: number
  view: ViewWindow
  onMenu: (m: MenuState) => void
}) {
  const t = useT()
  const reorder = useRef<{ pushed: boolean } | null>(null)
  const gainRef = useRef<HTMLInputElement>(null)
  // Only what is near the visible stretch goes into the DOM (half a screen on
  // either side, so a scroll finds it drawn), plus the selection — a clip being
  // dragged must not unmount under the pointer. Everything was rendered before:
  // 1124 clips and 9400 nodes on a real 19-minute project, re-rendered on every
  // scroll and every zoom step.
  const selection = useEditor((s) => s.selection)
  // Zoomed out so that the whole project is a few screens, culling costs more
  // than it saves: every scroll would mount and unmount clips at the edges
  // (measured: worse than rendering them all, which memo() makes cheap).
  const span = view.end - view.start
  const pad = contentW <= 4 * span * useEditor.getState().zoom ? Infinity : Math.max(2, span * 0.5)
  const near = { start: view.start - pad, end: view.end + pad }
  const shown = useMemo(() => {
    const sel = new Set(selection)
    return track.clips.filter((c) => (c.start < near.end && c.start + c.duration > near.start) || sel.has(c.id))
  }, [track.clips, selection, near.start, near.end])

  // wheel over the volume/opacity slider: precise ±1% per notch (a drag can't
  // hit exact values); consecutive notches merge into one history entry
  useEffect(() => {
    const el = gainRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation() // the timeline zoom listener must not see this
      const st = useEditor.getState()
      const tr = st.project.tracks.find((x) => x.id === track.id)
      if (!tr) return
      const now = Date.now()
      if (gainWheelMark.id !== track.id || now - gainWheelMark.ts > 1000) st.pushHistory('hEdit')
      gainWheelMark.id = track.id
      gainWheelMark.ts = now
      const max = tr.kind === 'audio' ? 2 : 1
      const next = Math.round((tr.gain + (e.deltaY < 0 ? 0.01 : -0.01)) * 100) / 100
      st.updateTrack(track.id, { gain: Math.min(max, Math.max(0, next)) })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [track.id, trackH < 46]) // the slider row mounts only when tall enough

  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const time = Math.max(0, (e.clientX - rect.left) / useEditor.getState().zoom)
    const assetId = e.dataTransfer.getData('kadr/asset')
    if (assetId) {
      e.preventDefault()
      useEditor.getState().insertClipFromAsset(assetId, track.id, time)
      return
    }
    // files (or browser image URLs / raw image data) dropped from outside:
    // import into the bin AND lay them out back-to-back from the drop point
    // (audio goes to an audio track; remote URLs are downloaded first)
    const payload = dropPayload(e)
    if (dropUsable(payload)) {
      e.preventDefault()
      void importDrop(payload, { trackId: track.id, at: time })
    }
  }

  const onLaneDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.ctrlKey) {
      const rect = e.currentTarget.getBoundingClientRect()
      const time = (e.clientX - rect.left) / useEditor.getState().zoom
      useEditor.getState().closeGapAt(track.id, time)
      return
    }
    if (!e.shiftKey) useEditor.getState().select([])
    startScrubOrRange(e, e.currentTarget)
  }

  // drag the header vertically to reorder tracks
  const onHeadDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'BUTTON' || tag === 'INPUT' || e.button !== 0) return
    reorder.current = { pushed: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onHeadMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = reorder.current
    if (!r) return
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      const overId = (el as HTMLElement).dataset?.trackhead
      if (!overId || overId === track.id) continue
      const st = useEditor.getState()
      const to = st.project.tracks.findIndex((tr) => tr.id === overId)
      if (to >= 0) {
        if (!r.pushed) {
          st.pushHistory('hTrack')
          r.pushed = true
        }
        st.moveTrack(track.id, to)
      }
      break
    }
  }
  const onHeadUp = () => {
    reorder.current = null
  }

  return (
    <div className="tl-row" style={{ height: trackH }}>
      <div
        className={`tl-head track-head ${track.kind}`}
        style={{ width: HEADER_W, height: trackH }}
        data-trackhead={track.id}
        onPointerDown={onHeadDown}
        onPointerMove={onHeadMove}
        onPointerUp={onHeadUp}
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu({ x: e.clientX, y: e.clientY, kind: 'track', trackId: track.id, trackKind: track.kind })
        }}
      >
        <div className="track-head-row">
          <span className="track-name">{track.name}</span>
          {track.kind === 'video' && (
            <button
              className={track.motion ? 'toggled-on' : ''}
              data-act="track-motion"
              title={t('trackMotion')}
              aria-label={t('trackMotion')}
              onClick={() => useEditor.getState().setMotionTrack(track.id)}
            >
              <Icon name="move" size={13} />
            </button>
          )}
          <button
            className={track.muted ? 'toggled' : ''}
            data-act="mute"
            title={t('mute')}
            aria-label={t('mute')}
            aria-pressed={track.muted}
            onClick={() => useEditor.getState().updateTrack(track.id, { muted: !track.muted })}
          >
            <Icon name={track.muted ? 'mute' : 'volume'} size={13} />
          </button>
          <button
            className={track.locked ? 'toggled' : ''}
            data-act="lock"
            title={t('lock')}
            aria-label={t('lock')}
            aria-pressed={track.locked}
            onClick={() => useEditor.getState().updateTrack(track.id, { locked: !track.locked })}
          >
            <Icon name={track.locked ? 'lock' : 'unlock'} size={13} />
          </button>
        </div>
        {trackH >= 46 && (
          <div className="track-gain-row">
            <input
              ref={gainRef}
              className="track-gain"
              type="range"
              min={0}
              max={track.kind === 'audio' ? 2 : 1}
              step={0.01}
              value={track.gain}
              title={track.kind === 'audio' ? t('volume') : t('opacity')}
              onPointerDown={(e) => {
                e.stopPropagation()
                useEditor.getState().pushHistory('hEdit')
              }}
              onChange={(e) =>
                useEditor.getState().updateTrack(track.id, { gain: Number(e.target.value) })
              }
            />
            <span className="gain-pct dim">{Math.round(track.gain * 100)}%</span>
          </div>
        )}
      </div>
      <div
        className={`lane ${track.kind}`}
        data-lane={track.id}
        style={{ width: contentW, height: trackH }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('kadr/asset') || dragHasMedia(e)) {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
          }
        }}
        onDrop={onDrop}
        onPointerDown={onLaneDown}
      >
        {shown.map((c) => {
          // a clip off screen (beyond the waveform's 64 px margin) gets a
          // constant "nothing visible" — otherwise every clip right of the view
          // was handed a new view.end on every zoom step and re-rendered
          const m = 64 / useEditor.getState().zoom
          const on = c.start + c.duration > view.start - m && c.start < view.end + m
          return (
            <ClipView key={c.id} clip={c} laneHeight={trackH} onMenu={onMenu}
                      trackId={track.id} trackKind={track.kind} locked={track.locked}
                      visStart={on ? Math.max(c.start, view.start) : Infinity}
                      visEnd={on ? Math.min(c.start + c.duration, view.end) : Infinity} />
          )
        })}
        <TransitionZones track={track} view={near} onMenu={onMenu} />
        <DefectBands track={track} view={near} />
        <EventTicks track={track} />
      </div>
    </div>
  )
}

/** Run the detector, and mark a defect the detector missed.
 *
 * The manual mark deliberately reuses the in/out range (Shift+drag) instead of
 * a Ctrl-drag on the clip: Ctrl+drag over a clip body is how clips are handled,
 * and stealing it would break moving them. Without a range the playhead does.
 */
function DefectButtons() {
  const t = useT()
  const hasRuns = useEditor((s) => (s.project.voiceRuns?.length ?? 0) > 0)
  const hidden = useVoiceUi((s) => s.hidden)
  const [busy, setBusy] = useState(false)
  if (!hasRuns) return null

  /** Mark from the in/out range, or from the playhead when there is none. */
  const mark = async (kind: 'defect' | 'redo') => {
    const s = useEditor.getState()
    const run = targetRun()
    if (!run) return
    const r = s.range
    const a = r ? r.start : s.playhead
    const b = r ? r.end : s.playhead + 0.15
    // range/playhead are TIMELINE seconds; a defect lives in source time
    const found = s.project.tracks.flatMap((tr) => tr.clips)
      .find((c) => c.assetId === run.assetId && a < c.start + c.duration && b > c.start)
    if (!found) return
    setBusy(true)
    try {
      await addUserDefect(run.assetId, projectToSrc(found, a), projectToSrc(found, b), kind)
    } catch (e) {
      useVoiceUi.setState({ error: String((e as Error)?.message ?? e) })
      useDefectsUi.getState().setOpen(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button data-act="defects" title={t('dfButtonHint')}
              onClick={() => useDefectsUi.getState().setOpen(true)}>
        <Icon name="target" /> {t('dfButton')}
      </button>
      <button data-act="mark-defect" title={`${t('dfUserHint')} · ${t('dfDragHint')}`}
              disabled={busy} onClick={() => mark('defect')}>
        <Icon name="pencil" /> {t('dfUserAdd')}
      </button>
      <button data-act="mark-redo" title={t('dfRedoHint')} disabled={busy}
              onClick={() => mark('redo')}>
        <Icon name="again" /> {t('dfRedoAdd')}
      </button>
      <button className="icon-only" data-act="hide-defects"
              title={hidden ? t('dfShow') : t('dfHide')}
              aria-label={hidden ? t('dfShow') : t('dfHide')}
              aria-pressed={hidden}
              onClick={() => setDefectsHidden(!hidden)}>
        <Icon name={hidden ? 'eyeOff' : 'eye'} />
      </button>
    </>
  )
}

/** ttsqc's classes, for the flag. 'user' is ours, for a hand-placed mark. */
const DEFECT_LABEL: Record<string, TKey> = {
  insert: 'dfInsert', corrupt: 'dfCorrupt', missing: 'dfMissing',
  truncation: 'dfTruncation', stress: 'dfStress', misread: 'dfMisread',
  script_typo: 'dfTypo', region_fail: 'dfRegion', user: 'dfUser',
  // «заново» — это НЕ утверждение о дефекте: фраза перегенерируется, но в
  // корпус не идёт. Своя подпись, свой цвет и свой значок — иначе по метке не
  // отличить, попадёт ли она в обучение
  redo: 'dfRedoCls'
}

/**
 * Audio defects of a voice-over, drawn INSIDE the lane of the clip they belong
 * to — deliberately unlike markers (full-height green flags) and the range
 * (full-height blue band), because a defect is a property of one clip's audio,
 * not of the timeline. Violet is the one unused colour here.
 *
 * The bands themselves are pointer-transparent so dragging the clip underneath
 * still works (the trick `.tl-marker` uses); only the flag and the two phrase
 * edge handles take the mouse.
 */
function DefectBands({ track, view }: { track: Track; view: ViewWindow }) {
  const t = useT()
  const zoom = useEditor((s) => s.zoom)
  const defects = useEditor((s) => s.project.defects)
  const clips = track.clips
  const busy = useVoiceUi((s) => s.busy)
  const hidden = useVoiceUi((s) => s.hidden)
  const marking = useVoiceUi((s) => s.marking)
  const preview = marking && marking.trackId === track.id ? marking : null
  // every defect against every clip of the track — once per change of either,
  // not on every render (it ran on every scroll and zoom step)
  const all = useMemo(() => {
    const out: Array<{ d: AudioDefect; src: VisibleSpan; phrase: VisibleSpan | null; clipId: string }> = []
    if (!defects?.length) return out
    const byAsset = new Map<string, Clip[]>()
    for (const c of clips) if (c.assetId) byAsset.set(c.assetId, [...(byAsset.get(c.assetId) ?? []), c])
    for (const d of defects) {
      // «не дефект» — метка и выделение уходят с таймлайна. Сама запись остаётся
      // в проекте: это обучающий пример для детектора, и Ctrl+Z вернёт её вид.
      if (d.state === 'rejected') continue
      for (const clip of byAsset.get(d.assetId) ?? []) {
        const src = spanToProject(clip, d.src[0], d.src[1])
        if (!src) continue
        out.push({ d, src, phrase: spanToProject(clip, d.phrase.t0, d.phrase.t1), clipId: clip.id })
      }
    }
    return out
  }, [defects, clips])
  if (hidden) return null
  if (!defects?.length && !preview) return null
  const placed = all.filter(({ src, phrase }) =>
    (src.end > view.start && src.start < view.end) || (!!phrase && phrase.end > view.start && phrase.start < view.end))
  if (!placed.length && !preview) return null

  const dragEdge = (e: React.PointerEvent, d: AudioDefect, edge: 't0' | 't1', clip: Clip) => {
    e.stopPropagation()
    const st = useEditor.getState()
    st.pushHistory('hDefectEdge')
    const startX = e.clientX
    const from = d.phrase[edge]
    windowDrag(e, (_dx, ev) => {
      const s = useEditor.getState()
      const speed = clip.speed || 1
      const next = from + ((ev.clientX - startX) / s.zoom) * speed
      const cur = s.project.defects?.find((x) => x.id === d.id)
      if (!cur) return
      // the phrase must keep containing its defect — that invariant is what the
      // splice stands on, so the handle simply cannot be dragged past it
      const t0 = edge === 't0' ? Math.min(next, cur.src[0]) : cur.phrase.t0
      const t1 = edge === 't1' ? Math.max(next, cur.src[1]) : cur.phrase.t1
      s.updateDefect(d.id, {
        phrase: { ...cur.phrase, t0: Math.max(0, t0), t1, cut: ['fallback', 'fallback'] }
      })
    })
  }

  const dragSrc = (e: React.PointerEvent, d: AudioDefect, edge: 0 | 1, clip: Clip) => {
    e.stopPropagation()
    const st = useEditor.getState()
    st.pushHistory('hDefectEdge')
    const startX = e.clientX
    const from = d.src[edge]
    windowDrag(e, (_dx, ev) => {
      const s = useEditor.getState()
      const speed = clip.speed || 1
      const cur = s.project.defects?.find((x) => x.id === d.id)
      if (!cur) return
      const next = from + ((ev.clientX - startX) / s.zoom) * speed
      // дефект обязан остаться внутри своей фразы и не вывернуться наизнанку
      const lo = cur.phrase.t0
      const hi = cur.phrase.t1
      const src: [number, number] = edge === 0
        ? [Math.min(Math.max(next, lo), cur.src[1] - 0.02), cur.src[1]]
        : [cur.src[0], Math.max(Math.min(next, hi), cur.src[0] + 0.02)]
      s.updateDefect(d.id, { src })
    })
  }

  return (
    <>
      {preview && (
        <div className="adefect marking"
             style={{ left: Math.min(preview.from, preview.to) * zoom,
                      width: Math.max(3, Math.abs(preview.to - preview.from) * zoom) }} />
      )}
      {placed.map(({ d, src, phrase, clipId }) => {
        const clip = clips.find((c) => c.id === clipId)
        const working = busy[d.id] !== undefined
        const label = t(DEFECT_LABEL[d.cls ?? 'user'] ?? 'dfUser')
        const conf = d.confidence === undefined ? '' : ` ${d.confidence.toFixed(2)}`
        const redo = d.cls === 'redo'
        // прямо в подсказке: пойдёт эта отметка в обучение или нет
        const learns = redo ? t('dfNoLearn') : t('dfLearns')
        return (
          <div key={`${d.id}-${clipId}`}>
            {phrase && (
              <div
                className={`adefect-phrase ${d.state}`}
                style={{ left: phrase.start * zoom, width: Math.max(2, (phrase.end - phrase.start) * zoom) }}
              >
                {clip && !phrase.clippedIn && (
                  <span className="adefect-edge left"
                        title={t('dfEdgeTip')}
                        onPointerDown={(e) => dragEdge(e, d, 't0', clip)} />
                )}
                {clip && !phrase.clippedOut && (
                  <span className="adefect-edge right"
                        title={t('dfEdgeTip')}
                        onPointerDown={(e) => dragEdge(e, d, 't1', clip)} />
                )}
              </div>
            )}
            <div
              className={`adefect ${d.state} ${d.origin}${redo ? ' redo' : ''}` +
                `${working ? ' working' : ''}` +
                `${src.clippedIn ? ' clipped-in' : ''}${src.clippedOut ? ' clipped-out' : ''}`}
              data-defect={d.id}
              style={{ left: src.start * zoom, width: Math.max(3, (src.end - src.start) * zoom) }}
            >
              {clip && !src.clippedIn && (
                <span className="adefect-edge src left" title={t('dfSrcEdge')}
                      onPointerDown={(e) => dragSrc(e, d, 0, clip)} />
              )}
              {clip && !src.clippedOut && (
                <span className="adefect-edge src right" title={t('dfSrcEdge')}
                      onPointerDown={(e) => dragSrc(e, d, 1, clip)} />
              )}
            </div>
            <button
              className={`adefect-flag ${d.state} ${d.origin}${redo ? ' redo' : ''}` +
                `${working ? ' working' : ''}`}
              style={{ left: src.start * zoom }}
              title={`${label}${conf}\n${learns}\n${t(redo ? 'dfTipRedo' : 'dfTip')}` +
                `\n${(d.phrase.text || '').slice(0, 120)}`}
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                e.stopPropagation()
                if (!phrase) return
                // прослушать место — главное действие при разборе: ставим
                // диапазон на фразу и сразу запускаем
                const s = useEditor.getState()
                s.setRange({ start: phrase.start, end: phrase.end })
                s.setPlayhead(phrase.start)
                s.setPlaying(true)
              }}
              onClick={(e) => {
                e.stopPropagation()
                // Alt returns it to undecided — a mis-click must be cheap
                if (e.altKey) clearVerdict(d.id)
                else confirmDefect(d.id)
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                if (d.origin === 'user') useEditor.getState().removeDefects(d.id)
                else setVerdict(d.id, false)
              }}
            >
              {d.state === 'confirmed' || d.state === 'done'
                ? <Icon name="check" size={10} strokeWidth={3} />
                : d.state === 'failed'
                  ? <Icon name="alert" size={10} strokeWidth={2.5} />
                  : redo
                    ? <Icon name="again" size={10} strokeWidth={2.5} />
                    : d.origin === 'user'
                      ? <Icon name="pencil" size={10} strokeWidth={2.5} />
                      : <Icon name="diamond" size={10} strokeWidth={2.5} />}
            </button>
          </div>
        )
      })}
    </>
  )
}

/**
 * Vegas-style crossed overlap regions (badge picks the blend) plus junction
 * markers on butt joints (badge picks an AE-style edge transition pair).
 */
function TransitionZones({ track, view, onMenu }: { track: Track; view: ViewWindow; onMenu: (m: MenuState) => void }) {
  const t = useT()
  const zoom = useEditor((s) => s.zoom)
  const all = useMemo(() => trackOverlaps(track.clips), [track.clips])
  const zones = all.zones.filter((z) => z.to > view.start && z.from < view.end)
  const joints = all.joints.filter((j) => j.at > view.start && j.at < view.end)
  if (!zones.length && !joints.length) return null
  return (
    <>
      {zones.map((z) => {
        const tin = z.clip.transitionIn
        const type = tin && tin.duration <= 0.001 ? tin.type : 'crossfade'
        const def = TRANSITIONS.find((tr) => tr.id === type)
        const name = type === 'none' ? t('trNone') : t((def ?? TRANSITIONS[0]).nameKey)
        return (
          <div
            key={z.clip.id}
            className={`transition-zone ${type === 'none' ? 'cut' : ''}`}
            style={{ left: z.from * zoom, width: Math.max(2, (z.to - z.from) * zoom) }}
          >
            {track.kind === 'video' && (
              <button
                className="transition-badge"
                title={`${t('transition')}: ${name}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onMenu({ x: e.clientX, y: e.clientY, kind: 'transition', clipId: z.clip.id })
                }}
                aria-label={`${t('transition')}: ${name}`}
              >
                <Icon name="transition" size={12} />
              </button>
            )}
          </div>
        )
      })}
      {track.kind === 'video' &&
        joints.map((j) => {
          const tin = j.b.transitionIn
          const def = tin && tin.duration > 0.001
            ? EDGE_TRANSITIONS.find((e) => e.id === tin.type)
            : undefined
          return (
            <button
              key={`${j.a.id}-${j.b.id}`}
              className={`junction-badge ${def ? 'set' : ''}`}
              style={{ left: j.at * zoom }}
              title={`${t('edgeJunction')}${def ? ': ' + t(def.nameKey) : ''}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                onMenu({
                  x: e.clientX, y: e.clientY, kind: 'junction', clipIds: [j.a.id, j.b.id]
                })
              }}
              aria-label={t('edgeJunction')}
            >
              <Icon name="junction" size={12} />
            </button>
          )
        })}
    </>
  )
}

type DragMode = 'move' | 'in' | 'out'

interface DragState {
  mode: DragMode
  startX: number
  origStart: number
  origEnd: number
  origTrackId: string
  points: number[]
  /** original positions of all selected clips when group-dragging */
  group: { id: string; start: number; trackId: string; kind: Track['kind'] }[] | null
}

/**
 * The zoom the clips were last RENDERED at. During a zoom gesture only the CSS
 * variable --z (px per second, set on .tl-content) changes: every clip's
 * position and size are calc()s of it, so a zoom step is one style change and
 * a layout — not a React render of every clip (122 ms a step on a 1124-clip
 * project, in the dev build this editor runs in). What depends on the zoom in
 * any other way — which handles fit, the waveform's pixels — follows this
 * value, 150 ms after the zooming stops; until then a waveform is stretched.
 */
const useSettledZoom = create<{ z: number }>(() => ({ z: useEditor.getState().zoom }))
let settleTimer: ReturnType<typeof setTimeout> | undefined
let settleAtOnce = false
useEditor.subscribe((s, p) => {
  if (s.zoom === p.zoom) return
  clearTimeout(settleTimer)
  // a zoom gesture commits ONE change when it ends: settle in the same render
  if (settleAtOnce) useSettledZoom.setState({ z: s.zoom })
  else settleTimer = setTimeout(() => useSettledZoom.setState({ z: useEditor.getState().zoom }), 150)
})
/** a length in timeline seconds as CSS that follows the live zoom */
const zpx = (sec: number) => `calc(var(--z) * ${sec}px)`

/**
 * One clip. `visStart..visEnd` is the visible part of it (timeline seconds,
 * clipped to the clip): a clip that is entirely on screen gets the same pair on
 * every scroll, and memo() then skips it — only the clips at the edges redraw.
 */
const ClipView = memo(function ClipView({
  clip, trackId, trackKind, locked, laneHeight, visStart, visEnd, onMenu
}: {
  clip: Clip
  trackId: string
  trackKind: Track['kind']
  locked: boolean
  laneHeight: number
  visStart: number
  visEnd: number
  onMenu: (m: MenuState) => void
}) {
  const t = useT()
  const zoom = useSettledZoom((s) => s.z)
  const selected = useEditor((s) => s.selection.includes(clip.id))
  const asset = useEditor((s) =>
    clip.assetId ? s.project.assets.find((a) => a.id === clip.assetId) : undefined
  )
  const reversing = useReverseUi((s) => s.busy[clip.id]) // 0..1 or undefined
  const track = { id: trackId, kind: trackKind, locked }
  const waveRef = useRef<HTMLCanvasElement>(null)
  const [levelDrag, setLevelDrag] = useState<number | null>(null)
  // live ×N readout during a Ctrl speed drag; highlighted when snapped
  const [speedBadge, setSpeedBadge] =
    useState<{ x: number; y: number; speed: number; snapped: boolean } | null>(null)

  const w = clip.duration * zoom
  const speed = clip.speed || 1
  // After a cut, the first partial lap may be shorter than later laps.
  const sourceEnd = clip.kind === 'remotion' && clip.fragmentMeta
    ? clip.fragmentMeta.durationInFrames / clip.fragmentMeta.fps
    : asset && asset.kind !== 'image' ? asset.duration : Infinity
  const loopStart = clip.loopStart ?? clip.inPoint
  const natural = (sourceEnd - clip.inPoint) / speed
  const period = (sourceEnd - loopStart) / speed
  const loops = natural > 0 && period > 0 && clip.duration > natural + 1e-6

  // visible slice in clip-local px — waveform drawn 1:1 with device pixels
  const margin = 64
  const vis0 = Math.max(0, Math.floor((visStart - clip.start) * zoom) - margin)
  const vis1 = Math.min(w, Math.ceil((visEnd - clip.start) * zoom) + margin)
  const visW = Math.max(0, Math.round(vis1 - vis0))

  useEffect(() => {
    const canvas = waveRef.current
    if (!canvas || !asset || visW <= 0) return
    const wf = getWaveform(asset)
    if (!wf) return
    const dpr = window.devicePixelRatio || 1
    const cw = Math.round(visW * dpr)
    const ch = Math.round((laneHeight - 16) * dpr)
    if (canvas.width !== cw) canvas.width = cw
    if (canvas.height !== ch) canvas.height = ch
    const ctx = canvas.getContext('2d')!
    ctx.clearRect(0, 0, cw, ch)
    const span = Math.max(1e-9, asset.duration - loopStart)
    const mid = ch / 2
    const cols = waveColumns(wf, { cw, vis0, dpr, zoom, speed, inPoint: clip.inPoint, loopStart, span })
    // one path per colour, filled once: switching fillStyle for every column
    // was a large share of the redraw
    const peaks = new Path2D()
    const rmsPath = new Path2D()
    for (let x = 0; x < cw; x++) {
      const ph = Math.max(1, Math.min(1, (cols.peak[x] * wf.norm) / 255) * mid)
      const rh = Math.max(1, Math.min(1, (cols.rms[x] * wf.norm) / 255) * mid)
      peaks.rect(x, mid - ph, 1, ph * 2)
      rmsPath.rect(x, mid - rh, 1, rh * 2)
    }
    ctx.fillStyle = token('--c-wave-peak')
    ctx.fill(peaks)
    ctx.fillStyle = token('--c-wave-rms')
    ctx.fill(rmsPath)
  }, [asset, zoom, vis0, visW, clip.inPoint, loopStart, clip.start, speed, laneHeight])

  // -------------------------------------------------------------- main drag
  // window-level listeners: the clip element remounts when it crosses to
  // another track mid-drag, which would kill pointer capture
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (track.locked || e.button !== 0) return
    e.stopPropagation()
    const st = useEditor.getState()
    const linkedIds = withLinked(st.project, [clip.id])
    if (e.ctrlKey) {
      // Ctrl+drag near EITHER edge = speed (Vegas-style time stretch) —
      // the same gesture as the extend handles, but forgiving about where
      // exactly the clip is grabbed
      const rect = e.currentTarget.getBoundingClientRect()
      const lx = e.clientX - rect.left
      if (w > 24 && asset && asset.kind !== 'image') {
        if (lx > rect.width - 14) {
          startExtendDrag('right')(e)
          return
        }
        if (lx < 14) {
          startExtendDrag('left')(e)
          return
        }
      }
      const toggleSelection = () => {
        const s = useEditor.getState()
        const sel = new Set(s.selection)
        if (sel.has(clip.id)) linkedIds.forEach((id) => sel.delete(id))
        else linkedIds.forEach((id) => sel.add(id))
        s.select([...sel])
      }

      // On a voice-over clip Ctrl+DRAG marks a span for the defect detector —
      // the gesture the work actually needs. A Ctrl+CLICK (no movement) still
      // toggles the selection exactly as before, so nothing is taken away.
      const run = clip.assetId
        ? st.project.voiceRuns?.find((r) => r.assetId === clip.assetId)
        : undefined
      if (run) {
        const box = e.currentTarget.getBoundingClientRect()
        const atX = (x: number) => {
          const s = useEditor.getState()
          const t = clip.start + (x - box.left) / s.zoom
          return Math.min(clip.start + clip.duration, Math.max(clip.start, t))
        }
        const from = atX(e.clientX)
        let moved = false
        useVoiceUi.setState({ marking: { trackId: track.id, from, to: from } })
        windowDrag(e, (_dx, ev) => {
          if (Math.abs(ev.clientX - e.clientX) > 3) moved = true
          useVoiceUi.setState({ marking: { trackId: track.id, from, to: atX(ev.clientX) } })
        }, () => {
          const m = useVoiceUi.getState().marking
          useVoiceUi.setState({ marking: null })
          if (!moved || !m || Math.abs(m.to - m.from) < 0.02) {
            toggleSelection()
            return
          }
          const a = Math.min(m.from, m.to)
          const b = Math.max(m.from, m.to)
          addUserDefect(clip.assetId!, projectToSrc(clip, a), projectToSrc(clip, b))
            .catch((err) => {
              useVoiceUi.setState({ error: String((err as Error)?.message ?? err) })
              useDefectsUi.getState().setOpen(true)
            })
        })
        return
      }
      toggleSelection()
      return
    }
    if (!selected) st.select(linkedIds)

    const rect = e.currentTarget.getBoundingClientRect()
    const lx = e.clientX - rect.left
    const mode: DragMode = lx < 8 && w > 24 ? 'in' : lx > rect.width - 8 && w > 24 ? 'out' : 'move'
    const grabTime = clip.start + lx / st.zoom

    const sel = new Set(withLinked(st.project, useEditor.getState().selection))
    const group = mode === 'move' && sel.size > 1 && sel.has(clip.id)
      ? st.project.tracks.flatMap((tr) => tr.clips
          .filter((c) => sel.has(c.id))
          .map((c) => ({ id: c.id, start: c.start, trackId: tr.id, kind: tr.kind })))
      : null
    const earliest = group?.reduce((min, g) => Math.min(min, g.start), Infinity) ?? 0
    const lanes = {
      video: st.project.tracks.filter((t) => t.kind === 'video'),
      audio: st.project.tracks.filter((t) => t.kind === 'audio')
    }
    const laneIndex = new Map<string, number>()
    for (const list of Object.values(lanes)) list.forEach((t, i) => laneIndex.set(t.id, i))

    // keep the grabbed position as a snap target so the clip can come home
    const points = snapPoints(st.project, group ? group.map((g) => g.id) : clip.id, st.playhead)
    points.push(clip.start, clip.start + clip.duration)

    const d: DragState = {
      mode,
      startX: e.clientX,
      origStart: clip.start,
      origEnd: clip.start + clip.duration,
      origTrackId: track.id,
      points,
      group
    }
    const clipId = clip.id

    const onMove = (ev: PointerEvent) => {
      const s = useEditor.getState()
      const dt = (ev.clientX - d.startX) / s.zoom
      const origDur = d.origEnd - d.origStart

      if (d.mode === 'move') {
        let ns = d.origStart + dt
        // snap whichever edge actually found a target (closest wins); detect
        // "snapped" by comparing snapTime's input and output directly so
        // float round-trips can't fake a zero-distance candidate
        const nsEnd = ns + origDur
        const c1 = snapTime(ns, d.points, s.zoom)
        const cEnd = snapTime(nsEnd, d.points, s.zoom)
        const d1 = c1 !== ns ? Math.abs(c1 - ns) : Infinity
        const d2 = cEnd !== nsEnd ? Math.abs(cEnd - nsEnd) : Infinity
        if (d1 <= d2 && d1 < Infinity) ns = c1
        else if (d2 < Infinity) ns = cEnd - origDur
        // hovered lane (live track switch without releasing the button)
        let hoverId: string | null = null
        for (const el of document.elementsFromPoint(ev.clientX, ev.clientY)) {
          const id = (el as HTMLElement).dataset?.lane
          if (id) {
            hoverId = id
            break
          }
        }
        if (d.group) {
          // the group stops when its EARLIEST clip reaches 0: clamped one by
          // one (setClipStarts), it piled up there instead (kadr#24)
          const delta = Math.max(ns - d.origStart, -earliest)
          // shift the whole group across tracks by the grabbed clip's offset
          // within its own track kind (audio partners move in parallel)
          const hovered = hoverId ? lanes[track.kind].find((t) => t.id === hoverId) : undefined
          const offset = hovered ? laneIndex.get(hovered.id)! - laneIndex.get(d.origTrackId)! : 0
          s.setClipStarts(d.group.map((g) => {
            const dst = lanes[g.kind][laneIndex.get(g.trackId)! + offset]
            return { id: g.id, start: g.start + delta, trackId: dst && !dst.locked ? dst.id : g.trackId }
          }))
          return
        }
        const f = findClip(s.project, clipId)
        if (!f) return
        const targetTrack = hoverId ?? f.track.id
        if (f.track.id !== targetTrack || Math.abs(f.clip.start - ns) > 1e-6) {
          s.moveClip(clipId, targetTrack, Math.max(0, ns))
        }
      } else if (d.mode === 'in') {
        s.trimClip(clipId, 'in', snapTime(d.origStart + dt, d.points, s.zoom))
      } else {
        s.trimClip(clipId, 'out', snapTime(d.origEnd + dt, d.points, s.zoom))
      }
    }
    const startX = e.clientX
    const startY = e.clientY
    let moved = false
    windowDrag(e, (_dx, ev) => {
      if (!moved) {
        if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) <= 3) return
        st.pushHistory(mode === 'move' ? 'hMove' : 'hTrim')
        moved = true
      }
      onMove(ev)
    }, () => {
      // A simple click must not create an undo record or discard redo.
      if (!moved && mode === 'move') useEditor.getState().setPlayhead(grabTime)
    })
  }

  // ------------------------------------------------------------ fade drags
  const startFadeDrag = (which: 'fadeIn' | 'fadeOut') => (e: React.PointerEvent<HTMLDivElement>) => {
    if (track.locked || e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const st = useEditor.getState()
    if (!selected) st.select(withLinked(st.project, [clip.id]))
    st.pushHistory('hFade')
    const f0 = (which === 'fadeIn' ? clip.fadeIn : clip.fadeOut) ?? 0
    windowDrag(e, (dx) => {
      const s = useEditor.getState()
      const f = findClip(s.project, clip.id)
      if (!f) return
      const raw = which === 'fadeIn' ? f0 + dx / s.zoom : f0 - dx / s.zoom
      const v = Math.max(0, Math.min(f.clip.duration, raw))
      s.updateClip(clip.id, { [which]: v < 0.06 ? 0 : v } as Partial<Clip>)
    })
  }

  // ---------------------------------------------------- extend/speed drag
  // Works from BOTH clip ends. Right: the start stays put (resize = loop-
  // extend, Ctrl = speed). Left: the RIGHT edge stays anchored (resize =
  // trim-in, Ctrl = speed with the start moving instead).
  const startExtendDrag = (edge: 'left' | 'right') =>
    (e: React.PointerEvent<HTMLDivElement>) => {
    if (track.locked || e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const st = useEditor.getState()
    if (!selected) st.select(withLinked(st.project, [clip.id]))
    const speedMode = e.ctrlKey && !!asset && asset.kind !== 'image'
    const leftTrim = edge === 'left' && !speedMode
    st.pushHistory(speedMode ? 'hSpeed' : leftTrim ? 'hTrim' : 'hResize')
    const origStart = clip.start
    const origEnd = clip.start + clip.duration
    const origDur = clip.duration
    const origSpeed = speed
    const minimum = minClipDuration(st.project.fps)
    // exclude the linked twin from snap targets — it follows the drag
    const points = snapPoints(st.project, withLinked(st.project, [clip.id]), st.playhead)
    windowDrag(e, (dx, ev) => {
      const s = useEditor.getState()
      const dt = dx / s.zoom
      if (speedMode) {
        // same source span, new tempo — no looping; keyframes/fades rescale
        // along, and the linked audio/video partner changes tempo too
        const srcSpan = origDur * origSpeed
        let nd = edge === 'right'
          ? Math.max(minimum, origDur + dt)
          : Math.min(origEnd, Math.max(minimum, origDur - dt)) // start may not go below 0
        // snap within ~16 px: to round multipliers AND to the edges of the
        // other clips / the playhead — the closest candidate wins
        let snapped = false
        let bestGap = 16 / s.zoom
        let snapNd = nd
        const consider = (candNd: number) => {
          const gap = Math.abs(candNd - nd)
          if (candNd >= minimum && gap < bestGap) {
            bestGap = gap
            snapNd = candNd
            snapped = true
          }
        }
        for (const cand of SPEED_SNAPS) consider(srcSpan / cand)
        // the MOVING edge lands on a timeline point
        for (const p of points) consider(edge === 'right' ? p - origStart : origEnd - p)
        if (snapped) nd = snapNd
        const nspeed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, srcSpan / nd))
        setSpeedBadge({ x: ev.clientX, y: ev.clientY, speed: nspeed, snapped })
        s.setClipSpeed(clip.id, nspeed, srcSpan / nspeed,
          edge === 'left' ? origEnd - srcSpan / nspeed : undefined)
      } else if (leftTrim) {
        // same semantics as dragging the clip's left trim edge: content
        // stays in place, inPoint compensates, source start clamps
        s.trimClip(clip.id, 'in', snapTime(origStart + dt, points, s.zoom))
      } else {
        let nd = Math.max(minimum, origDur + dt)
        // sticky zone at the natural (source) length
        if (isFinite(natural) && Math.abs(nd - natural) < 10 / s.zoom) nd = natural
        const snapped = snapTime(origStart + nd, points, s.zoom) - origStart
        if (snapped >= minimum && Math.abs(snapped - nd) < 10 / s.zoom) nd = snapped
        s.setClipDuration(clip.id, nd) // linked partner follows
      }
    }, () => setSpeedBadge(null))
  }

  // rubber band: opacity for video clips, gain for audio clips
  const isAudio = track.kind === 'audio'
  const levelMax = isAudio ? 2 : 1
  const level = isAudio ? evalAnim(clip.gain, 0) : evalAnim(clip.transform?.opacity, 0)
  const levelPad = 7
  const levelUsable = Math.max(4, laneHeight - 8 - levelPad * 2)
  const levelY = levelPad + (1 - Math.min(levelMax, Math.max(0, level)) / levelMax) * levelUsable

  const startLevelDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (track.locked || e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const st = useEditor.getState()
    st.pushHistory('hEdit')
    const l0 = level
    setLevelDrag(l0)
    windowDrag(
      e,
      (_dx, ev) => {
        // vertical drag; windowDrag gives dx, use ev for dy
        const dy = ev.clientY - (e.clientY as number)
        const nl = Math.min(levelMax, Math.max(0, l0 - (dy / levelUsable) * levelMax))
        setLevelDrag(nl)
        const s = useEditor.getState()
        const f = findClip(s.project, clip.id)
        if (!f) return
        if (isAudio) s.updateClip(clip.id, { gain: { ...f.clip.gain, value: nl } })
        else s.updateClip(clip.id, {
          transform: { ...f.clip.transform, opacity: { ...f.clip.transform.opacity, value: nl } }
        })
      },
      () => setLevelDrag(null)
    )
  }

  const isText = clip.kind === 'text'
  const fadeIn = clip.fadeIn ?? 0
  const fadeOut = clip.fadeOut ?? 0
  const cls = `clip ${track.kind} ${selected ? 'selected' : ''} ${isText ? 'text-clip' : ''} ${clip.kind === 'remotion' ? 'remotion-clip' : ''}`
  // A clip a few pixels wide shows nothing but its colour: its handles, level
  // line, label and waveform can be neither seen nor grabbed. Zoomed out on a
  // long project that is most of them (a 19-minute project: ~600 clips on
  // screen, most of them short sounds) and all that DOM was rebuilt on every
  // zoom step. It stays one element — selectable, draggable, with its menu.
  const tiny = w < 6

  // edge (tip) transitions: AE-style effects on the clip head/tail
  const tipIn = clip.transitionIn && clip.transitionIn.duration > 0.001 ? clip.transitionIn : null
  const tipOut = clip.transitionOut && clip.transitionOut.duration > 0.001 ? clip.transitionOut : null
  // drawn as long as they PLAY: a clip shorter than its tips shares them out
  const tips = tipSpans(clip)
  const openTipMenu = (edge: 'in' | 'out') => (e: React.MouseEvent) => {
    e.stopPropagation()
    onMenu({ x: e.clientX, y: e.clientY, kind: 'edge', clipId: clip.id, edge })
  }

  const loopMarks: number[] = []
  if (loops) {
    // Bound the DOM by the visible width even for very short loops.
    const step = Math.max(1, Math.ceil(1 / (period * zoom)))
    const first = Math.max(0, Math.ceil((vis0 / zoom - natural) / period / step))
    const end = Math.min(clip.duration, vis1 / zoom)
    for (let k = first; natural + k * step * period < end; k++) loopMarks.push(natural + k * step * period)
  }

  // fade handles ride along the fade boundary: max(0, min(w − 12, fade·zoom − 5))
  const fadeInX = `clamp(0px, calc(var(--z) * ${fadeIn}px - 5px), calc(var(--z) * ${clip.duration}px - 12px))`
  const fadeOutX = `clamp(0px, calc(var(--z) * ${fadeOut}px - 5px), calc(var(--z) * ${clip.duration}px - 12px))`

  const onDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    useEditor.getState().setAnimClip(clip.id)
  }
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const st = useEditor.getState()
    if (!st.selection.includes(clip.id)) st.select(withLinked(st.project, [clip.id]))
    onMenu({
      x: e.clientX, y: e.clientY, kind: 'clip',
      clipId: clip.id, linked: !!clip.linkId, trackKind: track.kind
    })
  }
  if (tiny) {
    return (
      <div
        className={cls}
        data-clip={clip.id}
        style={{ left: zpx(clip.start), width: `max(4px, ${zpx(clip.duration)})` }}
        title={clip.label ?? asset?.name}
        onPointerDown={onPointerDown}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
      />
    )
  }
  return (
    <div
      className={cls}
      data-clip={clip.id}
      style={{ left: zpx(clip.start), width: `max(4px, ${zpx(clip.duration)})` }}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      {track.kind === 'video' && asset?.thumbnail && !isText && (
        <img className="clip-thumb" src={asset.thumbnail} alt="" draggable={false} />
      )}
      {track.kind === 'video' && !isText && w > 90 && (asset?.thumbnailEnd || asset?.thumbnail) && (
        <img
          className="clip-thumb end"
          src={asset.thumbnailEnd ?? asset.thumbnail}
          alt=""
          draggable={false}
        />
      )}
      {track.kind === 'audio' && visW > 0 && (
        <canvas ref={waveRef} className="clip-wave" style={{ left: zpx(vis0 / zoom), width: zpx(visW / zoom) }} />
      )}
      <div
        className="level-hit"
        style={{ top: levelY - 4 }}
        title={`${Math.round(level * 100)}%`}
        onPointerDown={startLevelDrag}
      >
        <div className="level-line" />
      </div>
      {levelDrag !== null && (
        <div className="level-badge" style={{ top: Math.max(0, levelY - 22) }}>
          {Math.round(levelDrag * 100)}%
        </div>
      )}
      {fadeIn > 0 && <div className="fade-shade left" style={{ width: zpx(fadeIn) }} />}
      {fadeOut > 0 && <div className="fade-shade right" style={{ width: zpx(fadeOut) }} />}
      {loopMarks.map((x) => (
        <div key={x} className="loop-mark" style={{ left: zpx(x) }} title="loop" />
      ))}
      <span className="clip-label">
        {clip.kind === 'remotion' && <Icon name="atom" size={11} />}
        {clip.linkId && <Icon name="link" size={11} />}
        <span>
          {isText ? `T: ${clip.text}` : clip.label}
          {speed !== 1 ? ` ×${speed.toFixed(2)}` : ''}
        </span>
        {loops && <Icon name="loop" size={11} />}
        {reversing !== undefined
          ? <><Spinner size={11} /> {Math.round(reversing * 100)}%</>
          : asset?.reverseOf
            ? <Icon name="rewind" size={11} />
            : null}
      </span>
      {reversing !== undefined && (
        <div className="reverse-progress" style={{ width: `${Math.round(reversing * 100)}%` }} />
      )}
      {tipIn && <div className="tip-strip left" style={{ width: zpx(tips.tin) }} />}
      {tipOut && <div className="tip-strip right" style={{ width: zpx(tips.tout) }} />}
      {track.kind === 'video' && w > 40 && (
        <>
          <div
            className={`clip-tip left ${tipIn ? 'set' : ''}`}
            title={t('edgeTipHint')}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={openTipMenu('in')}
          />
          <div
            className={`clip-tip right ${tipOut ? 'set' : ''}`}
            title={t('edgeTipHint')}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={openTipMenu('out')}
          />
        </>
      )}
      <div className="trim-handle left" />
      <div className="trim-handle right" />
      {w > 30 && (
        <>
          <div
            className="fade-handle left"
            style={{ left: fadeInX }}
            title="Fade in"
            onPointerDown={startFadeDrag('fadeIn')}
          />
          <div
            className="fade-handle right"
            style={{ right: fadeOutX }}
            title="Fade out"
            onPointerDown={startFadeDrag('fadeOut')}
          />
          <div
            className="extend-handle"
            title="Drag: resize/loop · Ctrl: speed"
            onPointerDown={startExtendDrag('right')}
          />
          <div
            className="extend-handle left"
            title="Drag: resize · Ctrl: speed"
            onPointerDown={startExtendDrag('left')}
          />
        </>
      )}
      {speedBadge && createPortal(
        <div
          className={speedBadge.snapped ? 'speed-badge snapped' : 'speed-badge'}
          style={{ left: speedBadge.x + 14, top: speedBadge.y - 30 }}
        >
          ×{speedBadge.speed.toFixed(2)}
        </div>,
        document.body
      )}
    </div>
  )
})
