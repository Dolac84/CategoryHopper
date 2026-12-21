'use strict';
/*
 * Update check.
 *
 * Releases live on the same public repo as the source (Dolac84/CategoryHopper).
 * This module asks that repo's newest release what version it is and compares
 * it with the version the running app reports - unauthenticated, because a
 * token in a distributed build is a token everyone owns.
 *
 * THE RULES THIS KEEPS
 *   - One request per check, no retry, no redirect chasing beyond fetch's own.
 *   - A short in-process memo (default 10 min) so a page reload storm cannot
 *     become an API storm.
 *   - Every failure answers available:false AND names itself in a `reason`
 *     code, with latest:null. The code is what stops a dead network being
 *     rendered as "you are up to date": a reader that sees no version knows the
 *     check did not produce a verdict, and REASON_TEXT says which. No internet,
 *     DNS failure, GitHub down, 403 rate limit, 404 (tag with no releases yet),
 *     malformed JSON, a tag shape that is not a version - each has its own code.
 *     Nothing is ever a thrown error the page has to catch.
 *
 * Tag shapes that count:
 *   1.4.0        v1.4.0        v1.4.0-gold-1        V1.4.0
 * Tag shapes that do not: `nightly`, `release-gold`, `v` - anything whose
 * leading numeric core is not a plain major.minor.patch.
 *
 * THE INSTALLER ASSET
 * A release may carry the built installer as an asset. When it does, the answer
 * names that file (assetUrl, assetName, assetSize, assetSha256) so the notice can
 * offer the download itself and the updater has something to fetch and verify,
 * instead of sending the user to a web page to pick the right file by hand.
 * The digest comes from GitHub's asset `digest` field; when that is absent the
 * release's `<installer>.sha256` companion is fetched, and when neither exists
 * assetSha256 is null with assetSha256Reason saying why.
 * When there is no exe, all four keys are null and every consumer falls back to
 * the release page. Nothing else about the answer changes shape.
 */

const crypto = require('node:crypto');

const RELEASES_REPO = 'Dolac84/CategoryHopper';
// The endpoint is overridable ONLY so a harness can point it at a stub with real
// GitHub response bodies. In a shipped build nothing sets this.
const RELEASES_API = process.env.CH_UPDATE_API
  || `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;

// GitHub allows 60 unauthenticated calls an hour per IP. A human reloading the
// page a few times should not eat that, so the answer is memoised.
const MEMO_TTL_MS = (() => {
  const raw = process.env.CH_UPDATE_TTL_MS;
  if (raw === undefined || raw === '') return 10 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10 * 60 * 1000;
})();
/*
 * THE RATE-LIMIT FLOOR (1.5.4).
 *
 * The memo above is the "do not re-ask within ten minutes" rule. The floor is a
 * different, much shorter rule with a different job: it is what stops a RELAUNCH
 * LOOP becoming an API loop now that "check on every launch" ignores the memo.
 *
 * With the memo bypassed, ten page loads in a minute would be ten requests. The
 * floor says: if a real answer arrived less than FLOOR_MS ago, hand that answer
 * back and mark it reused, rather than firing again. It is a rate-limit guard,
 * not a cache of a day-old verdict - the answer it hands back is seconds old and
 * the page says so.
 *
 * THE ARITHMETIC. 3600 s / 90 s = 40 automatic requests in the worst possible
 * hour. GitHub allows 60 unauthenticated requests per IP per hour, so 20 are
 * left for the manual button and for a second copy of the app on one IP. The
 * floor is shared by every automatic path (launch and the 24 h timer), and a
 * manual check stamps it too, so no combination of them can exceed 40.
 */
const FLOOR_MS = (() => {
  const raw = process.env.CH_UPDATE_FLOOR_MS;
  if (raw === undefined || raw === '') return 90 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 90 * 1000;
})();
const REQUEST_TIMEOUT_MS = Number(process.env.CH_UPDATE_TIMEOUT_MS || 8000);
/*
 * THE LAUNCH WINDOW (1.7.6).
 *
 * The floor above is a 90-second guard against a relaunch LOOP. This is a
 * different, much longer rule with a different job: an ordinary launch inside
 * the window does not touch the network AT ALL.
 *
 * Why skipping is worth doing: the public releases repo is asked
 * unauthenticated, and 60 requests an hour is the whole budget for this IP.
 * Relaunches, or one machine being woken and slept, should not spend that
 * budget re-learning a verdict an hour old that cannot have changed in any way
 * the user could act on.
 *
 * WHY A SUCCESSFUL CHECK AND NOT ANY ATTEMPT
 * ------------------------------------------
 * Only a check that produced a VERDICT stamps the window. A failure - offline,
 * GitHub down, rate-limited - leaves the stamp where it was, so the next launch
 * tries again. A failure is not a check, and treating one as an hour of silence
 * would hide a real update for exactly as long as the machine was broken.
 *
 * WHAT A MANUAL CHECK DOES
 * ------------------------
 * Settings -> App -> "Check for update" is force=1, which skips the memo, the
 * floor AND this window, always asks GitHub, and rewrites the stamp when it gets
 * a verdict. The cache can never block a deliberate check.
 *
 * WHERE THE RECORD LIVES
 * ----------------------
 * data\update-check-state.json, beside the other caches and excluded from the
 * installer's [Files], so it survives an update and an uninstall. It holds the
 * last good ANSWER as well as its time, because a skip has to replay something:
 * an empty memo after a restart would otherwise make "skip the network" mean
 * "say nothing at all", and the page cannot tell that apart from a failure.
 *
 * CH_UPDATE_SKIP_MS exists ONLY so a harness can drive the boundary in seconds;
 * nothing in a shipped build sets it.
 */
const SKIP_WINDOW_MS = (() => {
  const raw = process.env.CH_UPDATE_SKIP_MS;
  if (raw === undefined || raw === '') return 60 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 60 * 60 * 1000;
})();

// Where the window's record is kept. Same rule as server.js's DATA_DIR:
// TCS_DATA_DIR lets a harness point at a sandbox; unset, it is the app's own
// data folder.
const NODE_PATH = require('node:path');
const NODE_FSP = require('node:fs/promises');
const SKIP_STATE_FILE = NODE_PATH.join(
  process.env.TCS_DATA_DIR || NODE_PATH.join(__dirname, 'data'),
  'update-check-state.json'
);

/**
 * Parse a release tag into a comparable version.
 *
 * Strips a leading `v`/`V`, then demands a plain numeric core of one, two or
 * three dot-separated numbers (GitHub tags in this project are x.y.z, but a
 * `v1.4` tag should still compare sensibly), and allows ONLY a `-suffix` or
 * `+build` after it. Anything else, or no numeric core at all, is not a version.
 *
 * @param {string} tag
 * @returns {{version:string, parts:number[]}|null}
 */
function parseVersionTag(tag) {
  if (typeof tag !== 'string') return null;
  const text = tag.trim().replace(/^[vV]/, '');
  // Numeric core, then optionally a `-` or `+` suffix. The `$` end anchor with
  // the optional group is what rejects `1.4.0beta` (no separator) and
  // `nightly-1.4.0` (no numeric core first).
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(text);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
  if (!parts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  return { version: parts.join('.'), parts };
}

/**
 * Compare two parsed versions. -1 when a < b, 0 when equal, 1 when a > b.
 * Missing components are zero, so 1.4 == 1.4.0.
 */
function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const x = (a && a.parts[i]) || 0;
    const y = (b && b.parts[i]) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Picking the installer out of a release's assets                     */
/* ------------------------------------------------------------------ */

// The name the installer is built with: CategoryHopper-<version>-setup-win64.exe.
const INSTALLER_NAME_RE = /^CategoryHopper-[\w.-]*-setup-win64\.exe$/i;

/*
 * REASON CODES for a check that did not produce a verdict.
 *
 * The route used to fold every failure into available:false with latest:null,
 * which is indistinguishable from a genuine "you are current". That is how a
 * dead network got rendered as good news. Every failure now carries a code, and
 * a code is the ONLY thing that may stand in for a verdict:
 *
 *   github-unreachable  no answer at all - offline, DNS, TLS, connection reset
 *   github-timeout      the request was made and nothing came back in time
 *   rate-limited        HTTP 403 or 429 with GitHub's rate-limit body
 *   no-release          HTTP 404 - the releases repo or its latest release is absent
 *   github-error        any other non-2xx from GitHub
 *   bad-response        200 but not a usable release (not JSON, an error object,
 *                       no tag_name, a tag that is not a version)
 *   version-unparseable this build's own version is not x.y.z, so nothing can be
 *                       compared against it
 *
 * `latest` is null whenever `reason` is set, and a reviewer can therefore trust
 * one rule: a version in `latest` means GitHub answered. Nothing else does.
 */

/**
 * What each code means, in words a user can act on. Shared by the server log
 * and the page, so the two can never describe the same code differently.
 */
const REASON_TEXT = {
  'github-unreachable': 'GitHub could not be reached (no answer at all)',
  'github-timeout': 'GitHub did not answer in time',
  'rate-limited': 'GitHub is rate-limiting this machine',
  'no-release': 'the releases repository has no published release',
  'github-error': 'GitHub returned an error',
  'bad-response': 'GitHub answered with something that is not a release',
  'version-unparseable': 'this build\'s own version number could not be read',
};

function isHttpUrl(v) {
  return typeof v === 'string' && /^https?:\/\//i.test(v);
}

/**
 * Choose the one asset to offer.
 *
 * Strictest first, then one widening fallback:
 *   1. the built installer    CategoryHopper-*-setup-win64.exe
 *   2. any .exe               (a renamed installer is still an installer)
 *
 * The portable zip is deliberately not an apply target. The update path runs a
 * silent installer and reconciles an installed tree; a zip cannot do either.
 * A release with no exe gets null and the page falls back to the release page.
 *
 * @param {any} assets
 * @returns {{name:string,url:string,size:number|null,sha256:string|null}|null}
 */
function pickInstallerAsset(assets) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const usable = assets.filter((a) => a && typeof a === 'object' && typeof a.name === 'string' && isHttpUrl(a.browser_download_url));
  if (!usable.length) return null;

  const match = usable.find((a) => INSTALLER_NAME_RE.test(a.name))
    || usable.find((a) => /\.exe$/i.test(a.name));
  if (!match) return null;

  // GitHub gives size in bytes. Anything that is not a positive integer is
  // treated as unknown rather than trusted: the download verifier uses this to
  // decide whether it can check length at all.
  const size = Number.isSafeInteger(match.size) && match.size > 0 ? match.size : null;

  // GitHub's release API now returns `digest: "sha256:<hex>"`. Older releases
  // may have none; the caller then tries the companion .sha256 asset.
  let sha256 = null;
  if (typeof match.digest === 'string') {
    const m = /^sha256:([0-9a-f]{64})$/i.exec(match.digest.trim());
    if (m) sha256 = m[1].toLowerCase();
  }

  return { name: match.name, url: match.browser_download_url, size, sha256 };
}

/**
 * The release's companion checksum asset for the chosen installer, if present.
 * Accepts either `<installer>.sha256` or `<installer-without-.exe>.sha256`.
 */
function findCompanionSha256Asset(assets, installerName) {
  if (!Array.isArray(assets) || typeof installerName !== 'string') return null;
  const want = new Set([
    (installerName + '.sha256').toLowerCase(),
    (installerName.replace(/\.exe$/i, '') + '.sha256').toLowerCase(),
  ]);
  const match = assets.find((a) => a && typeof a === 'object'
    && typeof a.name === 'string' && isHttpUrl(a.browser_download_url)
    && want.has(a.name.toLowerCase()));
  return match ? { name: match.name, url: match.browser_download_url } : null;
}

/** Pull one 64-hex sha256 out of a plain or sha256sum-style file. */
function parseSha256Companion(text) {
  const m = /(?:^|[^0-9a-f])([0-9a-f]{64})(?![0-9a-f])/i.exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}

/**
 * Resolve the installer digest: the API's own `digest` field first, then a
 * companion `.sha256` asset, otherwise report why there is no digest.
 *
 * The reason is separate from the check's `reason`: a release with no checksum
 * still has a valid version verdict. `assetSha256Reason` says only that the
 * download can be size-checked but not hash-checked.
 */
async function resolveAssetSha256(asset, assets) {
  if (asset && typeof asset.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(asset.sha256)) {
    return { sha256: asset.sha256.toLowerCase(), reason: null };
  }
  const companion = asset ? findCompanionSha256Asset(assets, asset.name) : null;
  if (!companion) return { sha256: null, reason: 'no-digest' };
  try {
    const res = await fetch(companion.url, {
      headers: {
        'User-Agent': 'CategoryHopper-update-check',
        Accept: 'text/plain, application/octet-stream',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { sha256: null, reason: 'companion-unreachable' };
    const sha256 = parseSha256Companion(await res.text());
    return sha256 ? { sha256, reason: null } : { sha256: null, reason: 'companion-bad-format' };
  } catch {
    return { sha256: null, reason: 'companion-unreachable' };
  }
}

/**
 * Hash one file as sha256 hex. Used by the download verifier, exported so the
 * harness hashes with the same code the app does.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function sha256File(filePath) {
  const fsp = require('node:fs/promises');
  const hash = crypto.createHash('sha256');
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

let memo = { at: 0, payload: null };

/* ---------------- the launch window's record, on disk ---------------- */

/*
 * The in-memory memo above dies with the process, and the launch window has to
 * survive a restart - that is the case it exists for (a machine slept, woken,
 * relaunched). So the last good verdict is written to SKIP_STATE_FILE and read
 * back at first use.
 *
 * The read happens ONCE per process and is cached in `skipState`; a failed or
 * absent file is the same as "no window", which is the safe direction: no
 * record means the next launch asks GitHub.
 *
 * The shape on disk is deliberately tiny and human-readable:
 *   { at: <epoch ms>, current: "1.7.6", latest: "1.7.6", available: false, ... }
 * `current` is stored so a verdict about a DIFFERENT version (we updated since)
 * is never replayed as if it were about this one.
 */
let skipState = { at: 0, payload: null };
let skipStateLoaded = false;

async function loadSkipState() {
  if (skipStateLoaded) return skipState;
  skipStateLoaded = true;
  try {
    const raw = JSON.parse(await NODE_FSP.readFile(SKIP_STATE_FILE, 'utf8'));
    const at = Number(raw && raw.at);
    if (raw && raw.payload && typeof raw.payload === 'object'
      && Number.isFinite(at) && at > 0) {
      skipState = { at, payload: raw.payload };
    }
  } catch { /* first run, or an unreadable file: no window, so ask again */ }
  return skipState;
}

async function saveSkipState(payload, at) {
  skipState = { at, payload };
  try {
    await NODE_FSP.mkdir(NODE_PATH.dirname(SKIP_STATE_FILE), { recursive: true });
    await NODE_FSP.writeFile(
      SKIP_STATE_FILE,
      JSON.stringify({ version: 1, at, payload }, null, 2),
      'utf8'
    );
  } catch { /* the window is a courtesy; a failed write must not fail the check */ }
}

/** Forget the window's record. Used by the harness; nothing in the app needs it. */
function resetSkipState() {
  skipState = { at: 0, payload: null };
  skipStateLoaded = true;
}

/**
 * Ask the public releases repo for its newest release and answer
 * {current, latest, available, url, assetUrl, assetName, assetSize, assetSha256}.
 * This function never throws and never rejects: the worst case is the same shape
 * with available:false and all four asset keys null.
 *
 * `reason` is for the server log only. It is deliberately NOT part of the
 * response body, so the page has nothing to render as an error.
 *
 * `force` skips the memoised answer and asks GitHub again. It is what the
 * Settings -> App -> Maintenance "Check for update" button wants: the user
 * pressed it precisely because they do not trust the quiet answer they were
 * shown. The memo is still written afterwards, so a manual check also refreshes
 * the answer a reload would get.
 *
 * `fresh` is the AUTOMATIC path (a launch check, or the server's 24 h timer). It
 * also skips the memo - a launch must not replay yesterday's verdict, which is
 * the defect 1.5.4 exists to fix - but it honours FLOOR_MS instead, so a rapid
 * relaunch loop costs one request rather than one per launch. The answer it
 * hands back in that case carries `reused: true` and `reusedAgoMs`, so no reader
 * can present it as a fresh check.
 *
 * The two are deliberately separate: force=1 means "ask, no matter what", fresh=1
 * means "ask unless you asked a moment ago".
 *
 * @param {{current:string, now?:()=>number, force?:boolean, fresh?:boolean}} opts
 */
async function checkForUpdate(opts = {}) {
  const current = String(opts.current || '0.0.0');
  const now = opts.now || Date.now;
  const t = now();
  const force = opts.force === true;
  const fresh = opts.fresh === true;

  if (!force && !fresh && memo.payload && t - memo.at < MEMO_TTL_MS) {
    return { ...memo.payload, current, cached: true };
  }
  // The floor: a real answer this recent is reused instead of asking again. It
  // is a few seconds old, it is the whole answer, and it is labelled as reused.
  if (!force && fresh && memo.payload && t - memo.at < FLOOR_MS) {
    return {
      ...memo.payload,
      current,
      cached: true,
      reused: true,
      reusedAgoMs: t - memo.at,
      floorMs: FLOOR_MS,
    };
  }
  /*
   * The launch window, checked last because it is the widest and the slowest to
   * read (one file, once per process).
   *
   * WHO IT APPLIES TO: only the automatic paths (`fresh`) - a launch check and
   * the server's daily timer - and never to force. A plain check (no query) is
   * the memo path that the Update button's apply request uses, and it is left
   * exactly as it was, so nothing about an in-place update changes.
   *
   * The stored verdict has to have been about THIS version, or an in-place
   * update would replay "1.7.5 is the newest" at 1.7.6 and the page would call
   * the build current forever.
   */
  if (fresh && !force) {
    const saved = await loadSkipState();
    if (saved.payload && saved.payload.current === current && t - saved.at < SKIP_WINDOW_MS) {
      console.log(`[update] window: reused the verdict from ${Math.round((t - saved.at) / 1000)}s ago, no request made`);
      return {
        ...saved.payload,
        current,
        cached: true,
        skipped: true,
        skippedAgoMs: t - saved.at,
        windowMs: SKIP_WINDOW_MS,
      };
    }
  }

  // Every attempt stamps the memo, failures included: the floor is a guard on
  // REQUESTS, not on good news, and a dead network must not turn a relaunch loop
  // into a retry loop.
  const answer = (payload, reason) => {
    memo = { at: t, payload };
    if (reason) console.log(`[update] check: ${reason}`);
    return { ...payload, current };
  };
  /*
   * A check that could not produce a verdict. `code` is mandatory: it is the
   * whole point of this branch. `detail` is free text for the server log only -
   * it can carry GitHub's own message or an error class, and it never travels to
   * the page, so it cannot leak a token or a stack into a screenshot.
   */
  const none = (currentVersion, code, detail) => {
    const say = REASON_TEXT[code] || code;
    const failed = answer(
      {
        current: currentVersion, latest: null, available: false, url: null,
        assetUrl: null, assetName: null, assetSize: null,
        assetSha256: null, assetSha256Reason: null,
        reason: code,
      },
      detail ? `${code} - ${detail}` : `${code} - ${say}`
    );
    // A FAILURE IS NOT A CHECK. Clear the launch window so the next launch asks
    // GitHub again instead of replaying a verdict from before the machine went
    // offline. The cleared record holds no timestamp, so it can never silence a
    // later launch.
    void saveSkipState(null, 0);
    return failed;
  };

  const currentParsed = parseVersionTag(current);
  if (!currentParsed) {
    return none(current, 'version-unparseable', `this build's own version "${current}" is not parseable`);
  }

  let res;
  let text = '';
  try {
    res = await fetch(RELEASES_API, {
      // GitHub rejects a request with no user-agent, and a plain `node` UA is
      // the sort of thing that gets filtered. This one says who is asking.
      headers: {
        'User-Agent': 'CategoryHopper-update-check',
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    // One attempt, no retry. A timeout and a dead socket are different problems
    // for the user ("wait and retry" vs "check your connection"), so they get
    // different codes rather than one shrug.
    const name = err && err.name ? String(err.name) : 'error';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return none(current, 'github-timeout', `${name} after ${REQUEST_TIMEOUT_MS} ms`);
    }
    return none(current, 'github-unreachable', `${name}: ${err && err.message ? String(err.message).slice(0, 160) : 'no message'}`);
  }

  // 403 with a rate-limit body and 404 (no releases yet) both land here. Parse
  // the body anyway: a 200 with a `message` field is not a release either.
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }

  if (res.status === 403 || res.status === 429) {
    const hint = body && body.message ? String(body.message).slice(0, 120) : '';
    return none(current, 'rate-limited', `HTTPS ${res.status}${hint ? ' - ' + hint : ''}`);
  }
  if (res.status === 404) {
    return none(current, 'no-release', 'HTTPS 404 - the releases repo or its "latest" release does not exist yet');
  }
  if (!res.ok) {
    return none(current, 'github-error', `HTTPS ${res.status}`);
  }
  if (!body || typeof body !== 'object') {
    return none(current, 'bad-response', 'the answer body is not JSON');
  }
  if (body.message) {
    // A 200 carrying GitHub's own error object is still not a release.
    return none(current, 'bad-response', `GitHub said: ${String(body.message).slice(0, 120)}`);
  }
  if (!body.tag_name) {
    return none(current, 'bad-response', 'the newest release has no tag_name');
  }

  const latestParsed = parseVersionTag(body.tag_name);
  if (!latestParsed) {
    return none(current, 'bad-response', `tag "${String(body.tag_name).slice(0, 60)}" is not a version`);
  }

  const url = isHttpUrl(body.html_url)
    ? body.html_url
    : `https://github.com/${RELEASES_REPO}/releases`;

  const available = compareVersions(latestParsed, currentParsed) > 0;
  const asset = available ? pickInstallerAsset(body.assets) : null;
  const digest = asset ? await resolveAssetSha256(asset, body.assets) : { sha256: null, reason: null };
  const verdict = answer(
    {
      current,
      latest: latestParsed.version,
      available,
      url,
      // null on a success: GitHub answered, so there is nothing to report.
      reason: null,
      assetUrl: asset ? asset.url : null,
      assetName: asset ? asset.name : null,
      assetSize: asset ? asset.size : null,
      assetSha256: digest.sha256,
      // only meaningful when assetSha256 is null
      assetSha256Reason: digest.reason,
    },
    `${body.tag_name} vs ${current} -> ${available ? 'update available' : 'up to date'}`
      + `${available && asset ? ` (asset ${asset.name}${digest.sha256 ? ', sha256 ' + digest.sha256.slice(0, 12) + '...' : ' no digest'})` : ''}`
  );
  // The ONE place the launch window is stamped. Reaching here means GitHub
  // answered with a parseable release, so the verdict is real and can be
  // replayed for the next hour. Every failure above returned through none(),
  // which deliberately writes nothing: a failure is not a check.
  await saveSkipState(verdict, t);
  return verdict;
}

/** Forget the memoised answer. Used by the harness; nothing in the app needs it. */
function resetMemo() { memo = { at: 0, payload: null }; }

/**
 * Read the launch window's record without asking GitHub. The route uses this
 * for its status line; nothing in the check path needs it.
 * @returns {Promise<{at:number, payload:object|null}>}
 */
async function readSkipState() {
  const saved = await loadSkipState();
  return { at: saved.at, payload: saved.payload };
}

module.exports = {
  parseVersionTag,
  compareVersions,
  checkForUpdate,
  REASON_TEXT,
  pickInstallerAsset,
  findCompanionSha256Asset,
  parseSha256Companion,
  resolveAssetSha256,
  sha256File,
  resetMemo,
  resetSkipState,
  readSkipState,
  RELEASES_REPO,
  RELEASES_API,
  MEMO_TTL_MS,
  FLOOR_MS,
  SKIP_WINDOW_MS,
  SKIP_STATE_FILE,
  INSTALLER_NAME_RE,
};
