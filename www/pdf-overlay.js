/* High-resolution PDF overlay for Leaflet using PDF.js */
(function () {
  'use strict'

  if (typeof L === 'undefined' || typeof pdfjsLib === 'undefined') return

  let pdfBytesPending = null

  // Keep the original PDF bytes during calibration.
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

  // Store the original PDF bytes together with the IndexedDB layer.
  if (typeof dbPut === 'function') {
    const originalDbPut = dbPut
    window.dbPut = async function (store, item) {
      if (store === 'layers' && item && item.type === 'pdf' && item.pdfData && pdfBytesPending) {
        item.pdfData.pdfBytes = pdfBytesPending.slice(0)
      }
      return originalDbPut(store, item)
    }
  }

  function computeCorners(pdfData) {
    const p1 = pdfData.p1
    const p2 = pdfData.p2
    if (!p1 || !p2) return null
    const scaleLatY = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
    const scaleLngX = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
    return [[0, 0], [pdfData.width, 0], [pdfData.width, pdfData.height], [0, pdfData.height]]
      .map(([px, py]) => [p1.lat + scaleLatY * (py - p1.py), p1.lng + scaleLngX * (px - p1.px)])
  }

  const documentCache = new WeakMap()
  async function getPdfDocument(pdfData) {
    if (!pdfData.pdfBytes) return null
    let cache = documentCache.get(pdfData)
    if (!cache) {
      cache = { promise: pdfjsLib.getDocument({ data: pdfData.pdfBytes.slice(0) }).promise }
      documentCache.set(pdfData, cache)
    }
    return cache.promise
  }

  const HighResolutionPdfLayer = L.Layer.extend({
    initialize(layer) {
      this.layer = layer
      this.pdfData = layer.pdfData
      this.renderTimer = null
      this.renderId = 0
    },

    onAdd(map) {
      this.map = map
      this.pane = map.createPane('dynamic-pdf-pane')
      this.pane.style.zIndex = 430
      this.canvas = document.createElement('canvas')
      this.canvas.className = 'dynamic-pdf-overlay'
      this.canvas.style.position = 'absolute'
      this.canvas.style.pointerEvents = 'none'
      this.canvas.style.imageRendering = 'auto'
      this.pane.appendChild(this.canvas)
      map.on('moveend zoomend resize viewreset', this.schedule, this)
      this.schedule()
    },

    onRemove(map) {
      map.off('moveend zoomend resize viewreset', this.schedule, this)
      clearTimeout(this.renderTimer)
      if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas)
    },

    schedule() {
      clearTimeout(this.renderTimer)
      this.renderTimer = setTimeout(() => this.render(), 35)
    },

    async render() {
      if (!this.map || !this.canvas) return
      const corners = computeCorners(this.pdfData)
      if (!corners) return

      const bounds = L.latLngBounds(corners.map(c => [c[0], c[1]]))
      const nw = this.map.latLngToContainerPoint(bounds.getNorthWest())
      const se = this.map.latLngToContainerPoint(bounds.getSouthEast())
      const left = Math.floor(Math.min(nw.x, se.x))
      const top = Math.floor(Math.min(nw.y, se.y))
      const width = Math.max(1, Math.ceil(Math.abs(se.x - nw.x)))
      const height = Math.max(1, Math.ceil(Math.abs(se.y - nw.y)))

      this.canvas.style.left = left + 'px'
      this.canvas.style.top = top + 'px'
      this.canvas.style.width = width + 'px'
      this.canvas.style.height = height + 'px'

      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
      this.canvas.width = Math.ceil(width * dpr)
      this.canvas.height = Math.ceil(height * dpr)

      const ctx = this.canvas.getContext('2d', { alpha: true })
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)

      const renderId = ++this.renderId
      try {
        const pdf = await getPdfDocument(this.pdfData)
        if (!pdf || renderId !== this.renderId) return
        const page = await pdf.getPage(1)
        if (renderId !== this.renderId) return

        const pageViewport = page.getViewport({ scale: 1 })
        const scale = Math.max(1, (this.canvas.width * 1.15) / pageViewport.width)
        const viewport = page.getViewport({ scale })

        const source = document.createElement('canvas')
        source.width = Math.ceil(viewport.width)
        source.height = Math.ceil(viewport.height)
        await page.render({ canvasContext: source.getContext('2d', { alpha: true }), viewport }).promise
        if (renderId !== this.renderId) return

        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(source, 0, 0, this.canvas.width, this.canvas.height)
      } catch (error) {
        console.warn('Gagal merender PDF dengan resolusi tinggi:', error)
      }
    }
  })

  L.highResolutionPdfOverlay = function (layer) { return new HighResolutionPdfLayer(layer) }

  // Replace fixed PNG ImageOverlay with dynamic PDF re-rendering.
  if (typeof applyLayers === 'function') {
    const originalApplyLayers = applyLayers
    window.applyLayers = function () {
      originalApplyLayers()
      if (typeof overlayLayers === 'undefined' || typeof overlayLayerInstances === 'undefined' || typeof map === 'undefined') return

      overlayLayers.filter(l => l.visible && l.type === 'pdf').forEach(l => {
        if (!l.pdfData || !l.pdfData.pdfBytes) return
        const old = overlayLayerInstances[l.id]
        if (old && typeof old.remove === 'function') old.remove()
        overlayLayerInstances[l.id] = L.highResolutionPdfOverlay(l).addTo(map)
      })
    }
  }

  // Apply immediately because the app may already have restored PDF layers.
  if (typeof applyLayers === 'function') applyLayers()
})()
