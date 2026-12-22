(function () {
  try {
    var saved = localStorage.getItem('berlinistan_padel_theme_mode') || 'auto';
    var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var isDark = saved === 'dark' || (saved === 'auto' && sysDark);
    if (isDark) {
      document.documentElement.classList.add('dark-glass');
    }
    var m = document.getElementById('meta-theme-color');
    if (m) m.setAttribute('content', isDark ? '#000000' : '#050507');
  } catch (_) {}
})();

/* =========================================================================
 * KONFIGURATION & STATE (100% kompatibel mit bestehender Firebase RTDB)
 * ========================================================================= */
const STORAGE_PREFIX = 'berlinistan_padel_room_';
const RECENT_ROOMS_KEY = 'berlinistan_padel_recent_rooms';
const MY_NAME_KEY = 'berlinistan_padel_my_name';
const ACCOUNT_SESSION_KEY = 'berlinistan_padel_account_session';
const LOCAL_ACCOUNTS_KEY = 'berlinistan_padel_local_accounts';
const AUTO_SESSION_STORAGE_KEY = 'berlinistan_padel_auto_session_marks';
const WAKELOCK_PREF_KEY = 'berlinistan_padel_wakelock_pref';
const THEME_PREF_KEY = 'berlinistan_padel_theme_mode';
const HAPTIC_PREF_KEY = 'berlinistan_padel_haptic_pref';
const DEFAULT_ROOM = 'P3-ARENA';
const TAB_ORDER = ['match', 'standings', 'plan'];

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAmKkRl4gFn8Q-DzUM85b1I0nb8UY0-INg",
  authDomain: "berlinistan-padel.firebaseapp.com",
  databaseURL: "https://berlinistan-padel-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "berlinistan-padel",
  storageBucket: "berlinistan-padel.firebasestorage.app",
  messagingSenderId: "440515112432",
  appId: "1:440515112432:web:d9a55082b4932c1c84c135",
  measurementId: "G-ESF2SY5J1D"
};

let firebaseDb = null, roomRef = null, serverOffsetRef = null;
let isFirebaseLive = false, isApplyingRemote = false, isSwitchingRoom = false, isEndingSession = false;
let serverTimeOffsetMs = 0;
let isConnected = false;
let accountCloudReady = false; // erst nach Abgleich mit der Cloud darf der Account geschrieben werden
const PENDING_PREFIX = 'berlinistan_padel_pending_';
const MERGE_KEYS = ['players', 'matches', 'archive', 'events'];
let roomSwitchToken = 0;
let currentAccount = null, accountRef = null, publicProfilesListenerRef = null;
const accountAvatarCache = new Map();
const publicPayPalCache = new Map();
const publicProfileMetaCache = new Map();
let profileDraftMeta = { handedness: '', courtSide: '', playStyle: '' };
let currentRoom = DEFAULT_ROOM, timerInterval = null, toastTimeout = null, wakeLockSentinel = null;
let wakeLockDesired = false;
let themeMode = 'auto', hapticsEnabled = true, hapticAudioCtx = null;
let h2hState = { scope: 'alltime', playerA: '', playerB: '' };
let pendingConfirmAction = null, pendingConfirmTimer = null;

let state = {
  gameMode: 'mix', players: [], matches: [], archive: [], allTimeAdjustments: {},
  paypalHandles: {}, events: [], currentMatch: null, previewSeed: 0
};

let activeTab = 'match', standingsViewMode = 'session', playedRoundsExpanded = false;
let expandedArchiveId = null, archiveDetailTab = 'table', editingMatchContext = null, editAllTimeDraft = [];
let retroDraft = { mode: 'match', target: 'session', sessionDate: '', sessionMode: 'mix', activeTeam: 'A', teamA: [], teamB: [], extraPlayers: [], sessionMatches: [] };
let activeBillingEventId = null, billingQrVisible = false, lastRecapArchiveId = null;
let selectedEventDuration = 90, selectedEventLocation = 'P3 Padel';
let autoSessionInterval = null;

/* =========================================================================
 * HILFSFUNKTIONEN & PWA MANIFEST
 * ========================================================================= */
const escapeHtml = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const normalizePlayerKey = n => String(n || '').trim().toLowerCase().replace(/\s+/g, ' ');
const toArray = v => !v ? [] : (Array.isArray(v) ? v.filter(x => x != null) : (typeof v === 'object' ? Object.values(v).filter(x => x != null) : []));
const generateId = p => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,7)}`;
const getNow = () => Date.now() + serverTimeOffsetMs;
const formatTimer = ms => { const s = Math.max(0, Math.floor((Number(ms)||0)/1000)); return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`; };
const formatSignedAvg = v => { const n = Number(v)||0; const s = Math.abs(n)<0.05 ? '0.0' : n.toFixed(1); return n>0.04 ? `+${s}` : s; };
const sanitizeRoomCode = r => String(r||'').trim().toUpperCase().replace(/[^A-Z0-9_-]/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'').slice(0,20) || DEFAULT_ROOM;
const normalizeAccountKey = n => Array.from(String(n||'').trim().toLowerCase().normalize('NFC'), c => 'äöü'.includes(c) ? c : c.normalize('NFD').replace(/\p{M}/gu,'')).join('').replace(/[^\p{L}\p{N}]+/gu,'_').replace(/^_+|_+$/g,'').slice(0,32);
/* Früheres Schema: nur noch zum Finden bestehender Accounts */
const legacyAccountKey = n => String(n||'').trim().toLowerCase().replace(/[^a-z0-9äöüß]+/g,'_').replace(/^_+|_+$/g,'').slice(0,32);
/* Firebase verbietet . # $ / [ ] in Schlüsseln */
const encodeDbKey = k => String(k).replace(/[%.#$\/\[\]]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2,'0'));
const decodeDbKey = k => String(k).replace(/%(25|2E|23|24|2F|5B|5D)/g, (_, h) => String.fromCharCode(parseInt(h,16)));
const mapKeys = (o, fn) => Object.fromEntries(Object.entries(o||{}).map(([k,v]) => [fn(k), v]));
function toDbValue(key, value) {
  if (value == null) return null;
  if (key === 'paypalHandles' || key === 'allTimeAdjustments') return mapKeys(value, encodeDbKey);
  if (key === 'events') return value.map(e => ({ ...e, billing: { ...e.billing, paid: mapKeys(e.billing?.paid, encodeDbKey) } }));
  return value;
}
const isRegularScore = (a,b) => { const hi = Math.max(a,b), lo = Math.min(a,b); return hi === 11 ? lo <= 9 : (hi > 11 && hi - lo === 2); };
const confirmScore = (a,b) => isRegularScore(a,b) || requireTwoTapConfirm(`score_${a}_${b}`, `${a}:${b} ist kein reguläres Satzergebnis. Nochmal tippen zum Speichern.`);
const getInitials = n => { const p = String(n||'').trim().split(/\s+/).filter(Boolean); return !p.length ? 'BP' : (p.length===1 ? p[0].slice(0,2).toUpperCase() : (p[0][0]+p[p.length-1][0]).toUpperCase()); };
const isOwnName = n => Boolean(currentAccount && normalizePlayerKey(n) === normalizePlayerKey(currentAccount.name));
const canManagePlayer = p => Boolean(p && currentAccount && isOwnName(p.name));
const requireLoggedIn = () => { if (currentAccount) return true; renderAccountUI(); showToast('Bitte zuerst anmelden.'); return false; };

/* iOS SF-Symbols inspirierte SVG-Icons für dynamisches UI-Rendering */
const IOS_ICONS = {
  pencil: '<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/></svg>',
  xmarkSm: '<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
  checkSm: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  lock: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  chevronDown: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  arrowRight: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
  pause: '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.5"/><rect x="14" y="5" width="4" height="14" rx="1.5"/></svg>',
  play: '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.5 5.65c0-1.08 1.18-1.75 2.11-1.19l10.05 6.03a1.39 1.39 0 0 1 0 2.38L9.61 18.9a1.39 1.39 0 0 1-2.11-1.19V5.65Z"/></svg>',
  flame: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
  bolt: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
  crown: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5 text-[#1eaa52]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/></svg>',
  users: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  shield: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5 text-[#ff3b30]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>',
  star: '<svg class="w-3.5 h-3.5 inline-block -mt-0.5 text-[#1eaa52]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
};

function isStandaloneApp() {
  return Boolean(
    window.navigator.standalone === true ||
    window.matchMedia?.('(display-mode: standalone)').matches
  );
}

function syncStandaloneStatusUI() {
  const standalone = isStandaloneApp();
  document.documentElement.classList.toggle('is-standalone', standalone);
  const badge = document.getElementById('settings-standalone-badge');
  const sub = document.getElementById('settings-standalone-sub');
  if (badge) {
    badge.textContent = standalone ? 'Vollbild ✓' : 'Browser';
    badge.style.color = standalone ? '#1eaa52' : 'rgba(255,255,255,0.72)';
  }
  if (sub) {
    sub.textContent = standalone
      ? 'Als Home-Screen-App gestartet'
      : 'In Safari: Teilen → Zum Home-Bildschirm';
  }
  const themeMeta = document.getElementById('meta-theme-color');
  if (themeMeta) {
    const isDark = document.documentElement.classList.contains('dark-glass');
    themeMeta.setAttribute('content', isDark ? '#000000' : '#050507');
  }
}

/* =========================================================================
 * iOS DARK MODE (SYSTEM / GLAS / TIEFSCHWARZ) & DEZENTES HAPTIK-FEEDBACK
 * ========================================================================= */
function isSystemDarkPreferred() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function applyThemeMode() {
  const shouldBeDark = themeMode === 'dark' || (themeMode === 'auto' && isSystemDarkPreferred());
  document.documentElement.classList.toggle('dark-glass', shouldBeDark);
  syncStandaloneStatusUI();

  const hint = document.getElementById('settings-theme-hint');
  if (hint) {
    hint.textContent = themeMode === 'auto'
      ? `System (${shouldBeDark ? 'Tiefschwarz' : 'Glas'})`
      : (themeMode === 'dark' ? 'Tiefschwarz aktiv' : 'Glas aktiv');
  }
  ['auto', 'light', 'dark'].forEach(m => {
    const btn = document.getElementById('theme-btn-' + m);
    if (btn) {
      btn.className = `liquid-seg-btn !text-[12px] ${themeMode === m ? 'is-active' : ''}`.trim();
    }
  });
  syncLiquidSegmented(document.getElementById('theme-btn-auto')?.closest('.liquid-segmented'));
}

function setThemeMode(mode) {
  themeMode = ['auto', 'light', 'dark'].includes(mode) ? mode : 'auto';
  try { localStorage.setItem(THEME_PREF_KEY, themeMode); } catch (_) {}
  triggerHaptic('selection');
  applyThemeMode();
}

function initThemeAndHaptics() {
  try {
    const savedTheme = localStorage.getItem(THEME_PREF_KEY);
    if (['auto', 'light', 'dark'].includes(savedTheme)) themeMode = savedTheme;
    const savedHaptic = localStorage.getItem(HAPTIC_PREF_KEY);
    if (savedHaptic !== null) hapticsEnabled = savedHaptic !== '0';
  } catch (_) {}
  applyThemeMode();
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (mq?.addEventListener) {
    mq.addEventListener('change', () => { if (themeMode === 'auto') applyThemeMode(); });
  }
}

function toggleHaptics() {
  hapticsEnabled = !hapticsEnabled;
  try { localStorage.setItem(HAPTIC_PREF_KEY, hapticsEnabled ? '1' : '0'); } catch (_) {}
  if (hapticsEnabled) triggerHaptic('point', false);
  renderSettingsIndicators();
  renderMatch();
  showToast(hapticsEnabled ? 'Haptik-Feedback aktiviert ✓' : 'Haptik-Feedback ausgeschaltet');
}

/* Erzeugt für iOS 17.4+ / iOS 18+ einen kurzlebigen Switch-Impuls ohne Fokus-Klau */
function fireIosSwitchTick() {
  try {
    const lbl = document.createElement('label');
    lbl.setAttribute('aria-hidden', 'true');
    lbl.style.cssText = 'position:fixed;bottom:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;z-index:-1;';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.tabIndex = -1;
    inp.setAttribute('switch', '');
    lbl.appendChild(inp);
    document.body.appendChild(lbl);
    lbl.click();
    setTimeout(() => { try { lbl.remove(); } catch (_) {} }, 50);
  } catch (_) {}
}

/* Zuverlässiges Haptik-Feedback (Nativer iOS-Taptic-Switch + Vibration API + taktiler Tiefton-Impuls) */
function triggerHaptic(kind = 'point', fromNativeSwitch = false) {
  if (!hapticsEnabled) return;

  // 1. iOS Taptic Engine (falls nicht bereits direkt durch den nativen Padelball-<label>-Switch ausgelöst)
  if (!fromNativeSwitch) {
    fireIosSwitchTick();
  }

  // 2. Standard Vibration API (Android / unterstützte Browser)
  try {
    if (kind === 'win') navigator.vibrate?.([18, 45, 26]);
    else if (kind === 'undo') navigator.vibrate?.(12);
    else if (kind === 'selection') navigator.vibrate?.(8);
    else navigator.vibrate?.(18);
  } catch (_) {}

  // 3. Taktiler Tiefton-Mikroimpuls (respektiert Stummschalter & unterbricht keine Hintergrundmusik)
  try {
    if (navigator.audioSession && navigator.audioSession.type !== 'ambient') {
      navigator.audioSession.type = 'ambient';
    }
  } catch (_) {}
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!hapticAudioCtx) hapticAudioCtx = new AudioCtx();
    if (hapticAudioCtx.state === 'suspended') hapticAudioCtx.resume().catch(() => {});
    const now = hapticAudioCtx.currentTime;

    if (kind === 'win') {
      [0, 0.08].forEach((offset, idx) => {
        const osc = hapticAudioCtx.createOscillator();
        const gain = hapticAudioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(idx === 0 ? 165 : 220, now + offset);
        osc.frequency.exponentialRampToValueAtTime(70, now + offset + 0.045);
        gain.gain.setValueAtTime(0.08, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.05);
        osc.connect(gain);
        gain.connect(hapticAudioCtx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.052);
      });
    } else {
      const osc = hapticAudioCtx.createOscillator();
      const gain = hapticAudioCtx.createGain();
      osc.type = 'sine';
      const fStart = kind === 'undo' ? 120 : (kind === 'selection' ? 135 : 155);
      const dur = kind === 'selection' ? 0.014 : 0.022;
      const vol = kind === 'selection' ? 0.035 : 0.085;
      osc.frequency.setValueAtTime(fStart, now);
      osc.frequency.exponentialRampToValueAtTime(52, now + dur);
      gain.gain.setValueAtTime(vol, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.005);
      osc.connect(gain);
      gain.connect(hapticAudioCtx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.007);
    }
  } catch (_) {}
}

/* Generiert automatisch ein scharfes 180x180 Apple-Touch-Icon, falls ./icon.png auf dem Server fehlt */
function ensureAppleTouchIconFallback() {
  const probe = new Image();
  probe.onload = () => {};
  probe.onerror = () => {
    try {
      const c = document.createElement('canvas');
      c.width = 180; c.height = 180;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      const grad = ctx.createLinearGradient(0, 0, 180, 180);
      grad.addColorStop(0, '#182235');
      grad.addColorStop(0.55, '#0d121b');
      grad.addColorStop(1, '#06080c');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 180, 180);

      // Glanzlicht oben
      const glow = ctx.createRadialGradient(45, 30, 5, 60, 45, 110);
      glow.addColorStop(0, 'rgba(255,255,255,0.28)');
      glow.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, 180, 180);

      // Padel-Ball Akzent
      ctx.beginPath();
      ctx.arc(134, 46, 18, 0, Math.PI * 2);
      ctx.fillStyle = '#1eaa52';
      ctx.fill();

      // Initialen BP
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '600 64px "Inter", -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('BP', 84, 108);

      const dataUrl = c.toDataURL('image/png');
      const appleLink = document.getElementById('apple-touch-icon-link');
      const favLink = document.getElementById('favicon-link');
      if (appleLink) appleLink.href = dataUrl;
      if (favLink) favLink.href = dataUrl;
    } catch (_) {}
  };
  probe.src = './icon.png?v=3';
}

/* Nutzt auf iOS das native Share-Sheet (WhatsApp, AirDrop, iMessage) mit Clipboard-Fallback */
async function shareOrCopyText({ title = 'Berlinistan Padel', text = '', url = '', fallbackToast = 'Kopiert!' }) {
  const fullText = url ? (text ? `${text}\n${url}` : url) : text;
  if (navigator.share && isStandaloneApp()) {
    try {
      const payload = { title };
      if (text) payload.text = text;
      if (url) payload.url = url;
      await navigator.share(payload);
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  copyTextFallback(fullText);
  showToast(fallbackToast);
}

function showToast(msg, duration = 2600) {
  const box = document.getElementById('toast-box'), txt = document.getElementById('toast-text');
  if (!box || !txt) return;
  txt.textContent = msg;
  box.classList.remove('hidden');
  box.classList.remove('liquid-toast');
  requestAnimationFrame(() => {
    box.classList.add('liquid-toast');
  });
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => box.classList.add('hidden'), duration);
}

function requireTwoTapConfirm(key, msg) {
  if (pendingConfirmAction === key) { pendingConfirmAction = null; clearTimeout(pendingConfirmTimer); return true; }
  pendingConfirmAction = key;
  clearTimeout(pendingConfirmTimer);
  pendingConfirmTimer = setTimeout(() => { pendingConfirmAction = null; }, 4500);
  showToast(msg, 4200); return false;
}

const modalCloseTimers = new Map();
let savedModalScrollY = null;
function syncBottomNavVisibility() {
  const nav = document.getElementById('bottom-tab-nav');
  if (!nav) return;
  const shouldHide = document.body.classList.contains('modal-open') || document.body.classList.contains('is-keyboard-open');
  nav.classList.toggle('hidden', shouldHide);
  if (shouldHide) nav.style.setProperty('display', 'none', 'important');
  else nav.style.removeProperty('display');
}

let isResettingIosViewport = false;
let modalHadKeyboardInput = false;

function forceIosFixedViewportReset(targetY = null, onDone = null) {
  if (isResettingIosViewport) {
    if (typeof onDone === 'function') onDone();
    return;
  }
  isResettingIosViewport = true;
  const restoreY = targetY != null ? targetY : (window.scrollY || 0);
  const prevMinH = document.body.style.minHeight;
  const neededH = Math.max(window.screen?.height || 0, window.innerHeight || 0, document.documentElement.clientHeight || 0) + 120;
  document.body.style.minHeight = `${neededH}px`;
  void document.body.offsetHeight;
  try { window.scrollTo(0, restoreY > 1 ? restoreY - 1 : 2); } catch (_) {}
  setTimeout(() => {
    try { window.scrollTo(0, restoreY); } catch (_) {}
    document.body.style.minHeight = prevMinH;
    isResettingIosViewport = false;
    if (typeof onDone === 'function') onDone();
  }, 60);
}

function syncBodyModalScrollLock() {
  const hasOpenModal = Boolean(document.querySelector('.pt-modal-backdrop:not(.hidden)'));
  const wasOpen = document.body.classList.contains('modal-open');
  if (hasOpenModal && !wasOpen) {
    savedModalScrollY = window.scrollY || 0;
    modalHadKeyboardInput = false;
  }
  document.documentElement.classList.toggle('modal-open', hasOpenModal);
  document.body.classList.toggle('modal-open', hasOpenModal);
  if (wasOpen && !hasOpenModal) {
    const targetY = savedModalScrollY != null ? savedModalScrollY : (window.scrollY || 0);
    const needsReset = modalHadKeyboardInput;
    savedModalScrollY = null;
    modalHadKeyboardInput = false;
    if (needsReset) {
      // Nur einmalig nach echter Tastatureingabe im Modal neu verankern
      forceIosFixedViewportReset(targetY, () => syncBottomNavVisibility());
    } else {
      syncBottomNavVisibility();
    }
  } else {
    syncBottomNavVisibility();
  }
}

function syncLiquidSegmented(container, instant = false) {
  if (!container) return;
  const thumb = container.querySelector('.liquid-seg-thumb');
  if (!thumb) return;
  const activeBtn = container.querySelector('.liquid-seg-btn.is-active');
  if (!activeBtn) {
    thumb.classList.remove('is-ready');
    return;
  }
  const w = activeBtn.offsetWidth;
  const x = activeBtn.offsetLeft;
  if (!w) return;
  const prevX = thumb.dataset.segX;
  const shouldSnap = instant || !thumb.dataset.positioned;
  thumb.classList.remove('is-dragging');
  thumb.style.setProperty('--seg-sx', '1');
  thumb.style.setProperty('--seg-sy', '1');
  if (shouldSnap) {
    thumb.classList.add('no-anim');
    thumb.style.width = `${w}px`;
    thumb.style.setProperty('--seg-x', `${x}px`);
    void thumb.offsetWidth;
    thumb.classList.remove('no-anim');
    thumb.dataset.positioned = '1';
  } else {
    thumb.style.width = `${w}px`;
    thumb.style.setProperty('--seg-x', `${x}px`);
    if (prevX !== undefined && Number(prevX) !== x) {
      triggerElementClassAnim(thumb, 'is-morphing');
    }
  }
  thumb.dataset.segX = String(x);
  thumb.classList.add('is-ready');
}

function syncAllLiquidSegmented(instant = false, root = document) {
  (root || document).querySelectorAll('.liquid-segmented').forEach(seg => syncLiquidSegmented(seg, instant));
}

/* Sanfte View Transitions (mit sauberem Fallback & reduced-motion Schutz) */
function runViewTransition(updateFn) {
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof document.startViewTransition !== 'function' || reduceMotion) {
    updateFn();
    return false;
  }
  try {
    document.startViewTransition(() => {
      updateFn();
    });
    return true;
  } catch (_) {
    updateFn();
    return false;
  }
}

function openModalAnimated(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (modalCloseTimers.has(id)) {
    clearTimeout(modalCloseTimers.get(id));
    modalCloseTimers.delete(id);
  }
  el.classList.remove('is-dragging');
  el.style.opacity = '';
  el.style.transition = '';
  const sheet = el.querySelector('.liquid-modal-sheet, .lightbox-drag-content');
  if (sheet) {
    sheet.classList.remove('is-dragging');
    sheet.style.transition = '';
    sheet.style.transform = '';
    sheet.style.opacity = '';
  }
  el.classList.remove('is-closing', 'hidden');
  el.classList.add('is-entering');
  syncBodyModalScrollLock();
  syncAllLiquidSegmented(true, el);
  void el.offsetWidth;
  requestAnimationFrame(() => {
    el.classList.remove('is-entering');
    syncAllLiquidSegmented(true, el);
  });
}

function closeModalAnimated(id) {
  const el = document.getElementById(id);
  if (!el || el.classList.contains('hidden')) return;
  const ae = document.activeElement;
  if (ae && el.contains(ae) && typeof ae.blur === 'function') {
    try { ae.blur(); } catch (_) {}
  }
  el.classList.remove('is-dragging');
  el.style.opacity = '';
  el.style.transition = '';
  const sheet = el.querySelector('.liquid-modal-sheet, .lightbox-drag-content');
  if (sheet) {
    sheet.classList.remove('is-dragging');
    sheet.style.transition = '';
    sheet.style.transform = '';
    sheet.style.opacity = '';
  }
  el.classList.remove('is-entering');
  el.classList.add('is-closing');
  if (modalCloseTimers.has(id)) clearTimeout(modalCloseTimers.get(id));
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const t = setTimeout(() => {
    el.classList.add('hidden');
    el.classList.remove('is-closing');
    modalCloseTimers.delete(id);
    syncBodyModalScrollLock();
  }, reduceMotion ? 20 : 340);
  modalCloseTimers.set(id, t);
}

function triggerElementClassAnim(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

/* Sicheres Kopieren in die Zwischenablage (iFrame-kompatibel via execCommand) */
function copyTextFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch (_) {}
  document.body.removeChild(ta);
  if (!copied && navigator.clipboard?.writeText) {
    try { navigator.clipboard.writeText(text).catch(() => {}); } catch (_) {}
  }
}

/* =========================================================================
 * PIN-HASHING (SHA-256 + automatische Migration alter Legacy-Hashes)
 * ========================================================================= */
function hashPinLegacy(pin, accountKey) {
  const str = `bp_pin_v1:${accountKey}:${String(pin||'').trim()}`;
  let h1 = 0x811c9dc5, h2 = 0x1000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8,'0') + h2.toString(16).padStart(8,'0');
}

async function hashPinSecure(pin, accountKey) {
  const clean = String(pin || '').trim();
  if (window.crypto?.subtle && window.TextEncoder) {
    try {
      const data = new TextEncoder().encode(`bp_pin_v2_sha256:${accountKey}:${clean}:berlinistan_salt_9f3a`);
      const digest = await window.crypto.subtle.digest('SHA-256', data);
      const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      return `sha256:${hex}`;
    } catch (_) {}
  }
  return hashPinLegacy(clean, accountKey);
}

async function verifyAccountPin(cleanPin, accKey, storedHash) {
  if (!storedHash) return { valid: false, upgradedHash: null };
  const secureHash = await hashPinSecure(cleanPin, accKey);
  if (String(storedHash).startsWith('sha256:')) {
    return { valid: storedHash === secureHash, upgradedHash: null };
  }
  const legacyHash = hashPinLegacy(cleanPin, accKey);
  if (storedHash === legacyHash) {
    return { valid: true, upgradedHash: secureHash.startsWith('sha256:') ? secureHash : null };
  }
  return { valid: false, upgradedHash: null };
}

/* =========================================================================
 * STATE NORMALISIERUNG & FIREBASE SYNC (Granulare Pfad-Updates)
 * ========================================================================= */
function normalizeState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const players = toArray(src.players).filter(p => p && p.name).map(p => ({
    id: String(p.id||generateId('p')),
    name: String(p.name).trim(),
    active: p.active !== false,
    createdBy: String(p.createdBy||'')
  }));
  const idMap = new Map(players.map(p => [p.id, p.name]));
  const resolveN = v => (v && typeof v === 'object' ? (v.name || idMap.get(String(v.id)) || '') : (idMap.get(String(v)) || String(v||'').trim()));
  const normM = (m, i) => {
    if (!m || typeof m !== 'object') return null;
    const teamA = toArray(m.teamA).map(resolveN).filter(Boolean).slice(0,2);
    const teamB = toArray(m.teamB).map(resolveN).filter(Boolean).slice(0,2);
    if (teamA.length < 2 || teamB.length < 2) return null;
    return {
      id: String(m.id||generateId('m')),
      round: Number(m.round)||i,
      teamA, teamB,
      scoreA: Math.max(0,Number(m.scoreA)||0),
      scoreB: Math.max(0,Number(m.scoreB)||0),
      bench: toArray(m.bench).map(resolveN).filter(Boolean),
      durationMs: Number(m.durationMs)||0,
      timestamp: Number(m.timestamp)||Date.now(),
      mode: m.mode==='bo3'?'bo3':'mix',
      seriesId: m.seriesId?String(m.seriesId):null,
      setNumber: Math.max(1, Number(m.setNumber)||1),
      createdBy: String(m.createdBy||'')
    };
  };
  const matches = toArray(src.matches).map((m,i) => normM(m,i+1)).filter(Boolean);
  const archive = toArray(src.archive).filter(a => a && a.id).map(a => ({
    id: String(a.id),
    date: String(a.date||''),
    timestamp: Number(a.timestamp)||Date.now(),
    mode: a.mode==='bo3'?'bo3':'mix',
    matches: toArray(a.matches).map((m,i) => normM(m,i+1)).filter(Boolean)
  }));
  const events = toArray(src.events).filter(e => e && e.id).map(e => ({
    id: String(e.id),
    date: String(e.date||''),
    time: String(e.time||'19:00'),
    duration: Number(e.duration)||90,
    location: e.location==='Hanse Padel'?'Hanse Padel':'P3 Padel',
    createdBy: String(e.createdBy||''),
    createdAt: Number(e.createdAt)||0,
    responses: toArray(e.responses).filter(r=>r&&r.name).map(r=>({
      name: String(r.name).trim(),
      status: r.status==='no'?'no':'yes',
      isGuest: Boolean(r.isGuest),
      addedBy: String(r.addedBy||'')
    })),
    billing: {
      totalPrice: Number(e.billing?.totalPrice)||0,
      payerName: String(e.billing?.payerName||''),
      paid: Object.fromEntries(Object.entries(e.billing?.paid||{}).filter(([,v])=>Boolean(v)).map(([k,v])=>[decodeDbKey(k),v]))
    }
  }));
  const allTimeAdjustments = {};
  if (src.allTimeAdjustments && typeof src.allTimeAdjustments === 'object') {
    Object.entries(src.allTimeAdjustments).forEach(([k,v]) => {
      if (v && typeof v === 'object') {
        allTimeAdjustments[decodeDbKey(k)] = {
          name: String(v.name||decodeDbKey(k)),
          winsDelta: Number(v.winsDelta)||0,
          lossesDelta: Number(v.lossesDelta)||0,
          diffDelta: Number(v.diffDelta)||0,
          hidden: Boolean(v.hidden)
        };
      }
    });
  }
  let currentMatch = null;
  if (src.currentMatch && typeof src.currentMatch === 'object') {
    const cm = src.currentMatch;
    const teamA = toArray(cm.teamA).map(resolveN).filter(Boolean).slice(0,2);
    const teamB = toArray(cm.teamB).map(resolveN).filter(Boolean).slice(0,2);
    if (teamA.length === 2 && teamB.length === 2) {
      currentMatch = {
        round: Number(cm.round)||(matches.length+1),
        teamA, teamB,
        scoreA: Math.max(0,Number(cm.scoreA)||0),
        scoreB: Math.max(0,Number(cm.scoreB)||0),
        bench: toArray(cm.bench).map(resolveN).filter(Boolean),
        historyStack: toArray(cm.historyStack).filter(x=>x==='A'||x==='B'),
        status: ['ready','live','finished'].includes(cm.status)?cm.status:'ready',
        timer: {
          running: Boolean(cm.timer?.running),
          startedAt: Number(cm.timer?.startedAt)||0,
          elapsedMs: Number(cm.timer?.elapsedMs)||0
        },
        firstServer: cm.firstServer==='B'?'B':'A',
        seriesId: String(cm.seriesId||generateId('ser')),
        seriesNumber: Number(cm.seriesNumber)||1,
        setNumber: Math.max(1, Number(cm.setNumber)||1),
        setsA: Math.max(0, Number(cm.setsA)||0),
        setsB: Math.max(0, Number(cm.setsB)||0)
      };
    }
  }
  return {
    gameMode: src.gameMode==='bo3'?'bo3':'mix',
    players, matches, archive, allTimeAdjustments,
    paypalHandles: mapKeys(src.paypalHandles, decodeDbKey),
    events, currentMatch,
    previewSeed: Number(src.previewSeed)||0
  };
}

function initFirebaseIfConfigured() {
  try {
    if (typeof firebase !== 'undefined' && FIREBASE_CONFIG.databaseURL) {
      if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      firebaseDb = firebase.database();
      firebaseDb.ref('.info/connected').on('value', snap => { isConnected = snap.val() === true; });
      serverOffsetRef = firebaseDb.ref('.info/serverTimeOffset');
      serverOffsetRef.on('value', snap => {
        serverTimeOffsetMs = Number(snap.val()) || 0;
      });
    }
  } catch (_) {
    firebaseDb = null;
  }
}

function updateSyncUI(online) {
  isFirebaseLive = Boolean(firebaseDb && online);
  const dot = document.getElementById('sync-status-dot'), loc = document.getElementById('header-location-text'), st = document.getElementById('settings-sync-status');
  if (loc) loc.textContent = currentRoom;
  if (dot) { dot.classList.toggle('sync-dot-live', isFirebaseLive); dot.classList.toggle('sync-dot-offline', !isFirebaseLive); }
  if (st) st.textContent = !firebaseDb ? 'Offline' : (isFirebaseLive ? 'Live ✓' : 'Verbindet…');
}

function loadLocalRoomState(code) {
  try {
    const r = localStorage.getItem(STORAGE_PREFIX + code);
    return r ? normalizeState(JSON.parse(r)) : null;
  } catch (_) { return null; }
}

function createFreshRoomState() {
  const f = normalizeState({});
  if (currentAccount?.name) {
    f.players.push({ id: generateId('p'), name: currentAccount.name, active: true, createdBy: currentAccount.key });
    if (currentAccount.paypalHandle) f.paypalHandles[normalizePlayerKey(currentAccount.name)] = currentAccount.paypalHandle;
  }
  return f;
}

function syncOwnPayPalIntoRoom(persist = false) {
  if (!currentAccount?.name || !currentAccount.paypalHandle) return;
  const pk = normalizePlayerKey(currentAccount.name);
  if (state.paypalHandles[pk] !== currentAccount.paypalHandle) {
    state.paypalHandles[pk] = currentAccount.paypalHandle;
    if (persist) saveState('paypalHandles');
  }
}

/* Merkt sich, welche Einträge es vor dem ersten Offline-Speichern schon gab */
function markPendingChanges() {
  const pk = PENDING_PREFIX + currentRoom;
  if (localStorage.getItem(pk)) return;
  const before = loadLocalRoomState(currentRoom) || normalizeState({});
  localStorage.setItem(pk, JSON.stringify(Object.fromEntries(MERGE_KEYS.map(k => [k, before[k].map(x => x.id)]))));
}

/* Fügt nur offline neu angelegte Einträge in den Cloud-Stand ein; nichts wird gelöscht */
function mergePendingChanges(remote, local, baseline) {
  MERGE_KEYS.forEach(k => {
    const known = new Set([...(baseline[k] || []), ...remote[k].map(x => x.id)]);
    local[k].forEach(x => {
      if (known.has(x.id)) return;
      if (k === 'players' && remote.players.some(p => normalizePlayerKey(p.name) === normalizePlayerKey(x.name))) return;
      remote[k].push(x);
    });
  });
  const archived = new Set(remote.archive.flatMap(a => a.matches.map(m => m.id)));
  remote.matches = remote.matches.filter(m => !archived.has(m.id));
  remote.archive.sort((a, b) => a.timestamp - b.timestamp);
  return remote;
}

function handleWriteError() { showToast('Speichern in der Cloud fehlgeschlagen.', 4000); }

function saveState(keys = null) {
  if (!currentAccount) return;
  const room = currentRoom;
  const offline = !roomRef || isSwitchingRoom || !isConnected;
  try {
    if (offline) markPendingChanges();
    localStorage.setItem(STORAGE_PREFIX + room, JSON.stringify(state));
  } catch(_){}
  // Vor dem ersten Cloud-Stand nichts hochladen (würde fremde Änderungen überschreiben)
  if (!roomRef || isSwitchingRoom || isApplyingRemote) return;
  try {
    let write;
    if (typeof keys === 'string') {
      write = roomRef.child(keys).set(toDbValue(keys, state[keys]));
    } else {
      const list = Array.isArray(keys) && keys.length ? keys : Object.keys(state);
      const patch = {};
      list.forEach(k => { patch[k] = toDbValue(k, state[k]); });
      write = roomRef.update(patch);
    }
    write?.then(() => { try { localStorage.removeItem(PENDING_PREFIX + room); } catch(_){} }, handleWriteError);
  } catch (_) { handleWriteError(); }
}

/* =========================================================================
 * GLEICHZEITIGES ZÄHLEN: jede Aktion wird per Transaktion auf den Cloud-Stand angewendet
 * ========================================================================= */
const DEVICE_ID = generateId('dev');
const DOUBLE_COUNT_MS = 3000; // gleicher Punkt von zwei Geräten innerhalb dieser Zeit zählt nur einmal
const matchKey = cm => cm ? `${cm.seriesId}:${cm.setNumber || 1}` : '';
const isLiveSync = () => Boolean(roomRef && !isSwitchingRoom);

/* Firebase speichert keine leeren Arrays, daher hier wieder ergänzen */
const hydrateMatch = raw => ({
  ...raw,
  scoreA: Number(raw.scoreA) || 0, scoreB: Number(raw.scoreB) || 0,
  teamA: toArray(raw.teamA), teamB: toArray(raw.teamB), bench: toArray(raw.bench),
  historyStack: toArray(raw.historyStack),
  timer: { running: false, startedAt: 0, elapsedMs: 0, ...(raw.timer || {}) }
});

/* change(cm) ändert das Match oder gibt false zurück, um nichts zu tun */
function mutateMatch(change) {
  if (!state.currentMatch) return;
  const key = matchKey(state.currentMatch);
  if (!isLiveSync()) {
    if (change(state.currentMatch) !== false) { saveState('currentMatch'); renderMatch(); renderRotation(); }
    return;
  }
  roomRef.child('currentMatch').transaction(raw => {
    if (!raw) return raw;
    const cm = hydrateMatch(raw);
    if (matchKey(cm) !== key || change(cm) === false) return;
    return cm;
  }).catch(handleWriteError);
}

/* Neu gemischte Teams nur übernehmen, wenn nirgends schon gezählt wird */
function publishReadyMatch(next) {
  if (!isLiveSync()) { saveState('currentMatch'); return; }
  roomRef.child('currentMatch').transaction(raw => (raw && raw.status !== 'ready') ? undefined : next).catch(handleWriteError);
}

/* Änderungen an mehreren Feldern in einem Schritt. change() arbeitet auf `state` und gibt false zum Abbrechen zurück */
function mutateRoom(keys, change, done) {
  if (!isLiveSync()) {
    if (change() === false) return;
    saveState(keys); renderAll(); done?.();
    return;
  }
  const room = currentRoom;
  if (!isConnected) { try { markPendingChanges(); } catch (_) {} }
  roomRef.transaction(raw => {
    if (!raw) return raw;
    const visible = state;
    state = normalizeState(raw);
    try {
      if (change() === false) return;
      const next = { ...raw };
      keys.forEach(k => { next[k] = toDbValue(k, state[k]); });
      return next;
    } finally { state = visible; }
  }).then(result => {
    if (!result.committed) return;
    try { localStorage.removeItem(PENDING_PREFIX + room); } catch (_) {}
    done?.();
  }, handleWriteError);
}

function connectToRoom(roomCode) {
  const code = sanitizeRoomCode(roomCode);
  const token = ++roomSwitchToken;
  isSwitchingRoom = true;
  if (roomRef) { try { roomRef.off(); } catch(_){} roomRef = null; }
  currentRoom = code; activeBillingEventId = null; expandedArchiveId = null; editingMatchContext = null;
  state = loadLocalRoomState(code) || createFreshRoomState();
  syncOwnPayPalIntoRoom(false);
  ensureCurrentMatch(false);
  addRecentRoom(code);
  try { const u = new URL(location.href); u.searchParams.set('room', code); history.replaceState({}, '', u.toString()); } catch(_){}
  updateSyncUI(!firebaseDb); renderAll();
  if (firebaseDb) {
    roomRef = firebaseDb.ref('rooms/' + code);
    roomRef.on('value', snap => {
      if (token !== roomSwitchToken || currentRoom !== code) return;
      isSwitchingRoom = false; updateSyncUI(true);
      const val = snap.val();
      let pending = null, local = null;
      try { pending = JSON.parse(localStorage.getItem(PENDING_PREFIX + code)); } catch(_){}
      if (pending) local = loadLocalRoomState(code);
      if (val) {
        isApplyingRemote = true;
        state = normalizeState(val);
        if (local) state = mergePendingChanges(state, local, pending);
        try { localStorage.setItem(STORAGE_PREFIX + currentRoom, JSON.stringify(state)); } catch(_){}
        renderAll();
        isApplyingRemote = false;
        if (local) { saveState(MERGE_KEYS); showToast('Offline-Einträge übernommen ✓'); }
        syncOwnPayPalIntoRoom(true);
      } else {
        state = local || createFreshRoomState();
        ensureCurrentMatch(false);
        saveState();
        renderAll();
      }
    }, () => { if (token === roomSwitchToken) { isSwitchingRoom = false; updateSyncUI(false); } });
  } else {
    isSwitchingRoom = false;
  }
}

function getRecentRooms() {
  let local = [];
  try { const a = JSON.parse(localStorage.getItem(RECENT_ROOMS_KEY)||'[]'); if (Array.isArray(a)) local = a.map(sanitizeRoomCode); } catch(_){}
  const acc = (currentAccount?.recentRooms||[]).map(sanitizeRoomCode);
  return [...new Set([...acc, ...local])].slice(0,8);
}
function addRecentRoom(code) {
  const c = sanitizeRoomCode(code), list = [c, ...getRecentRooms().filter(x=>x!==c)].slice(0,8);
  try { localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(list)); } catch(_){}
  if (currentAccount) { currentAccount.recentRooms = list; persistAccountToCloud(); }
}
function removeRecentRoom(code, ev) {
  if (ev) ev.stopPropagation();
  const c = sanitizeRoomCode(code); if (c === currentRoom) return;
  const list = getRecentRooms().filter(x=>x!==c);
  try { localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(list)); } catch(_){}
  if (currentAccount) { currentAccount.recentRooms = list; persistAccountToCloud(); }
  renderRecentRooms();
}

/* =========================================================================
 * ACCOUNTS & PUBLIC PROFILES (Getrennte Knoten für Datenschutz & Speed)
 * ========================================================================= */
function saveAccountSessionLocal(acc) {
  try {
    if (acc) {
      localStorage.setItem(ACCOUNT_SESSION_KEY, JSON.stringify(acc));
      localStorage.setItem(MY_NAME_KEY, acc.name);
    } else {
      localStorage.removeItem(ACCOUNT_SESSION_KEY);
    }
  } catch(_){}
}
function getLocalAccountsMap() { try { return JSON.parse(localStorage.getItem(LOCAL_ACCOUNTS_KEY)||'{}')||{}; } catch(_){ return {}; } }

const PROFILE_HANDEDNESS_LABELS = { right: 'Rechtshänder', left: 'Linkshänder' };
const PROFILE_SIDE_LABELS = { left: 'Links (Revés)', right: 'Rechts (Drive)', both: 'Flexibel' };
const PROFILE_STYLE_LABELS = { offensive: 'Offensiv', control: 'Kontrolle', allround: 'Allrounder' };
const PROFILE_SHOT_OPTIONS = ['Bandeja', 'Víbora', 'Smash (Por 3)', 'Chiquita', 'Lob', 'Bajada', 'Volley'];

function normalizeProfileMeta(src) {
  const s = (src && typeof src === 'object') ? src : {};
  const racket = String(s.racket || '').trim().slice(0, 40);
  const handedness = PROFILE_HANDEDNESS_LABELS[s.handedness] ? String(s.handedness) : '';
  const courtSide = PROFILE_SIDE_LABELS[s.courtSide] ? String(s.courtSide) : '';
  const playStyle = PROFILE_STYLE_LABELS[s.playStyle] ? String(s.playStyle) : '';
  const favoriteShot = PROFILE_SHOT_OPTIONS.includes(String(s.favoriteShot || '').trim()) ? String(s.favoriteShot).trim() : '';
  const motto = String(s.motto || '').trim().slice(0, 60);
  return { racket, handedness, courtSide, playStyle, favoriteShot, motto };
}

function hasAnyProfileMeta(meta) {
  if (!meta) return false;
  return Boolean(meta.racket || meta.handedness || meta.courtSide || meta.playStyle || meta.favoriteShot || meta.motto);
}

function getPlayerProfileMeta(name) {
  const k = normalizePlayerKey(name);
  if (!k) return normalizeProfileMeta({});
  if (currentAccount && normalizePlayerKey(currentAccount.name) === k) {
    return normalizeProfileMeta(currentAccount);
  }
  return normalizeProfileMeta(publicProfileMetaCache.get(k));
}

function requireAccountSync() {
  if (!firebaseDb || (accountCloudReady && isConnected)) return true;
  showToast('Keine Verbindung – Profil gerade nicht änderbar.');
  return false;
}

function persistAccountToCloud() {
  if (!currentAccount?.key) return;
  const now = Date.now();
  const meta = normalizeProfileMeta(currentAccount);
  const payload = {
    ...currentAccount,
    ...meta,
    avatarDataUrl: currentAccount.avatarDataUrl || '',
    recentRooms: (currentAccount.recentRooms || []).slice(0, 8),
    updatedAt: now
  };
  const publicProfile = {
    name: currentAccount.name,
    avatarDataUrl: currentAccount.avatarDataUrl || '',
    paypalHandle: currentAccount.paypalHandle || '',
    ...meta,
    updatedAt: now
  };
  saveAccountSessionLocal(payload);
  const m = getLocalAccountsMap(); m[payload.key] = payload;
  try { localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(m)); } catch(_){}
  const pKey = normalizePlayerKey(currentAccount.name);
  if (publicProfile.avatarDataUrl) accountAvatarCache.set(pKey, publicProfile.avatarDataUrl);
  else accountAvatarCache.delete(pKey);
  if (publicProfile.paypalHandle) publicPayPalCache.set(pKey, publicProfile.paypalHandle);
  else publicPayPalCache.delete(pKey);
  if (hasAnyProfileMeta(meta)) publicProfileMetaCache.set(pKey, meta);
  else publicProfileMetaCache.delete(pKey);
  if (firebaseDb && accountCloudReady) {
    try {
      firebaseDb.ref('accounts/' + currentAccount.key).set(payload);
      firebaseDb.ref('publicProfiles/' + currentAccount.key).set(publicProfile);
    } catch(_){}
  }
}

function subscribeToPublicProfilesCache() {
  if (publicProfilesListenerRef) { try { publicProfilesListenerRef.off(); } catch(_){} publicProfilesListenerRef = null; }
  if (!firebaseDb) return;
  publicProfilesListenerRef = firebaseDb.ref('publicProfiles');
  publicProfilesListenerRef.on('value', snap => {
    const all = snap.val();
    accountAvatarCache.clear();
    publicPayPalCache.clear();
    publicProfileMetaCache.clear();
    if (all && typeof all === 'object') {
      Object.values(all).forEach(prof => {
        if (!prof?.name) return;
        const k = normalizePlayerKey(prof.name);
        if (typeof prof.avatarDataUrl === 'string' && prof.avatarDataUrl.startsWith('data:image/')) {
          accountAvatarCache.set(k, prof.avatarDataUrl);
        }
        if (typeof prof.paypalHandle === 'string' && prof.paypalHandle.trim()) {
          publicPayPalCache.set(k, prof.paypalHandle.trim());
        }
        const meta = normalizeProfileMeta(prof);
        if (hasAnyProfileMeta(meta)) {
          publicProfileMetaCache.set(k, meta);
        }
      });
    }
    renderPlayers();
    renderStandings();
  });
}

function subscribeToAccountCloud(accKey) {
  if (accountRef) { try { accountRef.off(); } catch(_){} accountRef = null; }
  if (!firebaseDb || !accKey) return;
  accountRef = firebaseDb.ref('accounts/' + accKey);
  accountRef.on('value', snap => {
    const r = snap.val(); if (!currentAccount || currentAccount.key !== accKey) return;
    if (!r) { accountCloudReady = false; return; } // umbenannt/gelöscht: nicht neu anlegen
    if (r.pinHash && currentAccount.pinHash && r.pinHash !== currentAccount.pinHash) {
      logoutAccount(true);
      showToast('PIN geändert – bitte neu anmelden.');
      return;
    }
    currentAccount.name = String(r.name || currentAccount.name);
    currentAccount.paypalHandle = String(r.paypalHandle || '');
    if (typeof r.avatarDataUrl === 'string') currentAccount.avatarDataUrl = r.avatarDataUrl;
    Object.assign(currentAccount, normalizeProfileMeta(r));
    const cloudRooms = toArray(r.recentRooms).map(sanitizeRoomCode);
    currentAccount.recentRooms = [...new Set([...(accountCloudReady ? [] : [currentRoom]), ...cloudRooms])].slice(0,8);
    const firstSync = !accountCloudReady;
    accountCloudReady = true;
    saveAccountSessionLocal(currentAccount);
    if (firstSync && currentAccount.recentRooms.join() !== cloudRooms.join()) accountRef.update({ recentRooms: currentAccount.recentRooms });
    syncOwnPayPalIntoRoom(true);
    renderAccountUI();
  });
}

function getPlayerAvatarUrl(name) {
  const k = normalizePlayerKey(name); if (!k) return '';
  if (currentAccount && normalizePlayerKey(currentAccount.name) === k) return currentAccount.avatarDataUrl || '';
  return accountAvatarCache.get(k) || '';
}

function getPlayerPayPalHandle(name) {
  const k = normalizePlayerKey(name); if (!k) return '';
  if (state.paypalHandles?.[k]) return state.paypalHandles[k];
  if (currentAccount && normalizePlayerKey(currentAccount.name) === k && currentAccount.paypalHandle) return currentAccount.paypalHandle;
  return publicPayPalCache.get(k) || '';
}

function applyAvatarElement(imgEl, initialsEl, dataUrl, initialsText) {
  if (initialsEl) initialsEl.textContent = initialsText;
  if (!imgEl) return;
  const clean = typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : '';
  if (clean) { imgEl.src = clean; imgEl.classList.remove('hidden'); initialsEl?.classList.add('opacity-0'); }
  else { imgEl.removeAttribute('src'); imgEl.classList.add('hidden'); initialsEl?.classList.remove('opacity-0'); }
}

function renderMiniAvatarHtml(name, sizeClass = 'w-7 h-7', active = true) {
  const url = getPlayerAvatarUrl(name), init = escapeHtml(getInitials(name));
  return url
    ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(name)}" onerror="this.classList.add('hidden')" class="${sizeClass} rounded-full object-cover shrink-0 border border-white/30 shadow-sm" />`
    : `<span class="${sizeClass} rounded-full inline-flex items-center justify-center text-[10px] font-medium shrink-0 border ${active ? 'bg-white/[0.14] text-white border-white/30' : 'bg-white/[0.05] lg-text-muted border-white/15'}">${init}</span>`;
}

function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('img'));
      img.onload = () => {
        const c = document.createElement('canvas'); c.width = 128; c.height = 128;
        const ctx = c.getContext('2d'); if (!ctx) return reject(new Error('ctx'));
        const s = Math.min(img.width, img.height);
        ctx.drawImage(img, (img.width-s)/2, (img.height-s)/2, s, s, 0, 0, 128, 128);
        resolve(c.toDataURL('image/jpeg', 0.78));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

async function handleAccountAvatarUpload(e) {
  if (!currentAccount || !requireAccountSync()) return;
  const input = e?.target, file = input?.files?.[0]; if (!file) return;
  if (!file.type?.startsWith('image/')) { showToast('Bitte ein Bild auswählen.'); return; }
  try {
    const compressed = await compressAvatarFile(file);
    currentAccount.avatarDataUrl = compressed;
    persistAccountToCloud(); renderAccountUI(); renderPlayers(); renderStandings();
    const img = document.getElementById('acc-profile-avatar'), ini = document.getElementById('acc-profile-initials');
    applyAvatarElement(img, ini, compressed, getInitials(currentAccount.name));
    document.getElementById('acc-avatar-remove-btn')?.classList.remove('hidden');
    showToast('Profilbild gespeichert ✓');
  } catch(_) { showToast('Bild konnte nicht verarbeitet werden.'); }
  finally { if (input) input.value = ''; }
}

function removeAccountAvatar() {
  if (!currentAccount || !requireAccountSync()) return;
  currentAccount.avatarDataUrl = ''; persistAccountToCloud(); renderAccountUI(); renderPlayers(); renderStandings();
  applyAvatarElement(document.getElementById('acc-profile-avatar'), document.getElementById('acc-profile-initials'), '', getInitials(currentAccount.name));
  document.getElementById('acc-avatar-remove-btn')?.classList.add('hidden');
  showToast('Profilbild entfernt');
}

function openAvatarLightbox(name) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return;
  const url = getPlayerAvatarUrl(cleanName);
  const content = document.getElementById('avatar-lightbox-content');
  const label = document.getElementById('avatar-lightbox-name');
  if (!content || !label) return;
  label.textContent = cleanName;
  if (url) {
    content.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(cleanName)}" class="w-full h-full object-cover" />`;
  } else {
    content.innerHTML = `<div class="lg-btn-glass w-full h-full flex items-center justify-center text-white text-5xl font-medium">${escapeHtml(getInitials(cleanName))}</div>`;
  }
  openModalAnimated('avatar-lightbox-modal');
}

function renderAccountUI() {
  const gate = document.getElementById('login-gate-screen');
  if (gate) gate.classList.toggle('hidden', Boolean(currentAccount));
  applyAvatarElement(document.getElementById('header-account-avatar'), document.getElementById('header-account-initials'), currentAccount?.avatarDataUrl||'', currentAccount ? getInitials(currentAccount.name) : 'BP');
  syncStandaloneStatusUI();
}

function renderAccountProfileMetaUI() {
  const setBtn = (id, active, compact = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    const sizeCls = compact ? '!text-[12px]' : '';
    el.className = `liquid-seg-btn ${sizeCls} ${active ? 'is-active' : ''}`.trim();
  };
  setBtn('acc-hand-right', profileDraftMeta.handedness === 'right', false);
  setBtn('acc-hand-left', profileDraftMeta.handedness === 'left', false);
  setBtn('acc-side-left', profileDraftMeta.courtSide === 'left', true);
  setBtn('acc-side-right', profileDraftMeta.courtSide === 'right', true);
  setBtn('acc-side-both', profileDraftMeta.courtSide === 'both', true);
  setBtn('acc-style-offensive', profileDraftMeta.playStyle === 'offensive', true);
  setBtn('acc-style-control', profileDraftMeta.playStyle === 'control', true);
  setBtn('acc-style-allround', profileDraftMeta.playStyle === 'allround', true);
  syncAllLiquidSegmented(false, document.getElementById('account-profile-view'));

  const racket = String(document.getElementById('acc-profile-racket')?.value || '').trim();
  const motto = String(document.getElementById('acc-profile-motto')?.value || '').trim();
  const mottoEl = document.getElementById('acc-profile-motto-preview');
  if (mottoEl) {
    mottoEl.textContent = motto ? `„${motto}“` : '';
    mottoEl.classList.toggle('hidden', !motto);
  }
  const pillsEl = document.getElementById('acc-profile-meta-pills');
  if (pillsEl) {
    const pills = [];
    if (PROFILE_HANDEDNESS_LABELS[profileDraftMeta.handedness]) pills.push(PROFILE_HANDEDNESS_LABELS[profileDraftMeta.handedness]);
    if (PROFILE_SIDE_LABELS[profileDraftMeta.courtSide]) pills.push(PROFILE_SIDE_LABELS[profileDraftMeta.courtSide]);
    if (racket) pills.push(racket);
    pillsEl.innerHTML = pills.map(t => `<span class="lg-badge px-2.5 py-0.5 rounded-full text-[10.5px] font-medium max-w-[200px] truncate">${escapeHtml(t)}</span>`).join('');
    pillsEl.classList.toggle('hidden', !pills.length);
  }
}

function toggleProfileDraftChoice(field, value) {
  profileDraftMeta[field] = profileDraftMeta[field] === value ? '' : value;
  renderAccountProfileMetaUI();
}

function openAccountModal() {
  const lv = document.getElementById('account-login-view'), pv = document.getElementById('account-profile-view');
  document.getElementById('acc-login-error')?.classList.add('hidden');
  if (currentAccount) {
    lv.classList.add('hidden'); pv.classList.remove('hidden');
    const url = currentAccount.avatarDataUrl || '';
    applyAvatarElement(document.getElementById('acc-profile-avatar'), document.getElementById('acc-profile-initials'), url, getInitials(currentAccount.name));
    document.getElementById('acc-avatar-remove-btn')?.classList.toggle('hidden', !url);
    document.getElementById('acc-profile-name').textContent = currentAccount.name;
    const fallbackHandle = state.paypalHandles?.[normalizePlayerKey(currentAccount.name)] || '';
    document.getElementById('acc-profile-paypal').value = currentAccount.paypalHandle || fallbackHandle;
    document.getElementById('acc-profile-newpin').value = '';
    const meta = normalizeProfileMeta(currentAccount);
    profileDraftMeta = { handedness: meta.handedness, courtSide: meta.courtSide, playStyle: meta.playStyle };
    const racketInp = document.getElementById('acc-profile-racket');
    const shotSel = document.getElementById('acc-profile-shot');
    const mottoInp = document.getElementById('acc-profile-motto');
    if (racketInp) racketInp.value = meta.racket;
    if (shotSel) shotSel.value = meta.favoriteShot;
    if (mottoInp) mottoInp.value = meta.motto;
    renderAccountProfileMetaUI();
    const rc = (currentAccount.recentRooms||[]).length;
    document.getElementById('acc-profile-rooms-info').textContent = `${rc} ${rc===1?'Raum':'Räume'} synchronisiert ✓`;
  } else { lv.classList.remove('hidden'); pv.classList.add('hidden'); }
  openModalAnimated('account-modal');
}
function closeAccountModal() { closeModalAnimated('account-modal'); }

async function performAccountLogin(rawName, pin, onError, btn, pinInput) {
  const cleanName = String(rawName||'').trim(), cleanPin = String(pin||'').trim();
  if (cleanName.length < 2) return onError('Mindestens 2 Zeichen für den Namen.');
  if (!/^\d{4}$/.test(cleanPin)) return onError('Genau 4-stellige Zahlen-PIN eingeben.');
  let accKey = normalizeAccountKey(cleanName); if (!accKey) return onError('Ungültiger Name.');
  if (btn) btn.disabled = true;
  try {
    const readAccount = async k => firebaseDb ? (await firebaseDb.ref('accounts/' + k).once('value')).val() : (getLocalAccountsMap()[k]||null);
    const isSameName = acc => acc && normalizePlayerKey(acc.name || cleanName) === normalizePlayerKey(cleanName);
    let existing = await readAccount(accKey);
    const oldKey = legacyAccountKey(cleanName);
    if (!isSameName(existing) && oldKey && oldKey !== accKey) {
      const legacy = await readAccount(oldKey);
      if (isSameName(legacy)) { existing = legacy; accKey = oldKey; }
    }
    if (existing && !isSameName(existing)) return onError(`Zu ähnlich zum Account "${existing.name}". Bitte exakt so schreiben oder anderen Namen wählen.`);
    if (existing) {
      const check = await verifyAccountPin(cleanPin, accKey, existing.pinHash);
      if (!check.valid) {
        if (pinInput) { pinInput.value=''; pinInput.focus(); }
        return onError(`Falsche PIN für "${existing.name||cleanName}".`);
      }
      const activeHash = check.upgradedHash || existing.pinHash;
      currentAccount = {
        key: accKey,
        name: String(existing.name||cleanName),
        pinHash: activeHash,
        paypalHandle: String(existing.paypalHandle || state.paypalHandles?.[normalizePlayerKey(existing.name||cleanName)] || ''),
        avatarDataUrl: String(existing.avatarDataUrl||''),
        ...normalizeProfileMeta(existing),
        recentRooms: [...new Set([...toArray(existing.recentRooms).map(sanitizeRoomCode), currentRoom, ...getRecentRooms()])].slice(0,8)
      };
    } else {
      const secureHash = await hashPinSecure(cleanPin, accKey);
      currentAccount = {
        key: accKey,
        name: cleanName,
        pinHash: secureHash,
        paypalHandle: state.paypalHandles?.[normalizePlayerKey(cleanName)]||'',
        avatarDataUrl: '',
        ...normalizeProfileMeta({}),
        recentRooms: [...new Set([currentRoom, ...getRecentRooms()])].slice(0,8)
      };
    }
    accountCloudReady = true;
    persistAccountToCloud();
    subscribeToAccountCloud(accKey);
    syncOwnPayPalIntoRoom(true);
    if (!state.players.length && !state.matches.length && !state.archive.length) {
      state.players.push({ id: generateId('p'), name: currentAccount.name, active: true, createdBy: currentAccount.key });
      saveState('players');
    }
    closeAccountModal(); renderAll(); showToast(`Angemeldet als ${currentAccount.name} ✓`);
  } catch(_) { onError('Verbindungsfehler.'); } finally { if (btn) btn.disabled = false; }
}

function submitGateLogin(e) { e.preventDefault(); const n=document.getElementById('gate-login-name'),p=document.getElementById('gate-login-pin'),err=document.getElementById('gate-login-error'); err.classList.add('hidden'); performAccountLogin(n.value,p.value,m=>{err.textContent=m;err.classList.remove('hidden');},document.getElementById('gate-login-submit'),p); }
function submitAccountLogin(e) { e.preventDefault(); const n=document.getElementById('acc-login-name'),p=document.getElementById('acc-login-pin'),err=document.getElementById('acc-login-error'); err.classList.add('hidden'); performAccountLogin(n.value,p.value,m=>{err.textContent=m;err.classList.remove('hidden');},document.getElementById('acc-login-submit'),p); }

async function saveAccountProfile() {
  if (!currentAccount || !requireAccountSync()) return;
  const handle = sanitizePayPalHandle(document.getElementById('acc-profile-paypal').value);
  const pin = String(document.getElementById('acc-profile-newpin').value||'').trim();
  if (pin && !/^\d{4}$/.test(pin)) { showToast('Neue PIN muss 4 Ziffern haben.'); return; }
  const meta = normalizeProfileMeta({
    racket: document.getElementById('acc-profile-racket')?.value,
    handedness: profileDraftMeta.handedness,
    courtSide: profileDraftMeta.courtSide,
    playStyle: profileDraftMeta.playStyle,
    favoriteShot: document.getElementById('acc-profile-shot')?.value,
    motto: document.getElementById('acc-profile-motto')?.value
  });
  Object.assign(currentAccount, meta);
  currentAccount.paypalHandle = handle;
  if (pin) currentAccount.pinHash = await hashPinSecure(pin, currentAccount.key);
  state.paypalHandles[normalizePlayerKey(currentAccount.name)] = handle;
  saveState('paypalHandles');
  persistAccountToCloud();
  closeAccountModal();
  renderAll();
  showToast('Profil gespeichert ✓');
}

function logoutAccount(silent = false) {
  if (accountRef) { try { accountRef.off(); } catch(_){} accountRef = null; }
  currentAccount = null; accountCloudReady = false; saveAccountSessionLocal(null); closeAccountModal(); renderAll();
  if (!silent) showToast('Abgemeldet');
}

/* =========================================================================
 * NAVIGATION & RENDERING (Mit iOS Liquid-Glass Übergängen)
 * ========================================================================= */
function renderTabContent(tab) {
  if (tab === 'match') {
    ensureCurrentMatch(false);
    renderSmartStartBanner();
    renderPlayers();
    renderMatch();
    renderRotation();
  } else if (tab === 'standings') {
    renderStandings();
  } else if (tab === 'plan') {
    renderPlan();
  }
}

function renderSettingsIndicators() {
  const hp = document.getElementById('settings-haptics-label');
  if (hp) {
    hp.textContent = hapticsEnabled ? 'Aktiv ✓' : 'Aus';
    hp.style.color = hapticsEnabled ? '#1eaa52' : 'rgba(255,255,255,0.55)';
  }
  const wl = document.getElementById('settings-wakelock-label');
  const wd = document.getElementById('wakelock-dot');
  const on = Boolean(wakeLockSentinel);
  if (wl) {
    wl.textContent = on ? 'Aktiv' : 'Aus';
    wl.style.color = on ? '#1eaa52' : 'rgba(255,255,255,0.55)';
  }
  if (wd) wd.classList.toggle('hidden', !on);
}

function switchTab(tab, opts = {}) {
  const n = (tab==='players'||tab==='rotation') ? 'match' : tab;
  if (!TAB_ORDER.includes(n)) return;
  const fromSwipe = Boolean(opts && opts.fromSwipe);
  const prevIdx = TAB_ORDER.indexOf(activeTab);
  const nextIdx = TAB_ORDER.indexOf(n);
  const changed = prevIdx !== nextIdx;
  activeTab = n;

  // Stellt sicher, dass die Navigationsleiste niemals im Tastatur-Hide-Zustand hängenbleibt
  document.body.classList.remove('is-keyboard-open');
  syncBottomNavVisibility();

  // Gleitende Liquid-Glass-Kapsel im Bottom-Dock animieren
  const nav = document.getElementById('bottom-tab-nav');
  const pill = document.getElementById('bnav-liquid-pill');
  const pillInner = document.getElementById('bnav-liquid-pill-inner');
  if (pill) {
    pill.classList.remove('is-dragging');
    pill.style.removeProperty('--pill-sx');
    pill.style.removeProperty('--pill-sy');
  }
  if (nav) {
    nav.style.setProperty('--nav-idx', String(nextIdx));
    nav.style.setProperty('--nav-progress', String(nextIdx));
  }
  if (pillInner && changed) {
    triggerElementClassAnim(pillInner, 'is-morphing');
    triggerHaptic('selection', false);
  }

  if (changed && window.scrollY > 4) {
    window.scrollTo(0, 0);
  }

  TAB_ORDER.forEach(t => {
    const viewEl = document.getElementById('view-'+t);
    if (viewEl) {
      viewEl.classList.remove('tab-panel-peek', 'is-swiping', 'tab-anim-left', 'tab-anim-right');
      viewEl.style.transform = '';
      viewEl.style.transition = '';
      viewEl.classList.toggle('hidden', t!==n);
      if (t === n && changed && !fromSwipe) {
        const animCls = nextIdx > prevIdx ? 'tab-anim-right' : 'tab-anim-left';
        requestAnimationFrame(() => viewEl.classList.add(animCls));
      }
    }
    const b = document.getElementById('bnav-'+t);
    if (b) {
      b.classList.toggle('is-glass-active', t===n);
    }
  });
  renderTabContent(n);
  requestAnimationFrame(() => syncAllLiquidSegmented(true));
}

function renderAll() {
  renderAccountUI(); renderSmartStartBanner(); renderPlayers(); renderMatch(); renderRotation(); renderStandings(); renderPlan();
  if (activeBillingEventId) renderBillingModal();
  applyThemeMode();
  renderSettingsIndicators();
}

function renderSmartStartBanner() {
  const b = document.getElementById('smart-start-banner'); if (!b) return;
  if (state.currentMatch) { b.classList.add('hidden'); return; }
  const d = new Date(), today = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const evs = (state.events||[]).filter(e=>e.date===today).map(e=>({e,c:(e.responses||[]).filter(r=>r.status==='yes').length})).filter(x=>x.c>=4);
  if (!evs.length) { b.classList.add('hidden'); return; }
  const {e,c} = evs[0]; b.classList.remove('hidden');
  b.innerHTML = `<div class="flex items-center justify-between gap-3"><div class="min-w-0"><div class="text-[11px] font-medium uppercase tracking-wider lg-text-success">Heute · ${c} Zusagen</div><div class="text-xs font-medium text-white truncate mt-0.5">${escapeHtml(e.time)} Uhr · ${escapeHtml(e.location)}</div></div><button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="applyEventPlayersToSession(this.dataset.evId,true)" class="tap-btn lg-btn-glass inline-flex items-center gap-1.5 px-4 h-9 rounded-full text-xs font-medium shrink-0"><span>Starten</span>${IOS_ICONS.arrowRight}</button></div>`;
}

/* =========================================================================
 * SPIELERVERWALTUNG & BERECHTIGUNGSSCHUTZ
 * ========================================================================= */
function setGameMode(mode) {
  if (!requireLoggedIn()) return;
  const next = mode==='bo3'?'bo3':'mix';
  if (state.gameMode === next) return;
  state.gameMode = next;
  triggerHaptic('selection', false);
  saveState('gameMode');
  renderPlayers();
  renderMatch();
  renderRotation();
}

function renderPlayers() {
  const act = state.players.filter(p=>p.active);
  document.getElementById('active-players-count').textContent = `${act.length} aktiv`;
  document.getElementById('sheet-active-players-count').textContent = `${act.length} aktiv`;
  const isBo3 = state.gameMode === 'bo3';
  const hintEl = document.getElementById('lobby-mode-hint-text');
  if (hintEl) hintEl.textContent = isBo3 ? '2 Gewinnsätze pro Duell' : 'Tausch jede Runde';
  document.getElementById('lobby-mode-btn-mix').className = `liquid-seg-btn ${!isBo3?'is-active':''}`.trim();
  document.getElementById('lobby-mode-btn-bo3').className = `liquid-seg-btn ${isBo3?'is-active':''}`.trim();
  syncLiquidSegmented(document.getElementById('lobby-mode-btn-mix')?.closest('.liquid-segmented'));
  document.getElementById('start-session-btn').disabled = act.length < 4;

  const selfInList = Boolean(currentAccount && state.players.some(p => isOwnName(p.name)));
  const showSelfJoin = Boolean(currentAccount && !selfInList);
  document.getElementById('self-join-lobby-wrap')?.classList.toggle('hidden', !showSelfJoin);
  document.getElementById('self-join-sheet-wrap')?.classList.toggle('hidden', !showSelfJoin);

  const html = !state.players.length
    ? `<div class="py-7 px-4 text-center text-xs lg-text-muted">Noch keine Spieler angelegt.</div>`
    : state.players.map(p => {
      const mine = canManagePlayer(p);
      const statusToggle = `<span class="w-6 h-6 rounded-full inline-flex items-center justify-center shrink-0 ${p.active ? 'lg-pill-success' : 'bg-white/[0.06] border border-white/15'}" aria-hidden="true">${p.active ? IOS_ICONS.checkSm : ''}</span>`;
      if (mine) {
        const subLabel = p.active ? 'Du' : 'Du · Pausiert';
        return `<div data-player-id="${escapeHtml(p.id)}" onclick="togglePlayerActive(this.dataset.playerId)" class="ios-row cursor-pointer ${p.active ? 'text-white' : 'opacity-50 text-white'}">${renderMiniAvatarHtml(p.name,'w-9 h-9 text-xs',p.active)}<div class="flex-1 min-w-0"><div class="text-[15px] font-medium truncate leading-tight">${escapeHtml(p.name)}</div><div class="mt-0.5 text-xs lg-text-muted">${subLabel}</div></div><div class="flex items-center gap-1.5 shrink-0"><button type="button" data-player-id="${escapeHtml(p.id)}" onclick="openRenameOwnPlayerModal(this.dataset.playerId,event)" aria-label="Eigenen Namen anpassen" title="Eigenen Namen anpassen" class="tap-btn w-8 h-8 rounded-full bg-white/[0.08] text-white/80 hover:bg-white/[0.16] hover:text-white inline-flex items-center justify-center">${IOS_ICONS.pencil}</button><button type="button" data-player-id="${escapeHtml(p.id)}" onclick="removePlayer(this.dataset.playerId,event)" aria-label="Eigenen Eintrag entfernen" title="Eigenen Eintrag entfernen" class="tap-btn w-8 h-8 rounded-full bg-white/[0.06] lg-text-sec hover:text-[#ff3b30] inline-flex items-center justify-center">${IOS_ICONS.xmarkSm}</button>${statusToggle}</div></div>`;
      }
      return `<div data-player-id="${escapeHtml(p.id)}" onclick="togglePlayerActive(this.dataset.playerId)" class="ios-row cursor-pointer ${p.active ? 'text-white' : 'opacity-45 text-white'}">${renderMiniAvatarHtml(p.name,'w-9 h-9 text-xs',p.active)}<div class="flex-1 min-w-0"><div class="text-[15px] font-medium truncate leading-tight">${escapeHtml(p.name)}</div>${!p.active ? '<div class="mt-0.5 text-xs lg-text-muted">Pausiert</div>' : ''}</div>${statusToggle}</div>`;
    }).join('');
  document.getElementById('players-grid').innerHTML = html;
  document.getElementById('sheet-players-grid').innerHTML = html;
}

function addSelfToPlayers() {
  if (!requireLoggedIn()) return;
  addPlayer(currentAccount.name);
}

function handleAddPlayer(e) { e.preventDefault(); const i=document.getElementById('new-player-input'); if (addPlayer(i.value)) i.value=''; }
function handleAddPlayerFromSheet(e) { e.preventDefault(); const i=document.getElementById('sheet-new-player-input'); if (addPlayer(i.value)) i.value=''; }
function addPlayer(raw) {
  if (!requireLoggedIn()) return false; const name = String(raw||'').trim(); if (!name) return false;
  const ex = state.players.find(p=>normalizePlayerKey(p.name)===normalizePlayerKey(name));
  if (ex) {
    ex.active = true;
  } else {
    state.players.push({ id: generateId('p'), name, active: true, createdBy: currentAccount.key });
  }
  const inBo3MidSeries = state.gameMode === 'bo3' && state.currentMatch && ((state.currentMatch.setsA || 0) > 0 || (state.currentMatch.setsB || 0) > 0);
  let rebuilt = null;
  if (state.currentMatch?.status==='ready' && !inBo3MidSeries) { state.currentMatch=null; ensureCurrentMatch(true); rebuilt = state.currentMatch; }
  saveState('players'); if (rebuilt) publishReadyMatch(rebuilt); renderPlayers(); renderMatch(); renderRotation(); return true;
}

function togglePlayerActive(id) {
  if (!requireLoggedIn()) return;
  const p = state.players.find(x=>x.id===id);
  if (!p) return;
  p.active = !p.active;
  triggerHaptic('selection', false);
  const inBo3MidSeries = state.gameMode === 'bo3' && state.currentMatch && ((state.currentMatch.setsA || 0) > 0 || (state.currentMatch.setsB || 0) > 0);
  let rebuilt = null;
  if (state.currentMatch?.status==='ready' && !inBo3MidSeries) { state.currentMatch=null; ensureCurrentMatch(true); rebuilt = state.currentMatch; }
  saveState('players'); if (rebuilt) publishReadyMatch(rebuilt); renderPlayers(); renderMatch(); renderRotation();
}

function removePlayer(id, ev) {
  if (ev) ev.stopPropagation();
  if (!requireLoggedIn()) return;
  const p = state.players.find(x=>x.id===id);
  if (!p) return;
  if (!canManagePlayer(p)) { showToast('Du kannst nur deinen eigenen Eintrag anpassen.'); return; }
  state.players = state.players.filter(x=>x.id!==id);
  const inBo3MidSeries = state.gameMode === 'bo3' && state.currentMatch && ((state.currentMatch.setsA || 0) > 0 || (state.currentMatch.setsB || 0) > 0);
  let rebuilt = null;
  if (state.currentMatch?.status==='ready' && !inBo3MidSeries) { state.currentMatch=null; ensureCurrentMatch(true); rebuilt = state.currentMatch; }
  saveState('players'); if (rebuilt) publishReadyMatch(rebuilt); renderPlayers(); renderMatch(); renderRotation();
}

function openRenameOwnPlayerModal(id, ev) {
  if (ev) ev.stopPropagation();
  if (!requireLoggedIn()) return;
  const p = state.players.find(x => x.id === id);
  if (!p || !canManagePlayer(p)) {
    showToast('Du kannst nur deinen eigenen Namen anpassen.');
    return;
  }
  const errEl = document.getElementById('rename-self-error');
  const inp = document.getElementById('rename-self-input');
  if (errEl) errEl.classList.add('hidden');
  const pinInp = document.getElementById('rename-self-pin');
  if (pinInp) pinInp.value = '';
  if (inp) {
    inp.value = currentAccount.name;
    setTimeout(() => { inp.focus(); inp.select(); }, 60);
  }
  openModalAnimated('rename-self-modal');
}

function closeRenameOwnPlayerModal() {
  closeModalAnimated('rename-self-modal');
}

async function saveRenameOwnPlayer(e) {
  e.preventDefault();
  if (!requireLoggedIn()) return;
  const inp = document.getElementById('rename-self-input');
  const errEl = document.getElementById('rename-self-error');
  const btn = document.getElementById('rename-self-submit');
  const showErr = msg => {
    if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
    else showToast(msg);
  };
  if (errEl) errEl.classList.add('hidden');

  const newName = String(inp?.value || '').trim();
  if (newName.length < 2) return showErr('Mindestens 2 Zeichen für den Namen eingeben.');
  if (newName.length > 16) return showErr('Maximal 16 Zeichen erlaubt.');

  const oldName = currentAccount.name;
  const oldPlayerKey = normalizePlayerKey(oldName);
  const newPlayerKey = normalizePlayerKey(newName);
  const oldAccKey = currentAccount.key;
  const newAccKey = normalizeAccountKey(newName);
  if (!newAccKey) return showErr('Ungültiger Spielername.');

  // Prüfen, ob im Raum bereits ein anderer Spieler denselben Namen trägt
  const conflictInRoom = state.players.some(p => normalizePlayerKey(p.name) === newPlayerKey && normalizePlayerKey(p.name) !== oldPlayerKey);
  if (conflictInRoom) return showErr(`Der Name "${newName}" ist im Raum bereits vergeben.`);

  if (!requireAccountSync()) return;
  if (btn) btn.disabled = true;
  try {
    // Der PIN-Hash hängt am Account-Key und muss beim Key-Wechsel neu berechnet werden
    let newPinHash = null;
    if (newAccKey !== oldAccKey) {
      const pin = String(document.getElementById('rename-self-pin')?.value || '').trim();
      if (!(await verifyAccountPin(pin, oldAccKey, currentAccount.pinHash)).valid) return showErr('Bitte deine aktuelle PIN zur Bestätigung eingeben.');
      newPinHash = await hashPinSecure(pin, newAccKey);
    }
    // Falls sich der Account-Key ändert, prüfen ob bereits ein fremder Account existiert
    if (newAccKey !== oldAccKey) {
      const existingRemote = firebaseDb
        ? (await firebaseDb.ref('accounts/' + newAccKey).once('value')).val()
        : (getLocalAccountsMap()[newAccKey] || null);
      const legacyKey = legacyAccountKey(newName);
      const legacy = legacyKey && legacyKey !== newAccKey && legacyKey !== oldAccKey
        ? (firebaseDb ? (await firebaseDb.ref('accounts/' + legacyKey).once('value')).val() : getLocalAccountsMap()[legacyKey])
        : null;
      if (existingRemote || (legacy && normalizePlayerKey(legacy.name) === newPlayerKey)) {
        return showErr(`Der Account "${newName}" ist bereits vergeben.`);
      }
    }

    // Eigenen Spielereintrag im Raum umbenennen
    state.players.forEach(p => {
      if (normalizePlayerKey(p.name) === oldPlayerKey) {
        p.name = newName;
        p.createdBy = newAccKey;
      }
    });

    // Aktuelles Match (Teams & Bank) aktualisieren, falls vorhanden
    const replaceOwn = n => (normalizePlayerKey(n) === oldPlayerKey ? newName : n);
    if (state.currentMatch) {
      state.currentMatch.teamA = (state.currentMatch.teamA || []).map(replaceOwn);
      state.currentMatch.teamB = (state.currentMatch.teamB || []).map(replaceOwn);
      state.currentMatch.bench = (state.currentMatch.bench || []).map(replaceOwn);
    }

    // Gespielte Runden der aktuellen Session, Archiv, All-Time-Korrekturen & Termine konsistent halten
    state.matches.forEach(m => {
      m.teamA = (m.teamA || []).map(replaceOwn);
      m.teamB = (m.teamB || []).map(replaceOwn);
      m.bench = (m.bench || []).map(replaceOwn);
    });
    (state.archive || []).forEach(arch => {
      (arch.matches || []).forEach(m => {
        m.teamA = (m.teamA || []).map(replaceOwn);
        m.teamB = (m.teamB || []).map(replaceOwn);
        m.bench = (m.bench || []).map(replaceOwn);
      });
    });
    if (state.allTimeAdjustments && typeof state.allTimeAdjustments === 'object') {
      if (oldPlayerKey !== newPlayerKey && Object.prototype.hasOwnProperty.call(state.allTimeAdjustments, oldPlayerKey)) {
        const oldAdj = state.allTimeAdjustments[oldPlayerKey];
        const existingNew = state.allTimeAdjustments[newPlayerKey];
        state.allTimeAdjustments[newPlayerKey] = existingNew
          ? {
              name: newName,
              winsDelta: (Number(existingNew.winsDelta) || 0) + (Number(oldAdj.winsDelta) || 0),
              lossesDelta: (Number(existingNew.lossesDelta) || 0) + (Number(oldAdj.lossesDelta) || 0),
              diffDelta: (Number(existingNew.diffDelta) || 0) + (Number(oldAdj.diffDelta) || 0),
              hidden: Boolean(existingNew.hidden || oldAdj.hidden)
            }
          : { ...oldAdj, name: newName };
        delete state.allTimeAdjustments[oldPlayerKey];
      } else if (Object.prototype.hasOwnProperty.call(state.allTimeAdjustments, newPlayerKey)) {
        state.allTimeAdjustments[newPlayerKey].name = newName;
      }
    }
    (state.events || []).forEach(ev => {
      (ev.responses || []).forEach(r => {
        if (!r.isGuest && normalizePlayerKey(r.name) === oldPlayerKey) r.name = newName;
      });
      if (ev.billing) {
        if (normalizePlayerKey(ev.billing.payerName) === oldPlayerKey) ev.billing.payerName = newName;
        if (ev.billing.paid && oldPlayerKey !== newPlayerKey && Object.prototype.hasOwnProperty.call(ev.billing.paid, oldPlayerKey)) {
          ev.billing.paid[newPlayerKey] = ev.billing.paid[oldPlayerKey];
          delete ev.billing.paid[oldPlayerKey];
        }
      }
    });

    // PayPal-Mapping im Raum migrieren
    if (oldPlayerKey !== newPlayerKey) {
      const roomHandle = state.paypalHandles[oldPlayerKey] || currentAccount.paypalHandle || '';
      if (roomHandle) state.paypalHandles[newPlayerKey] = roomHandle;
      delete state.paypalHandles[oldPlayerKey];
    }

    if (newAccKey !== oldAccKey && accountRef) { try { accountRef.off(); } catch (_) {} accountRef = null; }
    if (oldPlayerKey !== newPlayerKey) {
      accountAvatarCache.delete(oldPlayerKey);
      publicPayPalCache.delete(oldPlayerKey);
      publicProfileMetaCache.delete(oldPlayerKey);
    }

    // Aktuellen Account aktualisieren & synchronisieren
    currentAccount.key = newAccKey;
    currentAccount.name = newName;
    if (newPinHash) currentAccount.pinHash = newPinHash;
    persistAccountToCloud();
    // Alte Knoten erst nach dem Anlegen der neuen entfernen
    if (newAccKey !== oldAccKey) {
      const localMap = getLocalAccountsMap();
      delete localMap[oldAccKey];
      try { localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(localMap)); } catch (_) {}
      if (firebaseDb) {
        firebaseDb.ref('accounts/' + oldAccKey).remove();
        firebaseDb.ref('publicProfiles/' + oldAccKey).remove();
      }
    }
    subscribeToAccountCloud(newAccKey);

    saveState(['players', 'currentMatch', 'matches', 'archive', 'allTimeAdjustments', 'events', 'paypalHandles']);
    closeRenameOwnPlayerModal();
    renderAll();
    showToast(`Dein Name wurde zu "${newName}" geändert ✓`);
  } catch (_) {
    showErr('Name konnte nicht gespeichert werden.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openPlayersSheet() { if(!requireLoggedIn())return; renderPlayers(); openModalAnimated('players-sheet-modal'); }
function closePlayersSheet() { closeModalAnimated('players-sheet-modal'); }

/* =========================================================================
 * FAIR-PAIRING & MATCH-LOGIK (MIX + VOLLSTÄNDIGER BEST OF 3 MODUS)
 * ========================================================================= */
function seededShuffle(arr, seed) { const c=[...arr]; let s=(Number(seed)||1)*9301+49297; for(let i=c.length-1;i>0;i--){s=(s*9301+49297)%233280;const j=Math.floor((s/233280)*(i+1));[c[i],c[j]]=[c[j],c[i]];} return c; }
const pairKey = (a,b) => { const ka=normalizePlayerKey(a),kb=normalizePlayerKey(b); return ka<kb?`${ka}|${kb}`:`${kb}|${ka}`; };

function buildFairPairing(names, matches, seed=0) {
  if (!names || names.length < 4) return null;

  // Eindeutige aktive Spielerliste aufbauen
  const uniquePlayers = [];
  const seenKeys = new Set();
  names.forEach(raw => {
    const clean = String(raw || '').trim();
    const k = normalizePlayerKey(clean);
    if (clean && k && !seenKeys.has(k)) {
      seenKeys.add(k);
      uniquePlayers.push({ name: clean, key: k });
    }
  });
  const N = uniquePlayers.length;
  if (N < 4) return null;

  const hist = (matches || []).filter(Boolean);
  const M = hist.length;
  const partner = new Map();
  const opp = new Map();

  // Runden-Metadaten + Partner-/Gegner-Matrix erfassen
  const roundField = [];
  const roundBench = [];
  const hasExplicitBench = [];
  const firstSeen = new Map();
  uniquePlayers.forEach(p => firstSeen.set(p.key, -1));

  hist.forEach((m, r) => {
    const tA = (m.teamA || []).filter(Boolean);
    const tB = (m.teamB || []).filter(Boolean);
    const fSet = new Set([...tA, ...tB].map(normalizePlayerKey).filter(Boolean));
    const bSet = new Set((m.bench || []).map(normalizePlayerKey).filter(k => k && !fSet.has(k)));
    roundField.push(fSet);
    roundBench.push(bSet);
    hasExplicitBench.push(bSet.size > 0);

    uniquePlayers.forEach(p => {
      if (firstSeen.get(p.key) === -1 && (fSet.has(p.key) || bSet.has(p.key))) {
        firstSeen.set(p.key, r);
      }
    });

    if (tA.length === 2) {
      const pk = pairKey(tA[0], tA[1]);
      partner.set(pk, (partner.get(pk) || 0) + 1);
    }
    if (tB.length === 2) {
      const pk = pairKey(tB[0], tB[1]);
      partner.set(pk, (partner.get(pk) || 0) + 1);
    }
    tA.forEach(a => tB.forEach(b => {
      const ok = pairKey(a, b);
      opp.set(ok, (opp.get(ok) || 0) + 1);
    }));
  });

  // Maximale reguläre Anfangs-Wartezeit auf der Bank bei N Spielern (z. B. 1 bei 5–8 Spielern, 2 bei 9–12)
  const maxInitialWait = N > 4 ? Math.max(1, Math.ceil((N - 4) / 4)) : 0;

  // Status pro Spieler & Runde rekonstruieren ('play' | 'bench' | 'absent'),
  // funktioniert auch zuverlässig, wenn ältere / Retro-Runden kein explizites bench-Array gespeichert haben
  const statusByRound = new Map();
  uniquePlayers.forEach(p => {
    const k = p.key;
    const fs = firstSeen.get(k);
    let hadExplicitAbsenceBeforeFs = false;
    if (fs > 0) {
      for (let r = 0; r < fs; r++) {
        if (hasExplicitBench[r] && !roundField[r].has(k) && !roundBench[r].has(k)) {
          hadExplicitAbsenceBeforeFs = true;
          break;
        }
      }
    } else if (fs === -1) {
      for (let r = 0; r < M; r++) {
        if (hasExplicitBench[r] && !roundField[r].has(k) && !roundBench[r].has(k)) {
          hadExplicitAbsenceBeforeFs = true;
          break;
        }
      }
    }

    const arr = new Array(M);
    let currentlyPresent = false;
    if (fs !== -1 && fs <= maxInitialWait && !hadExplicitAbsenceBeforeFs) {
      currentlyPresent = true;
    } else if (fs === -1 && N > 4 && M > 0 && M <= maxInitialWait && !hadExplicitAbsenceBeforeFs) {
      currentlyPresent = true;
    }

    for (let r = 0; r < M; r++) {
      if (roundField[r].has(k)) {
        arr[r] = 'play';
        currentlyPresent = true;
      } else if (roundBench[r].has(k)) {
        arr[r] = 'bench';
        currentlyPresent = true;
      } else if (hasExplicitBench[r]) {
        arr[r] = 'absent';
        currentlyPresent = false;
      } else {
        // Runde ohne gespeichertes bench-Array:
        // War der Spieler bereits aktiv im Pool (und gab es nicht >=2 reine 4er-Runden ohne ihn), zählt es als Bank-Pause
        arr[r] = currentlyPresent ? 'bench' : 'absent';
      }
    }
    statusByRound.set(k, arr);
  });

  // Spezialfall ohne bench-Array: Falls genau 4 Stammspieler mehrere Runden am Stück allein gespielt haben
  // und jemand danach längere Zeit (> maxInitialWait + 1 Runden) nie auf dem Feld stand, war er zwischendurch pausiert/abwesend
  if (N > 4 && M > maxInitialWait + 1) {
    uniquePlayers.forEach(p => {
      const arr = statusByRound.get(p.key);
      let run = 0;
      for (let r = 0; r < M; r++) {
        if (arr[r] === 'bench' && !hasExplicitBench[r]) {
          run++;
        } else {
          if (run > maxInitialWait) {
            for (let j = r - run; j < r; j++) arr[j] = 'absent';
          }
          run = 0;
        }
      }
      if (run > maxInitialWait) {
        for (let j = M - run; j < M; j++) arr[j] = 'absent';
      }
    });
  }

  // Chronologische Fairness-Metriken berechnen (inkl. fairem Baseline-Ausgleich für Spätkommer / Wiedereinsteiger)
  const stats = new Map();
  uniquePlayers.forEach(p => {
    stats.set(p.key, {
      name: p.name,
      key: p.key,
      effPlayed: 0,
      benchStreak: 0,
      playStreak: 0,
      roundsSinceLastBench: 0,
      hasEverBenched: false
    });
  });

  for (let r = 0; r < M; r++) {
    if (r > 0) {
      let minPrevActiveEff = Infinity;
      uniquePlayers.forEach(p => {
        const prevSt = statusByRound.get(p.key)[r - 1];
        if (prevSt === 'play' || prevSt === 'bench') {
          minPrevActiveEff = Math.min(minPrevActiveEff, stats.get(p.key).effPlayed);
        }
      });
      if (Number.isFinite(minPrevActiveEff)) {
        uniquePlayers.forEach(p => {
          const prevSt = statusByRound.get(p.key)[r - 1];
          const curSt = statusByRound.get(p.key)[r];
          if (prevSt === 'absent' && (curSt === 'play' || curSt === 'bench')) {
            const st = stats.get(p.key);
            st.effPlayed = Math.max(st.effPlayed, minPrevActiveEff);
            st.benchStreak = 0;
            st.playStreak = 0;
            st.roundsSinceLastBench = 0;
          }
        });
      }
    }

    uniquePlayers.forEach(p => {
      const curSt = statusByRound.get(p.key)[r];
      const st = stats.get(p.key);
      if (curSt === 'play') {
        st.effPlayed += 1;
        st.playStreak += 1;
        st.benchStreak = 0;
        st.roundsSinceLastBench += 1;
      } else if (curSt === 'bench') {
        st.benchStreak += 1;
        st.playStreak = 0;
        st.roundsSinceLastBench = 0;
        st.hasEverBenched = true;
      }
    });
  }

  // Falls ein aktuell aktiver Spieler in der letzten gespielten Runde 'absent' war (gerade neu hinzugekommen / reaktiviert),
  // heben wir sein Start-Niveau auf das aktuelle Minimum der anwesenden Gruppe an (verhindert 4er-Aufhol-Streaks!)
  if (M > 0) {
    let minPresentEff = Infinity;
    uniquePlayers.forEach(p => {
      const lastSt = statusByRound.get(p.key)[M - 1];
      if (lastSt === 'play' || lastSt === 'bench') {
        minPresentEff = Math.min(minPresentEff, stats.get(p.key).effPlayed);
      }
    });
    if (Number.isFinite(minPresentEff)) {
      uniquePlayers.forEach(p => {
        const lastSt = statusByRound.get(p.key)[M - 1];
        if (lastSt === 'absent') {
          const st = stats.get(p.key);
          st.effPlayed = Math.max(st.effPlayed, minPresentEff);
          st.benchStreak = 0;
          st.playStreak = 0;
          st.roundsSinceLastBench = 0;
        }
      });
    }
  }

  // Priorität-1-Schlüssel pro Spieler:
  // 1) mustPlayTier: Wer letzte Runde auf der Bank saß (benchStreak >= 1), MUSS zwingend spielen (-benchStreak < 0)
  //    Ausnahme nur, falls jemand bereits >= minEff + 1 Spiele Vorsprung hätte (hält Max-Diff strikt <= 1).
  // 2) effPlayed: Niedrigere effektive Spielanzahl zuerst (garantiert Max-Diff <= 1).
  // 3) cooldownScore: Wer am kürzesten seit seiner letzten Pause gespielt hat, bleibt drin;
  //    wer am längsten NICHT pausiert hat (oder noch nie pausiert hat: +0.5), pausiert als Nächstes.
  const globalMinEff = Math.min(...uniquePlayers.map(p => stats.get(p.key).effPlayed));
  uniquePlayers.forEach(p => {
    const st = stats.get(p.key);
    const canForceFromBench = st.benchStreak > 0 && st.effPlayed <= globalMinEff;
    st.mustPlayTier = canForceFromBench ? -st.benchStreak : 0;
    // Wenn alle denselben effPlayed-Stand haben (z. B. nach vollem Zyklus bei 6 Spielern: alle 2 Spiele),
    // ist st.effPlayed === globalMinEff -> jeder Aussetzer der Vorrunde hat mustPlayTier = -1 und spielt zwingend!
    st.cooldownScore = st.roundsSinceLastBench + (!st.hasEverBenched && st.effPlayed > 0 ? 0.5 : 0);
  });

  const comparePrio1 = (a, b) => {
    if (a.mustPlayTier !== b.mustPlayTier) return a.mustPlayTier - b.mustPlayTier;
    if (a.effPlayed !== b.effPlayed) return a.effPlayed - b.effPlayed;
    if (a.cooldownScore !== b.cooldownScore) return a.cooldownScore - b.cooldownScore;
    return a.playStreak - b.playStreak;
  };

  const shuffled = seededShuffle(uniquePlayers, (Number(seed) || 0) * 31 + M * 17 + 7)
    .map(p => stats.get(p.key))
    .sort(comparePrio1);

  const cutoff = shuffled[3];
  const lockedIn = [];
  const tiedPool = [];
  shuffled.forEach(st => {
    const cmp = comparePrio1(st, cutoff);
    if (cmp < 0) lockedIn.push(st);
    else if (cmp === 0) tiedPool.push(st);
  });

  // Bei sehr großen Gruppen (>12) den Gleichstands-Pool auf 10 begrenzen, damit die Kombinatorik < 0.2ms bleibt
  const need = 4 - lockedIn.length;
  const boundedTied = tiedPool.length > 10 ? tiedPool.slice(0, Math.max(need, 10)) : tiedPool;

  // Alle nach Priorität 1 exakt gleich fairen 4er-Auswahlen erzeugen
  const candidateQuartets = [];
  const pickCombos = (startIdx, chosen) => {
    if (chosen.length === need) {
      candidateQuartets.push([...lockedIn, ...chosen]);
      return;
    }
    const remainingNeeded = need - chosen.length;
    for (let i = startIdx; i <= boundedTied.length - remainingNeeded; i++) {
      chosen.push(boundedTied[i]);
      pickCombos(i + 1, chosen);
      chosen.pop();
    }
  };
  pickCombos(0, []);

  // Priorität 2 (Partner-Matrix: Jeder MIT jedem) & Priorität 3 (Gegner-Matrix: Jeder GEGEN jeden)
  const compareCostVec = (v1, v2) => {
    for (let i = 0; i < v1.length; i++) {
      if (v1[i] !== v2[i]) return v1[i] - v2[i];
    }
    return 0;
  };

  let bestVec = null;
  let bestSolutions = [];

  candidateQuartets.forEach(quartet => {
    const ch = quartet.map(x => x.name);
    const splits = [
      [[ch[0], ch[1]], [ch[2], ch[3]]],
      [[ch[0], ch[2]], [ch[1], ch[3]]],
      [[ch[0], ch[3]], [ch[1], ch[2]]]
    ];
    splits.forEach(([tA, tB]) => {
      const pA = partner.get(pairKey(tA[0], tA[1])) || 0;
      const pB = partner.get(pairKey(tB[0], tB[1])) || 0;
      const partnerMax = Math.max(pA, pB);
      const partnerSq = pA * pA + pB * pB;
      const partnerSum = pA + pB;

      const o1 = opp.get(pairKey(tA[0], tB[0])) || 0;
      const o2 = opp.get(pairKey(tA[0], tB[1])) || 0;
      const o3 = opp.get(pairKey(tA[1], tB[0])) || 0;
      const o4 = opp.get(pairKey(tA[1], tB[1])) || 0;
      const oppMax = Math.max(o1, o2, o3, o4);
      const oppSq = o1 * o1 + o2 * o2 + o3 * o3 + o4 * o4;
      const oppSum = o1 + o2 + o3 + o4;

      // Lexikografischer Kostenvektor: Prio 2 (Partner) strikt vor Prio 3 (Gegner)
      const vec = [partnerMax, partnerSq, partnerSum, oppMax, oppSq, oppSum];
      if (!bestVec) {
        bestVec = vec;
        bestSolutions = [{ teamA: tA, teamB: tB }];
      } else {
        const cmp = compareCostVec(vec, bestVec);
        if (cmp < 0) {
          bestVec = vec;
          bestSolutions = [{ teamA: tA, teamB: tB }];
        } else if (cmp === 0) {
          bestSolutions.push({ teamA: tA, teamB: tB });
        }
      }
    });
  });

  const pickIdx = Math.abs((Number(seed) || 0) * 13 + M * 7) % bestSolutions.length;
  const chosen = bestSolutions[pickIdx];
  const swapSides = (Math.abs(Number(seed) || 0) % 2) === 1;
  const finalTeamA = swapSides ? chosen.teamB : chosen.teamA;
  const finalTeamB = swapSides ? chosen.teamA : chosen.teamB;
  const playingKeys = new Set([...finalTeamA, ...finalTeamB].map(normalizePlayerKey));
  const benchNames = uniquePlayers.filter(p => !playingKeys.has(p.key)).map(p => p.name);

  return { teamA: finalTeamA, teamB: finalTeamB, bench: benchNames };
}

function countCompletedSeries() {
  const ids = new Set(state.matches.map(m => m.seriesId).filter(Boolean));
  return ids.size;
}

function getSeriesAwareMatchesForFairness(matches) {
  if (state.gameMode !== 'bo3') return matches || [];
  const seen = new Set();
  const res = [];
  (matches || []).forEach(m => {
    if (!m) return;
    if (m.seriesId) {
      if (seen.has(m.seriesId)) return;
      seen.add(m.seriesId);
    }
    res.push(m);
  });
  return res;
}

function getNextPreviewPairing() {
  const act = state.players.filter(p => p.active).map(p => p.name);
  if (act.length < 4 || !state.currentMatch) return null;
  const historyWithCurrent = getSeriesAwareMatchesForFairness([...state.matches, state.currentMatch]);
  return buildFairPairing(act, historyWithCurrent, state.previewSeed + 1);
}

function ensureCurrentMatch(allowCreate=false, forcedPairing=null) {
  const names = state.players.filter(p=>p.active).map(p=>p.name);
  if (names.length < 4) { if (state.currentMatch?.status==='ready') state.currentMatch=null; return; }
  if (state.currentMatch) return;
  if (!allowCreate) return;
  let p = null;
  if (forcedPairing && forcedPairing.teamA?.length === 2 && forcedPairing.teamB?.length === 2) {
    const activeKeys = new Set(names.map(normalizePlayerKey));
    const used = [...forcedPairing.teamA, ...forcedPairing.teamB];
    const usedKeys = new Set(used.map(normalizePlayerKey));
    if (usedKeys.size === 4 && used.every(n => activeKeys.has(normalizePlayerKey(n)))) {
      p = {
        teamA: [...forcedPairing.teamA],
        teamB: [...forcedPairing.teamB],
        bench: names.filter(n => !usedKeys.has(normalizePlayerKey(n)))
      };
    }
  }
  if (!p) {
    const fairnessHistory = getSeriesAwareMatchesForFairness(state.matches);
    p = buildFairPairing(names, fairnessHistory, state.previewSeed);
  }
  if (!p) return;
  state.currentMatch = {
    round: state.matches.length + 1,
    teamA: p.teamA, teamB: p.teamB,
    scoreA: 0, scoreB: 0,
    bench: p.bench,
    historyStack: [],
    status: 'ready',
    timer: { running: false, startedAt: 0, elapsedMs: 0 },
    firstServer: 'A',
    seriesId: generateId('ser'),
    seriesNumber: countCompletedSeries() + 1,
    setNumber: 1,
    setsA: 0,
    setsB: 0
  };
}

function handleStartSession() {
  if (!requireLoggedIn()) return;
  if (state.players.filter(p=>p.active).length < 4) return showToast('Mindestens 4 aktive Spieler nötig.');
  const fresh = !state.currentMatch;
  const startedAt = getNow();
  const goLive = cm => {
    if (cm.status !== 'ready') return false;
    cm.status='live';
    cm.timer={running:true,startedAt,elapsedMs:0};
  };
  standingsViewMode = 'session';
  if (fresh) {
    state.previewSeed++; ensureCurrentMatch(true);
    const next = state.currentMatch; if (!next) return;
    goLive(next);
    saveState('previewSeed');
    if (isLiveSync()) roomRef.child('currentMatch').transaction(raw => raw ? undefined : next).catch(handleWriteError);
    else saveState('currentMatch');
  } else mutateMatch(goLive);
  runViewTransition(() => switchTab('match', { fromSwipe: true }));
  if (fresh) showToast('Session gestartet!');
}

function reshuffleCurrentReadyMatch() {
  if(!requireLoggedIn()||state.currentMatch?.status!=='ready')return;
  if (state.gameMode === 'bo3' && ((state.currentMatch.setsA || 0) > 0 || (state.currentMatch.setsB || 0) > 0)) {
    return showToast('Teams können mitten in einer Best-of-3-Serie nicht gemischt werden.');
  }
  state.previewSeed++; state.currentMatch=null; ensureCurrentMatch(true);
  const next = state.currentMatch;
  saveState('previewSeed'); publishReadyMatch(next); renderMatch(); renderRotation();
}

function reshuffleNextPreview() {
  if(!requireLoggedIn())return;
  state.previewSeed++;
  saveState('previewSeed');
  renderRotation();
}

const getElapsed = cm => !cm?.timer ? 0 : (Number(cm.timer.elapsedMs)||0) + (cm.timer.running && cm.timer.startedAt ? Math.max(0,getNow()-cm.timer.startedAt) : 0);

function startTimerTick() {
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const el = document.getElementById('live-timer');
    if (el && state.currentMatch?.timer?.running) el.textContent = formatTimer(getElapsed(state.currentMatch));
  }, 500);
}

const isSetFinished = (a,b) => (a>=11||b>=11) && Math.abs(a-b)>=2;

function getMatchPointStatus(cm) {
  if (!cm || cm.status === 'finished') return null;
  const a = cm.scoreA, b = cm.scoreB;
  const isBo3 = state.gameMode === 'bo3';
  if (a >= 10 && a - b >= 1) {
    const isMatchBall = !isBo3 || (cm.setsA || 0) >= 1;
    return { team: 'A', html: `${isMatchBall ? IOS_ICONS.flame + ' Matchball' : IOS_ICONS.bolt + ' Satzball'} Team A` };
  }
  if (b >= 10 && b - a >= 1) {
    const isMatchBall = !isBo3 || (cm.setsB || 0) >= 1;
    return { team: 'B', html: `${isMatchBall ? IOS_ICONS.flame + ' Matchball' : IOS_ICONS.bolt + ' Satzball'} Team B` };
  }
  if (a >= 10 && b >= 10 && a === b) {
    return { team: 'tie', html: `${IOS_ICONS.bolt} Verlängerung` };
  }
  return null;
}

function toggleFirstServer() {
  if(!requireLoggedIn()||!state.currentMatch||state.currentMatch.status==='finished')return;
  const wanted=state.currentMatch.firstServer==='B'?'A':'B';
  mutateMatch(cm=>{ if(cm.status==='finished')return false; cm.firstServer=wanted; });
}

function startCurrentMatch() {
  if(!requireLoggedIn())return;
  if(!state.currentMatch){ ensureCurrentMatch(true); if(!state.currentMatch)return; publishReadyMatch(state.currentMatch); }
  const now=getNow();
  mutateMatch(cm=>{
    if(cm.status!=='ready')return false;
    cm.status='live';
    cm.timer={running:true,startedAt:now,elapsedMs:getElapsed(cm)};
  });
}

function toggleMatchTimerPause() {
  if(!requireLoggedIn()||state.currentMatch?.status!=='live')return;
  const run=!state.currentMatch.timer.running, now=getNow();
  mutateMatch(cm=>{
    if(cm.status!=='live'||cm.timer.running===run)return false;
    cm.timer=run?{...cm.timer,running:true,startedAt:now}:{running:false,startedAt:0,elapsedMs:getElapsed(cm)};
  });
}

function addPoint(team, fromNativeSwitch = false) {
  if(!requireLoggedIn()||!state.currentMatch||state.currentMatch.status==='finished')return;
  const now=getNow();
  let finishedNow=false, duplicate=false;
  mutateMatch(cm=>{
    finishedNow=false; duplicate=false;
    if(cm.status==='finished')return false;
    const last=cm.lastPoint;
    if(last && last.team===team && last.by!==DEVICE_ID && Math.abs(now-last.at)<DOUBLE_COUNT_MS){ duplicate=true; return false; }
    if(cm.status==='ready'){cm.status='live';cm.timer={running:true,startedAt:now,elapsedMs:0};}
    if(team==='A')cm.scoreA++;else cm.scoreB++;
    cm.historyStack.push(team);
    cm.lastPoint={team,by:DEVICE_ID,at:now};
    finishedNow=isSetFinished(cm.scoreA,cm.scoreB);
    if(finishedNow){cm.status='finished';cm.timer={running:false,startedAt:0,elapsedMs:getElapsed(cm)};}
  });
  if(duplicate) return showToast('Punkt wurde gerade schon auf einem anderen Gerät gezählt.');
  triggerHaptic(finishedNow ? 'win' : 'point', fromNativeSwitch);
  triggerElementClassAnim(document.getElementById(team==='A'?'ball-btn-a':'ball-btn-b'), 'is-ball-bouncing');
}

function undoLastPoint() {
  if(!requireLoggedIn()||!state.currentMatch?.historyStack?.length)return;
  // Nur zurücknehmen, was man selbst sieht: hat inzwischen jemand anderes geändert, passiert nichts
  const seen=state.currentMatch.historyStack.length, now=getNow();
  mutateMatch(cm=>{
    if(cm.historyStack.length!==seen)return false;
    const last=cm.historyStack.pop();
    if(last==='A'&&cm.scoreA>0)cm.scoreA--; if(last==='B'&&cm.scoreB>0)cm.scoreB--;
    cm.lastPoint=null;
    if(cm.status==='finished'&&!isSetFinished(cm.scoreA,cm.scoreB)){
      cm.status='live';
      cm.timer={running:true,startedAt:now,elapsedMs:getElapsed(cm)};
    }
  });
  triggerHaptic('undo', false);
}

function completeRoundAndStartNext(finalScore) {
  if(!requireLoggedIn()||!state.currentMatch)return;
  const key = matchKey(state.currentMatch);
  const preview = finalScore || state.currentMatch;
  if(preview.scoreA===preview.scoreB) return showToast('Unentschieden nicht möglich.');
  let message = '';
  mutateRoom(['matches', 'currentMatch', 'previewSeed'], () => {
    const cm = state.currentMatch;
    // Schon auf einem anderen Gerät abgeschlossen oder zurückgenommen
    if (matchKey(cm) !== key) return false;
    if (finalScore) {
      cm.scoreA = finalScore.scoreA; cm.scoreB = finalScore.scoreB;
      cm.timer = { running: false, startedAt: 0, elapsedMs: getElapsed(cm) };
    } else if (cm.status !== 'finished') return false;

    const isBo3 = state.gameMode === 'bo3';
    const setNum = cm.setNumber || 1;
    const wonA = cm.scoreA > cm.scoreB;
    const nextSetsA = (cm.setsA || 0) + (wonA ? 1 : 0);
    const nextSetsB = (cm.setsB || 0) + (wonA ? 0 : 1);
    const seriesOpen = isBo3 && nextSetsA < 2 && nextSetsB < 2;
    const plannedNext = seriesOpen ? null : getNextPreviewPairing();

    state.matches.push({
      id: `m_${cm.seriesId}_${setNum}`,
      round: cm.round || state.matches.length + 1,
      teamA: [...cm.teamA], teamB: [...cm.teamB],
      scoreA: cm.scoreA, scoreB: cm.scoreB,
      bench: [...(cm.bench || [])],
      durationMs: getElapsed(cm),
      timestamp: Date.now(),
      mode: state.gameMode,
      seriesId: cm.seriesId,
      setNumber: isBo3 ? setNum : 1,
      createdBy: currentAccount.key
    });

    if (seriesOpen) {
      state.currentMatch = {
        ...cm,
        round: state.matches.length + 1,
        scoreA: 0, scoreB: 0, historyStack: [], status: 'ready',
        timer: { running: false, startedAt: 0, elapsedMs: 0 },
        firstServer: cm.firstServer === 'A' ? 'B' : 'A',
        setNumber: setNum + 1, setsA: nextSetsA, setsB: nextSetsB
      };
      message = `Satz ${setNum} gespeichert (${nextSetsA}:${nextSetsB}) – Satz ${setNum + 1} bereit!`;
    } else {
      state.previewSeed++;
      state.currentMatch = null;
      ensureCurrentMatch(true, plannedNext);
      message = isBo3
        ? `Serie ${nextSetsA}:${nextSetsB} an ${(nextSetsA > nextSetsB ? cm.teamA : cm.teamB).join(' & ')}! Neue Teams bereit.`
        : `Runde ${cm.round} gespeichert!`;
    }
  }, () => showToast(message));
}

let lastRenderedMatchScore = { key: null, scoreA: null, scoreB: null };

function renderMatch() {
  const act=state.players.filter(p=>p.active), cm=state.currentMatch, show=Boolean(cm && act.length>=4);
  document.getElementById('match-lobby-view').classList.toggle('hidden', show);
  document.getElementById('match-live-view').classList.toggle('hidden', !show);
  if(!show){
    lastRenderedMatchScore = { key: null, scoreA: null, scoreB: null };
    return;
  }

  const isBo3 = state.gameMode === 'bo3';
  document.getElementById('live-round-title').textContent = isBo3
    ? `SERIE ${cm.seriesNumber || 1}`
    : `RUNDE ${cm.round || 1}`;

  const bo3Pill = document.getElementById('bo3-sets-pill');
  if (bo3Pill) {
    bo3Pill.classList.toggle('hidden', !isBo3);
    if (isBo3) bo3Pill.textContent = `Satz ${cm.setNumber || 1}/3 · ${cm.setsA || 0}:${cm.setsB || 0}`;
  }

  const bo3PrevSetsEl = document.getElementById('bo3-prev-sets');
  if (bo3PrevSetsEl) {
    const prevSets = (isBo3 && cm.seriesId)
      ? state.matches
          .filter(m => m && m.seriesId === cm.seriesId)
          .sort((a, b) => (a.setNumber || 1) - (b.setNumber || 1))
      : [];
    if (prevSets.length > 0) {
      const curKeyA = cm.teamA?.length === 2 ? pairKey(cm.teamA[0], cm.teamA[1]) : '';
      bo3PrevSetsEl.innerHTML = prevSets.map((s, idx) => {
        const sameTeamOrder = !curKeyA || (s.teamA?.length === 2 && pairKey(s.teamA[0], s.teamA[1]) === curKeyA);
        const sA = sameTeamOrder ? s.scoreA : s.scoreB;
        const sB = sameTeamOrder ? s.scoreB : s.scoreA;
        const setIdx = s.setNumber || (idx + 1);
        return `<span class="bo3-set-chip tabular-nums">Satz ${setIdx}: ${sA}–${sB}</span>`;
      }).join('');
      bo3PrevSetsEl.classList.remove('hidden');
    } else {
      bo3PrevSetsEl.innerHTML = '';
      bo3PrevSetsEl.classList.add('hidden');
    }
  }

  const mp = getMatchPointStatus(cm);
  const mpPill = document.getElementById('matchball-pill');
  const mpText = document.getElementById('matchball-text');
  if (mpPill && mpText) {
    if (mp) {
      mpPill.classList.remove('hidden');
      mpText.innerHTML = mp.html;
      mpPill.className = mp.team === 'tie'
        ? 'mt-2 lg-badge px-3 py-0.5 rounded-full text-[11px] font-medium'
        : 'mt-2 lg-pill-success px-3 py-0.5 rounded-full text-[11px] font-medium';
    } else {
      mpPill.classList.add('hidden');
    }
  }

  const scoreElA = document.getElementById('score-a');
  const scoreElB = document.getElementById('score-b');
  const matchScoreKey = `${currentRoom}:${cm.seriesId || ''}:${cm.round || 1}:${cm.setNumber || 1}`;
  const isSameScoreboardMatch = lastRenderedMatchScore.key === matchScoreKey;
  const scoreChangedA = isSameScoreboardMatch && lastRenderedMatchScore.scoreA !== null && lastRenderedMatchScore.scoreA !== cm.scoreA;
  const scoreChangedB = isSameScoreboardMatch && lastRenderedMatchScore.scoreB !== null && lastRenderedMatchScore.scoreB !== cm.scoreB;
  lastRenderedMatchScore = { key: matchScoreKey, scoreA: cm.scoreA, scoreB: cm.scoreB };

  if (scoreElA) {
    scoreElA.textContent = cm.scoreA;
    if (scoreChangedA) triggerElementClassAnim(scoreElA, 'is-score-popping');
  }
  if (scoreElB) {
    scoreElB.textContent = cm.scoreB;
    if (scoreChangedB) triggerElementClassAnim(scoreElB, 'is-score-popping');
  }
  const timerEl = document.getElementById('live-timer');
  if (timerEl) {
    timerEl.textContent=formatTimer(getElapsed(cm));
    timerEl.classList.toggle('lg-text-success', cm.status === 'live');
  }
  document.getElementById('team-a-names').textContent=cm.teamA.join(' & ');
  document.getElementById('team-b-names').textContent=cm.teamB.join(' & ');

  const fin=cm.status==='finished', live=cm.status==='live', ready=cm.status==='ready';
  const ballBtnA = document.getElementById('ball-btn-a');
  const ballBtnB = document.getElementById('ball-btn-b');
  const swA = document.getElementById('ball-switch-a');
  const swB = document.getElementById('ball-switch-b');
  ballBtnA?.classList.toggle('is-disabled', fin);
  ballBtnB?.classList.toggle('is-disabled', fin);
  if (swA) {
    swA.disabled = fin;
    if (hapticsEnabled && !swA.hasAttribute('switch')) swA.setAttribute('switch', '');
    else if (!hapticsEnabled && swA.hasAttribute('switch')) swA.removeAttribute('switch');
  }
  if (swB) {
    swB.disabled = fin;
    if (hapticsEnabled && !swB.hasAttribute('switch')) swB.setAttribute('switch', '');
    else if (!hapticsEnabled && swB.hasAttribute('switch')) swB.removeAttribute('switch');
  }
  document.getElementById('pause-timer-icon').innerHTML=cm.timer?.running ? IOS_ICONS.pause : IOS_ICONS.play;

  const srv=((Math.floor((cm.scoreA+cm.scoreB)/2)%2===0)?cm.firstServer:(cm.firstServer==='A'?'B':'A'));
  document.getElementById('serve-badge-a').classList.toggle('hidden',fin||srv!=='A');
  document.getElementById('serve-badge-b').classList.toggle('hidden',fin||srv!=='B');
  document.getElementById('trophy-a').classList.toggle('hidden',!(fin&&cm.scoreA>cm.scoreB));
  document.getElementById('trophy-b').classList.toggle('hidden',!(fin&&cm.scoreB>cm.scoreA));

  document.getElementById('controls-ready').classList.toggle('hidden',!ready);
  document.getElementById('controls-live').classList.toggle('hidden',!live);
  document.getElementById('controls-finished').classList.toggle('hidden',!fin);
  document.getElementById('undo-btn-live').disabled=!cm.historyStack?.length;

  const midBo3 = isBo3 && ((cm.setsA || 0) > 0 || (cm.setsB || 0) > 0);
  const startBtn = document.getElementById('start-current-match-btn');
  if (startBtn) startBtn.textContent = isBo3 ? `Satz ${cm.setNumber || 1} starten` : 'Match starten';
  const reshuffleBtn = document.getElementById('reshuffle-ready-btn');
  if (reshuffleBtn) reshuffleBtn.disabled = midBo3;

  const completeBtn = document.getElementById('complete-round-btn');
  if (completeBtn && fin) {
    if (isBo3) {
      const wonA = cm.scoreA > cm.scoreB;
      const nextA = (cm.setsA || 0) + (wonA ? 1 : 0);
      const nextB = (cm.setsB || 0) + (wonA ? 0 : 1);
      completeBtn.textContent = (nextA < 2 && nextB < 2)
        ? `Satz ${cm.setNumber || 1} speichern & Satz ${(cm.setNumber || 1) + 1}`
        : `Serie (${nextA}:${nextB}) abschließen & Nächste Teams`;
    } else {
      completeBtn.textContent = 'Runde abschließen & Nächste';
    }
  }

  const bb=document.getElementById('card-bench-bar'); bb.classList.toggle('hidden',!cm.bench?.length);
  if(cm.bench?.length)document.getElementById('bench-bar-text').textContent=`Pause: ${cm.bench.join(', ')}`;
}

/* =========================================================================
 * SCHNELL-ERGEBNIS, HISTORIE & MATCH-BEARBEITUNG
 * ========================================================================= */
function openQuickScoreModal(){
  if(!requireLoggedIn()||!state.currentMatch)return;
  const cm=state.currentMatch;
  const label = state.gameMode === 'bo3' ? `SATZ ${cm.setNumber || 1} ERGEBNIS` : `RUNDE ${cm.round} ERGEBNIS`;
  document.getElementById('qs-modal-title').textContent=label;
  document.getElementById('qs-team-a-names').textContent=cm.teamA.join(' & ');
  document.getElementById('qs-team-b-names').textContent=cm.teamB.join(' & ');
  document.getElementById('qs-input-a').value=cm.scoreA;
  document.getElementById('qs-input-b').value=cm.scoreB;
  updateQuickScoreSaveBtn();
  openModalAnimated('quick-score-modal');
}
function closeQuickScoreModal(){closeModalAnimated('quick-score-modal');}
function setQuickScoreValue(t,v){triggerHaptic('point',false);document.getElementById(t==='A'?'qs-input-a':'qs-input-b').value=v;updateQuickScoreSaveBtn();}
function adjustQuickScore(t,d){triggerHaptic('point',false);const el=document.getElementById(t==='A'?'qs-input-a':'qs-input-b');el.value=Math.max(0,Math.min(99,(parseInt(el.value,10)||0)+d));updateQuickScoreSaveBtn();}
function updateQuickScoreSaveBtn(){const a=parseInt(document.getElementById('qs-input-a').value,10)||0,b=parseInt(document.getElementById('qs-input-b').value,10)||0;document.getElementById('qs-save-btn').disabled=a===b||(a===0&&b===0);}
function saveQuickScore(){
  const cm=state.currentMatch,a=parseInt(document.getElementById('qs-input-a').value,10)||0,b=parseInt(document.getElementById('qs-input-b').value,10)||0;
  if(!cm||a===b||!confirmScore(a,b))return;
  closeQuickScoreModal();
  completeRoundAndStartNext({scoreA:a,scoreB:b});
}

function togglePlayedRoundsAccordion(){
  playedRoundsExpanded=!playedRoundsExpanded;
  runViewTransition(() => {
    document.getElementById('rotation-history-container').classList.toggle('hidden',!playedRoundsExpanded);
    document.getElementById('played-rounds-chevron').classList.toggle('is-open',playedRoundsExpanded);
  });
}

function getPlayedDuoKeys() {
  const set = new Set();
  const registerTeam = team => {
    if (Array.isArray(team) && team.length >= 2) {
      const k = pairKey(team[0], team[1]);
      if (k && !k.startsWith('|') && !k.endsWith('|')) set.add(k);
    }
  };
  getAllTimeMatches().forEach(m => {
    if (!m) return;
    registerTeam(m.teamA);
    registerTeam(m.teamB);
  });
  if (state.currentMatch) {
    registerTeam(state.currentMatch.teamA);
    registerTeam(state.currentMatch.teamB);
  }
  return set;
}

function renderRotation(){
  const act=state.players.filter(p=>p.active).map(p=>p.name), prev=document.getElementById('rotation-preview-container');
  const nextHeading = document.getElementById('next-round-heading');
  if (nextHeading) nextHeading.textContent = state.gameMode === 'bo3' ? 'Nächste Serie' : 'Nächste Runde';
  if(act.length<4||!state.currentMatch) {
    prev.innerHTML=`<div class="py-4 text-center text-xs lg-text-muted">Keine Vorschau verfügbar.</div>`;
  } else {
    const n=getNextPreviewPairing();
    if (n) {
      const playedDuos = getPlayedDuoKeys();
      const isNewA = n.teamA?.length === 2 && !playedDuos.has(pairKey(n.teamA[0], n.teamA[1]));
      const isNewB = n.teamB?.length === 2 && !playedDuos.has(pairKey(n.teamB[0], n.teamB[1]));
      const newBadge = '<span class="new-duo-badge">Neues Duo!</span>';
      prev.innerHTML = `<div class="glass-subpanel rounded-[20px] p-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-center"><div class="min-w-0 flex flex-col items-center gap-1"><span class="text-xs font-medium text-white break-words leading-snug">${escapeHtml(n.teamA.join(' & '))}</span>${isNewA ? newBadge : ''}</div><span class="text-[11px] font-medium uppercase tracking-wider lg-text-muted px-1">vs</span><div class="min-w-0 flex flex-col items-center gap-1"><span class="text-xs font-medium text-white break-words leading-snug">${escapeHtml(n.teamB.join(' & '))}</span>${isNewB ? newBadge : ''}</div></div>`;
    } else {
      prev.innerHTML = `<div class="py-4 text-center text-xs lg-text-muted">Keine Vorschau verfügbar.</div>`;
    }
  }
  document.getElementById('history-count-label').textContent=String(state.matches.length);
  document.getElementById('rotation-history-container').innerHTML=!state.matches.length
    ? `<div class="py-4 text-center text-xs lg-text-muted">Noch keine Runden gespielt.</div>`
    : [...state.matches].map((m,i)=>({m,i})).reverse().map(({m,i})=>{
      const roundLabel = m.mode === 'bo3' ? `Runde ${m.round} · Satz ${m.setNumber || 1}` : `Runde ${m.round}`;
      const aWon = m.scoreA > m.scoreB;
      const bWon = m.scoreB > m.scoreA;
      return `<div class="glass-subpanel rounded-[20px] p-3 space-y-1.5 text-xs"><div class="flex justify-between items-center"><span class="lg-text-sec">${escapeHtml(roundLabel)}</span><span class="font-medium text-white tabular-nums inline-flex items-center gap-2"><span>${m.scoreA} : ${m.scoreB}</span><button type="button" data-match-idx="${i}" onclick="openEditMatchModal(null,Number(this.dataset.matchIdx))" aria-label="Match bearbeiten" class="tap-btn icon-circle-btn !w-6 !h-6 lg-text-sec">${IOS_ICONS.pencil}</button></span></div><div class="flex justify-between gap-2"><span class="${aWon?'font-medium lg-text-success':'lg-text-sec'}">${escapeHtml(m.teamA.join(' & '))}</span><span class="${bWon?'font-medium lg-text-success':'lg-text-sec'}">${escapeHtml(m.teamB.join(' & '))}</span></div></div>`;
    }).join('');
}

function openEditMatchModal(archId,idx){
  if(!requireLoggedIn())return;
  const list=archId?state.archive.find(a=>a.id===archId)?.matches:state.matches;
  const m=list?.[idx]; if(!m)return;
  editingMatchContext={archId,id:m.id};
  document.getElementById('em-modal-title').textContent=`RUNDE ${m.round} BEARBEITEN`;
  document.getElementById('em-team-a-names').textContent=m.teamA.join(' & ');
  document.getElementById('em-team-b-names').textContent=m.teamB.join(' & ');
  document.getElementById('em-input-a').value=m.scoreA;
  document.getElementById('em-input-b').value=m.scoreB;
  updateEditMatchSaveBtn();
  openModalAnimated('edit-match-modal');
}
function closeEditMatchModal(){editingMatchContext=null;closeModalAnimated('edit-match-modal');}
function setEditMatchScore(t,v){triggerHaptic('point',false);document.getElementById(t==='A'?'em-input-a':'em-input-b').value=v;updateEditMatchSaveBtn();}
function adjustEditMatchScore(t,d){triggerHaptic('point',false);const el=document.getElementById(t==='A'?'em-input-a':'em-input-b');el.value=Math.max(0,Math.min(99,(parseInt(el.value,10)||0)+d));updateEditMatchSaveBtn();}
function updateEditMatchSaveBtn(){const a=parseInt(document.getElementById('em-input-a').value,10)||0,b=parseInt(document.getElementById('em-input-b').value,10)||0;document.getElementById('em-save-btn').disabled=a===b||(a===0&&b===0);}
function saveEditedMatch(){
  if(!editingMatchContext)return;
  const{archId,id}=editingMatchContext;
  const list=archId?state.archive.find(a=>a.id===archId)?.matches:state.matches;
  const idx=list?list.findIndex(m=>m.id===id):-1;
  if(idx<0){closeEditMatchModal();return showToast('Das Match wurde inzwischen geändert.');}
  const a=parseInt(document.getElementById('em-input-a').value,10)||0,b=parseInt(document.getElementById('em-input-b').value,10)||0;
  if(a===b||!confirmScore(a,b))return;
  list[idx].scoreA=a;list[idx].scoreB=b;
  saveState(archId ? 'archive' : 'matches');
  closeEditMatchModal(); renderAll();
}
function deleteEditedMatch(){
  if(!editingMatchContext||!requireTwoTapConfirm('del_m','Nochmal tippen zum Löschen'))return;
  const{archId,id}=editingMatchContext;
  const list=archId?state.archive.find(a=>a.id===archId)?.matches:state.matches;
  const idx=list?list.findIndex(m=>m.id===id):-1;
  if(idx<0){closeEditMatchModal();return showToast('Das Match wurde inzwischen geändert.');}
  if(archId){
    const a=state.archive.find(x=>x.id===archId);
    if(a){a.matches.splice(idx,1);if(!a.matches.length)state.archive=state.archive.filter(x=>x.id!==archId);}
  } else {
    state.matches.splice(idx,1);
  }
  saveState(archId ? 'archive' : 'matches');
  closeEditMatchModal(); renderAll();
}

/* =========================================================================
 * NACHTRÄGLICH MATCHES & GANZE SESSIONS HINZUFÜGEN
 * ========================================================================= */
function getRetroKnownPlayers() {
  const map = new Map();
  const add = n => {
    const clean = String(n || '').trim();
    const k = normalizePlayerKey(clean);
    if (clean && k && !map.has(k)) map.set(k, clean);
  };
  (state.players || []).forEach(p => add(p?.name));
  (state.matches || []).forEach(m => { (m.teamA||[]).forEach(add); (m.teamB||[]).forEach(add); (m.bench||[]).forEach(add); });
  (state.archive || []).forEach(a => (a.matches||[]).forEach(m => { (m.teamA||[]).forEach(add); (m.teamB||[]).forEach(add); (m.bench||[]).forEach(add); }));
  Object.values(state.allTimeAdjustments || {}).forEach(adj => add(adj?.name));
  (state.events || []).forEach(ev => (ev.responses||[]).forEach(r => add(r?.name)));
  if (currentAccount?.name) add(currentAccount.name);
  (retroDraft.extraPlayers || []).forEach(add);
  return [...map.values()].sort((a, b) => a.localeCompare(b, 'de'));
}

function getTodayIsoDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseIsoDateLocal(iso) {
  const parts = String(iso || '').split('-').map(Number);
  if (parts.length === 3 && parts[0] > 1990 && parts[1] >= 1 && parts[1] <= 12 && parts[2] >= 1 && parts[2] <= 31) {
    return new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  }
  return new Date();
}

function openRetroModal(mode = 'match', target = 'session') {
  if (!requireLoggedIn()) return;
  const todayIso = getTodayIsoDate();
  const normTarget = (target && target !== 'session')
    ? (String(target).startsWith('arch:') ? String(target) : `arch:${target}`)
    : 'session';
  retroDraft = {
    mode: mode === 'session' ? 'session' : 'match',
    target: normTarget,
    sessionDate: todayIso,
    sessionMode: state.gameMode === 'bo3' ? 'bo3' : 'mix',
    activeTeam: 'A',
    teamA: [],
    teamB: [],
    extraPlayers: [],
    sessionMatches: []
  };
  const dateInp = document.getElementById('retro-session-date');
  if (dateInp) dateInp.value = todayIso;
  const sa = document.getElementById('retro-score-a');
  const sb = document.getElementById('retro-score-b');
  if (sa) sa.value = '0';
  if (sb) sb.value = '0';
  const np = document.getElementById('retro-new-player-input');
  if (np) np.value = '';
  renderRetroModal();
  openModalAnimated('retro-modal');
}

function closeRetroModal() {
  closeModalAnimated('retro-modal');
}

function setRetroMode(mode) {
  retroDraft.mode = mode === 'session' ? 'session' : 'match';
  renderRetroModal();
}

function setRetroSessionMode(m) {
  retroDraft.sessionMode = m === 'bo3' ? 'bo3' : 'mix';
  renderRetroModal();
}

function setRetroActiveTeam(team) {
  retroDraft.activeTeam = team === 'B' ? 'B' : 'A';
  renderRetroModal();
}

function clearRetroTeams() {
  retroDraft.teamA = [];
  retroDraft.teamB = [];
  retroDraft.activeTeam = 'A';
  renderRetroModal();
}

function toggleRetroPlayer(name) {
  const clean = String(name || '').trim();
  const key = normalizePlayerKey(clean);
  if (!key) return;
  const idxA = retroDraft.teamA.findIndex(n => normalizePlayerKey(n) === key);
  if (idxA >= 0) {
    retroDraft.teamA.splice(idxA, 1);
    retroDraft.activeTeam = 'A';
    renderRetroModal();
    return;
  }
  const idxB = retroDraft.teamB.findIndex(n => normalizePlayerKey(n) === key);
  if (idxB >= 0) {
    retroDraft.teamB.splice(idxB, 1);
    retroDraft.activeTeam = 'B';
    renderRetroModal();
    return;
  }
  if (retroDraft.activeTeam === 'A') {
    if (retroDraft.teamA.length < 2) {
      retroDraft.teamA.push(clean);
      if (retroDraft.teamA.length === 2 && retroDraft.teamB.length < 2) retroDraft.activeTeam = 'B';
    } else if (retroDraft.teamB.length < 2) {
      retroDraft.teamB.push(clean);
      retroDraft.activeTeam = 'B';
    } else {
      showToast('Beide Teams sind voll (2 vs. 2).');
      return;
    }
  } else {
    if (retroDraft.teamB.length < 2) {
      retroDraft.teamB.push(clean);
      if (retroDraft.teamB.length === 2 && retroDraft.teamA.length < 2) retroDraft.activeTeam = 'A';
    } else if (retroDraft.teamA.length < 2) {
      retroDraft.teamA.push(clean);
      retroDraft.activeTeam = 'A';
    } else {
      showToast('Beide Teams sind voll (2 vs. 2).');
      return;
    }
  }
  renderRetroModal();
}

function removeRetroTeamPlayer(team, name, ev) {
  if (ev) ev.stopPropagation();
  const key = normalizePlayerKey(name);
  if (team === 'A') {
    retroDraft.teamA = retroDraft.teamA.filter(n => normalizePlayerKey(n) !== key);
    retroDraft.activeTeam = 'A';
  } else {
    retroDraft.teamB = retroDraft.teamB.filter(n => normalizePlayerKey(n) !== key);
    retroDraft.activeTeam = 'B';
  }
  renderRetroModal();
}

function handleAddRetroPlayer(e) {
  e.preventDefault();
  const inp = document.getElementById('retro-new-player-input');
  const clean = String(inp?.value || '').trim();
  if (clean.length < 2) return showToast('Bitte mindestens 2 Zeichen eingeben.');
  const key = normalizePlayerKey(clean);
  const existing = getRetroKnownPlayers().find(n => normalizePlayerKey(n) === key);
  const finalName = existing || clean;
  if (!existing) retroDraft.extraPlayers.push(finalName);
  if (inp) inp.value = '';
  toggleRetroPlayer(finalName);
}

function adjustRetroScore(team, delta) {
  triggerHaptic('point', false);
  const el = document.getElementById(team === 'A' ? 'retro-score-a' : 'retro-score-b');
  if (!el) return;
  el.value = String(Math.max(0, Math.min(99, (parseInt(el.value, 10) || 0) + delta)));
  updateRetroButtons();
}

function setRetroScore(team, val) {
  triggerHaptic('point', false);
  const el = document.getElementById(team === 'A' ? 'retro-score-a' : 'retro-score-b');
  if (!el) return;
  el.value = String(Math.max(0, Math.min(99, val)));
  updateRetroButtons();
}

function getCurrentRetroMatchDraft() {
  const scoreA = Math.max(0, Math.min(99, parseInt(document.getElementById('retro-score-a')?.value, 10) || 0));
  const scoreB = Math.max(0, Math.min(99, parseInt(document.getElementById('retro-score-b')?.value, 10) || 0));
  const validTeams = retroDraft.teamA.length === 2 && retroDraft.teamB.length === 2;
  const validScore = scoreA !== scoreB && (scoreA > 0 || scoreB > 0);
  return {
    teamA: [...retroDraft.teamA],
    teamB: [...retroDraft.teamB],
    scoreA,
    scoreB,
    validTeams,
    validScore,
    valid: validTeams && validScore
  };
}

function updateRetroButtons() {
  const isSession = retroDraft.mode === 'session';
  const cur = getCurrentRetroMatchDraft();
  const hintEl = document.getElementById('retro-validation-hint');
  const addBtn = document.getElementById('retro-add-to-session-btn');
  const saveBtn = document.getElementById('retro-save-btn');

  if (addBtn) addBtn.disabled = !cur.valid;

  if (!isSession) {
    if (hintEl) {
      if (!cur.validTeams) hintEl.textContent = 'Wähle je 2 Spieler für Team A und Team B.';
      else if (!cur.validScore) hintEl.textContent = 'Bitte ein gültiges Ergebnis ohne Unentschieden eingeben.';
      else hintEl.textContent = '';
    }
    if (saveBtn) {
      saveBtn.textContent = 'Match speichern';
      saveBtn.disabled = !cur.valid;
    }
  } else {
    const queued = retroDraft.sessionMatches.length;
    const total = queued + (cur.valid ? 1 : 0);
    const hasDate = Boolean(document.getElementById('retro-session-date')?.value);
    if (hintEl) {
      if (queued === 0 && !cur.validTeams) hintEl.textContent = 'Wähle 2 vs. 2 Spieler & Ergebnis für das erste Match.';
      else if (queued === 0 && !cur.validScore) hintEl.textContent = 'Gültiges Ergebnis eingeben, dann zur Session hinzufügen oder speichern.';
      else if (queued > 0 && cur.valid) hintEl.textContent = 'Das aktuelle Match wird beim Speichern automatisch mit übernommen.';
      else hintEl.textContent = '';
    }
    if (saveBtn) {
      saveBtn.textContent = total > 0 ? `Session speichern (${total})` : 'Session speichern';
      saveBtn.disabled = total === 0 || !hasDate;
    }
  }
}

function addDraftMatchToRetroSession() {
  const cur = getCurrentRetroMatchDraft();
  if (!cur.valid || !confirmScore(cur.scoreA, cur.scoreB)) return;
  retroDraft.sessionMatches.push({
    teamA: cur.teamA,
    teamB: cur.teamB,
    scoreA: cur.scoreA,
    scoreB: cur.scoreB
  });
  const sa = document.getElementById('retro-score-a');
  const sb = document.getElementById('retro-score-b');
  if (sa) sa.value = '0';
  if (sb) sb.value = '0';
  if (retroDraft.sessionMode === 'mix') {
    retroDraft.teamA = [];
    retroDraft.teamB = [];
    retroDraft.activeTeam = 'A';
  }
  renderRetroModal();
  showToast(`Match ${retroDraft.sessionMatches.length} zur Session hinzugefügt`);
}

function removeRetroDraftMatch(idx) {
  retroDraft.sessionMatches.splice(idx, 1);
  renderRetroModal();
}

function renderRetroModal() {
  const isSession = retroDraft.mode === 'session';
  document.getElementById('retro-tab-match').className = `liquid-seg-btn !h-9 !text-xs ${!isSession ? 'is-active' : ''}`.trim();
  document.getElementById('retro-tab-session').className = `liquid-seg-btn !h-9 !text-xs ${isSession ? 'is-active' : ''}`.trim();
  syncLiquidSegmented(document.getElementById('retro-tab-match')?.closest('.liquid-segmented'));
  document.getElementById('retro-match-target-wrap')?.classList.toggle('hidden', isSession);
  document.getElementById('retro-session-meta-wrap')?.classList.toggle('hidden', !isSession);
  document.getElementById('retro-session-queue-wrap')?.classList.toggle('hidden', !isSession);

  const subEl = document.getElementById('retro-modal-sub');
  if (subEl) {
    subEl.textContent = isSession
      ? 'Mehrere Matches als neue Archiv-Session eintragen'
      : 'Einzelnes Match in aktuelle Session oder Archiv eintragen';
  }

  if (!isSession) {
    const sel = document.getElementById('retro-target-select');
    if (sel) {
      const opts = [`<option value="session">Aktuelle Session (${state.matches.length} ${state.matches.length === 1 ? 'Match' : 'Matches'})</option>`];
      [...(state.archive || [])].reverse().forEach(a => {
        const cnt = (a.matches || []).length;
        opts.push(`<option value="arch:${escapeHtml(a.id)}">Archiv · ${escapeHtml(a.date || 'Session')} (${cnt} ${cnt === 1 ? 'Match' : 'Matches'})</option>`);
      });
      sel.innerHTML = opts.join('');
      const exists = [...sel.options].some(o => o.value === retroDraft.target);
      if (!exists) retroDraft.target = 'session';
      sel.value = retroDraft.target;
    }
  } else {
    const isBo3 = retroDraft.sessionMode === 'bo3';
    document.getElementById('retro-mode-mix').className = `liquid-seg-btn !h-8 !text-xs ${!isBo3 ? 'is-active' : ''}`.trim();
    document.getElementById('retro-mode-bo3').className = `liquid-seg-btn !h-8 !text-xs ${isBo3 ? 'is-active' : ''}`.trim();
    syncLiquidSegmented(document.getElementById('retro-mode-mix')?.closest('.liquid-segmented'));
  }

  const boxA = document.getElementById('retro-team-a-box');
  const boxB = document.getElementById('retro-team-b-box');
  if (boxA) boxA.className = `cursor-pointer glass-subpanel rounded-[20px] p-2.5 space-y-1.5 border transition-all ${retroDraft.activeTeam === 'A' ? '!border-white/55 ring-1 ring-white/25' : 'border-white/15'}`;
  if (boxB) boxB.className = `cursor-pointer glass-subpanel rounded-[20px] p-2.5 space-y-1.5 border transition-all ${retroDraft.activeTeam === 'B' ? '!border-white/55 ring-1 ring-white/25' : 'border-white/15'}`;

  document.getElementById('retro-team-a-count').textContent = `${retroDraft.teamA.length}/2`;
  document.getElementById('retro-team-b-count').textContent = `${retroDraft.teamB.length}/2`;

  const renderSlots = (team, arr) => {
    const pillCls = team === 'A'
      ? 'bg-white/[0.14] text-white border border-white/25'
      : 'bg-white/[0.08] text-white border border-white/20';
    return [0, 1].map(idx => {
      const name = arr[idx];
      if (!name) {
        return `<div class="h-6 px-2.5 rounded-full border border-dashed border-white/20 text-[10.5px] lg-text-muted flex items-center">Spieler ${idx + 1}</div>`;
      }
      return `<div class="h-6 px-2.5 rounded-full ${pillCls} text-[11px] font-medium flex items-center justify-between gap-1"><span class="truncate">${escapeHtml(name)}</span><button type="button" data-team="${team}" data-player="${escapeHtml(name)}" onclick="removeRetroTeamPlayer(this.dataset.team, this.dataset.player, event)" aria-label="${escapeHtml(name)} entfernen" class="shrink-0 opacity-75 hover:opacity-100 inline-flex items-center">${IOS_ICONS.xmarkSm}</button></div>`;
    }).join('');
  };
  document.getElementById('retro-team-a-slots').innerHTML = renderSlots('A', retroDraft.teamA);
  document.getElementById('retro-team-b-slots').innerHTML = renderSlots('B', retroDraft.teamB);

  const hint = document.getElementById('retro-picker-hint');
  if (hint) {
    hint.textContent = retroDraft.teamA.length === 2 && retroDraft.teamB.length === 2
      ? 'Teams vollständig (antippen zum Entfernen)'
      : `Tippe Spieler für Team ${retroDraft.activeTeam}`;
  }

  const keysA = new Set(retroDraft.teamA.map(normalizePlayerKey));
  const keysB = new Set(retroDraft.teamB.map(normalizePlayerKey));
  const known = getRetroKnownPlayers();
  document.getElementById('retro-players-chips').innerHTML = !known.length
    ? `<div class="text-[11px] lg-text-muted">Noch keine Spieler vorhanden – unten hinzufügen.</div>`
    : known.map(name => {
      const k = normalizePlayerKey(name);
      const cls = keysA.has(k)
        ? 'lg-btn-primary'
        : (keysB.has(k) ? 'lg-pill-success' : 'lg-btn-glass lg-text-sec');
      return `<button type="button" data-player="${escapeHtml(name)}" onclick="toggleRetroPlayer(this.dataset.player)" class="tap-btn px-3.5 py-1 rounded-full text-xs font-medium ${cls}">${escapeHtml(name)}</button>`;
    }).join('');

  if (isSession) {
    const qCount = document.getElementById('retro-session-queue-count');
    const qList = document.getElementById('retro-session-queue-list');
    if (qCount) qCount.textContent = String(retroDraft.sessionMatches.length);
    if (qList) {
      qList.innerHTML = !retroDraft.sessionMatches.length
        ? `<div class="glass-subpanel rounded-[20px] py-3 px-3 text-center text-xs lg-text-muted">Noch keine Matches in der Liste.</div>`
        : retroDraft.sessionMatches.map((m, idx) => `<div class="glass-subpanel rounded-full px-3.5 py-2 flex items-center justify-between gap-2 text-xs"><div class="min-w-0 truncate text-white"><span class="lg-text-muted mr-1.5">#${idx + 1}</span>${escapeHtml(m.teamA.join(' & '))} <span class="lg-text-muted">vs</span> ${escapeHtml(m.teamB.join(' & '))}</div><div class="shrink-0 inline-flex items-center gap-2 tabular-nums"><span class="font-medium text-white">${m.scoreA}:${m.scoreB}</span><button type="button" onclick="removeRetroDraftMatch(${idx})" aria-label="Match entfernen" class="tap-btn w-6 h-6 rounded-full lg-pill-danger inline-flex items-center justify-center">${IOS_ICONS.xmarkSm}</button></div></div>`).join('');
    }
  }

  updateRetroButtons();
}

function saveRetroModal() {
  if (!requireLoggedIn()) return;
  const cur = getCurrentRetroMatchDraft();
  if (cur.valid && !confirmScore(cur.scoreA, cur.scoreB)) return;

  if (retroDraft.mode === 'match') {
    if (!cur.valid) return showToast('Bitte 2 vs. 2 Spieler und gültiges Ergebnis wählen.');
    if (retroDraft.target === 'session') {
      state.matches.push({
        id: generateId('m'),
        round: state.matches.length + 1,
        teamA: cur.teamA,
        teamB: cur.teamB,
        scoreA: cur.scoreA,
        scoreB: cur.scoreB,
        bench: [],
        durationMs: 0,
        timestamp: Date.now(),
        mode: state.gameMode === 'bo3' ? 'bo3' : 'mix',
        seriesId: null,
        setNumber: 1,
        createdBy: currentAccount.key
      });
      saveState('matches');
      closeRetroModal();
      renderAll();
      showToast('Match zur Session hinzugefügt ✓');
      return;
    }
    const archId = retroDraft.target.startsWith('arch:') ? retroDraft.target.slice(5) : retroDraft.target;
    const arch = (state.archive || []).find(a => a.id === archId);
    if (!arch) return showToast('Ziel-Session nicht gefunden.');
    arch.matches = arch.matches || [];
    arch.matches.push({
      id: generateId('m'),
      round: arch.matches.length + 1,
      teamA: cur.teamA,
      teamB: cur.teamB,
      scoreA: cur.scoreA,
      scoreB: cur.scoreB,
      bench: [],
      durationMs: 0,
      timestamp: (Number(arch.timestamp) || Date.now()) + arch.matches.length * 1000,
      mode: arch.mode === 'bo3' ? 'bo3' : 'mix',
      seriesId: null,
      setNumber: 1,
      createdBy: currentAccount.key
    });
    expandedArchiveId = arch.id;
    saveState('archive');
    closeRetroModal();
    renderAll();
    showToast('Match zum Archiv hinzugefügt ✓');
    return;
  }

  // Ganze Session speichern
  const list = [...retroDraft.sessionMatches];
  if (cur.valid) {
    list.push({ teamA: cur.teamA, teamB: cur.teamB, scoreA: cur.scoreA, scoreB: cur.scoreB });
  }
  if (!list.length) return showToast('Mindestens 1 gültiges Match erforderlich.');

  const iso = document.getElementById('retro-session-date')?.value || retroDraft.sessionDate || getTodayIsoDate();
  const d = parseIsoDateLocal(iso);
  const ts = d.getTime();
  const mode = retroDraft.sessionMode === 'bo3' ? 'bo3' : 'mix';
  const matches = list.map((m, idx) => ({
    id: generateId('m'),
    round: idx + 1,
    teamA: [...m.teamA],
    teamB: [...m.teamB],
    scoreA: m.scoreA,
    scoreB: m.scoreB,
    bench: [],
    durationMs: 0,
    timestamp: ts + idx * 1000,
    mode,
    seriesId: null,
    setNumber: 1,
    createdBy: currentAccount.key
  }));
  const newArch = {
    id: generateId('arch'),
    date: d.toLocaleDateString('de-DE'),
    timestamp: ts,
    mode,
    matches
  };
  state.archive.push(newArch);
  state.archive.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
  expandedArchiveId = newArch.id;
  saveState('archive');
  closeRetroModal();
  setStandingsView('alltime');
  renderAll();
  showToast(`Session (${matches.length} ${matches.length === 1 ? 'Match' : 'Matches'}) gespeichert ✓`);
}

/* =========================================================================
 * TABELLEN, EWIGE TABELLE, AWARDS, ARCHIV & SPIELER-PROFIL-MODAL
 * ========================================================================= */
function computeStandings(matches=state.matches, mode=state.gameMode, inc=true) {
  const map=new Map(), ensure=n=>{const k=normalizePlayerKey(n);if(!map.has(k))map.set(k,{key:k,name:n.trim(),wins:0,losses:0,played:0,diff:0,benchCount:0});return map.get(k);};
  if(inc)state.players.filter(p=>p.active).forEach(p=>ensure(p.name));
  matches.forEach(m=>{
    const w=m.scoreA>m.scoreB;
    m.teamA.forEach(n=>{const r=ensure(n);r.played++;if(w)r.wins++;else r.losses++;r.diff+=m.scoreA-m.scoreB;});
    m.teamB.forEach(n=>{const r=ensure(n);r.played++;if(!w)r.wins++;else r.losses++;r.diff+=m.scoreB-m.scoreA;});
    (m.bench||[]).forEach(n=>ensure(n).benchCount++);
  });
  return [...map.values()].map(r=>({...r,winRate:r.played?(r.wins/r.played)*100:0,avgDiff:r.played?r.diff/r.played:0})).sort((a,b)=>(b.played>0)-(a.played>0)||b.winRate-a.winRate||b.avgDiff-a.avgDiff||a.name.localeCompare(b.name));
}

const getAllTimeMatches = () => [...(state.archive||[]).flatMap(a=>a.matches||[]), ...(state.matches||[])];

function computeAllTimeStandings() {
  const map=new Map();
  computeStandings(getAllTimeMatches(),'mix',false).forEach(r=>map.set(r.key,{...r}));
  Object.entries(state.allTimeAdjustments||{}).forEach(([k,adj])=>{
    const r=map.get(k)||{key:k,name:adj.name||k,wins:0,losses:0,played:0,diff:0};
    r.wins=Math.max(0,r.wins+(adj.winsDelta||0));
    r.losses=Math.max(0,r.losses+(adj.lossesDelta||0));
    r.played=r.wins+r.losses;
    r.diff+=adj.diffDelta||0;
    r.hidden=Boolean(adj.hidden);
    map.set(k,r);
  });
  return [...map.values()].filter(r=>!r.hidden&&r.played>0).map(r=>({...r,winRate:(r.wins/r.played)*100,avgDiff:r.diff/r.played})).sort((a,b)=>b.winRate-a.winRate||b.avgDiff-a.avgDiff);
}

function renderAllTimeAwards(allRows, allMatches) {
  const grid = document.getElementById('alltime-awards-grid');
  if (!grid) return;
  if (!allRows.length) {
    grid.innerHTML = `<div class="col-span-2 py-3 text-center text-xs lg-text-muted">Noch keine Auszeichnungen vergeben.</div>`;
    return;
  }
  const qualified = allRows.filter(r => r.played >= 3);
  const pool = qualified.length ? qualified : allRows;
  const mvp = [...pool].sort((a,b) => b.winRate - a.winRate || b.wins - a.wins)[0];
  const grinder = [...allRows].sort((a,b) => b.wins - a.wins || b.played - a.played)[0];
  const dominator = [...pool].sort((a,b) => b.avgDiff - a.avgDiff || b.winRate - a.winRate)[0];

  const duoMap = new Map();
  allMatches.forEach(m => {
    const registerDuo = (team, won) => {
      if (!team || team.length < 2) return;
      const pk = pairKey(team[0], team[1]);
      const label = [...team].sort((a,b) => a.localeCompare(b)).join(' & ');
      const entry = duoMap.get(pk) || { label, wins: 0, played: 0 };
      entry.played++;
      if (won) entry.wins++;
      duoMap.set(pk, entry);
    };
    registerDuo(m.teamA, m.scoreA > m.scoreB);
    registerDuo(m.teamB, m.scoreB > m.scoreA);
  });
  const bestDuo = [...duoMap.values()].filter(d => d.wins > 0).sort((a,b) => b.wins - a.wins || (b.wins/b.played) - (a.wins/a.played))[0];

  const cards = [
    { icon: IOS_ICONS.crown, title: 'Top-Quote', name: mvp?.name || '–', sub: mvp ? `${Math.round(mvp.winRate)}% (${mvp.wins}S/${mvp.losses}N)` : '' },
    { icon: IOS_ICONS.flame, title: 'Meiste Siege', name: grinder?.name || '–', sub: grinder ? `${grinder.wins} Siege (${grinder.played} Sp.)` : '' },
    { icon: IOS_ICONS.bolt, title: 'Dominator', name: dominator?.name || '–', sub: dominator ? `${formatSignedAvg(dominator.avgDiff)} Punkte / Match` : '' },
    { icon: IOS_ICONS.users, title: 'Dream-Team', name: bestDuo?.label || '–', sub: bestDuo ? `${bestDuo.wins} gemeinsame Siege` : 'Noch keine Siege' }
  ];

  grid.innerHTML = cards.map(c => `
    <div class="glass-subpanel rounded-[20px] p-3.5 space-y-1">
      <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted flex items-center gap-1.5">${c.icon}<span>${escapeHtml(c.title)}</span></div>
      <div class="text-xs font-medium text-white truncate">${escapeHtml(c.name)}</div>
      <div class="text-[11px] font-medium lg-text-success truncate">${escapeHtml(c.sub)}</div>
    </div>
  `).join('');
}

function hasRunningSession() {
  return Boolean(state.currentMatch || (state.matches && state.matches.length > 0));
}

function syncStandingsViewUI(instant = false) {
  const hasSession = hasRunningSession();
  const switchEl = document.getElementById('standings-view-switch');
  if (!hasSession) {
    standingsViewMode = 'alltime';
  }
  const all = !hasSession || standingsViewMode === 'alltime';
  if (switchEl) {
    const wasHidden = switchEl.classList.contains('hidden');
    switchEl.classList.toggle('hidden', !hasSession);
    document.getElementById('standings-tab-session').className = `liquid-seg-btn ${!all ? 'is-active' : ''}`.trim();
    document.getElementById('standings-tab-alltime').className = `liquid-seg-btn ${all ? 'is-active' : ''}`.trim();
    if (hasSession) {
      requestAnimationFrame(() => syncLiquidSegmented(switchEl, instant || wasHidden));
    }
  }
  const sp = document.getElementById('standings-session-panel');
  const ap = document.getElementById('standings-alltime-panel');
  if (sp) {
    sp.classList.remove('subtab-panel-peek', 'is-swiping');
    sp.style.transform = '';
    sp.style.transition = '';
    sp.classList.toggle('hidden', all);
  }
  if (ap) {
    ap.classList.remove('subtab-panel-peek', 'is-swiping');
    ap.style.transform = '';
    ap.style.transition = '';
    ap.classList.toggle('hidden', !all);
  }
}

function setStandingsView(mode, opts = {}) {
  const fromSwipe = Boolean(opts && opts.fromSwipe);
  const prev = standingsViewMode;
  const next = (mode === 'alltime' || !hasRunningSession()) ? 'alltime' : 'session';
  const changed = prev !== next;
  standingsViewMode = next;
  if (changed) triggerHaptic('selection', false);
  syncStandingsViewUI(false);
  if (changed && !fromSwipe) {
    const targetPanel = document.getElementById(next === 'alltime' ? 'standings-alltime-panel' : 'standings-session-panel');
    if (targetPanel) {
      targetPanel.classList.remove('tab-anim-left', 'tab-anim-right');
      const animCls = next === 'alltime' ? 'tab-anim-right' : 'tab-anim-left';
      requestAnimationFrame(() => targetPanel.classList.add(animCls));
    }
  }
}

function handleStandingsRowClick(el){if(el?.dataset?.playerKey)openPlayerMatchesModal(el.dataset.playerKey,el.dataset.alltime==='1');}

function toggleArchiveExpand(archId) {
  if (expandedArchiveId === archId) {
    expandedArchiveId = null;
  } else {
    expandedArchiveId = archId;
    archiveDetailTab = 'table';
  }
  runViewTransition(() => renderStandings());
}

function setArchiveDetailTab(archId, tab, ev) {
  if (ev) ev.stopPropagation();
  archiveDetailTab = tab === 'matches' ? 'matches' : 'table';
  const card = document.querySelector(`#archive-list-container [data-arch-id="${CSS.escape(archId)}"]`);
  if (!card) {
    renderStandings();
    return;
  }
  const isMatches = archiveDetailTab === 'matches';
  const tableBtn = card.querySelector('[data-arch-tab="table"]');
  const matchesBtn = card.querySelector('[data-arch-tab="matches"]');
  const tablePanel = card.querySelector('[data-arch-panel="table"]');
  const matchesPanel = card.querySelector('[data-arch-panel="matches"]');
  if (tableBtn) tableBtn.className = `liquid-seg-btn !h-8 !text-xs ${!isMatches ? 'is-active' : ''}`.trim();
  if (matchesBtn) matchesBtn.className = `liquid-seg-btn !h-8 !text-xs ${isMatches ? 'is-active' : ''}`.trim();
  if (tablePanel) tablePanel.classList.toggle('hidden', isMatches);
  if (matchesPanel) matchesPanel.classList.toggle('hidden', !isMatches);
  syncLiquidSegmented(card.querySelector('.liquid-segmented'), false);
}

function renderStandings(){
  syncStandingsViewUI(true);
  document.getElementById('full-standings-sub').textContent=`${state.matches.length} ${state.matches.length === 1 ? 'Runde' : 'Runden'}`;
  document.getElementById('full-standings-head').innerHTML=`<th class="py-2.5 pl-2.5 pr-1">#</th><th class="py-2.5 px-1.5">Spieler</th><th class="py-2.5 px-1.5 text-center">S/N</th><th class="py-2.5 px-1.5 text-center">Ø +/-</th><th class="py-2.5 px-1.5 text-center">Pause</th><th class="py-2.5 pl-1.5 pr-2.5 text-right">Quote</th>`;
  const rows=computeStandings();
  document.getElementById('full-standings-body').innerHTML=!rows.length
    ? `<tr><td colspan="6" class="py-6 text-center text-xs lg-text-muted">Noch keine Spieler.</td></tr>`
    : rows.map((r,i)=>{
      const diffCls = r.avgDiff > 0.04 ? 'lg-text-success' : (r.avgDiff < -0.04 ? 'lg-text-danger' : 'lg-text-sec');
      return `<tr data-player-key="${escapeHtml(r.key)}" data-alltime="0" onclick="handleStandingsRowClick(this)" class="cursor-pointer hover:bg-white/[0.06] transition-colors"><td class="py-2.5 pl-2.5 pr-1 font-medium lg-text-sec">${i+1}</td><td class="py-2.5 px-1.5 font-medium text-white"><div class="inline-flex items-center gap-2">${renderMiniAvatarHtml(r.name)}<span>${escapeHtml(r.name)}</span></div></td><td class="py-2.5 px-1.5 text-center font-medium"><span class="lg-text-success">${r.wins}</span><span class="lg-text-muted">/</span><span class="${r.losses>0?'lg-text-danger':'lg-text-sec'}">${r.losses}</span></td><td class="py-2.5 px-1.5 text-center font-medium ${diffCls}">${formatSignedAvg(r.avgDiff)}</td><td class="py-2.5 px-1.5 text-center lg-text-muted">${r.benchCount}</td><td class="py-2.5 pl-1.5 pr-2.5 text-right font-medium text-white">${Math.round(r.winRate)}%</td></tr>`;
    }).join('');

  const allM=getAllTimeMatches(), allR=computeAllTimeStandings();
  document.getElementById('alltime-standings-sub').textContent=`${allM.length} ${allM.length === 1 ? 'Match' : 'Matches'}`;
  document.getElementById('alltime-standings-body').innerHTML=!allR.length
    ? `<tr><td colspan="5" class="py-6 text-center text-xs lg-text-muted">Noch keine Matches.</td></tr>`
    : allR.map((r,i)=>{
      const diffCls = r.avgDiff > 0.04 ? 'lg-text-success' : (r.avgDiff < -0.04 ? 'lg-text-danger' : 'lg-text-sec');
      return `<tr data-player-key="${escapeHtml(r.key)}" data-alltime="1" onclick="handleStandingsRowClick(this)" class="cursor-pointer hover:bg-white/[0.06] transition-colors"><td class="py-2.5 pl-2.5 pr-1 font-medium lg-text-sec">${i+1}</td><td class="py-2.5 px-1.5 font-medium text-white"><div class="inline-flex items-center gap-2">${renderMiniAvatarHtml(r.name)}<span>${escapeHtml(r.name)}</span></div></td><td class="py-2.5 px-1.5 text-center font-medium"><span class="lg-text-success">${r.wins}</span><span class="lg-text-muted">/</span><span class="${r.losses>0?'lg-text-danger':'lg-text-sec'}">${r.losses}</span></td><td class="py-2.5 px-1.5 text-center font-medium ${diffCls}">${formatSignedAvg(r.avgDiff)}</td><td class="py-2.5 pl-1.5 pr-2.5 text-right font-medium text-white">${Math.round(r.winRate)}%</td></tr>`;
    }).join('');

  renderAllTimeAwards(allR, allM);

  document.getElementById('archive-count-label').textContent=String(state.archive.length);
  const archContainer = document.getElementById('archive-list-container');
  archContainer.innerHTML=!state.archive.length
    ? `<div class="py-4 text-center text-xs lg-text-muted">Kein Archiv vorhanden.</div>`
    : [...state.archive].reverse().map(a=>{
      const isExp = expandedArchiveId === a.id;
      const archMatches = a.matches || [];
      let detailHtml = '';
      if (isExp) {
        const isMatchesTab = archiveDetailTab === 'matches';
        const archRows = computeStandings(archMatches, a.mode || 'mix', false);
        const tableRowsHtml = !archRows.length
          ? `<tr><td colspan="5" class="py-4 text-center text-xs lg-text-muted">Keine Spiele vorhanden.</td></tr>`
          : archRows.map((r, i) => {
              const diffCls = r.avgDiff > 0.04 ? 'lg-text-success' : (r.avgDiff < -0.04 ? 'lg-text-danger' : 'lg-text-sec');
              return `<tr data-player-key="${escapeHtml(r.key)}" data-alltime="1" onclick="event.stopPropagation();handleStandingsRowClick(this)" class="cursor-pointer hover:bg-white/[0.06] transition-colors"><td class="py-2 pl-2 pr-1 font-medium lg-text-sec">${i+1}</td><td class="py-2 px-1.5 font-medium text-white"><div class="inline-flex items-center gap-2">${renderMiniAvatarHtml(r.name,'w-6 h-6 text-[9px]')}<span>${escapeHtml(r.name)}</span></div></td><td class="py-2 px-1.5 text-center font-medium"><span class="lg-text-success">${r.wins}</span><span class="lg-text-muted">/</span><span class="${r.losses>0?'lg-text-danger':'lg-text-sec'}">${r.losses}</span></td><td class="py-2 px-1.5 text-center font-medium ${diffCls}">${formatSignedAvg(r.avgDiff)}</td><td class="py-2 pl-1.5 pr-2 text-right font-medium text-white">${Math.round(r.winRate)}%</td></tr>`;
            }).join('');
        const matchesHtml = archMatches.map((m,idx)=>`<div class="flex items-center justify-between gap-2 bg-white/[0.06] border border-white/15 rounded-full px-3.5 py-2"><span class="truncate text-white"><span class="${m.scoreA>m.scoreB?'lg-text-success':''}">${escapeHtml(m.teamA.join(' & '))}</span> <span class="lg-text-muted">vs</span> <span class="${m.scoreB>m.scoreA?'lg-text-success':''}">${escapeHtml(m.teamB.join(' & '))}</span></span><span class="shrink-0 tabular-nums inline-flex items-center gap-2"><span>${m.scoreA}:${m.scoreB}</span><button type="button" data-arch-id="${escapeHtml(a.id)}" data-match-idx="${idx}" onclick="event.stopPropagation();openEditMatchModal(this.dataset.archId,Number(this.dataset.matchIdx))" aria-label="Archiv-Match bearbeiten" class="tap-btn icon-circle-btn !w-6 !h-6 lg-text-sec">${IOS_ICONS.pencil}</button></span></div>`).join('');

        detailHtml = `<div onclick="event.stopPropagation()" class="mt-3 space-y-3">
          <div class="liquid-segmented grid-cols-2">
            <div class="liquid-seg-thumb" aria-hidden="true"></div>
            <button type="button" data-arch-id="${escapeHtml(a.id)}" data-arch-tab="table" onclick="setArchiveDetailTab(this.dataset.archId,'table',event)" class="liquid-seg-btn !h-8 !text-xs ${!isMatchesTab?'is-active':''}">Tabelle</button>
            <button type="button" data-arch-id="${escapeHtml(a.id)}" data-arch-tab="matches" onclick="setArchiveDetailTab(this.dataset.archId,'matches',event)" class="liquid-seg-btn !h-8 !text-xs ${isMatchesTab?'is-active':''}">Spiele (${archMatches.length})</button>
          </div>
          <div data-arch-panel="table" class="${isMatchesTab?'hidden':''} overflow-x-auto rounded-[16px] bg-white/[0.04] border border-white/[0.07] p-1">
            <table class="w-full text-left border-collapse text-xs tabular-nums">
              <thead>
                <tr class="lg-text-muted text-[10.5px] font-medium uppercase tracking-wider border-b border-white/[0.08]">
                  <th class="py-2 pl-2 pr-1 w-8">#</th>
                  <th class="py-2 px-1.5">Spieler</th>
                  <th class="py-2 px-1.5 text-center">S/N</th>
                  <th class="py-2 px-1.5 text-center">Ø +/-</th>
                  <th class="py-2 pl-1.5 pr-2 text-right">Quote</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-white/[0.06]">${tableRowsHtml}</tbody>
            </table>
          </div>
          <div data-arch-panel="matches" class="${!isMatchesTab?'hidden':''} space-y-2">
            ${matchesHtml}
            <button type="button" data-arch-id="${escapeHtml(a.id)}" onclick="event.stopPropagation();openRetroModal('match', this.dataset.archId)" class="tap-btn lg-btn-glass w-full h-9 rounded-full text-xs font-medium">+ Match zu dieser Session</button>
          </div>
        </div>`;
      }
      return `<div data-arch-id="${escapeHtml(a.id)}" onclick="toggleArchiveExpand(this.dataset.archId)" class="cursor-pointer glass-subpanel rounded-[20px] p-3.5 text-xs font-medium text-white"><div class="flex items-center justify-between"><span>${escapeHtml(a.date||'Session')} · ${archMatches.length} ${archMatches.length === 1 ? 'Match' : 'Matches'}</span><span class="accordion-chevron ${isExp?'is-open':''} lg-text-sec inline-flex items-center">${IOS_ICONS.chevronDown}</span></div>${detailHtml}</div>`;
    }).join('');
  if (expandedArchiveId) {
    requestAnimationFrame(() => syncAllLiquidSegmented(true, archContainer));
  }
}

function openEditAllTimeModal(){
  if(!requireLoggedIn())return;
  const map=new Map();
  computeStandings(getAllTimeMatches(),'mix',false).forEach(r=>map.set(r.key,{key:r.key,name:r.name,winsDelta:0,lossesDelta:0,diffDelta:0,hidden:false}));
  Object.entries(state.allTimeAdjustments||{}).forEach(([k,adj])=>map.set(k,{key:k,name:adj.name||k,winsDelta:Number(adj.winsDelta)||0,lossesDelta:Number(adj.lossesDelta)||0,diffDelta:Number(adj.diffDelta)||0,hidden:Boolean(adj.hidden)}));
  editAllTimeDraft=[...map.values()].sort((a,b)=>a.name.localeCompare(b.name));
  document.getElementById('edit-alltime-list').innerHTML=!editAllTimeDraft.length
    ? `<div class="py-4 text-center text-xs lg-text-muted">Keine Spieler.</div>`
    : editAllTimeDraft.map((it,i)=>`<div class="glass-subpanel rounded-[20px] p-3.5 space-y-2.5"><div class="flex justify-between items-center text-xs font-medium text-white"><span>${escapeHtml(it.name)}</span><label class="inline-flex items-center gap-1.5 text-[11px] lg-text-sec cursor-pointer"><input type="checkbox" ${it.hidden?'checked':''} onchange="editAllTimeDraft[${i}].hidden=this.checked"/>Ausblenden</label></div><div class="grid grid-cols-3 gap-2 text-center"><input type="number" aria-label="Siege-Korrektur für ${escapeHtml(it.name)}" value="${it.winsDelta}" onchange="editAllTimeDraft[${i}].winsDelta=parseInt(this.value,10)||0" class="glass-input h-9 rounded-full text-xs font-medium text-center"/><input type="number" aria-label="Niederlagen-Korrektur für ${escapeHtml(it.name)}" value="${it.lossesDelta}" onchange="editAllTimeDraft[${i}].lossesDelta=parseInt(this.value,10)||0" class="glass-input h-9 rounded-full text-xs font-medium text-center"/><input type="number" aria-label="Punkte-Diff-Korrektur für ${escapeHtml(it.name)}" value="${it.diffDelta}" onchange="editAllTimeDraft[${i}].diffDelta=parseInt(this.value,10)||0" class="glass-input h-9 rounded-full text-xs font-medium text-center"/></div></div>`).join('');
  openModalAnimated('edit-alltime-modal');
}
function closeEditAllTimeModal(){closeModalAnimated('edit-alltime-modal');}
function saveEditAllTimeModal(){
  const next={}; editAllTimeDraft.forEach(it=>{if(it.winsDelta||it.lossesDelta||it.diffDelta||it.hidden)next[it.key]={name:it.name,winsDelta:it.winsDelta,lossesDelta:it.lossesDelta,diffDelta:it.diffDelta,hidden:it.hidden};});
  state.allTimeAdjustments=next; saveState('allTimeAdjustments'); closeEditAllTimeModal(); renderAll(); showToast('Gespeichert ✓');
}
function resetAllTimeTable(){
  if(!requireLoggedIn()||!requireTwoTapConfirm('rst_all','Nochmal tippen zum Zurücksetzen'))return;
  state.archive=[];state.matches=[];state.currentMatch=null;state.allTimeAdjustments={};
  saveState(['archive', 'matches', 'currentMatch', 'allTimeAdjustments']);
  renderAll();showToast('Zurückgesetzt ✓');
}

function openOwnStatsFromAccount() {
  if (!currentAccount) return;
  const myKey = normalizePlayerKey(currentAccount.name);
  const hasAllTime = computeAllTimeStandings().some(r => r.key === myKey);
  const hasSession = computeStandings().some(r => r.key === myKey);
  if (!hasAllTime && !hasSession) {
    showToast('Noch keine gespielten Matches für dein Profil.');
    return;
  }
  closeAccountModal();
  setTimeout(() => openPlayerMatchesModal(myKey, hasAllTime), 220);
}

function openPlayerMatchesModal(key,isAll){
  const standingsList = isAll ? computeAllTimeStandings() : computeStandings();
  const rankIdx = standingsList.findIndex(r => r.key === key);
  const row = rankIdx >= 0 ? standingsList[rankIdx] : null;
  if(!row)return;

  const pm=(isAll?getAllTimeMatches():state.matches).filter(m=>m.teamA.some(n=>normalizePlayerKey(n)===key)||m.teamB.some(n=>normalizePlayerKey(n)===key));
  const url=getPlayerAvatarUrl(row.name);

  const scopePill = document.getElementById('pm-modal-scope-pill');
  if (scopePill) scopePill.textContent = isAll ? 'Ewige Tabelle · Profil' : 'Aktuelle Session · Profil';

  const rankBadge = document.getElementById('pm-modal-rank-badge');
  if (rankBadge) rankBadge.textContent = `Rang #${rankIdx + 1}`;

  const avatarBox = document.getElementById('pm-modal-avatar');
  avatarBox.dataset.playerName = row.name;
  avatarBox.onclick = () => openAvatarLightbox(row.name);
  avatarBox.innerHTML=url
    ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(row.name)}" class="w-24 h-24 rounded-[28px] object-cover block"/>`
    : `<div class="lg-btn-glass w-24 h-24 rounded-[28px] flex items-center justify-center text-white font-medium text-2xl">${escapeHtml(getInitials(row.name))}</div>`;

  document.getElementById('pm-modal-name').textContent=row.name;
  const pMeta = getPlayerProfileMeta(row.name);
  const pmMotto = document.getElementById('pm-modal-motto');
  if (pmMotto) {
    pmMotto.textContent = pMeta.motto ? `„${pMeta.motto}“` : '';
    pmMotto.classList.toggle('hidden', !pMeta.motto);
  }
  document.getElementById('pm-modal-sub').textContent=`${row.played} ${row.played===1?'Match':'Matches'} · ${row.wins} ${row.wins===1?'Sieg':'Siege'} & ${row.losses} ${row.losses===1?'Niederlage':'Niederlagen'}`;

  const bioEl = document.getElementById('pm-modal-bio');
  if (bioEl) {
    const bioItems = [];
    if (pMeta.racket) bioItems.push({ label: 'Schläger', value: pMeta.racket, full: true });
    if (PROFILE_HANDEDNESS_LABELS[pMeta.handedness]) bioItems.push({ label: 'Schlaghand', value: PROFILE_HANDEDNESS_LABELS[pMeta.handedness] });
    if (PROFILE_SIDE_LABELS[pMeta.courtSide]) bioItems.push({ label: 'Lieblingsseite', value: PROFILE_SIDE_LABELS[pMeta.courtSide] });
    if (PROFILE_STYLE_LABELS[pMeta.playStyle]) bioItems.push({ label: 'Spielstil', value: PROFILE_STYLE_LABELS[pMeta.playStyle] });
    if (pMeta.favoriteShot) bioItems.push({ label: 'Lieblingsschlag', value: pMeta.favoriteShot });
    if (bioItems.length) {
      bioEl.classList.remove('hidden');
      bioEl.innerHTML = `
        <div class="text-[11px] font-medium uppercase tracking-wider lg-text-muted">Padel-Steckbrief</div>
        <div class="grid grid-cols-2 gap-2">
          ${bioItems.map(it => `<div class="${it.full ? 'col-span-2' : ''} rounded-[16px] bg-white/[0.06] border border-white/15 px-3 py-2 space-y-0.5"><div class="text-[10px] font-medium uppercase tracking-wider lg-text-muted">${escapeHtml(it.label)}</div><div class="text-xs font-medium text-white break-words">${escapeHtml(it.value)}</div></div>`).join('')}
        </div>`;
    } else {
      bioEl.classList.add('hidden');
      bioEl.innerHTML = '';
    }
  }

  const histCount = document.getElementById('pm-modal-history-count');
  if (histCount) histCount.textContent = `${pm.length} ${pm.length===1?'Spiel':'Spiele'}`;

  const h2hBtn = document.getElementById('pm-modal-h2h-btn');
  if (h2hBtn) {
    h2hBtn.onclick = () => {
      closePlayerMatchesModal();
      setTimeout(() => openH2HModal(key, isAll ? 'alltime' : 'session'), 220);
    };
  }

  const ppEl = document.getElementById('pm-modal-paypal');
  const handle = getPlayerPayPalHandle(row.name);
  if (ppEl) {
    if (handle) {
      const link = buildPayPalLink(handle, 0);
      ppEl.classList.remove('hidden');
      ppEl.innerHTML = `<a href="${escapeHtml(link)}" target="_blank" rel="noopener" class="tap-btn inline-flex items-center gap-1.5 px-4 h-9 rounded-full lg-btn-glass text-xs font-medium"><span>paypal.me/${escapeHtml(handle)}</span>${IOS_ICONS.arrowRight}</a>`;
    } else {
      ppEl.classList.add('hidden');
      ppEl.innerHTML = '';
    }
  }

  const winPct = Math.round(row.winRate);
  const ringRadius = 26;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc - (Math.max(0, Math.min(100, winPct)) / 100) * ringCirc;
  const totalDiffStr = row.diff > 0 ? `+${row.diff}` : String(row.diff || 0);

  document.getElementById('pm-modal-stats').innerHTML=`
    <div class="glass-subpanel rounded-[20px] p-4 flex items-center justify-between gap-4">
      <div class="space-y-1.5 min-w-0">
        <div class="text-[11px] font-medium uppercase tracking-wider lg-text-muted">Siegquote</div>
        <div class="nk-display-kpi text-white">${winPct}%</div>
        <div class="text-xs lg-text-sec">${row.wins} Siege aus ${row.played} Spielen</div>
      </div>
      <div class="relative w-16 h-16 shrink-0 flex items-center justify-center">
        <svg class="w-16 h-16 -rotate-90" viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r="${ringRadius}" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="6" />
          <circle cx="32" cy="32" r="${ringRadius}" fill="none" stroke="#1eaa52" stroke-width="6" stroke-linecap="round"
            stroke-dasharray="${ringCirc.toFixed(1)}" stroke-dashoffset="${ringOffset.toFixed(1)}" />
        </svg>
        <span class="absolute text-[11px] font-medium text-white tabular-nums">${row.wins}:${row.losses}</span>
      </div>
    </div>
    <div class="grid grid-cols-3 gap-2.5">
      <div class="glass-subpanel rounded-[20px] p-3 text-center space-y-1">
        <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted">Bilanz</div>
        <div class="text-lg font-medium text-white tabular-nums">${row.wins}/${row.losses}</div>
      </div>
      <div class="glass-subpanel rounded-[20px] p-3 text-center space-y-1">
        <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted">Ø Punkte</div>
        <div class="text-lg font-medium ${row.avgDiff>=0?'lg-text-success':'lg-text-danger'} tabular-nums">${formatSignedAvg(row.avgDiff)}</div>
      </div>
      <div class="glass-subpanel rounded-[20px] p-3 text-center space-y-1">
        <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted">Gesamt +/-</div>
        <div class="text-lg font-medium ${row.diff>0?'lg-text-success':(row.diff<0?'lg-text-danger':'text-white')} tabular-nums">${totalDiffStr}</div>
      </div>
    </div>
  `;

  renderPlayerFormCurve(pm, key);

  const funEl = document.getElementById('pm-modal-funstats');
  const badgeWrap = document.getElementById('pm-modal-badges');
  const badgeList = document.getElementById('pm-modal-badges-list');

  if (pm.length > 0) {
    const partners = new Map(), opponents = new Map();
    let curStreak = 0, maxStreak = 0, bestDiff = -999, bestScoreStr = '–', hasBagel = false, clutchWins = 0;

    pm.forEach(m => {
      const inA = m.teamA.some(n => normalizePlayerKey(n) === key);
      const myTeam = inA ? m.teamA : m.teamB;
      const oppTeam = inA ? m.teamB : m.teamA;
      const myS = inA ? m.scoreA : m.scoreB;
      const oppS = inA ? m.scoreB : m.scoreA;
      const won = myS > oppS;

      if (won) {
        curStreak++;
        if (curStreak > maxStreak) maxStreak = curStreak;
        if (myS - oppS > bestDiff) { bestDiff = myS - oppS; bestScoreStr = `${myS}:${oppS}`; }
        if (oppS === 0 && myS >= 11) hasBagel = true;
        if (myS >= 12 && myS - oppS === 2) clutchWins++;
      } else {
        curStreak = 0;
      }

      myTeam.forEach(pName => {
        const pk = normalizePlayerKey(pName);
        if (pk === key) return;
        const rec = partners.get(pk) || { name: pName, wins: 0, played: 0 };
        rec.played++; if (won) rec.wins++;
        partners.set(pk, rec);
      });

      oppTeam.forEach(oName => {
        const ok = normalizePlayerKey(oName);
        const rec = opponents.get(ok) || { name: oName, losses: 0, played: 0 };
        rec.played++; if (!won) rec.losses++;
        opponents.set(ok, rec);
      });
    });

    const favPartner = [...partners.values()].sort((a,b) => b.wins - a.wins || b.played - a.played)[0];
    const nemesis = [...opponents.values()].filter(o => o.losses > 0).sort((a,b) => b.losses - a.losses || b.played - a.played)[0];

    if (funEl) {
      funEl.classList.remove('hidden');
      const favText = favPartner ? favPartner.name : '–';
      const favSub = favPartner ? `${favPartner.wins} gemeinsame Siege` : 'Noch kein Duo';
      const nemText = nemesis ? nemesis.name : 'Keiner';
      const nemSub = nemesis ? `${nemesis.losses} Niederlagen` : 'Unbesiegt';
      funEl.innerHTML = `
        <div class="glass-subpanel rounded-[20px] p-3.5 space-y-1">
          <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted flex items-center gap-1.5">${IOS_ICONS.users}<span>Lieblingspartner</span></div>
          <div class="text-sm font-medium text-white truncate">${escapeHtml(favText)}</div>
          <div class="text-[11px] font-medium lg-text-success truncate">${escapeHtml(favSub)}</div>
        </div>
        <div class="glass-subpanel rounded-[20px] p-3.5 space-y-1">
          <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted flex items-center gap-1.5">${IOS_ICONS.shield}<span>Angstgegner</span></div>
          <div class="text-sm font-medium text-white truncate">${escapeHtml(nemText)}</div>
          <div class="text-[11px] font-medium lg-text-danger truncate">${escapeHtml(nemSub)}</div>
        </div>
        <div class="glass-subpanel rounded-[20px] p-3.5 space-y-1">
          <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted flex items-center gap-1.5">${IOS_ICONS.flame}<span>Beste Serie</span></div>
          <div class="text-sm font-medium text-white">${maxStreak} ${maxStreak === 1 ? 'Sieg' : 'Siege'}</div>
          <div class="text-[11px] lg-text-sec">am Stück gewonnen</div>
        </div>
        <div class="glass-subpanel rounded-[20px] p-3.5 space-y-1">
          <div class="text-[10.5px] font-medium uppercase tracking-wider lg-text-muted flex items-center gap-1.5">${IOS_ICONS.star}<span>Höchster Sieg</span></div>
          <div class="text-sm font-medium text-white tabular-nums">${escapeHtml(bestScoreStr)}</div>
          <div class="text-[11px] lg-text-sec">Bestes Satz-Ergebnis</div>
        </div>
      `;
    }

    const badges = [];
    if (maxStreak >= 3) badges.push({ icon: IOS_ICONS.flame, text: `${maxStreak}er Siegesserie` });
    if (hasBagel) badges.push({ icon: IOS_ICONS.star, text: 'Zu-Null-Sieger' });
    if (clutchWins > 0) badges.push({ icon: IOS_ICONS.bolt, text: `Nervenstärke (${clutchWins}× OT)` });
    if (row.played >= 10) badges.push({ icon: IOS_ICONS.users, text: 'Dauerbrenner' });
    if (row.played >= 3 && row.winRate >= 65) badges.push({ icon: IOS_ICONS.crown, text: 'Top-Quote' });

    if (badgeWrap && badgeList) {
      if (badges.length) {
        badgeWrap.classList.remove('hidden');
        badgeList.innerHTML = badges.map(b => `<span class="lg-badge inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium">${b.icon}<span>${escapeHtml(b.text)}</span></span>`).join('');
      } else {
        badgeWrap.classList.add('hidden');
      }
    }
  } else {
    funEl?.classList.add('hidden');
    badgeWrap?.classList.add('hidden');
  }

  document.getElementById('pm-modal-list').innerHTML=!pm.length
    ? `<div class="glass-subpanel rounded-[20px] text-xs lg-text-muted text-center py-6">Noch keine gespielten Matches vorhanden.</div>`
    : [...pm].reverse().map(m=>{
      const inA=m.teamA.some(n=>normalizePlayerKey(n)===key);
      const myTeam=inA?m.teamA:m.teamB, oppTeam=inA?m.teamB:m.teamA;
      const partnerName = myTeam.find(n => normalizePlayerKey(n) !== key) || '';
      const myS=inA?m.scoreA:m.scoreB, oppS=inA?m.scoreB:m.scoreA;
      const won=myS>oppS;
      return `<div class="glass-subpanel rounded-[20px] p-3.5 flex items-center justify-between gap-3 text-xs">
        <div class="min-w-0 space-y-1">
          <div class="flex items-center gap-2">
            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-medium uppercase tracking-wide ${won?'lg-pill-success':'lg-pill-danger'}">${won?'Sieg':'Niederl.'}</span>
            ${partnerName ? `<span class="text-[11px] lg-text-sec truncate">mit ${escapeHtml(partnerName)}</span>` : ''}
          </div>
          <div class="font-medium text-white truncate">vs ${escapeHtml(oppTeam.join(' & '))}</div>
        </div>
        <div class="px-3.5 py-1.5 rounded-full bg-white/[0.08] border border-white/20 font-medium text-sm tabular-nums shrink-0 ${won?'lg-text-success':'lg-text-danger'}">${myS} : ${oppS}</div>
      </div>`;
    }).join('');
  openModalAnimated('player-matches-modal');
}
function closePlayerMatchesModal(){closeModalAnimated('player-matches-modal');}
function closeAvatarLightbox(){closeModalAnimated('avatar-lightbox-modal');}

/* =========================================================================
 * FORMKURVE IM SPIELERPROFIL & HEAD-TO-HEAD (H2H) VERGLEICH
 * ========================================================================= */
function renderPlayerFormCurve(pm, key) {
  const box = document.getElementById('pm-modal-formcurve');
  if (!box) return;
  if (!pm || pm.length < 2) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const recent = pm.slice(-10).map((m, idx) => {
    const inA = m.teamA.some(n => normalizePlayerKey(n) === key);
    const myS = inA ? m.scoreA : m.scoreB;
    const oppS = inA ? m.scoreB : m.scoreA;
    return {
      idx: idx + 1,
      won: myS > oppS,
      diff: myS - oppS,
      score: `${myS}:${oppS}`
    };
  });

  const winsCount = recent.filter(x => x.won).length;
  const lossesCount = recent.length - winsCount;
  const last3Wins = recent.slice(-3).filter(x => x.won).length;
  const trendText = last3Wins === 3 ? 'Topform' : (last3Wins >= 2 ? 'Aufwärtstrend' : (winsCount >= lossesCount ? 'Stabil' : 'Kämpft sich zurück'));

  // SVG Koordinaten für die Punktedifferenz-Kurve
  const W = 320, H = 96, padX = 18, padY = 16;
  const maxAbs = Math.max(4, ...recent.map(r => Math.abs(r.diff)));
  const midY = H / 2;
  const stepX = recent.length > 1 ? (W - padX * 2) / (recent.length - 1) : 0;

  const pts = recent.map((r, i) => ({
    x: padX + i * stepX,
    y: midY - (r.diff / maxAbs) * (midY - padY),
    ...r
  }));

  // Weiche kubische Bezier-Kurve durch die Datenpunkte
  let pathD = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i], p1 = pts[i + 1];
    const cx = ((p0.x + p1.x) / 2).toFixed(1);
    pathD += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  const areaD = `${pathD} L ${pts[pts.length - 1].x.toFixed(1)} ${H} L ${pts[0].x.toFixed(1)} ${H} Z`;

  const dotsSvg = pts.map((p, i) => {
    const fill = p.won ? '#1eaa52' : '#ff3b30';
    const isLast = i === pts.length - 1;
    const diffLbl = p.diff > 0 ? `+${p.diff}` : String(p.diff);
    const lblY = p.y < midY ? Math.max(11, p.y - 8) : Math.min(H - 3, p.y + 13);
    return `
      ${isLast ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="7.5" fill="${fill}" fill-opacity="0.28" />` : ''}
      <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isLast ? '4.5' : '3.6'}" fill="${fill}" stroke="#FFFFFF" stroke-width="1.5" />
      <text x="${p.x.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="500" fill="#ffffff" opacity="0.78">${diffLbl}</text>
    `;
  }).join('');

  const pillsHtml = recent.map((r, i) => {
    const isLatest = i === recent.length - 1;
    return `<span title="${escapeHtml(r.score)}" class="w-6 h-6 rounded-full inline-flex items-center justify-center text-[10px] font-medium tabular-nums ${r.won ? 'lg-pill-success' : 'lg-pill-danger'} ${isLatest ? 'ring-2 ring-white/70' : ''}">${r.won ? 'S' : 'N'}</span>`;
  }).join('');

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <div>
        <div class="text-[11px] font-medium uppercase tracking-wider lg-text-muted">Formkurve (Letzte ${recent.length})</div>
        <div class="text-xs font-medium text-white mt-0.5">${winsCount}S / ${lossesCount}N · <span class="${winsCount >= lossesCount ? 'lg-text-success' : 'lg-text-sec'}">${escapeHtml(trendText)}</span></div>
      </div>
      <span class="text-[10px] lg-text-muted">Älter → Aktuell</span>
    </div>
    <div class="w-full overflow-hidden rounded-[16px] bg-white/[0.05] border border-white/15 px-1 py-1.5 text-white">
      <svg viewBox="0 0 ${W} ${H}" class="w-full h-24 overflow-visible" aria-label="Formkurve">
        <defs>
          <linearGradient id="formCurveGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#1eaa52" stop-opacity="0.30" />
            <stop offset="100%" stop-color="#1eaa52" stop-opacity="0.0" />
          </linearGradient>
        </defs>
        <line x1="${padX}" y1="${midY}" x2="${W - padX}" y2="${midY}" stroke="#ffffff" stroke-opacity="0.18" stroke-width="1" stroke-dasharray="3 3" />
        <path d="${areaD}" fill="url(#formCurveGrad)" />
        <path d="${pathD}" fill="none" stroke="#1eaa52" stroke-width="2.2" stroke-linecap="round" />
        ${dotsSvg}
      </svg>
    </div>
    <div class="flex items-center justify-between gap-1 flex-wrap pt-0.5">${pillsHtml}</div>
  `;
}

function getH2HCandidatePlayers(scope) {
  const matches = scope === 'session' ? state.matches : getAllTimeMatches();
  const map = new Map();
  const addName = raw => {
    const clean = String(raw || '').trim();
    const k = normalizePlayerKey(clean);
    if (clean && k && !map.has(k)) map.set(k, clean);
  };
  state.players.forEach(p => addName(p?.name));
  if (state.currentMatch) {
    [...(state.currentMatch.teamA || []), ...(state.currentMatch.teamB || []), ...(state.currentMatch.bench || [])].forEach(addName);
  }
  matches.forEach(m => {
    [...(m.teamA || []), ...(m.teamB || [])].forEach(addName);
  });
  if (scope === 'session' && map.size < 2) {
    getAllTimeMatches().forEach(m => {
      [...(m.teamA || []), ...(m.teamB || [])].forEach(addName);
    });
  }
  return [...map.entries()].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name));
}

function openH2HModal(preselectKey = '', forcedScope = '') {
  if (!requireLoggedIn()) return;
  h2hState.scope = forcedScope || (standingsViewMode === 'alltime' ? 'alltime' : 'session');
  if (h2hState.scope === 'session' && !state.matches.length && getAllTimeMatches().length) {
    h2hState.scope = 'alltime';
  }
  const candidates = getH2HCandidatePlayers(h2hState.scope);
  if (candidates.length < 2) {
    showToast('Mindestens 2 Spieler für Head-to-Head nötig.');
    return;
  }
  const myKey = currentAccount ? normalizePlayerKey(currentAccount.name) : '';
  if (preselectKey && candidates.some(c => c.key === preselectKey)) {
    h2hState.playerA = preselectKey;
  } else if (!h2hState.playerA || !candidates.some(c => c.key === h2hState.playerA)) {
    h2hState.playerA = candidates.some(c => c.key === myKey) ? myKey : candidates[0].key;
  }
  if (!h2hState.playerB || h2hState.playerB === h2hState.playerA || !candidates.some(c => c.key === h2hState.playerB)) {
    const other = candidates.find(c => c.key !== h2hState.playerA);
    h2hState.playerB = other ? other.key : candidates[0].key;
  }
  renderH2HModal();
  openModalAnimated('h2h-modal');
}

function closeH2HModal() {
  closeModalAnimated('h2h-modal');
}

function setH2HScope(scope) {
  h2hState.scope = scope === 'session' ? 'session' : 'alltime';
  triggerHaptic('selection');
  renderH2HModal();
}

function swapH2HPlayers() {
  const tmp = h2hState.playerA;
  h2hState.playerA = h2hState.playerB;
  h2hState.playerB = tmp;
  triggerHaptic('selection');
  renderH2HModal();
}

function onH2HSelectChange() {
  const selA = document.getElementById('h2h-select-a');
  const selB = document.getElementById('h2h-select-b');
  if (!selA || !selB) return;
  const nextA = selA.value;
  const nextB = selB.value;
  if (nextA === nextB) {
    if (nextA !== h2hState.playerA) h2hState.playerB = h2hState.playerA;
    else h2hState.playerA = h2hState.playerB;
  } else {
    h2hState.playerA = nextA;
    h2hState.playerB = nextB;
  }
  triggerHaptic('selection');
  renderH2HModal();
}

function renderH2HModal() {
  const isAll = h2hState.scope === 'alltime';
  document.getElementById('h2h-scope-alltime').className = `liquid-seg-btn !h-9 !text-xs ${isAll ? 'is-active' : ''}`.trim();
  document.getElementById('h2h-scope-session').className = `liquid-seg-btn !h-9 !text-xs ${!isAll ? 'is-active' : ''}`.trim();
  syncLiquidSegmented(document.getElementById('h2h-scope-alltime')?.closest('.liquid-segmented'));

  const candidates = getH2HCandidatePlayers(h2hState.scope);
  const content = document.getElementById('h2h-content');
  const selA = document.getElementById('h2h-select-a');
  const selB = document.getElementById('h2h-select-b');
  if (!content || !selA || !selB) return;

  if (candidates.length < 2) {
    content.innerHTML = `<div class="glass-subpanel rounded-[20px] p-6 text-center text-xs lg-text-muted">Noch nicht genügend Spieler im gewählten Zeitraum.</div>`;
    return;
  }

  if (!candidates.some(c => c.key === h2hState.playerA)) h2hState.playerA = candidates[0].key;
  if (!candidates.some(c => c.key === h2hState.playerB) || h2hState.playerB === h2hState.playerA) {
    h2hState.playerB = (candidates.find(c => c.key !== h2hState.playerA) || candidates[0]).key;
  }

  selA.innerHTML = candidates.map(c => `<option value="${escapeHtml(c.key)}" ${c.key === h2hState.playerA ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
  selB.innerHTML = candidates.map(c => `<option value="${escapeHtml(c.key)}" ${c.key === h2hState.playerB ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');

  const pA = candidates.find(c => c.key === h2hState.playerA) || candidates[0];
  const pB = candidates.find(c => c.key === h2hState.playerB) || candidates[1];

  document.getElementById('h2h-avatar-a').innerHTML = renderMiniAvatarHtml(pA.name, 'w-14 h-14 text-sm');
  document.getElementById('h2h-avatar-b').innerHTML = renderMiniAvatarHtml(pB.name, 'w-14 h-14 text-sm');

  const matches = isAll ? getAllTimeMatches() : state.matches;
  let winsA = 0, winsB = 0, ptsA = 0, ptsB = 0;
  let duoPlayed = 0, duoWins = 0, duoDiff = 0;
  const directMatches = [];

  matches.forEach(m => {
    const aInTeamA = m.teamA.some(n => normalizePlayerKey(n) === pA.key);
    const aInTeamB = m.teamB.some(n => normalizePlayerKey(n) === pA.key);
    const bInTeamA = m.teamA.some(n => normalizePlayerKey(n) === pB.key);
    const bInTeamB = m.teamB.some(n => normalizePlayerKey(n) === pB.key);

    if ((aInTeamA && bInTeamB) || (aInTeamB && bInTeamA)) {
      const scoreForA = aInTeamA ? m.scoreA : m.scoreB;
      const scoreForB = aInTeamA ? m.scoreB : m.scoreA;
      ptsA += scoreForA;
      ptsB += scoreForB;
      if (scoreForA > scoreForB) winsA++;
      else if (scoreForB > scoreForA) winsB++;
      directMatches.push({ m, scoreForA, scoreForB, teamOfA: aInTeamA ? m.teamA : m.teamB, teamOfB: aInTeamA ? m.teamB : m.teamA });
    } else if ((aInTeamA && bInTeamA) || (aInTeamB && bInTeamB)) {
      duoPlayed++;
      const ourS = aInTeamA ? m.scoreA : m.scoreB;
      const oppS = aInTeamA ? m.scoreB : m.scoreA;
      if (ourS > oppS) duoWins++;
      duoDiff += (ourS - oppS);
    }
  });

  const directTotal = winsA + winsB;
  const pctA = directTotal ? Math.round((winsA / directTotal) * 100) : 50;
  const pctB = directTotal ? 100 - pctA : 50;
  const duoRate = duoPlayed ? Math.round((duoWins / duoPlayed) * 100) : 0;

  const aLeads = winsA > winsB;
  const bLeads = winsB > winsA;
  content.innerHTML = `
    <div class="glass-subpanel rounded-[20px] p-4 space-y-3.5">
      <div class="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider lg-text-muted">
        <span>Direktes Duell</span>
        <span>${directTotal} ${directTotal === 1 ? 'Match' : 'Matches'} gegeneinander</span>
      </div>
      <div class="grid grid-cols-3 items-center text-center">
        <div>
          <div class="nk-display-kpi ${aLeads ? 'lg-text-success' : (bLeads ? 'lg-text-danger' : 'text-white')}">${winsA}</div>
          <div class="text-xs font-medium lg-text-sec truncate mt-1">${escapeHtml(pA.name)}</div>
        </div>
        <div class="text-[11px] font-medium uppercase tracking-wider lg-text-muted">Siege</div>
        <div>
          <div class="nk-display-kpi ${bLeads ? 'lg-text-success' : (aLeads ? 'lg-text-danger' : 'text-white')}">${winsB}</div>
          <div class="text-xs font-medium lg-text-sec truncate mt-1">${escapeHtml(pB.name)}</div>
        </div>
      </div>
      <div class="h-2.5 w-full rounded-full overflow-hidden flex bg-white/[0.08] p-0.5 gap-0.5">
        <div style="width:${pctA}%" class="h-full rounded-l-full ${aLeads ? 'bg-[#1eaa52]' : (bLeads ? 'bg-[#ff3b30]' : 'bg-white')} transition-all duration-500"></div>
        <div style="width:${pctB}%" class="h-full rounded-r-full ${bLeads ? 'bg-[#1eaa52]' : (aLeads ? 'bg-[#ff3b30]' : 'bg-white/40')} transition-all duration-500"></div>
      </div>
      <div class="flex items-center justify-between text-xs tabular-nums lg-text-sec">
        <span>${directTotal ? pctA + '%' : '–'} · ${ptsA} Pkt.</span>
        <span>${ptsB} Pkt. · ${directTotal ? pctB + '%' : '–'}</span>
      </div>
    </div>

    <div class="glass-subpanel rounded-[20px] p-4 flex items-center justify-between gap-3">
      <div class="space-y-1 min-w-0">
        <div class="text-[11px] font-medium uppercase tracking-wider lg-text-muted">Gemeinsam im selben Team</div>
        <div class="text-sm font-medium text-white">${duoPlayed ? `${duoWins}S / ${duoPlayed - duoWins}N (${duoRate}%)` : `Noch kein gemeinsames Spiel${isAll ? '' : ' in dieser Session'}`}</div>
        ${duoPlayed ? `<div class="text-xs ${duoDiff >= 0 ? 'lg-text-success' : 'lg-text-danger'}">Punktedifferenz zusammen: ${duoDiff > 0 ? '+' + duoDiff : duoDiff}</div>` : ''}
      </div>
      <div class="w-12 h-12 rounded-full lg-badge flex items-center justify-center text-white font-medium text-sm shrink-0 tabular-nums">
        ${duoPlayed ? duoRate + '%' : '–'}
      </div>
    </div>

    <div class="space-y-2">
      <div class="px-1 text-[11px] font-medium uppercase tracking-wider lg-text-muted">Letzte direkte Duelle</div>
      ${!directMatches.length
        ? `<div class="glass-subpanel rounded-[20px] p-5 text-center text-xs lg-text-muted">${escapeHtml(pA.name)} und ${escapeHtml(pB.name)} standen sich ${isAll ? 'noch nicht' : 'in der aktuellen Session noch nicht'} gegenüber.</div>`
        : [...directMatches].reverse().slice(0, 12).map(d => {
            const aWon = d.scoreForA > d.scoreForB;
            return `<div class="glass-subpanel rounded-[20px] p-3 flex items-center justify-between gap-2 text-xs">
              <span class="truncate ${aWon ? 'font-medium lg-text-success' : 'lg-text-sec'}">${escapeHtml(d.teamOfA.join(' & '))}</span>
              <span class="px-3 py-1 rounded-full bg-white/[0.08] border border-white/20 font-medium text-white tabular-nums shrink-0">${d.scoreForA} : ${d.scoreForB}</span>
              <span class="truncate text-right ${!aWon ? 'font-medium lg-text-success' : 'lg-text-sec'}">${escapeHtml(d.teamOfB.join(' & '))}</span>
            </div>`;
          }).join('')}
    </div>
  `;
}

/* =========================================================================
 * SESSION RECAP, ARCHIVIERUNG & WHATSAPP-TEILEN
 * ========================================================================= */
function buildSessionRecapText(matches, mode, dateStr = '') {
  const rows = computeStandings(matches, mode, false);
  if (!rows.length) return '';
  const dateSuffix = dateStr ? ' (' + dateStr + ')' : '';
  const roundWord = matches.length === 1 ? 'Runde' : 'Runden';
  const header = `*Berlinistan Padel Recap*${dateSuffix} · ${matches.length} ${roundWord}`;
  const lines = rows.map((r, i) => `${i + 1}. ${r.name} – ${Math.round(r.winRate)}% (${r.wins}S/${r.losses}N, Ø ${formatSignedAvg(r.avgDiff)})`);
  return `${header}\n${lines.join('\n')}`;
}

function shareWhatsAppRecap(){
  const text = buildSessionRecapText(state.matches, state.gameMode);
  if (!text) return showToast('Keine Matches in der aktuellen Session.');
  shareOrCopyText({ title: 'Berlinistan Padel Recap', text, fallbackToast: 'Recap kopiert!' });
}

function archiveCurrentSession(done){
  let archived = null;
  mutateRoom(['archive', 'matches', 'currentMatch'], () => {
    archived = null;
    if (!state.matches.length && !state.currentMatch) return false;
    if (state.matches.length) {
      archived = { id: `arch_${state.matches[0].id}`, date: new Date().toLocaleDateString('de-DE'), timestamp: Date.now(), mode: state.gameMode, matches: [...state.matches] };
      state.archive.push(archived);
    }
    state.matches = []; state.currentMatch = null;
  }, () => done?.(archived));
}

function resetSessionPoints(){
  if(!requireLoggedIn()||!requireTwoTapConfirm('rst_s','Nochmal tippen zum Archivieren'))return;
  archiveCurrentSession(a => { if (a) openSessionRecapModal(a); });
}

function endSession(){
  if(!requireLoggedIn()||isEndingSession)return;
  if(!state.matches.length&&!state.currentMatch)return showToast('Keine laufende Session.');
  isEndingSession=true;
  archiveCurrentSession(a => {
    runViewTransition(() => { renderAll(); switchTab('match', { fromSwipe: true }); });
    if(a)openSessionRecapModal(a);
  });
  isEndingSession=false;
}

function openSessionRecapModal(a){
  lastRecapArchiveId=a.id;
  document.getElementById('recap-modal-sub').textContent=`${a.date} · ${a.matches.length} ${a.matches.length === 1 ? 'Runde' : 'Runden'}`;
  document.getElementById('recap-modal-standings').innerHTML=computeStandings(a.matches,a.mode,false).map((r,i)=>`<div class="glass-subpanel rounded-full px-4 py-2.5 flex justify-between items-center text-xs font-medium text-white"><span>${i+1}. ${escapeHtml(r.name)} <span class="lg-text-sec">(${r.wins}/${r.losses})</span></span><span class="${i===0?'lg-text-success':'text-white'} tabular-nums">${Math.round(r.winRate)}%</span></div>`).join('');
  openModalAnimated('session-recap-modal');
}
function closeSessionRecapModal(){closeModalAnimated('session-recap-modal');}
function shareRecapModalWhatsApp(){
  const arch = state.archive.find(a => a.id === lastRecapArchiveId);
  const matches = arch?.matches?.length ? arch.matches : state.matches;
  const text = buildSessionRecapText(matches, arch?.mode || state.gameMode, arch?.date || '');
  if (!text) return showToast('Keine Matches zum Teilen gefunden.');
  shareOrCopyText({ title: 'Berlinistan Padel Recap', text, fallbackToast: 'Recap kopiert!' });
}

/* =========================================================================
 * TERMINE, GÄSTE & PLATZKOSTEN-SPLITTING
 * ========================================================================= */
function populateEventTimeOptions(){
  const s=document.getElementById('event-time-input');if(!s)return;
  const o=[];
  for(let m=420;m<=1380;m+=30){
    const v=`${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
    o.push(`<option value="${v}"${v==='19:00'?' selected':''}>${v}</option>`);
  }
  s.innerHTML=o.join('');
}
function selectEventDuration(m){
  selectedEventDuration=m;
  [60,90,120].forEach(d=>{
    const b=document.getElementById('dur-btn-'+d);
    if(b)b.className=`liquid-seg-btn !text-xs ${d===m?'is-active':''}`.trim();
  });
  syncLiquidSegmented(document.getElementById('dur-btn-60')?.closest('.liquid-segmented'));
}
function selectEventLocation(l){
  selectedEventLocation=l;
  ['P3 Padel','Hanse Padel'].forEach(x=>{
    const b=document.getElementById(x==='P3 Padel'?'loc-btn-p3':'loc-btn-hanse');
    if(b)b.className=`liquid-seg-btn !text-xs ${x===l?'is-active':''}`.trim();
  });
  syncLiquidSegmented(document.getElementById('loc-btn-p3')?.closest('.liquid-segmented'));
}
function openEventModal(){
  if(!requireLoggedIn())return;
  const d=new Date();
  document.getElementById('event-date-input').value=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  selectEventDuration(90);selectEventLocation('P3 Padel');
  openModalAnimated('event-modal');
}
function closeEventModal(){closeModalAnimated('event-modal');}
function saveNewEvent(){
  if(!requireLoggedIn())return;
  const date=document.getElementById('event-date-input').value,time=document.getElementById('event-time-input').value||'19:00';
  if(!date)return;
  state.events.push({
    id:generateId('ev'),
    date,time,
    duration:selectedEventDuration,
    location:selectedEventLocation,
    createdBy:currentAccount.key,
    createdAt:Date.now(),
    responses:[{name:currentAccount.name,status:'yes',isGuest:false,addedBy:currentAccount.key}],
    billing:{totalPrice:0,payerName:'',paid:{}}
  });
  saveState('events');closeEventModal();renderPlan();renderSmartStartBanner();showToast('Termin erstellt');
}

function setOwnEventResponse(id,st){
  if(!requireLoggedIn())return;
  const ev=state.events.find(e=>e.id===id);if(!ev)return;
  const k=normalizePlayerKey(currentAccount.name);
  const idx=ev.responses.findIndex(r=>!r.isGuest && normalizePlayerKey(r.name)===k);
  if(idx >= 0){
    if (ev.responses[idx].status === st) {
      ev.responses.splice(idx, 1);
      showToast('Antwort zurückgezogen');
    } else {
      ev.responses[idx].status = st;
    }
  } else {
    ev.responses.push({name:currentAccount.name,status:st,isGuest:false,addedBy:currentAccount.key});
  }
  saveState('events');renderPlan();renderSmartStartBanner();
}

function handleAddEventGuest(e, explicitId) {
  e.preventDefault();
  if (!requireLoggedIn()) return;
  const eventId = explicitId || e.currentTarget?.dataset?.evId;
  const ev = state.events.find(x => x.id === eventId);
  if (!ev) return;
  const input = e.currentTarget.querySelector('input');
  const guestName = String(input?.value || '').trim();
  if (guestName.length < 2) return showToast('Bitte Gastnamen eingeben.');
  const k = normalizePlayerKey(guestName);
  if (ev.responses.some(r => normalizePlayerKey(r.name) === k)) {
    return showToast('Name ist beim Termin bereits eingetragen.');
  }
  ev.responses.push({ name: guestName, status: 'yes', isGuest: true, addedBy: currentAccount.key });
  if (input) {
    input.value = '';
    try { input.blur(); } catch (_) {}
  }
  document.body.classList.add('is-keyboard-open');
  syncBottomNavVisibility();
  if (typeof window.__syncKeyboardState === 'function') window.__syncKeyboardState(400);
  saveState('events');
  renderPlan();
  renderSmartStartBanner();
  showToast(`Gast "${guestName}" hinzugefügt`);
}

function removeEventGuest(eventId, guestName) {
  if (!requireLoggedIn()) return;
  const ev = state.events.find(x => x.id === eventId);
  if (!ev) return;
  const k = normalizePlayerKey(guestName);
  const target = ev.responses.find(r => r.isGuest && normalizePlayerKey(r.name) === k);
  if (!target) return;
  if (target.addedBy && target.addedBy !== currentAccount.key && ev.createdBy && ev.createdBy !== currentAccount.key) {
    return showToast('Nur vom Ersteller des Gastes oder Termins entfernbar.');
  }
  ev.responses = ev.responses.filter(r => !(r.isGuest && normalizePlayerKey(r.name) === k));
  saveState('events');
  renderPlan();
  renderSmartStartBanner();
}

function applyEventPlayersToSession(id,auto){
  if(!requireLoggedIn())return;
  const ev=state.events.find(e=>e.id===id);
  const yes=(ev?.responses||[]).filter(r=>r.status==='yes').map(r=>r.name);
  if(yes.length<4)return showToast('Mindestens 4 Zusagen nötig.');
  const set=new Set(yes.map(normalizePlayerKey));
  state.players.forEach(p=>p.active=set.has(normalizePlayerKey(p.name)));
  yes.forEach(n=>{
    if(!state.players.some(p=>normalizePlayerKey(p.name)===normalizePlayerKey(n))) {
      state.players.push({id:generateId('p'),name:n,active:true,createdBy:currentAccount.key});
    }
  });
  state.currentMatch=null;state.previewSeed++;ensureCurrentMatch(true);
  if(auto&&state.currentMatch){state.currentMatch.status='live';state.currentMatch.timer={running:true,startedAt:getNow(),elapsedMs:0};}
  standingsViewMode = 'session';
  saveState(['players', 'currentMatch', 'previewSeed']);renderAll();switchTab('match');
}

function deleteEvent(id){
  if(!requireLoggedIn()||!requireTwoTapConfirm('de_'+id,'Nochmal tippen zum Löschen'))return;
  state.events=state.events.filter(e=>e.id!==id);
  saveState('events');renderPlan();renderSmartStartBanner();
}

function renderPlan(){
  const evs=[...(state.events||[])].sort((a,b)=>`${b.date||''} ${b.time||''}`.localeCompare(`${a.date||''} ${a.time||''}`) || (Number(b.createdAt)||0) - (Number(a.createdAt)||0));
  document.getElementById('plan-count-sub').textContent=`${evs.length} geplant`;
  const myKey = currentAccount ? normalizePlayerKey(currentAccount.name) : '';
  document.getElementById('events-list').innerHTML=!evs.length
    ? `<div class="pt-card p-6 text-center text-xs lg-text-muted">Keine Termine geplant.</div>`
    : evs.map(e=>{
      const yes = e.responses.filter(r=>r.status==='yes');
      const no = e.responses.filter(r=>r.status==='no');
      const myResp = myKey ? e.responses.find(r=>!r.isGuest && normalizePlayerKey(r.name)===myKey)?.status : null;
      const tot=Number(e.billing?.totalPrice)||0, pp=(tot>0&&yes.length)?tot/yes.length:0;

      const yesHtml = yes.length
        ? yes.map(r => r.isGuest
          ? `<span class="lg-badge inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium"><span>${escapeHtml(r.name)} (Gast)</span><button type="button" data-ev-id="${escapeHtml(e.id)}" data-guest="${escapeHtml(r.name)}" onclick="removeEventGuest(this.dataset.evId,this.dataset.guest)" aria-label="Gast entfernen" class="ml-0.5 lg-text-sec hover:text-[#ff3b30] inline-flex items-center">${IOS_ICONS.xmarkSm}</button></span>`
          : `<span class="lg-pill-success inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium">${escapeHtml(r.name)}</span>`
        ).join(' ')
        : '<span class="lg-text-muted">–</span>';

      return `<div class="pt-card lg-tint-billing p-4 space-y-3.5">
        <div class="flex justify-between items-start gap-2">
          <div>
            <div class="text-sm font-medium text-white">${escapeHtml(e.date)} · <span class="lg-text-sec">${escapeHtml(e.location)}</span></div>
            <div class="text-xs lg-text-sec mt-0.5">${escapeHtml(e.time)} Uhr · ${e.duration} min</div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="openBillingModal(this.dataset.evId)" class="tap-btn px-3.5 h-8 rounded-full text-xs font-medium tabular-nums ${pp>0?'lg-pill-success':'lg-btn-glass'}">${pp>0?`${pp.toFixed(2)} € / P`:'Platzkosten'}</button>
            <button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="deleteEvent(this.dataset.evId)" aria-label="Termin löschen" class="tap-btn w-8 h-8 rounded-full lg-pill-danger inline-flex items-center justify-center">${IOS_ICONS.xmarkSm}</button>
          </div>
        </div>
        <div class="space-y-1.5 text-xs">
          <div class="flex flex-wrap items-center gap-1.5"><span class="font-medium lg-text-success mr-0.5">Dabei (${yes.length}):</span>${yesHtml}</div>
          ${no.length ? `<div class="text-[11px] lg-text-sec"><span class="font-medium lg-text-danger mr-1.5">Abgesagt (${no.length}):</span>${no.map(r=>escapeHtml(r.name)).join(', ')}</div>` : ''}
        </div>
        <div class="flex gap-2">
          <button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="setOwnEventResponse(this.dataset.evId,'yes')" class="tap-btn flex-1 h-10 rounded-full text-xs font-medium inline-flex items-center justify-center gap-1.5 ${myResp==='yes'?'bg-[#1eaa52] text-[#07120b] border border-[#1eaa52] shadow-md':'lg-pill-success'}">${IOS_ICONS.checkSm}<span>Dabei</span></button>
          <button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="setOwnEventResponse(this.dataset.evId,'no')" class="tap-btn flex-1 h-10 rounded-full text-xs font-medium inline-flex items-center justify-center gap-1.5 ${myResp==='no'?'lg-pill-danger-solid shadow-md':'lg-pill-danger'}">${IOS_ICONS.xmarkSm}<span>Absagen</span></button>
        </div>
        <form data-ev-id="${escapeHtml(e.id)}" onsubmit="handleAddEventGuest(event)" class="flex gap-1.5">
          <input type="text" maxlength="16" placeholder="+ Gast ohne Account..." class="glass-input flex-1 h-10 px-4 rounded-full text-xs font-normal" />
          <button type="submit" class="tap-btn lg-btn-glass px-4 h-10 rounded-full text-xs font-medium shrink-0">+ Gast</button>
        </form>
        ${yes.length>=4?`<button type="button" data-ev-id="${escapeHtml(e.id)}" onclick="applyEventPlayersToSession(this.dataset.evId,true)" class="tap-btn lg-btn-primary w-full h-11 rounded-full text-xs font-medium inline-flex items-center justify-center gap-1.5"><span>Übernehmen &amp; starten</span>${IOS_ICONS.arrowRight}</button>`:''}
      </div>`;
    }).join('');
}

const sanitizePayPalHandle = r => String(r||'').trim().replace(/^https?:\/\/(www\.)?paypal\.me\//i,'').replace(/[^a-zA-Z0-9._-]/g,'').slice(0,40);
const buildPayPalLink = (h,a) => { const c=sanitizePayPalHandle(h); if(!c)return ''; return a>0?`https://paypal.me/${encodeURIComponent(c)}/${Number(a).toFixed(2)}EUR`:`https://paypal.me/${encodeURIComponent(c)}`; };

function openBillingModal(id){
  if(!requireLoggedIn())return;
  const e=state.events.find(x=>x.id===id);if(!e)return;
  e.billing=e.billing||{totalPrice:0,payerName:'',paid:{}};
  activeBillingEventId=id;billingQrVisible=false;
  document.getElementById('billing-price-input').value=e.billing.totalPrice>0?String(e.billing.totalPrice):'';
  renderBillingModal();openModalAnimated('billing-modal');
}
function closeBillingModal(){activeBillingEventId=null;billingQrVisible=false;closeModalAnimated('billing-modal');}
function handleBillingPriceInput(v){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  const p=parseFloat(String(v).replace(',','.'));
  e.billing.totalPrice=!isNaN(p)&&p>=0?Math.round(p*100)/100:0;
  saveState('events');renderBillingModal();renderPlan();
}
function setBillingQuickPrice(a){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  e.billing.totalPrice=a;
  document.getElementById('billing-price-input').value=String(a);
  saveState('events');renderBillingModal();renderPlan();
}
function selectBillingPayer(n){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  e.billing.payerName=String(n||'');
  const pk = normalizePlayerKey(e.billing.payerName);
  if (!state.paypalHandles[pk]) {
    const known = getPlayerPayPalHandle(e.billing.payerName);
    if (known) {
      state.paypalHandles[pk] = known;
      saveState(['events', 'paypalHandles']);
      renderBillingModal();
      return;
    }
  }
  saveState('events');renderBillingModal();
}
function handleBillingPayPalHandleInput(v){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e?.billing.payerName)return;
  const c=sanitizePayPalHandle(v);
  state.paypalHandles[normalizePlayerKey(e.billing.payerName)]=c;
  if(currentAccount&&isOwnName(e.billing.payerName)){currentAccount.paypalHandle=c;persistAccountToCloud();}
  saveState('paypalHandles');renderBillingModal();
}
function toggleBillingPaid(n){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  const k=normalizePlayerKey(n);
  e.billing.paid[k]=!e.billing.paid[k];
  saveState('events');renderBillingModal();
}
function renderBillingModal(){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  const yes=e.responses.filter(r=>r.status==='yes').map(r=>r.name), tot=Number(e.billing.totalPrice)||0, pp=tot>0&&yes.length?tot/yes.length:0;
  const payer=e.billing.payerName||'', pk=normalizePlayerKey(payer), h=getPlayerPayPalHandle(payer), link=buildPayPalLink(h,pp);
  document.getElementById('billing-modal-sub').textContent=`${e.date} · ${e.time} (${yes.length})`;
  document.getElementById('billing-per-person-badge').textContent=`${pp.toFixed(2)} € / P`;

  const cand=[...new Set([...yes,...(currentAccount?[currentAccount.name]:[])])];
  document.getElementById('billing-payer-chips').innerHTML=cand.map(n=>`<button type="button" data-payer="${escapeHtml(n)}" onclick="selectBillingPayer(this.dataset.payer)" class="tap-btn px-3.5 py-1.5 rounded-full text-xs font-medium ${normalizePlayerKey(n)===pk?'lg-btn-primary':'lg-btn-glass lg-text-sec'}">${escapeHtml(n)}</button>`).join('');

  const box=document.getElementById('billing-paypal-box'), inp=document.getElementById('billing-handle-input');
  box.classList.toggle('hidden',!payer);
  if(payer){
    document.getElementById('billing-handle-label').textContent=`PayPal.Me von ${payer}`;
    if(document.activeElement!==inp)inp.value=h;
  }

  let pc=0;
  document.getElementById('billing-checklist').innerHTML=yes.map(n=>{
    const k=normalizePlayerKey(n),paid=k===pk||Boolean(e.billing.paid[k]);
    if(paid)pc++;
    const paidHtml = paid
      ? `<span class="inline-flex items-center gap-1 lg-text-success"><span>Bezahlt</span>${IOS_ICONS.checkSm}</span>`
      : `<span class="lg-text-danger tabular-nums">${pp.toFixed(2)} € offen</span>`;
    return `<div data-player="${escapeHtml(n)}" onclick="toggleBillingPaid(this.dataset.player)" class="tap-btn cursor-pointer rounded-full px-4 py-2.5 flex justify-between items-center text-xs ${paid?'lg-pill-success':'glass-subpanel'}"><span class="font-medium text-white">${escapeHtml(n)}</span><span class="font-medium">${paidHtml}</span></div>`;
  }).join('');

  document.getElementById('billing-paid-summary').textContent=`${pc}/${yes.length}`;
  document.getElementById('billing-paypal-btn').disabled=!link||pp<=0;
  document.getElementById('billing-qr-btn').disabled=!link||pp<=0;
  document.getElementById('billing-share-btn').disabled=pp<=0;

  const qb=document.getElementById('billing-qr-box'),qc=document.getElementById('billing-qr-container');
  if(billingQrVisible&&link){
    qb.classList.remove('hidden');qc.innerHTML='';
    if(typeof QRCode!=='undefined')new QRCode(qc,{text:link,width:160,height:160});
    document.getElementById('billing-qr-caption').textContent=`${pp.toFixed(2)} € an ${payer}`;
  }else qb.classList.add('hidden');
}
function openBillingPayPalLink(){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  const yes=e.responses.filter(r=>r.status==='yes').length;
  const l=buildPayPalLink(getPlayerPayPalHandle(e.billing.payerName),yes?(e.billing.totalPrice||0)/yes:0);
  if(l)window.open(l,'_blank','noopener');
}
function toggleBillingQR(){billingQrVisible=!billingQrVisible;renderBillingModal();}
function shareBillingWhatsApp(){
  const e=state.events.find(x=>x.id===activeBillingEventId);if(!e)return;
  const yes=e.responses.filter(r=>r.status==='yes').map(r=>r.name),tot=Number(e.billing.totalPrice)||0;
  if(!tot||!yes.length)return;
  const pp=tot/yes.length,l=buildPayPalLink(getPlayerPayPalHandle(e.billing.payerName),pp);
  const payerPart = e.billing.payerName ? ' an ' + e.billing.payerName : '';
  const linkPart = l ? '\n' + l : '';
  const t=`Platzkosten (${e.date}, ${e.location}): ${tot.toFixed(2)} € ÷ ${yes.length} = ${pp.toFixed(2)} € / Person${payerPart}${linkPart}`;
  shareOrCopyText({ title: 'Padel Platzkosten', text: t, fallbackToast: 'Kopiert!' });
}

/* =========================================================================
 * RÄUME, EINSTELLUNGEN, AUTO-SESSION & SWIPE-GESTEN
 * ========================================================================= */
function openRoomModal(){document.getElementById('room-modal-input').value=currentRoom;renderRecentRooms();openModalAnimated('room-modal');}
function closeRoomModal(){closeModalAnimated('room-modal');}
function selectRoomFromChip(code) {
  closeRoomModal();
  if (code && code !== currentRoom) connectToRoom(code);
}
function renderRecentRooms(){
  const r=getRecentRooms(),s=document.getElementById('recent-rooms-section'),el=document.getElementById('recent-rooms-list');
  if(!r.length){s.classList.add('hidden');return;}
  s.classList.remove('hidden');
  el.innerHTML=r.map(c=>`<div data-room="${escapeHtml(c)}" onclick="selectRoomFromChip(this.dataset.room)" class="tap-btn cursor-pointer inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium ${c===currentRoom?'lg-btn-primary':'lg-btn-glass lg-text-sec'}"><span>${escapeHtml(c)}</span>${c!==currentRoom?`<button type="button" data-room="${escapeHtml(c)}" onclick="removeRecentRoom(this.dataset.room,event)" aria-label="Raum entfernen" class="inline-flex items-center opacity-75 hover:opacity-100 hover:text-[#ff3b30]">${IOS_ICONS.xmarkSm}</button>`:''}</div>`).join('');
}
function saveRoomModal(){const c=sanitizeRoomCode(document.getElementById('room-modal-input').value);closeRoomModal();connectToRoom(c);}
function shareRoomLink(){
  const u=new URL(location.href);
  u.searchParams.set('room',currentRoom);
  shareOrCopyText({ title: `Berlinistan Padel · ${currentRoom}`, url: u.toString(), fallbackToast: 'Link kopiert!' });
}

async function requestWakeLockSilent() {
  if (!wakeLockDesired || wakeLockSentinel || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
      renderSettingsIndicators();
    });
    renderSettingsIndicators();
  } catch (_) {}
}

async function toggleWakeLock(){
  if(wakeLockSentinel || wakeLockDesired){
    wakeLockDesired = false;
    try { localStorage.removeItem(WAKELOCK_PREF_KEY); } catch(_){}
    if (wakeLockSentinel) { try{await wakeLockSentinel.release();}catch(_){} wakeLockSentinel=null; }
    renderSettingsIndicators();
    showToast('Display-Wachhalten deaktiviert');
    return;
  }
  if(!('wakeLock' in navigator))return showToast('Auf diesem iOS-Gerät nicht unterstützt.');
  try{
    wakeLockDesired = true;
    try { localStorage.setItem(WAKELOCK_PREF_KEY, '1'); } catch(_){}
    wakeLockSentinel=await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release',()=>{wakeLockSentinel=null;renderSettingsIndicators();});
    renderSettingsIndicators();showToast('Display bleibt wach ✓');
  }catch(_){
    wakeLockDesired = false;
    showToast('Konnte Display-Sperre nicht aktivieren.');
  }
}

async function forceAppUpdate(){
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.unregister()));
    }
    if (window.caches?.keys) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch (_) {}
  const u=new URL(location.href);
  u.searchParams.set('v',String(Date.now()));
  location.replace(u.toString());
}
function toggleSettingsBackup(){const b=document.getElementById('settings-backup-box'),c=document.getElementById('settings-backup-chevron');const h=b.classList.toggle('hidden');c?.classList.toggle('is-open',!h);}
function exportBackupJSON(){const j=JSON.stringify(state,null,2);document.getElementById('json-backup-input').value=j;copyTextFallback(j);showToast('JSON kopiert!');}
function importBackupJSON(){
  if(!requireLoggedIn())return;
  let data;
  try{data=JSON.parse(document.getElementById('json-backup-input').value);}catch(_){return showToast('Ungültiges JSON.');}
  if(!data||!data.players)return showToast('Das ist kein Backup dieser App.');
  if(!requireTwoTapConfirm('import','Überschreibt den ganzen Raum. Nochmal tippen.'))return;
  state=normalizeState(data);saveState();renderAll();showToast('Importiert!');
}

function checkAutoSessionSchedule(){
  if(!currentAccount||isSwitchingRoom)return;
  const now=new Date(), today=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`, nowMin=now.getHours()*60+now.getMinutes();
  let marks={}; try{marks=JSON.parse(localStorage.getItem(AUTO_SESSION_STORAGE_KEY)||'{}')||{};}catch(_){}
  (state.events||[]).forEach(e=>{
    if(e.date!==today||!e.time?.includes(':'))return;
    const[h,m]=e.time.split(':').map(Number); if(isNaN(h)||isNaN(m))return;
    const st=h*60+m, en=st+(Number(e.duration)||90), yes=e.responses.filter(r=>r.status==='yes');
    const sk=`${currentRoom}:${e.id}:start`, ek=`${currentRoom}:${e.id}:end`;

    if(nowMin>=st&&nowMin<en&&!marks[sk]&&yes.length>=4&&!state.currentMatch&&!state.matches.length){
      marks[sk]=Date.now();
      try { localStorage.setItem(AUTO_SESSION_STORAGE_KEY,JSON.stringify(marks)); } catch(_){}
      applyEventPlayersToSession(e.id,true);
    }

    // Schonende Auto-Archivierung: bricht niemals aktive ('live') Ballwechsel oder freie Abend-Sessions ab
    if(marks[sk]&&nowMin>=en&&nowMin<=en+20&&!marks[ek]&&state.matches.length&&state.currentMatch?.status!=='live'){
      marks[ek]=Date.now();
      try { localStorage.setItem(AUTO_SESSION_STORAGE_KEY,JSON.stringify(marks)); } catch(_){}
      endSession();
    }
  });
}

/* 60fps 1:1 Horizontal-Swipe für Haupt-Tabs (Match <-> Tabelle <-> Planen)
 * & Edge-bewusste Sub-Tabs (Session <-> Ewige Tabelle) mit synchronem Pill-Morphing */
function initTabSwipeNavigation(){
  const main = document.getElementById('main-tab-viewport') || document.querySelector('main');
  if (!main) return;

  const SPRING = 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)';
  let rafId = null;
  let snapTimer = null;

  let g = {
    active: false,
    locked: false,
    mode: 'main', // 'main' | 'subtab'
    startX: 0,
    startY: 0,
    lastX: 0,
    prevX: 0,
    lastTime: 0,
    vx: 0,
    width: 390,
    curIdx: 0,
    peekIdx: -1,
    curEl: null,
    peekEl: null,
    segThumb: null,
    segX0: 0,
    segX1: 0
  };

  const resetPanels = () => {
    if (snapTimer) { clearTimeout(snapTimer); snapTimer = null; }
    TAB_ORDER.forEach(t => {
      const el = document.getElementById('view-' + t);
      if (!el) return;
      el.classList.remove('tab-panel-peek', 'is-swiping');
      el.style.transition = '';
      el.style.transform = '';
      el.classList.toggle('hidden', t !== activeTab);
    });
    const sp = document.getElementById('standings-session-panel');
    const ap = document.getElementById('standings-alltime-panel');
    if (sp && ap) {
      const all = !hasRunningSession() || standingsViewMode === 'alltime';
      [sp, ap].forEach(p => {
        p.classList.remove('subtab-panel-peek', 'is-swiping');
        p.style.transition = '';
        p.style.transform = '';
      });
      sp.classList.toggle('hidden', all);
      ap.classList.toggle('hidden', !all);
    }
    const pill = document.getElementById('bnav-liquid-pill');
    const nav = document.getElementById('bottom-tab-nav');
    if (pill) {
      pill.classList.remove('is-dragging');
      pill.style.removeProperty('--pill-sx');
      pill.style.removeProperty('--pill-sy');
    }
    if (nav) {
      const idx = TAB_ORDER.indexOf(activeTab);
      nav.style.setProperty('--nav-idx', String(idx));
      nav.style.setProperty('--nav-progress', String(idx));
    }
    if (g.segThumb) {
      g.segThumb.classList.remove('is-dragging');
      g.segThumb.style.setProperty('--seg-sx', '1');
      g.segThumb.style.setProperty('--seg-sy', '1');
    }
  };

  const isScrollableXTarget = target => {
    const scroller = target?.closest?.('.overflow-x-auto');
    if (!scroller) return false;
    return scroller.scrollWidth > scroller.clientWidth + 4;
  };

  const setupSubtabPeek = (dir) => {
    // dir: -1 => swipe left (Session -> Alltime), +1 => swipe right (Alltime -> Session)
    const sp = document.getElementById('standings-session-panel');
    const ap = document.getElementById('standings-alltime-panel');
    const sw = document.getElementById('standings-view-switch');
    const btnS = document.getElementById('standings-tab-session');
    const btnA = document.getElementById('standings-tab-alltime');
    if (!sp || !ap || !sw || !btnS || !btnA) return false;

    const fromAll = standingsViewMode === 'alltime';
    g.curIdx = fromAll ? 1 : 0;
    g.peekIdx = fromAll ? 0 : 1;
    g.curEl = fromAll ? ap : sp;
    g.peekEl = fromAll ? sp : ap;
    g.width = Math.max(240, document.getElementById('standings-subtab-viewport')?.clientWidth || main.clientWidth || 360);
    g.segThumb = sw.querySelector('.liquid-seg-thumb');
    g.segX0 = btnS.offsetLeft;
    g.segX1 = btnA.offsetLeft;

    g.curEl.classList.add('is-swiping');
    g.curEl.style.transition = 'none';
    g.peekEl.classList.remove('hidden');
    g.peekEl.classList.add('subtab-panel-peek', 'is-swiping');
    g.peekEl.style.transition = 'none';
    if (g.segThumb) g.segThumb.classList.add('is-dragging');
    return true;
  };

  const setupMainPeek = (dx) => {
    const curIdx = TAB_ORDER.indexOf(activeTab);
    const wantIdx = dx < 0 ? curIdx + 1 : curIdx - 1;
    const validNeighbor = wantIdx >= 0 && wantIdx < TAB_ORDER.length;
    g.curIdx = curIdx;
    g.peekIdx = validNeighbor ? wantIdx : -1;
    g.width = Math.max(260, main.clientWidth || window.innerWidth || 390);
    g.curEl = document.getElementById('view-' + TAB_ORDER[curIdx]);
    g.peekEl = validNeighbor ? document.getElementById('view-' + TAB_ORDER[wantIdx]) : null;

    if (g.curEl) {
      g.curEl.classList.add('is-swiping');
      g.curEl.style.transition = 'none';
    }
    if (g.peekEl) {
      renderTabContent(TAB_ORDER[wantIdx]);
      g.peekEl.classList.remove('hidden', 'tab-anim-left', 'tab-anim-right');
      g.peekEl.classList.add('tab-panel-peek', 'is-swiping');
      g.peekEl.style.transition = 'none';
    }
    const pill = document.getElementById('bnav-liquid-pill');
    if (pill) pill.classList.add('is-dragging');
  };

  const applyFrame = () => {
    rafId = null;
    if (!g.active || !g.locked) return;
    const rawDx = g.lastX - g.startX;
    const w = g.width;

    if (g.mode === 'subtab') {
      // Session (0) -> Alltime (1): rawDx < 0; Alltime (1) -> Session (0): rawDx > 0
      const isLeft = g.curIdx === 0;
      let dx = rawDx;
      if (isLeft && dx > 0) dx = dx * 0.22;
      if (!isLeft && dx < 0) dx = dx * 0.22;
      dx = Math.max(-w, Math.min(w, dx));
      const basePeek = isLeft ? w : -w;
      if (g.curEl) g.curEl.style.transform = `translate3d(${dx}px, 0, 0)`;
      if (g.peekEl) g.peekEl.style.transform = `translate3d(${basePeek + dx}px, 0, 0)`;

      const progress = Math.max(0, Math.min(1, g.curIdx - dx / w));
      if (g.segThumb) {
        const segX = g.segX0 + (g.segX1 - g.segX0) * progress;
        const stretch = Math.min(0.10, Math.abs(dx / w) * 0.14);
        g.segThumb.style.setProperty('--seg-x', `${segX.toFixed(1)}px`);
        g.segThumb.style.setProperty('--seg-sx', String((1 + stretch).toFixed(3)));
        g.segThumb.style.setProperty('--seg-sy', String((1 - stretch * 0.45).toFixed(3)));
      }
      return;
    }

    // Main-Tab 1:1 tracking
    const wantIdx = rawDx < 0 ? g.curIdx + 1 : g.curIdx - 1;
    if (wantIdx !== g.peekIdx && wantIdx >= 0 && wantIdx < TAB_ORDER.length) {
      if (g.peekEl) {
        g.peekEl.classList.remove('tab-panel-peek', 'is-swiping');
        g.peekEl.classList.add('hidden');
        g.peekEl.style.transform = '';
      }
      g.peekIdx = wantIdx;
      g.peekEl = document.getElementById('view-' + TAB_ORDER[wantIdx]);
      if (g.peekEl) {
        renderTabContent(TAB_ORDER[wantIdx]);
        g.peekEl.classList.remove('hidden', 'tab-anim-left', 'tab-anim-right');
        g.peekEl.classList.add('tab-panel-peek', 'is-swiping');
        g.peekEl.style.transition = 'none';
      }
    }

    const atEdge = (rawDx > 0 && g.curIdx === 0) || (rawDx < 0 && g.curIdx === TAB_ORDER.length - 1);
    const dx = atEdge ? rawDx * 0.24 : Math.max(-w, Math.min(w, rawDx));
    if (g.curEl) g.curEl.style.transform = `translate3d(${dx}px, 0, 0)`;
    if (g.peekEl && !atEdge) {
      const basePeek = g.peekIdx > g.curIdx ? w : -w;
      g.peekEl.style.transform = `translate3d(${basePeek + dx}px, 0, 0)`;
    }

    const nav = document.getElementById('bottom-tab-nav');
    const pill = document.getElementById('bnav-liquid-pill');
    if (nav) {
      const rawProgress = g.curIdx - dx / w;
      const clampedProgress = Math.max(-0.14, Math.min(TAB_ORDER.length - 1 + 0.14, rawProgress));
      nav.style.setProperty('--nav-progress', clampedProgress.toFixed(4));
    }
    if (pill) {
      const stretch = Math.min(0.11, Math.abs(dx / w) * 0.16);
      pill.style.setProperty('--pill-sx', String((1 + stretch).toFixed(3)));
      pill.style.setProperty('--pill-sy', String((1 - stretch * 0.45).toFixed(3)));
    }
  };

  main.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    if (e.target.closest('.pt-modal-backdrop:not(.hidden),#login-gate-screen:not(.hidden),input,textarea,select,label.padel-ball-btn,.liquid-segmented')) {
      g.active = false;
      return;
    }
    if (isScrollableXTarget(e.target)) {
      g.active = false;
      return;
    }
    if (snapTimer) resetPanels();
    const t = e.touches[0];
    const now = performance.now();
    g = {
      active: true,
      locked: false,
      mode: 'main',
      startX: t.clientX,
      startY: t.clientY,
      lastX: t.clientX,
      prevX: t.clientX,
      lastTime: now,
      vx: 0,
      width: Math.max(260, main.clientWidth || window.innerWidth || 390),
      curIdx: TAB_ORDER.indexOf(activeTab),
      peekIdx: -1,
      curEl: null,
      peekEl: null,
      segThumb: null,
      segX0: 0,
      segX1: 0
    };
  }, { passive: true });

  main.addEventListener('touchmove', e => {
    if (!g.active || e.touches.length !== 1) return;
    const t = e.touches[0];
    const now = performance.now();
    const dt = Math.max(8, now - g.lastTime);
    const instVx = (t.clientX - g.lastX) / dt;
    g.vx = g.vx * 0.55 + instVx * 0.45;
    g.prevX = g.lastX;
    g.lastX = t.clientX;
    g.lastTime = now;

    const dx = t.clientX - g.startX;
    const dy = t.clientY - g.startY;

    if (!g.locked) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.15) {
        g.active = false;
        return;
      }
      g.locked = true;
      // Edge-bewusste Sub-Tab-Entscheidung im Tabelle-Tab
      const canSubtabSwipe = activeTab === 'standings' && hasRunningSession();
      const subSwipeLeft = canSubtabSwipe && standingsViewMode === 'session' && dx < 0;
      const subSwipeRight = canSubtabSwipe && standingsViewMode === 'alltime' && dx > 0;
      if (subSwipeLeft || subSwipeRight) {
        g.mode = 'subtab';
        if (!setupSubtabPeek(dx < 0 ? -1 : 1)) {
          g.mode = 'main';
          setupMainPeek(dx);
        }
      } else {
        g.mode = 'main';
        setupMainPeek(dx);
      }
    }

    if (!rafId) {
      rafId = requestAnimationFrame(applyFrame);
    }
  }, { passive: true });

  const endSwipe = () => {
    if (!g.active) return;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    const wasLocked = g.locked;
    const dx = g.lastX - g.startX;
    const vx = g.vx;
    const w = g.width;
    g.active = false;
    g.locked = false;
    if (!wasLocked) return;

    const fastFlick = Math.abs(vx) > 0.42 && Math.abs(dx) > 20 && (Math.sign(vx) === Math.sign(dx));
    const farEnough = Math.abs(dx) > w * 0.25;

    if (g.mode === 'subtab') {
      const isLeft = g.curIdx === 0;
      const rightDir = (isLeft && dx < 0) || (!isLeft && dx > 0);
      const shouldCommit = rightDir && (farEnough || fastFlick);
      const targetOut = isLeft ? -w : w;
      const basePeek = isLeft ? w : -w;

      if (g.curEl) {
        g.curEl.style.transition = SPRING;
        g.curEl.style.transform = shouldCommit ? `translate3d(${targetOut}px, 0, 0)` : 'translate3d(0, 0, 0)';
      }
      if (g.peekEl) {
        g.peekEl.style.transition = SPRING;
        g.peekEl.style.transform = shouldCommit ? 'translate3d(0, 0, 0)' : `translate3d(${basePeek}px, 0, 0)`;
      }
      if (g.segThumb) {
        g.segThumb.classList.remove('is-dragging');
        g.segThumb.style.setProperty('--seg-sx', '1');
        g.segThumb.style.setProperty('--seg-sy', '1');
        const nextIdx = shouldCommit ? g.peekIdx : g.curIdx;
        g.segThumb.style.setProperty('--seg-x', `${nextIdx === 0 ? g.segX0 : g.segX1}px`);
      }

      if (shouldCommit) {
        standingsViewMode = g.peekIdx === 1 ? 'alltime' : 'session';
        triggerHaptic('selection', false);
        const all = standingsViewMode === 'alltime';
        document.getElementById('standings-tab-session').className = `liquid-seg-btn ${!all ? 'is-active' : ''}`.trim();
        document.getElementById('standings-tab-alltime').className = `liquid-seg-btn ${all ? 'is-active' : ''}`.trim();
      }

      snapTimer = setTimeout(() => {
        snapTimer = null;
        resetPanels();
        syncStandingsViewUI(true);
      }, 320);
      return;
    }

    // Main-Tab release
    const hasNeighbor = g.peekIdx >= 0 && g.peekIdx < TAB_ORDER.length && g.peekEl;
    const rightDir = hasNeighbor && ((g.peekIdx > g.curIdx && dx < 0) || (g.peekIdx < g.curIdx && dx > 0));
    const shouldCommit = rightDir && (farEnough || fastFlick);
    const targetTabIdx = shouldCommit ? g.peekIdx : g.curIdx;
    const targetOut = g.peekIdx > g.curIdx ? -w : w;
    const basePeek = g.peekIdx > g.curIdx ? w : -w;

    if (g.curEl) {
      g.curEl.style.transition = SPRING;
      g.curEl.style.transform = shouldCommit ? `translate3d(${targetOut}px, 0, 0)` : 'translate3d(0, 0, 0)';
    }
    if (g.peekEl) {
      g.peekEl.style.transition = SPRING;
      g.peekEl.style.transform = shouldCommit ? 'translate3d(0, 0, 0)' : `translate3d(${basePeek}px, 0, 0)`;
    }

    const nav = document.getElementById('bottom-tab-nav');
    const pill = document.getElementById('bnav-liquid-pill');
    if (pill) {
      pill.classList.remove('is-dragging');
      pill.style.removeProperty('--pill-sx');
      pill.style.removeProperty('--pill-sy');
    }
    if (nav) {
      nav.style.setProperty('--nav-idx', String(targetTabIdx));
      nav.style.setProperty('--nav-progress', String(targetTabIdx));
    }

    if (shouldCommit) {
      activeTab = TAB_ORDER[targetTabIdx];
      TAB_ORDER.forEach(t => {
        document.getElementById('bnav-' + t)?.classList.toggle('is-glass-active', t === activeTab);
      });
      triggerHaptic('selection', false);
    }

    snapTimer = setTimeout(() => {
      snapTimer = null;
      resetPanels();
      if (shouldCommit) {
        if (window.scrollY > 4) window.scrollTo(0, 0);
        requestAnimationFrame(() => syncAllLiquidSegmented(true));
      }
    }, 320);
  };

  main.addEventListener('touchend', endSwipe, { passive: true });
  main.addEventListener('touchcancel', endSwipe, { passive: true });
}

/* Native iOS 1:1 Swipe-Down-to-Close für alle Bottom-Sheets & Avatar-Lightbox */
function initSheetSwipeToDismiss() {
  document.querySelectorAll('[data-swipe-close]').forEach(sheet => {
    const backdrop = sheet.closest('.pt-modal-backdrop');
    if (!backdrop) return;
    const isLightbox = sheet.classList.contains('lightbox-drag-content');
    const fnName = sheet.getAttribute('data-swipe-close');
    let rafId = null;

    let drag = {
      active: false,
      locked: false,
      fromHandle: false,
      startX: 0,
      startY: 0,
      lastY: 0,
      lastTime: 0,
      vy: 0,
      dy: 0,
      sheetHeight: 360,
      scrollEl: null
    };

    const getScrollContainer = (target) => {
      if (isLightbox) return null;
      const inner = target?.closest?.('.overflow-y-auto');
      if (inner && sheet.contains(inner)) return inner;
      if (sheet.classList.contains('overflow-y-auto')) return sheet;
      return sheet.querySelector('.overflow-y-auto');
    };

    const applyDragFrame = () => {
      rafId = null;
      if (!drag.active || !drag.locked) return;
      const dy = drag.dy;
      const progress = Math.min(1, dy / drag.sheetHeight);
      sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
      backdrop.style.opacity = String(Math.max(0.08, 1 - progress * 0.90).toFixed(3));
    };

    const onStart = e => {
      if (e.touches.length !== 1) return;
      if (e.target.closest('input, textarea, select')) return;
      const fromHandle = Boolean(e.target.closest('.sheet-drag-handle, .sheet-grabber')) || isLightbox;
      const scrollEl = getScrollContainer(e.target);
      if (!fromHandle && scrollEl && scrollEl.scrollTop > 2) return;

      const t = e.touches[0];
      // Sheet-Höhe einmalig bei touchstart cachen (keine Layout-Reads im touchmove)
      const cachedHeight = Math.max(240, sheet.offsetHeight || Math.round((window.innerHeight || 844) * 0.65));
      drag = {
        active: true,
        locked: false,
        fromHandle,
        startX: t.clientX,
        startY: t.clientY,
        lastY: t.clientY,
        lastTime: performance.now(),
        vy: 0,
        dy: 0,
        sheetHeight: cachedHeight,
        scrollEl
      };
    };

    const onMove = e => {
      if (!drag.active || e.touches.length !== 1) return;
      const t = e.touches[0];
      const now = performance.now();
      const dt = Math.max(8, now - drag.lastTime);
      const instVy = (t.clientY - drag.lastY) / dt;
      drag.vy = drag.vy * 0.55 + instVy * 0.45;
      drag.lastY = t.clientY;
      drag.lastTime = now;

      const dx = t.clientX - drag.startX;
      const rawDy = t.clientY - drag.startY;

      if (!drag.locked) {
        if (Math.abs(rawDy) < 6 && Math.abs(dx) < 6) return;
        // Wenn nach oben gezogen wird oder horizontal -> natives Scrollen nicht blockieren!
        if (rawDy <= 0 || Math.abs(dx) > rawDy * 1.15) {
          drag.active = false;
          return;
        }
        if (!drag.fromHandle && drag.scrollEl && drag.scrollEl.scrollTop > 2) {
          drag.active = false;
          return;
        }
        drag.locked = true;
        sheet.classList.add('is-dragging');
        backdrop.classList.add('is-dragging');
      }

      if (e.cancelable) e.preventDefault();
      drag.dy = Math.max(0, rawDy);
      if (!rafId) rafId = requestAnimationFrame(applyDragFrame);
    };

    const onEnd = () => {
      if (!drag.active) return;
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
      const wasLocked = drag.locked;
      const dy = drag.dy;
      const vy = drag.vy;
      drag.active = false;
      drag.locked = false;
      if (!wasLocked) return;

      sheet.classList.remove('is-dragging');
      backdrop.classList.remove('is-dragging');

      const shouldClose = dy >= 90 || (dy > 28 && vy > 0.45);
      if (shouldClose) {
        sheet.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease';
        backdrop.style.transition = 'opacity 220ms ease';
        sheet.style.transform = `translate3d(0, ${Math.max(drag.sheetHeight + 60, dy + 180)}px, 0)`;
        sheet.style.opacity = '0';
        backdrop.style.opacity = '0';
        setTimeout(() => {
          if (fnName && typeof window[fnName] === 'function') window[fnName]();
        }, 160);
      } else {
        sheet.style.transition = 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)';
        backdrop.style.transition = 'opacity 280ms cubic-bezier(0.22, 1, 0.36, 1)';
        sheet.style.transform = 'translate3d(0, 0, 0)';
        backdrop.style.opacity = '';
        setTimeout(() => {
          sheet.style.transition = '';
          backdrop.style.transition = '';
        }, 330);
      }
    };

    const targetEl = isLightbox ? backdrop : sheet;
    targetEl.addEventListener('touchstart', onStart, { passive: true });
    targetEl.addEventListener('touchmove', onMove, { passive: false });
    targetEl.addEventListener('touchend', onEnd, { passive: true });
    targetEl.addEventListener('touchcancel', onEnd, { passive: true });
  });
}

function isKeyboardTextInput(el) {
  if (!el || !el.tagName) return false;
  if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
  if (el.tagName === 'INPUT') {
    const nonKeyboard = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'hidden', 'image'];
    return !nonKeyboard.includes((el.type || 'text').toLowerCase()) && !el.readOnly && !el.disabled;
  }
  return false;
}

/* Optimiert Tastatur-, Standby- & Reconnect-Verhalten für iOS Home-Screen Web-Apps */
function initIosStandaloneLifecycle() {
  syncStandaloneStatusUI();
  ensureAppleTouchIconFallback();

  // Blendet das schwebende Bottom-Dock bei echten Textfeldern und aktivem iOS-Keyboard zuverlässig aus
  let keyboardCloseTimer = null;
  let keyboardCloseDeadline = 0;
  let savedKeyboardScrollY = null;
  const isVisualViewportKeyboardOpen = () => {
    if (!window.visualViewport) return false;
    const layoutH = document.documentElement.clientHeight || window.innerHeight;
    return (layoutH - window.visualViewport.height) > 120;
  };
  const syncKeyboardState = (delayMs = 0) => {
    if (isKeyboardTextInput(document.activeElement) || isVisualViewportKeyboardOpen()) {
      if (keyboardCloseTimer) { clearTimeout(keyboardCloseTimer); keyboardCloseTimer = null; keyboardCloseDeadline = 0; }
      if (document.body.classList.contains('modal-open')) {
        modalHadKeyboardInput = true;
      } else if (savedKeyboardScrollY == null) {
        savedKeyboardScrollY = window.scrollY || 0;
      }
      document.body.classList.add('is-keyboard-open');
      syncBottomNavVisibility();
      return;
    }
    // Nichts tun, wenn die Tastatur gar nicht geöffnet war (verhindert Scroll-Zittern)
    if (!document.body.classList.contains('is-keyboard-open')) return;
    const finalize = () => {
      keyboardCloseTimer = null;
      keyboardCloseDeadline = 0;
      if (!document.body.classList.contains('is-keyboard-open')) return;
      if (!isKeyboardTextInput(document.activeElement) && !isVisualViewportKeyboardOpen()) {
        const y = savedKeyboardScrollY != null ? savedKeyboardScrollY : (window.scrollY || 0);
        savedKeyboardScrollY = null;
        document.body.classList.remove('is-keyboard-open');
        if (!document.body.classList.contains('modal-open')) {
          forceIosFixedViewportReset(y, () => syncBottomNavVisibility());
        } else {
          syncBottomNavVisibility();
        }
      }
    };
    if (delayMs > 0) {
      const nextDeadline = Date.now() + delayMs;
      // Kürzerer Event-Timer (z. B. visualViewport) darf einen längeren focusout-Timer nicht abkürzen
      if (keyboardCloseTimer && keyboardCloseDeadline >= nextDeadline) return;
      if (keyboardCloseTimer) clearTimeout(keyboardCloseTimer);
      keyboardCloseDeadline = nextDeadline;
      keyboardCloseTimer = setTimeout(finalize, delayMs);
    } else {
      if (keyboardCloseTimer) { clearTimeout(keyboardCloseTimer); keyboardCloseTimer = null; keyboardCloseDeadline = 0; }
      finalize();
    }
  };

  window.__syncKeyboardState = syncKeyboardState;

  // Schon beim allerersten Fingertipp (touchstart) auf ein Textfeld die Bottom-Nav ausblenden,
  // noch BEVOR iOS Safari die Tastatur öffnet und den Viewport verschiebt
  let pendingTouchInputTimer = null;
  document.addEventListener('touchstart', e => {
    if (isKeyboardTextInput(e.target)) {
      if (keyboardCloseTimer) { clearTimeout(keyboardCloseTimer); keyboardCloseTimer = null; keyboardCloseDeadline = 0; }
      if (pendingTouchInputTimer) { clearTimeout(pendingTouchInputTimer); pendingTouchInputTimer = null; }
      if (document.body.classList.contains('modal-open')) {
        modalHadKeyboardInput = true;
      } else if (savedKeyboardScrollY == null) {
        savedKeyboardScrollY = window.scrollY || 0;
      }
      document.body.classList.add('is-keyboard-open');
      syncBottomNavVisibility();
    }
  }, { capture: true, passive: true });
  const scheduleTouchInputCheck = () => {
    if (pendingTouchInputTimer) clearTimeout(pendingTouchInputTimer);
    pendingTouchInputTimer = setTimeout(() => {
      pendingTouchInputTimer = null;
      if (document.body.classList.contains('is-keyboard-open') && !isKeyboardTextInput(document.activeElement) && !isVisualViewportKeyboardOpen()) {
        syncKeyboardState(0);
      }
    }, 650);
  };
  document.addEventListener('touchend', e => {
    if (isKeyboardTextInput(e.target)) scheduleTouchInputCheck();
  }, { capture: true, passive: true });
  document.addEventListener('touchcancel', e => {
    if (isKeyboardTextInput(e.target)) scheduleTouchInputCheck();
  }, { capture: true, passive: true });

  document.addEventListener('focusin', e => {
    if (isKeyboardTextInput(e.target)) {
      if (keyboardCloseTimer) { clearTimeout(keyboardCloseTimer); keyboardCloseTimer = null; keyboardCloseDeadline = 0; }
      if (pendingTouchInputTimer) { clearTimeout(pendingTouchInputTimer); pendingTouchInputTimer = null; }
      if (document.body.classList.contains('modal-open')) {
        modalHadKeyboardInput = true;
      } else if (savedKeyboardScrollY == null) {
        savedKeyboardScrollY = window.scrollY || 0;
      }
      document.body.classList.add('is-keyboard-open');
      syncBottomNavVisibility();
    }
  });
  document.addEventListener('focusout', () => {
    if (!document.body.classList.contains('is-keyboard-open')) return;
    // Warte bis die iOS-Tastatur-Animation vollständig beendet ist (~450ms)
    syncKeyboardState(450);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      if (isResettingIosViewport) return;
      if (isVisualViewportKeyboardOpen()) {
        if (keyboardCloseTimer) { clearTimeout(keyboardCloseTimer); keyboardCloseTimer = null; keyboardCloseDeadline = 0; }
        if (document.body.classList.contains('modal-open')) modalHadKeyboardInput = true;
        document.body.classList.add('is-keyboard-open');
        syncBottomNavVisibility();
      } else if (document.body.classList.contains('is-keyboard-open')) {
        syncKeyboardState(160);
      }
    });
  }

  // Stellt nach iPhone-Sperrbildschirm oder App-Wechsel Firebase-Sync, Timer & WakeLock sofort wieder her
  const handleAppResume = () => {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    syncStandaloneStatusUI();
    if (firebaseDb && typeof firebaseDb.goOnline === 'function') {
      try { firebaseDb.goOnline(); } catch (_) {}
    }
    if (state.currentMatch?.timer?.running) {
      const el = document.getElementById('live-timer');
      if (el) el.textContent = formatTimer(getElapsed(state.currentMatch));
    }
    checkAutoSessionSchedule();
    requestWakeLockSilent();
  };

  document.addEventListener('visibilitychange', handleAppResume);
  window.addEventListener('pageshow', handleAppResume);
  document.addEventListener('touchstart', () => {
    if (wakeLockDesired && !wakeLockSentinel) requestWakeLockSilent();
  }, { passive: true });
}

window.addEventListener('DOMContentLoaded',()=>{
  initThemeAndHaptics();
  initFirebaseIfConfigured();
  subscribeToPublicProfilesCache();
  try { wakeLockDesired = localStorage.getItem(WAKELOCK_PREF_KEY) === '1'; } catch(_){}
  try{
    const r=localStorage.getItem(ACCOUNT_SESSION_KEY);
    if(r){
      const p=JSON.parse(r);
      if(p?.key&&p?.name){
        currentAccount=p; // nicht hochladen: die Cloud ist führend
        accountCloudReady = !firebaseDb;
        subscribeToAccountCloud(p.key);
      }
    }
  }catch(_){}
  populateEventTimeOptions();
  const urlRoom=new URLSearchParams(location.search).get('room');
  connectToRoom(urlRoom||getRecentRooms()[0]||DEFAULT_ROOM);
  startTimerTick();
  checkAutoSessionSchedule();
  autoSessionInterval=setInterval(checkAutoSessionSchedule,20000);
  initTabSwipeNavigation();
  initSheetSwipeToDismiss();
  initIosStandaloneLifecycle();
  renderAll();
  switchTab('match');
  syncAllLiquidSegmented(true);
  window.addEventListener('resize', () => syncAllLiquidSegmented(true));
});
