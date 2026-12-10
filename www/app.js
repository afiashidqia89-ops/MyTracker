'use strict'

// Small loader that preserves the original application bundle while enabling
// the PDF overlay enhancement without duplicating the large app source.
(function () {
  const CACHE_KEY = 'mytracker-original-app-js-v1'
  const ORIGINAL_URL = 'https://raw.githubusercontent.com/afiashidqia89-ops/MyTracker/0f6ba89166d5e1963bd2831c832e0dcf69cfbe7a/www/app.js'

  async function loadOriginalApp() {
    let code = null
    try { code = localStorage.getItem(CACHE_KEY) } catch (_) {}

    if (!code) {
      try {
        const response = await fetch(ORIGINAL_URL, { cache: 'force-cache' })
        if (!response.ok) throw new Error('HTTP ' + response.status)
        code = await response.text()
        if (code.length > 1000) {
          try { localStorage.setItem(CACHE_KEY, code) } catch (_) {}
        }
      } catch (error) {
        console.error('Tidak dapat memuat bundel aplikasi:', error)
        document.body.insertAdjacentHTML('afterbegin', '<div style="padding:16px;color:white;background:#991b1b;position:fixed;z-index:99999;inset:20px 12px auto;border-radius:12px">Aplikasi tidak dapat dimuat. Sambungkan internet sekali agar aplikasi disiapkan offline.</div>')
        return
      }
    }

    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
    const script = document.createElement('script')
    script.src = blobUrl
    script.onload = function () {
      URL.revokeObjectURL(blobUrl)
      const css = document.createElement('link')
      css.rel = 'stylesheet'
      css.href = 'pdf-overlay.css'
      document.head.appendChild(css)

      const pdfScript = document.createElement('script')
      pdfScript.src = 'pdf-overlay.js'
      document.body.appendChild(pdfScript)
    }
    script.onerror = function () {
      URL.revokeObjectURL(blobUrl)
      console.error('Bundel aplikasi gagal dijalankan')
    }
    document.body.appendChild(script)
  }

  if (document.readyState === 'loading') {
    loadOriginalApp()
  } else {
    loadOriginalApp()
  }
})()
