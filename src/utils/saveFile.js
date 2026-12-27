// Gives the person a file. In the iPhone home-screen app a download link can open a
// page with no way back, so there the share sheet is used ("Save to Files").
// Returns false if they closed the share sheet.
export async function saveFile(name, text, type) {
  if (window.navigator.standalone === true) {
    const file = new File([text], name, { type })
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] })
        return true
      } catch (e) {
        if (e.name === 'AbortError') return false
      }
    }
  }
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
  return true
}
