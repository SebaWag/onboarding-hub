#!/usr/bin/env node
/**
 * Sincroniza los WASM de MediaPipe desde node_modules a public/mediapipe/wasm.
 *
 * Por qué existe:
 * Los .wasm + .js del fileset de @mediapipe/tasks-vision se cargan en runtime
 * por URL (`FilesetResolver.forVisionTasks(basePath)`), así que tienen que estar
 * servidos como estáticos. Copiarlos a mano al repo generaba dos problemas:
 *
 *   1. 33 MB de binarios versionados en git.
 *   2. Deriva de versión: el paquete se actualiza y los WASM quedan atrás (o al
 *      revés). El build no lo detecta y el segmentador falla en runtime.
 *
 * Copiándolos en cada build, la versión del JS y la del WASM son siempre la
 * misma por construcción.
 *
 * Se ejecuta automáticamente antes de `dev` y `build` (scripts predev/prebuild).
 */
import { cpSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const pkgDir = join(root, 'node_modules', '@mediapipe', 'tasks-vision')
const src = join(pkgDir, 'wasm')
const dest = join(root, 'public', 'mediapipe', 'wasm')

if (!existsSync(src)) {
  console.error(
    `[mediapipe] No existe ${src}.\n` +
      '[mediapipe] Ejecuta `npm install` antes de build/dev.'
  )
  process.exit(1)
}

const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version

// Se borra el destino antes de copiar: entre versiones cambia el set de
// archivos (1.3.0, por ejemplo, eliminó los builds `nosimd`). Sin esto quedarían
// WASM viejos huérfanos que el navegador podría llegar a pedir.
rmSync(dest, { recursive: true, force: true })
cpSync(src, dest, { recursive: true })

const files = readdirSync(dest)
const mb = (
  files.reduce((acc, f) => acc + statSync(join(dest, f)).size, 0) /
  (1024 * 1024)
).toFixed(1)

console.log(
  `[mediapipe] wasm ${version} -> public/mediapipe/wasm (${files.length} archivos, ${mb} MB)`
)
