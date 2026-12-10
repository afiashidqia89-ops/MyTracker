/* Dynamic PDF rendering for MyTracker.
 * Leaflet's normal imageOverlay becomes blurry at high zoom because its PNG is fixed.
 * This layer rerenders the imported PDF with PDF.js whenever the map moves or zooms.
 */
(function () {
  'use strict'

  if (typeof L === 'undefined' || typeof pdfjsLib === 'undefined') return

  let pendingPdfBytes = null

  const originalOpenPdf = window.openPdfCalibrationModal
  if (typeof originalOpenPdf === 'function') {
    window.openPdfCalibrationModal = async function (file) {
      const buffer = await file.arrayBuffer()
      pendingPdfBytes = buffer.slice(0)
      return originalOpenPdf({
        name: file.name,
        arrayBuffer: function () { return Promise.resolve(buffer.slice(0)) }
      })
    }
  }

  // The original import passes an arrayBuffer method; keep a separate copy when dbPut saves the PDF layer.
  const originalDbPut = window.dbPut
  if (typeof originalDbPut === 'function') {
    window.dbPut = async function (store, item) {
      if (store === 'layers' && item && item.type === 'pdf' && item.pdfData) {
        item.pdfData.pdfBytes = pendingPdfBytes ? pendingPdfBytes.slice(0) : item.pdfData.pdfBytes
      }
      return originalDbPut(store, item)
    }
  }

  const PDF_LAYER_CACHE = new WeakMap()

  function createPdfDocument(pdfData) {
    if (!pdfData || !pdfData.pdfBytes) return null
    if (PDF_LAYER_CACHE.has(pdfData) && PDF_LAYER_CACHE.get(pdfData).doc) {
      return PDF_LAYER_CACHE.get(pdfData).doc
    }
    const entry = PDF_LAYER_CACHE.get(pdfData) || {}
    entry.renderId = 0
    entry.docPromise = pdfjsLib.getDocument({ data: pdfData.pdfBytes.slice(0) }).promise
    PDF_LAYER_CACHE.set(pdfData, entry)
    entry.docPromise.then(doc => { entry.doc = doc }).catch(() => {})
    return entry.docPromise
  }

  const DynamicPdfLayer = L.Layer.extend({
    initialize(layer) {
      this.layer = layer
      this.pdfData = layer.pdfData
      this._renderTimer = null
      this._renderId = 0
    },

    onAdd(map) {
      this._map = map
      this._pane = map.createPane('pdfVectorPane')
      this._pane.style.zIndex = 430
      this._canvas = document.createElement('canvas')
      this._canvas.className = 'dynamic-pdf-overlay'
      this._canvas.style.position = 'absolute'
      this._canvas.style.pointerEvents = 'none'
      this._canvas.style.imageRendering = 'auto'
      this._canvas.style.transformOrigin = '0 0'
      this._pane.appendChild(this._canvas)
      map.on('moveend zoomend resize viewreset', this._schedule, this)
      this._schedule()
    },

    onRemove(map) {
      map.off('moveend zoomend resize viewreset', this._schedule, this)
      clearTimeout(this._renderTimer)
      if (this._canvas && this._canvas.parentNode) this._canvas.parentNode.removeChild(this._canvas)
    },

    _schedule() {
      clearTimeout(this._renderTimer)
      this._renderTimer = setTimeout(() => this._update(), 40)
    },

    async _update() {
      if (!this._map || !this._canvas) return
      const bounds = this._getBounds()
      if (!bounds || !bounds.isValid()) return

      const nw = this._map.latLngToContainerPoint(bounds.getNorthWest())
      const se = this._map.latLngToContainerPoint(bounds.getSouthEast())
      const left = Math.floor(Math.min(nw.x, se.x))
      const top = Math.floor(Math.min(nw.y, se.y))
      const width = Math.max(1, Math.ceil(Math.abs(se.x - nw.x)))
      const height = Math.max(1, Math.ceil(Math.abs(se.y - nw.y)))

      this._canvas.style.left = left + 'px'
      this._canvas.style.top = top + 'px'
      this._canvas.style.width = width + 'px'
      this._canvas.style.height = height + 'px'

      const dpr = Math.min(2.5, Math.max(1, window.devicePixelRatio || 1))
      this._canvas.width = Math.ceil(width * dpr)
      this._canvas.height = Math.ceil(height * dpr)

      const ctx = this._canvas.getContext('2d', { alpha: true })
      ctx && ctx.clearRect(0, 0, this._canvas.width, this._canvas.height)

      if (!this.pdfData.pdfBytes) return

      const renderId = ++this._renderId
      try {
        const doc = await createPdfDocument(this.pdfData)
        if (renderId !== this._renderId) return
        const page = await doc.getPage(1)
        if (renderId !== this._renderId) return

        const baseViewport = page.getViewport({ scale: 1 })
        const scale = Math.max(1, (width * dpr) / baseViewport.width)
        const viewport = page.getViewport({ scale })

        const offscreen = document.createElement('canvas')
        offscreen.width = Math.ceil(viewport.width)
        offscreen.height = Math.ceil(viewport.height)
        await page.render({ canvasContext: offscreen.getContext('2d', { alpha: true }), viewport }).promise
        if (renderId !== this._renderId) return

        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(offscreen, 0, 0, this._canvas.width, this._canvas.height)
      } catch (err) {
        console.warn('Dynamic PDF render failed:', err)
      }
    },

    _getBounds() {
      const pdf = this.pdfData
      const p1 = pdf && pdf.p1
      const p2 = pdf && pdf.p2
      if (!p1 || !p2 || p1.lat == null || p2.lat == null || !pdf.width || !pdf.height) return null

      const scaleLatY = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
      const scaleLngX = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
      const corners = [[0, 0], [pdf.width, 0], [pdf.width, pdf.height], [0, pdf.height]].map(([px, py]) => {
        return [p1.lat + scaleLatY * (py - p1.py), p1.lng + scaleLngX * (px - p1.px)]
      })
      return L.latLngBounds(corners.map(c => [c[0], c[1]]))
    }
  })

  L.dynamicPdfOverlay = function (layer) { return new DynamicPdfLayer(layer) }

  const originalApplyLayers = window.applyLayers
  if (typeof originalApplyLayers === 'function') {
    window.applyLayers = function () {
      originalApplyLayers()
      overlayLayers.filter(l => l.visible && l.type === 'pdf').forEach(l => {
        if (!l.pdfData || !l.pdfData.pdfBytes) return
        const old = overlayLayerInstances[l.id]
        if (old && typeof old.removeFrom === 'function') old.removeFrom(map)
        overlayLayerInstances[l.id] = L.dynamicPdfOverlay(l).addTo(map)
      })
    }
  }
})()
