/* =========================================================================
 * MyTracker — overlay PDF dinamis resolusi tinggi (gaya Avenza)
 *
 * Masalah: layer PDF dipasang sebagai L.imageOverlay memakai PNG hasil
 * kalibrasi (canvas pratinjau <= 600 px). Saat di-zoom, PNG yang sama
 * diregangkan -> peta terlihat pecah/kabur.
 *
 * Solusi (seperti Avenza): halaman PDF dirender ULANG langsung dari file
 * PDF vektor asli, hanya untuk area yang terlihat (plus margin), pada
 * resolusi perangkat (devicePixelRatio). Hasilnya tetap tajam di zoom
 * berapa pun:
 *  - PNG pratinjau tetap jadi lapisan dasar seluruh halaman (fallback),
 *    lalu raster tajam menutupi area terlihat di atasnya.
 *  - Render lama tetap tampil sampai render baru selesai (tanpa kedip).
 *  - Canvas dibatasi 8192 px / 9 MP dan DPR maks 3 (aman untuk WebView).
 *  - Posisi memakai layer point Leaflet + dukungan animasi zoom.
 *  - Bytes PDF asli disimpan ke IndexedDB saat kalibrasi, sehingga
 *    render tajam tetap bekerja setelah aplikasi ditutup. Layer lama
 *    (tanpa bytes) tetap memakai PNG seperti sebelumnya.
 *  - Bytes tertangkap dibersihkan saat modal kalibrasi dibatalkan atau
 *    kedaluwarsa; pdfData layer yang diganti (kalibrasi ulang) otomatis
 *    me-reset instance & cache dokumen PDF.
 *
 * File ini tidak mengubah app.js sama sekali. Integrasi lewat wrapper:
 *  - openPdfCalibrationModal -> menangkap arrayBuffer PDF asli
 *  - dbPut('layers', ...)    -> menyimpan pdfData.pdfBytes bersama layer
 *  - applyLayers             -> mengganti imageOverlay PNG dengan overlay
 *                               dinamis untuk layer PDF yang punya bytes
 * ========================================================================= */
(function () {
  'use strict'

  if (typeof window === 'undefined' || typeof L === 'undefined') return
  if (window.__mytrackerPdfOverlay) return
  window.__mytrackerPdfOverlay = 3

  // --- Konstanta ---
  var DPR_CAP = 3            // batas devicePixelRatio (hemat memori)
  var MAX_DIM = 8192         // batas sisi terpanjang canvas (WebView aman)
  var MAX_PIXELS = 9000000   // batas total piksel canvas (~36 MB RGBA)
  var SCALE_EPSILON = 0.8    // render ulang bila skala naik >= 25%
  var MARGIN_RATIO = 0.25    // margin area render di sekeliling viewport
  var DEBOUNCE_MS = 80
  var PENDING_TTL_MS = 5 * 60 * 1000 // bytes tertangkap hangus setelah 5 menit
  var PANE_NAME = 'pdfDynamicPane'
  var PANE_Z = 350           // di atas tile dasar (200), di bawah overlay/marker
  var HAS_PDFJS = typeof pdfjsLib !== 'undefined'

  var pendingPdfBytes = null
  var pdfCaptureSeq = 0
  var docCache = new Map()   // layerId -> { promise, doc }
  var registry = {}          // layerId -> PdfDynamicOverlay

  function clearPendingCapture() {
    pdfCaptureSeq++
    pendingPdfBytes = null
  }

  // ------------------------------------------------------------------
  // 1) Tangkap bytes PDF asli saat kalibrasi & simpan bersama layer
  // ------------------------------------------------------------------
  var origOpenPdf = window.openPdfCalibrationModal
  if (typeof origOpenPdf === 'function') {
    window.openPdfCalibrationModal = function (file) {
      var seq = ++pdfCaptureSeq
      pendingPdfBytes = null
      try {
        if (file && typeof file.arrayBuffer === 'function') {
          file.arrayBuffer().then(function (buf) {
            if (seq === pdfCaptureSeq && buf && buf.byteLength > 0) {
              pendingPdfBytes = buf
              // hanguskan bila kalibrasi tidak kunjung disimpan
              setTimeout(function () {
                if (seq === pdfCaptureSeq) pendingPdfBytes = null
              }, PENDING_TTL_MS)
            }
          }).catch(function () {
            if (seq === pdfCaptureSeq) pendingPdfBytes = null
          })
        }
      } catch (e) { pendingPdfBytes = null }
      return origOpenPdf.apply(this, arguments)
    }
  }

  // Modal kalibrasi ditutup tanpa menyimpan -> buang bytes tertangkap
  // supaya tidak menempel ke layer PDF lain pada dbPut berikutnya.
  ;['btn-cancel-pdf', 'close-pdf'].forEach(function (btnId) {
    var btn = document.getElementById(btnId)
    if (btn) btn.addEventListener('click', clearPendingCapture)
  })

  var origDbPut = window.dbPut
  if (typeof origDbPut === 'function') {
    window.dbPut = function (store, item) {
      try {
        if (store === 'layers' && item && item.type === 'pdf' && item.pdfData && pendingPdfBytes) {
          if (!item.pdfData.pdfBytes) {
            item.pdfData.pdfBytes = pendingPdfBytes.slice(0)
          }
          pendingPdfBytes = null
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
    if (!data || data.length === 0) return Promise.reject(new Error('Bytes PDF tidak tersedia'))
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
  // 3) Geometri: piksel pratinjau PDF <-> lat/lng (linear, tanpa rotasi).
  //    Konsisten dengan pixelToLatLng() di app.js.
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
  // 4) Layer dinamis: PNG halaman penuh sebagai dasar + raster tajam
  //    untuk area terlihat yang dirender ulang saat zoom/geser.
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
      this._rendered = null // { bounds: LatLngBounds, scale, atCap }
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

      var container = L.DomUtil.create('div', 'dynamic-pdf-overlay', this._pane)
      container.style.position = 'absolute'
      container.style.pointerEvents = 'none'
      container.style.transformOrigin = '0 0'
      container.style.opacity = String(this.options.opacity)
      if (this._zoomAnimated) L.DomUtil.addClass(container, 'leaflet-zoom-animated')
      this._container = container
      this._img = null

      if (this._pdfData.imageUrl) {
        var base = L.DomUtil.create('img', 'leaflet-pdf-image', container)
        base.src = this._pdfData.imageUrl
        base.style.position = 'absolute'
        base.style.left = '0'
        base.style.top = '0'
        base.style.width = '100%'
        base.style.height = '100%'
        base.style.pointerEvents = 'none'
        this._baseImg = base
      } else {
        this._baseImg = null
      }

      // pakai ulang raster terakhir bila ada (toggle layer tanpa kedip);
      // kepemilikan blob tidak diubah agar revoke tetap benar
      if (this._blobUrl && this._rendered) this._attachRegionImg(this._blobUrl, this._rendered)

      this._reset()
      this._schedule(30)
    },

    onRemove: function (map) {
      this._cancelRender()
      if (this._container && this._container.parentNode) {
        this._container.parentNode.removeChild(this._container)
      }
      this._container = null
      this._img = null
      this._baseImg = null
      // blob & cache dokumen dipertahankan agar toggle layer tidak
      // perlu render ulang dari nol
    },

    getBounds: function () {
      return pageBoundsOf(this._pdfData) // untuk tombol fit (🎯) di daftar layer
    },

    setOpacity: function (o) {
      this.options.opacity = o
      if (this._container) this._container.style.opacity = String(o)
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
      this._rendered = null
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
      // batalkan render lama yang masih berjalan agar pan cepat tidak
      // menumpuk pekerjaan pdf.js yang sudah tidak dipakai
      if (this._renderTask) {
        try { this._renderTask.cancel() } catch (e) {}
        this._renderTask = null
      }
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

    // --- penempatan (layer point; ikut animasi zoom Leaflet) ---
    _reset: function () {
      var map = this._map
      if (!map || !this._container) return
      var page = pageBoundsOf(this._pdfData)
      if (!page || !page.isValid()) return
      var nw = map.latLngToLayerPoint(page.getNorthWest())
      var se = map.latLngToLayerPoint(page.getSouthEast())
      L.DomUtil.setPosition(this._container, nw)
      this._container.style.width = Math.max(1, Math.round(se.x - nw.x)) + 'px'
      this._container.style.height = Math.max(1, Math.round(se.y - nw.y)) + 'px'

      if (this._img && this._rendered && this._rendered.bounds && this._rendered.bounds.isValid()) {
        var rnw = map.latLngToLayerPoint(this._rendered.bounds.getNorthWest())
        var rse = map.latLngToLayerPoint(this._rendered.bounds.getSouthEast())
        this._img.style.left = Math.round(rnw.x - nw.x) + 'px'
        this._img.style.top = Math.round(rnw.y - nw.y) + 'px'
        this._img.style.width = Math.max(1, Math.round(rse.x - rnw.x)) + 'px'
        this._img.style.height = Math.max(1, Math.round(rse.y - rnw.y)) + 'px'
      }
    },

    _animateZoom: function (e) {
      if (!this._container || !this._map) return
      var page = pageBoundsOf(this._pdfData)
      if (!page || !page.isValid()) return
      var scale = this._map.getZoomScale(e.zoom, this._map._zoom)
      var offset = this._map._latLngToNewLayerPoint(page.getNorthWest(), e.zoom, e.center)
      L.DomUtil.setTransform(this._container, offset, scale)
    },

    _attachRegionImg: function (url, rendered, owned) {
      var img = L.DomUtil.create('img', 'leaflet-pdf-image', this._container)
      img.style.position = 'absolute'
      img.style.pointerEvents = 'none'
      this._img = img
      this._rendered = rendered
      this._blobUrl = url
      if (typeof owned === 'boolean') this._blobOwned = !!owned
      var self = this
      img.onload = function () { self._reset() }
      img.src = url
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
      var tooBlurry = !!(r && !r.atCap && r.scale < required * SCALE_EPSILON)
      if (covered && !tooBlurry) return // raster saat ini masih cukup tajam
      this._render(core, required)
    },

    // --- render hanya area terlihat (plus margin) langsung dari PDF ---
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
        var c0 = vp1.width > 0 ? d.width / vp1.width : 1 // px pratinjau per pt PDF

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
        var capped = over > 1
        if (capped) scale = scale / over
        w = Math.max(2, Math.round((x1 - x0) * scale))
        h = Math.max(2, Math.round((y1 - y0) * scale))

        // viewport halaman penuh pada skala perangkat; render digeser via
        // transform sehingga hanya region ini yang jatuh di dalam canvas.
        var sPts = scale * c0 // device px per point PDF
        var fullVp = page.getViewport({ scale: sPts })

        var canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        var ctx = canvas.getContext('2d')
        var task = page.render({
          canvasContext: ctx,
          viewport: fullVp,
          transform: [1, 0, 0, 1, -(x0 * scale), -(y0 * scale)]
        })
        self._renderTask = task
        return task.promise.then(function () {
          self._renderTask = null
          if (token !== self._renderToken || !self._map) return
          return new Promise(function (res) {
            try { canvas.toBlob(res, 'image/png') } catch (e) { res(null) }
          }).then(function (blob) {
            canvas.width = 0
            canvas.height = 0
            if (!blob || token !== self._renderToken || !self._map) return
            var tl = pdfPxToLatLng(x0, y0, d)
            var br = pdfPxToLatLng(x1, y1, d)
            var region = L.latLngBounds(
              [Math.max(tl.lat, br.lat), Math.min(tl.lng, br.lng)],
              [Math.min(tl.lat, br.lat), Math.max(tl.lng, br.lng)]
            )
            self._swapImage(URL.createObjectURL(blob), region, scale, token, capped)
          })
        })
      }).catch(function (err) {
        if (err && err.name === 'RenderingCancelledException') return
        console.warn('[pdf-overlay] render gagal:', err)
      })
    },

    // --- ganti raster tanpa kedip: yang lama tampil sampai yang baru termuat ---
    _swapImage: function (url, bounds, scale, token, capped) {
      var self = this
      if (!this._map || !this._container) return
      var rendered = { bounds: bounds, scale: scale, atCap: !!capped }

      var img = L.DomUtil.create('img', 'leaflet-pdf-image', this._container)
      img.style.position = 'absolute'
      img.style.pointerEvents = 'none'

      var old = this._img
      var prevUrl = this._blobUrl
      var prevOwned = this._blobOwned

      img.onload = function () {
        img.onload = null
        if (token !== self._renderToken || !self._map || !self._container) {
          try { URL.revokeObjectURL(url) } catch (e) {}
          if (img.parentNode) img.parentNode.removeChild(img)
          return
        }
        self._rendered = rendered
        self._blobUrl = url
        self._blobOwned = true
        self._img = img
        if (old && old.parentNode) old.parentNode.removeChild(old)
        if (prevOwned && prevUrl && prevUrl !== url) {
          try { URL.revokeObjectURL(prevUrl) } catch (e) {}
        }
        self._reset()
      }
      img.src = url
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

  function hasUsableBytes(bytes) {
    return !!bytes && ((bytes.byteLength || bytes.length || 0) > 0)
  }

  // deteksi pdfData layer yang diganti (mis. kalibrasi ulang dengan id sama)
  function pdfDataChanged(a, b) {
    if (a === b) return false
    if (!a || !b) return true
    return a.imageUrl !== b.imageUrl || a.width !== b.width || a.height !== b.height
  }

  function enhancePdfOverlays() {
    var g = getGlobals()
    if (!g.map || !g.layers || !g.instances) return

    var keepIds = new Set()
    g.layers.forEach(function (l) {
      if (!l || l.type !== 'pdf' || !l.pdfData) return
      keepIds.add(l.id)
      if (l.visible === false) return
      if (!hasUsableBytes(l.pdfData.pdfBytes) || !HAS_PDFJS) return // layer lama: tetap PNG

      var inst = registry[l.id]
      var current = g.instances[l.id]

      // pdfData layer diganti (mis. kalibrasi ulang dengan id sama):
      // buang instance & cache dokumen lama agar raster lama tidak
      // terpakai untuk data yang sudah berubah
      if (inst && pdfDataChanged(inst._pdfData, l.pdfData)) {
        try { if (g.map.hasLayer(inst)) g.map.removeLayer(inst) } catch (e) {}
        try { if (current && current !== inst && g.map.hasLayer(current)) g.map.removeLayer(current) } catch (e) {}
        inst.destroy()
        destroyDoc(l.id)
        delete registry[l.id]
        inst = null
      }

      if (inst) {
        if (!g.map.hasLayer(inst)) g.map.addLayer(inst)
        if (current && current !== inst && g.map.hasLayer(current)) g.map.removeLayer(current)
        g.instances[l.id] = inst
        inst.syncFromLayer(l)
        inst._reset()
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
    if (g.map && typeof window.applyLayers === 'function') {
      try { window.applyLayers() } catch (e) { /* map mungkin belum siap penuh */ }
      return
    }
    if (attempt < 20) setTimeout(function () { boot(attempt + 1) }, 250)
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { boot(0) })
  } else {
    boot(0)
  }
})()
