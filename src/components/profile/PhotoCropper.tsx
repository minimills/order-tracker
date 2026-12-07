// @permission-scope settings.profile, admin.users
/* Shown only inside ProfileForm, which is drawn with <Can permission="settings.profile" level="edit"> (Settings) or on Admin → Users. */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { buttonClass, secondaryButtonClass } from '../form'
import { decodeImage, type Decoded } from '../../lib/files'
import { cropSquare, type Crop } from '../../lib/profile'

const STAGE = 256

/**
 * Crop a photo to a circle: drag the picture (or use the arrow keys) to
 * place it, and the slider (or + and −) to zoom. Nothing is saved until
 * "Save Photo".
 */
export default function PhotoCropper({ file, busy, progress, onCancel, onSave }: { file: File; busy: boolean; progress: number | null; onCancel: () => void; onSave: (crop: Crop) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [img, setImg] = useState<Decoded | null>(null)
  const [failed, setFailed] = useState(false)
  const [crop, setCrop] = useState<Crop>({ x: 0.5, y: 0.5, zoom: 1 })
  const drag = useRef<{ x: number; y: number; crop: Crop } | null>(null)

  useEffect(() => {
    let alive = true
    let made: Decoded | null = null
    decodeImage(file).then((d) => {
      if (!alive) return d?.close()
      made = d
      if (d) setImg(d)
      else setFailed(true)
    })
    return () => {
      alive = false
      made?.close()
    }
  }, [file])

  // Draw what will be inside the circle (and a dimmed corner outside it).
  useEffect(() => {
    const c = canvas.current
    if (!c || !img) return
    const ratio = window.devicePixelRatio || 1
    c.width = STAGE * ratio
    c.height = STAGE * ratio
    const g = c.getContext('2d')!
    const { sx, sy, side } = cropSquare(img.width, img.height, crop)
    g.clearRect(0, 0, c.width, c.height)
    g.drawImage(img.source, sx, sy, side, side, 0, 0, c.width, c.height)
    g.fillStyle = 'rgba(15, 23, 42, 0.55)'
    g.beginPath()
    g.rect(0, 0, c.width, c.height)
    g.arc(c.width / 2, c.height / 2, c.width / 2 - ratio, 0, Math.PI * 2, true)
    g.fill('evenodd')
    g.strokeStyle = '#ffffff'
    g.lineWidth = 2 * ratio
    g.beginPath()
    g.arc(c.width / 2, c.height / 2, c.width / 2 - ratio, 0, Math.PI * 2)
    g.stroke()
  }, [img, crop])

  /** Keeps the circle on the picture. */
  function clamp(next: Crop): Crop {
    if (!img) return next
    const zoom = Math.min(5, Math.max(1, next.zoom))
    const { sx, sy, side } = cropSquare(img.width, img.height, { ...next, zoom })
    return { zoom, x: (sx + side / 2) / img.width, y: (sy + side / 2) / img.height }
  }

  function moveBy(dxStage: number, dyStage: number, from: Crop) {
    if (!img) return
    const { side } = cropSquare(img.width, img.height, from)
    const k = side / (canvas.current?.clientWidth || STAGE)
    setCrop(clamp({ ...from, x: from.x - (dxStage * k) / img.width, y: from.y - (dyStage * k) / img.height }))
  }

  function onPointerDown(e: PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, crop }
  }
  function onPointerMove(e: PointerEvent<HTMLCanvasElement>) {
    if (!drag.current) return
    moveBy(e.clientX - drag.current.x, e.clientY - drag.current.y, drag.current.crop)
  }
  function onKey(e: KeyboardEvent<HTMLCanvasElement>) {
    const step = e.shiftKey ? 40 : 10
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }
    if (moves[e.key]) {
      e.preventDefault()
      moveBy(moves[e.key][0], moves[e.key][1], crop)
    } else if (e.key === '+' || e.key === '=') setCrop(clamp({ ...crop, zoom: crop.zoom + 0.1 }))
    else if (e.key === '-') setCrop(clamp({ ...crop, zoom: crop.zoom - 0.1 }))
  }

  if (failed)
    return (
      <div className="space-y-2 text-sm">
        <p className="text-red-700">This picture cannot be read. Choose a JPEG or PNG photo.</p>
        <button type="button" className={secondaryButtonClass} onClick={onCancel}>
          Cancel
        </button>
      </div>
    )

  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600">Drag the photo to place your face inside the circle, and zoom with the slider. Arrow keys and + / − also work.</p>
      <canvas
        ref={canvas}
        tabIndex={0}
        role="img"
        aria-label="Photo crop area"
        className="keep-light aspect-square w-[min(16rem,100%)] cursor-move touch-none rounded-md bg-slate-200 focus:ring-2 focus:ring-blue-500 focus:outline-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onKeyDown={onKey}
      />
      <label className="flex max-w-[16rem] items-center gap-2">
        Zoom
        <input
          type="range"
          min={1}
          max={5}
          step={0.05}
          value={crop.zoom}
          disabled={!img}
          onChange={(e) => setCrop(clamp({ ...crop, zoom: Number(e.target.value) }))}
          className="flex-1"
          aria-label="Zoom"
        />
      </label>
      {progress !== null && (
        <div className="h-1.5 max-w-[16rem] overflow-hidden rounded bg-slate-200" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-blue-600" style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={!img || busy} onClick={() => onSave(crop)}>
          {busy ? 'Saving…' : 'Save Photo'}
        </button>
        <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}
