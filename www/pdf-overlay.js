/* Overlay PDF resolusi tinggi untuk Leaflet, memakai PDF.js.
 *
 * MASALAH: app.js menyimpan layer PDF sebagai PNG hasil render sekali saat
 * import (canvas kalibrasi +-400 px). ImageOverlay me-regang PNG itu ke
 * seluruh luas peta, jadi saat di-zoom gambar terlihat pecah/blur.
 *
 * SOLUSI (mirip Avenza): canvas yang dirender ulang setiap zoom/pan selesai.
 * Hanya bagian PDF yang terlihat di layar yang dirender, dengan resolusi
 * mengikuti layar (devicePixelRatio), jadi zoom sejauh apa pun tetap tajam
 * dan pemakaian memori tetap terkendali.
 *
 * Cara kerja:
 * 1. Saat user mengimpor PDF, byte mentah file ditangkap (hook
 *    openPdfCalibrationModal) dan disimpan bersama layer (hook dbPut)
 *    ke IndexedDB, sehingga render ulang tetap jalan offline.
 * 2. L.Layer kustom menggambar area terlihat ke canvas di pane sendiri.
 *    Posisi memakai latLngToLayerPoint (pola ImageOverlay bawaan Leaflet),
 *    animasi zoom memakai setTransform, lalu render ulang tajam di zoomend.
 * 3. Layer lama (tanpa pdfBytes) tetap memakai ImageOverlay seperti semula.
 */
(function () {
  'use strict'

  if (typeof L === 'undefined' || typeof pdfjsLib === 'undefined') {
    console.warn('Overlay PDF resolusi tinggi dinonaktifkan: Leaflet/PDF.js tidak tersedia')
    return
  }

  var OVERSAMPLE = 1.15              // render sedikit lebih besar dari layar
  var MAX_PIXELS = 16 * 1024 * 1024  // batas aman area canvas WebView (~16 MP)
  var MAX_DIM = 4096                 // batas aman dimensi canvas WebView
  var DPR_MAX = 3
  var SHARP_KEEP_RATIO = 0.75        // render ulang hanya jika raster < 75% kebutuhan
  var PAN_MARGIN = 0.15              // margin viewport agar tepi tidak bolong saat pan

  /* ---------- Penyimpanan byte PDF mentah ---------- */

  var pdfBytesPending = null

  // Tangkap byte asli saat file dipilih untuk kalibrasi. Salinan dikirim ke
  // fungsi asli karena PDF.js mentransfer buffer (membuatnya detach).
  if (typeof openPdfCalibrationModal === 'function') {
    var originalOpenPdf = openPdfCalibrationModal
    window.openPdfCalibrationModal = async function (file) {
      var buffer = await file.arrayBuffer()
      pdfBytesPending = buffer.slice(0)
      return originalOpenPdf({
        name: file.name,
        arrayBuffer: function () { return Promise.resolve(buffer.slice(0)) }
      })
    }
  }

  // Lampirkan byte PDF ke layer saat pertama kali disimpan ke IndexedDB.
  // Guard `!item.pdfData.pdfBytes` mencegah byte lama menimpa layer lama.
  if (typeof dbPut === 'function') {
    var originalDbPut = dbPut
    window.dbPut = async function (store, item) {
      if (store === 'layers' && item && item.type === 'pdf' && item.pdfData &&
          !item.pdfData.pdfBytes && pdfBytesPending) {
        item.pdfData.pdfBytes = pdfBytesPending.slice(0)
      }
      return originalDbPut(store, item)
    }
  }

  /* ---------- Matematika kalibrasi (identik dengan app.js) ---------- */

  function pixelToLatLng(px, py, pdfData) {
    var p1 = pdfData.p1, p2 = pdfData.p2
    var scaleLatY = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
    var scaleLngX = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
    return {
      lat: p1.lat + scaleLatY * (py - p1.py),
      lng: p1.lng + scaleLngX * (px - p1.px)
    }
  }

  function latLngToPixel(lat, lng, pdfData) {
    var p1 = pdfData.p1, p2 = pdfData.p2
    var scaleLatY = (p2.py - p1.py) !== 0 ? (p2.lat - p1.lat) / (p2.py - p1.py) : 0
    var scaleLngX = (p2.px - p1.px) !== 0 ? (p2.lng - p1.lng) / (p2.px - p1.px) : 0
    return {
      px: scaleLngX !== 0 ? p1.px + (lng - p1.lng) / scaleLngX : p1.px,
      py: scaleLatY !== 0 ? p1.py + (lat - p1.lat) / scaleLatY : p1.py
    }
  }

  function pdfBounds(pdfData) {
    var corners = [[0, 0], [pdfData.width, 0], [pdfData.width, pdfData.height], [0, pdfData.height]]
      .map(function (c) {
        var ll = pixelToLatLng(c[0], c[1], pdfData)
        return [ll.lat, ll.lng]
      })
    return L.latLngBounds(corners)
  }

  /* ---------- Cache dokumen PDF.js (per objek pdfData) ---------- */

  var documentCache = new WeakMap()
  function getPdfDocument(pdfData) {
    if (!pdfData.pdfBytes) return null
    var cache = documentCache.get(pdfData)
    if (!cache) {
      cache = { promise: pdfjsLib.getDocument({ data: pdfData.pdfBytes.slice(0) }).promise }
      documentCache.set(pdfData, cache)
    }
    return cache.promise
  }

  /* ---------- Layer Leaflet ---------- */

  function ensurePane(map) {
    var pane = map.getPane('dynamicPdfPane')
    if (!pane) {
      pane = map.createPane('dynamicPdfPane')
      pane.style.zIndex = 430 // di atas overlayPane (400), di bawah markerPane (600)
      pane.style.pointerEvents = 'none'
    }
    return pane
  }

  var HighResolutionPdfLayer = L.Layer.extend({
    initialize: function (layer) {
      this._layer = layer
      this._pdfData = layer.pdfData
      this._renderTimer = null
      this._updateTimer = null
      this._renderId = 0
      this._pxRect = null        // area PDF (piksel pdfData) yang sedang dirender
      this._visBounds = null     // batas lat/lng area yang sedang dirender
      this._densityX = 0         // piksel raster per piksel pdfData (sumbu X)
      this._densityY = 0         // piksel raster per piksel pdfData (sumbu Y)
    },

    getEvents: function () {
      var events = {
        viewreset: this._scheduleUpdate,
        moveend: this._scheduleUpdate,
        zoomend: this._scheduleUpdate,
        resize: this._scheduleUpdate
      }
      if (this._zoomAnimated) events.zoomanim = this._animateZoom
      return events
    },

    // Dipakai tombol fit (🎯) di daftar layer — perilaku sama dengan imageOverlay.
    getBounds: function () {
      return pdfBounds(this._pdfData)
    },

    onAdd: function (map) {
      var pane = ensurePane(map)
      this._canvas = L.DomUtil.create('canvas', 'dynamic-pdf-overlay', pane)
      this._canvas.style.position = 'absolute'
      this._canvas.style.opacity = this._layer.opacity != null ? this._layer.opacity : 1
      this._canvas.style.display = 'none'
      this._update()
    },

    onRemove: function () {
      clearTimeout(this._renderTimer)
      clearTimeout(this._updateTimer)
      this._renderId++ // batalkan render yang masih berjalan
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas)
      }
      this._canvas = null
      this._pxRect = null
      this._visBounds = null
    },

    _animateZoom: function (e) {
      if (!this._canvas || !this._visBounds || !this._map) return
      var scale = this._map.getZoomScale(e.zoom)
      var offset = this._map._latLngBoundsToNewLayerBounds(this._visBounds, e.zoom, e.center).min
      L.DomUtil.setTransform(this._canvas, offset, scale)
    },

    _scheduleUpdate: function () {
      var self = this
      clearTimeout(this._updateTimer)
      this._updateTimer = setTimeout(function () {
        if (self._map) self._update()
      }, 40)
    },

    /* Posisikan canvas di koordinat layer area yang sedang dirender. */
    _applyPosition: function () {
      if (!this._canvas || !this._visBounds || !this._map) return
      var topLeft = this._map.latLngToLayerPoint(this._visBounds.getNorthWest()).round()
      var bottomRight = this._map.latLngToLayerPoint(this._visBounds.getSouthEast()).round()
      L.DomUtil.setPosition(this._canvas, topLeft)
      this._canvas.style.width = Math.max(1, bottomRight.x - topLeft.x) + 'px'
      this._canvas.style.height = Math.max(1, bottomRight.y - topLeft.y) + 'px'
    },

    /* Hitung area terlihat, lalu render ulang bila resolusi tidak cukup. */
    _update: function () {
      if (!this._map || !this._canvas) return
      var map = this._map
      var pdfData = this._pdfData
      if (!pdfData || !pdfData.pdfBytes || !pdfData.p1 || !pdfData.p2) return

      var full = pdfBounds(pdfData)
      var view = map.getBounds().pad(PAN_MARGIN)
      if (!view.intersects(full)) {
        this._renderId++
        this._canvas.style.display = 'none'
        return
      }

      // Irisan viewport & luas PDF, dalam ruang piksel pdfData (y ke bawah).
      var nw = latLngToPixel(view.getNorth(), view.getWest(), pdfData)
      var se = latLngToPixel(view.getSouth(), view.getEast(), pdfData)
      var x0 = Math.max(0, Math.floor(nw.px))
      var y0 = Math.max(0, Math.floor(nw.py))
      var x1 = Math.min(pdfData.width, Math.ceil(se.px))
      var y1 = Math.min(pdfData.height, Math.ceil(se.py))
      if (x1 - x0 < 1 || y1 - y0 < 1) {
        this._renderId++
        this._canvas.style.display = 'none'
        return
      }
      var pxRect = { x0: x0, y0: y0, x1: x1, y1: y1 }

      var latTop = pixelToLatLng(0, y0, pdfData).lat
      var latBottom = pixelToLatLng(0, y1, pdfData).lat
      var lngLeft = pixelToLatLng(x0, 0, pdfData).lng
      var lngRight = pixelToLatLng(x1, 0, pdfData).lng
      var visBounds = L.latLngBounds([[latBottom, lngLeft], [latTop, lngRight]])

      var topLeft = map.latLngToLayerPoint(visBounds.getNorthWest()).round()
      var bottomRight = map.latLngToLayerPoint(visBounds.getSouthEast()).round()
      var cssW = Math.max(1, bottomRight.x - topLeft.x)
      var cssH = Math.max(1, bottomRight.y - topLeft.y)

      var dpr = Math.min(DPR_MAX, Math.max(1, window.devicePixelRatio || 1))

      // Lewati render jika konten lama masih menutupi viewport & masih tajam:
      // cukup reposisi (koordinat layer berubah setelah resetView). Densitas
      // lama dihitung per piksel pdfData, lalu dibandingkan dengan kebutuhan
      // ukuran CSS BARU — bukan ukuran CSS saat frame lama dirender.
      if (this._pxRect && this._densityX > 0 && this._densityY > 0 && this._visBounds &&
          pxRect.x0 >= this._pxRect.x0 && pxRect.y0 >= this._pxRect.y0 &&
          pxRect.x1 <= this._pxRect.x1 && pxRect.y1 <= this._pxRect.y1 &&
          this._densityX * (pxRect.x1 - pxRect.x0) >= cssW * dpr * SHARP_KEEP_RATIO &&
          this._densityY * (pxRect.y1 - pxRect.y0) >= cssH * dpr * SHARP_KEEP_RATIO) {
        this._canvas.style.display = ''
        this._applyPosition()
        return
      }

      this._renderId++
      this._render(this._renderId, pxRect, visBounds, cssW, cssH)
    },

    _render: async function (renderId, pxRect, visBounds, cssW, cssH) {
      var pdfData = this._pdfData
      try {
        var pdf = await getPdfDocument(pdfData)
        if (!pdf || renderId !== this._renderId) return
        var page = await pdf.getPage(1)
        if (renderId !== this._renderId) return

        // Konversi piksel pdfData -> pt halaman (aspect canvas import = aspect halaman).
        var pageVp1 = page.getViewport({ scale: 1 })
        var k = pageVp1.width / pdfData.width // pt per piksel pdfData
        var wPt = (pxRect.x1 - pxRect.x0) * k
        var hPt = (pxRect.y1 - pxRect.y0) * k
        if (wPt <= 0 || hPt <= 0) return

        var dpr = Math.min(DPR_MAX, Math.max(1, window.devicePixelRatio || 1))

        // Ukuran raster mengikuti ukuran layar per sumbu. Kalibrasi memetakan
        // piksel halaman ke lat/lng secara linear, sedangkan Mercator
        // menampilkan lat/lng dengan skala x/y yang berbeda, jadi skala
        // piksel-pdfData ke piksel-layar TIDAK seragam — canvas harus punya
        // aspek yang sama dengan kotak layarnya, bukan dengan halaman PDF.
        // (Regangan non-seragam ini identik dengan perilaku ImageOverlay PNG.)
        var bw = Math.ceil(cssW * dpr * OVERSAMPLE)
        var bh = Math.ceil(cssH * dpr * OVERSAMPLE)
        if (bw * bh > MAX_PIXELS || bw > MAX_DIM || bh > MAX_DIM) {
          var f = Math.min(MAX_DIM / Math.max(bw, bh), Math.sqrt(MAX_PIXELS / (bw * bh)))
          bw = Math.max(1, Math.floor(bw * f))
          bh = Math.max(1, Math.floor(bh * f))
        }

        // PDF.js hanya punya skala seragam: render sub-rect dengan skala
        // berbasis lebar, lalu regangkan hasilnya ke (bw x bh).
        var scale = bw / wPt
        var subH = Math.ceil(hPt * scale)
        if (subH > MAX_DIM) { scale = MAX_DIM / hPt; subH = MAX_DIM }

        // Render hanya sub-rect: geser viewport PDF.js agar sudut kiri-atas
        // area terlihat jatuh di (0,0) canvas. offsetY dihitung dari tepi atas
        // karena ruang PDF y-nya ke atas.
        var viewport = page.getViewport({
          scale: scale,
          offsetX: -pxRect.x0 * k * scale,
          offsetY: -pxRect.y0 * k * scale
        })

        var off = document.createElement('canvas')
        off.width = Math.max(1, Math.ceil(wPt * scale))
        off.height = subH
        var offCtx = off.getContext('2d', { alpha: false })
        await page.render({ canvasContext: offCtx, viewport: viewport }).promise
        if (renderId !== this._renderId || !this._canvas) return

        // Tukar frame secara atomik: ukuran canvas diganti dan konten baru
        // ditempel sekaligus, layar tidak pernah kosong.
        this._canvas.width = bw
        this._canvas.height = bh
        var ctx = this._canvas.getContext('2d', { alpha: false })
        ctx.clearRect(0, 0, bw, bh)
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(off, 0, 0, off.width, subH, 0, 0, bw, bh)
        this._canvas.style.display = ''

        this._pxRect = pxRect
        this._visBounds = visBounds
        this._densityX = bw / (pxRect.x1 - pxRect.x0)
        this._densityY = bh / (pxRect.y1 - pxRect.y0)
        this._applyPosition()
      } catch (err) {
        console.warn('Gagal render overlay PDF resolusi tinggi:', err)
      }
    }
  })

  L.highResolutionPdfLayer = function (layer) {
    return new HighResolutionPdfLayer(layer)
  }

  /* Setelah applyLayers() asli membuat ImageOverlay PNG statis, ganti layer PDF
     yang punya byte mentah dengan versi resolusi tinggi. Panggilan applyLayers()
     di app.js (toggle layer, import, restore DB) otomatis ter-patch juga
     karena applyLayers adalah fungsi global. */
  if (typeof applyLayers === 'function') {
    var originalApplyLayers = applyLayers
    window.applyLayers = function () {
      originalApplyLayers()
      if (typeof overlayLayers === 'undefined' ||
          typeof overlayLayerInstances === 'undefined' || typeof map === 'undefined') return
      overlayLayers.filter(function (l) {
        return l.visible && l.type === 'pdf' && l.pdfData && l.pdfData.pdfBytes
      }).forEach(function (l) {
        var old = overlayLayerInstances[l.id]
        if (old && typeof old.remove === 'function') old.remove()
        overlayLayerInstances[l.id] = L.highResolutionPdfLayer(l).addTo(map)
      })
    }
    applyLayers()
  }
})()
