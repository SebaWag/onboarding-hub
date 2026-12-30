import { useRef, useState, useEffect, useCallback } from 'react'
import { CaptureClock } from '../lib/capture/captureClock'

export type BackgroundMode = 'none' | 'color' | 'image' | 'blur' | 'matrix'

export interface BackgroundOption {
  mode: BackgroundMode
  color?: string
  image?: string
  label: string
  thumbnail?: string
}

/** Track de canvas capaz de forzar un frame explícito (`requestFrame`). */
interface RequestFrameTrack extends MediaStreamTrack {
  requestFrame?: () => void
}

// --- Background Definitions ---
export const BACKGROUNDS: BackgroundOption[] = [
  { mode: 'none', label: 'Sin fondo', color: '#000000' },
  // Colores sólidos
  { mode: 'color', color: '#09090b', label: 'Oscuro' },
  { mode: 'color', color: '#1e293b', label: 'Oficina' },
  { mode: 'color', color: '#0f172a', label: 'Profesional' },
  { mode: 'color', color: '#451a03', label: 'Cálido' },
  { mode: 'color', color: '#0c4a6e', label: 'Playa' },
  { mode: 'color', color: '#f8fafc', label: 'Blanco' },
  // Imágenes reales
  { mode: 'image', image: '/backgrounds/office-traditional.jpg', label: 'Oficina Ejecutiva', thumbnail: '/backgrounds/office-traditional.jpg' },
  { mode: 'image', image: '/backgrounds/office-harvey.jpg', label: 'Harvey Specter', thumbnail: '/backgrounds/office-harvey.jpg' },
  { mode: 'image', image: '/backgrounds/office-futuristic.jpg', label: 'Oficina Futurista', thumbnail: '/backgrounds/office-futuristic.jpg' },
  { mode: 'image', image: '/backgrounds/office-library.jpg', label: 'Biblioteca', thumbnail: '/backgrounds/office-library.jpg' },
  // Fondos del Lab — Fuera del Lab (canal YouTube)
  { mode: 'image', image: '/backgrounds/lab-servidores.jpg', label: 'Lab: Servidores', thumbnail: '/backgrounds/lab-servidores.jpg' },
  { mode: 'image', image: '/backgrounds/lab-terminal.jpg', label: 'Lab: Terminal', thumbnail: '/backgrounds/lab-terminal.jpg' },
  { mode: 'image', image: '/backgrounds/lab-taller.jpg', label: 'Lab: Taller', thumbnail: '/backgrounds/lab-taller.jpg' },
  // Efecto Matrix
  { mode: 'matrix', label: 'Matrix Rain' },
]

// Matrix effect characters
const MATRIX_CHARS = '01アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン'

// === CAPTURA v4: constantes de rendimiento ===
// FPS objetivo del pipeline. El frame se fuerza con captureTrack.requestFrame(),
// así que se mantiene incluso con la pestaña oculta (donde rAF/setInterval mueren).
const BG_FPS = 30
// Tope del procesamiento pesado (segmentación): ~18 fps máx para no saturar el
// main thread. Entre frames pesados se redibuja la última composición cacheada.
const HEAVY_FRAME_MIN_MS = 1000 / 18
/** Rango de confianza en el que el borde de la persona pasa de transparente a opaco. */
const MASK_LO = 0.35
const MASK_HI = 0.7
/**
 * Ancho al que se le pasa el frame al segmentador.
 *
 * CLAVE: MediaPipe devuelve la máscara a la resolución del frame de ENTRADA. Si
 * se le pasa el video 1080p, devuelve una máscara de 1920x1080 (~2M de valores)
 * y hay que construir un ImageData de 8 MB + recorrer 2M de píxeles por
 * actualización, decenas de veces por segundo: el hilo principal se satura y el
 * canvas deja de emitir frames (la cámara se "congela" en la grabación).
 * El modelo trabaja internamente a baja resolución igual, así que segmentar a
 * 512 px no pierde calidad apreciable.
 */
const SEG_WIDTH = 512
/** Tope de ancho de la máscara cacheada. */
const MASK_MAX_W = 256
/** Presupuesto por frame compuesto. Si se excede, el siguiente va directo. */
const FRAME_BUDGET_MS = 26

/**
 * Carrera contra reloj: si una promesa no resuelve en `ms`, rechaza.
 * Evita que un modelo que no carga (red/WASM/delegate) deje el fondo colgado.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout de carga del modelo')), ms)),
  ])
}

export function useBackgroundRemoval() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const bgRef = useRef<BackgroundOption>({ mode: 'none', label: 'Sin fondo' })
  const bgImageRef = useRef<HTMLImageElement | null>(null)
  const segmenterRef = useRef<any>(null)
  const bodypixNetRef = useRef<any>(null)
  const matrixDropsRef = useRef<{ x: number; y: number; speed: number }[]>([])
  // === CAPTURA v4: control del pipeline ===
  const clockRef = useRef<CaptureClock | null>(null)
  const captureTrackRef = useRef<RequestFrameTrack | null>(null)
  const isModelReadyRef = useRef<boolean>(false)
  const isRunningRef = useRef<boolean>(false)
  // Evita apilar varias segmentaciones asíncronas (BodyPix) sin terminar.
  const busyRef = useRef<boolean>(false)
  // === CAPTURA v5: composición en GPU con máscara cacheada ===
  // La máscara se actualiza a ~18 fps, pero el frame se recompone a 30 fps con
  // el video en vivo. Antes se cacheaba el FRAME compuesto y se repetía en los
  // frames saltados por el throttle: eso producía tirones cuando había fondo.
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const personCanvasRef = useRef<HTMLCanvasElement | null>(null)
  // Canvas reducido que se le pasa al segmentador (ver SEG_WIDTH).
  const segCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const maskReadyRef = useRef<boolean>(false)
  const lastMaskAtRef = useRef<number>(0)
  // Última vez que se PIDIÓ segmentar (el throttle se mide al pedir).
  const lastSegAtRef = useRef<number>(0)
  // Costo del último frame compuesto. Si se pasa del presupuesto, el frame
  // siguiente se resuelve con el video directo para que el stream siga
  // emitiendo: mejor un fondo imperfecto que una cámara congelada.
  const lastComposeMsRef = useRef<number>(0)
  const bodypixFrameRef = useRef<number>(0)
  // Marca de tiempo del `busy`. Si el callback del modelo nunca responde, sin
  // esto quedaria trabado en true y la mascara dejaria de refrescarse.
  const busyAtRef = useRef<number>(0)
  const [processedStream, setProcessedStream] = useState<MediaStream | null>(null)
  const [isModelReady, setIsModelReady] = useState(false)
  const [background, setBackground] = useState<BackgroundOption>({ mode: 'none', label: 'Sin fondo' })
  const [modelLoading, setModelLoading] = useState(false)

  // Initialize MediaPipe ImageSegmenter (selfie segmentation, GPU)
  useEffect(() => {
    let cancelled = false
    const init = async () => {
      setModelLoading(true)
      try {
        const visionModule = await import('@mediapipe/tasks-vision')
        // OJO: @mediapipe/tasks-vision NO exporta `SelfieSegmenter` (ese nombre
        // no existe) → el código anterior siempre fallaba aquí y caía a BodyPix.
        // La tarea correcta es `ImageSegmenter`.
        const { ImageSegmenter, FilesetResolver } = visionModule
        if (cancelled) return

        // WASM y modelo servidos desde /public/mediapipe (nada de CDN).
        // El fileset .wasm/.js NO se versiona en git: scripts/sync-mediapipe-wasm.mjs
        // lo copia desde node_modules/@mediapipe/tasks-vision/wasm antes de cada
        // `dev` y cada `build` (predev/prebuild). Asi el glue de JS y el WASM son
        // siempre la misma version por construccion: si el paquete sube, el
        // binario sube con el. Antes se cargaba desde jsdelivr con la version
        // escrita a mano, y ambos podian desincronizarse -> el segmentador
        // fallaba en runtime.
        const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm')
        if (cancelled) return

        const segmenterPromise = ImageSegmenter.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: '/mediapipe/models/selfie_segmenter.tflite',
            // delegate: 'CPU' a propósito.
            // Con 'GPU' el segmentado bloquea el hilo principal de forma
            // patológica cuando el navegador no tiene aceleración real (medido:
            // la página deja de responder y el canvas no emite frames, o sea
            // exactamente el síntoma de "cámara congelada"). Con CPU la llamada
            // cuesta ~13 ms a 512 px de entrada, entra holgado a 16-18 fps y es
            // determinista en cualquier máquina.
            delegate: 'CPU',
          },
          runningMode: 'VIDEO',
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        })
        segmenterRef.current = await withTimeout(segmenterPromise, 12000)

        if (!cancelled) {
          setIsModelReady(true)
          setModelLoading(false)
          console.log('[BgRemoval] ✅ MediaPipe ImageSegmenter listo')
        }
      } catch (err) {
        console.warn('[BgRemoval] MediaPipe no disponible, intentando BodyPix...', err)
        // Attempt 2: BodyPix (TensorFlow.js) — segmentación de PERSONA COMPLETA
        try {
          await import('@tensorflow/tfjs')
          const bodyPix = await import('@tensorflow-models/body-pix')
          if (cancelled) return
          bodypixNetRef.current = await bodyPix.load({
            architecture: 'MobileNetV1',
            outputStride: 16,
            multiplier: 0.75,
            quantBytes: 2,
          })
          if (!cancelled) {
            setIsModelReady(true)
            setModelLoading(false)
            console.log('[BgRemoval] ✅ BodyPix listo (persona completa)')
            return
          }
        } catch (err2) {
          console.warn('[BgRemoval] BodyPix no disponible, usando fallback por color:', err2)
          setIsModelReady(false)
          setModelLoading(false)
        }
      }
    }
    init()
    return () => { cancelled = true }
  }, [])

  // Matrix rain initializer
  const initMatrix = (w: number, h: number) => {
    const cols = Math.floor(w / 14)
    matrixDropsRef.current = Array.from({ length: cols }, (_, i) => ({
      x: i * 14,
      y: Math.random() * h,
      speed: 1 + Math.random() * 3,
    }))
  }

  const drawMatrix = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.05)'
    ctx.fillRect(0, 0, w, h)
    if (matrixDropsRef.current.length === 0) initMatrix(w, h)
    ctx.font = '14px monospace'
    ctx.fillStyle = '#00ff41'
    matrixDropsRef.current.forEach((drop) => {
      const char = MATRIX_CHARS[Math.floor(Math.random() * MATRIX_CHARS.length)]
      ctx.fillText(char, drop.x, drop.y)
      drop.y += drop.speed
      if (drop.y > h + 20) { drop.y = -20; drop.speed = 1 + Math.random() * 3 }
    })
  }

  const drawBgImage = (ctx: CanvasRenderingContext2D, w: number, h: number, src: string) => {
    let img = bgImageRef.current
    if (!img || img.dataset.src !== src) {
      img = new Image()
      img.crossOrigin = 'anonymous'
      img.src = src
      img.dataset.src = src
      bgImageRef.current = img
    }
    if (img.complete && img.naturalWidth > 0) {
      ctx.drawImage(img, 0, 0, w, h)
    } else {
      ctx.fillStyle = '#1e293b'
      ctx.fillRect(0, 0, w, h)
    }
  }

  const drawBackground = (ctx: CanvasRenderingContext2D, w: number, h: number, bg: BackgroundOption) => {
    if (bg.mode === 'image' && bg.image) {
      drawBgImage(ctx, w, h, bg.image)
    } else if (bg.color) {
      ctx.fillStyle = bg.color
      ctx.fillRect(0, 0, w, h)
    }
  }

  /** Devuelve (o crea) un canvas reutilizable con el tamaño pedido. */
  const ensureCanvas = (
    ref: { current: HTMLCanvasElement | null },
    w: number,
    h: number
  ): HTMLCanvasElement => {
    let c = ref.current
    if (!c) {
      c = document.createElement('canvas')
      ref.current = c
    }
    if (c.width !== w || c.height !== h) {
      c.width = w
      c.height = h
    }
    return c
  }

  /**
   * Convierte la máscara del modelo en un canvas que solo tiene ALFA (el RGB
   * queda en 0, porque `destination-in` usa únicamente el canal alfa).
   *
   * El alfa se calcula con smoothstep entre MASK_LO y MASK_HI en vez de un
   * umbral duro: eso es lo que elimina el borde "tipo calcomanía".
   */
  const updateMask = (values: ArrayLike<number>, mw: number, mh: number) => {
    if (mw <= 0 || mh <= 0) return
    // Tope de resolución de la máscara cacheada: si el modelo devuelve una
    // máscara grande (p. ej. a resolución del frame), se remuestrea por saltos.
    // El contorno lo suaviza después el escalado bilineal del canvas.
    const step = Math.max(1, Math.ceil(mw / MASK_MAX_W))
    const tw = Math.max(1, Math.ceil(mw / step))
    const th = Math.max(1, Math.ceil(mh / step))

    const canvas = ensureCanvas(maskCanvasRef, tw, th)
    const mctx = canvas.getContext('2d')
    if (!mctx) return

    const img = mctx.createImageData(tw, th)
    const out = img.data
    const span = MASK_HI - MASK_LO

    for (let y = 0; y < th; y++) {
      const srcRow = Math.min(mh - 1, y * step) * mw
      let j = y * tw * 4 + 3
      for (let x = 0; x < tw; x++, j += 4) {
        const v = values[srcRow + Math.min(mw - 1, x * step)]
        let a = 0
        if (v >= MASK_HI) {
          a = 255
        } else if (v > MASK_LO) {
          const t = (v - MASK_LO) / span
          a = (t * t * (3 - 2 * t) * 255) | 0 // smoothstep
        }
        out[j] = a
      }
    }

    mctx.putImageData(img, 0, 0)
    maskReadyRef.current = true
    lastMaskAtRef.current = performance.now()
  }

  /**
   * Pide una segmentación si corresponde. NO bloquea el frame: cuando el modelo
   * responde actualiza la máscara, y ese mismo frame ya se recompone con ella.
   */
  const scheduleSegmentation = (video: HTMLVideoElement, now: number) => {
    // Si hay una segmentación en vuelo, esperar. Pero si lleva más de 1 s sin
    // responder se asume colgada y se permite reintentar (no bloquear el fondo).
    if (busyRef.current && now - busyAtRef.current < 1000) return
    if (now - lastSegAtRef.current < HEAVY_FRAME_MIN_MS) return
    lastSegAtRef.current = now

    const segmenter = segmenterRef.current
    if (segmenter) {
      busyRef.current = true
      busyAtRef.current = now
      try {
        // Se segmenta sobre un canvas reducido, NO sobre el video a resolución
        // completa: MediaPipe devuelve la máscara al tamaño de la entrada, así
        // que pasarle 1080p obligaba a procesar 2M de valores por actualización
        // y saturaba el hilo principal (causa del congelamiento).
        const vw = video.videoWidth || SEG_WIDTH
        const vh = video.videoHeight || Math.round(SEG_WIDTH * 9 / 16)
        const sw = Math.min(SEG_WIDTH, Math.max(1, vw))
        const sh = Math.max(1, Math.round(sw * vh / vw))
        const segCanvas = ensureCanvas(segCanvasRef, sw, sh)
        const sctx = segCanvas.getContext('2d')
        if (!sctx) {
          busyRef.current = false
          return
        }
        sctx.drawImage(video, 0, 0, sw, sh)

        segmenter.segmentForVideo(segCanvas, now, (result: any) => {
          try {
            const mask = result?.confidenceMasks?.[0]
            if (mask) {
              updateMask(mask.getAsFloat32Array(), mask.width, mask.height)
              // Liberar la máscara en WASM. Sin esto se filtra memoria durante
              // grabaciones largas y el rendimiento se degrada con los minutos.
              mask.close?.()
            }
          } finally {
            busyRef.current = false
          }
        })
      } catch {
        busyRef.current = false
      }
      return
    }

    const net = bodypixNetRef.current
    if (!net) return
    bodypixFrameRef.current++
    if (bodypixFrameRef.current % 2 !== 0) return
    busyRef.current = true
    busyAtRef.current = now
    net
      .segmentPerson(video, {
        flipHorizontal: false,
        internalResolution: 'medium',
        segmentationThreshold: 0.7,
      })
      .then((seg: any) => updateMask(seg.data, seg.width, seg.height))
      .catch(() => {
        /* noop */
      })
      .finally(() => {
        busyRef.current = false
      })
  }

  /**
   * Compone fondo + persona usando el canvas del navegador (GPU):
   * dibuja el video y lo recorta con `destination-in` contra la máscara
   * escalada. Además de ser mucho más rápido que recorrer píxeles en JS, el
   * reescalado bilineal de la máscara aporta el antialias del contorno.
   */
  const composeFrame = (
    ctx: CanvasRenderingContext2D,
    video: HTMLVideoElement,
    w: number,
    h: number,
    bg: BackgroundOption
  ) => {
    drawBackground(ctx, w, h, bg)

    const person = ensureCanvas(personCanvasRef, w, h)
    const pctx = person.getContext('2d')
    if (!pctx) return
    pctx.globalCompositeOperation = 'source-over'
    pctx.clearRect(0, 0, w, h)
    pctx.drawImage(video, 0, 0, w, h)

    const maskCanvas = maskCanvasRef.current
    if (maskReadyRef.current && maskCanvas && maskCanvas.width > 0) {
      pctx.globalCompositeOperation = 'destination-in'
      pctx.imageSmoothingEnabled = true
      pctx.imageSmoothingQuality = 'high'
      pctx.drawImage(maskCanvas, 0, 0, w, h)
      pctx.globalCompositeOperation = 'source-over'
    }

    ctx.drawImage(person, 0, 0, w, h)
  }

  /**
   * Renderiza UN frame y fuerza su captura en el stream.
   * Es invocado por el CaptureClock (worker), así que funciona con la pestaña
   * oculta. SIEMPRE llama a requestFrame() para que el stream nunca se congele.
   */
  const renderFrame = useCallback(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas || video.videoWidth === 0) {
      captureTrackRef.current?.requestFrame?.()
      return
    }

    const ctx = canvas.getContext('2d')
    if (!ctx) {
      captureTrackRef.current?.requestFrame?.()
      return
    }

    const activeBg = bgRef.current
    const w = canvas.width
    const h = canvas.height

    if (activeBg.mode === 'none') {
      ctx.drawImage(video, 0, 0, w, h)
    } else if (activeBg.mode === 'matrix') {
      drawMatrix(ctx, w, h)
      ctx.drawImage(video, 0, 0, w, h)
    } else if (isModelReadyRef.current && (segmenterRef.current || bodypixNetRef.current)) {
      // 1) Pedir máscara nueva si toca. Es asíncrono: no frena este frame.
      scheduleSegmentation(video, performance.now())
      // 2) Recomponer SIEMPRE con el video en vivo + la última máscara.
      //    Esto es lo que elimina el tirón: la persona se mueve a 30 fps y solo
      //    el contorno se refresca a ~18 fps. Antes se repetía el frame
      //    compuesto cacheado, y eso se veía como micro-saltos.
      // Watchdog: si el frame anterior se pasó del presupuesto, este se dibuja
      // barato (video directo). Evita que una máquina lenta termine con el
      // canvas sin emitir frames, que es el síntoma de "cámara congelada".
      const overBudget = lastComposeMsRef.current > FRAME_BUDGET_MS
      if (maskReadyRef.current && !overBudget) {
        const t0 = performance.now()
        composeFrame(ctx, video, w, h, activeBg)
        lastComposeMsRef.current = performance.now() - t0
      } else {
        // Primera máscara todavía no disponible: fondo + video sin recortar.
        drawBackground(ctx, w, h, activeBg)
        ctx.drawImage(video, 0, 0, w, h)
      }
    } else {
      // Modelo no listo → video directo. Nunca bloquear el frame con el
      // fallback píxel a píxel (eso era parte del problema original).
      ctx.drawImage(video, 0, 0, w, h)
    }

    // Forzar la captura del frame recién compuesto (clave para pestaña oculta).
    captureTrackRef.current?.requestFrame?.()
  }, [])

  // Sincronizar el ref con el state del modelo
  useEffect(() => {
    isModelReadyRef.current = isModelReady
  }, [isModelReady])

  const startBackgroundRemoval = async (cameraStream: MediaStream): Promise<MediaStream | null> => {
    if (!cameraStream) return null

    // Limpiar estado previo
    clockRef.current?.stop()
    if (canvasRef.current?.parentNode) {
      canvasRef.current.parentNode.removeChild(canvasRef.current)
    }
    canvasRef.current = null

    const video = document.createElement('video')
    video.srcObject = cameraStream
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    videoRef.current = video

    // Resolución: la del track de cámara (hasta 1080p), no un 640x480 fijo.
    // El compositor de grabación es 1920x1080, así que un canvas de 640x480 se
    // escalaba 3x y la grabación con fondo se veía notablemente más suave que
    // sin fondo. Este era el motivo principal de la diferencia de calidad.
    const settings = cameraStream.getVideoTracks()[0]?.getSettings?.() ?? {}
    // Tope de resolución del canvas de proceso. Medido: a 1080p la composición
    // (drawImage + destination-in sobre 2M de píxeles) consume ~30 ms por frame
    // sin aceleración real, no alcanza para 30 fps y el hilo se satura hasta
    // dejar de emitir frames. A 720p entra holgado y sigue siendo 4x la
    // resolución del 640x480 original.
    const MAX_W = 1280
    let cw = Math.round(settings.width ?? 1280)
    let ch = Math.round(settings.height ?? 720)
    if (cw > MAX_W) {
      ch = Math.round(ch * (MAX_W / cw))
      cw = MAX_W
    }
    // Los codificadores de video piden dimensiones pares.
    cw -= cw % 2
    ch -= ch % 2

    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    canvas.style.position = 'fixed'
    canvas.style.top = '-9999px'
    canvas.style.left = '-9999px'
    document.body.appendChild(canvas)
    canvasRef.current = canvas

    matrixDropsRef.current = []
    await video.play()

    // captureStream(0): NO captura por compositor; cada frame se fuerza con
    // requestFrame(). Así la captura no depende de que la pestaña sea visible.
    // OJO: captureStream(0) NO sirve fuera de Chrome/Safari: con frameRate 0 la
    // captura ocurre SOLO al llamar requestFrame(), y Firefox NO implementa
    // CanvasCaptureMediaStreamTrack.requestFrame (0 frames -> cámara congelada).
    // Usamos captura automática a BG_FPS y ADEMÁS forzamos requestFrame() cuando
    // el navegador lo soporte (Chrome) para máxima determinismo.
    const stream = canvas.captureStream(BG_FPS)
    const captureTrack = stream.getVideoTracks()[0] as RequestFrameTrack | undefined
    captureTrackRef.current = captureTrack ?? null
    setProcessedStream(stream)

    // Arrancar el reloj (worker → inmune al throttling de pestaña oculta)
    isRunningRef.current = true
    lastMaskAtRef.current = 0
    maskReadyRef.current = false
    maskCanvasRef.current = null
    clockRef.current = new CaptureClock()
    clockRef.current.start(BG_FPS, renderFrame)
    // Primer frame inmediato
    renderFrame()

    return stream
  }

  const changeBackground = (option: BackgroundOption) => {
    bgRef.current = option
    setBackground(option)
  }

  const cleanup = () => {
    console.log('[BgRemoval] 🧹 cleanup: deteniendo reloj de captura')
    isRunningRef.current = false
    clockRef.current?.stop()
    clockRef.current = null
    captureTrackRef.current = null
    busyRef.current = false
    if (canvasRef.current?.parentNode) {
      canvasRef.current.parentNode.removeChild(canvasRef.current)
    }
    if (videoRef.current) {
      videoRef.current.pause()
      videoRef.current.srcObject = null
    }
    canvasRef.current = null
    videoRef.current = null
    maskCanvasRef.current = null
    personCanvasRef.current = null
    maskReadyRef.current = false
    lastMaskAtRef.current = 0
    setProcessedStream(null)
  }

  useEffect(() => () => cleanup(), [])

  return {
    processedStream,
    isModelReady,
    modelLoading,
    background,
    changeBackground,
    startBackgroundRemoval,
    cleanup,
    backgrounds: BACKGROUNDS,
  }
}
