const NodeHelper = require("node_helper");
const fetch = require("node-fetch");
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
// Logins live in rivian-auth.js and only run when Wren (or the on-mirror code box) asks: never automatically.
const auth = require("./rivian-auth");

const GQL_GATEWAY = "https://rivian.com/api/gql/gateway/graphql";

const BASE_HEADERS = {
  "User-Agent": "RivianApp/707 CFNetwork/1237 Darwin/20.4.0",
  "Accept": "application/json",
  "Content-Type": "application/json",
  "Apollographql-Client-Name": "com.rivian.ios.consumer-apollo-ios",
};

// Fields we care about for the display
const STATE_FIELDS = [
  "batteryLevel",
  "distanceToEmpty",
  "chargerState",
  "chargePortState",
  "timeToEndOfCharge",
  "powerState",
  "doorFrontLeftClosed",   "doorFrontLeftLocked",
  "doorFrontRightClosed",  "doorFrontRightLocked",
  "doorRearLeftClosed",    "doorRearLeftLocked",
  "doorRearRightClosed",   "doorRearRightLocked",
  "closureFrunkClosed",
  "closureLiftgateClosed",
  "closureTonneauClosed",
  "windowFrontLeftClosed",
  "windowFrontRightClosed",
  "windowRearLeftClosed",
  "windowRearRightClosed",
  "gearStatus",
  "vehicleMileage",
];

// Each field returns { timeStamp, value } — special fields use different shapes
const VALUE_TMPL     = "{ timeStamp value }";
const GEO_TMPL       = "{ latitude longitude timeStamp }";
const CLOUD_TMPL     = "{ __typename lastSync hasSynced }";
const GNSS_ERR_TMPL  = "{ latitude longitude positionVertical heading speed timeStamp }";

const FIELD_FRAGMENT = STATE_FIELDS
  .map(f => `${f} ${VALUE_TMPL}`)
  .join(" ");

module.exports = NodeHelper.create({

  start() {
    console.log("[MMM-RivianCar] helper started");
    this.config = null;
    this.session = null;   // { csrfToken, appSessionToken, userSessionToken, accessToken, refreshToken }
    this.vehicleId = null;
    this._loadSession();
  },

  socketNotificationReceived(notification, payload) {
    if (notification === "RIVIAN_START") {
      this.config = payload.config;
      this._run();
    }
    if (notification === "RIVIAN_FETCH") {
      if (this.config) this._run();
    }
    if (notification === "RIVIAN_OTP") {
      // A code typed into the on-mirror box (only works after a code was requested via Wren / rivian-auth.js)
      auth.submitCode(payload.otpCode)
        .then(r => (r.result === "logged_in" ? this._run()
          : this.sendSocketNotification("RIVIAN_ERROR", { message: r.message })))
        .catch(e => this.sendSocketNotification("RIVIAN_ERROR", { message: e.message }));
    }
  },

  // ── Persistence (token.json, shared with rivian-auth.js) ──────────────────

  _loadSession() {
    this.session = auth.load();
    this.vehicleId = this.session.vehicleId || null;
  },

  _saveSession(data) {
    const latest = auth.load();          // rivian-auth.js may have written since we loaded
    this.session = { ...latest, ...data };
    if (this.vehicleId) this.session.vehicleId = this.vehicleId;
    try {
      auth.save(this.session);
    } catch (e) {
      console.warn("[MMM-RivianCar] Could not save session:", e.message);
    }
  },

  // ── HTTP helpers ──────────────────────────────────────────────────────────

  async _gql(body, extraHeaders = {}) {
    const res = await fetch(GQL_GATEWAY, {
      method: "POST",
      headers: {
        ...BASE_HEADERS,
        "dc-cid": "m-ios-" + uuidv4(),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (json.errors && json.errors.length > 0) {
      const code = json.errors[0]?.extensions?.code || "GQL_ERROR";
      const msg  = json.errors[0]?.message || JSON.stringify(json.errors[0]);
      throw Object.assign(new Error(msg), { code });
    }
    return json.data;
  },

  _authHeaders() {
    return {
      "Csrf-Token": this.session.csrfToken,
      "A-Sess":     this.session.appSessionToken,
      "U-Sess":     this.session.userSessionToken,
    };
  },

  // ── Auth state ────────────────────────────────────────────────────────────
  // No automatic login, ever: each Rivian login can text Steven an MFA code (2026-11-27 it re-logged in every
  // 5 minutes). Without a session the module marks token.json needsCode and waits for Wren to run
  // rivian-auth.js request / code (see that file). token.json is re-read every cycle to pick that up.

  async _ensureSession() {
    this._loadSession();
    if (auth.hasSession(this.session)) {
      if (this.waitingForCode) console.log("[MMM-RivianCar] New Rivian session found, resuming");
      this.waitingForCode = false;
      return true;
    }
    if (!this.session.needsCode) {
      this.session = auth.markNeedsCode(Object.keys(this.session).length ? "no session" : "never logged in");
    }
    if (!this.waitingForCode) {
      console.warn("[MMM-RivianCar] No Rivian session: waiting for a login code via Wren (no automatic login)");
      this.waitingForCode = true;
    }
    this.sendSocketNotification("RIVIAN_ERROR", { message: "Rivian needs a new login code. Wren will text Steven." });
    return false;
  },

  // ── Vehicle discovery ─────────────────────────────────────────────────────

  async _discoverVehicle() {
    if (this.vehicleId) return;
    console.log("[MMM-RivianCar] Discovering vehicle...");
    const data = await this._gql(
      {
        operationName: "getUserInfo",
        query: `query getUserInfo {
  currentUser {
    __typename id
    vehicles {
      id vin name
      vehicle { __typename id vin make model modelYear }
    }
  }
}`,
      },
      this._authHeaders()
    );
    const vehicles = data?.currentUser?.vehicles || [];
    if (vehicles.length === 0) throw new Error("No Rivian vehicles on account");
    this.vehicleId = vehicles[0].id;
    this._saveSession({ vehicleId: this.vehicleId });
    console.log("[MMM-RivianCar] Vehicle ID:", this.vehicleId);
  },

  // ── State fetch ───────────────────────────────────────────────────────────

  async _fetchState() {
    const data = await this._gql(
      {
        operationName: "GetVehicleState",
        query: `query GetVehicleState($vehicleID: String!) {
  vehicleState(id: $vehicleID) { ${FIELD_FRAGMENT} }
}`,
        variables: { vehicleID: this.vehicleId },
      },
      this._authHeaders()
    );

    const s = data.vehicleState;
    if (!s) throw new Error("Empty vehicleState in response");

    const v = field => s[field]?.value ?? null;

    const allLocked =
      v("doorFrontLeftLocked") === "locked" &&
      v("doorFrontRightLocked") === "locked" &&
      v("doorRearLeftLocked") === "locked" &&
      v("doorRearRightLocked") === "locked";

    const openDoors = [];
    const doorMap = {
      "FL door": "doorFrontLeftClosed",
      "FR door": "doorFrontRightClosed",
      "RL door": "doorRearLeftClosed",
      "RR door": "doorRearRightClosed",
      "Frunk":   "closureFrunkClosed",
      "Liftgate":"closureLiftgateClosed",
      "Tonneau": "closureTonneauClosed",
    };
    for (const [label, field] of Object.entries(doorMap)) {
      const val = v(field);
      if (val === "open" || val === false || val === "false") openDoors.push(label);
    }

    const openWindows = ["windowFrontLeftClosed","windowFrontRightClosed",
                         "windowRearLeftClosed","windowRearRightClosed"]
      .filter(f => v(f) === "open" || v(f) === false || v(f) === "false");

    const chargerState = (v("chargerState") || "").toLowerCase();

    const payload = {
      chargePercent:    v("batteryLevel"),
      remainingRange:   v("distanceToEmpty"),
      locked:           allLocked ? "locked" : "unlocked",
      chargeState:      chargerState,
      chargePortOpen:   v("chargePortState") !== "closed",
      timeToEndCharge:  v("timeToEndOfCharge"),
      powerState:       (v("powerState") || "").toLowerCase(),
      openDoors,
      windowsOpen:      openWindows.length > 0,
      gearStatus:       (v("gearStatus") || "").toLowerCase(),
      lastUpdated:      Date.now(),
    };

    this.sendSocketNotification("RIVIAN_DATA", payload);
  },

  // ── Main run ──────────────────────────────────────────────────────────────

  async _run() {
    try {
      if (!(await this._ensureSession())) return;
      await this._discoverVehicle();
      await this._fetchState();
    } catch (e) {
      // If auth failed, clear session so next run re-authenticates
      if (e.code === "UNAUTHENTICATED" || e.code === "UNAUTHORIZED") {
        console.warn("[MMM-RivianCar] Session expired: waiting for a login code via Wren (no automatic login)");
        this.session = auth.markNeedsCode("session expired");
        this.waitingForCode = true;
      }
      console.error("[MMM-RivianCar] Run error:", e.message);
      this.sendSocketNotification("RIVIAN_ERROR", { message: e.message });
    }
  },

});
