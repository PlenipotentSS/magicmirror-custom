// Lucid Air cabin climate from the command line, for Wren (Hermes) over a restricted SSH key.
//
//   node lucid-ctl.js status            → {"result":"ok","power":"sleep","hvac":"off","setTempC":21,...}
//   node lucid-ctl.js climate on [°C]   → precondition the cabin (default 21 °C, allowed 16-28)
//   node lucid-ctl.js climate off
//
// Uses the module's saved session (token.json) when it is still valid and never writes that file, so the mirror
// panel's own login is never disturbed. Otherwise it logs in with the module's username/password just for this
// call. At most MAX_PER_DAY commands a day, so a broken schedule can't hammer the car.

const fs = require("fs");
const path = require("path");
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const googleProtoFiles = require("google-proto-files");

const PROTO_DIR = path.join(__dirname, "proto");
const TOKEN_FILE = path.join(__dirname, "token.json");
const LOG_FILE = path.join(__dirname, "lucid-ctl-log.json");
const API_HOST = "mobile.deneb.prod.infotainment.pdx.atieva.com:443";
const MAX_PER_DAY = 30;
const MIN_C = 16, MAX_C = 28, DEFAULT_C = 21;

const HVAC = { 0: "unknown", 1: "on", 2: "off", 3: "precondition", 5: "residual_heating", 6: "keep_temp", 7: "heatstroke_prevention" };
const POWER = { 0: "unknown", 1: "sleep", 2: "wink", 3: "accessory", 4: "drive", 5: "charging", 6: "sleep_charge", 7: "updating" };
const HVAC_OFF = 2, HVAC_PRECONDITION = 3;
const HVAC_RUNNING = new Set(["on", "precondition", "keep_temp"]);
const CONFIRM_TRIES = 9, CONFIRM_EVERY_MS = 5000;   // up to ~45 s for the car to report the change

function load(file) {
  const opts = { keepCase: true, longs: String, enums: Number, defaults: true, oneofs: true,
    includeDirs: [PROTO_DIR, path.dirname(googleProtoFiles.getProtoPath())] };
  return grpc.loadPackageDefinition(protoLoader.loadSync(path.join(PROTO_DIR, file), opts)).mobilegateway.protos;
}

const creds = grpc.credentials.createSsl();
const loginStub = new (load("login_session.proto").LoginSession)(API_HOST, creds);
const vehicleStub = new (load("climate_control.proto").VehicleStateService)(API_HOST, creds);

const deadline = (s = 20) => ({ deadline: new Date(Date.now() + s * 1000) });
const call = (stub, method, req, meta) => new Promise((resolve, reject) => {
  const cb = (err, res) => (err ? reject(err) : resolve(res));
  meta ? stub[method](req, meta, deadline(), cb) : stub[method](req, deadline(), cb);
});

function credentials() {
  const configFile = process.env.MM_CONFIG_FILE || path.resolve(__dirname, "../../config/config.js");
  const mod = (require(configFile).modules || []).find(m => m.module === "MMM-LucidCar");
  if (!mod || !mod.config || !mod.config.username || !mod.config.password) {
    throw new Error("MMM-LucidCar username/password not found in " + configFile);
  }
  return mod.config;
}

async function session() {
  try {
    const t = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    if (t.id_token && t.expiry_at && Date.now() < t.expiry_at - 120 * 1000) return { token: t.id_token, vehicleId: t.vehicle_id };
  } catch (_) { /* fall through to a login */ }
  const { username, password } = credentials();
  const res = await call(loginStub, "Login", {
    username, password, notification_channel_type: 1, os: 1,
    device_id: "mmm-lucid-ctl", notification_device_token: "mmm-lucid-ctl", locale: "en_US", client_name: "mmm-lucid-ctl/1.0",
  });
  if (!res.session_info || !res.session_info.id_token) throw new Error("Lucid login returned no session");
  const v = (res.user_vehicle_data || [])[0];
  return { token: res.session_info.id_token, vehicleId: v && v.vehicle_id };
}

function authMeta(token) {
  const meta = new grpc.Metadata();
  meta.add("authorization", "Bearer " + token);
  return meta;
}

async function vehicle(s) {
  const res = await call(loginStub, "GetUserVehicles", {}, authMeta(s.token));
  const list = res.user_vehicle_data || [];
  const v = list.find(x => x.vehicle_id === s.vehicleId) || list[0];
  if (!v) throw new Error("No Lucid vehicle on this account");
  return v;
}

function summary(v) {
  const st = v.state || {}, hvac = st.hvac || {}, cabin = st.cabin || {}, batt = st.battery || {};
  return {
    result: "ok",
    power: POWER[st.power] || "unknown",
    hvac: HVAC[hvac.power] || "unknown",
    setTempC: hvac.front_left_set_temperature || null,
    interiorTempC: cabin.interior_temp ?? null,
    exteriorTempC: cabin.exterior_temp ?? null,
    chargePercent: batt.charge_percent ?? null,
  };
}

function countToday() {
  const today = new Date().toISOString().slice(0, 10);
  let log = {};
  try { log = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch (_) { /* first use */ }
  if (log.day !== today) log = { day: today, n: 0 };
  if (log.n >= MAX_PER_DAY) return false;
  log.n += 1;
  fs.writeFileSync(LOG_FILE, JSON.stringify(log));
  return true;
}

async function climate(on, tempC) {
  if (!countToday()) return { result: "error", code: "DAILY_LIMIT", message: `Already ${MAX_PER_DAY} climate commands today.` };
  const s = await session();
  const v = await vehicle(s);
  const meta = authMeta(s.token);
  let woke = false;
  if ((v.state || {}).power === 1) {          // asleep: wake it first (as python-lucidmotors does)
    await call(vehicleStub, "WakeupVehicle", { vehicle_id: v.vehicle_id }, meta);
    woke = true;
  }
  await call(vehicleStub, "SetCabinTemperature",
    { temperature: on ? tempC : 0, state: on ? HVAC_PRECONDITION : HVAC_OFF, vehicle_id: v.vehicle_id }, meta);
  // The car's reported state lags the command (2026-11-28: a readback right after "on" still said asleep / off while
  // the climate was running). Poll until it reports the change, so callers can say "confirmed" or "not yet".
  let last = null;
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    await new Promise(r => setTimeout(r, CONFIRM_EVERY_MS));
    try {
      last = summary(await vehicle(s));
      if (on ? HVAC_RUNNING.has(last.hvac) : last.hvac === "off") break;
    } catch (_) { /* keep trying; the command itself already went through */ }
  }
  const confirmed = !!last && (on ? HVAC_RUNNING.has(last.hvac) : last.hvac === "off");
  return { result: "ok", climate: on ? "on" : "off", tempC: on ? tempC : null, woke, confirmed,
    reported: last && { power: last.power, hvac: last.hvac, interiorTempC: last.interiorTempC } };
}

async function main(argv) {
  const [cmd, sub, arg] = argv;
  if (cmd === "status") return summary(await vehicle(await session()));
  if (cmd === "climate" && sub === "off" && arg === undefined) return climate(false);
  if (cmd === "climate" && sub === "on") {
    const t = arg === undefined ? DEFAULT_C : Number(arg);
    if (!Number.isFinite(t) || t < MIN_C || t > MAX_C) {
      return { result: "error", code: "BAD_TEMP", message: `Temperature must be ${MIN_C}-${MAX_C} °C.` };
    }
    return climate(true, Math.round(t * 2) / 2);
  }
  return { result: "error", code: "USAGE", message: "usage: lucid-ctl.js status | climate on [°C] | climate off" };
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then(out => { console.log(JSON.stringify(out)); process.exit(out.result === "ok" ? 0 : 1); })
    .catch(e => {
      console.log(JSON.stringify({ result: "error", code: e.code !== undefined ? "GRPC_" + e.code : "FAILED", message: e.details || e.message }));
      process.exit(1);
    });
}

module.exports = { main };
