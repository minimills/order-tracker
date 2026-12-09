// @live-exempt shows one file chosen by the person; nothing to reload.
/**
 * The 3D viewer (migration 0073): STL, OBJ, GLB / GLTF and STEP files from
 * R2 shown in the browser. Drag to rotate, scroll or pinch to zoom, right-drag
 * or two fingers to move. three.js and the STEP converter are loaded only
 * when a model is opened. Always opened from inside a FilesPanel or a
 * checklist item, which check the file permission.
 */
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Modal, secondaryButtonClass } from '../form'
import { fileLinks, openFile } from '../../lib/files'
import { modelFormat } from '../../lib/buildChecklists'
import { formatBytes } from '../../lib/fileRules'
import { ACTION } from '../../lib/wording'

type Props = { fileId: string; name: string; size?: number; onClose: () => void }

/* @rendered-inside-can */
export default function ModelViewer({ fileId, name, size, onClose }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const handle = useRef<{ reset: () => void; dispose: () => void } | null>(null)
  const format = modelFormat(name)
  const [state, setState] = useState<{ phase: 'loading' | 'ready' | 'failed'; text: string }>({
    phase: 'loading',
    text: format === 'step' ? 'Converting the STEP file. The first one takes a little longer.' : 'Loading the 3D model.',
  })

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        if (!format) throw new Error('This file is not a 3D model the viewer can show.')
        const url = (await fileLinks([fileId]))[fileId]
        if (!url) throw new Error('This file is no longer available.')
        const res = await fetch(url)
        if (!res.ok) throw new Error('The file could not be downloaded. Check the connection and try again.')
        const data = await res.arrayBuffer()
        const m = await import('../../lib/model3d')
        const object = await m.parseModel(data, format)
        if (!live || !host.current) return
        const h = m.mountViewer(host.current, object)
        handle.current = h
        const s = h.size
        setState({ phase: 'ready', text: `${h.triangles.toLocaleString('en-CA')} triangles · about ${fmt(s.x)} × ${fmt(s.y)} × ${fmt(s.z)} model units` })
      } catch (e) {
        if (live) setState({ phase: 'failed', text: (e as Error).message || 'The model could not be shown.' })
      }
    })()
    return () => {
      live = false
      handle.current?.dispose()
      handle.current = null
    }
  }, [fileId, format])

  return (
    <Modal
      title={name}
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className={secondaryButtonClass} disabled={state.phase !== 'ready'} onClick={() => handle.current?.reset()}>
            Reset View
          </button>
          <button type="button" className={secondaryButtonClass} onClick={() => openFile(fileId, true).catch((e: Error) => toast.error(e.message))}>
            Download
          </button>
          <button type="button" className={secondaryButtonClass} onClick={onClose}>
            {ACTION.close}
          </button>
        </>
      }
    >
      <div className="relative h-[60vh] min-h-[16rem] overflow-hidden rounded-md border border-slate-200 bg-slate-100 keep-light" ref={host} data-print="keep">
        {state.phase !== 'ready' && (
          <p className={`absolute inset-0 flex items-center justify-center p-6 text-center text-sm ${state.phase === 'failed' ? 'text-red-700' : 'text-slate-600'}`}>
            {state.text}
          </p>
        )}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        {state.phase === 'ready' && `${state.text}. `}
        Drag to rotate, scroll or pinch to zoom, right-drag or drag with two fingers to move.
        {size ? ` File size ${formatBytes(size)}.` : ''}
      </p>
    </Modal>
  )
}

function fmt(n: number) {
  return n >= 100 ? Math.round(n).toString() : (Math.round(n * 10) / 10).toString()
}
