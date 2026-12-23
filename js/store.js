// ============================================================================
//  store.js —— 所有資料都只從這裡進出
//
//  guest  : 完全存在 localStorage，後端零紀錄（不會產生幽靈帳號）
//  member : Google 登入。每個人有一隻格魯 /grus/{uid}，可以互相拜訪、
//           幫對方壓。幫別人壓會同時算進「他家格魯」和「你的個人累計」。
// ============================================================================
import {
  firebaseConfig, FIREBASE_VERSION, TUNING, ITEMS,
  ACCESS, INVITE_CODE, DEFAULT_GRU_NAME, hatInfo, skinInfo, defaultSkin, clampQty, MAX_QTY,
  TREASURES, RARITY, treasureInfo, SKINS,
  SKILLS, AXES, SP_STEPS, MILESTONES, skillInfo, skillNeeds,
} from './config.js?v=0.15.6';
import {
  planFlush, planSnapshot, pendingFor, takeChunk, isInc, isUnion, isNow,
  NO_NAME, realName, mergeOwned, mergeCounts, readHelped, absFingerprint,
  pickMirror, srvAbsolutes, preferMirror, ABSOLUTE_FIELDS, ignoreSnapshot, looksComplete, planOutboxInc, OUTBOX_INC_V,
  planNegativeFix, NEGATIVE_GUARD,
} from './plan.js?v=0.15.6';
// 這幾個是純決策，定義在 plan.js；這裡轉出去讓呼叫端和測試照舊拿得到
export { mergeOwned, mergeCounts, readHelped, pickMirror };

const CDN       = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
const GUEST_KEY = 'popgru.guest';
const SEEN_KEY  = 'popgru.lastSeenGlobal';
const POKE_KEY  = 'popgru.pokes';
const OUTBOX_KEY = 'popgru.outbox';   // 還沒寫進 Firestore 的點擊，撐過關頁／重整／當掉
const MIRROR_KEY = 'popgru.mirror';  // 連勝等「絕對值」欄位的本機備份
const INVITE_OK = 'popgru.invited';

export const configured = Object.keys(firebaseConfig).length > 0;

/* ------------------------------------------------------------------ 日期 -- */
// 「無名氏」是顯示用的佔位字串，不是名字。
// 舊版曾經把它寫進資料庫（ownerName / name），所以讀的時候要濾掉，
// 寫的時候也絕對不寫進去 —— 否則佔位字串會變成某人真正的名字。

const pad = n => String(n).padStart(2, '0');
export const dayStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
export function dayDiff(a, b) {
  if (!a || !b) return null;
  const [ay,am,ad] = a.split('-').map(Number);
  const [by,bm,bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by,bm-1,bd) - Date.UTC(ay,am-1,ad)) / 86400000);
}
export const streakAlive = lastDay => { const g = dayDiff(lastDay, dayStr()); return g !== null && g <= 1; };

// 不變量：lastDay 是今天，就代表今天玩過，連續天數不可能是 0。
// 之前有個 bug 把 streak 寫成 0 而 lastDay 已經是今天，結果整天卡在 0 ——
// 因為加一的邏輯只在「換日」時才跑。這裡把它補回來。
// 貨幣變成負數一定是 bug。修好那個 bug 之後，已經變負的資料還是得拉回來，
// 不然玩家之後賺的每一條都先去填洞。補回 0 就好 ——
// 被多扣掉的部分我們沒有帳本可以查，不能假裝算得出來。
function repairNegative() {
  const fix = planNegativeFix(state.me, NEGATIVE_GUARD);
  for (const [f, d] of Object.entries(fix)) {
    console.warn(`POPGRU 修正負數：${f} ${state.me[f]} → 0（補 +${d}）`);
    state.me[f] = 0;
    queueInc(f, d);
  }
  if (Object.keys(fix).length) scheduleFlush();
}

function repairStreak() {
  if (state.me.lastDay === dayStr() && !state.me.streak) {
    state.me.streak = 1;
    state.me.bestStreak = Math.max(state.me.bestStreak || 0, 1);
    return true;
  }
  return false;
}

/* ---------------------------------------------------------------- events -- */
const listeners = {};
export const on = (evt, fn) => ((listeners[evt] ||= new Set()).add(fn), () => listeners[evt].delete(fn));
const emit = (evt, d) => listeners[evt]?.forEach(fn => { try { fn(d); } catch (e) { console.error(e); } });
// 只給測試用：讓瀏覽器測試能觸發畫面上的事件（例如存檔失敗的紅色橫幅）
export const _emitForTest = (evt, d) => emit(evt, d);

/* ----------------------------------------------------------------- state -- */
const blankMe = () => ({
  uid:null, name:null, googleName:null, nick:null, photo:null,
  lifetime:0, fish:0, goldfish:0, medals:0, freezes:0, double:0,
  ownedHats:[], ownedSkins:[], loaded:false,
  treasures:[], skills:[], helped:{}, giftsReceived:0,
  streak:0, bestStreak:0, lastDay:null, todayCount:0, helpToday:0, helpDay:null,
  magicDay:null, goldTick:0, spBought:0, magicHand:null, absAt:0,
});
const blankGru = () => ({
  uid:null, name:DEFAULT_GRU_NAME, ownerName:null, ownerPhoto:null,
  hat:null, squashes:0, isMine:true, skin:defaultSkin(),
});

export const state = {
  ready:false, mode:'guest', offline:false, gated:false,
  me: blankMe(),
  myGru:   blankGru(),
  viewing: blankGru(),          // 現在正在看誰家的格魯
  global:  { squashes:0, lastSquasher:null },
  opening: { seen:false, missed:0, lastSquasher:null },
  roster: [],                   // 所有人的格魯（依最後上線排序）
  visits: [],                   // 誰來過我家
  inbox:  [],
  pending: 0,
};

// 絕對欄位一有變動就蓋一個時間戳。多台裝置靠它決定誰比較新。
// 只有**真的改到那些欄位**才蓋 —— 不然光是讀個名單也會讓這台裝置看起來最新。
let absFp = '';
const markAbs = () => { absFp = absFingerprint(state.me); };   // 採用別人的值時用：不算自己改的
const sync = () => {
  const fp = absFingerprint(state.me);
  if (fp !== absFp) {
    absFp = fp;
    if (state.me.loaded) state.me.absAt = Date.now();
  }
  mirrorSave();
  emit('state', state);
};

// 今天還剩多少額度（會自動處理跨日，所以還沒壓之前顯示也是對的）
export function dailyLeft() {
  if (TUNING.dailyCap <= 0) return Infinity;
  const used = state.me.lastDay === dayStr() ? (state.me.todayCount || 0) : 0;
  return Math.max(0, TUNING.dailyCap - used);
}
// 幫忙額度會被寶物加寬（🧭 羅盤、🤝 好鄰居、🔥 一週皆勤）
export const helpCapNow = () =>
  TUNING.helpCap <= 0 ? 0 : TUNING.helpCap + buffOf('help');

export function helpLeft() {
  if (TUNING.helpCap <= 0) return Infinity;
  const used = state.me.helpDay === dayStr() ? (state.me.helpToday || 0) : 0;
  return Math.max(0, helpCapNow() - used);
}

/* ------------------------------------------------------------ 訪客存檔 -- */
function loadGuest() {
  try { return JSON.parse(localStorage.getItem(GUEST_KEY) || '{}'); } catch { return {}; }
}
// 畫面上的數字是不是從「會員的本機備份」墊上去的。
// 是的話，那些數字不是訪客打出來的，絕對不能寫進訪客存檔。
let mirroredMe = false;

function saveGuest() {
  if (state.mode !== 'guest') return;
  // ⚠️ 這一行擋掉一個可以無限重複的漏洞：
  // 開頁時 prefillFromMirror() 會把會員的累計數字填進 state.me（免得畫面閃 0），
  // 而那時候 Firebase 認證還沒回來，mode 還是 'guest'。
  // 只要在這個空檔點一下，squash() 就會把「會員的五萬下」存成訪客進度，
  // 認證一回來 claimGuestProgress() 就把它當新玩家的成果補算 —— 每次重整白拿 3000 下。
  if (mirroredMe) return;
  const { lifetime, fish, goldfish, streak, bestStreak, lastDay, todayCount, nick, ownedHats } = state.me;
  try {
    localStorage.setItem(GUEST_KEY, JSON.stringify({
      lifetime, fish, goldfish, streak, bestStreak, lastDay, todayCount, nick, ownedHats,
      ownedSkins: state.me.ownedSkins,
      treasures: state.me.treasures, skills: state.me.skills, spBought: state.me.spBought,
      gruName: state.myGru.name, gruHat: state.myGru.hat, gruSquashes: state.myGru.squashes,
      gruSkin: state.myGru.skin,
    }));
  } catch {}
}
function applyGuest() {
  mirroredMe = false;          // 真的回到訪客身分，數字才又是訪客自己的
  const g = loadGuest();
  Object.assign(state.me, blankMe(), {
    lifetime:g.lifetime||0, fish:g.fish||0, goldfish:g.goldfish||0,
    streak:g.streak||0, bestStreak:g.bestStreak||0,
    lastDay:g.lastDay||null, todayCount:g.todayCount||0,
    nick:g.nick||null, name:g.nick||null,
    ownedHats: Array.isArray(g.ownedHats) ? g.ownedHats : [],
    ownedSkins: Array.isArray(g.ownedSkins) ? g.ownedSkins : [],
    treasures: Array.isArray(g.treasures) ? g.treasures : [],
    skills:    Array.isArray(g.skills)    ? g.skills    : [],
    spBought:  g.spBought || 0,
  });
  Object.assign(state.myGru, blankGru(), {
    name:g.gruName||DEFAULT_GRU_NAME, hat:g.gruHat||null, squashes:g.gruSquashes||0,
    skin: { ...defaultSkin(), ...(g.gruSkin || {}) },
  });
  state.viewing = { ...state.myGru, isMine:true };
}

/* ------------------------------------------------------- 持久待送匣 -- */
// flush() 是非同步的網路寫入，而瀏覽器在關頁時不會等它完成。
// 所以待送的數量必須先落地在 localStorage：寫入成功才扣掉。
// 這樣關分頁、重新整理、當掉、離線，通通不會掉資料。
function outboxRead() {
  try {
    const o = JSON.parse(localStorage.getItem(OUTBOX_KEY) || 'null');
    if (!o || !o.uid) return null;
    // 相容舊格式：以前一次只記一個對象
    if (!o.items && o.target) return { uid:o.uid, items:{ [o.target]:{ n:o.n||0, fish:o.fish||0, gold:o.gold||0 } } };
    return (o.items && typeof o.items === 'object') ? o : null;
  } catch { return null; }
}
function outboxWrite(o) {
  try {
    // 增減區（買東西的扣款）也算數 —— 只看點擊的話，
    // 一筆「沒有待送點擊、但有還沒送出的扣款」會被整個刪掉。
    const empty = !o || (!Object.keys(o.items || {}).length && !Object.keys(o.inc || {}).length);
    if (empty) localStorage.removeItem(OUTBOX_KEY);
    else localStorage.setItem(OUTBOX_KEY, JSON.stringify(o));
  } catch {}
}
// 每個對象各記一筆。之前只記一個對象，一從自己家換去朋友家，
// 自己家還沒送出去的那些就被整筆蓋掉了。
function outboxAdd(uid, target, n, fish, gold) {
  if (!uid || !target) return;          // 對象不明就不要記，免得又寫出一筆 "null"
  const o = outboxRead() || { uid, items:{} };
  if (o.uid !== uid) { o.uid = uid; o.items = {}; }      // 換帳號就重來
  const it = o.items[target] || { n:0, fish:0, gold:0 };
  it.n += n; it.fish += fish; it.gold += gold;
  o.items[target] = it;
  outboxWrite(o);
}
// 寫入成功才扣掉這次送出的量（期間可能又累積了新的點擊，所以是扣不是清空）
function outboxSettle(uid, target, n, fish, gold) {
  const o = outboxRead();
  if (!o || o.uid !== uid || !o.items[target]) return;
  const it = o.items[target];
  it.n -= n; it.fish -= fish; it.gold -= gold;
  if (it.n <= 0 && it.fish <= 0 && it.gold <= 0) delete o.items[target];
  outboxWrite(o);
}

// 待送匣的「增減」區：買東西的扣款、信箱領到的魚。這些沒有對象，所以另外存。
//
// ⚠️ 存的是**當下的完整數字**，不是累加。
// 因為送出失敗時那批會退回 pendInc，如果這裡用累加就會變成兩倍。
// 存快照的話，重複呼叫幾次都一樣。
function outboxSaveInc(uid, inc) {
  if (!uid) return;
  outboxWrite(planOutboxInc(outboxRead(), uid, inc));
}

/* ------------------------------------------------- 絕對值欄位的本機鏡像 -- */
// 連勝、凍結卡、雙倍魚、幫忙額度這些是「絕對值」，只有這台裝置在寫。
// 只要有任何一次沒寫成功，重整就會被伺服器上的舊值蓋回去。
// 所以每次變動都在本機留一份，載入時比日期挑比較新的那份。
// 這樣就算伺服器那邊完全沒寫進去，重整也不會掉。
// 前段是「絕對值」欄位（只有這台裝置在寫，遺失就回不來）；
// 後段是顯示用的數字，載入時先拿來墊著，免得畫面閃一下 0 再跳回真值。
// 單一來源：跟 plan.js 用同一份清單，不會再有「這裡加了那裡忘了」
const MIRROR_FIELDS = ABSOLUTE_FIELDS;
const MIRROR_DISPLAY = ['lifetime','fish','goldfish','medals','treasures','skills'];
const MIRROR_ALL = [...MIRROR_FIELDS, ...MIRROR_DISPLAY];

function mirrorSave() {
  if (state.mode !== 'member' || !state.me.uid || !state.me.loaded) return;
  try {
    const o = { uid: state.me.uid, at: Date.now() };
    for (const f of MIRROR_ALL) o[f] = state.me[f];
    localStorage.setItem(MIRROR_KEY, JSON.stringify(o));
  } catch {}
}
// 載入時先用上次的本機備份把畫面墊起來。
// 不然從開頁到伺服器回覆的那一兩秒，所有數字都是 0，看起來像東西不見了。
// 這只是墊著：不設 loaded，所以不會被當成確認過的資料寫回伺服器。
// 只給測試用：讓測試能重現「畫面被會員備份墊過」的那個狀態
export const _prefillFromMirrorForTest = () => prefillFromMirror();

function prefillFromMirror() {
  let o = null;
  try { o = JSON.parse(localStorage.getItem(MIRROR_KEY) || 'null'); } catch {}
  if (!o || !o.uid) return false;
  for (const f of MIRROR_ALL) if (o[f] !== undefined) state.me[f] = o[f];
  mirroredMe = true;          // 從這一刻起，畫面上的數字不是訪客的
  return true;
}

function mirrorRead(uid) {
  try {
    const o = JSON.parse(localStorage.getItem(MIRROR_KEY) || 'null');
    return (o && o.uid === uid) ? o : null;
  } catch { return null; }
}

/* --------------------------------------------------------------- firebase -- */
let fb = null;
const globalRef = ()  => fb.F.doc(fb.db, 'meta', 'global');
const userRef   = uid => fb.F.doc(fb.db, 'users', uid);
const gruRef    = uid => fb.F.doc(fb.db, 'grus', uid);
const visitRef  = (owner, visitor) => fb.F.doc(fb.db, 'grus', owner, 'visits', visitor);
const inboxCol  = uid => fb.F.collection(fb.db, 'users', uid, 'inbox');

/* ------------------------------------------------------------------ init -- */
export async function init() {
  applyGuest();
  if (!configured) { state.ready = true; sync(); return; }
  if (prefillFromMirror()) emit('state', state);   // 先把畫面填起來，別閃 0

  try {
    const [appM, authM, fsM] = await Promise.all([
      import(`${CDN}/firebase-app.js`),
      import(`${CDN}/firebase-auth.js`),
      import(`${CDN}/firebase-firestore.js`),
    ]);
    const app = appM.initializeApp(firebaseConfig);
    fb = { app, auth: authM.getAuth(app), db: fsM.getFirestore(app), A: authM, F: fsM };
  } catch (e) {
    console.warn('Firebase 載入失敗，改用訪客模式：', e);
    state.offline = true; state.ready = true; sync(); return;
  }

  fb.F.onSnapshot(globalRef(), snap => {
    const d = snap.data() || {};
    const prev = state.global.squashes;
    state.global = { squashes: d.squashes||0, lastSquasher: d.lastSquasher||null };
    if (!state.opening.seen) {
      state.opening.seen = true;
      state.opening.lastSquasher = d.lastSquasher || null;
      let seen = 0; try { seen = parseInt(localStorage.getItem(SEEN_KEY),10)||0; } catch {}
      state.opening.missed = seen ? Math.max(0, state.global.squashes - seen) : 0;
    } else if (state.global.squashes > prev) {
      const ls = d.lastSquasher;
      if (ls && ls.uid !== state.me.uid) emit('live', ls);
    }
    try { localStorage.setItem(SEEN_KEY, state.global.squashes); } catch {}
    sync();
  }, err => { console.warn('讀取全圈總數失敗：', err); state.offline = true; sync(); });

  fb.A.onAuthStateChanged(fb.auth, u => u ? onSignedIn(u) : onSignedOut());
  state.ready = true; sync();
}

function onSignedOut() {
  unsubUser?.(); unsubUser = null;
  unsubGru?.();  unsubGru  = null;
  state.mode = 'guest';
  state.roster = []; state.visits = []; state.inbox = [];
  applyGuest();
  state.ready = true; sync();
}

// 格魯上的 ownerName 就是「別人在名單和信箱看到的名字」。
// 它必須等於 state.me.name（暱稱優先，沒設才用 Google 名字），
// 而暱稱要等個人資料的快照到了才知道 —— 所以只能在這裡對齊，不能在登入當下寫。
function syncOwnerName() {
  if (!fb || state.mode !== 'member' || !state.me.loaded) return;
  if (!state.myGru.uid || !state.me.uid) return;
  const want = state.me.name;
  if (!want || want === NO_NAME || state.myGru.ownerName === want) return;
  state.myGru.ownerName = want;
  fb.F.setDoc(gruRef(state.me.uid), { ownerName: want }, { merge:true })
    .then(() => console.log(`POPGRU 顯示名字對齊為「${want}」`))
    .catch(e => console.warn('同步顯示名字失敗：', e));
}

/* -------------------------------------------------------------- sign in -- */
let unsubUser = null, unsubGru = null;

async function onSignedIn(user) {
  const { F } = fb, uid = user.uid;

  if (ACCESS === 'invite') {
    let ok = false; try { ok = localStorage.getItem(INVITE_OK) === '1'; } catch {}
    if (!ok) { state.gated = true; state.mode = 'guest'; state.ready = true; sync(); return; }
  }
  state.gated = false;
  state.mode  = 'member';
  const gName = realName(user.displayName);            // 沒有就是 null，不是「無名氏」
  Object.assign(state.me, {
    uid, googleName: gName, name: gName || NO_NAME, photo: user.photoURL || null,
  });

  const guest = loadGuest();
  try {
    const mine = { photo: state.me.photo, lastSeen: F.serverTimestamp() };
    if (gName) mine.googleName = gName;                 // 沒有真名就不要寫
    await F.setDoc(userRef(uid), mine, { merge: true });
    const g = await F.getDoc(gruRef(uid));
    if (!g.exists()) {                                  // 第一次登入 → 開一隻格魯
      await F.setDoc(gruRef(uid), {
        name: guest.gruName || DEFAULT_GRU_NAME,
        ownerName: state.me.name, ownerPhoto: state.me.photo,
        squashes: 0,
        createdAt: F.serverTimestamp(),
        lastSquashedAt: F.serverTimestamp(),            // 沒這個欄位就不會出現在名單裡
      });
    } else {
      // 只更新頭像。這裡「不能」寫 ownerName ——
      // 個人資料的快照還沒到，state.me.name 還是 Google 名字，暱稱根本還沒讀進來，
      // 寫下去等於每次登入／重整都把使用者的暱稱蓋掉。
      // ownerName 改由 syncOwnerName() 在兩份資料都載入之後才對齊。
      await F.setDoc(gruRef(uid), { ownerPhoto: state.me.photo }, { merge: true });
    }
  } catch (e) {
    // ReferenceError / TypeError 是程式寫錯，不是網路問題 —— 這種必須大聲叫，
    // 否則會像 gName 那次一樣整段靜靜地不執行，沒有人發現。
    if (e instanceof ReferenceError || e instanceof TypeError) console.error('程式錯誤：', e);
    else console.warn('建立資料失敗：', e);
  }

  const claimed = await claimGuestProgress(uid);

  unsubUser?.();
  unsubUser = F.onSnapshot(userRef(uid), s => {
    // 第一次載入只認伺服器來的快照。理由見 plan.js 的 ignoreSnapshot ——
    // 簡單說：剛登入時本地會先長出一份「只有頭像那幾個欄位」的假文件，
    // 把它當真就會把連勝和道具讀成 0 再寫回伺服器。
    if (ignoreSnapshot(state.me.loaded, s.metadata.fromCache)) return;

    const d = s.data() || {};
    const first = !state.me.loaded;

    // 這幾個欄位是用 increment() 寫的，或會被別人改動（收到魚、金牌、帽子），
    // 伺服器永遠比本機正確，所以每次快照都照抄。
    // 伺服器的數字 ＋ 還沒寫出去的量。直接照抄伺服器的話，
    // 任何一次非 flush 的寫入（買帽子、買外觀、改暱稱、收信箱）都會
    // 推來一份「還沒算進你剛才那些點擊」的快照，畫面就往回跳。
    // 另一台裝置寫了比較新的絕對欄位 → 跟上它。
    // 這是「三個地方登入進度不同步」的另一半：不只第一次載入要比，
    // 開著的分頁也要跟得上別台裝置後來的改動。
    if (state.me.loaded && (d.absAt || 0) > (state.me.absAt || 0)) {
      Object.assign(state.me, pickMirror(null, srvAbsolutes(d), false));
      markAbs();
    }

    // 「哪個值該贏」的規則全部在 planSnapshot() 裡 —— 那是純函式，測得到。
    // 只補「還沒送出」的。送出中的那批不補 —— Firestore 在 commit() 的那一刻
    // 就把它套用到本地快取了，快照裡已經有了（DEVLOG 第 28 條）。
    const pendNow = pendingFor({
      pending: state.pending, fish: pendFish, gold: pendGold, inc: pendInc,
    });

    // 追「買東西數字亂跳」用的。伺服器的魚一變動就把整條算式印出來 ——
    // 只在真的變動時印，所以不會洗版。問題解決之後要拿掉。
    if (DEBUG && d.fish !== lastServerFish) {
      console.log(
        `POPGRU 魚｜伺服器 ${lastServerFish} → ${d.fish}` +
        `｜還沒送出 ${pendNow.fish}／扣款 ${pendNow.inc.fish || 0}` +
        `｜送出中 ${inflight.fish}／扣款 ${inflightInc.fish || 0}` +
        `｜來源 ${s.metadata.fromCache ? '快取' : '伺服器'}` +
        `｜本地未確認 ${s.metadata.hasPendingWrites}` +
        `｜算出 ${(d.fish || 0) + pendNow.fish + (pendNow.inc.fish || 0)}`);
      lastServerFish = d.fish;
    }
    // 魚／金魚不可能是負的。一旦出現就代表某一邊的帳算錯了 ——
    // 與其讓人看到 -993 卻查不出原因，不如當場把所有輸入印出來。
    for (const f of ['fish', 'goldfish']) {
      const key = f === 'fish' ? 'fish' : 'gold';
      const got = (d[f] || 0) + (pendNow[key] || 0) + (pendNow.inc[f] || 0);
      if (got < 0) {
        console.error(
          `POPGRU ${f} 算出來是負的（${got}）——這是 bug，請把下面整段回報\n` +
          `  伺服器=${d[f] || 0}  還沒送出=${pendNow[key] || 0}  排隊中的增減=${pendNow.inc[f] || 0}\n` +
          `  快照來源=${s.metadata.fromCache ? '快取' : '伺服器'} ` +
          `本地已套用未確認的寫入=${s.metadata.hasPendingWrites}\n` +
          `  送出中那批=${JSON.stringify(inflight)} ${JSON.stringify(inflightInc)}\n` +
          `  還沒送的=${JSON.stringify(pendBy)} ${JSON.stringify(pendInc)}`);
      }
    }
    Object.assign(state.me, planSnapshot({
      prev: state.me, d, gruHat: state.myGru.hat,
      // hasPendingWrites 代表這份快照已經含了我們送出中、伺服器還沒確認的那批。
      // 那時候不能再補一次，否則會重複計算（DEVLOG 第 27 條）。
      pend: pendNow,
    }));

    // 下面這些是「絕對值」欄位，只有這台裝置在寫，而快照永遠比本機慢一拍。
    // 每次都照抄回來的話，還沒寫出去的增量就會被洗掉 ——
    // 症狀就是幫忙額度自己跳回 300、連續天數莫名歸零。
    // 所以只在第一次載入時採用伺服器的值，之後以本機為準。
    if (first) {
      const srv = srvAbsolutes(d);
      const mir = mirrorRead(uid);
      const useMirror = preferMirror(mir, srv);
      Object.assign(state.me, pickMirror(mir, srv, useMirror));
      markAbs();                   // 剛採用的值不算「這台裝置改的」
      state.me.loaded = true;      // 有了這個，flush() 才會開始寫
      repairStreak();
      repairNegative();
      repairSkills();
      checkAchievements();          // 上線當下大家會一次達成好幾個，呼叫端要合併通知

      const m = state.me;
      console.log(
        `POPGRU 個人資料｜採用=${useMirror ? '本機鏡像' : '伺服器'}` +
        `（來源=${s.metadata.fromCache ? '快取' : '伺服器'}, 文件${s.exists() ? '存在' : '不存在'}）\n` +
        `  伺服器：連勝=${srv.streak} 最後一天=${srv.lastDay} 凍結卡=${srv.freezes} ` +
        `雙倍=${srv.double} 幫忙=${srv.helpToday}/${srv.helpDay}\n` +
        `  本機　：${mir ? `連勝=${mir.streak} 最後一天=${mir.lastDay} 凍結卡=${mir.freezes} `
                        + `雙倍=${mir.double} 幫忙=${mir.helpToday}/${mir.helpDay}` : '（沒有備份）'}\n` +
        `  結果　：連勝=${m.streak} 凍結卡=${m.freezes} 雙倍=${m.double} 幫忙=${m.helpToday} ` +
        `魚=${m.fish} 累計=${m.lifetime}`);

      flush();                     // 資料到齊，把等在門口的寫入放行
    }
    syncOwnerName();                // 這時才知道暱稱，把名單上的名字補正
    sync();
  }, e => console.warn('讀取個人資料失敗：', e));

  unsubGru?.();
  let gruLoaded = false;
  unsubGru = F.onSnapshot(gruRef(uid), s => {
    // 同理。格魯的外觀是整份寫回去的（setSkin 會寫 state.myGru.skin），
    // 如果先採用了本地那份「只有頭像」的假文件，外觀會被預設值蓋掉。
    const cached = ignoreSnapshot(gruLoaded, s.metadata.fromCache);
    const d = s.data() || {};
    // 快取裡是剛登入寫出來的半成品（只有頭像）就什麼都別做，等伺服器。
    if (cached && !looksComplete(d, ['squashes', 'name', 'skin'])) return;
    // 有料的話就先畫上去，讓裝扮和次數不用空等 —— 但不標記 gruLoaded，
    // 「採信」這件事還是只有伺服器說了算。
    if (!cached) gruLoaded = true;
    state.myGru = {
      uid, name:d.name||DEFAULT_GRU_NAME, ownerName:d.ownerName||state.me.name,
      ownerPhoto:d.ownerPhoto||state.me.photo, hat:d.hat||null,
      squashes:d.squashes||0, isMine:true,
      skin: { ...defaultSkin(), ...(d.skin || {}) },
    };
    if (state.viewing.isMine) state.viewing = { ...state.myGru };
    syncOwnerName();                // 格魯後到的話，在這裡對齊
    sync();
  }, e => console.warn('讀取格魯失敗：', e));

  await recoverOutbox(uid);                    // 上次沒送出去的，現在補送
  await Promise.all([loadRoster(), loadVisits(), loadInbox()]);
  state.ready = true; sync();
  if (claimed) emit('claimed', claimed);
}

async function claimGuestProgress(uid) {
  const g = loadGuest();
  const take = Math.min(g.lifetime || 0, TUNING.guestMaxClaim);
  if (!take && !g.fish && !g.goldfish) { try { localStorage.removeItem(GUEST_KEY); } catch {} return null; }
  try {
    const { F } = fb;
    // 一個帳號只補算一次，永遠。
    // 「登入時把訪客時期的成果帶進來」本來就是一次性的事情；
    // 少了這道閘，任何一個讓訪客存檔重新出現的 bug 都會變成無限刷。
    const u = await F.getDoc(userRef(uid));
    if (u.exists() && u.data().claimedGuestAt) {
      console.warn('POPGRU 這個帳號已經補算過訪客紀錄了，略過');
      try { localStorage.removeItem(GUEST_KEY); } catch {}
      return null;
    }
    const b = F.writeBatch(fb.db);
    b.set(userRef(uid), {
      lifetime: F.increment(take),
      fish:     F.increment(Math.min(g.fish||0, TUNING.guestMaxClaim)),
      goldfish: F.increment(Math.min(g.goldfish||0, 50)),
      claimedGuestAt: F.serverTimestamp(),      // 蓋章，下次就不會再補算
    }, { merge:true });
    if (take > 0) {
      b.set(gruRef(uid),   { squashes: F.increment(take) }, { merge:true });
      b.set(globalRef(),   { squashes: F.increment(take) }, { merge:true });
    }
    await b.commit();
    try { localStorage.removeItem(GUEST_KEY); } catch {}
    return { taken: take, had: g.lifetime||0, capped: (g.lifetime||0) > take };
  } catch (e) { console.warn('補算訪客紀錄失敗：', e); return null; }
}

// 上次關頁沒送出去的點擊，開啟時補送
// 追蹤用。平常關著，要查帳的時候在主控台打開：
//   localStorage.setItem('popgru.debug', '1'); location.reload()
let DEBUG = false;
try { DEBUG = localStorage.getItem('popgru.debug') === '1'; } catch {}
let lastServerFish = null;      // 追蹤用：上一次看到的伺服器魚數
let recoveredFor = null;                 // 同一次登入只補送一次，不然會重複計入
async function recoverOutbox(uid) {
  if (recoveredFor === uid) return;
  recoveredFor = uid;
  const o = outboxRead();
  if (!o || o.uid !== uid) return;
  // 先把沒有對象的增減（買東西的扣款）接回來。
  // 這要在點擊那段之前做，而且不能被「沒有待送點擊就 return」擋掉。
  // v0.15.3～0.15.4 的待送匣會把「已經送出去的扣款」也存起來，撈回來就是重複扣。
  // 那些舊紀錄分不出哪筆是乾淨的，一律丟掉 —— 少扣一次頂多是白拿一件東西，
  // 撈回來卻會讓金魚一路變成負的。有 incV 的才是新版寫的。
  if (o.inc && o.incV !== OUTBOX_INC_V) {
    console.warn('POPGRU 丟掉舊版待送匣裡的扣款紀錄（可能重複扣）：', JSON.stringify(o.inc));
    delete o.inc; outboxWrite(o);
  }
  for (const [f, v] of Object.entries(o.inc || {})) {
    if (v) { pendInc[f] = (pendInc[f] || 0) + v; console.log(`POPGRU 補回未送出的 ${f} ${v > 0 ? '+' : ''}${v}`); }
  }
  const targets = Object.keys(o.items || {});
  if (!targets.length) { if (hasPending()) scheduleFlush(); return; }
  let total = 0;
  for (const t of targets) {
    const it = o.items[t];
    if (!it || (!it.n && !it.fish && !it.gold)) continue;
    total += it.n;
    // 舊版有 bug 時會把對象記成 "null"（那時 viewing.uid 還沒載好）。
    // 那種紀錄要算回自己身上，否則會一直寫向不存在的格魯、永遠補送不出去。
    const to = (!t || t === 'null' || t === 'undefined') ? uid : t;
    if (to !== t) {
      console.log(`POPGRU 補送：把記成 ${t} 的 ${it.n} 下改算回自己身上`);
      o.items[to] = o.items[to] || { n:0, fish:0, gold:0 };
      o.items[to].n += it.n; o.items[to].fish += it.fish; o.items[to].gold += it.gold;
      delete o.items[t];
      outboxWrite(o);
    }
    pendAdd(to, it.n, it.fish, it.gold);   // 各自掛在自己的對象名下
  }
  await flush();                           // flush 一次送一個，送完會自己排下一輪
  if (total) {
    console.log(`POPGRU: 補送上次沒寫入的 ${total} 下`);
    emit('recovered', { n: total });
  }
}

export async function signIn()  { if (!fb) throw new Error('尚未設定 Firebase');
                                  await fb.A.signInWithPopup(fb.auth, new fb.A.GoogleAuthProvider()); }
export async function signOut() { if (fb) await fb.A.signOut(fb.auth); }

export function submitInvite(code) {
  if (String(code).trim().toLowerCase() !== String(INVITE_CODE).toLowerCase()) return false;
  try { localStorage.setItem(INVITE_OK, '1'); } catch {}
  if (fb?.auth?.currentUser) onSignedIn(fb.auth.currentUser);
  return true;
}

/* ---------------------------------------------------------------- 拜訪 -- */
export async function visit(uid) {
  await flush();                                     // 換人之前先結清
  if (!uid || uid === state.me.uid || (state.mode === 'guest' && !uid)) return goHome();
  if (!fb) return goHome();
  try {
    const snap = await fb.F.getDoc(gruRef(uid));
    if (!snap.exists()) { emit('toast', '找不到這隻格魯'); return goHome(); }
    const d = snap.data();
    state.viewing = {
      uid, name:d.name||DEFAULT_GRU_NAME, ownerName:d.ownerName||'某人',
      ownerPhoto:d.ownerPhoto||null, hat:d.hat||null, squashes:d.squashes||0, isMine:false,
      skin: { ...defaultSkin(), ...(d.skin || {}) },     // 別人家會套用別人的外觀
    };
    sync();
    return true;
  } catch (e) { console.warn('拜訪失敗：', e); emit('toast','進不去這隻格魯的家'); return goHome(); }
}

export async function goHome() {
  await flush();
  state.viewing = { ...state.myGru, isMine:true };
  sync();
  return true;
}

/* --------------------------------------------------------------- squash -- */
let pendMagic = { uid:null, n:0 };   // 👋 魔法手要幫朋友壓的量
// 裝扮增益是百分比，但魚是整數。零頭先累積著，湊滿一條才發，
// 這樣不會出現 0.5 條魚，長期下來比例也是對的。
let fishFrac = 0;

export function squash() {
  const me = state.me, v = state.viewing;
  const r = { counted:false, capped:false, gained:0, goldfish:false, newDay:false, streakEvent:null, helping:!v.isMine };

  const today = dayStr();
  if (me.lastDay !== today) {                        // 跨日：算連續天數
    const gap = dayDiff(me.lastDay, today);
    if (me.lastDay == null)      { r.streakEvent = { kind:'first' }; }
    else if (gap === 1)          { r.streakEvent = { kind:'continue' }; }
    else if (gap > 1) {
      const missed = gap - 1;
      if (me.freezes >= missed)  { me.freezes -= missed; r.streakEvent = { kind:'frozen', used:missed }; }
      else                       { r.streakEvent = { kind:'broken', had:me.streak, missed }; me.streak = 0; }
    }
    me.streak     = (me.streak || 0) + 1;
    me.bestStreak = Math.max(me.bestStreak || 0, me.streak);
    me.lastDay    = today;
    me.todayCount = 0;
    r.newDay      = true;
  }
  if (me.helpDay !== today) { me.helpDay = today; me.helpToday = 0; }
  repairStreak();                            // 防呆：今天玩過就不該是 0 天

  const overDaily = TUNING.dailyCap > 0 && me.todayCount >= TUNING.dailyCap;
  const overHelp  = !v.isMine && TUNING.helpCap > 0 && me.helpToday >= helpCapNow();
  if (overDaily || overHelp) {                       // 壓得動，但不計分
    r.capped = overHelp ? 'help' : 'daily';
    sync(); return r;
  }

  r.counted = true;
  me.todayCount += 1;
  me.lifetime   += 1;
  if (!v.isMine) me.helpToday += 1;

  const mult = me.double > 0 ? 2 : 1;
  if (me.double > 0) me.double -= 1;
  r.gained = TUNING.fishPerSquash * mult;
  // 🔗 同步：幫別人壓的時候自己拿雙倍。交會節點，吃壓製和社交兩邊的投資。
  if (!v.isMine && grants('syncFish')) r.gained *= 2;

  const bonus = cosmeticBonus() + buffOf('fish');   // 裝扮持有量 ＋ 寶物增益
  if (bonus > 0) {
    fishFrac += r.gained * bonus;
    if (fishFrac >= 1) { const extra = Math.floor(fishFrac); fishFrac -= extra; r.gained += extra; r.bonusFish = extra; }
  }
  me.fish += r.gained;

  // 🥇 金魚：固定每 N 下一條，不是碰運氣。
  // 進度存在 me.goldTick 而不是模組變數，這樣重整之後不會從頭算起 ——
  // 否則畫面上的進度條每次開頁都會歸零，看起來像倒退。
  const goldOdds = goldfishOdds();
  me.goldTick = (me.goldTick || 0) + 1;
  if (me.goldTick >= goldOdds) { me.goldTick = 0; r.goldfish = true; me.goldfish += 1; }

  // 😵 攤了：這才是隨機的那個。少見，但一次給得多。
  if (Math.random() < 1 / flatOdds()) {
    r.flat = true;
    r.flatFish = TUNING.flatFish;
    me.fish += r.flatFish;
  }

  // 👋 魔法手：在自己家壓的時候，同一下也會落在朋友家。
  // 這才是它值 5 點的地方 —— 不是多壓幾下，是你照常玩就順手幫到人。
  const mh = me.magicHand;
  if (v.isMine && mh && mh.left > 0 && mh.uid && mh.uid !== me.uid) {
    mh.left -= 1;
    pendMagic = { uid: mh.uid, n: (pendMagic.uid === mh.uid ? pendMagic.n : 0) + 1 };
    r.magic = { name: mh.name, left: mh.left };
    if (mh.left <= 0) me.magicHand = null;
  }

  const drop = rollTreasure(r.flat ? TUNING.flatDropBoost : 1);   // 攤的那一下特別容易掉寶
  if (drop && unlockTreasure(drop.id)) r.treasure = drop;

  // 〽️ 餘震：攤倒那一下多滾一次，等於兩次機會
  if (r.flat && grants('aftershock')) {
    const again = rollTreasure(TUNING.flatDropBoost);
    if (again && unlockTreasure(again.id)) r.treasure2 = again;
  }

  if (!v.isMine && v.uid) {                          // 記下幫過誰，成就要用
    me.helped = { ...me.helped, [v.uid]: (me.helped[v.uid] || 0) + 1 };
  }

  v.squashes += 1;                                   // 眼前這隻格魯的總數
  if (v.isMine) state.myGru.squashes = v.squashes;

  checkAchievements();                     // 成就用既有欄位判定，很便宜

  if (state.mode === 'member') {
    // 在自己家就直接用自己的 uid。之前依賴 state.viewing.uid，
    // 而格魯快照還沒回來時那是 null —— 結果整批寫入的對象是 null，
    // 格魯和小圈子總數兩份就被整個跳過，只有個人資料寫得出去。
    const targetUid = v.isMine ? (state.me.uid || v.uid) : v.uid;
    // 記在這個對象名下。換對象不用先送出 —— 兩邊各自累積，flush 一次送一個。
    // ⚠️ 這一下賺到的魚**全部**都要進佇列，包含攤倒給的那筆。
    // 之前只送 r.gained，攤倒的 150 只加在本機的 me.fish 上 ——
    // 伺服器從來沒收到，所以下一次快照重算就把它抹掉了。
    // 症狀：攤倒給的 150 過一陣子自己消失。
    const earned = r.gained + (r.flatFish || 0);
    pendAdd(targetUid, 1, earned, r.goldfish ? 1 : 0);
    outboxAdd(me.uid, targetUid, 1, earned, r.goldfish ? 1 : 0);   // 先落地再說
    scheduleFlush();                     // 停手 1.5 秒就寫出去，不要等滿 8 秒
    if (state.pending >= TUNING.maxPerFlush) flush();
  } else {
    state.global.squashes += 0;                      // 訪客不計入小圈子
    saveGuest();
  }
  sync();
  return r;
}

/* ------------------------------------------------------------ 批次寫入 -- */
// 待送的點擊照「壓在誰家」分開記 —— 跟待送匣（outbox）同一個形狀。
//
// ⚠️ 本來是一個 flushTarget ＋ 一組總數。問題是換對象時的那行
// `if (flushTarget !== targetUid) flush()` 在前一批還在送的時候會直接 return，
// 下一行卻照樣把對象換掉 —— 於是在自己家賺的魚被算到朋友頭上，
// 而待送匣裡「自己家」那筆永遠沒人結清。每次重開就再加一次，魚永遠用不完。
//
// 分開記之後，結清用的 key 一定跟記錄時的 key 相同，不會再有孤兒。
let pendBy = {};                         // { uid: { n, fish, gold } }
let pendFish = 0, pendGold = 0;          // 總數，給快照重算和畫面用
let flushing = false, flushTimer = null;

function syncPendTotals() {
  let n = 0, fish = 0, gold = 0;
  for (const it of Object.values(pendBy)) { n += it.n; fish += it.fish; gold += it.gold; }
  state.pending = n; pendFish = fish; pendGold = gold;
}
function pendAdd(uid, n, fish, gold) {
  if (!uid) return;                      // 對象不明就不要記，免得又出現一筆 "null"
  const it = (pendBy[uid] ||= { n:0, fish:0, gold:0 });
  it.n += n; it.fish += fish; it.gold += gold;
  syncPendTotals();
}
// 這一批要送哪個對象。一次只送一個，剩下的排下一輪 ——
// 這樣「寫出去的量」和「結清的 key」永遠是同一筆。
function pendPick() {
  return Object.keys(pendBy).find(k => {
    const it = pendBy[k];
    return it.n || it.fish || it.gold;
  }) || null;
}
export const _pendForTest = () => ({ by: JSON.parse(JSON.stringify(pendBy)), ...pendTotalsForTest() });
const pendTotalsForTest = () => ({ n: state.pending, fish: pendFish, gold: pendGold });
// 正在送出、但伺服器還沒確認的量。
// 少了這個，送出期間來的快照會用「還沒加上這批」的伺服器數字覆蓋畫面，
// 看起來就像數字自己往回跳。
let inflight = { n:0, fish:0, gold:0 };
let inflightInc = {};        // 已經送出、但還沒收到回音的那批 queueInc

// 本機已經扣掉、伺服器還不知道的量。
// 快照拿回來的是伺服器的舊數字，不加上這個就會把剛買的東西「退錢」——
// 症狀就是用金魚買寶物之後，點一下畫面又變回原來的金魚數。
const pendIncOf = f => (pendInc[f] || 0) + (inflightInc[f] || 0);
// 排隊中 ＋ 送出中的所有增減，攤成一個物件交給 planSnapshot()
const pendIncAll = () => {
  const out = { ...inflightInc };
  for (const [f, v] of Object.entries(pendInc)) out[f] = (out[f] || 0) + v;
  return out;
};
// 把「還沒被伺服器確認的增減」整份存進待送匣。
// 送出中的那批也要算 —— 送出途中重整的話，那批就只剩這裡有紀錄。
const saveInc = () => outboxSaveInc(state.me.uid, pendIncAll());

// 對外只是為了看得見（測試與主控台除錯用）
export const pendingDelta = f => pendIncOf(f);
let failCount = 0, blockedLogged = false;

// 停手之後很快就寫出去。原本只靠 8 秒的定時批次，壓兩下馬上關掉就來不及。
// 連續狂點時 timer 會一直被重設，所以一整串點擊仍然只算一次寫入。
function scheduleFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => flush(), TUNING.quietFlushMs);
}
// 待寫入的欄位。**絕對不能把 FieldValue 物件直接堆在同一個 key 上** ——
// 以前是 `pendPatch = { ...pendPatch, ...p }`，同一個 key 直接覆蓋：
//   學會熟練 → { skills: arrayUnion('press1') }
//   還沒送出去就學了重壓 → { skills: arrayUnion('press2') }  ← 把上一筆蓋掉
// 伺服器只收到 press2，於是「重壓學會了，熟練卻沒有」。
// 金魚更慘：連買兩個寶物只會扣到後面那一筆的錢。
//
// 所以這裡只記「意圖」（要加多少、要加哪些、要設成什麼），
// FieldValue 等到 flush 的時候才組出來，合併規則才會是對的。
let pendInc = {}, pendUnion = {}, pendSet = {}, pendReconcile = false;
// 把 planFlush() 給的意圖換成真正的 FieldValue。
// 這是唯一一個知道 Firebase 長什麼樣的地方，所以也是唯一不需要測試的地方 ——
// 它沒有任何判斷，只有翻譯。
function materialize(obj, F) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isNow(v))        out[k] = F.serverTimestamp();
    else if (isInc(v))   out[k] = F.increment(v.__inc);
    else if (isUnion(v)) out[k] = F.arrayUnion(...v.__union);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = materialize(v, F);
    else                 out[k] = v;
  }
  return out;
}

// 排隊中的增減。每次變動都順手落地 —— 不然停手的那 6 秒內重整，
// 扣款就沒了：禮物照樣送出去（信箱是立刻寫的），魚卻退回來，等於白拿。
const queueInc   = (f, n) => { pendInc[f] = (pendInc[f] || 0) + n; saveInc(); };
const queueUnion = (f, v) => { (pendUnion[f] ||= new Set()).add(v); };  // 取聯集
const queueSet   = (f, v) => { pendSet[f] = v; };                       // 絕對值，新的贏
const hasPend = () => pendReconcile
  || Object.keys(pendInc).length || Object.keys(pendUnion).length || Object.keys(pendSet).length;

export async function flush() {
  if (state.mode !== 'member' || !fb) return;
  // 個人資料還沒讀進來就先不要寫。
  // 之前是「照寫，但跳過絕對值欄位」，那留下一個窗口：只要有一次 flush 落在
  // 這個窗口裡，連續天數／凍結卡／幫忙額度就整批不會被寫出去。
  // 乾脆等資料到齊再寫 —— 點擊本來就有待送匣墊著，不會掉。
  if (!state.me.loaded) {
    if (!blockedLogged) {                 // 只印一次，但一定要印
      blockedLogged = true;
      console.warn('POPGRU 寫入暫緩：個人資料還沒讀到（等伺服器的第一份快照）');
    }
    scheduleFlush(); return;
  }
  blockedLogged = false;
  // 前一次還在送就晚點再試。少了這個重排，送出期間累積的點擊
  // 要等 8 秒的保底定時器才會被撿走，剛好卡在「壓完馬上關掉」的空隙。
  if (flushing) { scheduleFlush(); return; }
  clearTimeout(flushTimer);
  const target = pendPick();
  // 一批最多送 maxPerFlush 下，超過的留到下一輪（見 plan.js 的 takeChunk）
  const { send, rest } = takeChunk(target ? pendBy[target] : null, TUNING.maxPerFlush);
  const n = send.n, fish = send.fish, gold = send.gold;
  const inc = pendInc, uni = pendUnion, set = pendSet, magic = pendMagic;
  if (!n && !fish && !gold && !magic.n && !hasPend()) return;

  flushing = true;
  inflight = { n, fish, gold };                 // 送出期間先記著，快照才不會把畫面往回拉
  inflightInc = inc;                            // 扣款也一樣，不然畫面會先退錢再扣一次
  if (target) {
    delete pendBy[target];
    if (rest) pendAdd(target, rest.n, rest.fish, rest.gold);   // 剩下的留著，下一輪再送
  }
  syncPendTotals();
  pendInc = {}; pendUnion = {}; pendSet = {}; pendReconcile = false;
  pendMagic = { uid:null, n:0 };
  const { F, db } = fb, me = state.me;
  try {
    // 「要寫什麼」全部在 planFlush() 裡決定 —— 那是純函式，測得到。
    // 這裡只負責把意圖換成 FieldValue 然後送出去。
    const plan = planFlush({ me, n, fish, gold, target, inc, uni, set, magic, now: Date.now() });
    plan.warnings.forEach(k =>
      console.error(`POPGRU 欄位 ${k} 是 undefined，這次先跳過它（這是 bug）`));

    const b = F.writeBatch(db);
    b.set(userRef(me.uid), materialize(plan.user, F), { merge:true });
    for (const g of plan.grus)   b.set(gruRef(g.uid), materialize(g.data, F), { merge:true });
    for (const v of plan.visits) b.set(visitRef(v.gru, v.from), materialize(v.data, F), { merge:true });
    if (plan.global)             b.set(globalRef(), materialize(plan.global, F), { merge:true });
    await b.commit();
    if (n || fish || gold) outboxSettle(me.uid, target, n, fish, gold);   // 確定寫進去了才扣
    failCount = 0;
    console.log(`POPGRU 已寫入 +${n} 下 · 連勝=${me.streak} 幫忙=${me.helpToday} ` +
                `凍結卡=${me.freezes} 雙倍=${me.double}`);
  } catch (e) {
    // 寫入失敗必須看得見。之前只是 console.warn，結果整整一個多小時
    // 沒有任何資料寫進去，畫面上卻完全沒有徵兆。
    failCount++;
    const authUid = fb.auth && fb.auth.currentUser && fb.auth.currentUser.uid;
    console.error(
      `POPGRU 寫入失敗 #${failCount}｜code=${e && e.code}｜${e && e.message}
` +
      `  這批：+${n} 下 給 ${target}
` +
      `  登入身分=${authUid}  我方 uid=${me.uid}  ${authUid === me.uid ? '(一致)' : '(不一致！)'}
` +
      `  等在待送匣的不會掉，但伺服器沒收到`);
    // 診斷資訊直接帶到畫面上。朋友在手機上很難開主控台，
    // 一張截圖就要能看出是哪一種失敗。
    if (failCount === 3) emit('writefail', {
      code: e && e.code, message: e && e.message,
      n, toSelf: target === me.uid, uidOk: authUid === me.uid,
      waiting: state.pending + n,
    });
    if (target) pendAdd(target, n, fish, gold);   // 退回原本那個對象名下，不會跑到別人身上
    // 退回去也要用合併的方式，不能整包塞回去 —— 這段期間可能又累積了新的
    for (const [f, v] of Object.entries(inc)) queueInc(f, v);
    for (const [f, s] of Object.entries(uni)) s.forEach(v => queueUnion(f, v));
    for (const [f, v] of Object.entries(set)) if (!(f in pendSet)) pendSet[f] = v;
    if (magic.n) pendMagic = { uid: magic.uid,
                               n: (pendMagic.uid === magic.uid ? pendMagic.n : 0) + magic.n };
  } finally {
    flushing = false;
    inflight = { n:0, fish:0, gold:0 };
    // ⚠️ 順序不能反。saveInc() 存的是 inflightInc ＋ pendInc，
    // 所以一定要先把「已經送出去的那批」清掉再存 ——
    // 反過來的話，寫入成功後那筆扣款又被存回待送匣，而且沒人會去清它，
    // 下次重整就再扣一次。重整幾次就扣幾次，金魚會一路變成負的。
    inflightInc = {};
    saveInc();                  // 成功就剩下沒送的，失敗就是全部退回來的
    if (pendPick()) scheduleFlush();             // 還有別的對象在排隊
    if (state.pending || pendFish || pendGold) scheduleFlush();   // 期間又累積了就再送
  }
}

/* ----------------------------------------------------------- 名單 / 足跡 -- */
// 這三個查詢每次都要讀好幾份文件（名單一次就是全員）。
// 面板一開就重查的話，來回點幾次商店和信箱就燒掉幾百次讀取，
// 所以加一層時間快取；真的需要最新資料時傳 force。
const fetchedAt = { roster:0, visits:0, inbox:0 };
const stale = k => Date.now() - fetchedAt[k] >= TUNING.listTtlMs;

export async function loadRoster(force) {
  if (!fb) return;
  if (!force && !stale('roster') && state.roster.length) return;
  fetchedAt.roster = Date.now();
  try {
    const { F } = fb;
    const q = F.query(F.collection(fb.db,'grus'), F.orderBy('lastSquashedAt','desc'), F.limit(TUNING.rosterSize));
    const snap = await F.getDocs(q);
    state.roster = snap.docs.map(d => ({ uid:d.id, ...d.data() }));
    sync();
  } catch (e) { console.warn('讀取名單失敗：', e); }
}

export async function loadVisits(force) {
  if (!fb || state.mode !== 'member') return;
  if (!force && !stale('visits')) return;
  fetchedAt.visits = Date.now();
  try {
    const { F } = fb;
    const q = F.query(F.collection(fb.db,'grus',state.me.uid,'visits'), F.orderBy('at','desc'), F.limit(20));
    const snap = await F.getDocs(q);
    state.visits = snap.docs.map(d => ({ uid:d.id, ...d.data() })).filter(v => v.uid !== state.me.uid);
    sync();
  } catch (e) { console.warn('讀取足跡失敗：', e); }
}

export async function setGruName(name) {
  const n = String(name).trim().slice(0, 12) || DEFAULT_GRU_NAME;
  state.myGru.name = n;
  if (state.viewing.isMine) state.viewing.name = n;
  sync();
  if (state.mode === 'member' && fb) {
    fb.F.setDoc(gruRef(state.me.uid), { name:n }, { merge:true })
      .catch(e => console.warn('改格魯名失敗：', e));
  } else { saveGuest(); }
}

// 暱稱。同時要更新格魯上的 ownerName，名單才看得到新名字。
export async function setNick(n) {
  // realName() 也擋掉有人直接把暱稱打成「無名氏」——那樣會跟「沒設定」
  // 長得一模一樣，別人根本分不出來
  const nick = realName(String(n || '').slice(0, 12));
  state.me.nick = nick;
  state.me.name = nick || state.me.googleName || NO_NAME;
  // 本機也要立刻改，別等快照繞一圈回來 ——
  // 否則畫面會慢半拍，syncOwnerName() 也會判斷成不一致而多寫一次
  state.myGru.ownerName = state.me.name;
  if (state.viewing.isMine) state.viewing.ownerName = state.me.name;
  sync();
  if (state.mode === 'member' && fb) {
    const { F } = fb;
    const b = F.writeBatch(fb.db);
    b.set(userRef(state.me.uid), { nick: nick, name: state.me.name }, { merge:true });
    b.set(gruRef(state.me.uid),  { ownerName: state.me.name }, { merge:true });
    // 不 await：Firestore 離線時會把寫入排隊，await 下去畫面就卡住了
    // 不重查名單：新名字我們自己就知道，直接改本機那一筆，省下整份查詢
    b.commit().catch(e => console.warn('改暱稱失敗：', e));
    const mine = state.roster.find(g => g.uid === state.me.uid);
    if (mine) mine.ownerName = state.me.name;
  } else { saveGuest(); }
}

export const ownsHat  = e => !!e && state.me.ownedHats.includes(e);
export const hatLocked = e => hatInfo(e).need > globalNow();

// 解鎖一頂帽子。付一次錢，之後換戴免費。
// 帽子的解鎖走 buySkin('hat', …)，這裡只留給舊呼叫點用
export async function buyHat(emoji) { return buySkin('hat', emoji); }

/* ----------------------------------------------------------------- 外觀 -- */
const skinKey = (kind, id) => `${kind}:${id}`;
// 預設款（cost 0）視同人人都有
export const ownsSkin = (kind, id) =>
  skinInfo(kind, id)?.cost === 0
  || state.me.ownedSkins.includes(skinKey(kind, id))
  // 帽子在舊版是獨立的 ownedHats，併進外觀系統之後要繼續認得，不能讓人重買
  || (kind === 'hat' && state.me.ownedHats.includes(id));
export const skinLocked = (kind, id) => (skinInfo(kind, id)?.need || 0) > globalNow();

export async function buySkin(kind, id) {
  const info = skinInfo(kind, id);
  if (!info) throw new Error('沒有這個外觀');
  if (ownsSkin(kind, id))   throw new Error('已經解鎖過了');
  if (skinLocked(kind, id)) throw new Error(`要小圈子壓到 ${info.need.toLocaleString('en-US')} 下才解得開`);
  if (state.me.fish < info.cost) throw new Error('魚不夠');

  state.me.fish -= info.cost;
  state.me.ownedSkins = [...state.me.ownedSkins, skinKey(kind, id)];
  if (kind === 'hat') state.me.ownedHats = [...state.me.ownedHats, id];
  sync();
  if (state.mode === 'member') {          // 排隊不需要連線
    // 走一般的存檔佇列。自己另外寫一份的話，扣款就不在 pendInc 裡，
    // 快照回音會把畫面上的魚「退」回去。
    queueInc('fish', -info.cost);
    queueUnion('ownedSkins', skinKey(kind, id));
    if (kind === 'hat') queueUnion('ownedHats', id);      // 舊欄位一起維護，別的裝置才讀得到
    scheduleFlush();
  } else { saveGuest(); }
  await setSkin(kind, id);
}

// 換已解鎖的外觀（免費）。外觀存在格魯上，所以來訪的人也會看到。
// 帽子是特例：它在格魯文件的最上層（gru.hat），不在 skin 裡面 ——
// 舊資料就是那樣存的，改結構等於要遷移所有人的帽子，不值得。
export async function setSkin(kind, id) {
  if (kind === 'hat') return setHat(id === 'none' ? null : id);
  if (!ownsSkin(kind, id)) throw new Error('還沒解鎖這個外觀');
  state.myGru.skin = { ...state.myGru.skin, [kind]: id };
  if (state.viewing.isMine) state.viewing.skin = { ...state.myGru.skin };
  sync();
  if (state.mode === 'member' && fb) {
    fb.F.setDoc(gruRef(state.me.uid), { skin: state.myGru.skin }, { merge:true })
      .catch(e => console.warn('存外觀失敗：', e));
  } else { saveGuest(); }
}

// 目前戴／拿著什麼。帽子從 gru.hat 讀，其他從 gru.skin 讀。
export const wornSkin = (gru = state.viewing) => ({
  ...defaultSkin(), ...(gru.skin || {}), hat: gru.hat || 'none',
});

// 裝扮增益：看「持有幾件」，不看「配備什麼」。
// 這樣就不會有人被迫戴著醜帽子只因為它比較強。
export function cosmeticCount() {
  const keys = new Set(state.me.ownedSkins);
  state.me.ownedHats.forEach(h => keys.add(skinKey('hat', h)));   // 舊紀錄也算
  return keys.size;
}
export const cosmeticBonus = () =>
  Math.min(TUNING.cosmeticCap, cosmeticCount() * TUNING.cosmeticPerItem);

/* ----------------------------------------------------------------- 寶物 -- */
export const hasTreasure = id => state.me.treasures.includes(id);

// 增益是「解鎖就生效」，不需要裝備。同一條軸上的多個寶物直接相加。
export function buffOf(kind) {
  let v = 0;
  for (const id of state.me.treasures) {
    const t = treasureInfo(id);
    if (t && t.buff.kind === kind) v += t.buff.value;
  }
  // 技能跟寶物共用同一套 kind，所以學到的效果直接疊上去，
  // 不用在每個用到 buffOf() 的地方各加一次。
  for (const id of state.me.skills || []) {
    const s = skillInfo(id);
    if (s && s.buff && s.buff.kind === kind) v += s.buff.value;
  }
  return v;
}

export const helpedCount = () => Object.keys(state.me.helped || {}).length;

// 一開始就能買的帽子（不用等里程碑）。帽癡成就只看這一批。
export const starterHats = () => SKINS.hat.filter(h => h.cost > 0 && !h.need);

// 小圈子總數：伺服器的數字 ＋ 這台裝置還沒送出去的點擊。
// 直接讀 state.global.squashes 的話，那是「上一次寫入時的快照」——
// 你連壓 20 秒畫面完全不動，然後突然跳一大格。里程碑進度條也跟著卡住。
// 個人累計老早就是這樣算的（v0.9），小圈子總數卻一直漏掉。
export const globalNow = () =>
  state.global.squashes + state.pending;   // 送出中的那批本地快取已經算過了

// 🕵️ 情報網：每幫過一個不同的人，掉落機率 +2%，最多 +20%。
// 這是交會節點，所以它同時吃社交和探寶兩邊的投資 —— 數值本身不大，
// 重點是它讓「常去幫別人」這件事對探寶有意義。
export const intelBonus = () =>
  grants('intel') ? Math.min(0.20, helpedCount() * 0.02) : 0;

// 攤一次平均要幾下。跟金魚一樣用除法，增益再多也不會退化成「每下都攤」。
export const flatOdds = () =>
  Math.max(1, Math.round(TUNING.flatOdds / (1 + Math.max(0, buffOf('flat')))));

// 下一條金魚要幾下（🔮 水晶球、🌠 極光、🕛 準時、📜 追本溯源、🪨 重壓 都會讓它變少）
//
// ⚠️ 這裡本來是 `門檻 × (1 - 增益)`，而 gold 的增益全部收齊剛好是 1.00 ——
// 350 × 0 = 0，夾成 1，變成「每點一下掉一條金魚」。
// `(1 - X)` 這個形式只要 X 逼近 1 就會崩，而收集遊戲的增益本來就會越加越多。
//
// 改成除法：X 是「掉落頻率變幾倍」，永遠除不到 0，語意也才對得上
// 「更容易掉 +25%」＝ 1.25 倍。全部收齊是 2 倍（350 → 175）。
export const goldfishOdds = () =>
  Math.max(1, Math.round(TUNING.goldfishOdds / (1 + Math.max(0, buffOf('gold')))));
// 距離下一條金魚的進度 0～1
export const goldfishProgress = () =>
  Math.min(1, (state.me.goldTick || 0) / goldfishOdds());

/* --------------------------------------------------------------- 技能樹 -- */
// 技能點總數完全由 lifetime 推導出來，資料庫只存「學會了哪些」。
// 算得出來的東西就不要儲存 —— 沒有計數器，就沒有被快照覆蓋而回滾的機會。
// （v0.9 之前連勝歸零、幫忙額度跳回 300，全都是絕對值欄位被覆蓋造成的。）
export const spTotal = () => {
  const n = state.me.lifetime || 0;
  return SP_STEPS.filter(x => n >= x).length
       + MILESTONES.filter(m => n >= m.at).length
       + spBought();                       // 用金魚換來的
};
export const spSpent = () =>
  (state.me.skills || []).reduce((n, id) => n + (skillInfo(id)?.cost || 0), 0);
export const spLeft  = () => Math.max(0, spTotal() - spSpent());

export const hasSkill = id => (state.me.skills || []).includes(id);
export const axisDone = axis => SKILLS.filter(s => s.axis === axis).every(s => hasSkill(s.id));

// 有沒有解鎖某個「權限」（不是數值的那種效果）
export const grants = key =>
  (state.me.skills || []).some(id => skillInfo(id)?.grants === key);

// 學不學得起。可以就回 null，不行就回一句能直接顯示給人看的原因。
export function skillBlock(id) {
  const sk = skillInfo(id);
  if (!sk) return '沒有這個技能';
  if (hasSkill(id)) return '已經學會了';
  // 交會節點會有兩個前置（分別在兩條軸上），所以要全部列出來
  const missing = skillNeeds(sk).filter(x => !hasSkill(x));
  if (missing.length) {
    return `要先學${missing.map(x => `「${skillInfo(x).name}」`).join('和')}`;
  }
  const short = sk.cost - spLeft();
  if (short > 0) return `技能點不夠，還差 ${short} 點`;
  return null;
}
export const canLearn = id => !skillBlock(id);

// 學會一個技能。跟寶物一樣用 arrayUnion，重複呼叫沒有副作用。
// 不做洗點：選擇有重量才有意義。
// 魔法手（社交軸第四層）。一天一次，直接幫某個朋友壓一批，
// 而且**不吃你自己的幫忙額度** —— 那才是這個技能值 5 點的原因。
export const magicHandLeft = () =>
  !grants('magichand') ? 0 : (state.me.magicDay === dayStr() ? 0 : 1);

// 在一位朋友身上留下一隻手。之後你在自己家壓的每一下都會同時幫他壓一下，
// 直到額度用完為止（見 squash()）。一天只能留一次。
export async function magicHand(toUid, toName) {
  if (state.mode !== 'member' || !fb) throw new Error('要登入才能用魔法手');
  if (!grants('magichand'))   throw new Error('還沒學會魔法手');
  if (toUid === state.me.uid) throw new Error('魔法手是留給朋友的');
  if (!magicHandLeft())       throw new Error('今天的魔法手已經留出去了，明天再來');

  const n = TUNING.magicHandClicks, me = state.me;
  me.magicHand = { uid: toUid, name: toName || '朋友', left: n };
  me.magicDay = dayStr();
  sync();
  scheduleFlush();                     // magicHand / magicDay 走一般的存檔路徑

  // 通知對方。這封信不給東西，只是讓他知道有人留了一隻手在他家。
  try {
    const { F } = fb;
    await F.setDoc(F.doc(inboxCol(toUid)), {
      from:me.uid, fromName:me.name, type:'magichand', hits:n,
      at:F.serverTimestamp(), read:false,
    });
  } catch (e) { console.warn('魔法手通知失敗：', e); }
  return n;
}

// 金魚換技能點。里程碑和累計門檻給的點數是固定的，後期會越來越慢，
// 所以要有一個「一直都能推進」的來源 —— 而金魚在買完商店那幾個寶物之後
// 本來就沒有用途了，剛好接起來。
// 換掉的金魚記在 spBought，跟推導出來的點數相加。
export const spBought = () => state.me.spBought || 0;

export function buySkillPoint(qty = 1) {
  const n = clampQty(qty);
  const cost = TUNING.goldPerSkillPoint * n;
  if (state.me.goldfish < cost)
    throw new Error(`金魚不夠，需要 ${cost} 條`);
  state.me.goldfish -= cost;
  state.me.spBought = spBought() + n;
  if (state.mode === 'member') {          // 排隊不需要連線
    queueInc('goldfish', -cost);
    queueSet('spBought', state.me.spBought);
    scheduleFlush();
  } else { saveGuest(); }
  sync();
  return n;
}

// 修補：只要擁有某一層，前面所有層一定都付過錢（學的時候有前置檢查）。
// v0.10.4 之前的 queuePatch 會把同一個 key 的 arrayUnion 互相蓋掉，
// 於是有人變成「重壓學會了，熟練卻沒有」。這裡把缺的補回去。
export function repairSkills() {
  const have = new Set(state.me.skills || []);
  let added = 0;
  // 反覆補到不再增加為止 —— 交會節點的前置自己也有前置
  for (let pass = 0; pass < SKILLS.length; pass++) {
    const before = have.size;
    for (const id of [...have]) {
      const sk = skillInfo(id);
      if (!sk) continue;
      for (const need of skillNeeds(sk)) if (!have.has(need)) have.add(need);
      // 一般節點：同一軸比它低的層全部補上
      if (sk.axis !== 'cross') {
        for (const lower of SKILLS.filter(s => s.axis === sk.axis && s.tier < sk.tier)) {
          have.add(lower.id);
        }
      }
    }
    if (have.size === before) break;
  }
  added = have.size - (state.me.skills || []).length;
  if (!added) return 0;
  state.me.skills = [...have];
  console.warn(`POPGRU 補回 ${added} 個被寫入問題弄丟的技能`);
  if (state.mode === 'member') { pendReconcile = true; scheduleFlush(); }
  else { saveGuest(); }
  return added;
}

export function learnSkill(id) {
  const why = skillBlock(id);
  if (why) throw new Error(why);
  state.me.skills = [...(state.me.skills || []), id];
  if (state.mode === 'member') {          // 排隊不需要連線
    // 不用排一筆 arrayUnion：flush 每次都會把完整清單送上去，
    // 這裡只要讓它知道「有東西要對帳」就好
    pendReconcile = true;
    scheduleFlush();
  } else { saveGuest(); }
  checkAchievements();            // 點滿一整條軸會拿到 🌳 專精
  sync();
  emit('skill', skillInfo(id));
  return skillInfo(id);
}

// 道具的實際價格。畫面和扣款都走這裡，兩邊才不會講不一樣的數字。
//   🧊 碎冰  → 凍結卡打折
//   🎁 人緣  → 其他道具打折
// 金魚價不打折（金魚太難拿，再打折就沒有份量了）
export function itemCost(key) {
  const item = ITEMS[key];
  if (!item || !item.cost) return 0;
  if (item.gold) return item.cost;
  const raw = key === 'freeze' ? buffOf('freezeOff') : buffOf('giftOff');
  const off = Math.min(TUNING.maxDiscount, Math.max(0, raw));   // 再多也不會變免費
  return Math.max(1, Math.round(item.cost * (1 - off)));
}
export const bestHelped  = () => Math.max(0, ...Object.values(state.me.helped || {}));

// 解鎖一個寶物。重複呼叫沒有副作用。
export function unlockTreasure(id, quiet) {
  if (!treasureInfo(id) || hasTreasure(id)) return false;
  state.me.treasures = [...state.me.treasures, id];
  if (state.mode === 'member') {          // 排隊不需要連線
    pendReconcile = true;
    scheduleFlush();
  } else { saveGuest(); }
  if (!quiet) emit('treasure', treasureInfo(id));
  return true;
}

// 商店寶物用金魚買（金魚原本只能買金牌，這樣它有第二個用途）
export async function buyTreasure(id) {
  const t = treasureInfo(id);
  if (!t || t.source !== 'shop') throw new Error('這個不是商店寶物');
  if (hasTreasure(id))           throw new Error('已經有了');
  if (state.me.goldfish < t.gold) throw new Error(`金魚不夠，需要 ${t.gold} 條`);
  state.me.goldfish -= t.gold;
  if (state.mode === 'member') {          // 排隊不需要連線，flush() 自己會等
    queueInc('goldfish', -t.gold);
    scheduleFlush();
  }
  unlockTreasure(id);
  sync();
}

// 成就都用既有欄位判定，不需要額外的計數器（helped / giftsReceived 除外）
const ACHIEVE = {
  first:   () => state.me.lifetime >= 1,
  k1:      () => state.me.lifetime >= 1000,
  week:    () => state.me.streak >= 7,
  month:   () => state.me.streak >= 30,
  nb3:     () => helpedCount() >= 3,
  nb5:     () => helpedCount() >= 5,
  loved:   () => (state.me.giftsReceived || 0) >= 10,
  mt100k:  () => globalNow() >= 100000,
  stylish: () => cosmeticCount() >= 10,
  // 只算「一開始就能買」的帽子。本來是全部帽子，但里程碑帽子要等小圈子壓到
  // 那個數字才買得到 —— 還沒拿到的人會卡住，而且每次加里程碑（v0.13.0 加到
  // 一千萬）都讓它更難。一個成就的條件不應該隨著更新自己變難。
  hatlove: () => starterHats().every(h => ownsSkin('hat', h.id)),
  master:  () => Object.keys(AXES).some(a => axisDone(a)),
};

// 回傳這次新解鎖的清單。上線當下大家會一次達成好幾個，所以呼叫端要合併通知。
export function checkAchievements() {
  const got = [];
  for (const [id, test] of Object.entries(ACHIEVE)) {
    if (hasTreasure(id)) continue;
    let ok = false; try { ok = test(); } catch {}
    if (ok && unlockTreasure(id, true)) got.push(treasureInfo(id));
  }
  if (got.length) { sync(); emit('treasures', got); }
  return got;
}

// 掉落。稀有的先擲，才不會被常見的蓋過去。
function rollTreasure(boost = 1) {
  const mult = (1 + buffOf('drop') + intelBonus()) * boost;
  const pool = TREASURES
    .filter(t => t.source === 'drop' && !hasTreasure(t.id))
    // 傳說與神話要先在探寶軸點出權限，沒點就根本不在池子裡。
    // 「看得到但還拿不到」是技能樹的重點，不是漏掉的判斷。
    .filter(t => !RARITY[t.rarity].needs || grants(RARITY[t.rarity].needs))
    .sort((a, b) => RARITY[b.rarity].odds - RARITY[a.rarity].odds);
  for (const t of pool) {
    if (Math.random() < mult / RARITY[t.rarity].odds) return t;
  }
  return null;
}

// 換戴已解鎖的帽子（免費），或傳 null 脫掉
export async function setHat(emoji) {
  if (emoji && !ownsHat(emoji)) throw new Error('還沒解鎖這頂帽子');
  state.myGru.hat = emoji;
  if (state.viewing.isMine) state.viewing.hat = emoji;
  sync();
  if (state.mode === 'member' && fb) {
    fb.F.setDoc(gruRef(state.me.uid), { hat:emoji }, { merge:true })
      .catch(e => console.warn('存帽子失敗：', e));
  } else { saveGuest(); }
}

/* ----------------------------------------------------------------- 信箱 -- */
export async function loadInbox(force) {
  if (!fb || state.mode !== 'member') return;
  if (!force && !stale('inbox')) return;
  fetchedAt.inbox = Date.now();
  try {
    const { F } = fb;
    const q = F.query(inboxCol(state.me.uid), F.orderBy('at','desc'), F.limit(40));
    const snap = await F.getDocs(q);
    state.inbox = snap.docs.map(d => ({ id:d.id, ...d.data() }));
    sync();
  } catch (e) { console.warn('讀取信箱失敗：', e); }
}

export function canPoke(uid) {
  try {
    const m = JSON.parse(localStorage.getItem(POKE_KEY) || '{}');
    return Date.now() - (m[uid]||0) > TUNING.pokeCooldownMs;
  } catch { return true; }
}
const markPoke = uid => {
  try {
    const m = JSON.parse(localStorage.getItem(POKE_KEY) || '{}');
    m[uid] = Date.now(); localStorage.setItem(POKE_KEY, JSON.stringify(m));
  } catch {}
};

export async function sendItem(toUid, key, extra = {}, qty = 1) {
  if (state.mode !== 'member') throw new Error('要登入才能送東西');
  const item = ITEMS[key];
  if (!item)                            throw new Error('沒有這個道具');
  if (toUid === state.me.uid)           throw new Error('不能送給自己');
  if (key === 'poke' && !canPoke(toUid)) throw new Error('剛剛才戳過，等一下再戳');

  const n = item.stack ? clampQty(qty) : 1;
  const cost = itemCost(key) * n;
  const bal = item.gold ? state.me.goldfish : state.me.fish;
  if (cost > 0 && bal < cost) throw new Error(item.gold ? '金魚不夠' : '魚不夠');

  await flush();
  const { F } = fb;
  const b = F.writeBatch(fb.db);
  b.set(F.doc(inboxCol(toUid)), {
    from:state.me.uid, fromName:state.me.name, type:key,
    at:F.serverTimestamp(), read:false, ...(n > 1 ? { qty:n } : {}), ...extra,
  });
  await b.commit();
  // ⚠️ 扣款一定要走一般的存檔佇列，跟「買給自己」同一條路。
  //
  // 本來這裡是自己在批次裡寫 increment(-cost)，commit 之後再扣一次本機 ——
  // 但 Firestore 在 commit 當下就把 increment 套到本地快取了，快照會把它帶回來。
  // 所以那次「再扣一次本機」就是扣第二次：
  //   畫面 -42（快照）→ 又 -42（這行）→ 下一次快照從伺服器重算又 +42 跳回來。
  // 而且因為沒經過 queueInc，帳面上完全看不到這筆扣款，查了好幾輪都查錯地方。
  if (cost > 0) {
    if (DEBUG) console.log(`POPGRU 送人 ${key} ×${n}｜合計 ${cost}｜送之前 ` +
      `${item.gold ? state.me.goldfish : state.me.fish}`);
    if (item.gold) { state.me.goldfish -= cost; queueInc('goldfish', -cost); }
    else           { state.me.fish     -= cost; queueInc('fish',     -cost); }
    scheduleFlush();
    sync();
  }
  if (key === 'poke') markPoke(toUid);
}

export async function buyForSelf(key, qty = 1) {
  const item = ITEMS[key], me = state.me;
  if (!item?.self)        throw new Error('這個不能買給自己');
  const n = item.stack ? clampQty(qty) : 1;
  const cost = itemCost(key) * n;
  if (me.fish < cost) throw new Error('魚不夠');

  if (DEBUG) console.log(`POPGRU 買給自己 ${key} ×${n}｜合計 ${cost}｜買之前 ${me.fish}`);
  me.fish -= cost;
  if (key === 'freeze') me.freezes += n;
  if (key === 'double') me.double  += (TUNING.doubleClicks + buffOf('double')) * n;   // 🌌 星塵
  sync();

  if (state.mode === 'member') {          // 排隊不需要連線
    // 要跟本機扣的一致，不能用原價。
    // freezes / double 是絕對欄位，flush 每次都會寫，不用再排一次。
    queueInc('fish', -cost);
    scheduleFlush();
  } else { saveGuest(); }
}

// 把一批信件的內容套進本機狀態，回傳各項總數。
//
// 這一段刻意跟網路分開：之前它埋在 collectInbox() 裡面，
// 而 collectInbox() 需要連線才跑得動，所以測試碰不到它 ——
// 「收到的凍結卡六秒後消失」就這樣躲過了所有測試。
export function applyInbox(msgs) {
  // ⚠️ 收下來的東西一定要先進本機狀態。
  //
  // 之前這整段埋在 collectInbox() 裡，而且「只寫伺服器、完全沒動 state.me」。
  // 但 flush() 每 6 秒就會把 freezes / double 這兩個絕對值欄位
  // 用本機的舊值寫回伺服器 —— 於是收到的凍結卡和雙倍魚六秒內被自己蓋掉。
  // 信還在，東西沒了。
  //
  // 跟 v0.9 連勝歸零是同一個病：**絕對值欄位的本機值就是唯一真相**，
  // 任何人改了它都必須改在本機，不能只改伺服器。
  const me = state.me;
  let fish = 0, freezes = 0, dbl = 0, medals = 0, hat = null;
  for (const m of msgs) {
    // 一封信可能是一次送好幾個。沒有 qty 的舊信件就是 1。
    const q = clampQty(m.qty || 1);
    if (m.type === 'fish')   fish    += (ITEMS.fish.gives || 20) * q;
    if (m.type === 'freeze') freezes += q;
    if (m.type === 'double') dbl     += (TUNING.doubleClicks + buffOf('double')) * q;
    if (m.type === 'medal')  medals  += q;
    if (m.type === 'hat')    hat      = m.hat || '🎩';
  }
  me.fish    += fish;
  me.medals  += medals;
  me.freezes += freezes;        // 絕對欄位：flush() 每次都會拿本機的值寫出去
  me.double  += dbl;            // 同上
  me.giftsReceived = (me.giftsReceived || 0) + msgs.length;      // 🎁 人緣要用這個
  if (hat) {
    me.ownedHats = mergeOwned(me.ownedHats, [hat]);
    state.myGru.hat = hat;
    if (state.viewing.isMine) state.viewing.hat = hat;
  }
  return { fish, freezes, dbl, medals, hat };
}

export async function collectInbox() {
  if (state.mode !== 'member' || !fb) return [];
  const unread = state.inbox.filter(m => !m.read);
  if (!unread.length) return [];

  const me = state.me;
  const { fish, freezes, dbl, medals, hat } = applyInbox(unread);   // 先進本機

  // 用 increment 寫的欄位走同一個佇列，快照的「伺服器值 ＋ 待送量」才算得對。
  // freezes / double 不在這裡 —— 它們是絕對欄位，flush() 每次都會把
  // 本機的值寫出去，applyInbox() 已經改好了。
  if (fish)   queueInc('fish', fish);
  if (medals) queueInc('medals', medals);
  queueInc('giftsReceived', unread.length);
  if (hat) queueUnion('ownedHats', hat);
  scheduleFlush();

  // 先在本機標成已讀，這樣就算下面的寫入慢了也不會重複領
  unread.forEach(m => { m.read = true; });
  sync();
  checkAchievements();          // 收滿十樣就拿到 🎁 人緣

  // 信件是子集合，跟個人資料不是同一條路，要另外寫
  try {
    const { F } = fb;
    const b = F.writeBatch(fb.db);
    if (hat) b.set(gruRef(me.uid), { hat }, { merge:true });
    for (const m of unread) b.update(F.doc(inboxCol(me.uid), m.id), { read:true });
    await b.commit();
  } catch (e) { console.error('POPGRU 標記信件已讀失敗（東西已經給了）：', e); }
  return unread;
}
