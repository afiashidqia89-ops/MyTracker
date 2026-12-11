/* =============================================================
   MyTracker — overlay PDF resolusi tinggi (gaya Avenza Maps)
   -------------------------------------------------------------
   Masalah: PDF diraster sekali saat kalibrasi (canvas maks 600px)
   dan ditampilkan sebagai L.imageOverlay statis. Saat peta di-zoom,
   gambar kecil itu diregangkan sehingga terlihat pecah.

   Solusi (seperti Avenza): byte asli PDF disimpan saat impor, lalu
   layer dinamis me-render ULANG hanya area yang terlihat pada
   resolusi layar (devicePixelRatio) setiap kali zoom berubah cukup
   besar. Hasil: teks & garis peta tetap tajam di semua tingkat zoom.

   - Render hanya region yang terlihat  -> memori selalu terkendali
   - Canvas lama dipakai selama render  -> tanpa kedipan/lompatan
   - Posisi pakai koordinat layer Leaflet -> pan tetap mulus
   - Ambang 1.5x + batas 16 MP per render -> aman untuk WebView Android
   ============================================================= */
(function () {
  'use strict'

  if (typeof L === 'undefined' || typeof pdfjsLib === 'undefined') return

  const MAX_TOTAL_PX = 16 * 1024 * 1024   // batas total piksel per render (±16 MP)
  const MAX_SIDE_PX = 8192                // batas sisi terpanjang canvas
  const SCALE_STEP = 1.5                  // render ulang bila kebutuhan resolusi berubah >1.5x
  const PAD = 0.35                        // margin layar ekstra agar pan tidak langsung re-render
  const DEBOUNCE_MS = 120

  /* ---------- Simpan byte asli PDF saat impor & kalibrasi ---------- */
  let pdfBytesPending = null
  if (typeof openPdfCalibrationModal === 'function') {
    const originalOpenPdf = openPdfCalibrationModal
    window.openPdfCalibrationModal = async function (file) {
      const buffer = await file.arrayBuffer()
      pdfBytesPending = buffer.slice(0)
      return originalOpenPdf({
        name: file.name,
        arrayBuffer: function () { return Promise.resolve(buffer.slice(0)) }
      })
    }
  }
  if (typeof dbPut === 'function') {
    const originalDbPut = dbPut
    window.dbPut = async function (store, item) {
      if (store === 'layers' && item && item.type === 'pdf' && item.pdfData && pdfBytesPending) {
        item.pdfData.pdfBytes = pdfBytesPending.slice(0)
      }
      return originalDbPut(store, item)
    }
  }

  /* ---------- Geometri kalibrasi (px canvas kalibrasi <-> lat/lng) ---------- */
  function calibScales(pdfData) {
    const p1 = pdfData.p1, p2 = pdfData.p2
    if (!p1 || !p2) return null
    const scaleLatY = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
    const scaleLngX = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
    return { p1, scaleLatY, scaleLngX }
  }
  function geoCorners(pdfData) {
    const s = calibScales(pdfData)
    if (!s || (s.scaleLatY === 0 && s.scaleLngX === 0)) return null
    return [[0, 0], [pdfData.width, 0], [pdfData.width, pdfData.height], [0, pdfData.height]]
      .map(([px, py]) => [s.p1.lat + s.scaleLatY * (py - s.p1.py), s.p1.lng + s.scaleLngX * (px - s.p1.px)])
  }
  function calPxFromLatLng(pdfData, s, lat, lng) {
    return {
      x: s.scaleLngX !== 0 ? s.p1.px + (lng - s.p1.lng) / s.scaleLngX : 0,
      y: s.scaleLatY !== 0 ? s.p1.py + (lat - s.p1.lat) / s.scaleLatY : 0
    }
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v }

  const documentCache = new WeakMap()
  function getPdfDocument(pdfData) {
    if (!pdfData.pdfBytes) return Promise.resolve(null)
    let cache = documentCache.get(pdfData)
    if (!cache) {
      // PDF.js dapat "mengambil alih" buffer -> selalu berikan salinan
      cache = { promise: pdfjsLib.getDocument({ data: pdfData.pdfBytes.slice(0) }).promise }
      documentCache.set(pdfData, cache)
    }
    return cache.promise
  }

  /* ---------- Layer dinamis ---------- */
  const HighResolutionPdfLayer = L.Layer.extend({
    initialize(layer) {
      this.layer = layer
      this.pdfData = layer.pdfData
      this.renderId = 0
      this.renderTimer = null
      this.busy = false
      this.pending = false
      this.lastRect = null      // area (geo) yang tercakup bitmap saat ini
      this.lastScale = 0        // device px per 1 px canvas kalibrasi pada render terakhir
    },

    onAdd(map) {
      this.map = map
      this.pane = map.getPane('dynamic-pdf-pane') || map.createPane('dynamic-pdf-pane')
      this.pane.style.zIndex = 430
      this.canvas = L.DomUtil.create('canvas', 'dynamic-pdf-overlay', this.pane)
      this.canvas.style.position = 'absolute'
      this.canvas.style.pointerEvents = 'none'
      this.canvas.style.imageRendering = 'auto'
      map.on('moveend zoomend resize viewreset', this.schedule, this)
      this.schedule()
    },

    onRemove(map) {
      map.off('moveend zoomend resize viewreset', this.schedule, this)
      clearTimeout(this.renderTimer)
      if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas)
      this.canvas = null
      this.renderId++
    },

    getBounds() {
      const corners = geoCorners(this.pdfData)
      return corners ? L.latLngBounds(corners) : null
    },

    schedule() {
      if (!this.map) return
      clearTimeout(this.renderTimer)
      this.renderTimer = setTimeout(() => this.render(), DEBOUNCE_MS)
    },

    /* Posisikan canvas mengikuti area bitmap yang sedang dirender.
       Posisi memakai koordinat layer sehingga ikut bergerak saat pan
       dan ikut terskala saat animasi zoom (perilaku seperti tile raster). */
    _place() {
      if (!this.map || !this.canvas || !this.lastRect) return
      const r = this.lastRect
      const nw = this.map.latLngToLayerPoint(L.latLng(r.north, r.west))
      const se = this.map.latLngToLayerPoint(L.latLng(r.south, r.east))
      L.DomUtil.setPosition(this.canvas, L.point(Math.min(nw.x, se.x), Math.min(nw.y, se.y)))
      this.canvas.style.width = Math.abs(se.x - nw.x) + 'px'
      this.canvas.style.height = Math.abs(se.y - nw.y) + 'px'
    },

    async render() {
      if (!this.map || !this.canvas || !this.pdfData || !this.pdfData.pdfBytes) return
      if (this.busy) { this.pending = true; return }
      this.busy = true
      const renderId = ++this.renderId
      try {
        const pdf = await getPdfDocument(this.pdfData)
        if (!pdf || renderId !== this.renderId || !this.canvas) return
        const page = await pdf.getPage(1)
        if (renderId !== this.renderId || !this.canvas) return

        const full = this.getBounds()
        if (!full) return
        const view = this.map.getBounds().pad(PAD)
        const south = Math.max(view.getSouth(), full.getSouth())
        const west = Math.max(view.getWest(), full.getWest())
        const north = Math.min(view.getNorth(), full.getNorth())
        const east = Math.min(view.getEast(), full.getEast())
        if (north <= south || east <= west) return   // PDF di luar layar

        const s = calibScales(this.pdfData)
        const W = this.pdfData.width, H = this.pdfData.height
        const a = calPxFromLatLng(this.pdfData, s, north, west)
        const b = calPxFromLatLng(this.pdfData, s, south, east)
        const x0 = clamp(Math.min(a.x, b.x), 0, W), x1 = clamp(Math.max(a.x, b.x), 0, W)
        const y0 = clamp(Math.min(a.y, b.y), 0, H), y1 = clamp(Math.max(a.y, b.y), 0, H)
        if (x1 - x0 < 1 || y1 - y0 < 1) return

        const nw = this.map.latLngToContainerPoint(L.latLng(north, west))
        const se = this.map.latLngToContainerPoint(L.latLng(south, east))
        const wCss = Math.abs(se.x - nw.x), hCss = Math.abs(se.y - nw.y)
        if (wCss < 2 || hCss < 2) return

        /* Anggaran piksel: devicePixelRatio, dibatasi 16 MP / 8192 px sisi */
        let scale = Math.min(3, window.devicePixelRatio || 1)
        const total = wCss * hCss
        if (total * scale * scale > MAX_TOTAL_PX) scale = Math.max(1, Math.sqrt(MAX_TOTAL_PX / total))
        if (wCss * scale > MAX_SIDE_PX) scale = Math.max(1, MAX_SIDE_PX / wCss)
        if (hCss * scale > MAX_SIDE_PX) scale = Math.max(1, MAX_SIDE_PX / hCss)

        const devPerCalPx = (wCss * scale) / (x1 - x0)
        const covered = this.lastRect &&
          x0 >= this.lastRect.x0 && x1 <= this.lastRect.x1 &&
          y0 >= this.lastRect.y0 && y1 <= this.lastRect.y1
        const sharpEnough = this.lastScale > 0 &&
          devPerCalPx <= this.lastScale * SCALE_STEP &&
          devPerCalPx >= this.lastScale / SCALE_STEP

        /* Reposisi murah selalu dijalankan (zoom mengubah ukuran CSS) */
        if (this.lastRect) this._place()

        if (covered && sharpEnough) return   // bitmap lama masih cukup: gaya tile raster

        const wDev = Math.round(wCss * scale), hDev = Math.round(hCss * scale)

        /* Region dalam satuan titik (pt) halaman PDF */
        const base = page.getViewport({ scale: 1 })
        const ptPerCalPx = base.width > 0 ? base.width / W : 1
        const rx = x0 * ptPerCalPx, ry = y0 * ptPerCalPx
        const rw = (x1 - x0) * ptPerCalPx, rh = (y1 - y0) * ptPerCalPx
        if (rw <= 0 || rh <= 0) return
        const pageScale = wDev / rw
        if (!isFinite(pageScale) || pageScale <= 0) return

        const out = document.createElement('canvas')
        out.width = wDev; out.height = hDev
        const octx = out.getContext('2d', { alpha: true })
        if (!octx) return
        const viewport = page.getViewport({ scale: pageScale, offsetX: -rx * pageScale, offsetY: -ry * pageScale })
        await page.render({ canvasContext: octx, viewport }).promise
        if (renderId !== this.renderId || !this.canvas) return

        /* Tukar bitmap: canvas lama dipertahankan sampai render baru siap */
        this.canvas.width = wDev
        this.canvas.height = hDev
        const ctx = this.canvas.getContext('2d', { alpha: true })
        if (ctx) {
          ctx.imageSmoothingEnabled = true
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(out, 0, 0)
        }
        this.lastRect = { x0, y0, x1, y1, south, west, north, east }
        this.lastScale = devPerCalPx
        this._place()
      } catch (error) {
        console.warn('Render PDF resolusi tinggi gagal:', error)
      } finally {
        this.busy = false
        if (this.pending) {
          this.pending = false
          this.schedule()
        }
      }
    }
  })

  L.highResolutionPdfLayer = function (layer) { return new HighResolutionPdfLayer(layer) }

  /* Ganti imageOverlay statis menjadi layer dinamis HANYA untuk PDF yang
     menyimpan byte asli. PDF lama (sebelum pembaruan ini) tetap memakai
     imageOverlay agar tidak rusak — cukup impor ulang untuk versi tajam. */
  if (typeof applyLayers === 'function') {
    const originalApplyLayers = applyLayers
    window.applyLayers = function () {
      originalApplyLayers()
      if (typeof overlayLayers === 'undefined' || typeof overlayLayerInstances === 'undefined' || typeof map === 'undefined') return
      overlayLayers.filter(l => l.visible && l.type === 'pdf' && l.pdfData && l.pdfData.pdfBytes).forEach(l => {
        const old = overlayLayerInstances[l.id]
        if (old && typeof old.remove === 'function') old.remove()
        overlayLayerInstances[l.id] = L.highResolutionPdfLayer(l).addTo(map)
      })
    }
  }

  if (typeof applyLayers === 'function') applyLayers()
})()
