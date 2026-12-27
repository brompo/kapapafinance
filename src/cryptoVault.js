// Local-only encrypted vault using WebCrypto (AES-GCM) and PBKDF2.
// Practical privacy layer (local-only). No server.

import { PIN_FLOW_KEY } from './constants.js'

const LS_META = 'lf_meta_v1'
const LS_VAULT = 'lf_vault_v1'
const LS_VAULT_PLAIN = 'lf_vault_plain_v1'

function b64encode(buf){
  const bytes = new Uint8Array(buf)
  let s = ''
  for (let i=0;i<bytes.length;i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}
function b64decode(str){
  const bin = atob(str)
  const bytes = new Uint8Array(bin.length)
  for (let i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

function getMeta(){
  try { return JSON.parse(localStorage.getItem(LS_META) || 'null') } catch { return null }
}
function setMeta(meta){
  localStorage.setItem(LS_META, JSON.stringify(meta))
}
function getVaultRaw(){
  try { return JSON.parse(localStorage.getItem(LS_VAULT) || 'null') } catch { return null }
}
function setVaultRaw(v){
  localStorage.setItem(LS_VAULT, JSON.stringify(v))
}
function getVaultPlainRaw(){
  try { return JSON.parse(localStorage.getItem(LS_VAULT_PLAIN) || 'null') } catch { return null }
}
function setVaultPlainRaw(v){
  localStorage.setItem(LS_VAULT_PLAIN, JSON.stringify(v))
}

async function deriveKey(pin, saltB64, iterations){
  const enc = new TextEncoder()
  const salt = new Uint8Array(b64decode(saltB64))
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

async function encryptPayload(pin, meta, payload){
  const key = await deriveKey(pin, meta.saltB64, meta.iterations || 200_000)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plainBuf = new TextEncoder().encode(JSON.stringify(payload))
  const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBuf)
  return { ivB64: b64encode(iv), ctB64: b64encode(ctBuf) }
}

// Throws when the PIN is wrong.
async function decryptPayload(pin, meta, raw){
  const key = await deriveKey(pin, meta.saltB64, meta.iterations || 200_000)
  const iv = new Uint8Array(b64decode(raw.ivB64))
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, b64decode(raw.ctB64))
  return JSON.parse(new TextDecoder().decode(plainBuf))
}

export function hasPin(){
  const meta = getMeta()
  return !!(meta && meta.saltB64 && meta.verifierB64)
}

// Whether the encrypted copy is the live one. The single place that decides which
// copy the app opens, saves and backs up, so those can never disagree.
export function isPinActive(){
  if (!hasPin()) return false
  const flag = localStorage.getItem(PIN_FLOW_KEY)
  if (flag !== null) return flag === 'true'
  return !!getVaultRaw() && !getVaultPlainRaw()
}

// Moves the data given from the open copy to an encrypted one. Everything is
// encrypted and read back before anything on the device is replaced.
export async function lockWithPin(pin, payload){
  if (!pin || pin.length < 4) throw new Error('PIN must be at least 4 characters.')
  await flushPendingWrites()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const verifier = await crypto.subtle.digest('SHA-256', new Uint8Array([
    ...new TextEncoder().encode(pin),
    ...salt
  ]))
  const meta = { saltB64: b64encode(salt), verifierB64: b64encode(verifier), iterations: 200_000 }
  const raw = await encryptPayload(pin, meta, payload)
  const check = await decryptPayload(pin, meta, raw)
  if (JSON.stringify(check) !== JSON.stringify(payload)) throw new Error('Could not encrypt your data. Nothing was changed.')

  // The flag goes last: until then the app still opens the unencrypted copy.
  setMeta(meta)
  setVaultRaw(raw)
  localStorage.setItem(PIN_FLOW_KEY, 'true')
  localStorage.removeItem(LS_VAULT_PLAIN)
}

// Back to an unencrypted copy. Takes the data that is already unlocked.
export async function unlockForGood(payload){
  await flushPendingWrites()
  saveVaultPlain(payload)
  localStorage.setItem(PIN_FLOW_KEY, 'false')
  localStorage.removeItem(LS_META)
  localStorage.removeItem(LS_VAULT)
}

export async function loadVault(pin){
  const meta = getMeta()
  if (!meta) throw new Error('No PIN set.')
  const raw = getVaultRaw()
  if (!raw) return { txns: [], accounts: [] }
  // returned as-is; normalization happens in App
  return decryptPayload(pin, meta, raw)
}

// A PWA update can swap the service worker and reload the page mid-session
// (see main.jsx's controllerchange handler). saveVault is async (PBKDF2 +
// AES-GCM), so a write that's in flight when that reload fires would never
// reach localStorage — the app comes back up on the previous save, and
// whatever was just added (a transaction, a budget edit) looks like it
// "disappeared." Tracking in-flight writes here lets main.jsx wait for them
// to settle before reloading.
const pendingWrites = new Set()

export function hasPendingWrites(){
  return pendingWrites.size > 0
}

export async function flushPendingWrites(){
  while (pendingWrites.size > 0) {
    await Promise.allSettled(Array.from(pendingWrites))
  }
}

// Saves run one after another: encrypting takes a moment, and two at once could
// finish out of order and leave the older data on the device.
let lastWrite = Promise.resolve()

export async function saveVault(pin, payload){
  const write = lastWrite.catch(() => {}).then(async () => {
    const meta = getMeta()
    if (!meta) throw new Error('No PIN set.')
    setVaultRaw(await encryptPayload(pin, meta, payload))
  })
  lastWrite = write
  pendingWrites.add(write)
  try {
    await write
  } finally {
    pendingWrites.delete(write)
  }
}

export function loadVaultPlain(){
  const raw = getVaultPlainRaw()
  return raw || { txns: [], accounts: [], accountTxns: [] }
}

export function saveVaultPlain(payload){
  setVaultPlainRaw(payload)
}

// The live copy only, as text. With a PIN the data stays encrypted by it. Without
// one the backup is readable, so the Google sign-in is left out of it.
export function exportBackup(){
  const createdAt = new Date().toISOString()
  if (isPinActive()) {
    return JSON.stringify({ app: 'kapapa-finance', createdAt, meta: getMeta(), vault: getVaultRaw() }, null, 2)
  }
  const { cloudBackup, ...settings } = getVaultPlainRaw()?.settings || {}
  return JSON.stringify({ app: 'kapapa-finance', createdAt, plain: { ...getVaultPlainRaw(), settings } }, null, 2)
}

export function parseBackup(text){
  let obj = null
  try { obj = JSON.parse(text) } catch { /* reported below */ }
  const hasEncrypted = !!(obj?.meta?.saltB64 && obj?.vault?.ctB64)
  const hasPlain = !!obj?.plain && typeof obj.plain === 'object'
  if (!hasEncrypted && !hasPlain) throw new Error('This is not a Kapapa Finance backup.')
  return { needsPin: !hasPlain, meta: obj.meta, vault: obj.vault, plain: obj.plain }
}

// The data inside a parsed backup. Reads only; nothing on the device changes.
export async function openBackup(backup, pin){
  if (!backup.needsPin) return backup.plain
  try {
    return await decryptPayload(pin, backup.meta, backup.vault)
  } catch {
    throw new Error('Wrong PIN for this backup.')
  }
}

export function resetAll(){
  localStorage.removeItem(LS_META)
  localStorage.removeItem(LS_VAULT)
  localStorage.removeItem(LS_VAULT_PLAIN)
  localStorage.removeItem(PIN_FLOW_KEY)
}
