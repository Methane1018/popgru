// ============================================================================
//  plan.js —— 「這一批要寫什麼」的決策層
//
//  這個檔案**刻意不 import 任何東西**。它不知道 Firebase 存在，
//  所以它可以在 node 裡直接跑，也就是說它測得到。
//
//  為什麼要拆出來：v0.10.5 到 v0.11.4 連續五個 bug 全部同一家族 ——
//  本機狀態與伺服器狀態沒有單一真相。而且每一個的錯誤都躲在 flush()
//  或快照回呼裡面，那兩段都要連線才跑得動，測試從來碰不到。
//  把「決定寫什麼」搬到這裡之後，那一整類就被測試蓋住了。
//
//  回傳的是**意圖**不是 FieldValue：{ __inc: 5 } 而不是 increment(5)。
//  FieldValue 是不透明物件，放進任何會合併的容器都會出事（v0.10.5 的教訓）。
//  真正變成 FieldValue 是送出那一層的工作。
// ============================================================================

export const INC   = v => ({ __inc: v });
export const UNION = (...a) => ({ __union: a });
export const NOW   = { __now: true };

export const isInc   = v => !!v && typeof v === 'object' && '__inc' in v;
export const isUnion = v => !!v && typeof v === 'object' && '__union' in v;
export const isNow   = v => v === NOW || (!!v && typeof v === 'object' && v.__now === true);

/* --------------------------------------------------------------- 寫出去 -- */
/**
 * 算出一次 flush 要寫哪些文件、寫什麼。
 *
 * @param me      個人資料（state.me）
 * @param n       這批要記幾下
 * @param fish    這批賺到幾條魚
 * @param gold    這批賺到幾條金魚
 * @param target  這幾下壓在誰家（uid）
 * @param inc     排隊中的增減，{ 欄位: 數字 }
 * @param uni     排隊中的聯集，{ 欄位: Set 或陣列 }
 * @param set     排隊中的絕對值，{ 欄位: 值 }
 * @param magic   👋 魔法手要幫誰壓幾下
 * @param now     現在時間（傳進來才是純函式）
 */
export function planFlush({
  me, n = 0, fish = 0, gold = 0, target = null,
  inc = {}, uni = {}, set = {}, magic = { uid:null, n:0 }, now = 0,
} = {}) {
  const warnings = [];

  // 走到這裡代表個人資料一定讀進來了，所以絕對欄位一律寫回去。
  const user = {
    lastSeen: NOW,
    streak: me.streak, bestStreak: me.bestStreak, lastDay: me.lastDay,
    todayCount: me.todayCount, helpToday: me.helpToday, helpDay: me.helpDay,
    freezes: me.freezes, double: me.double, magicDay: me.magicDay,
    goldTick: me.goldTick, magicHand: me.magicHand, absAt: me.absAt,
    ...set,
  };
  // ⚠️ 同一個欄位可能同時有「排隊中的扣款」和「這一批賺到的」。
  // 一定要相加 —— 本來是直接指派，後面那行 `user.fish = INC(fish)`
  // 會把前面排隊的扣款整個蓋掉：在自己家壓（賺魚）＋ 買東西（扣魚）落在同一批時，
  // 伺服器只收到「賺到的」，扣款從來沒送出去，於是魚永遠用不完。
  // 道具是絕對值欄位、走另一條路，所以照樣拿到 —— 症狀就是「魚退回來但道具有拿到」。
  const addInc = (f, v) => {
    if (!v) return;
    const sum = (isInc(user[f]) ? user[f].__inc : 0) + v;
    if (sum) user[f] = INC(sum);
    else delete user[f];          // 剛好抵銷就不用寫這個欄位
  };
  for (const [f, v] of Object.entries(inc)) addInc(f, v);
  for (const [f, s] of Object.entries(uni)) {
    const a = Array.from(s || []);
    if (a.length) user[f] = UNION(...a);
  }

  // 保險絲：只要有一個欄位是 undefined，Firestore 會拒絕**整批**寫入，
  // 連帶所有累積的點擊都送不出去。寧可少寫一個欄位也不要全部停擺 ——
  // 但一定要吼出來，這種情況永遠是 bug。（v0.10.1 就是這樣卡住所有人的。）
  for (const k of Object.keys(user)) {
    if (user[k] === undefined) { warnings.push(k); delete user[k]; }
  }

  // 持有清單每次都整份 union 回去，不倚賴某一筆補償寫入活到成功為止。
  // 整份 union 是冪等的，成本只有幾個字串，所以每次都送。（v0.10.4）
  if (me.skills?.length)    user.skills    = UNION(...me.skills);
  if (me.treasures?.length) user.treasures = UNION(...me.treasures);

  addInc('lifetime', n);
  addInc('fish', fish);
  addInc('goldfish', gold);

  const grus = [], visits = [];
  let globalAdd = 0;

  if (n && target) {
    grus.push({ uid: target, data: { squashes: INC(n), lastSquashedAt: NOW } });
    if (target !== me.uid) {                    // 幫別人壓 → 在他家留下足跡
      visits.push({ gru: target, from: me.uid, data: {
        name: me.name, photo: me.photo, count: INC(n), at: NOW,
      }});
      // ⚠️ 巢狀物件，不是 'helped.' + uid。
      // set(..., {merge:true}) 不把點號當路徑，那樣寫會在伺服器上
      // 長出一個名字裡有點的頂層欄位，helped 這個 map 永遠是空的。（v0.11.4）
      user.helped = { ...(user.helped || {}), [target]: INC(n) };
    }
    globalAdd += n;
  }

  // 👋 魔法手：你在自己家壓的那些，同一批也落在朋友家
  if (magic.n && magic.uid && magic.uid !== target) {
    grus.push({ uid: magic.uid, data: { squashes: INC(magic.n), lastSquashedAt: NOW } });
    visits.push({ gru: magic.uid, from: me.uid, data: {
      name: me.name, photo: me.photo, count: INC(magic.n), at: NOW, magic: true,
    }});
    user.helped = { ...(user.helped || {}), [magic.uid]: INC(magic.n) };
    globalAdd += magic.n;
  }

  return {
    user,
    grus,
    visits,
    // 小圈子總數先算好再寫一次 ——
    // 同一個批次不能對同一份文件寫兩次，而魔法手也要加進總數。
    global: globalAdd
      ? { squashes: INC(globalAdd), lastSquasher: { uid: me.uid, name: me.name, at: now } }
      : null,
    warnings,
  };
}

// 同一個批次不能對同一份文件寫兩次（Firestore 會直接拒絕）。
// 這個函式讓測試能一眼確認這件事，不用等線上炸。
export const planDocIds = plan => [
  'users/' + (plan.user ? 'me' : ''),
  ...plan.grus.map(g => 'grus/' + g.uid),
  ...plan.visits.map(v => `grus/${v.gru}/visits/${v.from}`),
  ...(plan.global ? ['meta/global'] : []),
].filter(x => x !== 'users/');

/* --------------------------------------------------------------- 讀進來 -- */
// 快照回來的時候，每一個欄位要用「伺服器的」還是「本機的」？
// 這個判斷以前埋在 onSnapshot 的回呼裡，而那需要連線才跑得動 ——
// v0.11.2 / 0.11.3 / 0.11.4 有一半的成因就藏在下面這些規則裡。

// 第一次載入時，這份快照能不能當真？
//
// ⚠️ **不能相信任何來自快取的第一份快照。**
//
// 剛登入時我們會先寫一筆 {photo, lastSeen, googleName}，
// Firestore 立刻在本地建出一份**只有那三個欄位**的文件，
// 並推一份 fromCache=true、exists=true 的快照 ——
// 連勝、凍結卡、雙倍魚在那份裡全是 0（欄位根本不存在）。
//
// 舊的判斷是「文件不存在 ＋ 來自快取」才忽略，所以這種「存在但幾乎是空的」
// 會被當成真的伺服器資料。有本機鏡像的人會被鏡像救回來，
// 但**清過瀏覽器資料的人沒有鏡像** —— 那份 0 會被採用，然後寫回伺服器，
// 連勝和道具就真的沒了。
//
// 所以第一次載入只認伺服器來的快照。離線的話就一直不 loaded ——
// 那是對的：沒有連線本來就不該寫入，點擊有待送匣接著，不會掉。
export const ignoreSnapshot = (loaded, fromCache) => !loaded && !!fromCache;

// 這份快取文件是「真的有資料」還是「剛登入寫出來的半成品」？
//
// onSignedIn 為了放頭像會先寫一筆，Firestore 立刻在本地長出一份只有那一兩個
// 欄位的文件。真正玩過的人，快取裡的文件會有 squashes / name / skin。
// 分得出來，就能安全地先把舊資料畫上去 —— 畫面不用空等伺服器，
// 但「採信並寫回去」那條路仍然只認伺服器（見 ignoreSnapshot）。
export const looksComplete = (d, keys) =>
  !!d && keys.some(k => d[k] !== undefined && d[k] !== null);

/**
 * 待送匣裡「沒有對象的增減」該長什麼樣（買東西的扣款、信箱領到的魚）。
 *
 * ⚠️ 存的是**當下的完整數字**，不是在舊值上累加。
 * 送出失敗時那批會退回 pendInc，之後又存一次 —— 如果這裡用累加，
 * 一次失敗就會讓扣款變成兩倍。存快照的話，重複幾次都一樣。
 */
export const OUTBOX_INC_V = 2;   // 1 = v0.15.3～0.15.4 那批會重複扣的紀錄

export function planOutboxInc(prev, uid, inc) {
  const o = (prev && prev.uid === uid) ? { ...prev } : { uid, items: {} };
  const clean = {};
  for (const [f, v] of Object.entries(inc || {})) if (v) clean[f] = v;
  if (Object.keys(clean).length) { o.inc = clean; o.incV = OUTBOX_INC_V; }
  else { delete o.inc; delete o.incV; }
  return o;
}

// 貨幣不該是負的。一旦變成負的，玩家之後賺到的都會先拿去填那個洞 ——
// 畫面上看起來就是「我明明壓了半天，魚卻一條都沒增加」。
// 回傳每個欄位要補多少才會回到 0。
export const NEGATIVE_GUARD = ['fish', 'goldfish', 'medals'];
export const planNegativeFix = (me, fields = NEGATIVE_GUARD) => {
  const out = {};
  for (const f of fields) { const v = Number((me || {})[f]) || 0; if (v < 0) out[f] = -v; }
  return out;
};

export const NO_NAME = '無名氏';
export const realName = v =>
  (typeof v === 'string' && v.trim() && v.trim() !== NO_NAME) ? v.trim() : null;

// 合併「只增不減」的持有清單（寶物、技能、裝扮）。
// 本機可能有還沒寫出去的新項目，伺服器可能有別的裝置加的 —— 兩邊都要留。
export const mergeOwned = (local, server) => Array.from(new Set([
  ...(Array.isArray(local)  ? local  : []),
  ...(Array.isArray(server) ? server : []),
]));

// 「幫過誰幾下」這種只增不減的計數表：每個 key 取大的那一邊。
// 照抄伺服器的話，本機剛記下、還沒寫出去的那幾下就被抹掉了。
export const mergeCounts = (local, server) => {
  const out = { ...(server && typeof server === 'object' ? server : {}) };
  for (const [k, v] of Object.entries(local || {})) {
    out[k] = Math.max(Number(out[k]) || 0, Number(v) || 0);
  }
  return out;
};

// 舊資料救援：v0.11.4 之前 helped 被寫成名字帶點的頂層欄位（"helped.<uid>"），
// 因為 set(..., {merge:true}) 不把點號當路徑。那些數字是真的，只是放錯地方。
export const readHelped = d => {
  const out = { ...(d.helped && typeof d.helped === 'object' ? d.helped : {}) };
  for (const [k, v] of Object.entries(d || {})) {
    if (k.startsWith('helped.')) {
      const uid = k.slice(7);
      out[uid] = Math.max(Number(out[uid]) || 0, Number(v) || 0);
    }
  }
  return out;
};

/**
 * 這一份快照上面，還要補多少「本機知道、但它還沒算到」的量。
 *
 * 答案是：**只補還沒送出的那些。送出中的那一批一律不補。**
 *
 * ⚠️ Firestore 在 `commit()` 被呼叫的那一刻就把 increment 套用到本地快取了，
 * 所以從那一刻起，快照裡的值**永遠已經含了送出中的那批**。再加一次就是扣兩次。
 *
 * v0.14.6 曾經想用 `hasPendingWrites` 來分辨，但那個旗標在「伺服器確認」時就變成
 * false，而我們的 `commit()` promise 要更晚才 resolve —— 中間那個窗口
 * （伺服器已經扣過了，而我們手上還留著那筆）就會扣兩次。
 * 症狀：買一張 42 的凍結卡，魚先 −42、再 −42，過一下才 +42 跳回來。
 *
 * 所以不要試圖判斷「伺服器收到了沒」—— 本地快取一定算過了，就是不要再加。
 */
export function pendingFor({ pending = 0, fish = 0, gold = 0, inc = {} } = {}) {
  return { n: pending, fish, gold, inc: { ...inc } };
}

/**
 * 每次快照都要重算的欄位。
 *
 * @param prev    現在的 state.me
 * @param d       伺服器給的文件內容
 * @param gruHat  自己格魯頭上戴的帽子（舊制只存在 grus.hat，要視同已解鎖）
 * @param pend    還沒送到伺服器的量 { n, fish, gold, inc:{欄位:數字} }
 */
export function planSnapshot({ prev, d = {}, gruHat = null, pend = {} } = {}) {
  const inc = f => (pend.inc && pend.inc[f]) || 0;
  return {
    // 伺服器的數字 ＋ 還沒寫出去的量。
    // 直接照抄的話，任何一次非 flush 的寫入（買帽子、改暱稱、收信箱）
    // 都會推來一份「還沒算進你剛才那些點擊」的快照，畫面就往回跳。
    lifetime: (d.lifetime||0) + (pend.n||0)    + inc('lifetime'),
    fish:     (d.fish    ||0) + (pend.fish||0) + inc('fish'),
    goldfish: (d.goldfish||0) + (pend.gold||0) + inc('goldfish'),
    medals:   (d.medals  ||0) + inc('medals'),
    giftsReceived: (d.giftsReceived||0) + inc('giftsReceived'),

    // 只增不減的清單一律取聯集，照抄會把剛拿到的抹掉
    ownedHats:  mergeOwned(mergeOwned(prev.ownedHats, d.ownedHats),
                           gruHat ? [gruHat] : []),
    ownedSkins: mergeOwned(prev.ownedSkins, d.ownedSkins),
    treasures:  mergeOwned(prev.treasures,  d.treasures),
    skills:     mergeOwned(prev.skills,     d.skills),

    // 換來的技能點只有本人會加，取大的那邊就不會被慢一拍的快照拉回去
    spBought: Math.max(prev.spBought || 0, d.spBought || 0),
    helped:   mergeCounts(prev.helped, readHelped(d)),

    nick:       realName(d.nick),
    googleName: realName(d.googleName) || prev.googleName,
    name:       realName(d.nick) || realName(d.googleName) || prev.googleName || NO_NAME,
    photo:      d.photo || prev.photo,
  };
}

// 「絕對值」欄位：只有這台裝置在寫，而快照永遠比本機慢一拍。
// 每次都照抄回來的話，還沒寫出去的增量就會被洗掉 ——
// 症狀就是幫忙額度自己跳回 300、連續天數莫名歸零（v0.9 的災難）。
// 所以只在第一次載入時採用伺服器的值，之後一律以本機為準。
export const ABSOLUTE_FIELDS = [
  'streak','bestStreak','lastDay','todayCount','helpToday','helpDay',
  'freezes','double','magicDay','goldTick','magicHand',
  // 這一組最後一次被改動的時間（寫的那台裝置的時鐘）。
  // 多台裝置就是靠它決定「誰比較新」—— 見 preferMirror。
  'absAt',
];

// 絕對欄位的指紋，用來判斷「真的有東西改了嗎」。
// 不把 absAt 自己算進去，否則它會一直讓指紋改變，變成自己蓋自己。
export const absFingerprint = me =>
  ABSOLUTE_FIELDS.filter(f => f !== 'absAt')
    .map(f => JSON.stringify(me[f] ?? null)).join('|');

export const srvAbsolutes = (d = {}) => ({
  streak:d.streak||0, bestStreak:d.bestStreak||0,
  lastDay:d.lastDay||null, todayCount:d.todayCount||0,
  helpToday:d.helpToday||0, helpDay:d.helpDay||null,
  freezes:d.freezes||0, double:d.double||0,
  magicDay:d.magicDay||null, goldTick:d.goldTick||0,
  magicHand:d.magicHand||null, absAt:d.absAt||0,
});

// 本機鏡像跟伺服器，哪一邊的絕對欄位比較新？
//
// ⚠️ 本來是比 lastDay（日期字串），那表示**同一天就永遠以本機為準** ——
// 於是第二台裝置會整組忽略伺服器的連勝／凍結卡／雙倍魚，
// 再把自己的舊值寫回去蓋掉第一台。「三個地方登入進度不同步」就是這樣來的。
//
// 改成比 absAt（那一組欄位最後一次被改動的時間）。
// 舊資料兩邊都還沒有 absAt，就沿用原本的日期判斷，不會整個壞掉。
export const preferMirror = (mir, srv) => {
  if (!mir) return false;
  const a = Number(mir.absAt) || 0, b = Number((srv || {}).absAt) || 0;
  if (a || b) return a >= b;
  return (mir.lastDay || '') >= ((srv || {}).lastDay || '');
};

/**
 * 從鏡像和伺服器值裡挑出要用的絕對欄位。
 *
 * 鏡像可能是舊版本寫下的，缺了後來才新增的欄位（magicDay 就是這樣中的）。
 * 那時候一定要退回伺服器值 —— 絕對不能讓 undefined 流出去：
 * Firestore 收到 undefined 會**整批拒絕**，於是連點擊都送不出去，
 * 而畫面上完全看不出來，只有主控台在噴。（v0.10.1）
 */
export function pickMirror(mir, srv, useMirror) {
  const out = {};
  for (const f of ABSOLUTE_FIELDS) {
    const a = useMirror ? (mir ? mir[f] : undefined) : srv[f];
    const v = a === undefined ? srv[f] : a;
    out[f] = v === undefined ? null : v;
  }
  return out;
}

/* -------------------------------------------------------------- 拆批送 -- */
// 一批最多送幾下。
//
// 規則（firestore.rules 的 bumpOk）規定小圈子總數、朋友的格魯、足跡
// **一次最多只能 +5000**。而 flush() 原本會把某個對象名下累積的全部下數
// 一次送出 —— 只要曾經有一段時間存檔一直失敗、同一個對象累積超過 5000，
// 之後每一批都會被規則擋成 permission-denied，而且因為待送匣撐過重整，
// 重整也沒用。原本的原因修好了也出不來，等於永久卡死。
//
// 所以超過上限的部分留到下一輪。只有「下數」需要拆：
// 魚和金魚只寫進自己的個人資料，那裡沒有上限，第一批就全部送出。
export function takeChunk(batch, max) {
  const cap = Math.max(1, Math.floor(max) || 1);
  const b = batch || { n:0, fish:0, gold:0 };
  if (b.n <= cap) return { send: { n:b.n, fish:b.fish, gold:b.gold }, rest: null };
  return {
    send: { n: cap,       fish: b.fish, gold: b.gold },
    rest: { n: b.n - cap, fish: 0,      gold: 0 },
  };
}
