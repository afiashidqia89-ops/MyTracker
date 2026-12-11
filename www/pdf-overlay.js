/* =========================================================================
 * MyTracker — dynamic high-resolution PDF overlay (gaya Avenza)
 *
 * Masalah: layer PDF dipasang sebagai L.imageOverlay memakai PNG hasil
 * kalibrasi (canvas pratinjau <= 600 px). Saat zoom, PNG yang sama
 * diregangkan -> pecah/kabur.
 *
 * Solusi: layer PDF yang menyimpan bytes PDF asli (pdfData.pdfBytes)
 * diganti dengan overlay dinamis yang merender ULANG bagian peta yang
 * sedang terlihat langsung dari PDF vektor pada resolusi perangkat
 * (devicePixelRatio), setiap kali zoom/geser mengubah kebutuhan resolusi.
 * Canvas dibatasi ukurannya (aman untuk WebView), image lama tetap
 * ditampilkan sampai render baru selesai (tanpa kedip), dan posisi
 * memakai layer point Leaflet + dukungan animasi zoom.
 *
 * File ini tidak mengubah app.js: fungsi app di-wrap di sini.
 *  - openPdfCalibrationModal -> menangkap arrayBuffer PDF asli
 *  - dbPut('layers', ...)    -> menyimpan pdfData.pdfBytes ke IndexedDB
 *  - applyLayers             -> mengganti imageOverlay PNG dengan overlay
 *                               dinamis untuk layer PDF berbytes
 * Layer lama (sebelum pembaruan ini, tanpa pdfBytes) tetap memakai PNG.
 * ========================================================================= */
(function () {
  'use strict'

  if (typeof window === 'undefined' || typeof L === 'undefined') return
  if (window.__mytrackerPdfOverlay) return
  window.__mytrackerPdfOverlay = true

  // --- Konstanta ---
  var DPR_CAP = 3            // batas devicePixelRatio (hemat memori)
  var MAX_DIM = 8192         // batas dimensi canvas (sisi terpanjang)
  var MAX_PIXELS = 9000000   // batas total piksel canvas (~36 MB RGBA)
  var SCALE_EPSILON = 0.8    // render ulang bila skala naik >= 25%
  var MARGIN_RATIO = 0.25    // margin area render di sekeliling viewport
  var DEBOUNCE_MS = 80
  var PANE_NAME = 'pdfDynamicPane'
  var PANE_Z = 350           // di atas tile dasar (200), di bawah marker (600)
  var HAS_PDFJS = typeof pdfjsLib !== 'undefined'

  var pendingPdfBytes = null
  var docCache = new Map()   // layerId -> { promise, doc }
  var registry = {}          // layerId -> PdfDynamicOverlay

  // ------------------------------------------------------------------
  // 1) Tangkap bytes PDF asli saat kalibrasi & simpan bersama layer
  // ------------------------------------------------------------------
  var origOpenPdf = window.openPdfCalibrationModal
  if (typeof origOpenPdf === 'function') {
    window.openPdfCalibrationModal = function (file) {
      try {
        if (file && typeof file.arrayBuffer === 'function') {
          pendingPdfBytes = file.arrayBuffer().then(function (buf) {
            pendingPdfBytes = buf
            return buf
          }).catch(function () { pendingPdfBytes = null })
        }
      } catch (e) { pendingPdfBytes = null }
      return origOpenPdf.apply(this, arguments)
    }
  }

  var origDbPut = window.dbPut
  if (typeof origDbPut === 'function') {
    window.dbPut = function (store, item) {
      try {
        if (store === 'layers' && item && item.type === 'pdf' && item.pdfData && pendingPdfBytes) {
          var self = this
          var args = arguments
          // pastikan bytes sudah terbaca sebelum disimpan
          return Promise.resolve(pendingPdfBytes).then(function (buf) {
            if (buf && !item.pdfData.pdfBytes) {
              try { item.pdfData.pdfBytes = buf.slice(0) } catch (e2) { item.pdfData.pdfBytes = buf }
            }
            pendingPdfBytes = null
            return origDbPut.apply(self, args)
          })
        }
      } catch (e) { /* lanjut tanpa bytes */ }
      return origDbPut.apply(this, arguments)
    }
  }

  // ------------------------------------------------------------------
  // 2) Util pdf.js (cache dokumen per layer)
  // ------------------------------------------------------------------
  function toUint8(bytes) {
    try {
      if (bytes instanceof Uint8Array) return new Uint8Array(bytes)
      if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes.slice(0))
      if (bytes && bytes.buffer && ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer.slice(0))
    } catch (e) {}
    return null
  }

  function getDoc(layerId, bytes) {
    var entry = docCache.get(layerId)
    if (entry) return entry.promise
    if (!HAS_PDFJS) return Promise.reject(new Error('PDF.js tidak tersedia'))
    var data = toUint8(bytes)
    if (!data) return Promise.reject(new Error('Bytes PDF tidak tersedia'))
    entry = { promise: null, doc: null }
    entry.promise = pdfjsLib.getDocument({ data: data }).promise.then(function (doc) {
      entry.doc = doc
      return doc
    })
    docCache.set(layerId, entry)
    return entry.promise
  }

  function destroyDoc(layerId) {
    var entry = docCache.get(layerId)
    if (!entry) return
    docCache.delete(layerId)
    var kill = function (doc) { if (doc) { try { doc.destroy() } catch (e) {} } }
    if (entry.doc) kill(entry.doc)
    else if (entry.promise) entry.promise.then(kill).catch(function () {})
  }

  // ------------------------------------------------------------------
  // 3) Geometri: piksel pratinjau PDF <-> lat/lng (linear, tanpa rotasi)
  //    Konsisten dengan pixelToLatLng di app.js.
  // ------------------------------------------------------------------
  function pdfPxToLatLng(px, py, d) {
    var p1 = d.p1, p2 = d.p2
    var sLat = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
    var sLng = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
    return { lat: p1.lat + sLat * (py - p1.py), lng: p1.lng + sLng * (px - p1.px) }
  }

  function latLngToPdfPx(lat, lng, d) {
    var p1 = d.p1, p2 = d.p2
    var sLat = (p2.lat - p1.lat) !== 0 ? (p2.py - p1.py) / (p2.lat - p1.lat) : 0
    var sLng = (p2.lng - p1.lng) !== 0 ? (p2.px - p1.px) / (p2.lng - p1.lng) : 0
    return { px: p1.px + (lng - p1.lng) * sLng, py: p1.py + (lat - p1.lat) * sLat }
  }

  function pageBoundsOf(d) {
    var corners = [[0, 0], [d.width, 0], [d.width, d.height], [0, d.height]]
      .map(function (c) { return pdfPxToLatLng(c[0], c[1], d) })
      .map(function (c) { return [c.lat, c.lng] })
    return L.latLngBounds(corners)
  }

  function intersectBounds(a, b) {
    var south = Math.max(a.getSouth(), b.getSouth())
    var west = Math.max(a.getWest(), b.getWest())
    var north = Math.min(a.getNorth(), b.getNorth())
    var east = Math.min(a.getEast(), b.getEast())
    if (north <= south || east <= west) return null
    return L.latLngBounds([south, west], [north, east])
  }

  // ------------------------------------------------------------------
  // 4) Layer dinamis: render ulang area terlihat pada DPI perangkat
  // ------------------------------------------------------------------
  var PdfDynamicOverlay = L.Layer.extend({
    options: { opacity: 1 },

    initialize: function (layer) {
      this._layer = layer
      this._pdfData = layer.pdfData
      L.setOptions(this, { opacity: typeof layer.opacity === 'number' ? layer.opacity : 1 })
      this._renderToken = 0
      this._renderTimer = null
      this._renderTask = null
      this._blobUrl = null
      this._blobOwned = false
      this._rendered = null // { bounds: LatLngBounds, scale: px-per-pdfpx }
      this._img = null
    },

    getEvents: function () {
      var events = {
        viewreset: this._onViewReset,
        moveend: this._onViewReset,
        zoomend: this._onViewReset,
        resize: this._onViewReset
      }
      if (this._zoomAnimated) events.zoomanim = this._animateZoom
      return events
    },

    onAdd: function (map) {
      this._pane = map.getPane(PANE_NAME) || map.createPane(PANE_NAME)
      this._pane.style.zIndex = String(PANE_Z)

      var img = L.DomUtil.create('img', 'leaflet-pdf-image dynamic-pdf-overlay', this._pane)
      img.style.position = 'absolute'
      img.style.pointerEvents = 'none'
      img.style.opacity = String(this.options.opacity)
      if (this._zoomAnimated) L.DomUtil.addClass(img, 'leaflet-zoom-animated')
      this._img = img

      if (this._blobUrl) {
        img.src = this._blobUrl
        this._blobOwned = true
      } else if (this._pdfData.imageUrl) {
        img.src = this._pdfData.imageUrl // pratinjau PNG sebagai tampilan awal
        this._blobOwned = false
      }

      if (!this._rendered) {
        this._rendered = { bounds: pageBoundsOf(this._pdfData), scale: 0 }
      }
      this._reset()
      this._schedule(30)
    },

    onRemove: function (map) {
      this._cancelRender()
      if (this._img && this._img.parentNode) this._img.parentNode.removeChild(this._img)
      this._img = null
      // blob & cache dokumen dipertahankan agar layer yang di-toggle
      // tidak perlu render ulang dari nol
    },

    getBounds: function () {
      return pageBoundsOf(this._pdfData) // untuk tombol fit (🎯) di daftar layer
    },

    setOpacity: function (o) {
      this.options.opacity = o
      if (this._img) this._img.style.opacity = String(o)
    },

    syncFromLayer: function (layer) {
      this._layer = layer
      this._pdfData = layer.pdfData
      this.setOpacity(typeof layer.opacity === 'number' ? layer.opacity : 1)
    },

    destroy: function () {
      this._cancelRender()
      if (this._blobOwned && this._blobUrl) {
        try { URL.revokeObjectURL(this._blobUrl) } catch (e) {}
      }
      this._blobUrl = null
      this._blobOwned = false
    },

    // --- penjadwalan render ---
    _onViewReset: function () {
      if (!this._map) return
      this._reset()
      this._schedule(DEBOUNCE_MS)
    },

    _schedule: function (ms) {
      clearTimeout(this._renderTimer)
      this._renderToken++
      var self = this
      this._renderTimer = setTimeout(function () {
        self._renderTimer = null
        self._maybeRender()
      }, ms || DEBOUNCE_MS)
    },

    _cancelRender: function () {
      clearTimeout(this._renderTimer)
      this._renderTimer = null
      this._renderToken++
      if (this._renderTask) {
        try { this._renderTask.cancel() } catch (e) {}
        this._renderTask = null
      }
    },

    // --- penempatan (layer point; ikut animasi zoom seperti ImageOverlay) ---
    _positionImg: function (img, bounds) {
      var map = this._map
      if (!map || !img || !bounds || !bounds.isValid()) return
      var nw = map.latLngToLayerPoint(bounds.getNorthWest())
      var se = map.latLngToLayerPoint(bounds.getSouthEast())
      L.DomUtil.setPosition(img, nw)
      img.style.width = Math.max(1, Math.round(se.x - nw.x)) + 'px'
      img.style.height = Math.max(1, Math.round(se.y - nw.y)) + 'px'
    },

    _reset: function () {
      if (this._rendered) this._positionImg(this._img, this._rendered.bounds)
    },

    _animateZoom: function (e) {
      if (!this._img || !this._rendered || !this._rendered.bounds.isValid()) return
      var scale = this._map.getZoomScale(e.zoom, this._map._zoom)
      var offset = this._map._latLngToNewLayerPoint(this._rendered.bounds.getNorthWest(), e.zoom, e.center)
      L.DomUtil.setTransform(this._img, offset, scale)
    },

    // --- keputusan render ulang ---
    _maybeRender: function () {
      var map = this._map
      var d = this._pdfData
      if (!map || !d || !d.pdfBytes || !HAS_PDFJS) return
      var pageBounds = pageBoundsOf(d)
      if (!pageBounds || !pageBounds.isValid()) return
      var view = map.getBounds()
      if (!view || !view.isValid()) return
      var core = intersectBounds(view, pageBounds)
      if (!core) return // halaman tidak terlihat

      var nw = map.latLngToContainerPoint(pageBounds.getNorthWest())
      var se = map.latLngToContainerPoint(pageBounds.getSouthEast())
      var dScreen = Math.hypot(se.x - nw.x, se.y - nw.y)
      var dPdf = Math.hypot(d.width, d.height)
      if (!(dScreen > 0) || !(dPdf > 0)) return
      var dpr = Math.min(DPR_CAP, Math.max(1, window.devicePixelRatio || 1))
      var required = (dScreen / dPdf) * dpr

      var r = this._rendered
      var covered = !!(r && r.bounds && r.bounds.isValid() &&
        r.bounds.contains(core.getNorthWest()) && r.bounds.contains(core.getSouthEast()))
      var tooBlurry = !!(r && r.scale < required * SCALE_EPSILON)
      if (covered && !tooBlurry) return // raster saat ini masih cukup
      this._render(core, required)
    },

    // --- render hanya area terlihat (dengan margin) langsung dari PDF ---
    _render: function (core, required) {
      var self = this
      var token = ++this._renderToken
      clearTimeout(this._renderTimer)
      this._renderTimer = null

      var map = this._map
      var d = this._pdfData
      if (!map || !d) return

      getDoc(this._layer.id, d.pdfBytes).then(function (doc) {
        if (token !== self._renderToken || !self._map) return null
        return doc.getPage(1)
      }).then(function (page) {
        if (!page || token !== self._renderToken || !self._map) return

        var vp1 = page.getViewport({ scale: 1 })
        var c0 = vp1.width > 0 ? d.width / vp1.width : 1 // px pratinjau per px viewport-1

        // area yang dibutuhkan (piksel pratinjau) + margin, di-clamp ke halaman
        var pTL = latLngToPdfPx(core.getNorth(), core.getWest(), d)
        var pBR = latLngToPdfPx(core.getSouth(), core.getEast(), d)
        var view = map.getBounds()
        var vTL = latLngToPdfPx(view.getNorth(), view.getWest(), d)
        var vBR = latLngToPdfPx(view.getSouth(), view.getEast(), d)
        var mX = Math.abs(vBR.px - vTL.px) * MARGIN_RATIO
        var mY = Math.abs(vBR.py - vTL.py) * MARGIN_RATIO
        var x0 = Math.max(0, Math.min(pTL.px, pBR.px) - mX)
        var y0 = Math.max(0, Math.min(pTL.py, pBR.py) - mY)
        var x1 = Math.min(d.width, Math.max(pTL.px, pBR.px) + mX)
        var y1 = Math.min(d.height, Math.max(pTL.py, pBR.py) + mY)
        if (!(x1 > x0) || !(y1 > y0)) return

        // ukuran canvas device px + batas memori
        var scale = required
        var w = (x1 - x0) * scale
        var h = (y1 - y0) * scale
        var over = Math.max((w * h) / MAX_PIXELS, Math.max(w, h) / MAX_DIM, 1)
        if (over > 1) scale = scale / over
        w = Math.max(2, Math.round((x1 - x0) * scale))
        h = Math.max(2, Math.round((y1 - y0) * scale))

        // viewport pdf.js yang digeser: hanya region ini yang diraster
        var sPts = scale / c0 // device px per unit viewport skala-1 (= per pt)
        var vp = page.getViewport({
          scale: sPts,
          offsetX: -(x0 / c0) * sPts,
          offsetY: -(y0 / c0) * sPts
        })

        var canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        var ctx = canvas.getContext('2d')
        var task = page.render({ canvasContext: ctx, viewport: vp })
        self._renderTask = task
        return task.promise.then(function () {
          self._renderTask = null
          if (token !== self._renderToken || !self._map) return
          return new Promise(function (res) {
            try { canvas.toBlob(res, 'image/png') } catch (e) { res(null) }
          }).then(function (blob) {
            canvas.width = 0; canvas.height = 0
            if (!blob || token !== self._renderToken || !self._map) return
            var tl = pdfPxToLatLng(x0, y0, d)
            var br = pdfPxToLatLng(x1, y1, d)
            var region = L.latLngBounds(
              [Math.max(tl.lat, br.lat), Math.min(tl.lng, br.lng)],
              [Math.min(tl.lat, br.lat), Math.max(tl.lng, br.lng)]
            )
            self._swapImage(URL.createObjectURL(blob), region, scale, token)
          })
        })
      }).catch(function (err) {
        if (err && err.name === 'RenderingCancelledException') return
        console.warn('[pdf-overlay] render gagal:', err)
      })
    },

    // --- ganti image tanpa kedip: tampilkan yang lama sampai yang baru termuat ---
    _swapImage: function (url, bounds, scale, token) {
      var self = this
      if (!this._map || !this._pane) return
      var newImg = document.createElement('img')
      newImg.className = 'leaflet-pdf-image dynamic-pdf-overlay'
      newImg.style.position = 'absolute'
      newImg.style.pointerEvents = 'none'
      newImg.style.opacity = String(this.options.opacity)
      if (this._zoomAnimated) L.DomUtil.addClass(newImg, 'leaflet-zoom-animated')

      var oldImg = this._img
      var oldUrl = this._blobUrl
      var oldOwned = this._blobOwned

      newImg.onload = function () {
        if (token !== self._renderToken || !self._map) {
          try { URL.revokeObjectURL(url) } catch (e) {}
          newImg.onload = null
          return
        }
        self._blobUrl = url
        self._blobOwned = true
        self._rendered = { bounds: bounds, scale: scale }
        self._img = newImg
        if (self._pane) {
          self._pane.insertBefore(newImg, (oldImg && oldImg.parentNode === self._pane) ? oldImg : null)
        }
        self._positionImg(newImg, bounds)
        if (oldImg && oldImg.parentNode) oldImg.parentNode.removeChild(oldImg)
        if (oldOwned && oldUrl) { try { URL.revokeObjectURL(oldUrl) } catch (e) {} }
      }
      newImg.src = url
    }
  })

  // ------------------------------------------------------------------
  // 5) Pasang/lepas overlay dinamis setelah applyLayers() app.js
  // ------------------------------------------------------------------
  function getGlobals() {
    var g = {}
    try { g.map = (typeof map !== 'undefined') ? map : null } catch (e) { g.map = null }
    try { g.layers = (typeof overlayLayers !== 'undefined') ? overlayLayers : null } catch (e) { g.layers = null }
    try { g.instances = (typeof overlayLayerInstances !== 'undefined') ? overlayLayerInstances : null } catch (e) { g.instances = null }
    return g
  }

  function enhancePdfOverlays() {
    var g = getGlobals()
    if (!g.map || !g.layers || !g.instances) return

    var keepIds = new Set()
    g.layers.forEach(function (l) {
      if (!l || l.type !== 'pdf' || !l.pdfData) return
      keepIds.add(l.id)
      if (l.visible === false) return
      if (!l.pdfData.pdfBytes || !HAS_PDFJS) return // layer lama: tetap PNG

      var inst = registry[l.id]
      var current = g.instances[l.id]

      if (inst) {
        if (!g.map.hasLayer(inst)) g.map.addLayer(inst)
        if (current && current !== inst && g.map.hasLayer(current)) g.map.removeLayer(current)
        g.instances[l.id] = inst
        inst.syncFromLayer(l)
        inst._reset()
        inst._schedule(50)
      } else {
        inst = new PdfDynamicOverlay(l)
        registry[l.id] = inst
        if (current && g.map.hasLayer(current)) g.map.removeLayer(current)
        inst.addTo(g.map)
        g.instances[l.id] = inst
      }
    })

    // bersihkan instance/cache untuk layer yang sudah dihapus
    Object.keys(registry).forEach(function (id) {
      if (keepIds.has(id)) return
      var inst = registry[id]
      try { if (g.map.hasLayer(inst)) g.map.removeLayer(inst) } catch (e) {}
      inst.destroy()
      destroyDoc(id)
      delete registry[id]
    })
  }

  var origApplyLayers = window.applyLayers
  if (typeof origApplyLayers === 'function') {
    window.applyLayers = function () {
      var result = origApplyLayers.apply(this, arguments)
      try { enhancePdfOverlays() } catch (e) { console.warn('[pdf-overlay] enhance gagal:', e) }
      return result
    }
  }

  // ------------------------------------------------------------------
  // 6) Bootstrap: pastikan enhance berjalan juga bila init app terlambat
  // ------------------------------------------------------------------
  function boot(attempt) {
    var g = getGlobals()
    if (g.map && g.layers && typeof origApplyLayers === 'function') {
      try { origApplyLayers() ; enhancePdfOverlays() } catch (e) { /* map belum siap */ }
      return
    }
    if (attempt < 24) setTimeout(function () { boot(attempt + 1) }, 250)
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { boot(0) })
  } else {
    boot(0)
  }
})()
