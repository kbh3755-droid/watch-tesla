import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'

const PORT = Number(process.env.PORT || 10000)
const TESLA_CLIENT_ID = (process.env.TESLA_CLIENT_ID || '').trim()
const TESLA_CLIENT_SECRET = (process.env.TESLA_CLIENT_SECRET || '').trim()
const TESLA_PUBLIC_KEY = (process.env.TESLA_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim()
const TESLA_REGION_URL = (process.env.TESLA_REGION_URL || 'https://fleet-api.prd.na.vn.cloud.tesla.com').replace(/\/$/, '')
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')
const WATCH_SECRET = (process.env.WATCH_SECRET || '').trim()
const PROXY_URL = 'https://127.0.0.1:4443'
const AUTH_BASE = 'https://fleet-auth.prd.vn.cloud.tesla.com'

let runtimeRefreshToken = (process.env.TESLA_REFRESH_TOKEN || '').trim()
let runtimeVin = (process.env.TESLA_VIN || '').trim()
let cachedAccessToken = ''
let cachedAccessExpiry = 0

// Localhost HTTPS agent for internal tesla-http-proxy (self-signed cert)
const localProxyAgent = new https.Agent({ rejectUnauthorized: false })

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 65536) req.destroy()
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        resolve({})
      }
    })
  })
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(html)
}

function httpsRequest(urlStr, { method = 'GET', headers = {}, body = null, useProxyAgent = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: { ...headers },
      timeout: 20000
    }
    if (useProxyAgent) opts.agent = localProxyAgent

    const payload = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null
    if (payload && !opts.headers['Content-Length']) {
      opts.headers['Content-Length'] = Buffer.byteLength(payload)
    }

    const req = https.request(opts, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => {
        let parsed = null
        try {
          parsed = data ? JSON.parse(data) : null
        } catch {
          parsed = { raw: data }
        }
        resolve({ status: res.statusCode || 500, data: parsed, raw: data })
      })
    })
    req.on('timeout', () => {
      req.destroy(new Error('Upstream timeout'))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function getAccessToken() {
  if (cachedAccessToken && Date.now() < cachedAccessExpiry - 120000) {
    return cachedAccessToken
  }
  if (!TESLA_CLIENT_ID || !runtimeRefreshToken) {
    throw new Error('TESLA_CLIENT_ID 또는 TESLA_REFRESH_TOKEN이 설정되지 않았습니다.')
  }
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: TESLA_CLIENT_ID,
    refresh_token: runtimeRefreshToken
  })
  const res = await httpsRequest(`${AUTH_BASE}/oauth2/v3/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  })
  if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
    throw new Error(`토큰 갱신 실패 (${res.status}): ${JSON.stringify(res.data || {}).slice(0, 140)}`)
  }
  cachedAccessToken = res.data.access_token
  cachedAccessExpiry = Date.now() + Number(res.data.expires_in || 28800) * 1000
  if (res.data.refresh_token) {
    runtimeRefreshToken = res.data.refresh_token
  }
  return cachedAccessToken
}

async function getPartnerToken() {
  if (!TESLA_CLIENT_ID || !TESLA_CLIENT_SECRET) {
    throw new Error('TESLA_CLIENT_ID / TESLA_CLIENT_SECRET 필요')
  }
  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: TESLA_CLIENT_ID,
    client_secret: TESLA_CLIENT_SECRET,
    scope: 'openid vehicle_device_data vehicle_cmds vehicle_charging_cmds',
    audience: TESLA_REGION_URL
  })
  const res = await httpsRequest(`${AUTH_BASE}/oauth2/v3/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  })
  if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
    throw new Error(`파트너 토큰 실패 (${res.status}): ${JSON.stringify(res.data || {})}`)
  }
  return res.data.access_token
}

async function teslaFleetGet(path, token) {
  return httpsRequest(`${TESLA_REGION_URL}${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  })
}

async function teslaFleetPost(path, token, body = {}) {
  return httpsRequest(`${TESLA_REGION_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body
  })
}

async function teslaSignedCommand(vin, cmdName, token, body = {}) {
  return httpsRequest(`${PROXY_URL}/api/1/vehicles/${vin}/command/${cmdName}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body,
    useProxyAgent: true
  })
}

async function resolveVin(token) {
  if (runtimeVin) return runtimeVin
  const res = await teslaFleetGet('/api/1/vehicles', token)
  const first = res.data?.response?.[0]
  if (first?.vin) {
    runtimeVin = first.vin
    return runtimeVin
  }
  throw new Error('계정에서 차량(VIN)을 찾을 수 없습니다.')
}

async function wakeVehicle(vin, token) {
  await teslaFleetPost(`/api/1/vehicles/${vin}/wake_up`, token, {})
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2500))
    const check = await teslaFleetGet(`/api/1/vehicles/${vin}`, token)
    if (check.data?.response?.state === 'online') {
      return true
    }
  }
  return false
}

async function fetchCompactStatus(token) {
  const vin = await resolveVin(token)
  const summary = await teslaFleetGet(`/api/1/vehicles/${vin}`, token)
  const v = summary.data?.response
  if (!v) {
    throw new Error(`차량 조회 실패 (${summary.status})`)
  }
  const carName = v.display_name || 'Model Y'
  if (v.state !== 'online') {
    return {
      ok: true,
      asleep: true,
      state: v.state || 'asleep',
      carName,
      vin: vin.slice(-6)
    }
  }

  const endpoints = encodeURIComponent('charge_state;climate_state;vehicle_state')
  const detail = await teslaFleetGet(`/api/1/vehicles/${vin}/vehicle_data?endpoints=${endpoints}`, token)
  const d = detail.data?.response
  if (!d) {
    if (detail.status === 408) {
      return { ok: true, asleep: true, state: 'asleep', carName, vin: vin.slice(-6) }
    }
    throw new Error(`차량 데이터 오류 (${detail.status}): ${JSON.stringify(detail.data || {}).slice(0, 80)}`)
  }

  const cs = d.charge_state || {}
  const cl = d.climate_state || {}
  const vs = d.vehicle_state || {}
  const miles = Number(cs.battery_range || 0)

  return {
    ok: true,
    asleep: false,
    state: 'online',
    carName: vs.vehicle_name || carName,
    vin: vin.slice(-6),
    battery: Number(cs.battery_level ?? 0),
    rangeKm: Math.round(miles * 1.60934),
    chargingState: cs.charging_state || 'Disconnected',
    chargeLimit: Number(cs.charge_limit_soc ?? 80),
    chargePortOpen: Boolean(cs.charge_port_door_open),
    insideTemp: cl.inside_temp != null ? Math.round(cl.inside_temp) : null,
    outsideTemp: cl.outside_temp != null ? Math.round(cl.outside_temp) : null,
    targetTemp: cl.driver_temp_setting != null ? Math.round(cl.driver_temp_setting * 2) / 2 : 22,
    climateOn: Boolean(cl.is_climate_on),
    defrostOn: Number(cl.defrost_mode || 0) > 0,
    bioweaponOn: Boolean(cl.bioweapon_mode),
    climateKeeper: cl.climate_keeper_mode || 'off',
    seatHeat: Number(cl.seat_heater_left ?? 0),
    seatHeatRight: Number(cl.seat_heater_right ?? 0),
    seatCool: Number(cl.seat_fan_front_left ?? 0),
    seatCoolRight: Number(cl.seat_fan_front_right ?? 0),
    wheelHeat: Boolean(cl.steering_wheel_heater),
    locked: Boolean(vs.locked),
    sentryOn: Boolean(vs.sentry_mode)
  }
}

const COMMAND_MAP = {
  lock: { cmd: 'door_lock', body: () => ({}) },
  unlock: { cmd: 'door_unlock', body: () => ({}) },
  climate_on: { cmd: 'auto_conditioning_start', body: () => ({}) },
  climate_off: { cmd: 'auto_conditioning_stop', body: () => ({}) },
  set_temp: {
    cmd: 'set_temps',
    body: (reqBody) => {
      const t = Math.max(15, Math.min(28, Number(reqBody.temp || 22)))
      return { driver_temp: t, passenger_temp: t }
    }
  },
  defrost_on: { cmd: 'set_preconditioning_max', body: () => ({ on: true, manual_override: true }) },
  defrost_off: { cmd: 'set_preconditioning_max', body: () => ({ on: false, manual_override: true }) },
  seat_heat: {
    cmd: 'remote_seat_heater_request',
    body: (reqBody) => ({
      seat_position: Number(reqBody.seat ?? 0),
      level: Math.max(0, Math.min(3, Number(reqBody.level ?? 0)))
    })
  },
  seat_cool: {
    cmd: 'remote_seat_cooler_request',
    body: (reqBody) => ({
      seat_position: Number(reqBody.seat ?? 1),
      seat_cooler_level: Math.max(1, Math.min(4, Number(reqBody.level ?? 0) + 1))
    })
  },
  wheel_heat_on: { cmd: 'remote_steering_wheel_heater_request', body: () => ({ on: true }) },
  wheel_heat_off: { cmd: 'remote_steering_wheel_heater_request', body: () => ({ on: false }) },
  bioweapon_on: { cmd: 'set_bioweapon_mode', body: () => ({ on: true, manual_override: true }) },
  bioweapon_off: { cmd: 'set_bioweapon_mode', body: () => ({ on: false, manual_override: true }) },
  climate_keeper: {
    cmd: 'set_climate_keeper_mode',
    body: (reqBody) => ({ climate_keeper_mode: Number(reqBody.mode ?? 0) })
  },
  window_vent: { cmd: 'window_control', body: () => ({ command: 'vent', lat: 0, lon: 0 }) },
  window_close: { cmd: 'window_control', body: () => ({ command: 'close', lat: 0, lon: 0 }) },
  charge_limit: {
    cmd: 'set_charge_limit',
    body: (reqBody) => ({ percent: Math.max(50, Math.min(100, Number(reqBody.percent || 80))) })
  },
  charge_start: { cmd: 'charge_start', body: () => ({}) },
  charge_stop: { cmd: 'charge_stop', body: () => ({}) },
  trunk: { cmd: 'actuate_trunk', body: () => ({ which_trunk: 'rear' }) },
  frunk: { cmd: 'actuate_trunk', body: () => ({ which_trunk: 'front' }) },
  sentry_on: { cmd: 'set_sentry_mode', body: () => ({ on: true }) },
  sentry_off: { cmd: 'set_sentry_mode', body: () => ({ on: false }) },
  charge_port_open: { cmd: 'charge_port_door_open', body: () => ({}) },
  charge_port_close: { cmd: 'charge_port_door_close', body: () => ({}) },
  flash: { cmd: 'flash_lights', body: () => ({}) },
  honk: { cmd: 'honk_horn', body: () => ({}) }
}

function checkWatchAuth(req, res) {
  if (!WATCH_SECRET) return true
  const provided = (req.headers['x-watch-secret'] || '').toString().trim()
  if (provided !== WATCH_SECRET) {
    sendJson(res, 401, { ok: false, error: '인증 실패 (WATCH_SECRET 불일치)' })
    return false
  }
  return true
}

function getBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL
  const proto = req.headers['x-forwarded-proto'] || 'https'
  return `${proto}://${req.headers.host}`
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    const path = u.pathname

    if (path === '/health') {
      return sendJson(res, 200, { ok: true, service: 'watch-tesla-bridge', region: TESLA_REGION_URL })
    }

    // Required by Tesla Fleet API & Juniper Virtual Key Pairing
    if (path === '/.well-known/appspecific/com.tesla.3p.public-key.pem') {
      if (!TESLA_PUBLIC_KEY) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        return res.end('TESLA_PUBLIC_KEY not configured')
      }
      res.writeHead(200, { 'Content-Type': 'application/x-pem-file' })
      return res.end(TESLA_PUBLIC_KEY + '\n')
    }

    // Setup Dashboard
    if (path === '/' && req.method === 'GET') {
      const base = getBaseUrl(req)
      const domain = new URL(base).host
      return sendHtml(
        res,
        200,
        `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Watch Tesla Bridge</title>
        <style>body{font-family:system-ui,sans-serif;background:#0d0d0f;color:#fff;max-width:600px;margin:40px auto;padding:0 20px;line-height:1.6}
        .card{background:#1c1c1e;border-radius:16px;padding:20px;margin:16px 0}
        a.btn{display:inline-block;background:#e31937;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:bold;margin:6px 4px 0 0}
        .ok{color:#30d158}.no{color:#ff453a}code{background:#2c2c2e;padding:2px 6px;border-radius:6px}</style></head>
        <body><h2>Watch Tesla Bridge (KR 2026 Juniper)</h2>
        <div class="card">
          <div>TESLA_CLIENT_ID: <b class="${TESLA_CLIENT_ID ? 'ok' : 'no'}">${TESLA_CLIENT_ID ? 'OK' : '미설정'}</b></div>
          <div>TESLA_PUBLIC_KEY: <b class="${TESLA_PUBLIC_KEY ? 'ok' : 'no'}">${TESLA_PUBLIC_KEY ? 'OK' : '미설정'}</b></div>
          <div>TESLA_REFRESH_TOKEN: <b class="${runtimeRefreshToken ? 'ok' : 'no'}">${runtimeRefreshToken ? 'OK' : '미설정'}</b></div>
          <div>TESLA_VIN: <b class="${runtimeVin ? 'ok' : 'no'}">${runtimeVin ? runtimeVin : '자동감지'}</b></div>
        </div>
        <div class="card">
          <h3>초기 설정 순서</h3>
          <p><a class="btn" href="/setup/register">1. 테슬라 파트너 등록 (KR)</a></p>
          <p><a class="btn" href="/auth/login">2. 테슬라 로그인 & 토큰 받기</a></p>
          <p><a class="btn" href="https://tesla.com/_ak/${domain}">3. 주니퍼 가상키 등록 (폰에서 클릭)</a></p>
          <p style="color:#aaa;font-size:13px">공개키 주소: <code>${base}/.well-known/appspecific/com.tesla.3p.public-key.pem</code></p>
        </div></body></html>`
      )
    }

    // Step 1: Register partner domain with Tesla Fleet API (KR/NA region)
    if (path === '/setup/register') {
      const base = getBaseUrl(req)
      const domain = new URL(base).host
      const pToken = await getPartnerToken()
      const reg = await teslaFleetPost('/api/1/partner_accounts', pToken, { domain })
      return sendJson(res, reg.status, { domain, region: TESLA_REGION_URL, response: reg.data })
    }

    // Step 2a: Redirect to Tesla OAuth login
    if (path === '/auth/login') {
      const base = getBaseUrl(req)
      const redirectUri = `${base}/auth/callback`
      const scope = 'openid offline_access vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds'
      const authUrl =
        `https://auth.tesla.com/oauth2/v3/authorize?` +
        new URLSearchParams({
          client_id: TESLA_CLIENT_ID,
          locale: 'ko-KR',
          prompt: 'login',
          prompt_missing_scopes: 'true',
          redirect_uri: redirectUri,
          response_type: 'code',
          scope,
          state: 'watchtesla'
        }).toString()
      res.writeHead(302, { Location: authUrl })
      return res.end()
    }

    // Step 2b: OAuth Callback -> show refresh_token & VIN
    if (path === '/auth/callback') {
      const code = u.searchParams.get('code')
      if (!code) return sendHtml(res, 400, 'Missing code')
      const base = getBaseUrl(req)
      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: TESLA_CLIENT_ID,
        client_secret: TESLA_CLIENT_SECRET,
        code,
        audience: TESLA_REGION_URL,
        redirect_uri: `${base}/auth/callback`
      })
      const tokRes = await httpsRequest(`${AUTH_BASE}/oauth2/v3/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString()
      })
      const rt = tokRes.data?.refresh_token || ''
      const at = tokRes.data?.access_token || ''
      let vin = ''
      if (at) {
        cachedAccessToken = at
        cachedAccessExpiry = Date.now() + Number(tokRes.data?.expires_in || 28800) * 1000
        if (rt) runtimeRefreshToken = rt
        try {
          const vRes = await teslaFleetGet('/api/1/vehicles', at)
          vin = vRes.data?.response?.[0]?.vin || ''
          if (vin) runtimeVin = vin
        } catch {}
      }
      return sendHtml(
        res,
        200,
        `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>토큰 발급 완료</title>
        <style>body{font-family:system-ui,sans-serif;background:#0d0d0f;color:#fff;max-width:640px;margin:30px auto;padding:0 20px}
        textarea{width:100%;height:110px;background:#1c1c1e;color:#30d158;border:1px solid #38383a;border-radius:10px;padding:10px;font-family:monospace}
        code{background:#1c1c1e;padding:4px 8px;border-radius:6px;color:#64d2ff}</style></head>
        <body><h2>테슬라 로그인 성공!</h2>
        <p>아래 두 값을 Render 환경변수(Environment)에 저장해두면 서버가 재시작되어도 영구 유지됩니다:</p>
        <h3>1) TESLA_REFRESH_TOKEN</h3>
        <textarea readonly>${rt || JSON.stringify(tokRes.data)}</textarea>
        <h3>2) TESLA_VIN</h3>
        <p><code>${vin || '차량 목록에서 확인 필요'}</code></p>
        <p><a href="/" style="color:#64d2ff">← 메인으로 돌아가기</a></p></body></html>`
      )
    }

    // Watch API: Status
    if (path === '/api/status' && req.method === 'GET') {
      if (!checkWatchAuth(req, res)) return
      const token = await getAccessToken()
      const st = await fetchCompactStatus(token)
      return sendJson(res, 200, st)
    }

    // Watch API: Reverse Geocode (Korean) + 2x2 Centered Map Tiles
    if (path === '/api/location' && req.method === 'GET') {
      if (!checkWatchAuth(req, res)) return
      const token = await getAccessToken()
      const vin = await resolveVin(token)
      const summary = await teslaFleetGet(`/api/1/vehicles/${vin}`, token)
      if (summary.data?.response?.state !== 'online') {
        return sendJson(res, 200, { ok: true, asleep: true, address: '차량이 수면 중입니다 (깨우기 필요)' })
      }
      const locRes = await teslaFleetGet(`/api/1/vehicles/${vin}/vehicle_data?endpoints=location_data`, token)
      if (locRes.status === 403 || locRes.status === 401) {
        return sendJson(res, 200, { ok: true, asleep: false, address: '위치 권한 필요 (서버에서 2번 테슬라 재로그인)' })
      }
      const ds = locRes.data?.response?.drive_state || {}
      const lat = ds.latitude != null ? Number(ds.latitude) : null
      const lon = ds.longitude != null ? Number(ds.longitude) : null
      if (lat == null || lon == null) {
        return sendJson(res, 200, { ok: true, asleep: false, address: '위치 정보 없음' })
      }

      // 1. Clean Korean Address (Nominatim road address first; BigDataCloud fallback if unavailable - never mixed!)
      let address = ''
      try {
        const geo = await httpsRequest(
          `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18&accept-language=ko`,
          { method: 'GET', headers: { 'User-Agent': 'WatchTeslaApp/1.4 (watch-tesla.onrender.com)' } }
        )
        const a = geo.data?.address || {}
        const si = a.city || a.province || a.state || ''
        const gu = a.borough || a.county || a.city_district || ''
        const road = [a.road, a.house_number].filter(Boolean).join(' ')
        const dong = a.quarter || a.suburb || a.neighbourhood || a.village || ''
        const parts = []
        for (const p of [si, gu, road || dong]) {
          if (p && !parts.includes(p)) parts.push(p)
        }
        if (parts.length > 0) address = parts.join(' ')
      } catch {}

      if (!address) {
        try {
          const bdc = await httpsRequest(
            `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=ko`,
            { method: 'GET', headers: { 'User-Agent': 'WatchTeslaBridge/1.4' } }
          )
          const g = bdc.data || {}
          const admins = Array.isArray(g.localityInfo?.administrative) ? g.localityInfo.administrative : []
          const gu = admins.find((x) => x.name && (x.name.endsWith('구') || x.name.endsWith('군')) && x.name !== g.principalSubdivision)?.name || ''
          const parts = []
          for (const p of [g.principalSubdivision, g.city, gu, g.locality]) {
            if (p && !parts.includes(p)) parts.push(p)
          }
          if (parts.length > 0) address = parts.join(' ')
        } catch {}
      }

      if (!address) address = `${lat.toFixed(5)}, ${lon.toFixed(5)}`

      // 2. Build 2x2 tile grid (512x512) so car is ALWAYS near center!
      const reqZ = Number(u.searchParams.get('z') || 16)
      const zoom = Math.max(14, Math.min(18, isNaN(reqZ) ? 16 : reqZ))
      const n = Math.pow(2, zoom)
      const xFloat = ((lon + 180) / 360) * n
      const latRad = (lat * Math.PI) / 180
      const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
      const tileX = Math.floor(xFloat)
      const tileY = Math.floor(yFloat)
      const fracX = xFloat - tileX
      const fracY = yFloat - tileY
      // Pick top-left tile so car lands in the middle 256x256 of the 512x512 canvas
      const startX = fracX < 0.5 ? tileX - 1 : tileX
      const startY = fracY < 0.5 ? tileY - 1 : tileY
      const pinX = Math.round((xFloat - startX) * 256)
      const pinY = Math.round((yFloat - startY) * 256)

      const base = getBaseUrl(req)
      const sParam = encodeURIComponent(WATCH_SECRET)
      const mk = (tx, ty) => `${base}/api/map.png?z=${zoom}&x=${tx}&y=${ty}&s=${sParam}`
      const tiles = [
        mk(startX, startY),
        mk(startX + 1, startY),
        mk(startX, startY + 1),
        mk(startX + 1, startY + 1)
      ]

      return sendJson(res, 200, { ok: true, asleep: false, lat, lon, zoom, address, tiles, pinX, pinY })
    }

    // Watch API: Static Map Tile Proxy (OSM 256x256 PNG)
    if (path === '/api/map.png' && req.method === 'GET') {
      const s = (u.searchParams.get('s') || '').trim()
      if (WATCH_SECRET && s !== WATCH_SECRET) {
        res.writeHead(401)
        return res.end('Unauthorized')
      }
      const z = Number(u.searchParams.get('z') || 16)
      const x = Number(u.searchParams.get('x') || 0)
      const y = Number(u.searchParams.get('y') || 0)
      const tileUrl = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
      const tileReq = https.get(tileUrl, { headers: { 'User-Agent': 'WatchTeslaBridge/1.3' } }, (tileRes) => {
        res.writeHead(tileRes.statusCode || 200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600'
        })
        tileRes.pipe(res)
      })
      tileReq.on('error', () => {
        res.writeHead(502)
        res.end('Map error')
      })
      return
    }

    // Watch API: Wake Up
    if (path === '/api/wake' && req.method === 'POST') {
      if (!checkWatchAuth(req, res)) return
      const token = await getAccessToken()
      const vin = await resolveVin(token)
      const awake = await wakeVehicle(vin, token)
      if (!awake) {
        return sendJson(res, 200, { ok: false, asleep: true, error: '차량이 아직 깨어나는 중입니다. 잠시 후 다시 눌러주세요.' })
      }
      const st = await fetchCompactStatus(token)
      return sendJson(res, 200, st)
    }

    // Watch API: Signed Vehicle Command
    if (path.startsWith('/api/cmd/') && req.method === 'POST') {
      if (!checkWatchAuth(req, res)) return
      const action = path.replace('/api/cmd/', '').trim()
      const spec = COMMAND_MAP[action]
      if (!spec) {
        return sendJson(res, 400, { ok: false, error: `지원하지 않는 명령: ${action}` })
      }
      const reqBody = await readBody(req)
      const token = await getAccessToken()
      const vin = await resolveVin(token)
      const cmdPayload = spec.body(reqBody)

      let cmdRes = await teslaSignedCommand(vin, spec.cmd, token, cmdPayload)
      // If vehicle is asleep (408), auto-wake once and retry!
      if (cmdRes.status === 408) {
        const awake = await wakeVehicle(vin, token)
        if (awake) {
          cmdRes = await teslaSignedCommand(vin, spec.cmd, token, cmdPayload)
        }
      }

      const resultOk = cmdRes.status >= 200 && cmdRes.status < 300 && cmdRes.data?.response?.result !== false
      if (!resultOk) {
        const reason = cmdRes.data?.response?.reason || cmdRes.data?.error || `HTTP ${cmdRes.status}`
        return sendJson(res, 200, { ok: false, error: String(reason) })
      }

      // When turning on climate in cold weather, Tesla auto-preconditioning turns on
      // seat & steering wheel heaters automatically. Turn them off in background so
      // only cabin HVAC runs unless the user explicitly enables heaters.
      if (action === 'climate_on') {
        setTimeout(() => {
          Promise.allSettled([
            teslaSignedCommand(vin, 'remote_seat_heater_request', token, { seat_position: 0, level: 0 }),
            teslaSignedCommand(vin, 'remote_seat_heater_request', token, { seat_position: 1, level: 0 }),
            teslaSignedCommand(vin, 'remote_steering_wheel_heater_request', token, { on: false })
          ]).catch(() => {})
        }, 1500)
      }

      return sendJson(res, 200, { ok: true, action })
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' })
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'Server Error' })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[watch-tesla-bridge] listening on :${PORT} (${TESLA_REGION_URL})`)
})
