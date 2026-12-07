/**
 * Google Smart-Home Action for tado°X — Apps Script fulfillment + OAuth
 * =====================================================================
 *
 * Turns your tado°X rooms into Google Home devices, backed entirely by Apps
 * Script and the companion `Tado` library (Tado.gs). This file hosts, as a
 * single published Web App:
 *
 *   • the OAuth endpoints Google Home uses for account linking, and
 *   • the smart-home fulfillment webhook (SYNC / QUERY / EXECUTE / DISCONNECT).
 *
 * The Web App exposes exactly one doGet + one doPost. We disambiguate the
 * three logical endpoints (authorize / token / fulfillment) with a `?p=` query
 * parameter, and gate ALL of them with a secret `?k=` URL key (see SECURITY),
 * so you register three URLs in the Actions console that all point at the same
 * deployment:
 *
 *   Authorization URL : https://script.google.com/.../exec?p=auth&k=<KEY>
 *   Token URL         : https://script.google.com/.../exec?p=token&k=<KEY>
 *   Fulfillment URL   : https://script.google.com/.../exec?k=<KEY>
 *
 * DEVICE MAPPING (tado°X):
 *
 *   Per room (one set per tado° X room):
 *   • <Room>                → THERMOSTAT (TemperatureSetting: off / heat / auto)
 *       off  = manual power off
 *       heat = manual temperature hold
 *       auto = resume schedule at next block boundary (NEXT_TIME_BLOCK)
 *   • "<Room> — Open Window"      → SENSOR (OpenClose; STATEFUL, willReportState)
 *       openPercent:100 when tado° detects an open window (activated or not).
 *   • "<Room> — Open Window Mode"  → SWITCH (OnOff; STATEFUL, willReportState)
 *       on = heating suspended (openWindow.activated:true);
 *       off = no active suspension. Turning on calls setOpenWindow, off calls deleteOpenWindow.
 *   • "<Room> — Heating"      → SENSOR (SensorState ACTIVE/INACTIVE; STATEFUL, willReportState)
 *   • "<Room> — Humidity"     → SENSOR (HumiditySetting %; STATEFUL, willReportState)
 *   • "Resume <Room>"         → SWITCH (OnOff; STATEFUL, willReportState)
 *       on  = manualControlTermination.type === NEXT_TIME_BLOCK (will resume at next block).
 *       off = MANUAL / TIMER hold, or no override (following schedule freely).
 *       Turning on  → NEXT_TIME_BLOCK termination.
 *       Turning off → converts current setting to permanent MANUAL hold (no-op if no override).
 *
 *   Whole-home:
 *   • "Presence"           → LIGHT (OnOff + Brightness; STATEFUL)
 *       on = HOME, off = AWAY. State reflects real tado° presence.
 *       brightness (0–100) = distance of the closest device from home in clamped km
 *         (1 unit ≈ 1 km; requires Script Property TADO_FENCE_RADIUS_M).
 *       Turning on/off sets tado° presenceLock HOME/AWAY.
 *       brightness is queryOnlyBrightness — read via GH automations, not settable.
 *   • "Boost Heating"      → SWITCH (OnOff → quickActions/boost; momentary)
 *   • "Heating Off"        → SWITCH (OnOff → turnRoomOff on every room; momentary)
 *       Turns off all rooms with MANUAL termination. Use "Activate Schedule"
 *       to restore heating.
 *   • "Activate Schedule"  → SWITCH (OnOff → quickActions/resumeSchedule; momentary)
 *       Immediately activates the tado° schedule for ALL rooms, clearing all
 *       manual overrides at once. Distinct from per-room "Resume <Room>" which
 *       only takes effect at the next block boundary.
 *   • "Outdoor Temperature" → THERMOSTAT (TemperatureSetting; read-only; STATEFUL)
 *       queryOnlyTemperatureSetting:true — thermostatTemperatureAmbient reflects
 *       tado° outdoor temperature. thermostatMode is always 'auto'. No EXECUTE.
 *       Use in GH automations as a numeric temperature threshold trigger.
 *
 *   All SWITCH devices use OnOff. Whole-home switches and per-room resume are
 *   momentary — turning ON fires the action; they always read back OFF.
 *   Set Home / Set Away are STATEFUL and mutually exclusive.
 *
 * ---------------------------------------------------------------------------
 * SECURITY MODEL
 * ---------------------------------------------------------------------------
 * The Web App must be deployed "Anyone / anonymous" because Google's servers
 * call it without a Google identity — so the /exec URL itself is not a secret.
 * Access is gated INSIDE the code by two layers:
 *   1. ?k=<GH_URL_KEY>  — a 32-char secret embedded in every URL you register
 *      with Google. Read from e.parameter, which Apps Script populates
 *      reliably (unlike request headers). This is the PRIMARY gate: any request
 *      without the correct key is refused before touching tado°.
 *   2. Bearer <GH_LINK_TOKEN> — the OAuth token issued during account linking,
 *      checked best-effort on fulfillment (if present it must match; its
 *      absence is tolerated because e.headers is not guaranteed).
 * Anyone who learns the bare /exec URL still cannot read or control anything
 * without GH_URL_KEY. Treat the logged URLs (with ?k=) as secrets.
 *
 * ---------------------------------------------------------------------------
 * ONE-TIME SETUP
 * ---------------------------------------------------------------------------
 * 1. Put Tado.gs + this file + appsscript.json in one Apps Script project.
 * 2. Run authorizeTado() (below) ONCE so tado° tokens exist. It stores them in
 *    Script Properties — the same place this webhook reads them from.
 * 3. Run setupGoogleHomeAction() ONCE from the editor. It generates and stores,
 *    in Script Properties, the linking secrets and prints them to the log:
 *        GH_CLIENT_ID, GH_CLIENT_SECRET   (paste into the Actions console)
 *        GH_LINK_TOKEN                    (internal; the token we hand Google)
 *        GH_URL_KEY                       (the ?k= secret for every URL)
 *    It also caches your GH_HOME_ID (first home from /me) and logs the exact
 *    Fulfillment / Authorization / Token URLs to register (already ?k=-suffixed).
 * 4. Deploy → New deployment → Web app:
 *        Execute as: Me     Who has access: Anyone
 *    Copy the /exec URL.
 * 5. Google Home Developer Console → create a Cloud-to-cloud integration, using
 *    the three URLs printed by setupGoogleHomeAction() (each already carries
 *    ?k=<KEY>):
 *        Fulfillment URL = <exec URL>?k=<KEY>
 *        Account linking = OAuth / Authorization Code
 *          Client ID     = GH_CLIENT_ID
 *          Client secret = GH_CLIENT_SECRET
 *          Authorization URL = <exec URL>?p=auth&k=<KEY>
 *          Token URL         = <exec URL>?p=token&k=<KEY>
 *          Scopes            = (leave default / "control")
 * 6. In the Google Home app: add the [test] integration, link the account
 *    (single-user: linking auto-approves), and your rooms + scenes appear.
 *
 * CAVEATS
 *   • Apps Script Web Apps are slow to warm (~1–3 s); Google's fulfillment
 *     timeout is short, so the very first call after idle can occasionally
 *     time out — just retry. Fine for personal use, not production scale.
 *   • willReportState:false — Google POLLS the QUERY intent for fresh state.
 *     There is no proactive HomeGraph Report State (tado° can't push to us).
 *   • Single-user by design: only your Google account links; the "authorize"
 *     step auto-approves rather than showing a login page.
 */

// --- Script Property keys ---------------------------------------------------
var GH = {
  CLIENT_ID:     'GH_CLIENT_ID',
  CLIENT_SECRET: 'GH_CLIENT_SECRET',
  LINK_TOKEN:    'GH_LINK_TOKEN',      // opaque bearer we issue to Google
  URL_KEY:       'GH_URL_KEY',         // secret embedded in every registered URL (?k=)
  AUTH_CODE:     'GH_AUTH_CODE',       // one-shot code for the auth-code grant
  HOME_ID:       'GH_HOME_ID',
  AGENT_USER_ID: 'GH_AGENT_USER_ID'
};

var GH_TOKEN_TTL_SEC = 24 * 60 * 60;   // lifetime we advertise for our token

var PRESENCE_CACHE_KEY_PREFIX = 'PRESENCE_';  // + homeId, in ScriptCache
var PRESENCE_CACHE_TTL_SEC    = 15 * 60;       // 15 minutes

// ===========================================================================
// One-time tado° authorization
// ===========================================================================

/**
 * Run ONCE from the editor to authorize tado°.
 *
 * IMPORTANT: this deliberately uses tadoClient_() so the tado° tokens are
 * stored in the SAME place the fulfillment webhook reads them from
 * (Script Properties). Do NOT use a bare Tado.create() here — that would write
 * to User Properties, and the webhook (which runs unattended as the project
 * owner) would not find the tokens.
 *
 * Steps: run this, open the logged URL, log in to tado° and approve. The
 * function blocks and polls until you approve, then stores the tokens.
 */
function authorizeTado() {
  var t = tadoClient_();                       // -> Script Properties store
  var res = t.startDeviceAuthorization();
  Logger.log('Open this URL and log in to tado°, then approve access:');
  Logger.log(res.verification_uri_complete);
  t.pollForToken(res);                         // blocks until approved, then saves
  Logger.log('tado° authorized. Tokens stored in Script Properties.');
}

// ===========================================================================
// One-time setup helper
// ===========================================================================

/**
 * Run once from the editor (AFTER authorizeTado()). Generates linking secrets,
 * caches the home id, and logs the values you must paste into the Actions
 * console.
 */
function setupGoogleHomeAction() {
  var props = PropertiesService.getScriptProperties();

  if (!props.getProperty(GH.CLIENT_ID))     props.setProperty(GH.CLIENT_ID, 'gh-' + randomToken_(12));
  if (!props.getProperty(GH.CLIENT_SECRET)) props.setProperty(GH.CLIENT_SECRET, randomToken_(32));
  if (!props.getProperty(GH.LINK_TOKEN))    props.setProperty(GH.LINK_TOKEN, randomToken_(32));
  if (!props.getProperty(GH.URL_KEY))       props.setProperty(GH.URL_KEY, randomToken_(32));
  if (!props.getProperty(GH.AGENT_USER_ID)) props.setProperty(GH.AGENT_USER_ID, 'tado-' + randomToken_(8));

  // Resolve and cache the home id from tado°.
  var homeId = props.getProperty(GH.HOME_ID);
  if (!homeId) {
    var me = tadoClient_().getMe();
    if (!me || !me.homes || !me.homes.length) {
      throw new Error('Could not resolve a home from /me — is tado° authorized? Run authorizeTado() first.');
    }
    homeId = String(me.homes[0].id);
    props.setProperty(GH.HOME_ID, homeId);
  }

  var urlKey = props.getProperty(GH.URL_KEY);

  Logger.log('=== Google Home Action — paste these into the Actions console ===');
  Logger.log('Client ID     : ' + props.getProperty(GH.CLIENT_ID));
  Logger.log('Client secret : ' + props.getProperty(GH.CLIENT_SECRET));
  Logger.log('Home ID       : ' + homeId);
  Logger.log('agentUserId   : ' + props.getProperty(GH.AGENT_USER_ID));
  Logger.log('URL key (k)   : ' + urlKey);
  Logger.log('');
  Logger.log('Register these URLs (replace <EXEC> with your deployed /exec URL).');
  Logger.log('The ?k=<key> secret gates every request and does NOT rely on headers:');
  Logger.log('  Fulfillment URL   : <EXEC>?k=' + urlKey);
  Logger.log('  Authorization URL : <EXEC>?p=auth&k=' + urlKey);
  Logger.log('  Token URL         : <EXEC>?p=token&k=' + urlKey);
}

// ===========================================================================
// Web App entry points
// ===========================================================================

/**
 * doGet — only used for the OAuth *authorization* step (Google opens this in a
 * browser during account linking). Single-user: we auto-approve and redirect
 * straight back to Google with a one-shot auth code.
 */
function doGet(e) {
  // Logger = BetterLog.useSpreadsheet(PropertiesService.getScriptProperties().getProperty('SPREADSHEET'));
  var p = e && e.parameter ? e.parameter : {};
  if (p.p === 'auth') {
    if (!validUrlKey_(p)) return htmlOut_('forbidden');
    return handleAuthorize_(p);
  }
  return htmlOut_('tado° × Google Home Action is running. Nothing to see here.');
}

/**
 * doPost — either the OAuth *token* exchange (p=token, form-encoded) or a
 * smart-home fulfillment intent (JSON body with inputs[].intent). Both require
 * the ?k= URL secret.
 */
function doPost(e) {
  // Logger = BetterLog.useSpreadsheet(PropertiesService.getScriptProperties().getProperty('SPREADSHEET'));
  var p = e && e.parameter ? e.parameter : {};
  if (!validUrlKey_(p)) {
    return jsonOut_({ error: 'forbidden' });
  }
  if (p.p === 'token') return handleToken_(e);
  return handleFulfillment_(e);
}

/**
 * Verify the ?k=<secret> URL parameter against GH_URL_KEY. This is the primary
 * gate: unlike request headers, e.parameter is reliably populated by Apps
 * Script, so Google's real calls (which carry the registered URL, key and all)
 * always pass, and anyone hitting the bare /exec URL without the key is blocked.
 */
function validUrlKey_(p) {
  var expected = PropertiesService.getScriptProperties().getProperty(GH.URL_KEY);
  return !!expected && p && p.k === expected;
}

// ===========================================================================
// OAuth: authorization endpoint  (?p=auth)
// ===========================================================================

/**
 * Validates the client_id + redirect_uri, then 302-redirects back to Google's
 * redirect_uri with ?code=<one-shot>&state=<state>. No login UI (single-user).
 */
function handleAuthorize_(p) {
  var props = PropertiesService.getScriptProperties();

  if (p.client_id !== props.getProperty(GH.CLIENT_ID)) {
    return htmlOut_('invalid_client');
  }
  if (!p.redirect_uri) {
    return htmlOut_('missing redirect_uri');
  }
  // Google's redirect_uri is https://oauth-redirect.googleusercontent.com/r/<project>
  if (p.redirect_uri.indexOf('https://oauth-redirect.googleusercontent.com/') !== 0) {
    return htmlOut_('untrusted redirect_uri: ' + p.redirect_uri);
  }

  // Issue a fresh one-shot authorization code.
  var code = randomToken_(24);
  props.setProperty(GH.AUTH_CODE, code);

  var sep = p.redirect_uri.indexOf('?') === -1 ? '?' : '&';
  var target = p.redirect_uri + sep + 'code=' + encodeURIComponent(code) +
               (p.state ? '&state=' + encodeURIComponent(p.state) : '');

  // Apps Script cannot send a raw 302, so bounce via a meta-refresh page.
  return redirectHtml_(target);
}

// ===========================================================================
// OAuth: token endpoint  (?p=token)
// ===========================================================================

/**
 * Handles grant_type=authorization_code and grant_type=refresh_token.
 * Returns our Action's opaque access/refresh token (the SAME LINK_TOKEN both
 * times — this is a single-user gate, not a real token store).
 */
function handleToken_(e) {
  var props  = PropertiesService.getScriptProperties();
  var params = (e && e.parameter) ? e.parameter : {};

  // Authenticate the client (id/secret may arrive in the body).
  if (params.client_id && params.client_id !== props.getProperty(GH.CLIENT_ID)) {
    return jsonOut_({ error: 'invalid_client' });
  }
  if (params.client_secret && params.client_secret !== props.getProperty(GH.CLIENT_SECRET)) {
    return jsonOut_({ error: 'invalid_client' });
  }

  var grant = params.grant_type;

  if (grant === 'authorization_code') {
    var expected = props.getProperty(GH.AUTH_CODE);
    if (!expected || params.code !== expected) {
      return jsonOut_({ error: 'invalid_grant' });
    }
    props.deleteProperty(GH.AUTH_CODE);  // one-shot
  } else if (grant === 'refresh_token') {
    if (params.refresh_token !== props.getProperty(GH.LINK_TOKEN)) {
      return jsonOut_({ error: 'invalid_grant' });
    }
  } else {
    return jsonOut_({ error: 'unsupported_grant_type' });
  }

  var token = props.getProperty(GH.LINK_TOKEN);
  return jsonOut_({
    token_type:    'Bearer',
    access_token:  token,
    refresh_token: token,
    expires_in:    GH_TOKEN_TTL_SEC
  });
}

// ===========================================================================
// Smart-home fulfillment
// ===========================================================================

function handleFulfillment_(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut_({ error: 'invalid_json' });
  }

  // Primary gate (?k= URL secret) already passed in doPost. The Bearer token
  // is checked best-effort below as defense in depth.
  if (!authorizedRequest_(e)) {
    return jsonOut_({
      requestId: body && body.requestId,
      payload: { errorCode: 'authFailure' }
    });
  }

  var input = (body.inputs && body.inputs[0]) || {};
  var intent = input.intent;
  var payload;

  try {
    switch (intent) {
      case 'action.devices.SYNC':       payload = onSync_();               break;
      case 'action.devices.QUERY':      payload = onQuery_(input.payload); break;
      case 'action.devices.EXECUTE':    payload = onExecute_(input.payload); break;
      case 'action.devices.DISCONNECT': payload = onDisconnect_();         break;
      default:
        return jsonOut_({ requestId: body.requestId, payload: { errorCode: 'notSupported' } });
    }
  } catch (err) {
    return jsonOut_({ requestId: body.requestId, payload: { errorCode: 'hardError', debugString: String(err) } });
  }

  return jsonOut_({ requestId: body.requestId, payload: payload });
}

/**
 * Best-effort Bearer-token check, as defense in depth behind the ?k= URL gate.
 *
 * Apps Script does NOT reliably expose request headers (e.headers is
 * undocumented), so we must NOT reject a request merely because no bearer is
 * present — that would drop Google's legitimate calls. Policy:
 *   - if a bearer token IS presented, it must match GH_LINK_TOKEN;
 *   - if none is presented, defer to the ?k= gate (already enforced) and allow.
 */
function authorizedRequest_(e) {
  var expected = PropertiesService.getScriptProperties().getProperty(GH.LINK_TOKEN);
  if (!expected) return false;   // not set up yet — fail closed

  var auth = '';
  if (e && e.headers) {
    for (var k in e.headers) {
      if (k.toLowerCase() === 'authorization') { auth = e.headers[k]; break; }
    }
  }
  if (!auth && e && e.parameter && e.parameter.access_token) {
    auth = 'Bearer ' + e.parameter.access_token;   // convenience for local testing
  }

  if (!auth) return true;                    // no bearer seen -> rely on ?k= gate
  return auth === 'Bearer ' + expected;      // bearer seen -> it must be correct
}

// --- SYNC -------------------------------------------------------------------

function onSync_() {
  var props  = PropertiesService.getScriptProperties();
  var homeId = requireHomeId_();
  var rooms  = tadoClient_().getRooms(homeId) || [];

  var devices = [];

  //Logger.log("onSync");

  rooms.forEach(function (room) {
    var roomName = room.name || ('Room ' + room.id);
    var rid      = room.id;

    // Thermostat — 'auto' maps to resume-schedule, 'heat' to manual hold.
    devices.push({
      id:   deviceId_('room', homeId, rid),
      type: 'action.devices.types.THERMOSTAT',
      traits: ['action.devices.traits.TemperatureSetting'],
      name: { name: roomName, defaultNames: ['tado ' + roomName], nicknames: [roomName] },
      willReportState: true,
      attributes: {
        availableThermostatModes: ['off', 'heat', 'auto'],
        thermostatTemperatureUnit: 'C'
      },
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-room' },
      roomHint: roomName
    });

    // Open-window sensor — OPEN / CLOSED.
    devices.push({
      id:   deviceId_('openwindow', homeId, rid),
      type: 'action.devices.types.SENSOR',
      traits: ['action.devices.traits.OpenClose'],
      name: {
        name: roomName + ' — Open Window',
        defaultNames: ['tado ' + roomName + ' open window'],
        nicknames: [roomName + ' open window']
      },
      willReportState: true,
      attributes: { discreteOnlyOpenClose: true },
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-sensor' },
      roomHint: roomName
    });

    // Open-window mode switch — stateful, on = heating suspended, off = normal.
    devices.push({
      id:   deviceId_('openwindowmode', homeId, rid),
      type: 'action.devices.types.SWITCH',
      traits: ['action.devices.traits.OnOff'],
      name: {
        name: roomName + ' — Open Window Mode',
        defaultNames: ['tado ' + roomName + ' open window mode'],
        nicknames: [roomName + ' open window mode']
      },
      willReportState: true,
      attributes: {},
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-action' },
      roomHint: roomName
    });
/*
    // Heating sensor — ACTIVE / INACTIVE (binary; heatingPower > 0).
    devices.push({
      id:   deviceId_('heating', homeId, rid),
      type: 'action.devices.types.SENSOR',
      traits: ['action.devices.traits.SensorState'],
      name: {
        name: roomName + ' — Heating',
        defaultNames: ['tado ' + roomName + ' heating'],
        nicknames: [roomName + ' heating']
      },
      willReportState: true,
      attributes: {
        sensorStatesSupported: [{
          name: 'HeatingActive',
          descriptiveCapability: 'BINARY',
          availableStates: ['ACTIVE', 'INACTIVE']
        }]
      },
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-sensor' },
      roomHint: roomName
    });

    // Humidity sensor — numeric percentage.
    devices.push({
      id:   deviceId_('humidity', homeId, rid),
      type: 'action.devices.types.SENSOR',
      traits: ['action.devices.traits.HumiditySetting'],
      name: {
        name: roomName + ' — Humidity',
        defaultNames: ['tado ' + roomName + ' humidity'],
        nicknames: [roomName + ' humidity']
      },
      willReportState: true,
      attributes: { queryOnlyHumiditySetting: true },
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-sensor' },
      roomHint: roomName
    });
*/
    // Per-room resume switch — stateful.
    // on  = manualControlTermination.type === 'NEXT_TIME_BLOCK' (will resume at next block).
    // off = any other state (MANUAL hold, TIMER, or no override — i.e. following schedule).
    // Turning on  → resumeRoomSchedule (NEXT_TIME_BLOCK termination).
    // Turning off → re-applies current setting as a permanent MANUAL hold (no-op if already off).
    devices.push({
      id:   deviceId_('resumeroom', homeId, rid),
      type: 'action.devices.types.SWITCH',
      traits: ['action.devices.traits.OnOff'],
      name: {
        name: 'Resume ' + roomName,
        defaultNames: ['tado resume ' + roomName],
        nicknames: ['resume ' + roomName]
      },
      willReportState: true,
      attributes: {},
      deviceInfo: { manufacturer: 'tado', model: 'tado-X-action' },
      roomHint: roomName
    });
  });

  // Whole-home actions modeled as SWITCH (OnOff) devices. Unlike SCENE devices,
  // switches reliably show as tiles, appear in the automation action picker,
  // and respond to voice in the current Google Home app.
  // presence is stateful (on = HOME, off = AWAY) → willReportState: true.
  // boost/alloff/activate-schedule are momentary (no persistent state) → willReportState: false.
  // Presence — LIGHT with OnOff (HOME/AWAY) + read-only Brightness (distance in km).
  // Requires Script Property TADO_FENCE_RADIUS_M (metres; default 150 if unset).
  devices.push({
    id:   deviceId_('presence', homeId),
    type: 'action.devices.types.LIGHT',
    traits: ['action.devices.traits.OnOff', 'action.devices.traits.Brightness'],
    name: { name: 'Presence', defaultNames: ['tado presence'], nicknames: ['presence', 'distance from home'] },
    willReportState: true,
    attributes: { queryOnlyBrightness: true },
    deviceInfo: { manufacturer: 'tado', model: 'tado-X-presence' }
  });
  devices.push(switchDevice_('boost',    homeId, 'Boost Heating',     false));
  devices.push(switchDevice_('alloff',   homeId, 'Heating Off',       false));
  devices.push(switchDevice_('resume',   homeId, 'Activate Schedule', false));

  // Read-only outdoor temperature sensor backed by tado° weather data.
  devices.push({
    id:   deviceId_('outdoor', homeId),
    type: 'action.devices.types.THERMOSTAT',
    traits: ['action.devices.traits.TemperatureSetting'],
    name: { name: 'Outdoor Temperature', defaultNames: ['tado outdoor temperature'], nicknames: ['outdoor temperature'] },
    willReportState: true,
    attributes: {
      availableThermostatModes: ['auto'],
      thermostatTemperatureUnit: 'C',
      queryOnlyTemperatureSetting: true
    },
    deviceInfo: { manufacturer: 'tado', model: 'tado-X-weather' }
  });

  return {
    agentUserId: props.getProperty(GH.AGENT_USER_ID) || ('tado-' + homeId),
    devices: devices
  };
}

function switchDevice_(kind, homeId, name, willReportState) {
  return {
    id:   deviceId_(kind, homeId),
    type: 'action.devices.types.SWITCH',
    traits: ['action.devices.traits.OnOff'],
    name: { name: name, defaultNames: ['tado ' + name], nicknames: [name] },
    willReportState: !!willReportState,
    attributes: {},
    deviceInfo: { manufacturer: 'tado', model: 'tado-X-action' }
  };
}

// --- QUERY ------------------------------------------------------------------

/**
 * Compute state fields for a single device from room data and presence.
 * Returns only trait state fields — no status wrapper. Callers add
 * status:'SUCCESS' (QUERY) or use directly (HomeGraph push).
 * Returns null for momentary whole-home switches (no persistent state).
 *
 * @param  {{kind:string, roomId:string}} parsed   Result of parseDeviceId_().
 * @param  {Object} roomsById                       Rooms indexed by id.
 * @param  {Object|null} weather                    tado° weather object, or null.
 * @param  {string|null} presence                   'HOME' | 'AWAY' | null.
 * @param  {number|null} distanceFromHome           Distance from home in metres, or null.
 * @return {Object|null}
 */
function computeDeviceState_(parsed, roomsById, weather, presence, distanceFromHome) {
  var room;

  if (parsed.kind === 'room') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    var sensor   = room.sensorDataPoints || {};
    var setting  = room.setting || {};
    var isOn     = setting.power === 'ON';
    var online   = !room.connection || room.connection.state === 'CONNECTED';
    var termType = room.manualControlTermination && room.manualControlTermination.type;
    var mode     = isOn ? (termType === 'MANUAL' || termType === 'TIMER' ? 'heat' : 'auto') : 'off';
    var state    = { online: online, thermostatMode: mode };
    if (sensor.insideTemperature && typeof sensor.insideTemperature.value === 'number') {
      state.thermostatTemperatureAmbient = sensor.insideTemperature.value;
    }
    if (sensor.humidity && typeof sensor.humidity.percentage === 'number') {
      state.thermostatHumidityAmbient = sensor.humidity.percentage;
    }
    if (setting.temperature && typeof setting.temperature.value === 'number') {
      state.thermostatTemperatureSetpoint = setting.temperature.value;
    } else if (!isOn && typeof state.thermostatTemperatureAmbient === 'number') {
      state.thermostatTemperatureSetpoint = state.thermostatTemperatureAmbient;
    }
    return state;

  } else if (parsed.kind === 'openwindow') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    return { online: true, openPercent: room.openWindow ? 100 : 0 };

  } else if (parsed.kind === 'openwindowmode') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    return { online: true, on: !!(room.openWindow && room.openWindow.activated) };

  } else if (parsed.kind === 'heating') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    var pct = room.heatingPower && typeof room.heatingPower.percentage === 'number'
                ? room.heatingPower.percentage : 0;
    return { online: true, currentSensorStateData: [{ name: 'HeatingActive', currentSensorState: pct > 0 ? 'ACTIVE' : 'INACTIVE' }] };

  } else if (parsed.kind === 'humidity') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    var sensor = room.sensorDataPoints || {};
    return { online: true, humidityAmbientPercent: sensor.humidity ? sensor.humidity.percentage : 0 };

  } else if (parsed.kind === 'resumeroom') {
    room = roomsById[parsed.roomId];
    if (!room) return null;
    var termination = room.manualControlTermination;
    return { online: true, on: !!(termination && termination.type === 'NEXT_TIME_BLOCK') };

  } else if (parsed.kind === 'presence') {
    var st = {};
    if (presence !== null) {
      st.online = true;
      st.on = presence === 'HOME';
    }
    if (distanceFromHome !== null) {
      st.online = true;
      var b = Math.round(distanceFromHome / 1000);
      st.brightness = b < 0 ? 0 : b > 100 ? 100 : b;
    }
    if (!st.online) return null;  // neither presence nor distance known — exclude from push
    return st;

  } else if (parsed.kind === 'outdoor') {
    var temp = weather && weather.outsideTemperature && typeof weather.outsideTemperature.celsius === 'number'
                 ? weather.outsideTemperature.celsius : null;
    if (temp === null) return null;
    return { online: true, thermostatMode: 'auto', thermostatTemperatureAmbient: temp };

  }

  return null;  // momentary whole-home switches (boost, alloff, resume)
}

function onQuery_(payload) {
  var homeId = requireHomeId_();
  var wanted = (payload && payload.devices) || [];
  var tado   = tadoClient_();

  console.log("onQuery");

  var roomsById = indexRoomsById_(tado.getRooms(homeId) || []);

  var out = {};
  wanted.forEach(function (d) {
    var parsed = parseDeviceId_(d.id);

    if (parsed.kind === 'room' && !roomsById[parsed.roomId]) {
      out[d.id] = { online: false, status: 'ERROR', errorCode: 'deviceNotFound' };
      return;
    }

    var presence = null;
    var distanceFromHome = null;
    if (parsed.kind === 'presence') {
      presence = getPresence_(homeId);
      distanceFromHome = getDistanceFromHome_(getCacheMobileDevices_(homeId));
    }

    var weather = parsed.kind === 'outdoor' ? getCacheWeather_(homeId) : null;

    var state = computeDeviceState_(parsed, roomsById, weather, presence, distanceFromHome);
    if (state) {
      out[d.id] = Object.assign({ status: 'SUCCESS' }, state);
    } else {
      // Momentary whole-home switches (boost, alloff, resume) — always OFF.
      out[d.id] = { online: true, status: 'SUCCESS', on: false };
    }
  });

  return { devices: out };
}

// --- EXECUTE ----------------------------------------------------------------

function onExecute_(payload) {
  var homeId  = requireHomeId_();
  var tado    = tadoClient_();
  var commands = (payload && payload.commands) || [];

  //Logger.log("onExecute");
  
  // Accumulate results keyed by a status → ids grouping (Google's format).
  var results = [];

  commands.forEach(function (command) {
    var devices    = command.devices || [];
    var executions = command.execution || [];

    devices.forEach(function (dev) {
      var parsed = parseDeviceId_(dev.id);
      executions.forEach(function (exec) {
        try {
          var states = runExecution_(tado, homeId, parsed, exec);
          results.push({ ids: [dev.id], status: 'SUCCESS', states: states });
        } catch (err) {
          results.push({
            ids: [dev.id],
            status: 'ERROR',
            errorCode: 'hardError',
            debugString: String(err)
          });
        }
      });
    });
  });

  return { commands: results };
}

/**
 * Execute one command against tado°, returning the reported states for the
 * Google response.
 */
function runExecution_(tado, homeId, parsed, exec) {
  var cmd    = exec.command;
  var params = exec.params || {};

  // --- Thermostat rooms ---
  if (parsed.kind === 'room') {
    if (cmd === 'action.devices.commands.ThermostatTemperatureSetpoint') {
      var celsius = clampTemp_(params.thermostatTemperatureSetpoint);
      tado.setRoomTemperature(homeId, parsed.roomId, celsius, { type: 'MANUAL' });
      return { thermostatMode: 'heat', thermostatTemperatureSetpoint: celsius };
    }
    if (cmd === 'action.devices.commands.ThermostatSetMode') {
      var mode = params.thermostatMode;
      if (mode === 'off') {
        tado.turnRoomOff(homeId, parsed.roomId, { type: 'MANUAL' });
        return { thermostatMode: 'off' };
      }
      if (mode === 'auto') {
        // Resume schedule — hand control back to tado°'s timetable.
        tado.resumeRoomSchedule(homeId, parsed.roomId);
        return { thermostatMode: 'auto' };
      }
      // 'heat': apply the current setpoint as a manual hold.
      var room = indexRoomsById_(tado.getRooms(homeId) || [])[parsed.roomId] || {};
      var target = (room.setting && room.setting.temperature && room.setting.temperature.value) || 21;
      tado.setRoomTemperature(homeId, parsed.roomId, target, { type: 'MANUAL' });
      return { thermostatMode: 'heat', thermostatTemperatureSetpoint: target };
    }
    throw new Error('Unsupported thermostat command: ' + cmd);
  }

  // --- Per-room open-window mode switch ---
  if (parsed.kind === 'openwindowmode') {
    if (cmd === 'action.devices.commands.OnOff') {
      if (params.on === true) {
        tado.setOpenWindow(homeId, parsed.roomId);
      } else {
        tado.deleteOpenWindow(homeId, parsed.roomId);
      }
    }
    return { on: params.on === true };
  }

  // --- Per-room resume switch ---
  if (parsed.kind === 'resumeroom') {
    if (cmd === 'action.devices.commands.OnOff') {
      if (params.on === true) {
        // Set NEXT_TIME_BLOCK termination — room resumes schedule at next block boundary.
        tado.resumeRoomSchedule(homeId, parsed.roomId);
      } else {
        // Convert to permanent MANUAL hold at the current setting.
        // No-op if no manual override is active (room already following schedule).
        var room = indexRoomsById_(tado.getRooms(homeId) || [])[parsed.roomId] || {};
        if (room.manualControlTermination) {
          var setting = room.setting || {};
          if (setting.power === 'OFF') {
            tado.turnRoomOff(homeId, parsed.roomId, { type: 'MANUAL' });
          } else {
            var celsius = (setting.temperature && setting.temperature.value) || 21;
            tado.setRoomTemperature(homeId, parsed.roomId, celsius, { type: 'MANUAL' });
          }
        }
      }
    }
    // Return inferred state — avoids a second getRooms() call to confirm.
    return { on: params.on === true };
  }

  // --- Whole-home switches (OnOff) ---
  if (cmd === 'action.devices.commands.OnOff') {
    var on = params.on === true;
    // Presence is stateful — on/off maps to HOME/AWAY. Boost/alloff/resume are
    // momentary — turning ON fires the action; turning OFF is a no-op.
    switch (parsed.kind) {
      case 'presence':
        setPresence_(homeId, on ? 'HOME' : 'AWAY');
        break;
      case 'boost':    if (on) tado.setBoost(homeId);                  break;
      case 'alloff':   if (on) tado.turnAllRoomsOff(homeId);           break;
      case 'resume':   if (on) tado.resumeSchedule(homeId);            break;
      default: throw new Error('Unknown switch: ' + parsed.kind);
    }
    return { on: on };
  }

  throw new Error('Unsupported command ' + cmd + ' for device kind ' + parsed.kind);
}

// --- DISCONNECT -------------------------------------------------------------

function onDisconnect_() {
  // Per Google's contract, revoke linking and return an empty object.
  // We rotate the link token so the old grant no longer authenticates.

  //Logger.log("onDisconnect");
  
  PropertiesService.getScriptProperties().setProperty(GH.LINK_TOKEN, randomToken_(32));
  return {};
}

// ===========================================================================
// Device id encoding
// ===========================================================================
// Format:  room-<homeId>-<roomId>           thermostat
//          openwindow-<homeId>-<roomId>      open-window sensor
//          openwindowmode-<homeId>-<roomId>   open-window mode switch
//          heating-<homeId>-<roomId>         heating sensor
//          humidity-<homeId>-<roomId>        humidity sensor
//          resumeroom-<homeId>-<roomId>      per-room resume switch
//          <kind>-<homeId>                   whole-home switches (presence/boost/alloff/resume/outdoor)

function deviceId_(kind, homeId, roomId) {
  var id = kind + '-' + homeId;
  if (roomId !== undefined && roomId !== null && roomId !== '') {
    id += '-' + roomId;
  }
  return id;
}

function parseDeviceId_(id) {
  var parts = String(id).split('-');
  return { kind: parts[0], homeId: parts[1], roomId: parts.length > 2 ? parts[2] : undefined };
}

// ===========================================================================
// Small helpers
// ===========================================================================

/**
 * Set tado° presence and update the ScriptCache so subsequent reads reflect
 * the new value immediately without waiting for the TTL to expire.
 */
function setPresence_(homeId, presence) {
  tadoClient_().setPresence(homeId, presence);
  try {
    CacheService.getScriptCache().put(
      PRESENCE_CACHE_KEY_PREFIX + homeId, presence, PRESENCE_CACHE_TTL_SEC);
  } catch (e) {}
}

/**
 * Return the current tado° presence ('HOME' | 'AWAY') from ScriptCache, or
 * fetch live from tado° and populate the cache (TTL 15 min) on a miss.
 * Returns null if the value cannot be determined.
 */
function getPresence_(homeId) {
  var cache = CacheService.getScriptCache();
  var key   = PRESENCE_CACHE_KEY_PREFIX + homeId;
  var hit   = cache.get(key);
  if (hit) return hit;
  try {
    var st = tadoClient_().getHomeState(homeId);
    var presence = (st && st.presence) || null;
    if (presence) cache.put(key, presence, PRESENCE_CACHE_TTL_SEC);
    return presence;
  } catch (e) { return null; }
}

/**
 * Compute distance-from-home (in metres) from raw getMobileDevices data.
 * Uses the nearest geo-tracked, non-stale device. Returns 0 when that device
 * is at home, a positive metre value otherwise, or null when no usable device
 * location is available.
 *
 * radius is the home geofence radius in metres, read from the
 * TADO_FENCE_RADIUS_M script property (default 400 m when not set).
 *
 * tado° encodes distance as a dimensionless relativeDistanceFromHomeFence (rel)
 * via rel = 1 / (1 + (d0/d)^(1/3)) = cbrt(d) / (cbrt(d) + cbrt(d0)), where d is
 * the distance in metres from the fence and d0 = 9200 m. Inverting gives the
 * distance from the fence, and adding radius gives the distance from the home
 * centre:
 *   distance = radius + d0 * (rel / (1 - rel))^3
 *
 * @param  {Array|null} mobileDevices  Raw getMobileDevices array, or null.
 * @return {number|null}               Distance from home in metres, or null.
 */
function getDistanceFromHome_(mobileDevices) {
  if (!mobileDevices) return null;
  var best = null;
  mobileDevices.forEach(function (d) {
    if (!d.settings || !d.settings.geoTrackingEnabled) return;
    var loc = d.location;
    if (!loc || loc.stale) return;
    var rel = typeof loc.relativeDistanceFromHomeFence === 'number'
                ? loc.relativeDistanceFromHomeFence : Infinity;
    if (best === null || rel < best.rel) {
      best = { rel: rel, atHome: !!loc.atHome };
    }
  });
  if (best === null) return null;
  if (best.atHome) return 0;
  var radius = Number(PropertiesService.getScriptProperties().getProperty('TADO_FENCE_RADIUS_M')) || 400;
  return radius + 9200 * Math.pow(best.rel / (1 - best.rel), 3);
}

function tadoClient_() {
  // Store tado° tokens in Script Properties so the Web App (executed as the
  // owner) shares them regardless of who triggers a request.
  return Tado.create({ store: PropertiesService.getScriptProperties() });
}

function requireHomeId_() {
  var id = PropertiesService.getScriptProperties().getProperty(GH.HOME_ID);
  if (!id) throw new Error('GH_HOME_ID not set — run setupGoogleHomeAction() first.');
  return id;
}

function indexRoomsById_(rooms) {
  var map = {};
  rooms.forEach(function (r) { map[String(r.id)] = r; });
  return map;
}

/** Clamp a requested setpoint into tado°'s supported heating range. */
function clampTemp_(celsius) {
  var c = Number(celsius);
  if (isNaN(c)) c = 21;
  if (c < 5)  c = 5;
  if (c > 25) c = 25;
  return Math.round(c * 10) / 10;   // tado° accepts 0.1° steps
}

/** Generate a random hex-ish token of the given length from UUIDs. */
function randomToken_(len) {
  var s = '';
  while (s.length < len) {
    s += Utilities.getUuid().replace(/-/g, '');
  }
  return s.slice(0, len);
}

// --- Output builders --------------------------------------------------------

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function htmlOut_(msg) {
  return HtmlService.createHtmlOutput('<p>' + msg + '</p>');
}

/**
 * Redirect the browser to `url`.
 *
 * Apps Script serves HtmlService output from a SANDBOXED iframe on
 * *.googleusercontent.com. A plain `location.replace()` / `<meta refresh>`
 * only navigates that inner sandbox frame, and a cross-origin navigation from
 * inside it (to Google's oauth-redirect host) is blocked — the page just hangs
 * on the /exec?p=auth URL. Navigating `window.top.location` instead moves the
 * real top-level browser window, which CAN go cross-origin, so account linking
 * completes. The visible link uses target="_top" as a manual fallback.
 */
function redirectHtml_(url) {
  var forAttr = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');   // safe in href
  var forJs   = url.replace(/\\/g, '\\\\').replace(/"/g, '\\"');      // safe in JS string
  return HtmlService
    .createHtmlOutput(
      '<!doctype html><html><body>' +
      '<script>window.top.location.href = "' + forJs + '";</script>' +
      '<p>Redirecting… If nothing happens, ' +
      '<a href="' + forAttr + '" target="_top">tap here to continue</a>.</p>' +
      '</body></html>')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ===========================================================================
// Test harness — run these from the editor to validate without Google Home.
// ===========================================================================

/** Logs the SYNC payload (real getRooms call). */
function test_sync() {
  Logger.log(JSON.stringify(onSync_(), null, 2));
}

/** Logs QUERY for every room the SYNC would expose. */
function test_query() {
  var sync = onSync_();
  var devices = sync.devices
    .filter(function (d) { return d.type === 'action.devices.types.THERMOSTAT'; })
    .map(function (d) { return { id: d.id }; });
  Logger.log(JSON.stringify(onQuery_({ devices: devices }), null, 2));
}

/**
 * Sets the FIRST room to 21°C via the EXECUTE path (this WRITES to tado°),
 * then logs the result. Comment out if you don't want a live change.
 */
function test_executeSetpoint() {
  var homeId = requireHomeId_();
  var rooms  = tadoClient_().getRooms(homeId) || [];
  if (!rooms.length) { Logger.log('No rooms.'); return; }
  var id = deviceId_('room', homeId, rooms[0].id);
  var res = onExecute_({
    commands: [{
      devices: [{ id: id }],
      execution: [{
        command: 'action.devices.commands.ThermostatTemperatureSetpoint',
        params: { thermostatTemperatureSetpoint: 21 }
      }]
    }]
  });
  Logger.log(JSON.stringify(res, null, 2));
}
