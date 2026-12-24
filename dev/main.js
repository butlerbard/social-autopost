// 這份程式用在兩個節點，由 dev/build.js 改寫下面的 STEP：
// 「檢查並發布」（publish）：檢查素材 → 安排日期 → 發布已通過且到期的貼文 → 列出要轉檔的照片
// 「完成送審」（submit）：檢查轉好的照片 → 建立送審副本 → 產生總覽資料
// 轉檔在兩個節點中間，不占用 .lock，也不會拖延或擋住發布。
// 沒有通過審核的內容一律不發布；發布時只使用通過審核的副本。
// 狀態存在各貼文資料夾的 status.json；寫入順序的重點是「寧可停下來問人，也不重複發文」。
const fs = require('fs');
const path = require('path');
const https = require('https');

const STEP = 'publish';

const ROOT = '/files/materials';
const DONE_DIR = path.join(ROOT, '已發布');
const LOCK_FILE = path.join(ROOT, '.lock');
const CACHE_FILE = path.join(ROOT, '.overview-cache.json');
const OVERVIEW_FILE = path.join(ROOT, '總覽.xlsx');
const CONVERT_DIR = path.join(ROOT, '.convert'); // 轉檔用的暫存資料夾，每次執行一個子資料夾
const CONVERT_LOG = path.join(ROOT, '.convert-log.json'); // 轉檔失敗或中斷的紀錄
const EXAMPLE_NAME = '_範例（請複製）'; // 開頭是 _，不會被送審
const EXAMPLE_DIR = path.join(ROOT, EXAMPLE_NAME);

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const TAIPEI_OFFSET = 8 * 60 * MINUTE;
// 下面標「.env」的值會在開始執行時依 .env 改寫（見 readConfig 和 docs/設定說明.md）
let STABLE_TIME = 5 * MINUTE; // .env WAIT_MINUTES
const LOCK_EXPIRE = 20 * MINUTE;
let MAX_ATTEMPTS = 5; // .env MAX_ATTEMPTS
const MAX_PHOTOS = 10;
const MAX_COPY_SIZE = 8 * 1024 * 1024; // IG 上限
const MAX_SOURCE_SIZE = 50 * 1024 * 1024;
const MAX_PIXELS = 100 * 1000 * 1000; // 避免轉檔時用光記憶體
const MAX_SIDE = 2048;
const MIN_RATIO = 4 / 5; // IG 允許的長寬比（寬÷高）
const MAX_RATIO = 1.91;
const MAX_BATCH = 30; // 一次轉檔的照片數，其餘的下次檢查再轉
const MAX_CONVERT_TRIES = 3;
const CONVERT_EXPIRE = 60 * MINUTE;
const MAX_CAPTION = 2200;
const MAX_HASHTAGS = 30;
let BATCH_DAY = 20; // .env PLAN_AHEAD_DAY：每月 20 日起安排下個月的貼文
const COPY_PREFIX = '送審副本-v';
const DRAFT_NAME = /^draft-v(\d+)\.txt$/; // 使用者在 Discord 用「全文：」給的文案，不覆蓋 text.txt
const DISCORD_FILE = path.join(ROOT, '.discord.json'); // 讀取進度、待送的通知
const DISCORD_API = '/api/v10';
const EMOJIS = { approve: '✅', redo: '🔄', skip: '⏭️', reject: '❌' };
const MAX_DISCORD_CALLS = 150; // 每次執行最多呼叫 Discord 的次數，避免出錯時大量重試
const MAX_DISCORD_SENDS = 10; // 每次執行最多送出的通知和回覆
const MAX_REVIEW_SENDS = 5; // 每次執行最多貼出的送審訊息
const MAX_PREVIEW_SIZE = 24 * 1024 * 1024; // Discord 一則訊息最多 25MiB
const AI_FILE = path.join(ROOT, '.ai.json'); // Gemini 額度用完或設定錯誤時，暫停到什麼時候
const MAX_AI_CALLS = 4; // 每次執行最多呼叫 Gemini 的次數
const MAX_AI_FAILS = 3; // 同一份 note.txt 寫失敗幾次就停下，改了 note.txt 才再試
let MAX_REWRITES = 3; // .env MAX_REWRITES：每篇最多請 AI 重寫幾次（🔄 和修改意見）
const LOCK_WAIT_TRIES = 48; // 發布檢查遇到鎖時，每 5 秒再試一次，最多 4 分鐘

// ---------- note.txt 範本：系統產生的檔案是唯一的格式 ----------
const NOTE_TEMPLATE = [
	'# 填在冒號後面，不確定的留空。# 開頭的行是說明，系統會忽略。',
	'# 請不要寫參與者的姓名、電話等個資。',
	'',
	'類型（宣傳／成果／故事／知識）：',
	'主題：',
	'日期和時間（例如 2027-01-16 09:00）：',
	'地點：',
	'',
	'# 想到什麼寫什麼，幾句話就好，可以換行',
	'# 「宣傳」請寫參加對象、名額和費用',
	'重點：',
	'',
	'',
	'# 以下只有「宣傳」要填',
	'報名方式：',
	'最晚發布時間（例如 2027-01-14 18:00）：',
	'',
].join('\r\n');

const EXAMPLE_GUIDE = [
	'使用方式',
	'',
	'1. 複製這個資料夾，改成活動或主題的名稱，例如「社區生態導覽」。名稱開頭不要有 _。',
	'2. 放入 1～10 張照片（JPG、PNG、HEIC），依檔名順序發布，並以第一張的比例為準。',
	'   不要放影片或其他格式，否則整篇會停下來。',
	'   照片在審核前就會傳到 Discord，沒取得公開同意或沒把握的，請不要放。',
	'3. 打開 note.txt，填在冒號後面。# 開頭的是說明，不用刪。',
	'   必填：宣傳 → 類型、主題、日期和時間、地點、重點、最晚發布時間',
	'         成果 → 類型、主題、日期和時間、地點、重點',
	'         故事、知識 → 類型、主題、重點',
	'4. 沒指定日期時，依資料夾名稱的順序，排到之後的發文日。',
	'   想指定日期，在資料夾名稱加上 [指定 2027-01-05]。',
	'5. 放好幾分鐘後系統會處理（預設 5 分鐘），到 Discord 的「社群貼文審核」審核。',
	'',
	'- 還沒寫好的資料夾，名稱開頭加上 _ 就不會被處理。',
	'- 想自己寫文案，可以另外放 text.txt，系統會直接使用，不經 AI 改寫，但仍要審核。',
	'- 不要寫參與者的姓名、電話等個資，內容會交給 AI 處理。',
	'- 新貼文請從這個範例資料夾複製，不要複製已送審的資料夾，否則兩份都會停下來。',
	'- 修改文案或照片後會重新送審，要在新的送審訊息按 ✅。',
	'- 這個範例資料夾不會被發布；刪掉的話，系統會再建立一份。',
	'',
].join('\r\n');

const CONFIG_ERROR_FILE = path.join(ROOT, '.config-error'); // 已通知過的 .env 設定錯誤，避免每 5 分鐘通知一次
const LAST_CHECK_MINUTES = 23 * 60 + 30; // 流程每小時 30 分檢查，當天最後一次是 23:30

const NOTE_LABELS = ['類型', '主題', '日期和時間', '地點', '重點', '報名方式', '最晚發布時間'];
const NOTE_TYPES = ['宣傳', '成果', '故事', '知識'];
const NOTE_REQUIRED = {
	宣傳: ['主題', '日期和時間', '地點', '重點', '最晚發布時間'],
	成果: ['主題', '日期和時間', '地點', '重點'],
	故事: ['主題', '重點'],
	知識: ['主題', '重點'],
};

// ---------- 設定 ----------
// .env 的值一律去掉前後空白
function readEnv(name) {
	return String($env[name] === undefined || $env[name] === null ? '' : $env[name]).trim();
}

// 錯誤訊息附上目前填的內容；太長的不附，避免誤貼的金鑰出現在通知裡
function describeRaw(raw) {
	return raw.length <= 20 ? `（目前是「${raw}」）` : '（目前填的內容太長，不顯示）';
}

// .env 的整數設定：空白用預設值，超出範圍就停下並說明，不猜
function readNumber(name, fallback, min, max) {
	const raw = readEnv(name);
	if (!raw) {
		return fallback;
	}
	const value = Number(raw);
	if (!/^\d+$/.test(raw) || value < min || value > max) {
		throw new Error(`.env 的 ${name} 必須是 ${min} 到 ${max} 的整數${describeRaw(raw)}`);
	}
	return value;
}

// PUBLISH_DAYS：每週哪幾天發文。沒填時沿用舊的 PUBLISH_WEEKDAY；兩個都填而且不同時，不猜用哪一個
function readDays() {
	const parse = (raw) => raw.replace(/\s/g, '').split(/[,，、]/);
	const newRaw = readEnv('PUBLISH_DAYS');
	const oldRaw = readEnv('PUBLISH_WEEKDAY');
	const raw = newRaw || oldRaw || '1';
	const days = parse(raw);
	if (!days.every((day) => /^[1-7]$/.test(day)) || new Set(days).size !== days.length) {
		throw new Error(`.env 的 ${newRaw || !oldRaw ? 'PUBLISH_DAYS' : 'PUBLISH_WEEKDAY'} 必須是 1（週一）到 7（週日），多天用逗號分開且不重複，例如 1,4${describeRaw(raw)}`);
	}
	const sorted = days.map(Number).sort((a, b) => a - b);
	if (newRaw && oldRaw && parse(oldRaw).map(Number).sort((a, b) => a - b).join(',') !== sorted.join(',')) {
		throw new Error(`.env 同時有 PUBLISH_DAYS（${newRaw}）和舊的 PUBLISH_WEEKDAY（${oldRaw}），而且不一樣。請刪掉 PUBLISH_WEEKDAY 那一行，只用 PUBLISH_DAYS`);
	}
	return sorted;
}

function readConfig() {
	const dryRunRaw = readEnv('DRY_RUN').toLowerCase();
	if (!['', 'true', 'false'].includes(dryRunRaw)) {
		throw new Error(`.env 的 DRY_RUN 只能填 true（試跑）或 false（正式發布）${describeRaw(dryRunRaw)}`);
	}
	const sortedDays = readDays();
	const timeRaw = readEnv('PUBLISH_TIME') || '12:30';
	const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeRaw);
	if (!time) {
		throw new Error(`.env 的 PUBLISH_TIME 格式必須是 HH:MM，例如 12:30${describeRaw(timeRaw)}`);
	}
	// 晚於當天最後一次檢查的時間，要到隔天才檢查得到，可能已經過了補發期限，永遠發不出去
	if (Number(time[1]) * 60 + Number(time[2]) > LAST_CHECK_MINUTES) {
		throw new Error(`.env 的 PUBLISH_TIME 最晚只能填 23:30（流程每小時 30 分檢查，當天最後一次是 23:30）${describeRaw(timeRaw)}`);
	}
	const everyWeeks = readNumber('PUBLISH_EVERY_WEEKS', 1, 1, 8);
	const firstDate = readEnv('PUBLISH_FIRST_DATE');
	if (firstDate && !(isDate(firstDate) && sortedDays.includes(weekdayOf(firstDate)))) {
		throw new Error(`.env 的 PUBLISH_FIRST_DATE 必須是 YYYY-MM-DD，而且是 PUBLISH_DAYS 裡的星期${describeRaw(firstDate)}`);
	}
	if (everyWeeks > 1 && !firstDate) {
		throw new Error('.env 的 PUBLISH_EVERY_WEEKS 大於 1（隔週發）時，要填 PUBLISH_FIRST_DATE（第一次發文的日期），例如 2027-01-04');
	}
	const config = {
		dryRun: dryRunRaw !== 'false',
		days: sortedDays,
		everyWeeks,
		firstDate,
		waitMinutes: readNumber('WAIT_MINUTES', 5, 1, 60),
		maxAttempts: readNumber('MAX_ATTEMPTS', 5, 1, 20),
		planAheadDay: readNumber('PLAN_AHEAD_DAY', 20, 1, 28),
		maxRewrites: readNumber('MAX_REWRITES', 3, 0, 10),
		minutes: Number(time[1]) * 60 + Number(time[2]),
		version: readEnv('GRAPH_VERSION') || 'v27.0',
		pageId: readEnv('FB_PAGE_ID'),
		igId: readEnv('IG_USER_ID'),
		token: readEnv('META_PAGE_TOKEN'),
	};
	if (!config.dryRun && !(config.pageId && config.igId && config.token)) {
		throw new Error('正式發布需要在 .env 填寫 FB_PAGE_ID、IG_USER_ID、META_PAGE_TOKEN');
	}
	// Discord 四項都空白：不使用 Discord，審核只看 status.json；只填一部分或格式不對：不發布新貼文
	// channel 是提醒用的文字頻道，forum 是審核用的論壇頻道
	const discord = {
		token: readEnv('DISCORD_BOT_TOKEN'),
		channel: readEnv('DISCORD_CHANNEL_ID'),
		forum: readEnv('DISCORD_FORUM_ID'),
		user: readEnv('DISCORD_USER_ID'),
	};
	const isId = (value) => /^\d{15,25}$/.test(value);
	if (!discord.token && !discord.channel && !discord.forum && !discord.user) {
		discord.state = 'off';
	} else {
		const isValid = discord.token && isId(discord.channel) && isId(discord.forum) && isId(discord.user)
			&& discord.channel !== discord.forum;
		discord.state = isValid ? 'on' : 'invalid';
	}
	config.discord = discord;
	// Gemini 寫文案：金鑰和模型都要填才使用 AI（模型不在程式裡設預設值，一律看 .env），否則只有 note.txt 的資料夾會停下來
	const key = readEnv('GEMINI_API_KEY');
	const model = readEnv('GEMINI_MODEL');
	config.ai = { key, model, on: Boolean(key && model) };
	// 圖卡題材：有 Tavily 金鑰才自動找題材；EVERGREEN_LOW 是題材少於幾個就找，0 代表不找
	config.evergreen = {
		key: readEnv('TAVILY_API_KEY'),
		low: readNumber('EVERGREEN_LOW', 5, 0, 50),
		lead: readNumber('EVERGREEN_LEAD_DAYS', 5, 0, 14),
	};
	return config;
}

// ---------- 時間（一律以台灣時間計算，日期格式 YYYY-MM-DD，一週從週一開始） ----------
function formatTime(time) {
	return new Date(time + TAIPEI_OFFSET).toISOString().slice(0, 16).replace('T', ' ');
}

function toDate(time) {
	return formatTime(time).slice(0, 10);
}

function toTime(date, minutes = 0) {
	return Date.parse(`${date}T00:00:00Z`) - TAIPEI_OFFSET + minutes * MINUTE;
}

function isDate(value) {
	return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(toTime(value)) && toDate(toTime(value)) === value;
}

function addDays(date, days) {
	return toDate(toTime(date) + days * DAY);
}

// 1 = 週一 … 7 = 週日
function weekdayOf(date) {
	return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}

function mondayOf(date) {
	return addDays(date, 1 - weekdayOf(date));
}

// ---------- 發文空檔 ----------
// 每週的貼文排進「空檔」：PUBLISH_DAYS 的每一天是一個空檔，以那天的日期當作代號（schedule.week）
// 隔週發（PUBLISH_EVERY_WEEKS）時，從 PUBLISH_FIRST_DATE 那週起每隔幾週才有空檔
function isPublishWeek(monday) {
	if (!config.firstDate) {
		return true;
	}
	const first = mondayOf(config.firstDate);
	const weeks = Math.round((toTime(monday) - toTime(first)) / (7 * DAY));
	return weeks >= 0 && weeks % config.everyWeeks === 0;
}

function isSlot(date) {
	return isDate(date) && config.days.includes(weekdayOf(date)) && isPublishWeek(mondayOf(date))
		&& !(config.firstDate && date < config.firstDate);
}

// 空檔的補發期限（不含）：同一週的下一個發文日；一週的最後一個發文日補到週日
function slotEnd(slot) {
	const next = config.days.find((day) => day > weekdayOf(slot));
	return next ? addDays(mondayOf(slot), next - 1) : addDays(mondayOf(slot), 7);
}

// ---------- 檔案 ----------
function readText(file) {
	return fs.readFileSync(file).toString('utf8').replace(/^\uFEFF/, '');
}

function writeFileSafely(file, content) {
	// 強制寫入硬碟後才換名，避免斷電時遺失「發布中」紀錄
	const handle = fs.openSync(`${file}.tmp`, 'w');
	try {
		fs.writeFileSync(handle, content, 'utf8');
		fs.fsyncSync(handle);
	} finally {
		fs.closeSync(handle);
	}
	fs.renameSync(`${file}.tmp`, file);
}

// 資料夾最後一次「不是程式存 status.json 造成」的變動時間
// 存 status.json 也會更新資料夾的修改時間：兩者幾乎同時，就改用存檔前記下的 touched
function folderTouched(post) {
	const time = fs.statSync(post.dir).mtimeMs;
	const file = path.join(post.dir, 'status.json');
	const isOwnSave = Number.isFinite(post.status.touched) && fs.existsSync(file) && Math.abs(time - fs.statSync(file).mtimeMs) < 2000;
	return isOwnSave ? post.status.touched : time;
}

// touched：程式剛在資料夾裡放了自己產生的檔案時，傳入放檔案之前的變動時間（具名參數，避免 forEach 誤傳編號）
function saveStatus(post, { touched } = {}) {
	if (config.dryRun) {
		return;
	}
	post.status.touched = touched === undefined ? folderTouched(post) : touched;
	writeFileSafely(path.join(post.dir, 'status.json'), JSON.stringify(post.status, null, '\t'));
}

function readJson(file, fallback) {
	try {
		return JSON.parse(readText(file)) || fallback;
	} catch (error) {
		return fallback;
	}
}

// Code 節點沒有 crypto 模組，所以自行計算 SHA-256，用來發現原檔或副本被改過
const SHA_CONSTANTS = [];
const SHA_START = [];
for (let number = 2; SHA_CONSTANTS.length < 64; number++) {
	let isPrime = true;
	for (let divisor = 2; divisor * divisor <= number; divisor++) {
		isPrime = isPrime && number % divisor !== 0;
	}
	if (isPrime) {
		const fraction = (value) => Math.floor((value - Math.floor(value)) * 2 ** 32) | 0;
		if (SHA_START.length < 8) {
			SHA_START.push(fraction(Math.sqrt(number)));
		}
		SHA_CONSTANTS.push(fraction(Math.cbrt(number)));
	}
}

function sha256(content) {
	const state = Int32Array.from(SHA_START);
	const constants = Int32Array.from(SHA_CONSTANTS);
	const words = new Int32Array(64);
	const fullLength = content.length - (content.length % 64);
	const rest = content.length - fullLength;
	const tail = Buffer.alloc(rest < 56 ? 64 : 128);
	content.copy(tail, 0, fullLength);
	tail[rest] = 0x80;
	tail.writeUInt32BE(Math.floor(content.length / 2 ** 29), tail.length - 8);
	tail.writeUInt32BE((content.length * 8) >>> 0, tail.length - 4);

	for (const part of [content.subarray(0, fullLength), tail]) {
		for (let offset = 0; offset < part.length; offset += 64) {
			for (let i = 0; i < 16; i++) {
				const at = offset + i * 4;
				words[i] = (part[at] << 24) | (part[at + 1] << 16) | (part[at + 2] << 8) | part[at + 3];
			}
			for (let i = 16; i < 64; i++) {
				const x = words[i - 15];
				const y = words[i - 2];
				const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
				const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
				words[i] = (words[i - 16] + s0 + words[i - 7] + s1) | 0;
			}
			let [a, b, c, d, e, f, g, h] = state;
			for (let i = 0; i < 64; i++) {
				const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
				const t1 = (h + s1 + ((e & f) ^ (~e & g)) + constants[i] + words[i]) | 0;
				const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
				const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
				h = g;
				g = f;
				f = e;
				e = (d + t1) | 0;
				d = c;
				c = b;
				b = a;
				a = (t1 + t2) | 0;
			}
			[a, b, c, d, e, f, g, h].forEach((value, i) => {
				state[i] = (state[i] + value) | 0;
			});
		}
	}
	return [...state].map((value) => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

// ---------- 照片（parseJpeg 在 dev/jpeg.js，產生流程時會一起放進來） ----------
// 依內容判斷格式，不看副檔名（例如副檔名是 .jpg、內容是 HEIC）
function detectType(content) {
	if (content.length > 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) {
		return 'jpg';
	}
	if (content.length > 33 && content.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') {
		return 'png';
	}
	if (content.length > 16 && content.toString('latin1', 4, 8) === 'ftyp') {
		// 第 8～11 位元組是主要格式，12～15 是版本號，16 之後是相容格式
		const end = Math.min(content.readUInt32BE(0), 200);
		const brands = (content.toString('latin1', 8, 12) + content.toString('latin1', 16, end)).match(/.{4}/gs) || [];
		return brands.some((brand) => ['heic', 'heix', 'heim', 'heis'].includes(brand)) && !brands.includes('avif') ? 'heic' : '';
	}
	return '';
}

// HEIC 的尺寸記錄在 ispe；一個檔案會有多筆（拼接用的小圖、縮圖），取最大的
function countHeicPixels(content) {
	let pixels = 0;
	for (let at = content.indexOf('ispe'); at >= 0 && at + 16 <= content.length; at = content.indexOf('ispe', at + 4)) {
		if (content.readUInt32BE(at - 4) === 20 && content.readUInt32BE(at + 4) === 0) {
			pixels = Math.max(pixels, content.readUInt32BE(at + 8) * content.readUInt32BE(at + 12));
		}
	}
	return pixels;
}

function findPhotoProblem(file) {
	if (fs.statSync(file).size > MAX_SOURCE_SIZE) {
		return '超過 50MB，請先縮小';
	}
	const content = fs.readFileSync(file);
	const type = detectType(content);
	if (!type) {
		return '的內容不是 JPG、PNG 或 HEIC，請重新轉檔';
	}
	let pixels = 0;
	if (type === 'jpg') {
		const info = parseJpeg(content);
		if (!info) {
			return '不完整或已損壞，請重新複製或換一張';
		}
		if (![1, 3].includes(info.components)) {
			return '是印刷用的 CMYK 色彩，轉檔後顏色會不準，請另存成 RGB';
		}
		pixels = info.width * info.height;
	} else if (type === 'png') {
		pixels = content.readUInt32BE(16) * content.readUInt32BE(20);
	} else {
		pixels = countHeicPixels(content);
	}
	return pixels > MAX_PIXELS ? '超過 1 億像素，請先縮小' : '';
}

// 檢查轉好的 JPG，並只留下顯示照片需要的資料；GPS 等拍攝資訊一律移除
// profile 是原照片的色彩描述檔：轉檔方塊會把它換成 sRGB 但不換算顏色，要放回原本的顏色才正確
function finishPhoto(content, profile) {
	const info = parseJpeg(content);
	if (!info || info.components !== 3) {
		return null;
	}
	const ratio = info.width / info.height;
	if (Math.max(info.width, info.height) > MAX_SIDE || ratio < MIN_RATIO || ratio > MAX_RATIO) {
		return null;
	}
	const isMetadata = (marker) => (marker >= 0xe1 && marker <= 0xef && marker !== 0xee) || marker === 0xfe;
	const keepOwnProfile = ({ marker }) => !profile && marker === 0xe2;
	const parts = info.segments
		.filter((segment) => !isMetadata(segment.marker) || keepOwnProfile(segment))
		.map(({ start, end }) => content.subarray(start, end));
	// JFIF（E0）必須是第一段，描述檔放在它後面
	const isJfifFirst = info.segments[0].marker === 0xe0;
	parts.splice(isJfifFirst ? 1 : 0, 0, profile || Buffer.alloc(0));
	const result = Buffer.concat([content.subarray(0, 2), ...parts, content.subarray(info.scanAt, info.end)]);
	return result.length <= MAX_COPY_SIZE ? { content: result, ratio } : null;
}

function isValidSchedule({ kind, date, week, skip }) {
	if (![date, week].every((value) => value === '' || isDate(value))) {
		return false;
	}
	// skip：在 Discord 按 ⏭️ 讓出的空檔，之後只排到更晚的空檔
	if (skip !== undefined && !(kind === 'weekly' && isDate(skip))) {
		return false;
	}
	if (kind === 'weekly') {
		// week 是空檔的日期；date 可能因同一天已有貼文而順延，但不超過同一週
		return date === '' ? week === '' : week !== '' && date >= week && date < addDays(mondayOf(week), 7);
	}
	return week === '' && date !== '';
}

function isValidStatus(status) {
	const states = ['pending', 'publishing', 'done', 'failed'];
	if (!status || typeof status !== 'object' || ![status.fb, status.ig].every((item) => item && states.includes(item.state))) {
		return false;
	}
	if (!validCardStatus(status)) {
		return false;
	}
	const { id, schedule, review, attempts, until, stopped } = status;
	if (attempts !== undefined && !(Number.isInteger(attempts) && attempts >= 0)) {
		return false;
	}
	if ((until !== undefined && until !== null && !Number.isFinite(until)) || (stopped !== undefined && typeof stopped !== 'boolean')) {
		return false;
	}
	if (schedule === undefined && review === undefined) {
		return true; // 第一階段的舊格式：沒有通過紀錄，會重新送審
	}
	return Boolean(id) && typeof id === 'string'
		&& Boolean(schedule) && ['weekly', 'fixed'].includes(schedule.kind)
		&& isValidSchedule(schedule)
		&& Boolean(review) && Number.isInteger(review.version) && review.version > 0
		&& (review.draft === undefined || (typeof review.draft === 'string' && DRAFT_NAME.test(review.draft)));
}

// 不轉檔但要提醒的照片和影片格式
const UNSUPPORTED = /\.(jfif|jpe|jp2|jxl|mpo|avif|heics|webp|gif|bmp|tiff?|svg|ico|psd|ai|eps|raw|dng|cr[23]|nef|arw|raf|orf|rw2|mp4|m4v|mov|avi|mkv|webm|wmv|3gp)$/i;

function newPost(name, dir) {
	return {
		name,
		dir,
		status: { fb: { state: 'pending' }, ig: { state: 'pending' } },
		caption: '',
		photos: [],
		unsupported: [],
		hasText: false,
		draft: '', // 使用中的 draft-vN.txt；空白表示用 text.txt
		hasNote: false,
		note: null, // note.txt 讀出的項目，給寫文案的步驟使用
		isAiPost: false, // 只有 note.txt，文案由 AI 寫
		needsAi: false, // 這次檢查要請 AI 寫初稿
		expiresAt: Infinity,
		unchanged: false, // 目前的素材是否和送審副本相同
		isSettling: false, // 檔案剛更新，稍後再看
		problem: '', // 需要人工確認
		materialProblem: '', // 修正素材即可
	};
}

// 資料夾名稱的標記：[指定 2027-01-05]
// 寧可停下來請使用者改名，也不要把寫錯的標記當成每週的貼文，所以下列都算標記：
// 「指定」後面接數字（中間可以有任何空白或符號，全形數字也算）；括號後的「指定」後面不是文字，或在名稱結尾
// [指定席]、指定席活動這類「指定」後面直接接文字的一般名稱不受影響
const TAG_DATE = /指定[^\p{L}\p{N}]*\p{Nd}/gu;
const TAG_OPEN = /[[［【]\s*指定(?!\p{L})/gu;
const TAG_FULL = /[[［【]\s*(指定)([^[［【\]］】]*)[\]］】]/g;

function readTag(name) {
	const spots = new Set();
	for (const pattern of [TAG_DATE, TAG_OPEN]) {
		for (const match of name.matchAll(pattern)) {
			spots.add(match.index + match[0].indexOf('指定'));
		}
	}
	if (!spots.size) {
		return { tag: '', kind: 'weekly', date: '' };
	}
	const tags = [...name.matchAll(TAG_FULL)].filter((match) => spots.has(match.index + match[0].indexOf('指定')));
	const isSingle = spots.size === 1 && tags.length === 1;
	const value = isSingle ? tags[0][2].trim() : '';
	if (isSingle && isDate(value)) {
		return { tag: `指定 ${value}`, kind: 'fixed', date: value };
	}
	const problem = isSingle && /\p{Nd}/u.test(value)
		? '資料夾名稱的標記有誤：日期要用半形數字寫成 2027-01-05 這種格式，而且是存在的日期，例如 [指定 2027-01-05]'
		: '資料夾名稱的標記有誤，請寫成 [指定 2027-01-05]，只能有一個';
	return { tag: '', kind: 'weekly', date: '', problem };
}

// 時間寫成 2027-01-14 18:00；withTime 為 false 時也接受只有日期
function readNoteTime(value, withTime = true) {
	const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+([01]?\d|2[0-3])[:：]([0-5]\d))?$/.exec(value);
	if (!match || (withTime && match[4] === undefined)) {
		return null;
	}
	const date = [match[1], match[2].padStart(2, '0'), match[3].padStart(2, '0')].join('-');
	if (!isDate(date)) {
		return null;
	}
	const minutes = match[4] === undefined ? 0 : Number(match[4]) * 60 + Number(match[5]);
	const hasTime = match[4] !== undefined;
	return { date, hasTime, time: toTime(date, minutes), text: hasTime ? `${date} ${match[4].padStart(2, '0')}:${match[5]}` : date };
}

// 讀取 note.txt。只認範本的「項目：內容」；沒有項目名稱的文字和不認識的項目都當成重點
// needsAll：沒有 text.txt，要交給 AI 寫文案，所以列出類型對應的必填項目中缺少或看不懂的（missing）
function readNote(text, needsAll) {
	if (text.includes('\uFFFD')) {
		return { problem: 'note.txt 不是 UTF-8 編碼，請用記事本另存成 UTF-8' };
	}
	const lines = text.split(/\r?\n/).filter((line) => !line.trim().startsWith('#'));
	if (lines.some((line) => /^\s*(類型|最晚發布時間)\s*(（[^）]*）|\([^)]*\))?(\s*\d|\s+[^\s：:（(]|\s*$)/.test(line))) {
		return { problem: 'note.txt 的「類型」或「最晚發布時間」後面要加冒號' };
	}
	const values = Object.fromEntries(NOTE_LABELS.map((label) => [label, []]));
	const pattern = new RegExp(`^\\s*(${NOTE_LABELS.join('|')})\\s*(?:（[^）]*）|\\([^)]*\\))?\\s*[：:](.*)$`);
	for (const line of lines) {
		const match = pattern.exec(line);
		const [label, value] = match ? [match[1], match[2].trim()] : ['重點', line.trim()];
		if (value) {
			values[label].push(value);
		}
	}
	const single = (label) => (values[label].length === 1 ? values[label][0] : '');
	const limits = values['最晚發布時間'];
	const limit = limits.length === 1 ? readNoteTime(limits[0]) : null;
	const type = NOTE_TYPES.includes(single('類型')) ? single('類型') : '';
	const fields = {
		type,
		topic: values['主題'].join(' '),
		when: values['日期和時間'].length === 1 ? readNoteTime(values['日期和時間'][0], false) : null,
		place: values['地點'].join(' '),
		points: values['重點'].join('\n'),
		signup: values['報名方式'].join(' '),
	};
	if (needsAll) {
		const isMissing = {
			主題: !fields.topic,
			日期和時間: !fields.when || (type === '宣傳' && !fields.when.hasTime),
			地點: !fields.place,
			重點: !fields.points,
			最晚發布時間: !limit,
		};
		const missing = type
			? NOTE_REQUIRED[type].filter((label) => isMissing[label])
			: ['類型', ...['主題', '重點'].filter((label) => isMissing[label])];
		// blank：什麼都沒填（空白範本），不交給 AI
		const blank = Object.values(values).every((list) => !list.length);
		return { fields, missing, blank, expiresAt: limit ? limit.time : undefined };
	} else if (!limits.length) {
		return values['類型'].some((value) => value.includes('宣傳'))
			? { problem: 'note.txt 的類型是宣傳，必須填寫「最晚發布時間」' }
			: { fields };
	}
	if (limits.length && !limit) {
		return { problem: 'note.txt 的「最晚發布時間」無法辨識，請只填一個，例如 2027-01-14 18:00' };
	}
	return { fields, expiresAt: limit ? limit.time : undefined };
}

function loadPost(name, dir) {
	const post = newPost(name, dir);
	const files = fs.readdirSync(dir);

	if (files.includes('status.json')) {
		let status = null;
		try {
			status = JSON.parse(readText(path.join(dir, 'status.json')));
		} catch (error) {
			// 無法解析時視為內容異常，由下方統一處理
		}
		if (isValidStatus(status)) {
			post.status = status;
		} else {
			post.problem = 'status.json 內容異常，請先確認是否已發布';
		}
	}

	// 用「全文：」換過文案後改用 draft；之後使用者又改了 text.txt，就以 text.txt 為準
	post.hasText = files.includes('text.txt');
	const { review } = post.status;
	if (review && review.draft && files.includes(review.draft)) {
		const text = post.hasText ? sha256(fs.readFileSync(path.join(dir, 'text.txt'))) : undefined;
		post.draft = review.source && review.source['text.txt'] === text ? review.draft : '';
	}
	post.photos = files
		.filter((file) => /\.(jpe?g|png|heic|heif)$/i.test(file) && !file.startsWith('.'))
		.sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
	post.unsupported = files.filter((file) => UNSUPPORTED.test(file) && !file.startsWith('.'));

	post.tag = readTag(post.status.evergreen ? '' : name);
	post.hasNote = files.includes('note.txt');
	// 沒有 text.txt、只有 note.txt：文案由 AI 寫（已開始發布的照舊用當時的文案）
	const isAiNote = post.hasNote && !post.hasText;
	post.isAiPost = isAiNote && !isStarted(post);
	const noteContent = post.hasNote ? fs.readFileSync(path.join(dir, 'note.txt')) : null;
	const note = post.hasNote ? readNote(noteContent.toString('utf8').replace(/^\uFEFF/, ''), isAiNote) : {};
	let noteProblem = note.problem || '';
	post.note = note.fields || null;
	readCards(post, noteContent);
	post.expiresAt = note.expiresAt || Infinity;
	if (post.isAiPost && !noteProblem) {
		noteProblem = applyAi(post, files, sha256(noteContent), note);
	} else if (isAiNote) {
		applyApprovedDeadline(post);
	}
	// 已發出其中一個平台後，總覽顯示當時的文案
	const captionFile = isStarted(post) && files.includes('published.txt') ? 'published.txt' : post.draft || 'text.txt';
	if (files.includes(captionFile)) {
		post.caption = readText(path.join(dir, captionFile)).trim();
	}
	post.materialProblem = post.tag.problem || noteProblem;
	return post;
}

// 單一資料夾讀取失敗時只停下該篇，不影響其他貼文
function tryLoadPost(name, dir) {
	try {
		return loadPost(name, dir);
	} catch (error) {
		return { ...newPost(name, dir), tag: readTag(name), problem: `資料夾無法讀取：${error.message}` };
	}
}

function listPosts(root) {
	if (!fs.existsSync(root)) {
		return [];
	}
	return fs.readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== PROJECT_NAME && entry.name !== '已發布' && !/^[._]/.test(entry.name))
		.map((entry) => tryLoadPost(entry.name, path.join(root, entry.name)))
		.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }));
}

function findCaptionProblem(caption) {
	if (caption.length > MAX_CAPTION) {
		return `文案 ${caption.length} 字元，超過 IG 上限 ${MAX_CAPTION}`;
	}
	if ((caption.match(/[#＃][^\s#＃]+/g) || []).length > MAX_HASHTAGS) {
		return `hashtag 超過 ${MAX_HASHTAGS} 個`;
	}
	return '';
}

function findProblem(post) {
	if (post.materialProblem) {
		return post.materialProblem;
	}
	if (!post.caption) {
		if (post.isAiPost) {
			return describeAiWaiting(post);
		}
		if (!post.hasNote && !post.hasText && post.photos.length) {
			return `缺少 note.txt，請照「${EXAMPLE_NAME}」裡的 note.txt 填寫`;
		}
		return '缺少 text.txt 或內容是空的';
	}
	if (post.caption.includes('\uFFFD')) {
		return `${post.draft || 'text.txt'} 不是 UTF-8 編碼，請用記事本另存成 UTF-8`;
	}
	const captionProblem = findCaptionProblem(post.caption);
	if (captionProblem) {
		return captionProblem;
	}
	if (post.unsupported.length) {
		return `不支援的檔案：${post.unsupported.join('、')}，照片請轉成 JPG、PNG 或 HEIC，或移出資料夾`;
	}
	if (cardProblem(post)) {
		return cardProblem(post);
	}
	if (!post.photos.length) {
		return '沒有照片（支援 JPG、PNG、HEIC）';
	}
	if (post.photos.length > MAX_PHOTOS) {
		return `照片 ${post.photos.length} 張，超過上限 ${MAX_PHOTOS} 張`;
	}
	// 手機或轉檔軟體常留下同名的 HEIC 和 JPG，直接發布會出現兩張一樣的照片
	const baseName = (photo) => photo.replace(/\.[^.]+$/, '').toLowerCase();
	const twin = post.photos.find((photo, index) => post.photos.some((other, at) => at < index && baseName(other) === baseName(photo)));
	if (twin) {
		return `${post.photos.filter((photo) => baseName(photo) === baseName(twin)).join('、')} 可能是同一張照片，請只留一張或改檔名`;
	}
	for (const photo of post.photos) {
		const problem = findPhotoProblem(path.join(post.dir, photo));
		if (problem) {
			return `${photo} ${problem}`;
		}
	}
	if (post.tag.kind === 'fixed' && post.expiresAt < toTime(post.tag.date, config.minutes)) {
		return '最晚發布時間早於指定日期的發布時間，請調整其中一個';
	}
	return '';
}

// ---------- 送審副本 ----------
function sourceFiles(post) {
	return [
		...(post.hasText ? ['text.txt'] : []),
		...(post.draft ? [post.draft] : []),
		...(post.hasNote ? ['note.txt'] : []),
		...post.photos,
	];
}

function copyDirOf(post) {
	return path.join(post.dir, `${COPY_PREFIX}${post.status.review.version}`);
}

// 副本資料夾只有一層檔案。不用 fs.rmSync，因為 Windows 版 Node 24 遇到中文路徑會當掉
function removeCopy(dir) {
	if (!fs.existsSync(dir)) {
		return;
	}
	for (const name of fs.readdirSync(dir)) {
		fs.unlinkSync(path.join(dir, name));
	}
	fs.rmdirSync(dir);
}

// 讀取副本並核對內容；缺檔、多檔或內容不同時回傳 null
function readCopy(post) {
	const dir = copyDirOf(post);
	const { copy } = post.status.review;
	if (!copy || !fs.existsSync(dir)) {
		return null;
	}
	const names = Object.keys(copy).sort();
	if (names.join('\n') !== fs.readdirSync(dir).sort().join('\n')) {
		return null;
	}
	const files = new Map(names.map((name) => [name, fs.readFileSync(path.join(dir, name))]));
	return names.every((name) => sha256(files.get(name)) === copy[name]) ? files : null;
}

function isSameSource(post, hashes) {
	const names = sourceFiles(post);
	return Boolean(hashes)
		&& [...names].sort().join('\n') === Object.keys(hashes).sort().join('\n')
		&& names.every((name) => sha256(fs.readFileSync(path.join(post.dir, name))) === hashes[name]);
}

// 照片轉檔後和原檔不同，所以分別核對送審時記下的原檔和副本雜湊值
function isSameAsCopy(post) {
	return Boolean(post.status.review) && sameCards(post) && isSameSource(post, post.status.review.source) && Boolean(readCopy(post));
}

function isSettling(post, now) {
	// AI 剛寫好草稿時，資料夾和草稿的修改時間是程式自己改的（status.json 也寫在資料夾裡），不用等
	const ai = post.status.ai;
	const isAiJustWritten = isValidAi(ai) && ai.draft && Number.isFinite(ai.writtenAt) && Math.abs(now - ai.writtenAt) < STABLE_TIME;
	const skipped = isAiJustWritten ? [post.dir, path.join(post.dir, ai.draft)] : [];
	const timeOf = (target) => (target === post.dir ? folderTouched(post) : fs.statSync(target).mtimeMs);
	// 程式畫好的圖卡不用等；畫好存檔之後又被換過的照樣等
	const saved = post.useCards && cardsReady(post) ? fs.statSync(path.join(post.dir, 'status.json')).mtimeMs : 0;
	const targets = [post.dir, ...sourceFiles(post).map((file) => path.join(post.dir, file))]
		.filter((target) => !skipped.includes(target))
		.filter((target) => !(saved && CARD_FILE.test(path.basename(target)) && timeOf(target) <= saved));
	return targets.some((target) => Math.abs(now - timeOf(target)) < STABLE_TIME);
}

function inspect(post, now) {
	if (post.problem || isFinished(post)) {
		return;
	}
	try {
		if (isStarted(post)) {
			post.unchanged = isSameAsCopy(post);
			return;
		}
		post.materialProblem = findProblem(post);
		if (post.materialProblem) {
			return;
		}
		post.unchanged = isSameAsCopy(post);
		if (!post.unchanged && isSettling(post, now)) {
			post.isSettling = true;
			post.materialProblem = `剛更新，等檔案 ${STABLE_TIME / MINUTE} 分鐘沒有變動後再處理`;
		} else if (!post.unchanged) {
			post.materialProblem = findConvertProblem(post, now);
		}
	} catch (error) {
		post.unchanged = false;
		post.materialProblem = `檔案無法讀取：${error.message}`;
	}
}

// 複製資料夾會連同編號一起複製，無法分辨哪一份才是原本的，所以都停下來
function markDuplicates(posts, donePosts) {
	const all = [...posts, ...donePosts];
	for (const post of posts.filter((item) => item.status.id && !isFinished(item))) {
		const same = all.find((item) => item !== post && item.status.id === post.status.id);
		if (same) {
			post.duplicateOf = same.name;
		}
	}
	for (const post of posts.filter((item) => item.duplicateOf)) {
		post.problem = `和「${post.duplicateOf}」是同一篇（可能是複製的資料夾），請移走多餘的那份`;
	}
}

// ---------- 狀態判斷 ----------
function statesOf(post) {
	return [post.status.fb.state, post.status.ig.state];
}

function isFinished(post) {
	return !post.problem && statesOf(post).every((state) => state === 'done');
}

// 至少一個平台已發出，或不確定是否已發出
function isStarted(post) {
	return statesOf(post).some((state) => state === 'done' || state === 'publishing');
}

// 達到上限時記下 stopped，之後調高 MAX_ATTEMPTS 也不會讓很久以前停下的貼文突然發出；attempts 改回 0 就能再試
function isStopped(post) {
	const attempts = post.status.attempts || 0;
	return attempts >= MAX_ATTEMPTS || (post.status.stopped === true && attempts > 0);
}

// 在最新一版按了 ❌（放棄貼文）：不排程、不送審，素材改了也不重新送審，取消 ❌ 才恢復
// keepReject：放棄後送審訊息或論壇貼文被刪除，重新貼出的訊息上沒有 ❌，仍維持放棄，直到在新訊息按圖示
function isAbandoned(post) {
	const { review, discord } = post.status;
	if (!review || !discord || isStarted(post)) {
		return false;
	}
	return (discord.version === review.version && discord.decision === 'reject') || discord.keepReject === review.version;
}

// 使用 Discord 時，還要有這一版在論壇的送審訊息，而且讀到的是本人的 ✅；已發出一邊的補發不受影響
function isApproved(post) {
	const { review, discord } = post.status;
	if (!review || review.approved !== review.version || !post.unchanged || !sameCards(post)) {
		return false;
	}
	if (post.status.evergreen && !isStarted(post) && config.discord.state !== 'on') {
		return false;
	}
	if (config.discord.state === 'off' || isStarted(post)) {
		return true;
	}
	return Boolean(discord) && Boolean(discord.threadId) && discord.version === review.version && discord.decision === 'approve'
		&& !hasPendingRewrite(post) && !DISCORD_CODE.test(post.caption || '');
}

// 每週的貼文只在當週有效；所有貼文都不能超過最晚發布時間
// 開始發布後沿用當時記下的補發期限（status.until），之後改了發文日也不影響
function deadlineOf(post) {
	const { schedule, until } = post.status;
	if (isStarted(post) && (Number.isFinite(until) || until === null)) {
		return Math.min(post.expiresAt, until === null ? Infinity : until);
	}
	const weekEnd = schedule && schedule.kind === 'weekly' && schedule.week
		? toTime(slotEnd(schedule.week)) - 1
		: Infinity;
	return Math.min(post.expiresAt, weekEnd);
}

function classify(post, now) {
	const { fb, ig, schedule } = post.status;
	const errors = [fb.error && `FB：${fb.error}`, ig.error && `IG：${ig.error}`].filter(Boolean).join('；');

	if (post.problem) {
		return { label: '需人工確認', note: post.problem };
	}
	if (isFinished(post)) {
		return { label: '已發布', note: '' };
	}
	if (statesOf(post).includes('publishing')) {
		return { label: '需人工確認', note: `無法確定是否已發出，請到 FB、IG 查看後修改 status.json。${errors}` };
	}
	if (isStarted(post)) {
		if (post.materialProblem) {
			return { label: '部分發布（暫停補發）', note: post.materialProblem };
		}
		if (!isApproved(post)) {
			return { label: '部分發布（暫停補發）', note: '素材和通過審核的內容不同，請改回原本的內容，或自行補發' };
		}
		if (now > deadlineOf(post)) {
			return { label: '部分發布（已逾期）', note: errors };
		}
		if (isStopped(post)) {
			return { label: '部分發布（停止重試）', note: errors };
		}
		return { label: '部分發布，待補發', note: errors, ready: true };
	}
	if (isStopped(post)) {
		return { label: '發布失敗（停止重試）', note: errors };
	}
	if (isAbandoned(post)) {
		return { label: '已放棄', note: post.unchanged ? '按了 ❌，要恢復請在論壇貼文取消 ❌' : '按了 ❌；素材有修改，要恢復請在論壇貼文取消 ❌，之後會重新送審' };
	}
	if (post.materialProblem) {
		return { label: '素材有問題', note: post.materialProblem };
	}
	if (now > post.expiresAt) {
		return { label: '已過期', note: `已超過最晚發布時間 ${formatTime(post.expiresAt)}，不會發布` };
	}
	if (post.needsCopy) {
		return { label: '待轉檔', note: post.copyNote || '照片還沒轉檔，下次檢查時處理' };
	}
	if (!post.unchanged) {
		return { label: '排隊中', note: '還沒輪到，排定日期後送審' };
	}
	if (!isApproved(post)) {
		return { label: '待審核', note: post.copyNote || '' };
	}
	return { label: errors ? '發布失敗，待重試' : '待發布', note: errors, ready: Boolean(schedule.date) };
}

// ---------- 排程 ----------
// 從本週排到月底；每月 20 日起（PLAN_AHEAD_DAY）排到下個月底。本週已過的空檔還在補發期限內，也列出來
function listSlots(now, config) {
	const today = toDate(now);
	const [year, month, day] = today.split('-').map(Number);
	let end = new Date(Date.UTC(year, month + (day >= BATCH_DAY ? 1 : 0), 1)).toISOString().slice(0, 10);
	// 跨月補位前，一般貼文也要先排到同一天。
	if (canFill()) {
		const through = addDays(today, config.evergreen.lead + 1);
		if (through > end) end = through;
	}
	const slots = [];
	for (let monday = mondayOf(today); monday < end; monday = addDays(monday, 7)) {
		for (const weekday of config.days) {
			const date = addDays(monday, weekday - 1);
			if (date < end && isSlot(date) && today < slotEnd(date)) {
				slots.push({ week: date, date });
			}
		}
	}
	return slots;
}

// converted：轉檔完成的內容（貼文路徑 → 原檔雜湊值和照片），只有「完成送審」才有
function plan(posts, donePosts, now, config, converted = new Map()) {
	const all = [...posts, ...donePosts];
	const active = posts.filter((post) => !post.problem && !isStarted(post) && !isStopped(post));

	for (const post of active) {
		if (post.status.evergreen) {
			planFill(post, all, now);
			continue;
		}
		const { tag, kind, date } = post.tag;
		const { schedule } = post.status;
		// 改了 PUBLISH_DAYS 等設定後，原本的空檔不存在了：重新排隊（已通過的不用重審）
		if (schedule && schedule.week && !isSlot(schedule.week)) {
			Object.assign(schedule, { date: '', week: '' });
		}
		if (schedule && schedule.week) {
			const isOver = now >= toTime(slotEnd(schedule.week));
			const isBroken = post.materialProblem && !post.isSettling && now >= toTime(schedule.date, config.minutes);
			// 放棄的貼文讓出這一週，由下一篇遞補
			// 當週沒發出、已過期，或到了發布時間素材仍有問題：讓出這一週並重新排隊，已通過的不用重審
			if (isAbandoned(post)) {
				Object.assign(schedule, { date: '', week: '' });
			} else if (isOver || isBroken || now > post.expiresAt) {
				if (isOver && post.unchanged) {
					// 到補發期限都沒發出，通知使用者：沒通過審核，或通過了但這段期間沒有檢查（例如電腦沒開）
					post.missedWeek = schedule.week;
					post.missedApproved = isApproved(post);
				}
				Object.assign(schedule, { date: '', week: '' });
			}
		}
		if (!post.tag.problem && (!schedule || schedule.tag !== tag)) {
			post.status.schedule = { tag, kind, date, week: '' };
		}
	}

	const usable = active.filter((post) => !post.materialProblem && now <= post.expiresAt && !isAbandoned(post));
	const missing = [];
	for (const slot of listSlots(now, config)) {
		const isTaken = all.some((post) => {
			const { schedule, week } = post.status;
			return (schedule ? schedule.week : week) === slot.week;
		});
		if (isTaken) {
			continue;
		}
		const next = usable.find((post) => !post.status.evergreen && post.tag.kind === 'weekly' && !post.status.schedule.week
			&& !(post.status.schedule.skip && slot.week <= post.status.schedule.skip)
			&& post.expiresAt >= toTime(slot.date, config.minutes));
		if (next) {
			Object.assign(next.status.schedule, slot);
		} else {
			missing.push(slot.date);
		}
	}

	for (const post of usable) {
		const { schedule } = post.status;
		if (!post.unchanged && (schedule.kind !== 'weekly' || schedule.week)) {
			submit(post, now, converted.get(post.dir));
		}
	}
	return missing;
}

// 建立新的送審版本；舊版本的通過紀錄隨之失效
function submit(post, now, result) {
	const { status } = post;
	post.needsCopy = true;
	// 還沒轉檔，或轉檔期間原檔又被改過：不送審，留到下次
	if (!result || (post.useCards && result.cardVersion !== status.cards.version) || !isSameSource(post, result.source)) {
		return;
	}
	if (status.review && status.review.approved === status.review.version) {
		post.resubmitted = status.review.version; // 通過後素材被改，通知使用者
	}
	post.oldCopy = status.review ? copyDirOf(post) : '';
	status.id = status.id || `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	status.review = { version: status.review ? status.review.version + 1 : 1, approved: null, submittedAt: formatTime(now), source: result.source };
	if (post.useCards) {
		status.review.cardVersion = status.cards.version;
	}
	if (post.draft) {
		status.review.draft = post.draft;
	}
	// 資料夾已存在時換下一個版本號，不清空來路不明的檔案
	while (fs.existsSync(copyDirOf(post))) {
		status.review.version += 1;
	}
	post.needsCopy = false;
	post.result = result;
	post.unchanged = true;
}

// 副本的照片依發布順序命名為 01.jpg、02.jpg……；副本的 text.txt 是要發布的文案（可能來自 draft）
function writeCopy(post) {
	const { review } = post.status;
	const target = copyDirOf(post);
	const sources = sourceFiles(post)
		.filter((name) => !post.photos.includes(name))
		.map((name) => [name, fs.readFileSync(path.join(post.dir, name))]);
	if (!sources.every(([name, content]) => sha256(content) === review.source[name])) {
		throw new Error('素材剛被修改，下次再處理');
	}
	const caption = sources.find(([name]) => name === (post.draft || 'text.txt'));
	const files = [['text.txt', caption[1]], ...sources.filter(([name]) => name === 'note.txt')];
	post.result.photos.forEach((content, index) => files.push([`${String(index + 1).padStart(2, '0')}.jpg`, content]));
	fs.mkdirSync(target);
	post.newCopy = target;
	review.copy = {};
	for (const [name, content] of files) {
		fs.writeFileSync(path.join(target, name), content);
		review.copy[name] = sha256(content);
	}
	if (!readCopy(post)) {
		throw new Error('送審副本寫入後的內容不正確');
	}
}

// 先寫好副本再更新 status.json，中途當機時下次會重新送審
function savePlan(post) {
	if (config.dryRun || !post.status.review) {
		return;
	}
	try {
		const touched = folderTouched(post);
		if (post.result) {
			writeCopy(post);
		}
		saveStatus(post, { touched });
	} catch (error) {
		try {
			removeCopy(post.newCopy || '');
		} catch (removeError) {
			// 留下的半成品沒有記錄在 status.json，不會被使用
		}
		post.unchanged = false;
		post.isSaveFailed = true;
		post.materialProblem = `無法儲存送審資料：${error.message}`;
		return;
	}
	try {
		if (post.oldCopy) {
			removeCopy(post.oldCopy);
		}
	} catch (error) {
		// 舊副本刪不掉只會占空間，不影響發布
	}
}

// ---------- 轉檔 ----------
// 素材沒有變動就不重複轉檔，用檔名、大小和修改時間判斷
function convertKey(post) {
	const files = post.photos.map((photo) => {
		const { size, mtimeMs } = fs.statSync(path.join(post.dir, photo));
		return [photo, size, mtimeMs];
	});
	return JSON.stringify([post.name, files]);
}

// 紀錄保留一天，之後再試一次
function readConvertLog(now) {
	return Object.fromEntries(Object.entries(readJson(CONVERT_LOG, {}))
		.filter(([, entry]) => entry && Math.abs(now - entry.at) < DAY));
}

function findConvertProblem(post, now) {
	const entry = readConvertLog(now)[convertKey(post)];
	if (!entry) {
		return '';
	}
	if (entry.reason) {
		return entry.reason;
	}
	return entry.tries >= MAX_CONVERT_TRIES ? `轉檔或儲存連續 ${entry.tries} 次沒有完成，可能是照片太大，或檔案正被其他程式使用` : '';
}

// 清掉當機留下的暫存檔；正在使用的不動
function cleanConvertDir(now) {
	for (const name of fs.existsSync(CONVERT_DIR) ? fs.readdirSync(CONVERT_DIR) : []) {
		if (/^\d+-\w+$/.test(name) && Math.abs(now - Number(name.split('-')[0])) > CONVERT_EXPIRE) {
			try {
				removeCopy(path.join(CONVERT_DIR, name));
			} catch (error) {
				// 刪不掉只會占空間，不能因此擋住其他照片轉檔
			}
		}
	}
}

// 把要轉檔的照片複製到暫存資料夾。轉檔只用這份，同時記下雜湊值，送審前再和原檔核對
function prepareConvert(posts, now) {
	cleanConvertDir(now);
	const waiting = posts.filter((post) => post.needsCopy);
	if (!waiting.length) {
		return null;
	}
	const log = readConvertLog(now);
	const triesOf = (post) => (log[convertKey(post)] || { tries: 0 }).tries;
	// 上次中斷過的單獨轉，避免拖累其他貼文
	const suspect = waiting.find((post) => triesOf(post) > 0);
	const batch = [];
	let count = 0;
	for (const post of suspect ? [suspect] : waiting) {
		if (count + post.photos.length <= MAX_BATCH) {
			batch.push(post);
			count += post.photos.length;
		}
	}

	const dir = path.join(CONVERT_DIR, `${now}-${Math.random().toString(36).slice(2, 10)}`);
	fs.mkdirSync(dir, { recursive: true });
	const result = { dir, posts: [], photos: [] };
	batch.forEach((post, postIndex) => {
		const source = {};
		const photos = [];
		for (const name of sourceFiles(post)) {
			const content = fs.readFileSync(path.join(post.dir, name));
			source[name] = sha256(content);
			if (post.photos.includes(name)) {
				const id = `${postIndex}-${photos.length}`;
				const input = path.join(dir, `${id}.${detectType(content)}`);
				fs.writeFileSync(input, content);
				photos.push({ id, name });
				result.photos.push({ id, post: postIndex, input, output: path.join(dir, `${id}.out.jpg`) });
			}
		}
		const key = convertKey(post);
		log[key] = { at: now, tries: triesOf(post) + 1, reason: '' };
		result.posts.push({ dir: post.dir, name: post.name, key, source, photos, cardVersion: post.useCards ? post.status.cards.version : undefined });
	});
	// 先記錄再轉檔，轉檔讓 n8n 當掉時才知道是哪一篇
	writeFileSafely(CONVERT_LOG, JSON.stringify(log));
	return result;
}

// 檢查轉檔結果。任何一張失敗，整篇都不送審
function collectConverted(convert, profiles, now) {
	const converted = new Map();
	const notes = [];
	if (!convert || !fs.existsSync(convert.dir)) {
		return { converted, notes };
	}
	const log = readConvertLog(now);
	for (const post of convert.posts) {
		const photos = [];
		let reason = '';
		for (const { id, name } of post.photos) {
			const file = path.join(convert.dir, `${id}.out.jpg`);
			let photo = null;
			try {
				photo = finishPhoto(fs.readFileSync(file), profiles.get(file));
			} catch (error) {
				// 沒有檔案或無法讀取，由下方當成轉檔失敗
			}
			if (!photo) {
				reason = `${name} 無法轉成 JPG，可能已損壞，請重新匯出或換一張（沒有修改的話，一天後會再試一次）`;
				break;
			}
			photos.push(photo);
		}
		// IG 會依第一張的長寬比裁切其他張，所以同一篇必須一致
		if (!reason && photos.some(({ ratio }) => Math.abs(ratio / photos[0].ratio - 1) > 0.02)) {
			reason = '照片補白邊後長寬比不一致，請告訴維護的人';
		}
		if (reason) {
			log[post.key] = { at: now, tries: 0, reason };
			notes.push(`「${post.name}」轉檔失敗：${reason}`);
		} else {
			converted.set(post.dir, { key: post.key, entry: log[post.key], source: post.source, cardVersion: post.cardVersion, photos: photos.map(({ content }) => content) });
			delete log[post.key];
			notes.push(`「${post.name}」${photos.length} 張照片轉檔成功`);
		}
	}
	writeFileSafely(CONVERT_LOG, JSON.stringify(log));
	return { converted, notes };
}

// 轉檔成功但副本一直存不進去的，和中斷一樣計算次數，避免每次都排在前面，擋住其他貼文
function logSaveFailures(posts, converted, now) {
	const failed = posts.filter((post) => post.isSaveFailed && converted.has(post.dir));
	if (!failed.length) {
		return;
	}
	const log = readConvertLog(now);
	for (const { dir } of failed) {
		const { key, entry } = converted.get(dir);
		log[key] = entry || { at: now, tries: 1, reason: '' };
	}
	writeFileSafely(CONVERT_LOG, JSON.stringify(log));
}

// ---------- Meta API ----------
function callApi(config, method, apiPath, params, photo) {
	const boundary = `----social${Date.now()}${Math.random().toString(16).slice(2)}`;
	const chunks = [];
	let query = '';

	if (method === 'GET') {
		query = '?' + Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
	} else {
		for (const [key, value] of Object.entries(params)) {
			chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
		}
		if (photo) {
			chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="source"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
			chunks.push(photo, Buffer.from('\r\n'));
		}
		chunks.push(Buffer.from(`--${boundary}--\r\n`));
	}
	const body = Buffer.concat(chunks);
	const headers = { Authorization: `Bearer ${config.token}` };
	if (method !== 'GET') {
		headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
		headers['Content-Length'] = body.length;
	}

	return new Promise((resolve, reject) => {
		// uncertain：伺服器可能已處理，只是沒收到明確結果
		const fail = (message, uncertain) => reject(Object.assign(new Error(message), { uncertain }));
		const request = https.request({
			hostname: 'graph.facebook.com',
			path: `/${config.version}/${apiPath}${query}`,
			method,
			headers,
			timeout: 60 * 1000,
		}, (response) => {
			const received = [];
			response.on('data', (chunk) => received.push(chunk));
			response.on('error', (error) => fail(`連線中斷：${error.message}`, true));
			response.on('end', () => {
				let data;
				try {
					data = JSON.parse(Buffer.concat(received).toString('utf8'));
				} catch (error) {
					fail(`Meta 回應無法解析（HTTP ${response.statusCode}）`, true);
					return;
				}
				if (data.error || response.statusCode >= 400) {
					const info = data.error || {};
					const uncertain = response.statusCode >= 500 || info.code === 1 || info.code === 2;
					const message = info.error_user_msg || info.message || '未知錯誤';
					fail(`${message}（代碼 ${info.code || response.statusCode}）`, uncertain);
					return;
				}
				if (method === 'POST' && !data.id) {
					fail('Meta 回應成功但沒有提供 ID', true);
					return;
				}
				resolve(data);
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`連線失敗：${error.message}`, true));
		request.end(body);
	});
}

function wait(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForContainer(config, id) {
	for (let count = 0; count < 20; count++) {
		const data = await callApi(config, 'GET', id, { fields: 'status_code,status' });
		if (data.status_code === 'FINISHED') {
			return;
		}
		if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
			throw new Error(`IG 無法處理照片：${data.status || data.status_code}`);
		}
		await wait(3000);
	}
	throw new Error('IG 處理照片逾時');
}

async function uploadPhotos(config, contents) {
	const ids = [];
	for (const content of contents) {
		const data = await callApi(config, 'POST', `${config.pageId}/photos`, { published: 'false' }, content);
		ids.push(data.id);
	}
	return ids;
}

async function createIgContainer(config, post) {
	const urls = [];
	for (const id of post.status.photoIds) {
		const data = await callApi(config, 'GET', id, { fields: 'images' });
		const largest = [...data.images].sort((a, b) => b.width - a.width)[0];
		urls.push(largest.source);
	}
	if (urls.length === 1) {
		const data = await callApi(config, 'POST', `${config.igId}/media`, { image_url: urls[0], caption: post.caption });
		await waitForContainer(config, data.id);
		return data.id;
	}
	const children = [];
	for (const url of urls) {
		const data = await callApi(config, 'POST', `${config.igId}/media`, { image_url: url, is_carousel_item: 'true' });
		await waitForContainer(config, data.id);
		children.push(data.id);
	}
	const parent = await callApi(config, 'POST', `${config.igId}/media`, {
		media_type: 'CAROUSEL',
		children: children.join(','),
		caption: post.caption,
	});
	await waitForContainer(config, parent.id);
	return parent.id;
}

// 先記錄「發布中」再送出；若中途當機或結果不明，會停在發布中，等人工確認，不會自動重發
async function publishTo(post, platform, send) {
	if (Date.now() > deadlineOf(post)) {
		post.status[platform] = { state: 'failed', error: '已超過可發布的時間，沒有送出' };
		saveStatus(post);
		return;
	}
	if (!isStarted(post)) {
		post.status.publishedOn = toDate(Date.now());
	}
	post.status[platform] = { state: 'publishing', at: formatTime(Date.now()) };
	saveStatus(post);
	let id;
	try {
		id = (await send()).id;
	} catch (error) {
		post.status[platform].state = error.uncertain ? 'publishing' : 'failed';
		post.status[platform].error = error.message;
		saveStatus(post);
		return;
	}
	post.status[platform] = { state: 'done', id, at: formatTime(Date.now()) };
	saveStatus(post);
}

async function addLink(config, post, platform, field) {
	const target = post.status[platform];
	if (target.state !== 'done' || target.link) {
		return;
	}
	try {
		target.link = (await callApi(config, 'GET', target.id, { fields: field }))[field];
		saveStatus(post);
	} catch (error) {
		// 拿不到連結不影響發布結果
	}
}

async function publish(config, post) {
	const { status } = post;
	// 先把通過審核的副本讀進記憶體再核對一次；上傳途中檔案被改也不會發出沒審核的內容
	// 重新讀取資料夾，才能發現剛剛新增的照片或被撤回的通過紀錄
	const latest = tryLoadPost(post.name, post.dir);
	latest.unchanged = !latest.problem && isSameAsCopy(latest);
	const copy = isApproved(latest) && latest.status.review.version === status.review.version ? readCopy(latest) : null;
	if (!copy) {
		post.unchanged = false;
		return;
	}
	const contents = [...copy.keys()].filter((name) => /^\d+\.jpg$/.test(name)).sort().map((name) => copy.get(name));
	post.caption = copy.get('text.txt').toString('utf8').replace(/^\uFEFF/, '').trim();
	if (!isStarted(post)) {
		const deadline = deadlineOf(post);
		status.until = Number.isFinite(deadline) ? deadline : null;
	}
	status.attempts = (status.attempts || 0) + 1;
	if (status.attempts >= MAX_ATTEMPTS) {
		status.stopped = true;
	}
	saveStatus(post);

	let containerId;
	try {
		// FB 已發出時沿用已上傳的照片，否則重新上傳，避免使用過期的暫存照片
		if (status.fb.state !== 'done') {
			status.photoIds = await uploadPhotos(config, contents);
			saveStatus(post);
		}
		// 先讓 IG 檢查照片，通過後兩邊才開始發布
		if (status.ig.state !== 'done') {
			containerId = await createIgContainer(config, post);
		}
	} catch (error) {
		const platform = status.ig.state === 'done' ? 'fb' : 'ig';
		status[platform] = { state: 'failed', error: `準備照片失敗，尚未發布：${error.message}` };
		saveStatus(post);
		return;
	}

	// 公開前最後確認一次 Discord：上傳照片期間使用者可能撤回或換了文案
	if (!isStarted(post) && !(await confirmApproval(config, post, Date.now()))) {
		const fresh = tryLoadPost(post.name, post.dir);
		if (!fresh.problem) {
			post.status = fresh.status;
			post.status.attempts = Math.max(0, (post.status.attempts || 1) - 1);
			if (post.status.attempts < MAX_ATTEMPTS) {
				delete post.status.stopped;
			}
			saveStatus(post);
		}
		post.unchanged = false;
		post.isNotConfirmed = true;
		return;
	}
	if (status.fb.state !== 'done') {
		const params = { message: post.caption };
		status.photoIds.forEach((id, index) => {
			params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id });
		});
		await publishTo(post, 'fb', () => callApi(config, 'POST', `${config.pageId}/feed`, params));
	}
	if (status.ig.state !== 'done') {
		await publishTo(post, 'ig', () => callApi(config, 'POST', `${config.igId}/media_publish`, { creation_id: containerId }));
	}
	if ([status.fb.state, status.ig.state].includes('done')) {
		writeFileSafely(path.join(post.dir, 'published.txt'), post.caption);
	}
	await addLink(config, post, 'fb', 'permalink_url');
	await addLink(config, post, 'ig', 'permalink');
}

// ---------- 主流程 ----------
function moveFinished(now) {
	const notes = [];
	for (const post of listPosts(ROOT).filter(isFinished)) {
		let target = path.join(DONE_DIR, post.name);
		if (fs.existsSync(target)) {
			target = `${target}-${now}`;
		}
		try {
			fs.mkdirSync(DONE_DIR, { recursive: true });
			fs.renameSync(post.dir, target);
		} catch (error) {
			notes.push(`「${post.name}」已發布，但資料夾暫時無法移動，下次再試`);
		}
	}
	return notes;
}

// 今天有指定的貼文還沒到時間時，其他貼文先等它
function isReserved(posts, now, config) {
	const today = toDate(now);
	return posts.some((post) => post.tag.kind === 'fixed' && post.tag.date === today && !isStarted(post)
		&& classify(post, now).ready && post.status.schedule.date === today && !isDue(post, now, config));
}

function isDue(post, now, config) {
	return now >= toTime(post.status.schedule.date, config.minutes);
}

// 當天指定的先發，再來是錯過日期的指定貼文，最後是每週的貼文；同類中快過期的先發
function compareDue(a, b, today) {
	const rank = ({ tag }) => {
		if (tag.kind === 'weekly') {
			return 2;
		}
		return tag.kind === 'fixed' && tag.date === today ? 0 : 1;
	};
	const compare = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
	return rank(a) - rank(b)
		|| compare(a.expiresAt, b.expiresAt)
		|| compare(a.status.schedule.date, b.status.schedule.date);
}

// 同一天最多發一篇，其他到期的貼文延到隔天
function postpone(posts, now, config) {
	const tomorrow = addDays(toDate(now), 1);
	for (const post of posts) {
		const { schedule } = post.status;
		if (post.status.evergreen && (!liveSlot(post, now) || schedule.week !== post.status.evergreen.slot)) continue;
		if (schedule.kind === 'weekly' && tomorrow >= slotEnd(schedule.week)) {
			continue;
		}
		schedule.date = tomorrow;
		saveStatus(post);
	}
}

// 範例資料夾不存在時建立；已有的檔案不覆蓋
function ensureExample() {
	if (fs.existsSync(EXAMPLE_DIR)) {
		return [];
	}
	try {
		fs.mkdirSync(EXAMPLE_DIR);
		fs.writeFileSync(path.join(EXAMPLE_DIR, 'note.txt'), NOTE_TEMPLATE, { flag: 'wx' });
		fs.writeFileSync(path.join(EXAMPLE_DIR, '使用說明.txt'), EXAMPLE_GUIDE, { flag: 'wx' });
		return [`已建立範例資料夾「${EXAMPLE_NAME}」`];
	} catch (error) {
		return [`無法建立範例資料夾：${error.message}`];
	}
}

// 有照片但沒有 note.txt 和 text.txt、也還沒送審過的資料夾，放入空白的 note.txt 並提醒一次
// 試跑時不改動素材資料夾，總覽會說明缺少 note.txt
function addMissingNotes(posts) {
	if (config.dryRun) {
		return [];
	}
	const added = [];
	for (const post of posts) {
		if (post.problem || post.hasNote || post.hasText || post.draft || post.status.review || !post.photos.length) {
			continue;
		}
		try {
			fs.writeFileSync(path.join(post.dir, 'note.txt'), NOTE_TEMPLATE, { flag: 'wx' });
			added.push(post.name);
		} catch (error) {
			// 寫不進去時總覽會顯示缺少 note.txt
		}
	}
	return added;
}

// 還沒送審的貼文，note.txt 有問題時在 Discord 說明；同一個問題只通知一次，問題改變才再通知
// note.txt 剛改過的先不通知，避免使用者還在填寫；剛放入空白範本的立刻通知
function queueNoteNotices(posts, added, now) {
	const items = [];
	for (const post of posts) {
		const problem = post.materialProblem || '';
		if (post.status.review || !problem.includes('note.txt')) {
			continue;
		}
		const isAdded = added.includes(post.name);
		const file = path.join(post.dir, 'note.txt');
		if (!isAdded && fs.existsSync(file) && Math.abs(now - fs.statSync(file).mtimeMs) < STABLE_TIME) {
			continue;
		}
		const text = isAdded
			? `「${post.name}」有照片但還沒有 note.txt，已放入空白的 note.txt，請打開填寫類型、主題、重點等項目`
			: `「${post.name}」${problem}`;
		items.push({ key: `note:${post.name}:${problem}`, text });
	}
	notify(items);
}

async function run(config, now) {
	const today = toDate(now);
	const notes = loadProject();
	// 先讀取 Discord 的圖示和回覆，再決定是否發布（包括開機後的第一次檢查）
	let isDiscordRead = true;
	let unread = new Set();
	if (config.dryRun) {
		if (isManual && config.discord.state !== 'off') {
			notes.push(...await testDiscord(config));
		}
	} else {
		const discord = await syncDiscord(config, now, 'read');
		isDiscordRead = discord.ok;
		unread = discord.unread;
		notes.push(...discord.notes);
		notes.push(...moveFinished(now));
		if (discord.ok && config.discord.state === 'on') {
			try {
				await manageFills(now, discord, notes);
			} catch (error) {
				notes.push(`自動排入主題圖卡時中斷，下次再試：${error.message}`);
				notify([{ key: `fill-error:${error.message}`, text: `⚠️ 自動排入主題圖卡時中斷，每小時會再試：${error.message}` }]);
			}
		}
	}
	notes.push(...ensureExample());
	const added = addMissingNotes(listPosts(ROOT));
	notes.push(...added.map((name) => `「${name}」已放入空白的 note.txt`));
	if (!config.dryRun && project) {
		notes.push(...await writeFirstDrafts(listPosts(ROOT), now));
	}
	if (config.ai.key && !config.ai.model) {
		notify([{ key: 'ai:no-model', text: '已填 .env 的 GEMINI_API_KEY，但 GEMINI_MODEL 是空白，AI 不會寫文案；請填模型名稱（例如 gemini-3.5-flash-lite），再執行 docker compose up -d --force-recreate' }]);
	}
	const posts = listPosts(ROOT);
	const donePosts = listPosts(DONE_DIR);
	markDuplicates(posts, donePosts);
	const cards = prepareCards(posts, now);
	posts.forEach((post) => inspect(post, now));
	queueNoteNotices(posts, added, now);

	const before = new Map(posts.map((post) => [post, JSON.stringify(post.status)]));
	plan(posts, donePosts, now, config);
	posts.filter((post) => JSON.stringify(post.status) !== before.get(post)).forEach(savePlan);
	queueReviewNotices(posts, now);
	const finish = (extra) => {
		// 試跑時每小時都會重轉同一批照片，所以只在手動執行時轉檔
		if (config.dryRun && !isManual) {
			return { notes, convert: null, ...extra };
		}
		try {
			return { notes, cards, convert: prepareConvert(posts, now), ...extra };
		} catch (error) {
			notes.push(`無法準備轉檔：${error.message}`);
			return { notes, cards, convert: null, ...extra };
		}
	};

	const isDayUsed = (date) => [...posts, ...donePosts].some((post) => post.status.publishedOn === date && isStarted(post));
	const listDue = () => posts
		.filter((post) => !isStarted(post) && classify(post, now).ready && isDue(post, now, config))
		.sort((a, b) => compareDue(a, b, today));
	if (isDayUsed(today)) {
		postpone(listDue(), now, config);
	}
	// 補發另一個平台不算新的一篇，沒有新貼文要發時才處理
	// 但今天結束前就會過期的補發要先處理（新貼文晚一次檢查再發，不會錯過），不依賴檢查間隔的設定
	const retries = posts
		.filter((item) => isStarted(item) && classify(item, now).ready)
		.sort((a, b) => (deadlineOf(a) < deadlineOf(b) ? -1 : 1));
	const isUrgent = retries.length && deadlineOf(retries[0]) < toTime(addDays(today, 1));
	// 讀不到 Discord 時無法確認使用者有沒有撤回通過，所以不發新貼文；補發另一個平台不受影響
	// 論壇貼文的新訊息沒讀完的那幾篇也不發（可能漏掉換文案），其他篇不受影響
	const newPost = isDayUsed(today) || isReserved(posts, now, config) || !isDiscordRead
		? undefined
		: listDue().find((item) => !unread.has(threadOf(item)));
	const post = isUrgent ? retries[0] : newPost || retries[0];
	if (!isDiscordRead && !post && listDue().length) {
		notes.push('Discord 讀取失敗，暫停發布新貼文，下次檢查再試');
	}

	if (!post) {
		notes.push('目前沒有已通過且到期的貼文');
		return finish();
	}
	if (config.dryRun) {
		notes.push(`【試跑】現在會發布「${post.name}」`);
		return finish({ preview: { 照片: post.photos, 文案: post.caption } });
	}
	const attempts = post.status.attempts;
	await publish(config, post);
	const result = classify(post, now);
	notes.push(`「${post.name}」${post.isNotConfirmed ? '發布前確認 Discord 時沒有通過（已撤回、上傳期間有新訊息或讀不到 Discord），這次不發布' : `${result.label}${result.note ? `：${result.note}` : ''}`}`);
	if (post.status.attempts !== attempts) {
		queueResultNotice(post, result);
	}
	// 上傳可能跨過午夜，重新取得時間
	const finishedAt = Date.now();
	if (isDayUsed(toDate(finishedAt))) {
		postpone(listDue(), finishedAt, config);
	}
	notes.push(...moveFinished(now));
	return finish();
}

// 轉檔後重新讀取素材和狀態，避免沿用轉檔前的舊資料
function runSubmit(config, now, convert, profiles, drawn) {
	const { converted, notes } = collectConverted(convert, profiles, now);
	drawn.forEach((result, dir) => converted.set(dir, result)); // 剛畫好的圖卡不用轉檔，直接送審
	const posts = listPosts(ROOT);
	const donePosts = listPosts(DONE_DIR);
	markDuplicates(posts, donePosts);
	posts.forEach((post) => inspect(post, now));

	const before = new Map(posts.map((post) => [post, JSON.stringify(post.status)]));
	const missing = plan(posts, donePosts, now, config, converted);
	posts.filter((post) => JSON.stringify(post.status) !== before.get(post)).forEach(savePlan);
	logSaveFailures(posts, converted, now);
	queueReviewNotices(posts, now);
	queueStockNotice(missing);

	if (config.dryRun) {
		for (const post of posts) {
			if (post.result) {
				post.copyNote = '試跑：照片轉檔成功，正式模式才會建立送審副本';
			} else if (!isManual) {
				post.copyNote = '試跑時只有手動執行才會轉檔';
			}
		}
	}
	const waiting = posts.filter((post) => classify(post, now).label === '待審核');
	if (waiting.length) {
		notes.push(`待審核：${waiting.map((post) => `「${post.name}」`).join('、')}`);
	}
	return { notes, posts, donePosts, missing };
}

function describeReview(post) {
	const { review } = post.status;
	if (!review) {
		return '未送審';
	}
	if (isFinished(post) || isApproved(post)) {
		return `已通過（第 ${review.version} 版）`;
	}
	if (isAbandoned(post)) {
		return `已放棄（第 ${review.version} 版）`;
	}
	const discord = post.status.discord;
	const decisions = { skip: '，這次不發（⏭️）', reject: '，已放棄（❌）', conflict: '，圖示衝突，請只留一個', hold: '，讀不到你的回覆，暫停', code: '，文案有 Discord 代碼，請用「全文：」重貼' };
	let extra = '';
	if (discord && discord.failedVersion === review.version) {
		extra = `，Discord 送審訊息失敗：${discord.error}`;
	} else if (discord && discord.version === review.version) {
		extra = decisions[discord.decision] || '';
	}
	return post.unchanged ? `待審核（第 ${review.version} 版${extra}）` : '需重新送審';
}

function buildOverview({ posts, donePosts, missing }, now) {
	const rows = [...posts, ...donePosts].map((post) => {
		const result = classify(post, now);
		const { fb, ig, schedule } = post.status;
		return {
			資料夾名稱: post.name,
			預定日期: (schedule && schedule.date) || '',
			狀態: result.label,
			審核狀態: describeReview(post),
			說明: result.note,
			文案: post.caption,
			照片數: post.photos.length,
			發布時間: ig.state === 'done' ? ig.at : fb.state === 'done' ? fb.at : '',
			FB連結: fb.link || '',
			IG連結: ig.link || '',
		};
	});
	for (const date of missing) {
		rows.push({
			資料夾名稱: '（缺素材）',
			預定日期: date,
			狀態: '缺素材',
			審核狀態: '',
			說明: '這一週還沒有貼文',
			文案: '',
			照片數: 0,
			發布時間: '',
			FB連結: '',
			IG連結: '',
		});
	}
	const discordProblem = describeDiscordProblem();
	if (discordProblem) {
		rows.push({
			資料夾名稱: '（Discord）',
			預定日期: '',
			狀態: 'Discord 有問題',
			審核狀態: '',
			說明: discordProblem,
			文案: '',
			照片數: 0,
			發布時間: '',
			FB連結: '',
			IG連結: '',
		});
	}
	// 未發布的依預定日期排在前面，沒有日期的在後，已發布的排最後
	const keyOf = (row) => `${row.狀態 === '已發布' ? 1 : 0}${row.預定日期 || '9999'}`;
	rows.sort((a, b) => (keyOf(a) === keyOf(b)
		? a.資料夾名稱.localeCompare(b.資料夾名稱, 'zh-Hant', { numeric: true })
		: keyOf(a) < keyOf(b) ? -1 : 1));
	return rows.length ? rows : [{ 資料夾名稱: '（目前沒有素材）' }];
}

// 鎖的內容是「時間 編號」，只刪除自己的鎖
const LOCK_OWNER = Math.random().toString(36).slice(2, 10);

function acquireLock(now) {
	try {
		if (fs.existsSync(LOCK_FILE)) {
			const lockedAt = parseInt(readText(LOCK_FILE), 10) || fs.statSync(LOCK_FILE).mtimeMs;
			if (now - lockedAt > LOCK_EXPIRE) {
				fs.unlinkSync(LOCK_FILE);
			}
		}
	} catch (error) {
		if (error.code === 'ENOENT') {
			return false; // 鎖剛好被別的執行刪除，稍後再試
		}
		throw error;
	}
	try {
		fs.writeFileSync(LOCK_FILE, `${now} ${LOCK_OWNER}`, { flag: 'wx' });
		return true;
	} catch (error) {
		if (error.code === 'EEXIST') {
			return false;
		}
		throw error;
	}
}

function releaseLock() {
	try {
		if (readText(LOCK_FILE).split(' ')[1] === LOCK_OWNER) {
			fs.unlinkSync(LOCK_FILE);
		}
	} catch (error) {
		// 鎖已經不在（例如被當成過期回收），不用處理
	}
}

// .env 設定錯誤：在 Discord 提醒頻道通知一次（同樣的錯誤不重複通知），然後停下，不照錯的設定執行
// 試跑模式不連線 Discord；Discord 本身的設定不完整時也無法通知，只能在 n8n 的執行紀錄看到
async function notifyConfigError(error) {
	const token = readEnv('DISCORD_BOT_TOKEN');
	const channel = readEnv('DISCORD_CHANNEL_ID');
	if (['', 'true'].includes(readEnv('DRY_RUN').toLowerCase()) || !token || !/^\d{15,25}$/.test(channel) || !fs.existsSync(ROOT)) {
		return;
	}
	try {
		if (fs.existsSync(CONFIG_ERROR_FILE) && readText(CONFIG_ERROR_FILE) === error.message) {
			return;
		}
		fs.writeFileSync(CONFIG_ERROR_FILE, error.message);
		const text = `⚠️ .env 的設定有錯，系統已停止（不讀取審核、不發布）：${error.message}\n改好後執行 docker compose up -d --force-recreate 才會生效。`;
		const user = readEnv('DISCORD_USER_ID');
		const mention = /^\d{15,25}$/.test(user) ? user : '';
		try {
			await discordRequest({ discord: { token } }, 'POST', `channels/${channel}/messages`, {
				json: { content: `${mention ? `<@${mention}> ` : ''}${layoutText(text)}`.slice(0, 2000), allowed_mentions: { users: mention ? [mention] : [] } },
			});
		} catch (sendError) {
			fs.unlinkSync(CONFIG_ERROR_FILE); // 沒送出去，下次再試
		}
	} catch (fileError) {
		// 通知失敗不影響停下來的結果
	}
}

function clearConfigError() {
	try {
		if (fs.existsSync(CONFIG_ERROR_FILE)) {
			fs.unlinkSync(CONFIG_ERROR_FILE);
		}
	} catch (error) {
		// 刪不掉只會讓同樣的錯誤下次不再通知
	}
}

// ---------- 開始執行 ----------
const RUN_STARTED = Date.now(); // 整個 Code 節點開始的時間，找圖卡題材時用來避免逾時
let config;
try {
	config = readConfig();
} catch (error) {
	await notifyConfigError(error);
	throw error;
}
clearConfigError();
STABLE_TIME = config.waitMinutes * MINUTE;
MAX_ATTEMPTS = config.maxAttempts;
BATCH_DAY = config.planAheadDay;
MAX_REWRITES = config.maxRewrites;
let now = Date.now();
if (!fs.existsSync(ROOT)) {
	throw new Error('找不到 materials 資料夾，請確認 docker-compose.yml 的掛載設定');
}
const isManual = $execution.mode === 'test';
// 「讀取 Discord 回應」：每 5 分鐘讀取圖示和回覆、貼出送審訊息和通知，不發布
if (STEP === 'discord') {
	if (config.dryRun || config.discord.state === 'off') {
		const reason = config.dryRun ? '試跑模式不連線 Discord（手動執行流程時會測試連線）' : '沒有設定 Discord，審核只看 status.json';
		return [{ json: { 結果: [reason] } }];
	}
	if (!acquireLock(now)) {
		return [{ json: { 結果: ['另一次檢查正在執行，本次略過'] } }];
	}
	try {
		loadProject();
		const { notes } = await syncDiscord(config, now, 'full');
		return [{ json: { 結果: notes.length ? notes : ['Discord 讀取完成'] } }];
	} finally {
		releaseLock();
	}
}
const isSubmit = STEP === 'submit';
const previous = isSubmit ? $('檢查並發布').first().json : {};
if (previous.skipped) {
	return [{ json: { 結果: previous.結果, updateOverview: false, rows: [] } }];
}
// 遇到 Discord 正在讀取時稍等，避免整點的發布被略過、轉好的照片被當成中斷；上鎖本身仍沒有 await
let isLocked = acquireLock(now);
for (let count = 0; !isLocked && count < LOCK_WAIT_TRIES; count++) {
	await wait(5000);
	now = Date.now();
	isLocked = acquireLock(now);
}
if (!isLocked) {
	const notes = [...(previous.結果 || []), '另一次檢查正在執行，本次略過'];
	return [{ json: { 結果: notes, skipped: true, updateOverview: false, rows: [] } }];
}
try {
	const mode = config.dryRun ? '試跑' : '正式發布';
	if (!isSubmit) {
		const { notes, preview, convert, cards } = await run(config, now);
		// 發布做完才找圖卡題材，出錯也不影響發布
		try {
			notes.push(...await refillEvergreen(now));
		} catch (error) {
			notes.push(`找圖卡題材時出錯：${error.message}`);
		}
		return [{ json: { 模式: mode, 結果: notes, 預覽: preview || null, convert, cards } }];
	}
	// 沒有照片要轉檔時，輸入的是「檢查並發布」的結果，不會有 profile
	const profiles = new Map($input.all()
		.filter(({ json }) => json.output && json.profile)
		.map(({ json }) => [json.output, Buffer.from(json.profile, 'base64')]));
	const drawn = finishCards(previous.cards);
	const result = runSubmit(config, now, previous.convert, profiles, drawn);
	const rows = buildOverview(result, now);
	const snapshot = JSON.stringify(rows);
	const isSame = fs.existsSync(OVERVIEW_FILE) && fs.existsSync(CACHE_FILE) && readText(CACHE_FILE) === snapshot;
	return [{
		json: {
			模式: mode,
			本週: mondayOf(toDate(now)),
			結果: [...previous.結果, ...result.notes],
			預覽: previous.預覽,
			updateOverview: !isSame,
			rows,
		},
	}];
} finally {
	releaseLock();
	for (const batch of isSubmit ? [previous.convert, previous.cards].filter(Boolean) : []) {
		try {
			removeCopy(batch.dir);
		} catch (error) {
			// 刪不掉的暫存檔，一小時後的檢查會再清一次
		}
	}
}
