// 出貨前的靜態一致性檢查。
// 這裡每一條都對應一個真的發生過、而且靜悄悄壞掉的 bug。
// 用法：node check.mjs   （bump.sh 會自動跑，沒過就不讓你升版）
import { readFileSync } from 'fs';

const app   = readFileSync('js/app.js', 'utf8');
const store = readFileSync('js/store.js', 'utf8');
const cfg   = readFileSync('js/config.js', 'utf8');
const plan  = readFileSync('js/plan.js', 'utf8');
// 決策層搬到 plan.js 之後，很多規則要看的是那個檔案
const write = store + '\n' + plan;
const html  = readFileSync('index.html', 'utf8');

let bad = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : '  ← ' + detail}`);
  if (!ok) bad++;
};

// 1) flush() 寫回的絕對欄位，必須跟第一次快照讀進來的欄位一字不差。
//    少一邊就會出現「幫忙額度自己跳回 300」「連續天數歸零」。
{
  const w = plan.match(/const user = \{\s*lastSeen: NOW,(.*?)\.\.\.set,/s);
  const r = plan.match(/export const srvAbsolutes = \(d = \{\}\) => \(\{(.*?)\}\);/s);
  if (!w || !r) check('flush 與快照的絕對欄位區塊都存在', false, '找不到其中一段');
  else {
    const W = new Set([...w[1].matchAll(/(\w+):/g)].map(m => m[1]));
    const R = new Set([...r[1].matchAll(/(\w+):/g)].map(m => m[1]));
    const onlyW = [...W].filter(x => !R.has(x));
    const onlyR = [...R].filter(x => !W.has(x));
    check('絕對欄位：寫回與讀入一致', !onlyW.length && !onlyR.length,
          `只寫不讀=${onlyW} 只讀不寫=${onlyR}`);
  }
  const n = (store.match(/state\.me\.loaded = true/g) || []).length;
  check('me.loaded 恰好被設 true 一次', n === 1, `${n} 次`);
  // 這一條是關鍵：個人資料沒讀到就絕對不能寫，否則會把初始值 0 覆寫上去
  check('flush 會等個人資料載入', /if \(!state\.me\.loaded\) \{[\s\S]{0,320}?scheduleFlush\(\); return;/.test(store));
  check('寫入失敗會大聲報錯', /console\.error\(\s*`POPGRU 寫入失敗/.test(store));
  check('寫入失敗會通知畫面', /emit\('writefail'/.test(store));
  check('載入完會主動放行一次 flush', /state\.me\.loaded = true[\s\S]{0,1400}?\n      flush\(\);/.test(store));
  // 鏡像涵蓋的欄位必須跟 flush 寫回的完全一樣，否則會有欄位無人保護
  const mf = plan.match(/export const ABSOLUTE_FIELDS = \[(.*?)\];/s);
  if (!mf) check('ABSOLUTE_FIELDS 存在', false);
  else {
    const M = new Set([...mf[1].matchAll(/'(\w+)'/g)].map(m => m[1]));
    const W = new Set([...(plan.match(/const user = \{\s*lastSeen: NOW,(.*?)\.\.\.set,/s) || ['',''])[1]
                        .matchAll(/(\w+):/g)].map(m => m[1]));
    const onlyW = [...W].filter(x => !M.has(x));
    const onlyM = [...M].filter(x => !W.has(x));
    check('鏡像欄位與 flush 寫回一致', !onlyW.length && !onlyM.length,
          `只寫不鏡像=${onlyW} 只鏡像不寫=${onlyM}`);
  }
  {
    const syncBody = (store.match(/const sync = \(\) => \{[\s\S]*?\n\};/) || [''])[0];
    check('每次 sync 都會存鏡像', /mirrorSave\(\);/.test(syncBody), syncBody.slice(0, 60));
    // 多台裝置靠 absAt 決定誰比較新，所以絕對欄位一改就要蓋時間戳；
    // 但只有真的改到才蓋，不然光是讀個名單也會讓這台裝置看起來最新
    check('絕對欄位有變才蓋時間戳',
          /absFingerprint\(state\.me\)/.test(syncBody) && /absAt = Date\.now\(\)/.test(syncBody));
  }
  // 兩台裝置的判斷：比時間戳，不能比日期（同一天會永遠以本機為準）
  check('誰比較新是比 absAt', /const a = Number\(mir\.absAt\)/.test(plan));
  check('absAt 也要寫出去', /absAt: me\.absAt/.test(plan));
  check('別台比較新時會跟上',
        /\(d\.absAt \|\| 0\) > \(state\.me\.absAt \|\| 0\)/.test(store));
  // 送出中的量要記著，否則期間來的快照會用舊的伺服器數字把畫面往回拉
  check('flush 會記錄 inflight', /inflight = \{ n, fish, gold \};/.test(store));
  check('flush 結束會清掉 inflight',
        /inflight = \{ n:0, fish:0, gold:0 \};[\s\S]{0,600}scheduleFlush/.test(store));
  // ⚠️ 順序：saveInc() 存的是 inflightInc ＋ pendInc。先存再清的話，
  // 寫入成功後那筆扣款又被存回待送匣，下次重整再扣一次 —— 金魚會變成負的。
  check('先清掉送出中的扣款，再存待送匣',
        /inflightInc = \{\};\s*\n\s*saveInc\(\);/.test(store)
        && !/saveInc\(\);\s*\n\s*inflightInc = \{\};/.test(store));
  // 舊版待送匣裡的扣款分不出乾淨與否，撈回來就是重複扣，一律丟掉
  check('舊版的扣款紀錄會被丟掉',
        /if \(o\.inc && o\.incV !== OUTBOX_INC_V\)/.test(store));
  check('快照會加回未寫出的量',
        /lifetime: \(d\.lifetime\|\|0\) \+ \(pend\.n\|\|0\)/.test(plan)
        && /pending: state\.pending, fish: pendFish/.test(store));
  // Firestore 在 commit() 那一刻就把 increment 套到本地快取，
  // 所以快照永遠已經含了送出中的那批 —— 一律不補，補了就是扣兩次
  check('送出中的那批不補進快照',
        /pending: state\.pending, fish: pendFish, gold: pendGold, inc: pendInc,/.test(store));
  check('pendingFor 不吃 inflight', !/inflight/.test(
        (plan.match(/export function pendingFor[\s\S]*?\n\}/) || [''])[0]));
  check('小圈子總數也不補送出中的那批',
        /state\.global\.squashes \+ state\.pending;/.test(store));
  check('載入時會先用本機備份墊畫面', /if \(prefillFromMirror\(\)\)/.test(store));
  // Firestore 第一份快照可能來自空的本機快取。把它當真就會把資料讀成 0
  // 再寫回伺服器，真資料就沒了 —— 這是連勝歸零的真正原因。
  // 只能擋「空的」快取快照。擋掉所有快取快照會讓正常資料也進不來，
  // 結果 state.viewing.uid 一直是 null，寫入對象變成 null。
  // 第一次載入只能信伺服器來的快照。剛登入時本地會先長出一份「只有頭像那三個欄位」
  // 的文件，它 exists=true 但連勝／凍結卡／雙倍魚全是 0。舊的判斷擋的是「文件不存在」，
  // 擋不到這種。有本機鏡像的人會被救回來，清過瀏覽器資料的人直接歸零（DEVLOG 第 30 條）。
  check('第一次載入只信伺服器的快照',
        /if \(ignoreSnapshot\(state\.me\.loaded, s\.metadata\.fromCache\)\) return;/.test(store)
        && /ignoreSnapshot\(gruLoaded, s\.metadata\.fromCache\)/.test(store));
  // 格魯可以先把有料的快取畫上去（不然裝扮和次數會空等伺服器），
  // 但「採信」不行 —— setSkin 寫的是整份 skin 物件，採信了半成品就會把
  // 顏色和字體一起蓋成預設值。所以 gruLoaded 只能在非快取的快照上設。
  check('格魯先畫後採信', /if \(!cached\) gruLoaded = true;/.test(store)
        && /if \(cached && !looksComplete\(d, \['squashes', 'name', 'skin'\]\)\) return;/.test(store));
  check('沒有人再用「文件不存在」當防線',
        !/!s\.exists\(\) && s\.metadata\.fromCache/
          .test(store.replace(/^\s*\/\/.*$/gm, '')));
  // 🥇 在字串裡是「金魚」的記號，畫出來要變成金色的 🐟。
  // 換掉的地方只有 setText 一個 —— 有人繞過它直接寫 textContent 的話，
  // 那一處就會露出金牌，而且不會有任何錯誤訊息。
  {
    const 漏網 = app.split('\n')
      .map((l, i) => [i + 1, l])
      .filter(([, l]) => /textContent\s*=/.test(l) && l.includes('🥇'));
    check('沒有人繞過 setText 直接寫金魚',
          !漏網.length, 漏網.map(([i]) => `第 ${i} 行`).join('、'));
    check('setText 認得金魚記號',
          /const GOLD_MARK = '🥇';/.test(app) && /g\.className = 'goldfish';/.test(app));
    check('金魚有上色', /\.goldfish \{/.test(html));
  }
  check('在自己家時寫入對象用自己的 uid',
        /const targetUid = v\.isMine \? \(state\.me\.uid \|\| v\.uid\) : v\.uid;/.test(store));
  // 待送量和待送匣要用同一個 key 記。不同的話，結清時會找不到那一筆，
  // 它就永遠留在待送匣裡，每次重開再加一次 —— 魚永遠用不完（DEVLOG 第 25 條）。
  check('待送量和待送匣記同一個對象',
        /pendAdd\(targetUid, 1, earned,/.test(store)
        && /outboxAdd\(me\.uid, targetUid, 1, earned,/.test(store));
  // 攤倒給的魚以前只加在本機的 me.fish 上，從來沒進佇列 ——
  // 伺服器沒收到，下一次快照重算就把它抹掉，玩家看到「150 過一陣子自己消失」。
  check('攤倒給的魚也會送出去',
        /const earned = r\.gained \+ \(r\.flatFish \|\| 0\);/.test(store));
  // 買東西的扣款只活在模組變數裡的話，停手那 6 秒內重整就沒了：
  // 禮物照樣送出（信箱是立刻寫的），魚卻退回來，等於白拿。
  check('扣款會存進待送匣', /const queueInc   = \(f, n\) => \{ pendInc\[f\] = \(pendInc\[f\] \|\| 0\) \+ n; saveInc\(\); \};/.test(store)
        && /const saveInc = \(\) => outboxSaveInc\(state\.me\.uid, pendIncAll\(\)\);/.test(store));
  // 存快照不存累加 —— 送出失敗時那批會退回 pendInc，累加的話就變兩倍。
  check('待送匣的扣款存的是當下數字',
        /outboxWrite\(planOutboxInc\(outboxRead\(\), uid, inc\)\);/.test(store)
        && /if \(Object\.keys\(clean\)\.length\) \{ o\.inc = clean; o\.incV = OUTBOX_INC_V; \}/.test(plan));
  check('待送量照對象分開記', /let pendBy = \{\};/.test(store));
  check('一次只送一個對象', /const target = pendPick\(\);/.test(store));
  check('結清用的是送出的那個對象',
        /outboxSettle\(me\.uid, target, n, fish, gold\)/.test(store));
  check('失敗時退回原本的對象', /if \(target\) pendAdd\(target, n, fish, gold\);/.test(store));
  check('還有別的對象會排下一輪', /if \(pendPick\(\)\) scheduleFlush\(\);/.test(store));
  check('沒有殘留的單一 flushTarget', !/^\s*(let|const) flushTarget/m.test(store));
  check('待送匣不收空對象', /if \(!uid \|\| !target\) return;/.test(store));
  // 這些函式都不該 await Firestore 寫入：離線時寫入會被排隊而不是失敗，
  // await 下去整個函式卡住，呼叫端的重畫也不會執行。
  for (const fn of ['setNick', 'setGruName', 'setHat', 'setSkin', 'buySkin', 'buyForSelf']) {
    const m = store.match(new RegExp('function ' + fn + '\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}', 'm'));
    check(`${fn} 不 await Firestore 寫入`,
          !m || !/await\s+(fb\.)?F\.setDoc/.test(m[1]));
  }
  // 登入當下還不知道暱稱（個人資料快照未到），那時寫 ownerName 會把暱稱蓋掉
  check('onSignedIn 不寫 ownerName',
        !/setDoc\(gruRef\(uid\),\s*\{ ownerName/.test(store));
  check('有 syncOwnerName 且載入後才對齊', /function syncOwnerName\(\)/.test(store)
        && /!state\.me\.loaded\) return;[\s\S]{0,200}state\.myGru\.ownerName === want/.test(store));
  // 預覽時商店必須收起來，否則面板會把企鵝整個遮住，等於看不到預覽
  check('預覽會收起商店面板', /\$\('sheet'\)\.classList\.remove\('open'\);[\s\S]{0,200}previewVeil/.test(app));
  check('預覽罩點任何地方都能結束', /\$\('previewVeil'\)\.onclick = \(\) => exitPreview\(\)/.test(app));
  // 帽子存在 gru.hat 而不是 gru.skin，所以套用外觀一定要走 wornSkin()，
  // 直接傳 .skin 會讓帽子（和手持物的預設值）被填成 none 而消失
  check('applySkin 不直接吃 .skin',
        !/applySkin\((?:S\.)?state\.viewing\.skin\)|applySkin\(v\.skin\)/.test(app));
  check('關閉面板會收掉預覽罩',
        /function closePanel\(\) \{[\s\S]{0,200}?exitPreview\(false\)/.test(app));
  check('補送會把 null 對象算回自己', /t === 'null' \|\| t === 'undefined'/.test(store));
}

// 2) 待送匣讀寫格式要對得上（曾經一邊寫舊格式、一邊讀新格式，補送整個失效）
check('待送匣：outboxAdd 用 items', store.includes('o.items[target] = it;'));
check('待送匣：outboxSettle 用 items', store.includes('!o.items[target]'));
check('待送匣：recoverOutbox 用 items', store.includes('Object.keys(o.items || {})'));
check('待送匣：能讀舊格式', store.includes('if (!o.items && o.target)'));

// 3) 從 config 匯入的名稱，config 一定要有匯出（gName 那次就是漏了宣告）
{
  const exported = new Set([...cfg.matchAll(/export const (\w+)/g)].map(m => m[1]));
  for (const [file, src] of [['app.js', app], ['store.js', store]]) {
    const m = src.match(/import \{([^}]+)\} from '\.\/config\.js/s);
    const names = m ? m[1].split(',').map(x => x.trim()).filter(Boolean) : [];
    const missing = names.filter(n => !exported.has(n));
    check(`${file} 匯入的名稱 config 都有匯出`, !missing.length, String(missing));
  }
}

// 3b) 面板／子畫面函式不能被呼叫卻沒有定義。
//     v0.8 刪 showHatPicker 時連著把 showGivePicker 一起刪掉，
//     「送人」整整壞了兩個版本沒人發現 —— 按下去只是靜靜地丟 ReferenceError。
{
  const defined = new Set([...app.matchAll(/function (\w+)\s*\(/g)].map(m => m[1]));
  const used = new Set([...app.matchAll(/\b((?:show|panel|draw)[A-Z]\w*)\s*\(/g)].map(m => m[1]));
  const missing = [...used].filter(n => !defined.has(n));
  check('沒有呼叫不存在的面板函式', !missing.length, String(missing));
}

// 4) app.js 取用的每個 DOM id，index.html 都要有
{
  const have = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const want = new Set([...app.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]));
  const missing = [...want].filter(x => !have.has(x));
  check('app.js 用到的 id 都存在於 index.html', !missing.length, String(missing));
}

// 5) 版本標記四處要一致，否則同一個模組會被載入兩份、各有各的 state
{
  const V = /\.js\?v=([0-9A-Za-z.\-]+)/g;
  const vs = [
    ...[...html.matchAll(V)].map(m => m[1]),
    ...[...app.matchAll(V)].map(m => m[1]),
    ...[...store.matchAll(V)].map(m => m[1]),
  ];
  const top = (cfg.match(/CHANGELOG = \[\s*\{\s*v:\s*'([^']+)'/) || [])[1];
  check('所有 import 的 ?v= 一致', new Set(vs).size === 1, vs.join(','));
  check('?v= 等於更新紀錄最上面那筆', vs[0] === top, `?v=${vs[0]} 更新紀錄=${top}`);
  check('APP_VERSION 取自更新紀錄', /APP_VERSION = CHANGELOG\[0\]\.v/.test(cfg));
}

// 7) 更新紀錄本身要合法：版本遞減、格式正確、每筆都有寫內容
{
  const entries = [...cfg.matchAll(/\{\s*v:'([^']+)',\s*date:'([^']+)',\s*notes:\[(.*?)\]\s*\}/gs)];
  check('更新紀錄至少一筆', entries.length > 0, String(entries.length));
  const semver = entries.every(e => /^\d+\.\d+\.\d+$/.test(e[1]));
  check('版本號格式都是 x.y.z', semver, entries.map(e => e[1]).join(','));
  const key = v => v.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0);
  const ordered = entries.every((e, i) => i === 0 || key(entries[i - 1][1]) > key(e[1]));
  check('更新紀錄由新到舊排序', ordered, entries.map(e => e[1]).join(' > '));
  const allHaveNotes = entries.every(e => e[3].trim().length > 0);
  check('每個版本都有寫更新內容', allHaveNotes);
}

// 6) 進度條上寫的「解鎖 ○○」必須是真的，而且真的在那個數字解鎖。
//    本來這條是「帽子門檻要一字不差對齊里程碑」，那逼得每個里程碑都只能送帽子。
//    改成「每個里程碑都要真的解鎖某樣東西，而且名字要對得上」——
//    這樣後面的里程碑可以送背景、送顏色，而騙人的文案一樣會被抓到。
{
  const msBlock = (cfg.match(/export const MILESTONES = \[(.*?)\];/s) || ['', ''])[1];
  const milestones = [...msBlock.matchAll(/\{ at:\s*(\d+),\s*label:\s*'([^']*)',\s*unlock:\s*'([^']*)'/g)]
    .map(m => ({ at: +m[1], label: m[2], unlock: m[3] }));
  const ms = milestones.map(m => m.at);
  check('讀得到里程碑', milestones.length > 0, String(milestones.length));
  check('里程碑由小到大排好', ms.every((v, i) => i === 0 || v > ms[i-1]), String(ms));

  const hatsBlock  = (cfg.match(/export const HATS = \[(.*?)\];/s) || ['', ''])[1];
  const skinsBlock = (cfg.match(/export const SKINS = \{(.*?)\n\};/s) || ['', ''])[1];
  // 哪個門檻會解鎖哪些東西（帽子和其他外觀一起算）
  const unlockAt = {};
  for (const blk of [hatsBlock, skinsBlock]) {
    for (const line of blk.split('\n')) {
      const need = /need:\s*(\d+)/.exec(line), name = /name:\s*'([^']*)'/.exec(line);
      if (need && name && +need[1] > 0) (unlockAt[+need[1]] ||= []).push(name[1]);
    }
  }
  const empty = milestones.filter(m => !unlockAt[m.at]);
  check('每個里程碑都真的解鎖一樣東西', !empty.length,
        `這些里程碑沒有對應的外觀：${empty.map(m => m.at)}`);
  const lying = milestones.filter(m => unlockAt[m.at]
    && !unlockAt[m.at].some(n => m.unlock.includes(n)));
  check('進度條寫的解鎖品項是真的', !lying.length,
        lying.map(m => `${m.at} 寫「${m.unlock}」但那裡解鎖的是 ${unlockAt[m.at]}`).join('；'));

  // 反過來：外觀的門檻也必須是里程碑上真的存在的數字，不然玩家永遠解不開
  const bad = Object.keys(unlockAt).map(Number).filter(n => !ms.includes(n));
  check('外觀門檻都落在里程碑上', !bad.length, `這些數字不是里程碑：${bad}`);

  // 每一類外觀都要有一款預設（cost 0），否則新玩家沒東西可用
  for (const k of ['bg', 'tint', 'font']) {
    const block = (skinsBlock.match(new RegExp(k + ':\\s*\\[(.*?)\\]', 's')) || ['', ''])[1];
    check(`外觀 ${k} 有預設款`, /cost:\s*0\b/.test(block));
  }
}

// plan.js 是決策層。它之所以測得到，是因為它**結構上不可能**碰到 Firebase ——
// 一旦有人在裡面 import 了什麼，這個保證就沒了，
// 而且下次又會變成「錯誤躲在要連線才跑得動的地方」。
{
  check('plan.js 沒有任何 import', !/^\s*import\s/m.test(plan) && !/require\(/.test(plan),
        '有 import 就不再是純函式了');
  // 註解裡提到 Firestore 是好事（那是在解釋為什麼），要掃的是程式碼
  const planCode = plan.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  check('plan.js 的程式碼不碰 Firebase',
        !/firebase|firestore|F\.increment|F\.arrayUnion|serverTimestamp\(/i.test(planCode));
  check('flush 走 planFlush', /planFlush\(\{ me, n, fish, gold, target/.test(store));
  // flush() 自己不該再組 FieldValue —— 那是 materialize() 的工作。
  // （別處直接 setDoc 的地方用 FieldValue 沒問題，那不走批次計畫。）
  const flushBody = (store.match(/export async function flush\(\)[\s\S]*?\n\}\n/) || [''])[0];
  check('flush 自己不組 FieldValue',
        !/F\.increment\(|F\.arrayUnion\(/.test(flushBody),
        '應該全部走 materialize()');
  check('planFlush 回報 undefined 欄位而不是自己印',
        /warnings\.push\(k\)/.test(plan) && /plan\.warnings\.forEach/.test(store));
}

// 個人資料的魚／金魚／累計**只能由 flush() 寫**。
//
// 自己另外寫一份的話，扣款就不在佇列裡（帳面上完全看不到），
// 而且 Firestore 在 commit 當下就把 increment 套到本地快取 ——
// 再自己扣一次本機就是扣兩次。送人道具就是這樣壞掉的（DEVLOG 第 29 條）。
// 例外只有兩個：登入時寫頭像、以及補算訪客進度（那是一次性的）。
{
  const cut = name => {
    const m = store.match(new RegExp(`(export )?(async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    return m ? m[0] : '';
  };
  let outside = store;
  for (const fn of ['flush', 'claimGuestProgress', 'onSignedIn']) outside = outside.replace(cut(fn), '');
  const bad = [];
  for (const m of outside.matchAll(/set(?:Doc)?\(userRef\(/g)) {
    const after = outside.slice(m.index, m.index + 220);
    if (/\b(fish|goldfish|lifetime)\b/.test(after)) bad.push(after.split('\n')[0].trim());
  }
  check('只有 flush 會寫個人資料的魚／累計', !bad.length, String(bad));
}

// 同一個欄位可能同時有「排隊中的扣款」和「這一批賺到的」，一定要相加。
// 直接指派的話後面那行會蓋掉前面的 —— 扣款就永遠送不出去（DEVLOG 第 26 條）。
{
  check('增減用累加不用指派', /const addInc = \(f, v\) =>/.test(plan));
  // 註解裡有把錯誤寫法當反例，掃描前要先拿掉，不然自己抓自己
  const planNoComment = plan.replace(/^\s*\/\/.*$/gm, '');
  const direct = ['lifetime', 'fish', 'goldfish']
    .filter(f => new RegExp(`user\\.${f}\\s*=\\s*INC\\(`).test(planNoComment));
  check('沒有直接指派 INC 蓋掉別人', !direct.length, `${direct} 應該走 addInc`);
  check('抵銷後不留空欄位', /else delete user\[f\];/.test(plan));
}

// 一批的大小必須在規則上限之內，而且兩邊要從同一個數字推得出來。
// 程式送超過規則允許的量 → permission-denied，而且待送匣撐過重整，永久卡死。
{
  const rules = readFileSync('firestore.rules', 'utf8');
  const ruleMax = +(rules.match(/-\s*resource\.data\.get\(field, 0\)\s*<=\s*(\d+)/) || [])[1];
  const perFlush = +(cfg.match(/maxPerFlush:\s*(\d+)/) || [])[1];
  check('讀得到規則的單次上限', ruleMax > 0, String(ruleMax));
  // 魔法手會在同一批再加最多 magicHandClicks 下到小圈子總數
  const magic = +(cfg.match(/magicHandClicks:\s*(\d+)/) || [])[1] || 0;
  check('單批上限＋魔法手 仍低於規則上限', perFlush + magic < ruleMax,
        `${perFlush} + ${magic} vs 規則 ${ruleMax}`);
  check('flush 有拆批', /takeChunk\(target \? pendBy\[target\] : null, TUNING\.maxPerFlush\)/.test(store));
  check('拆剩的會留在待送', /if \(rest\) pendAdd\(target, rest\.n, rest\.fish, rest\.gold\)/.test(store));
}

// ⚠️ set(..., {merge:true}) 不會把點號當成欄位路徑（只有 update() 會）。
// 寫 p['helped.' + uid] 會在伺服器上長出一個名字裡有點的頂層欄位，
// 而 helped 那個 map 永遠是空的 —— 「幫過三個人」的成就因此永遠達不成。
// 要寫巢狀就寫巢狀物件，sentinel 在任何深度都有效。
{
  // 註解裡有把錯誤寫法當反例，掃描前要先拿掉，不然自己抓自己
  const code = write.replace(/^\s*\/\/.*$/gm, '');
  const dotted = [...code.matchAll(/(\w+)\[[`'"][\w.]+\.[`'"]\s*\+/g)].map(m => m[0]);
  check('沒有用點號當欄位路徑', !dotted.length, String(dotted));
  check('helped 用巢狀物件寫', /user\.helped = \{ \.\.\.\(user\.helped \|\| \{\}\), \[/.test(plan));

  // 計數表也是只增不減，照抄伺服器會抹掉本機還沒寫出去的
  check('helped 用 mergeCounts 合併',
        /helped:\s*mergeCounts\(prev\.helped, readHelped\(d\)\)/.test(plan));
  check('有 mergeCounts', /export const mergeCounts/.test(plan));
  check('讀得回舊格式的 helped', /export const readHelped/.test(plan)
        && /k\.startsWith\('helped\.'\)/.test(plan));
}

// 收信箱拿到的東西一定要先進 state.me。
// flush() 每次都把 freezes / double 這兩個絕對欄位用本機的值寫出去，
// 只改伺服器不改本機的話，六秒內就被自己蓋回去 —— 信在，東西沒了。
{
  check('收信箱的內容有抽成純函式', /export function applyInbox/.test(store));
  const body = (store.match(/export function applyInbox\(msgs\) \{[\s\S]*?\n\}/) || [''])[0];
  for (const f of ['fish', 'medals', 'freezes', 'double']) {
    check(`收信箱會改本機的 ${f}`, new RegExp(`me\\.${f}\\s*\\+=`).test(body));
  }
  check('收信箱會累計收禮數（🎁 人緣要用）',
        /me\.giftsReceived = \(me\.giftsReceived \|\| 0\) \+ msgs\.length/.test(body));
  check('收信箱不再自己寫 freezes 到伺服器',
        !/p\.freezes = \(me\.freezes/.test(store));
}

// 畫面上的「小圈子總數」必須含本機還沒送出的點擊，
// 否則你連壓 20 秒數字都不動，然後突然跳一大格 —— 里程碑進度條也跟著卡住。
// 而且解鎖判定要跟畫面用同一個數字，不然會出現「進度條說到了但東西還鎖著」。
{
  check('有 globalNow 把待送量加進去',
        /export const globalNow[\s\S]{0,160}state\.pending/.test(store));
  check('畫面用 globalNow', /S\.globalNow\(\)/.test(app));
  check('解鎖判定也用 globalNow',
        /hatInfo\(e\)\.need > globalNow\(\)/.test(store)
        && /need \|\| 0\) > globalNow\(\)/.test(store));
  // 進度條和它旁邊的字要在講同一件事
  check('里程碑進度條用對下一個門檻的絕對比例',
        /shown \/ next\.at \* 100/.test(app));
  check('沒有殘留的分段算法', !/shown - prev\) \/ \(next\.at - prev\)/.test(app));
  check('進度條文字寫出分子分母', /\$\{nf\(shown\)\} \/ \$\{nf\(next\.at\)\}/.test(app));
}

// 金魚從「隨機掉落」改成「固定計數」之後，畫面上不能再說它是機率。
// 說明文字跟實際機制對不起來，比沒有說明還糟。
{
  const stale = ['金魚更容易掉', '金魚門檻 -', '金魚出現的機率'];
  check('畫面上沒有把金魚講成機率', !stale.some(x => app.includes(x)),
        String(stale.filter(x => app.includes(x))));
  // 技能說明也一樣
  const skillBlock = (cfg.match(/export const SKILLS = \[(.*?)\n\];/s) || ['',''])[1];
  check('技能說明沒有把金魚講成機率',
        !/金魚出現的機率|金魚更容易掉/.test(skillBlock));
  check('金魚的增益講的是累積速度', /金魚累積速度/.test(app));
}

// 增益的算式不能用「門檻 × (1 - 增益)」這種形式：
// 收集遊戲的增益只會越加越多，X 一逼近 1 整條算式就退化
//（gold 全收齊剛好是 1.00 → 門檻變 1 → 每點一下掉一條金魚，真的發生過）。
// 要用除法：X 是「快幾倍」，永遠除不到 0。
{
  check('金魚門檻用除法', /goldfishOdds \/ \(1 \+/.test(store));
  check('沒有殘留的 (1 - 增益) 乘法', !/goldfishOdds \* \(1 -/.test(store));
  // 折扣還是 (1 - X) 的形式，但一定要有天花板，不然遲早變免費
  check('折扣有夾上限', /Math\.min\(TUNING\.maxDiscount/.test(store));
  check('折扣後至少還是 1', /Math\.max\(1, Math\.round\(item\.cost/.test(store));
}

// 成就的條件不能隨著更新自己變難。
// 帽癡本來是「集滿所有帽子」，每加一次里程碑帽子，還沒拿到的人就更難一點；
// v0.13.0 加到一千萬之後幾乎不可能。所以它只能看「一開始就能買」的那一批。
{
  check('帽癡只看初始帽子', /hatlove:\s*\(\)\s*=>\s*starterHats\(\)/.test(store));
  check('初始帽子排除里程碑帽子', /starterHats = \(\) => SKINS\.hat\.filter\(h => h\.cost > 0 && !h\.need\)/.test(store));
}

// 花掉的錢在寫出去之前，快照必須把它算進來。
// 快照給的是伺服器的舊數字；不加上還沒送出的扣款，畫面就會「退錢」——
// 用金魚買寶物之後點一下，金魚又變回原來的數目（真的發生過）。
{
  check('有 pendIncOf 記還沒送出的扣款', /const pendIncOf = f =>/.test(store));
  check('送出中的扣款也記著', /inflightInc = inc;/.test(store));
  check('送出結束會清掉', /inflightInc = \{\};/.test(store));
  const snapLines = plan.split('\n').filter(l => l.includes('inc('));
  for (const f of ['lifetime', 'fish', 'goldfish', 'medals', 'giftsReceived']) {
    check(`快照的 ${f} 有加回未送出的扣款`,
          snapLines.some(l => l.trim().startsWith(f + ':') && l.includes(`inc('${f}')`)),
          snapLines.length + ' 行有 inc(');
  }
  check('有 pendingFor 決定要補什麼', /export function pendingFor/.test(plan));
  // 花錢一律走佇列。自己另外 setDoc 的話扣款就不在 pendInc 裡，畫面照樣退錢。
  const writes = [...store.matchAll(/F\.setDoc\(userRef\(/g)].length;
  check('只有登入那一次直接寫 users', writes === 1, `有 ${writes} 處`);
}

// FieldValue（increment / arrayUnion）只能在 flush() 裡面組出來。
//
// 之前是在各處先做好 FieldValue 再丟進 pendPatch，而 pendPatch 是用物件展開合併的：
// 同一個 key 的第二筆會把第一筆整個蓋掉。症狀是「重壓學會了，熟練卻沒有」，
// 以及連買兩個寶物只扣到後面那一筆的錢。
// 待寫入的東西要記「意圖」（加多少、加哪些），FieldValue 等到要寫的時候才組。
{
  check('沒有殘留的 queuePatch', !/\bqueuePatch\s*\(/.test(store),
        '改用 queueInc / queueUnion / queueSet');

  // 排進佇列的一定要是「意圖」（數字、字串），不能是已經做好的 FieldValue ——
  // 那正是會被覆蓋掉的東西。（直接 b.set() 的地方用 FieldValue 沒問題。）
  const queued = [...store.matchAll(/queue(?:Inc|Set|Union)\(([^;]*?)\);/g)].map(m => m[1]);
  const bad = queued.filter(a => /F\.(increment|arrayUnion|serverTimestamp)/.test(a));
  check('排進佇列的不是 FieldValue', !bad.length, String(bad));

  // 累加型的佇列不能用覆蓋的方式合併
  check('queueInc 是相加不是覆蓋', /pendInc\[f\] = \(pendInc\[f\] \|\| 0\) \+ n/.test(store));
  check('queueUnion 用 Set 取聯集', /pendUnion\[f\] \|\|= new Set\(\)/.test(store));

  // 缺前置的技能要補得回來
  check('有 repairSkills 修補既有壞資料', /export function repairSkills/.test(store));
  check('載入後會呼叫 repairSkills',
        /repairStreak\(\);[\s\S]{0,80}repairSkills\(\);/.test(store));
  // 貨幣變成負數的話，之後賺的每一條都會先去填洞，看起來像「壓了半天沒東西」
  check('有 repairNegative 把負數拉回 0', /function repairNegative\(\)/.test(store)
        && /repairStreak\(\);\s*\n\s*repairNegative\(\);/.test(store));
}

// 用 arrayUnion 寫出去的欄位，是「只增不減」的持有清單。
// 快照處理絕對不能照抄伺服器的值：從按下按鈕到 flush 真的寫進去之間最長 20 秒，
// 中間任何一次快照回音都會把剛拿到的東西抹掉。
// （v0.10.2 的症狀：學會「熟練」之後那個節點又變成可以點。）
{
  // 每次 flush 都整份送上去的持有清單。這些欄位在快照那邊一定要取聯集。
  const unioned = [...new Set(
    [...plan.matchAll(/user\.(\w+)\s*=\s*UNION\(\.\.\.me\./g)].map(m => m[1]))];
  check('讀得到整份 union 的欄位', unioned.length > 0, String(unioned));

  const snap = (plan.match(/export function planSnapshot\([\s\S]*?\n\}/) || [''])[0];
  const clobbered = unioned.filter(f =>
    new RegExp(`${f}:\\s*Array\\.isArray\\(d\\.${f}\\)`).test(snap));
  check('持有清單不會被快照照抄覆蓋', !clobbered.length,
        `${clobbered} 應該用 mergeOwned() 取聯集`);

  const merged = unioned.filter(f => new RegExp(`${f}:\\s*mergeOwned\\(`).test(snap));
  check('持有清單都用 mergeOwned 合併', merged.length === unioned.length,
        `少了 ${unioned.filter(f => !merged.includes(f))}`);
}

// 開頁時 prefillFromMirror() 會把會員的累計數字填進 state.me（免得畫面閃 0），
// 但那時候 Firebase 認證還沒回來，mode 還是 'guest'。
// 少了 mirroredMe 這道閘，那個空檔裡的任何一次 saveGuest() 都會把
// 會員的數字存成訪客進度 —— 認證一回來就被當成新玩家的成果補算，
// 每次重整白拿 guestMaxClaim 下（真的發生過，小圈子總數被灌到十萬）。
{
  check('有 mirroredMe 旗標', /let mirroredMe = false/.test(store));
  check('prefill 之後會標記', /mirroredMe = true/.test(store));
  check('saveGuest 會擋掉會員數字', /if \(mirroredMe\) return;/.test(store));
  check('回訪客身分會清掉標記',
        /function applyGuest\(\) \{\s*\n\s*mirroredMe = false/.test(store));
  // 就算上面全破了，一個帳號也只能補算一次
  check('補算前會檢查有沒有蓋過章', /claimedGuestAt/.test(store)
        && /if \(u\.exists\(\) && u\.data\(\)\.claimedGuestAt\)/.test(store));
  check('補算時會蓋章', /claimedGuestAt: F\.serverTimestamp\(\)/.test(store));
}

// 彩蛋只能靠人手動做出來。自動液壓機會一直壓，
// 如果它也會觸發彩蛋，「一鏡到底」之類的條件就自己完成了。
{
  check('自動壓不會觸發彩蛋', /if \(!auto\) checkEggs\(/.test(app));
  check('checkEggs 只有一個呼叫點',
        (app.match(/checkEggs\(/g) || []).length === 2, '一個定義一個呼叫');
  check('自動壓走的是 press(null, true)', /press\(null, true\)/.test(app));

  // 每個彩蛋都要寫得出「拿到之後怎麼來的」，不然不知不覺解鎖的人會一頭霧水
  const block = (cfg.match(/export const TREASURES = \[(.*?)\n\];/s) || ['',''])[1];
  const eggs = block.split(/(?=\{ id:')/).filter(b => /source:'egg'/.test(b));
  const noHow = eggs.filter(b => !/how:'/.test(b)).map(b => (b.match(/id:'(\w+)'/) || [])[1]);
  check('每個彩蛋都有 how', !noHow.length, String(noHow));

  // 彩蛋自成一級，畫面上的級別一律走 tagOf()。
  // 直接讀 RARITY[...].name / .color 就會漏掉彩蛋 ——
  // 只要有一個地方忘了換，彩蛋的難度就從那裡洩漏出去。
  check('彩蛋有專用標記', /export const EGG_TAG/.test(cfg));
  check('有 tagOf 統一畫面上的級別', /export const tagOf/.test(cfg));
  const leaks = [...app.matchAll(/RARITY\[[^\]]+\]\.(name|color)/g)].map(m => m[0]);
  check('畫面上的級別都走 tagOf', !leaks.length, `直接讀了 ${[...new Set(leaks)]}`);
}

// app.js 用到的每一個 $('id') 都必須真的在 index.html 裡。
// 少一個的話，寫在最外層的 $('x').onclick = … 會在載入時直接丟錯 ——
// 整個遊戲打不開，而且只有主控台看得到為什麼。搬動或刪掉按鈕時最容易踩到。
{
  const htmlIds = new Set([...html.matchAll(/\sid="([\w-]+)"/g)].map(m => m[1]));
  const used = [...new Set([...app.matchAll(/\$\('([\w-]+)'\)/g)].map(m => m[1]))];
  const missing = used.filter(id => !htmlIds.has(id));
  check('app.js 用到的元素都存在於 index.html', !missing.length, String(missing));
}

// nav 的按鈕是「圖示 <i> ＋ 標籤 <em>」兩層。
// 對它們直接寫 .textContent 會把兩個 span 一起洗掉，按鈕就只剩一個字，
// 而且只有在「有未讀信」或「按了靜音」之後才看得到 —— 典型的靜默故障。
{
  const nav = (html.match(/<nav class="nav">(.*?)<\/nav>/s) || ['',''])[1];
  const ids = [...nav.matchAll(/id="(\w+)"/g)].map(m => m[1]);
  check('讀得到 nav 按鈕', ids.length > 0, String(ids.length));

  const parts = nav.split(/(?=<button)/).filter(x => x.includes('<button'));
  const noSpans = parts.filter(b => !/<i>/.test(b) || !/<em>/.test(b))
                       .map(b => (b.match(/id="(\w+)"/) || [])[1]);
  check('每個 nav 按鈕都有圖示與標籤', !noSpans.length, String(noSpans));

  const clobbered = ids.filter(id =>
    new RegExp(`\\$\\('${id}'\\)\\.textContent\\s*=`).test(app));
  check('沒有人直接覆寫 nav 按鈕的 textContent', !clobbered.length,
        `${clobbered} 會把圖示和標籤一起洗掉`);
}

// 每個 MIRROR_FIELDS 欄位都必須在 blankMe() 有預設值，也必須出現在 srv。
// 少了預設值，舊裝置的鏡像就會缺那個鍵 → state.me 收到 undefined
// → Firestore 整批拒絕 → 所有寫入停擺，而畫面上完全看不出來。
// （v0.10.0 的 magicDay 就是這樣把所有人的寫入卡住的。）
{
  const mf = ((plan.match(/export const ABSOLUTE_FIELDS = \[(.*?)\];/s) || ['',''])[1]
              .match(/'(\w+)'/g) || []).map(x => x.replace(/'/g, ''));
  const blank = (store.match(/const blankMe = \(\) => \(\{(.*?)\}\);/s) || ['',''])[1];
  const srv   = (plan.match(/export const srvAbsolutes = \(d = \{\}\) => \(\{(.*?)\}\);/s) || ['',''])[1];

  check('讀得到 ABSOLUTE_FIELDS', mf.length > 0, String(mf.length));
  const noDefault = mf.filter(f => !new RegExp('\\b' + f + '\\s*:').test(blank));
  check('鏡像欄位都在 blankMe 有預設值', !noDefault.length, String(noDefault));
  const noSrv = mf.filter(f => !new RegExp('\\b' + f + '\\s*:').test(srv));
  check('鏡像欄位都在 srv 有對應', !noSrv.length, String(noSrv));

  // 挑選鏡像欄位時一定要擋 undefined，不能直接 mir[f]
  check('pickMirror 有擋 undefined',
        /export function pickMirror/.test(plan) && /=== undefined/.test(plan));
  // 鏡像清單和絕對欄位清單是同一份，不會再有「這裡加了那裡忘了」
  check('鏡像清單直接用 ABSOLUTE_FIELDS',
        /const MIRROR_FIELDS = ABSOLUTE_FIELDS;/.test(store));
  // flush 的保險絲：寫出去之前把 undefined 清掉
  check('flush 寫出前會清掉 undefined',
        /是 undefined，這次先跳過它/.test(store));
}

// ── 技能樹 ──────────────────────────────────────────────────────────────
{
  const block = (cfg.match(/export const SKILLS = \[(.*?)\n\];/s) || ['',''])[1];
  // 逐段解析而不是一條長正規表示式 —— 欄位順序一改，長正規表示式就會
  // 靜靜地match 不到任何東西，然後下游的檢查全部變成「0 筆資料都通過」。
  // （加 row/col 的時候就踩到了：假通過。）
  const num = (b, k) => { const m = b.match(new RegExp(k + ':\\s*(\\d+)')); return m ? +m[1] : undefined; };
  const nodes = block.split(/(?=\{ id:')/).filter(b => /axis:'/.test(b)).map(b => ({
    id:   (b.match(/id:'(\w+)'/) || [])[1],
    axis: (b.match(/axis:'(\w+)'/) || [])[1],
    tier: num(b, 'tier'), row: num(b, 'row'), col: num(b, 'col'), cost: num(b, 'cost'),
  }));

  check('讀得到技能節點', nodes.length > 0, String(nodes.length));

  // 每個節點一定要有效果。沒有的話按下去什麼都不會發生，
  // 而且畫面上看不出來 —— 這正是「送人」按鈕壞掉兩個版本的那一類故障。
  const bodies = block.split(/(?=\{ id:')/).filter(x => x.includes("id:'"));
  const noEffect = bodies.filter(b => !/buff:\s*\{/.test(b) && !/grants:'/.test(b))
                         .map(b => (b.match(/id:'(\w+)'/) || [])[1]);
  check('每個技能都有效果（buff 或 grants）', !noEffect.length, String(noEffect));

  // grants 是「權限」字串，一定要有程式碼真的去問它。
  // 少了這條，就會出現一個點得下去、但什麼也不會發生的大招。
  const granted = [...block.matchAll(/grants:'(\w+)'/g)].map(m => m[1]);
  const asked = new Set([
    ...[...(app + store).matchAll(/grants\(['"](\w+)['"]\)/g)].map(m => m[1]),
    ...[...cfg.matchAll(/needs:'(\w+)'/g)].map(m => m[1]),
  ]);
  const dead = granted.filter(g => !asked.has(g));
  check('每個 grants 都真的有程式碼在用', !dead.length, `沒人問過：${dead}`);

  // 反過來也要成立：問了一個沒有任何技能給得出來的權限 = 永遠拿不到
  const askedOnly = [...asked].filter(a => !granted.includes(a));
  check('問到的權限都有技能給得出來', !askedOnly.length, `沒有技能給：${askedOnly}`);

  // 稀有度的 needs 必須對得上某個技能的 grants，
  // 否則那一級寶物就是「永遠不會掉」而不是「後期解鎖」
  const needs = [...cfg.matchAll(/needs:'(\w+)'/g)].map(m => m[1]);
  check('稀有度的門檻都有技能解得開',
        needs.every(n => granted.includes(n)), String(needs.filter(n => !granted.includes(n))));

  // 交會節點不是一條鏈，下面幾條只看三條主軸
  const chains = [...new Set(nodes.map(n => n.axis))].filter(a => a !== 'cross');

  // 每軸的層級要是連續的 1..N，中間缺一層就會永遠卡住點不下去
  for (const a of chains) {
    const t = nodes.filter(n => n.axis === a).map(n => n.tier).sort((x,y) => x-y);
    check(`技能軸 ${a} 的層級連續`, t.every((v,i) => v === i+1), t.join(','));
  }

  // 三條軸花費相同，才不會有哪一條先天划算
  const costs = chains.map(a => nodes.filter(n => n.axis === a).reduce((s,n) => s+n.cost, 0));
  check('三條主軸花費相同', new Set(costs).size === 1, costs.join('/'));

  // 每個軸都要有定義（名稱、顏色、說明），否則面板會畫出 undefined
  const axDef = (cfg.match(/export const AXES = \{(.*?)\n\};/s) || ['',''])[1];
  const missing = chains.filter(a => !new RegExp('\\b' + a + ':').test(axDef));
  check('每條主軸都有 AXES 定義', !missing.length, String(missing));
  check('交會有自己的定義', /export const CROSS = \{/.test(cfg));

  // ── 樹狀圖 ──
  // 線是從 needs 推導出來的，所以圖不可能跟規則不一致。
  // 但位置要人寫，所以位置本身要檢查：不能缺、不能疊、不能往回長。
  {
    const withPos = nodes.filter(n => n.row !== undefined && n.col !== undefined);
    check('每個技能都有畫布座標', withPos.length === nodes.length,
          `少了 ${nodes.filter(n => n.row === undefined).map(n => n.id)}`);
    const cells = withPos.map(n => `${n.row},${n.col}`);
    const dup = cells.filter((c, i) => cells.indexOf(c) !== i);
    check('沒有兩個技能疊在同一格', !dup.length, String([...new Set(dup)]));
    const cols = +(cfg.match(/export const TREE_COLS = (\d+)/) || [])[1];
    const over = withPos.filter(n => n.col >= cols || n.col < 0);
    check('座標沒有超出畫布', !over.length, `${over.map(n => n.id)} 超過 ${cols} 欄`);
    // 前置一定要在自己上面，不然線會往回長，看起來像迴圈
    const byId = Object.fromEntries(withPos.map(n => [n.id, n]));
    const back = [];
    for (const b of (cfg.match(/export const SKILLS = \[(.*?)\n\];/s) || ['',''])[1]
                    .split(/(?=\{ id:')/)) {
      const id = (b.match(/id:'(\w+)'/) || [])[1];
      if (!byId[id]) continue;
      for (const nd of [...b.matchAll(/'(\w+)'/g)].map(m => m[1])) {
        if (byId[nd] && nd !== id && byId[nd].row >= byId[id].row) back.push(`${nd}→${id}`);
      }
    }
    check('前置都在自己上面一列', !back.length, String(back));
    check('線是從 needs 推導的', /export const treeEdges = \(\) => SKILLS\.flatMap/.test(cfg));
    check('有起點', /export const SKILL_ROOT = \{/.test(cfg));
  }

  // ── 交會節點 ──
  // 它們的價值在於「要兩條不同的軸都有進度」。前置寫錯的話，
  // 它要嘛變成一般節點（少一個前置），要嘛永遠點不起來（前置 id 打錯）。
  {
    const blk = (cfg.match(/export const SKILLS = \[(.*?)\n\];/s) || ['',''])[1];
    const ids = nodes.map(n => n.id);
    const crossBlocks = blk.split(/(?=\{ id:')/).filter(b => /axis:'cross'/.test(b));
    check('讀得到交會節點', crossBlocks.length > 0, String(crossBlocks.length));
    for (const b of crossBlocks) {
      const id = (b.match(/id:'(\w+)'/) || [])[1];
      const needs = [...b.matchAll(/'(\w+)'/g)].map(m => m[1])
        .filter(x => ids.includes(x) && x !== id);
      check(`交會 ${id} 要兩個前置`, needs.length === 2, needs.join(','));
      const axesOf = [...new Set(needs.map(n => nodes.find(x => x.id === n).axis))];
      check(`交會 ${id} 的前置來自不同軸`, axesOf.length === 2, axesOf.join(','));
    }
  }

  // 「壓出來的」技能點不該夠點滿整棵樹 —— 要走哪條路必須是一個真的選擇。
  // （金魚換點是後期的加速閥，刻意不算在這條裡面。）
  const steps = ((cfg.match(/export const SP_STEPS = \[(.*?)\];/s) || ['',''])[1]
                 .match(/\d+/g) || []).length;
  const miles = ((cfg.match(/export const MILESTONES = \[(.*?)\n\];/s) || ['',''])[1]
                 .match(/at:/g) || []).length;
  const treeCost = nodes.reduce((s,n) => s+n.cost, 0);
  check('壓出來的技能點不夠點滿整棵樹', steps + miles < treeCost, `${steps + miles} vs ${treeCost}`);

  // 技能的 buff.kind 要真的有人查詢，不然那個數值是白寫的
  const kinds = [...block.matchAll(/buff:\s*\{ kind:'(\w+)'/g)].map(m => m[1]);
  const queried = new Set([...store.matchAll(/buffOf\('(\w+)'\)/g)].map(m => m[1]));
  const unused = [...new Set(kinds)].filter(k => !queried.has(k));
  check('技能的 buff kind 都有人查詢', !unused.length, String(unused));
}

console.log(bad ? `\n${bad} 項沒過` : '\n全部通過');
process.exit(bad ? 1 : 0);
