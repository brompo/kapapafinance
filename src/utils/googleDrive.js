import { GOOGLE_CLIENT_ID, GOOGLE_REDIRECT_URI, GOOGLE_SCOPES } from '../constants.js'

// Google only gives lasting access to apps with a server that can keep a secret.
// This app has none, so it asks for a one-hour pass each time, straight from the
// sign-in page. The pass is kept on the device and never goes into a backup.
const PASS_KEY = 'gdrive_pass'
const PENDING_KEY = 'gdrive_signin'

const readJSON = (key) => {
  try { return JSON.parse(localStorage.getItem(key) || 'null') } catch { return null }
}

const pass = () => {
  const p = readJSON(PASS_KEY)
  return p && p.expiresAt > Date.now() + 60000 ? p.token : ''
}

export const isSignedIn = () => !!pass()
export const signOut = () => localStorage.removeItem(PASS_KEY)

// Leaves the app for Google's page. `next` is what to carry on with afterwards.
export function signIn(next) {
  const state = crypto.randomUUID()
  localStorage.setItem(PENDING_KEY, JSON.stringify({ state, next }))
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: 'token',
    scope: GOOGLE_SCOPES,
    state
  })
  window.location.href = url.toString()
}

// Reads Google's answer from the address bar and clears it. Returns null when the
// app was opened normally.
export function readSignInResult() {
  const params = new URLSearchParams(window.location.hash.slice(1))
  if (!params.get('state')) return null
  window.history.replaceState({}, '', window.location.pathname + window.location.search)
  const pending = readJSON(PENDING_KEY)
  localStorage.removeItem(PENDING_KEY)
  if (params.get('error')) return { error: 'Google sign-in cancelled.' }
  const token = params.get('access_token')
  if (!token || !pending || pending.state !== params.get('state')) return { error: 'Google sign-in failed.' }
  localStorage.setItem(PASS_KEY, JSON.stringify({
    token,
    expiresAt: Date.now() + Number(params.get('expires_in') || 0) * 1000
  }))
  return { next: pending.next }
}

async function request(url, options = {}) {
  let res
  try {
    res = await fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${pass()}` } })
  } catch {
    throw new Error('Check your internet connection.')
  }
  if (res.status === 401) {
    signOut()
    throw new Error('Google sign-in has expired. Try again to sign in.')
  }
  if (!res.ok) throw new Error(`Google Drive answered with error ${res.status}.`)
  return res
}

export async function listFiles(namePrefix) {
  const url = new URL('https://www.googleapis.com/drive/v3/files')
  url.search = new URLSearchParams({
    spaces: 'appDataFolder',
    q: `name contains '${namePrefix}' and trashed=false`,
    fields: 'files(id,name,modifiedTime)',
    pageSize: '1000'
  })
  return (await (await request(url)).json()).files || []
}

export async function downloadFile(fileId) {
  return (await request(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).text()
}

// Replaces `fileId` when given, otherwise makes a new file. Google refuses `parents`
// when a file is being replaced.
export async function uploadFile({ name, content, fileId }) {
  const boundary = `kapapa-${crypto.randomUUID()}`
  const part = (body) => `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n`
  await request(`https://www.googleapis.com/upload/drive/v3/files${fileId ? `/${fileId}` : ''}?uploadType=multipart`, {
    method: fileId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: `${part(JSON.stringify(fileId ? { name } : { name, parents: ['appDataFolder'] }))}${part(content)}--${boundary}--`
  })
}
