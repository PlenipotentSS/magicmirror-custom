// Rivian login for MMM-RivianCar: shared by node_helper.js and the command line.
//
// The module never logs in by itself: every Rivian login can text Steven an MFA code, and an automatic
// re-login every update cycle once texted him every 5 minutes (2026-11-27). When the session dies the module
// marks token.json "needsCode" and waits. Wren (Hermes on the Wren Mac mini) checks `status`, texts Steven,
// and on his READY runs `request` (Rivian texts him a code) and then `code <digits>`.
//
//   node rivian-auth.js status            → {"state":"ok"|"needs_code"|"code_requested", ...}
//   node rivian-auth.js request           → {"result":"code_sent"|"logged_in"|"error", "message":...}
//   node rivian-auth.js code 123456       → {"result":"logged_in"|"error", "message":...}
//
// Wren reaches this over SSH with a key that may only run rivian-auth-ssh.sh (see that file).

const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");
const { v4: uuidv4 } = require("uuid");

const TOKEN_FILE = path.join(__dirname, "token.json");
const GQL_GATEWAY = "https://rivian.com/api/gql/gateway/graphql";
const BASE_HEADERS = {
  "User-Agent": "RivianApp/707 CFNetwork/1237 Darwin/20.4.0",
  "Accept": "application/json",
  "Content-Type": "application/json",
  "Apollographql-Client-Name": "com.rivian.ios.consumer-apollo-ios",
};

const MIN_REQUEST_GAP_MS = 90 * 1000;   // one code request per 90 s ...
const MAX_REQUESTS_PER_HOUR = 4;        // ... and at most 4 an hour, so nothing can turn into a text loop again
const OTP_TTL_MS = 15 * 60 * 1000;      // after this a requested code is treated as expired

// ── token.json ────────────────────────────────────────────────────────────────

function load() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  } catch (_) {
    return {};
  }
}

function save(session) {
  const tmp = TOKEN_FILE + ".tmp" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2));
  fs.renameSync(tmp, TOKEN_FILE);
}

function hasSession(s) {
  return Boolean(s && s.userSessionToken && s.accessToken && !s.needsCode);
}

// The session stopped working: forget the tokens, keep the vehicle id, wait for Wren/Steven.
function markNeedsCode(reason) {
  const s = load();
  if (s.needsCode) return s;
  const next = {
    vehicleId: s.vehicleId || null,
    requests: s.requests || [],
    needsCode: true,
    needsCodeSince: Date.now(),
    reason: reason || "session expired",
  };
  if (s.pending) next.pending = s.pending;
  save(next);
  return next;
}

// A code request in progress. Kept apart from the working session so a request never breaks it; older files
// stored it at the top level (otpToken/otpRequestedAt), which is still understood.
function pendingOf(s) {
  if (s.pending && s.pending.otpToken) return s.pending;
  if (s.otpToken) {
    return { otpToken: s.otpToken, csrfToken: s.csrfToken, appSessionToken: s.appSessionToken, requestedAt: s.otpRequestedAt };
  }
  return null;
}

function status() {
  const s = load();
  if (hasSession(s)) return { state: "ok", vehicleId: s.vehicleId || null };
  const p = pendingOf(s);
  const fresh = p && p.requestedAt && Date.now() - p.requestedAt < OTP_TTL_MS;
  return {
    state: fresh ? "code_requested" : "needs_code",
    since: s.needsCodeSince || null,
    requestedAt: (p && p.requestedAt) || null,
    reason: s.reason || (Object.keys(s).length ? "no session" : "never logged in"),
  };
}

// ── Rivian GraphQL ────────────────────────────────────────────────────────────

async function gql(body, extraHeaders = {}) {
  const res = await fetch(GQL_GATEWAY, {
    method: "POST",
    headers: { ...BASE_HEADERS, "dc-cid": "m-ios-" + uuidv4(), ...extraHeaders },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw Object.assign(new Error(`Rivian answered HTTP ${res.status} with a non-JSON page`), { code: "HTTP_" + res.status });
  }
  if (json.errors && json.errors.length > 0) {
    const code = json.errors[0]?.extensions?.code || "GQL_ERROR";
    const msg = json.errors[0]?.message || JSON.stringify(json.errors[0]);
    throw Object.assign(new Error(msg), { code });
  }
  return json.data;
}

function credentials() {
  const configFile = process.env.MM_CONFIG_FILE || path.resolve(__dirname, "../../config/config.js");
  const config = require(configFile);
  const mod = (config.modules || []).find(m => m.module === "MMM-RivianCar");
  if (!mod || !mod.config || !mod.config.username || !mod.config.password) {
    throw new Error("MMM-RivianCar username/password not found in " + configFile);
  }
  return { email: mod.config.username, password: mod.config.password };
}

// ── Login steps ───────────────────────────────────────────────────────────────

// Starts a login. Rivian usually answers with an MFA challenge and texts Steven a code.
async function requestCode() {
  const s = load();
  const now = Date.now();
  const recent = (s.requests || []).filter(t => now - t < 3600 * 1000);
  if (recent.length && now - recent[recent.length - 1] < MIN_REQUEST_GAP_MS) {
    return { result: "error", code: "TOO_SOON", message: "A code was requested less than 90 seconds ago; use that one." };
  }
  if (recent.length >= MAX_REQUESTS_PER_HOUR) {
    return { result: "error", code: "RATE_LIMIT", message: `Already ${recent.length} code requests in the last hour; try again later.` };
  }
  recent.push(now);
  save({ ...s, requests: recent });

  const { email, password } = credentials();
  const csrf = (await gql({
    operationName: "CreateCSRFToken",
    query: "mutation CreateCSRFToken { createCsrfToken { __typename csrfToken appSessionToken } }",
  })).createCsrfToken;

  const login = (await gql(
    {
      operationName: "Login",
      query: `mutation Login($email: String!, $password: String!) {
  login(email: $email, password: $password) {
    __typename
    ... on MobileLoginResponse { __typename accessToken refreshToken userSessionToken }
    ... on MobileMFALoginResponse { __typename otpToken }
  }
}`,
      variables: { email, password },
    },
    { "Csrf-Token": csrf.csrfToken, "A-Sess": csrf.appSessionToken }
  )).login;

  const latest = load();
  if (login.__typename === "MobileMFALoginResponse") {
    latest.pending = { otpToken: login.otpToken, csrfToken: csrf.csrfToken, appSessionToken: csrf.appSessionToken, requestedAt: Date.now() };
    save(latest);
    return { result: "code_sent", message: "Rivian is texting a code." };
  }
  save(sessionFrom(latest, csrf, login));
  return { result: "logged_in", message: "Rivian logged in without asking for a code." };
}

async function submitCode(otpCode) {
  const code = String(otpCode || "").trim();
  if (!/^\d{4,8}$/.test(code)) return { result: "error", code: "BAD_CODE", message: "That doesn't look like a Rivian code." };
  const p = pendingOf(load());
  if (!p) return { result: "error", code: "NO_REQUEST", message: "No code was requested; request one first." };
  if (!p.requestedAt || Date.now() - p.requestedAt > OTP_TTL_MS) {
    return { result: "error", code: "EXPIRED", message: "That code request has expired; request a new one." };
  }
  const { email } = credentials();
  let login;
  try {
    login = (await gql(
      {
        operationName: "LoginWithOTP",
        query: `mutation LoginWithOTP($email: String!, $otpCode: String!, $otpToken: String!) {
  loginWithOTP(email: $email, otpCode: $otpCode, otpToken: $otpToken) {
    __typename
    ... on MobileLoginResponse { __typename accessToken refreshToken userSessionToken }
  }
}`,
        variables: { email, otpCode: code, otpToken: p.otpToken },
      },
      { "Csrf-Token": p.csrfToken, "A-Sess": p.appSessionToken }
    )).loginWithOTP;
  } catch (e) {
    // a wrong code keeps the request open so Steven can send it again
    return { result: "error", code: e.code || "REJECTED", message: "Rivian didn't accept the code: " + e.message };
  }
  if (!login || !login.userSessionToken) {
    return { result: "error", code: "NO_SESSION", message: "Rivian accepted the code but returned no session." };
  }
  save(sessionFrom(load(), p, login));
  return { result: "logged_in", message: "Rivian is connected." };
}

// A fresh session: the login's own csrf/app-session tokens, plus what we keep across logins.
function sessionFrom(base, csrf, login) {
  return {
    csrfToken: csrf.csrfToken,
    appSessionToken: csrf.appSessionToken,
    accessToken: login.accessToken,
    refreshToken: login.refreshToken,
    userSessionToken: login.userSessionToken,
    vehicleId: base.vehicleId || null,
    requests: base.requests || [],
    loggedInAt: Date.now(),
  };
}

module.exports = { TOKEN_FILE, load, save, hasSession, markNeedsCode, status, requestCode, submitCode, gql };

// ── Command line ──────────────────────────────────────────────────────────────

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const run = {
    status: async () => status(),
    request: () => requestCode(),
    code: () => submitCode(arg),
  }[cmd];
  if (!run) {
    console.log(JSON.stringify({ result: "error", code: "USAGE", message: "usage: rivian-auth.js status | request | code <digits>" }));
    process.exit(2);
  }
  run()
    .then(out => {
      console.log(JSON.stringify(out));
      process.exit(out.result === "error" ? 1 : 0);
    })
    .catch(e => {
      console.log(JSON.stringify({ result: "error", code: e.code || "FAILED", message: e.message }));
      process.exit(1);
    });
}
