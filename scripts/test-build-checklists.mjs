#!/usr/bin/env node
/**
 * Test of the build checklist upgrade (migration 0073), part of `npm test`:
 * the pure rules (file kinds, quantities, item %, deadline and Apply wording),
 * the 3D readers (STL, OBJ, GLB with three.js; STEP converted with
 * occt-import-js, as the browser does) and that the screens are wired.
 */
import { readFileSync } from 'node:fs'
import { createRequire, register } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
register(
  'data:text/javascript,' +
    encodeURIComponent(
      "export async function resolve(s, c, next) { try { return await next(s, c) } catch (e) { if (s.startsWith('.') && !/\\.[a-z]+$/.test(s)) return next(s + '.ts', c); throw e } }",
    ),
)
const bc = await import(pathToFileURL(join(root, 'src/lib/buildChecklists.ts')).href)
const m3d = await import(pathToFileURL(join(root, 'src/lib/model3d.ts')).href)
let failed = 0
const check = (ok, what) => {
  if (ok) console.log(`  ✓ ${what}`)
  else {
    failed++
    console.error(`  ✗ ${what}`)
  }
}

console.log('Build checklists: rules')
check(bc.modelFormat('Frame.STL') === 'stl' && bc.modelFormat('a.stp') === 'step' && bc.modelFormat('b.step') === 'step', '3D formats by file name (STL, STP, STEP)')
check(bc.modelFormat('drawing.pdf') === null && !bc.isModelFile('photo.jpg'), 'PDFs and photos are not 3D files')
check(bc.isReference({ name: 'x.jpg', tag: 'reference', is_photo: true }) && !bc.isReference({ name: 'x.pdf', tag: 'reference', content_type: 'application/pdf' }), '“Should look like” = a picture labelled reference')
check(bc.quantityText(4, 'pcs') === '4 pcs' && bc.quantityText('2.5000', ' m ') === '2.5 m' && bc.quantityText(null, 'pcs') === '' && bc.quantityText(3, null) === '3', 'quantity and unit wording')
const open = { finished_at: null }
const done = { finished_at: '2026-12-09T12:00:00Z' }
check(bc.itemPercent(open, [done, done, done]) === 75, 'an item with 3 of 3 sub-items done and itself open is 75 %')
check(bc.itemPercent(done, []) === 100 && bc.itemPercent(open, []) === 0, 'an item without sub-items is 0 or 100 %')
check(bc.dueDaysText(2).includes('2 working days') && bc.dueDaysText(1).includes('1 working day ') && bc.dueDaysText(null) === '', 'deadline wording')
check(bc.applySummary({ checklists: 0, added: 0, updated: 0, removed: 0, kept_done: 0, kept_started: 0 }).startsWith('No open checklists'), 'Apply: nothing to change')
const s = bc.applySummary({ checklists: 1, added: 1, updated: 1, removed: 1, kept_done: 1, kept_started: 0 })
check(s === '1 open checklist: 1 item added, 1 updated, 1 taken off (nobody had started them), 1 already complete kept as they were.', `Apply summary: ${s}`)
const words = [s, bc.dueDaysText(3), ...bc.FILE_TAGS.map((t) => t.label)].join(' ')
check(!/\btick/i.test(words) && !/!/.test(words), 'no “tick” and no exclamation marks')

console.log('3D files')
const stl = `solid t
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 1 0 0
vertex 0 1 0
endloop
endfacet
facet normal 0 0 1
outer loop
vertex 1 0 0
vertex 1 1 0
vertex 0 1 0
endloop
endfacet
endsolid t
`
const buf = (text) => new TextEncoder().encode(text).buffer
check(m3d.countTriangles(await m3d.parseModel(buf(stl), 'stl')) === 2, 'STL: 2 triangles read')
const obj = 'v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n'
check(m3d.countTriangles(await m3d.parseModel(buf(obj), 'obj')) === 2, 'OBJ: a square becomes 2 triangles')
// A minimal GLB: one triangle.
{
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const bin = Buffer.from(positions.buffer)
  const json = JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: bin.length }],
    buffers: [{ byteLength: bin.length }],
  })
  const jsonBuf = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, ' '))
  const total = 12 + 8 + jsonBuf.length + 8 + bin.length
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(total, 8)
  const c1 = Buffer.alloc(8)
  c1.writeUInt32LE(jsonBuf.length, 0)
  c1.writeUInt32LE(0x4e4f534a, 4)
  const c2 = Buffer.alloc(8)
  c2.writeUInt32LE(bin.length, 0)
  c2.writeUInt32LE(0x004e4942, 4)
  const glb = Buffer.concat([head, c1, jsonBuf, c2, bin])
  try {
    const scene = await m3d.parseModel(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.length), 'glb')
    check(m3d.countTriangles(scene) === 1, 'GLB: 1 triangle read')
  } catch (e) {
    check(false, `GLB read: ${e.message}`)
  }
}
// STEP: the same converter the browser loads.
{
  const require = createRequire(import.meta.url)
  const occt = await require('occt-import-js')()
  const file = readFileSync(join(root, 'node_modules/occt-import-js/test/testfiles/rounded-cube/rounded-cube.step'))
  const group = m3d.stepToGroup(occt.ReadStepFile(new Uint8Array(file), null))
  check(m3d.countTriangles(group) > 50, `STEP: a rounded cube converted to ${m3d.countTriangles(group)} triangles`)
  let msg = ''
  try {
    m3d.stepToGroup({ success: true, meshes: [] })
  } catch (e) {
    msg = e.message
  }
  check(msg.includes('assembly'), 'STEP without shapes of its own: explained in plain words')
  try {
    m3d.stepToGroup({ success: false, meshes: [] })
  } catch (e) {
    msg = e.message
  }
  check(msg.includes('could not be read'), 'unreadable STEP: explained in plain words')
}

console.log('Screens')
const read = (p) => readFileSync(join(root, p), 'utf8')
const card = read('src/components/boards/CardDialog.tsx')
check(/CompareDialog/.test(card) && /SignOffDialog/.test(card) && /board_checklist_item/.test(card), 'card window: compare, sign-off and item files')
const admin = read('src/pages/admin/BuildChecklistsPage.tsx')
check(/apply_build_checklist_to_open/.test(admin) && /p_apply: false/.test(admin), 'Admin: Apply to Open Checklists previews first')
check(/build_checklist_item/.test(admin) && /build_checklist'/.test(admin) && /parent_id/.test(admin), 'Admin: item files, whole-list files and sub-items')
check(/View in 3D/.test(read('src/components/files/FilesPanel.tsx')), 'files: View in 3D')
const mig = read('supabase/migrations/0073_build_checklist_upgrade.sql')
for (const t of ['build_checklists', 'checklist_photo_compares', 'checklist_item_results']) check(mig.includes(`alter publication supabase_realtime add table public.${t};`), `${t} is live`)

if (failed) {
  console.error(`\n${failed} build checklist check(s) failed.`)
  process.exit(1)
}
console.log('\nBuild checklist checks passed.')
