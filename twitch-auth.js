'use strict';

/* =====================================================================
 * twitch-auth.js — Twitch OAuth 2.0 for RNGesus's category changer
 * =====================================================================
 *
 * What this file owns, and nothing else:
 *   - building the authorize URL (with a one-shot CSRF `state`)
 *   - exchanging the authorization code for tokens
 *   - refreshing on demand (the caller decides *when*; in practice the
 *     Helix layer refreshes reactively on a 401, per Twitch's own advice)
 *   - revoking the link at Twitch and dropping the local record
 *
 * What it deliberately does NOT own:
 *   - Helix API calls (see twitch-helix.js)
 *   - HTTP routing / the server (server.js wires this in a later sprint)
 *   - the encrypted vault itself. Every function that needs storage takes an
 *     injected `store`, so this module can be tested with a stub and never
 *     requires secrets.js.
 *
 * The store is S1's vault (secrets.js), addressed by flat dotted keys exactly
 * as KEY_SPEC defines them:
 *   twitch.clientId, twitch.clientSecret, twitch.storedAt,
 *   twitch.refreshToken, twitch.login, twitch.userId, twitch.scopes,
 *   twitch.linkedAt, twitch.refreshedAt
 *
 * Store contract used here:
 *   store.get(key)            -> value | null          (never throws)
 *   store.getMany(keys)       -> { key: value|null }   (optional)
 *   store.set(key, value)     -> {ok, ...}             (never throws)
 *   store.delete(key)         -> {ok, ...}             (never throws)
 *   store.revoke('twitch')    -> {ok, removed:[]}      (clears the whole group)
 *
 * The one security rule that shapes the whole file: the refresh token is the
 * durable credential and it is the only thing that reaches the store. The
 * access token lives in this module's closure and dies with the process.
 *
 * Nothing here logs, throws or returns a token, a secret, or a URL.
 * ===================================================================== */

const crypto = require('node:crypto');

/* ---------------------------------------------------------------------
 * Constants
 * ------------------------------------------------------------------- */

const DEFAULT_ENDPOINTS = Object.freeze({
  authorize: 'https://id.twitch.tv/oauth2/authorize',
  token: 'https://id.twitch.tv/oauth2/token',
  revoke: 'https://id.twitch.tv/oauth2/revoke',
});

// Exactly one scope. `user:edit:broadcast` is the wider sibling; we never ask for it.
const SCOPE = 'channel:manage:broadcast';

// Twitch matches the redirect URI byte for byte, and its console refuses a literal
// IP here ("Redirect URIs must use HTTPS protocol") - so `localhost` is the only
// spelling it will accept, and the one the setup guide has the user register.
// server.js binds both loopback families (127.0.0.1 and ::1), so `localhost`
// reaches a listener whichever one the OS resolves it to. Override if the port
// moves.
const DEFAULT_REDIRECT_URI = 'http://localhost:4780/api/twitch/callback';

/*
 * THE SHIPPED CLIENT ID - ONE PLACE, AND THE ONLY PLACE.
 * ----------------------------------------------------------------------
 * Twitch's own docs say a client ID is public and may be embedded in a shipped
 * app's source ("Client IDs are considered public and can be embedded in a web
 * page's source" - dev.twitch.tv/docs/authentication/register-app). A PUBLIC
 * client type cannot hold a client secret at all, so this app links with
 * PKCE, and PKCE needs no secret: the token exchange omits client_secret and
 * sends a code_verifier instead (dev.twitch.tv/docs/authentication/
 * getting-tokens-oauth, "PKCE-enhanced Authorization Code Grant Flow").
 *
 * Empty string means "not registered yet", and everything falls back to the
 * advanced path (a saved Client ID + Secret from Settings) exactly as before.
 * Dolac fills this in ONCE after registering the app; nothing else in the
 * codebase reads a hardcoded id. tools/verify-twitch-client.mjs asserts that
 * this is the only literal of its shape in the tree.
 */
const SHIPPED_CLIENT_ID = '3ywy668bpb5hg82x6rm5ymtzrdeh4a';

// Twitch matches the redirect URI byte for byte against what the console has
// registered, so the shipped app must use the same value on every install.
const SHIPPED_REDIRECT_URI = 'http://localhost:4780/api/twitch/callback';

const STATE_TTL_MS = 10 * 60 * 1000; // a link attempt older than this must be restarted
const EXPIRY_SKEW_MS = 60 * 1000; // treat a token as dead a minute early

// How long a PKCE verifier is worth keeping. The authorization code it belongs
// to expires after 10 minutes (Twitch docs), so the verifier cannot outlive it.
const PKCE_TTL_MS = 10 * 60 * 1000;

// Vault keys (S1's flat dotted scheme).
const K = Object.freeze({
  clientId: 'twitch.clientId',
  clientSecret: 'twitch.clientSecret',
  refreshToken: 'twitch.refreshToken',
  login: 'twitch.login',
  userId: 'twitch.userId',
  scopes: 'twitch.scopes',
  linkedAt: 'twitch.linkedAt',
  refreshedAt: 'twitch.refreshedAt',
});

/* ---------------------------------------------------------------------
 * Error type and scrubbing
 * ---------------------------------------------------------------------
 * Every error that leaves this module is constructed through `authError()`.
 * Its message is scrubbed first, and it never contains a request URL: the
 * token endpoint takes the client secret in its body, so "the URL is a secret"
 * per plan §8.8. Only the HTTP status and Twitch's own `message` field are
 * allowed to reach a human.
 * ------------------------------------------------------------------- */

class TwitchAuthError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'TwitchAuthError';
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }
}

/**
 * Last line of defence: remove any known secret value, any credential-bearing
 * form field, and any URL at all from a string about to become an error.
 *
 * @param {unknown} text
 * @param {string[]} [secrets] values that must never appear (client secret, tokens, code)
 * @returns {string}
 */
function redact(text, secrets) {
  let out = typeof text === 'string' ? text : String(text == null ? '' : text);
  // No URL survives at all: the token endpoint takes the client secret in its
  // body, so any URL is a possible secret in a message (plan §8.8). Twitch
  // sometimes quotes the request it rejected; that quote goes first, while the
  // string is still raw, so no half-redacted bracket is left behind.
  out = out.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)[^\s"'<>]+/gi, '[url removed]');
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  // Anything shaped like a credential field left outside a URL.
  out = out.replace(/(client_secret|refresh_token|access_token|code|client_id|token)=([^&\s"'#]+)/gi, '$1=[redacted]');
  out = out.replace(/Bearer\s+[^\s"',]+/gi, 'Bearer [redacted]');
  return out;
}

function authError(code, message, secrets, extra) {
  return new TwitchAuthError(code, redact(message, secrets), extra);
}

/* ---------------------------------------------------------------------
 * Pure helpers (exported for the test harness; no state, no I/O)
 * ------------------------------------------------------------------- */

function buildQuery(params) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      // Helix-style repeat: ?igdb_id=1&igdb_id=2
      for (const item of value) usp.append(key, String(item));
    } else {
      usp.append(key, String(value));
    }
  }
  return usp.toString();
}

/** A 256-bit random `state`, URL-safe. */
function generateState() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * A PKCE code verifier: 43-128 characters from A-Z a-z 0-9 - . _ ~ (Twitch's
 * stated alphabet). 32 random bytes base64url-encodes to 43 characters, which
 * is the shortest Twitch accepts, so this is generated at the floor on purpose
 * rather than at 96: shorter is a smaller thing to hold in memory, and the
 * entropy is in the bytes, not the length.
 */
function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * The S256 code challenge: base64url(sha256(verifier)), no padding. Twitch
 * rejects anything else ("must be the base64url encoding of the SHA-256 hash of
 * the code verifier, otherwise the process fails"), so this is not a choice.
 */
function codeChallengeFor(verifier) {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** Constant-time comparison of two state strings. */
function statesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Turn a Twitch token response body into the shape the rest of the module uses.
 * `expires_in` is read, never assumed — the plan records lifetimes from ~4 h to
 * ~60 days depending on the token type, so a hardcoded number would be a bug.
 */
function parseTokenResponse(body, secrets) {
  let json;
  try {
    json = typeof body === 'string' ? JSON.parse(body) : body;
  } catch {
    throw authError('token_response_unparsable', 'Twitch returned a token response that was not JSON.', secrets);
  }
  if (!json || typeof json.access_token !== 'string' || !json.access_token) {
    throw authError('token_response_incomplete', 'Twitch returned a token response without an access token.', secrets);
  }
  const expiresIn = Number(json.expires_in);
  const scopes = typeof json.scope === 'string' && json.scope.trim()
    ? json.scope.trim().split(/\s+/)
    : [];
  return {
    accessToken: json.access_token,
    // A refresh response may rotate the refresh token; an authorization_code
    // response always carries one for a Confidential client.
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
    expiresInMs: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 0,
    scopes,
    tokenType: typeof json.token_type === 'string' ? json.token_type : 'bearer',
  };
}

/* ---------------------------------------------------------------------
 * Factory
 * ------------------------------------------------------------------- */

/**
 * Create the OAuth client.
 *
 * @param {object} options
 * @param {{get:Function,set:Function,delete:Function,getMany?:Function,revoke?:Function}} options.store
 *        injected vault (required)
 * @param {string} [options.redirectUri]   must match the console byte for byte
 * @param {Function} [options.fetchImpl]   defaults to the global fetch (tests stub it)
 * @param {Function} [options.now]         clock, defaults to Date.now (tests pin it)
 * @param {{authorize?:string, token?:string, revoke?:string}} [options.endpoints] overrides
 * @param {string} [options.clientId]      escape hatch for tests; otherwise read from the store
 * @param {string} [options.clientSecret]  escape hatch for tests; otherwise read from the store
 */
function createTwitchAuth(options = {}) {
  const store = options.store;
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function' || typeof store.delete !== 'function') {
    throw new TypeError('createTwitchAuth requires a store with get/set/delete');
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('createTwitchAuth needs fetch (Node 20+ has a global one)');

  const endpoints = Object.assign({}, DEFAULT_ENDPOINTS, options.endpoints || {});
  const redirectUri = options.redirectUri || DEFAULT_REDIRECT_URI;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  // ---- in-memory only: the access token and its expiry. Never persisted. ----
  let accessToken = null;
  let accessTokenExpiresAt = 0;

  // The single outstanding link attempt. One at a time is deliberate: the
  // callback route is on a fixed port and a second concurrent attempt would
  // only confuse which `state` is legitimate.
  let pendingState = null;

  // Single-flight guard for refresh. Twitch allows many access tokens per
  // refresh token, but warns that refreshing from more than one path leaks
  // them; one in-flight promise means duplicate 401s share one refresh.
  let refreshInFlight = null;

  /* ---- small store helpers ---------------------------------------- */

  async function readField(key) {
    try {
      const value = await store.get(key);
      return value === undefined ? null : value;
    } catch {
      return null;
    }
  }

  async function writeField(key, value) {
    // The vault returns {ok:false,error} instead of throwing. A refused write is
    // reported, never silently swallowed, because a link that did not persist
    // is a link that dies at the next restart.
    const res = await store.set(key, value);
    if (res && res.ok === false) {
      throw authError('store_write_failed', `Could not save the Twitch link on this PC (${res.error || 'write refused'}).`, []);
    }
    return true;
  }

  /* ---- client credentials (read from the vault on demand) ---------- */

  /**
   * Which client this install links with. Two routes, in this order:
   *
   *   1. THE ADVANCED PAIR. A Client ID + Secret the user saved in Settings,
   *      or passed to this factory. This is the pre-existing path and it keeps
   *      working exactly as it did - same authorize URL, same token exchange,
   *      same refresh. Anyone already linked this way stays linked.
   *
   *   2. THE SHIPPED PUBLIC CLIENT. `SHIPPED_CLIENT_ID`, with no secret, and
   *      PKCE instead. A Public client type cannot hold a secret at all, so the
   *      absence of one is not a fault here - it is the design.
   *
   * The advanced pair deliberately wins: a user who went to the trouble of
   * registering their own app gets their own app, and their already-stored
   * refresh tokens keep minting.
   *
   * @returns {Promise<{clientId:string, clientSecret:string|null, pkce:boolean}>}
   */
  async function getClientCredentials() {
    const savedId = options.clientId || (await readField(K.clientId)) || '';
    const savedSecret = options.clientSecret || (await readField(K.clientSecret)) || '';
    if (savedId && savedSecret) {
      return { clientId: String(savedId), clientSecret: String(savedSecret), pkce: false };
    }
    if (SHIPPED_CLIENT_ID) {
      return { clientId: SHIPPED_CLIENT_ID, clientSecret: null, pkce: true };
    }
    throw authError(
      'client_not_configured',
      'This build has no Twitch app registered in it, and no Client ID and Secret are saved on this PC. '
        + 'Enter your own pair under Advanced, or use a build that ships one.',
      []
    );
  }

  /**
   * The plain tuple the older callers expect. Kept because Helix's Client-Id
   * header and the legacy tests use it; it never carries a null secret into a
   * request, because every caller that needs the pair now asks
   * getClientCredentials() and branches on `pkce`.
   */
  async function getClient() {
    const creds = await getClientCredentials();
    return { clientId: creds.clientId, clientSecret: creds.clientSecret };
  }

  /* ---- link record helpers ---------------------------------------- */

  async function readLink() {
    const keys = [K.refreshToken, K.login, K.userId, K.scopes, K.linkedAt, K.refreshedAt];
    let values;
    if (typeof store.getMany === 'function') {
      try {
        values = await store.getMany(keys);
      } catch {
        values = null;
      }
    }
    if (!values) {
      values = {};
      for (const key of keys) values[key] = await readField(key);
    }
    if (!values[K.refreshToken]) return null;
    return {
      refreshToken: String(values[K.refreshToken]),
      login: values[K.login] ? String(values[K.login]) : null,
      userId: values[K.userId] ? String(values[K.userId]) : null,
      scopes: Array.isArray(values[K.scopes]) ? values[K.scopes].slice() : [],
      linkedAt: values[K.linkedAt] || null,
      refreshedAt: values[K.refreshedAt] || null,
    };
  }

  async function writeLink(patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      await writeField(key, value);
    }
  }

  function clearMemory() {
    accessToken = null;
    accessTokenExpiresAt = 0;
    pendingState = null;
  }

  /* ---- token endpoint --------------------------------------------- */

  /**
   * POST the token endpoint. Credentials go in the form body, not the query
   * string: the plan's sketch (§2.2) put them in the URL, which writes the
   * client secret into anything that records a request line. Twitch accepts
   * both; the body is the one that cannot leak by accident.
   */
  async function postToken(params, contextSecrets, contextLabel) {
    // URLSearchParams stringifies an explicit `undefined` into the literal text
    // "undefined", so a PKCE exchange that means "omit client_secret and
    // code_verifier" would otherwise send both as the word "undefined" and
    // Twitch would reject the request. Drop absent keys instead of trusting
    // the constructor to ignore them.
    const clean = {};
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      clean[key] = value;
    }

    let res;
    try {
      res = await fetchImpl(endpoints.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(clean).toString(),
      });
    } catch {
      // fetch() failures often embed the URL in their message. Drop it entirely.
      throw authError('network_error', `Could not reach Twitch's token endpoint while ${contextLabel}.`, contextSecrets);
    }

    let text = '';
    try {
      text = await res.text();
    } catch {
      text = '';
    }

    if (!res.ok) {
      let twitchMessage = '';
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.message === 'string') twitchMessage = parsed.message;
      } catch {
        /* non-JSON body: say nothing about it, it may echo the request */
      }
      const detail = twitchMessage ? `: ${twitchMessage}` : '';
      throw authError(
        'token_request_failed',
        `Twitch refused the token request (HTTP ${res.status})${detail}`,
        contextSecrets,
        { status: res.status, twitchMessage: redact(twitchMessage, contextSecrets) }
      );
    }

    return parseTokenResponse(text, contextSecrets);
  }

  /* ---- authorize URL ---------------------------------------------- */

  /**
   * Build the authorize URL and remember its `state` for the callback.
   *
   * @param {{forceVerify?: boolean}} [opts] force_verify makes Twitch re-prompt
   *        even when the user has approved this app before (useful after Unlink).
   * @returns {Promise<{url: string, state: string}>}
   */
  async function buildAuthorizeUrl(opts = {}) {
    const creds = await getClientCredentials();
    const state = generateState();
    pendingState = { value: state, createdAt: now(), pkce: creds.pkce };

    // The verifier lives only in memory and only for this one attempt. It is
    // not written to the vault: it is worthless after the exchange, and a
    // verifier on disk is one more thing that can be stolen.
    let codeChallenge;
    if (creds.pkce) {
      pendingState.verifier = generateCodeVerifier();
      codeChallenge = codeChallengeFor(pendingState.verifier);
    }

    const query = buildQuery({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: creds.pkce ? 'S256' : undefined,
      force_verify: opts.forceVerify ? 'true' : undefined,
    });
    return { url: `${endpoints.authorize}?${query}`, state };
  }

  /* ---- callback --------------------------------------------------- */

  /**
   * Validate the callback's `state` and exchange the code for tokens.
   * The refresh token is written to the vault; the access token stays here.
   *
   * @param {string} code
   * @param {string} state
   * @returns {Promise<{linked: boolean, scopes: string[], expiresAt: string|null, hasRefreshToken: boolean}>}
   */
  async function handleCallback(code, state) {
    if (typeof code !== 'string' || !code) {
      throw authError('missing_code', 'Twitch sent no authorization code.', [code, state]);
    }

    // One-shot: whatever the outcome, this attempt's state and verifier are spent.
    const expected = pendingState;
    pendingState = null;

    if (!expected) {
      throw authError('state_missing', 'There is no Twitch link attempt in progress. Press Link Twitch again.', [code, state]);
    }
    if (now() - expected.createdAt > STATE_TTL_MS) {
      throw authError('state_expired', 'The Twitch link attempt took too long. Press Link Twitch again.', [code, state]);
    }
    if (!statesEqual(state, expected.value)) {
      throw authError('state_mismatch', 'The Twitch callback did not match the link attempt that started it. Press Link Twitch again.', [code, state]);
    }
    if (expected.pkce && !expected.verifier) {
      // Cannot happen through buildAuthorizeUrl; if it ever does, failing here
      // is better than sending an empty verifier Twitch will reject cryptically.
      throw authError('pkce_verifier_missing', 'The Twitch link attempt lost its PKCE verifier. Press Link Twitch again.', [code, state]);
    }

    const creds = await getClientCredentials();

    // The verifier is a secret for the length of one exchange, so it is
    // scrubbed from any error this call can raise alongside the code and state.
    const secrets = [creds.clientSecret, code, state, expected.verifier].filter(Boolean);

    const token = await postToken(
      {
        client_id: creds.clientId,
        // Public client: Twitch's docs say do NOT include a client secret here.
        client_secret: creds.pkce ? undefined : creds.clientSecret,
        code,
        code_verifier: creds.pkce ? expected.verifier : undefined,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      },
      secrets,
      'exchanging the authorization code'
    );

    accessToken = token.accessToken;
    accessTokenExpiresAt = token.expiresInMs ? now() + token.expiresInMs : 0;

    const requestedScopes = token.scopes.length ? token.scopes : [SCOPE];
    const linkedAt = new Date(now()).toISOString();

    await writeLink({
      [K.refreshToken]: token.refreshToken || null,
      [K.scopes]: requestedScopes,
      [K.linkedAt]: linkedAt,
      [K.refreshedAt]: linkedAt,
    });

    return {
      linked: true,
      scopes: requestedScopes,
      expiresAt: accessTokenExpiresAt ? new Date(accessTokenExpiresAt).toISOString() : null,
      hasRefreshToken: Boolean(token.refreshToken),
    };
  }

  /* ---- refresh ---------------------------------------------------- */

  /**
   * Exchange the stored refresh token for a new access token. Called by the
   * Helix layer after a 401, and by getAccessToken() when the in-memory token
   * is missing or about to expire.
   *
   * Returns no token: call getAccessToken() afterwards. The point is that a
   * caller cannot accidentally log what this returns.
   *
   * @returns {Promise<{expiresAt: string|null, scopes: string[]}>}
   */
  async function refreshAccessToken() {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      const link = await readLink();
      if (!link || !link.refreshToken) {
        clearMemory();
        throw authError('not_linked', 'No Twitch link is stored on this PC. Link the channel first.', []);
      }

      const creds = await getClientCredentials();
      const secrets = [creds.clientSecret, link.refreshToken].filter(Boolean);

      const token = await postToken(
        {
          client_id: creds.clientId,
          // Public client: Twitch's docs say a public client "can refresh an
          // access token without passing a client secret".
          client_secret: creds.pkce ? undefined : creds.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: link.refreshToken,
        },
        secrets,
        'refreshing the access token'
      );

      accessToken = token.accessToken;
      accessTokenExpiresAt = token.expiresInMs ? now() + token.expiresInMs : 0;

      // Twitch may rotate the refresh token; whichever we hold now is the one
      // that must be stored, or the next refresh fails after a restart.
      const patch = { [K.refreshedAt]: new Date(now()).toISOString() };
      if (token.refreshToken) patch[K.refreshToken] = token.refreshToken;
      if (token.scopes.length) patch[K.scopes] = token.scopes;
      await writeLink(patch);

      return {
        expiresAt: accessTokenExpiresAt ? new Date(accessTokenExpiresAt).toISOString() : null,
        scopes: token.scopes.length ? token.scopes : link.scopes,
      };
    })();

    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  /* ---- access token (internal to this module + the Helix layer) ---- */

  /**
   * The bearer token for a Helix call. Refreshes first if the in-memory copy
   * is absent or within a minute of expiry. Never returned to a browser, never
   * logged, never stored.
   */
  async function getAccessToken() {
    if (accessToken && accessTokenExpiresAt && now() < accessTokenExpiresAt - EXPIRY_SKEW_MS) {
      return accessToken;
    }
    if (accessToken && !accessTokenExpiresAt) {
      // Twitch gave us no expires_in: use it, and let a 401 trigger the refresh.
      return accessToken;
    }
    await refreshAccessToken();
    if (!accessToken) {
      throw authError('not_linked', 'No Twitch access token is available. Link the channel first.', []);
    }
    return accessToken;
  }

  /* ---- link metadata ---------------------------------------------- */

  /**
   * Attach account details fetched from /helix/users to the stored link.
   * Whitelisted fields only — a caller cannot smuggle a token in through here.
   *
   * @param {{login?: string, userId?: string}} patch
   */
  async function updateLink(patch = {}) {
    const link = await readLink();
    if (!link) throw authError('not_linked', 'No Twitch link is stored on this PC.', []);

    const writes = {};
    if (typeof patch.login === 'string' && patch.login) writes[K.login] = patch.login;
    if (typeof patch.userId === 'string' && patch.userId) writes[K.userId] = patch.userId;
    if (Object.keys(writes).length) await writeLink(writes);
    return getStatus();
  }

  /**
   * A browser-safe summary: booleans, dates, the login name and the scope list.
   * No token, no secret, no fingerprint of one.
   */
  async function getStatus() {
    let link = null;
    try {
      link = await readLink();
    } catch {
      link = null;
    }
    const clientId = options.clientId || (await readField(K.clientId));
    const hasClientSecret = options.clientSecret ? true : Boolean(await readField(K.clientSecret));
    // A shipped build is "configured" on its own: Link Twitch works with no
    // saved pair at all. Reporting false here would leave the button disabled
    // and the pane telling the user to go and get a key, which is the exact
    // thing this feature exists to stop.
    const shippedClient = Boolean(SHIPPED_CLIENT_ID);
    return {
      configured: Boolean(clientId && hasClientSecret) || shippedClient,
      usingShippedApp: !(clientId && hasClientSecret) && shippedClient,
      pkce: !(clientId && hasClientSecret) && shippedClient,
      linked: Boolean(link),
      login: link ? link.login : null,
      userId: link ? link.userId : null,
      scopes: link ? link.scopes.slice() : [],
      linkedAt: link ? link.linkedAt : null,
      refreshedAt: link ? link.refreshedAt : null,
      hasAccessTokenInMemory: Boolean(accessToken),
      accessTokenExpiresAt: accessToken && accessTokenExpiresAt ? new Date(accessTokenExpiresAt).toISOString() : null,
    };
  }

  /** The client id is public per Twitch's docs; Helix needs it for its Client-Id header. */
  async function getClientId() {
    const { clientId } = await getClientCredentials();
    return clientId;
  }

  /**
   * Which route this install is on, for the UI to say out loud without ever
   * naming a secret: 'own-app' (saved pair), 'shipped' (PKCE, no key needed),
   * or 'none' (nothing configured at all).
   */
  async function getRoute() {
    try {
      const creds = await getClientCredentials();
      return creds.pkce ? 'shipped' : 'own-app';
    } catch {
      return 'none';
    }
  }

  /* ---- revoke ----------------------------------------------------- */

  /**
   * Revoke the link at Twitch and delete the local record. Order matters
   * (plan §8.4): mint an access token first, revoke *that* — Twitch's revoke
   * endpoint takes an access token, not a refresh token — then clear the vault
   * whether or not the network call landed.
   *
   * @returns {Promise<{revoked: boolean, remote: 'ok'|'failed'|'unreachable'|'skipped'|'not_linked', remoteStatus: number|null, stored: 'cleared'}>}
   */
  async function revoke() {
    const link = await readLink().catch(() => null);

    if (!link) {
      clearMemory();
      await clearVaultLink();
      return { revoked: false, remote: 'not_linked', remoteStatus: null, stored: 'cleared' };
    }

    let remote = 'skipped';
    let remoteStatus = null;
    try {
      const creds = await getClientCredentials();
      // A token to revoke must be live; Twitch answers 400 Invalid token otherwise.
      const token = await getAccessToken();
      const res = await fetchImpl(endpoints.revoke, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Client-Id': creds.clientId,
        },
        body: new URLSearchParams({ client_id: creds.clientId, token }).toString(),
      });
      remoteStatus = res.status;
      remote = res.ok ? 'ok' : 'failed';
    } catch (err) {
      // Reported, not thrown: the local half must still happen and the caller
      // needs the fact, not an exception.
      remote = err && err.code === 'client_not_configured' ? 'skipped' : 'unreachable';
    }

    clearMemory();
    await clearVaultLink();

    return { revoked: remote === 'ok', remote, remoteStatus, stored: 'cleared' };
  }

  /**
   * Drop the link from the vault. Uses the vault's group revoke when it is
   * there (it clears the client pair too — plan §8.4 step 2), otherwise deletes
   * the link fields one by one so a stub store still works.
   */
  async function clearVaultLink() {
    if (typeof store.revoke === 'function') {
      const res = await store.revoke('twitch');
      if (res && res.ok === false) {
        throw authError('store_write_failed', `Could not clear the Twitch link from this PC (${res.error || 'write refused'}).`, []);
      }
      return;
    }
    for (const key of [K.refreshToken, K.login, K.userId, K.scopes, K.linkedAt, K.refreshedAt, K.clientId, K.clientSecret]) {
      try {
        await store.delete(key);
      } catch {
        /* keep going: every field must be attempted */
      }
    }
  }

  return {
    // lifecycle
    buildAuthorizeUrl,
    handleCallback,
    refreshAccessToken,
    getAccessToken,
    getClientId,
    getClientCredentials,
    getRoute,
    getStatus,
    updateLink,
    revoke,
  };
}

module.exports = {
  createTwitchAuth,
  TwitchAuthError,
  // pure helpers, exported so tools/verify-twitch-client.mjs can test them directly
  redact,
  buildQuery,
  generateState,
  generateCodeVerifier,
  codeChallengeFor,
  statesEqual,
  parseTokenResponse,
  SCOPE,
  SHIPPED_CLIENT_ID,
  SHIPPED_REDIRECT_URI,
  DEFAULT_REDIRECT_URI,
  KEYS: K,
  ENDPOINTS: DEFAULT_ENDPOINTS,
};
