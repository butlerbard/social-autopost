// ---------- 圖卡題材：Tavily 搜尋 + Gemini 整理（dev/build.js 會把這段放進 main.js 的「開始執行」之前） ----------
// _主題圖卡 的題材少於 EVERGREEN_LOW 時，依「題材設定.txt」的主題和關鍵字搜尋，請 Gemini 從搜尋結果挑題材
// 主題、關鍵字、限定網站都由使用者在設定檔自訂，程式不寫死任何主題
// 出處只能是這次的搜尋結果：Gemini 回覆搜尋結果的編號，網址由程式填入，不會出現編造的網址
// 在「檢查並發布」做完發布之後才執行，出錯不影響發布

const EVERGREEN_NAME = '_主題圖卡'; // 開頭是 _，不會被排程
const EVERGREEN_DIR = path.join(ROOT, EVERGREEN_NAME);
const EVERGREEN_SETTINGS = path.join(EVERGREEN_DIR, '題材設定.txt');
const EVERGREEN_FILE = path.join(ROOT, '.evergreen.json'); // 下次找題材的時間、輪到哪個主題、用過的網址
const MAX_SEARCHES = 6; // 每次最多搜尋幾次（Tavily 一次 1 點，免費版每月 1,000 點）
const SEARCHES_PER_THEME = 2; // 每個主題每次用幾行關鍵字
const TOPICS_PER_THEME = 2; // 每個主題每次最多新增幾個題材
const MAX_RESULTS = 8; // 每次搜尋取幾筆結果
const MAX_USED_URLS = 3000;
const EVERGREEN_TIME_LIMIT = 4 * MINUTE; // 找題材最多花幾分鐘，避免拖到整個流程逾時
const SETTING_LABELS = ['限定網站', '主題', '顏色', '關鍵字'];

const SETTINGS_TEMPLATE = [
	'# ===== 圖卡題材的搜尋設定 =====',
	'# 程式依這個檔案上網找題材。改完存檔即可，下次找題材時生效，不用重新啟動。',
	'# 「#」開頭的行是說明，程式不讀；空白行也不讀。',
	'#',
	'# 寫法：',
	'#   限定網站：只搜這些網站，用「、」分開。寫 gov.tw 代表所有政府網站，edu.tw 代表所有學校網站。',
	'#             整個檔案只寫一行。',
	'#   主題：    開始一個新主題，後面寫主題名稱。主題數量不限。',
	'#   顏色：    這個主題的圖卡底色（#開頭的 6 碼色碼）。可以不寫，不寫用預設色。',
	'#   關鍵字：  一組搜尋關鍵字，詞和詞之間空一格。每個主題至少 1 行，要幾行都可以，',
	'#             每一行是一次搜尋（一次搜尋用掉 1 點 Tavily 額度）。',
	'#   關鍵字和顏色屬於上面最近的那個「主題：」。',
	'#',
	'# 例：要新增主題，就在最後加一段「主題：」，下面寫幾行「關鍵字：」。',
	'#     不要某個主題，就把那一段整段刪掉。',
	'',
	'限定網站：gov.tw、edu.tw',
	'',
	'主題：生態與自然',
	'顏色：#2f5d50',
	'關鍵字：霧峰 北溝 生態',
	'關鍵字：桐林 九九峰 動物 植物',
	'',
	'主題：歷史與文化',
	'顏色：#7a4b2a',
	'關鍵字：霧峰 北溝 故宮 文物',
	'關鍵字：桐林 吉峰 甲寅 地名由來',
	'',
	'主題：農業與產業',
	'顏色：#3b5b7a',
	'關鍵字：霧峰 桐林 農業 特產',
	'',
	'主題：銀髮生活',
	'顏色：#8a5a83',
	'關鍵字：霧峰 社區照顧關懷據點 長輩',
	'關鍵字：台中 銀髮 健康促進 活動',
	'關鍵字：長者 防跌 健康 衛教',
	'',
].join('\r\n');

const RESEARCH_RULES = [
	'你幫朝陽科技大學 USR 計畫「北溝復麗—文化、生態共融村」（台中市霧峰區北溝地區：桐林、吉峰、甲寅）的粉絲專頁，從搜尋結果挑出可以介紹給一般民眾、不受時間限制的題材。',
	'規則：',
	'- 只能根據提供的搜尋結果，不可加入搜尋結果沒有的事實、數字、年代或人名。',
	'- 挑和指定的題材類別有關、介紹給一般民眾會有興趣的主題，和霧峰、北溝一帶有關的優先。',
	'- 不要用：土地或房產買賣、標售、招標、災害或事故報告、新聞事件、活動公告、徵才、論文的謝誌或目錄、內容太少看不出重點的網頁。',
	'- 不要寫會隨時間改變的內容：產量、排名、占比、人口、價格、補助、營業或開放時間、現任人員、「目前」「最近」的狀況。寫明年份的歷史事實可以寫，年份要一起寫出來。去掉這些後重點不足 2 句的題材就不要選。',
	'- 適合程度差不多時，優先選日期較新的搜尋結果；日期不明的也可以選，但不要自己推測日期。',
	'- 每個題材的重點寫 2～4 句完整的句子，使用繁體中文（台灣用語），不要整段照抄，但專有名詞、數字和關鍵用詞照原文（例如原文寫「研究出版」，不要改成「編輯出版」）。',
	'- 每個題材的重點只能用那個題材列出的搜尋結果（sources）的內容，不要混用其他筆搜尋結果的內容或用詞。',
	'- 不要加入搜尋結果沒有寫的形容詞、背景知識、地點或因果關係，即使你知道是對的也不要加。原文有「可謂」「約」這類保留的語氣也要保留。',
	'- 不寫一般民眾的姓名、電話等個資（歷史人物可以）。',
	'- 每個題材註明用了哪幾筆搜尋結果（編號），重點裡的每一件事都要能在那幾筆找到。',
	'- 不要和「已經有的題材」重複。沒有適合的題材就回覆空的 topics。',
	'- 只回覆指定格式的 JSON，不要加其他文字。',
].join('\n');

// ---------- 設定檔 ----------
// 回傳 { domains, themes: [{ name, color, keywords }] }；寫錯時丟出錯誤，訊息寫第幾行，不猜
function parseSettings(text) {
	if (text.includes('\uFFFD')) {
		throw new Error('不是 UTF-8 編碼，請用記事本另存成 UTF-8');
	}
	const pattern = new RegExp(`^(${SETTING_LABELS.join('|')})\\s*[：:]\\s*(.*)$`);
	let domains = null;
	const themes = [];
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index].replace(/\u3000/g, ' ').trim();
		const at = `第 ${index + 1} 行`;
		if (!line || line.startsWith('#') || line.startsWith('＃')) {
			continue;
		}
		const match = pattern.exec(line);
		if (!match) {
			const shown = line.length > 20 ? `${line.slice(0, 20)}…` : line;
			throw new Error(`${at}看不懂：「${shown}」。每行開頭要是「限定網站：」「主題：」「顏色：」或「關鍵字：」，說明要用 # 開頭`);
		}
		const [, label, value] = match;
		const theme = themes[themes.length - 1];
		if (label === '限定網站') {
			if (domains) {
				throw new Error(`${at}又寫了一次「限定網站：」，整個檔案只能寫一行`);
			}
			domains = value.split(/[、,，\s]+/).filter(Boolean).map((item) => item.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase());
			const wrong = domains.find((item) => !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(item));
			if (domains.length > 300) {
				throw new Error(`${at}的「限定網站：」最多 300 個（Tavily 的上限）`);
			}
			if (!domains.length || wrong) {
				throw new Error(`${at}的「限定網站：」${wrong ? `「${wrong}」不是網站名稱` : '是空的'}，請寫例如 gov.tw、edu.tw`);
			}
		} else if (label === '主題') {
			if (!value) {
				throw new Error(`${at}的「主題：」後面沒有寫主題名稱`);
			}
			if (themes.some((item) => item.name === value)) {
				throw new Error(`${at}的主題「${value}」重複了，同一個主題請寫在同一段`);
			}
			themes.push({ name: value, color: '', keywords: [], line: index + 1 });
		} else if (!theme) {
			throw new Error(`${at}的「${label}：」上面沒有「主題：」，不知道屬於哪個主題`);
		} else if (label === '顏色') {
			if (theme.color) {
				throw new Error(`${at}：主題「${theme.name}」寫了兩個「顏色：」，只能有一個`);
			}
			if (value && !/^#[0-9a-f]{6}$/i.test(value)) {
				throw new Error(`${at}的顏色「${value}」格式不對，要是 # 開頭的 6 碼色碼，例如 #2f5d50`);
			}
			theme.color = value.toLowerCase();
		} else {
			const keyword = value.replace(/\s+/g, ' ');
			if (!keyword) {
				throw new Error(`${at}的「關鍵字：」後面是空的`);
			}
			theme.keywords.push(keyword);
		}
	}
	if (!domains) {
		throw new Error('缺少「限定網站：」那一行，請寫例如「限定網站：gov.tw、edu.tw」');
	}
	if (!themes.length) {
		throw new Error('沒有任何「主題：」，請至少寫一個主題和它的「關鍵字：」');
	}
	const empty = themes.find((item) => !item.keywords.length);
	if (empty) {
		throw new Error(`第 ${empty.line} 行的主題「${empty.name}」下面沒有「關鍵字：」，每個主題至少要有 1 行`);
	}
	return { domains, themes: themes.map(({ name, color, keywords }) => ({ name, color, keywords })) };
}

// 設定檔不存在時放入有說明和建議內容的範本；已有的不覆蓋
function ensureSettings() {
	if (fs.existsSync(EVERGREEN_SETTINGS)) {
		return [];
	}
	fs.mkdirSync(EVERGREEN_DIR, { recursive: true });
	fs.writeFileSync(EVERGREEN_SETTINGS, SETTINGS_TEMPLATE, { flag: 'wx' });
	return [`已建立「${EVERGREEN_NAME}\\題材設定.txt」，可以打開修改主題和關鍵字`];
}

// ---------- 狀態 ----------
// 紀錄檔壞掉時當成第一次；用過的網址和題材名稱另外從現有題材的 note.txt 補回來
function readEvergreenState(state = readJson(EVERGREEN_FILE, {})) {
	const valid = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
	const strings = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === 'string') : []);
	return {
		...(valid.fill !== undefined ? { fill: valid.fill } : {}),
		nextSearchAt: Number.isFinite(valid.nextSearchAt) ? valid.nextSearchAt : 0,
		theme: typeof valid.theme === 'string' ? valid.theme : '',
		cursors: valid.cursors && typeof valid.cursors === 'object' && !Array.isArray(valid.cursors) ? valid.cursors : {},
		failures: Number.isInteger(valid.failures) ? valid.failures : 0,
		used: strings(valid.used), // 用過的網址
		titles: strings(valid.titles), // 找過的題材名稱，題材被移走後也不再找同名的
	};
}

function saveEvergreenState(state) {
	writeFileSafely(EVERGREEN_FILE, JSON.stringify({ ...state, used: state.used.slice(-MAX_USED_URLS), titles: state.titles.slice(-MAX_USED_URLS) }, null, '\t'));
}

// 已有的題材：_主題圖卡 裡有 note.txt 的資料夾（寫到一半的 note.txt.tmp 不算）
function storedTopics() {
	if (!fs.existsSync(EVERGREEN_DIR)) {
		return [];
	}
	return fs.readdirSync(EVERGREEN_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(EVERGREEN_DIR, entry.name, 'note.txt')))
		.map((entry) => entry.name);
}

function listTopics() {
	return [
		...storedTopics().map((name) => ({ name, dir: path.join(EVERGREEN_DIR, name) })),
		...listPosts(ROOT).filter((post) => post.status.evergreen),
	];
}

// 每個題材的名稱（note.txt 的「主題：」，讀不到就用資料夾名稱）和出處網址
function readTopicNotes() {
	return listTopics().map(({ name, dir }) => {
		try {
			const text = readText(path.join(dir, 'note.txt'));
			const title = /^主題[：:](.*)$/m.exec(text);
			const sources = [...text.matchAll(/^#\s*出處[：:]\s*(\S+)/gm)].map((match) => match[1]);
			return { title: title && title[1].trim() ? title[1].trim() : name, sources };
		} catch (error) {
			return { title: name, sources: [] };
		}
	});
}

// 比對網址用的代號：忽略大小寫的網域、#後面的部分、參數的順序，以及不影響內容的參數
// （utm_ 開頭、fbclid，和政府網站選單用的 sms），同一篇文章只算一次。Code 節點沒有 URL，所以自己拆
const IGNORED_PARAMS = /^(utm_.*|fbclid|gclid|sms)$/i;
function urlKey(url) {
	const [withoutHash] = String(url).split('#');
	const [base, query = ''] = withoutHash.split('?');
	const match = /^(https?):\/\/([^/]+)(.*)$/i.exec(base);
	const head = match ? `${match[1].toLowerCase()}://${match[2].toLowerCase()}${match[3] || '/'}` : base;
	const params = query.split('&').filter((pair) => pair && !IGNORED_PARAMS.test(pair.split('=')[0])).sort();
	return params.length ? `${head}?${params.join('&')}` : head;
}

// ---------- 呼叫 Tavily ----------
// Tavily 估計的發布或更新日期（YYYY-MM-DD）；很多政府網頁查不到，查不到或看不懂時是空白
function articleDate(value) {
	const time = typeof value === 'string' ? Date.parse(value) : NaN;
	return Number.isFinite(time) ? toDate(time) : '';
}

function tavilySearch(query, domains) {
	const body = Buffer.from(JSON.stringify({
		query,
		search_depth: 'basic',
		max_results: MAX_RESULTS,
		include_domains: domains,
		topic: 'general',
		country: 'taiwan',
		include_published_date: true,
	}), 'utf8');
	return new Promise((resolve, reject) => {
		const fail = (message, extra = {}) => reject(Object.assign(new Error(message), extra));
		const request = https.request({
			hostname: 'api.tavily.com',
			path: '/search',
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Authorization: `Bearer ${config.evergreen.key}` },
			timeout: 30 * 1000,
		}, (response) => {
			const received = [];
			response.on('data', (chunk) => received.push(chunk));
			response.on('error', (error) => fail(`Tavily 連線中斷：${error.message}`, { isTemporary: true }));
			response.on('end', () => {
				const status = response.statusCode;
				let data = null;
				try {
					data = JSON.parse(Buffer.concat(received).toString('utf8'));
				} catch (error) {
					// 下面依狀態碼處理
				}
				if (status === 401 || status === 403) {
					fail('Tavily 金鑰無效，請確認 .env 的 TAVILY_API_KEY（tvly- 開頭），改好後執行 docker compose up -d --force-recreate', { isConfig: true });
				} else if (status === 432 || status === 433) {
					fail('Tavily 這個月的免費額度用完了，下個月 1 號會恢復', { isQuota: true });
				} else if (status === 400 || status === 422) {
					fail(`Tavily 拒絕這次搜尋（HTTP ${status}），請檢查題材設定.txt 的「限定網站」和關鍵字`, { isConfig: true });
				} else if (status === 429 || status >= 500) {
					fail(`Tavily 暫時無法使用（HTTP ${status}）`, { isTemporary: true });
				} else if (status >= 300 || !data || !Array.isArray(data.results)) {
					fail(`Tavily 回應錯誤（HTTP ${status}）`, { isTemporary: true });
				} else {
					resolve(data.results
						.filter((item) => item && typeof item.url === 'string' && /^https?:\/\//.test(item.url))
						.map((item) => ({
							url: item.url,
							date: articleDate(item.published_date),
							title: typeof item.title === 'string' ? item.title.trim() : '',
							content: typeof item.content === 'string' ? item.content.replace(/\s+/g, ' ').trim() : '',
						}))
						.filter((item) => item.content));
				}
			});
		});
		request.on('timeout', () => request.destroy(new Error('連線逾時')));
		request.on('error', (error) => fail(`Tavily 連線失敗：${error.message}`, { isTemporary: true }));
		request.end(body);
	});
}

// ---------- 請 Gemini 挑題材 ----------
function researchPrompt(theme, results, existing) {
	return [
		`題材類別：${theme.name}`,
		`已經有的題材（不要重複）：${existing.length ? existing.slice(-100).join('、') : '（還沒有）'}`,
		`最多挑 ${TOPICS_PER_THEME} 個題材，不同題材不要用同一筆搜尋結果。`,
		'',
		'搜尋結果：',
		...results.map((item, index) => `[${index + 1}] 標題：${item.title}\n日期：${item.date || '不明'}\n網址：${item.url}\n內容：${item.content.slice(0, 800)}`),
		'',
		'回覆格式：{"topics":[{"title":"題材名稱（20 字以內）","points":["第一句重點","第二句重點"],"sources":[搜尋結果編號]}]}',
		'points 的每一個是一句完整的句子，2～4 句。',
	].join('\n');
}

const normalizeTitle = (text) => text.replace(/[\s「」『』（）()《》〈〉、，。,.!?！？:：-]/g, '');

// 只收格式正確、出處編號在這次搜尋結果裡的題材；同名或和其他題材用了同一個網頁的不收
function pickTopics(reply, results, existing) {
	const seen = new Set(existing.map(normalizeTitle));
	const taken = new Set();
	const topics = [];
	for (const item of Array.isArray(reply.topics) ? reply.topics : []) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim() : '';
		const points = Array.isArray(item.points)
			? item.points.filter((point) => typeof point === 'string' && point.trim()).map((point) => point.replace(/\s+/g, ' ').trim())
			: [];
		const indexes = Array.isArray(item.sources) ? item.sources : [];
		const isInRange = indexes.length && indexes.every((index) => Number.isInteger(index) && index >= 1 && index <= results.length);
		if (!title || [...title].length > 30 || points.length < 2 || points.length > 4 || points.some((point) => point.length > 300) || !isInRange) {
			continue;
		}
		const sources = [...new Set(indexes)].map((index) => results[index - 1].url);
		const dates = Object.fromEntries(sources.map((url) => [url, results.find((result) => result.url === url).date]));
		if (seen.has(normalizeTitle(title)) || sources.some((url) => taken.has(url)) || topics.length >= TOPICS_PER_THEME) {
			continue;
		}
		seen.add(normalizeTitle(title));
		sources.forEach((url) => taken.add(url));
		topics.push({ title, points, sources, dates });
	}
	return topics;
}

// 資料夾名稱：「主題-題材名稱」。去掉 Windows 不允許的字元，截斷後再去掉結尾的句點和空白，
// 避開 CON、NUL 這類保留名稱；同名時加上（2）
function topicDirName(theme, title) {
	const cleaned = `${theme}-${title}`.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '').replace(/^[._\s]+/, '');
	let base = [...cleaned].slice(0, 60).join('').replace(/[.\s]+$/, '') || '題材';
	if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) {
		base = `題材-${base}`;
	}
	let name = base;
	for (let count = 2; fs.existsSync(path.join(EVERGREEN_DIR, name)); count++) {
		name = `${base}（${count}）`;
	}
	return name;
}

// note.txt 用一般素材的格式，之後補位時可以直接交給 AI 寫文案；出處寫成 # 開頭，AI 寫文案時不會讀到
// 每一句重點都加上「重點：」，避免句子剛好以「地點：」等項目名稱開頭時被當成其他項目
function topicNote(theme, topic, now) {
	return [
		`# 圖卡題材：程式依網路搜尋結果自動整理（${toDate(now)}），內容可能有誤，用到時會送審，請對照出處確認。`,
		`# 圖卡主題：${theme.name}`,
		...topic.sources.map((url) => `# 出處：${url} （文章日期：${topic.dates[url] || '不明'}）`),
		'',
		'類型：知識',
		`主題：${topic.title}`,
		...topic.points.map((point) => `重點：${point}`),
		'',
	].join('\r\n');
}

// 先寫暫存檔再改名，寫到一半失敗時不會留下不完整的 note.txt
function saveTopic(theme, topic, now) {
	const name = topicDirName(theme.name, topic.title);
	const dir = path.join(EVERGREEN_DIR, name);
	const file = path.join(dir, 'note.txt');
	fs.mkdirSync(dir);
	try {
		fs.writeFileSync(`${file}.tmp`, topicNote(theme, topic, now));
		fs.renameSync(`${file}.tmp`, file);
	} catch (error) {
		for (const cleanup of [() => fs.unlinkSync(`${file}.tmp`), () => fs.rmdirSync(dir)]) {
			try {
				cleanup();
			} catch (ignored) {
				// 清不掉的暫存檔不算題材，回報原本的錯誤
			}
		}
		throw error;
	}
	return name;
}

// ---------- 主流程 ----------
// 整個 Code 節點最多 15 分鐘（docker-compose.yml），發布可能已經用掉不少，超過 10 分鐘就不再開始新的呼叫
// 每次呼叫最長 90 秒（Gemini），所以最晚約 11.5 分鐘結束
const isOutOfTime = (started) => Date.now() - RUN_STARTED > 10 * MINUTE || Date.now() - started > EVERGREEN_TIME_LIMIT;

// 依主題輪流：每個主題搜尋 SEARCHES_PER_THEME 行關鍵字，結果交給 Gemini 挑題材
// 每做完一個主題就存一次進度；主題沒做完（搜尋失敗、Gemini 失敗、時間不夠）下次從同一個主題接著做
async function findTopics(settings, state, now, notes) {
	const started = Date.now();
	const { themes, domains } = settings;
	const topics = readTopicNotes();
	const used = new Set([...state.used, ...topics.flatMap((topic) => topic.sources)].map(urlKey));
	const titles = [...new Set([...state.titles, ...topics.map((topic) => topic.title)])];
	const added = [];
	const failed = [];
	let searches = 0;
	let stop = null;
	const first = Math.max(0, themes.findIndex((theme) => theme.name === state.theme));
	for (let step = 0; step < themes.length; step++) {
		const theme = themes[(first + step) % themes.length];
		const count = Math.min(SEARCHES_PER_THEME, theme.keywords.length);
		if (searches + count > MAX_SEARCHES || !canCallAi(now) || isOutOfTime(started)) {
			break;
		}
		const cursor = Number.isInteger(state.cursors[theme.name]) ? state.cursors[theme.name] : 0;
		const results = [];
		let done = 0;
		for (let i = 0; i < count && !stop && !isOutOfTime(started); i++) {
			searches += 1;
			try {
				for (const item of await tavilySearch(theme.keywords[(cursor + i) % theme.keywords.length], domains)) {
					if (!used.has(urlKey(item.url)) && !results.some((other) => urlKey(other.url) === urlKey(item.url))) {
						results.push(item);
					}
				}
				done += 1;
			} catch (error) {
				stop = error;
			}
		}
		// 關鍵字只往後移實際搜尋成功的行數，失敗的那行下次再搜
		state.cursors[theme.name] = (cursor + done) % theme.keywords.length;
		if (stop || done < count) {
			break;
		}
		if (results.length) {
			// 新的排前面，日期不明的排最後（同樣條件照搜尋的相關程度）
			results.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
			let reply;
			try {
				reply = await geminiRequest(researchPrompt(theme, results, titles), RESEARCH_RULES, 0.4);
			} catch (error) {
				blockAi(error, now);
				stop = Object.assign(error, { isAi: true });
				break;
			}
			for (const topic of pickTopics(reply, results, titles)) {
				try {
					const name = saveTopic(theme, topic, now);
					titles.push(topic.title);
					topic.sources.forEach((url) => used.add(urlKey(url)));
					added.push({ theme: theme.name, title: topic.title, name });
				} catch (error) {
					failed.push(`${topic.title}：${error.message}`);
				}
			}
		}
		state.theme = themes[(first + step + 1) % themes.length].name;
		state.used = [...used];
		state.titles = titles;
		try {
			saveEvergreenState(state);
		} catch (error) {
			stop = Object.assign(error, { isSave: true });
			break;
		}
	}
	state.used = [...used];
	state.titles = titles;
	return { added, failed, searches, stop };
}

// 每小時檢查時呼叫；回傳要寫進執行結果的說明
async function refillEvergreen(now) {
	const { key, low } = config.evergreen;
	if (config.dryRun || !key || low === 0) {
		return [];
	}
	if (!config.ai.on) {
		notify([{ key: 'evergreen:no-ai', text: '已填 .env 的 TAVILY_API_KEY，但沒有設定 Gemini（GEMINI_API_KEY、GEMINI_MODEL），無法整理圖卡題材' }]);
		return ['圖卡題材：沒有設定 Gemini，不找題材'];
	}
	forgetNotices('evergreen:no-ai');
	const notes = [...ensureSettings()];
	let settings;
	try {
		settings = parseSettings(readText(EVERGREEN_SETTINGS));
	} catch (error) {
		notify([{ key: `evergreen:settings:${error.message}`, text: `⚠️ ${EVERGREEN_NAME}\\題材設定.txt 有錯，暫停找圖卡題材：${error.message}` }]);
		return [...notes, `圖卡題材：題材設定.txt 有錯，暫停找題材（${error.message}）`];
	}
	// 改好後忘掉通知紀錄，之後再寫錯同樣的地方還會通知
	forgetNotices('evergreen:settings:');
	const have = storedTopics().length;
	if (have >= low) {
		return notes;
	}
	const state = readEvergreenState();
	if (now < state.nextSearchAt) {
		return [...notes, `圖卡題材剩 ${have} 個，${formatTime(state.nextSearchAt)} 後再找`];
	}
	if (!canCallAi(now)) {
		return [...notes, '圖卡題材：Gemini 目前暫停或這次的呼叫次數已用完，下次檢查再找'];
	}
	// 花點數之前先記下「隔天再找」，中途當掉或之後存檔失敗時，不會每小時重花點數
	state.nextSearchAt = now + DAY;
	try {
		saveEvergreenState(state);
	} catch (error) {
		notify([{ key: `evergreen:state:${toDate(now)}`, text: `⚠️ 圖卡題材的紀錄檔（materials\\.evergreen.json）無法存檔，暫停找題材：${error.message}` }]);
		return [...notes, `圖卡題材：紀錄檔無法存檔，不找題材（${error.message}）`];
	}
	const { added, failed, searches, stop } = await findTopics(settings, state, now, notes);
	// 正常找完隔一天再找；Tavily 或 Gemini 暫時無法使用（太忙、斷線）一小時後再試，連續 3 次就改成隔天
	// 時間不夠、一次都沒搜尋時一小時後再試；回覆看不懂、金鑰錯誤、額度用完、存檔失敗：隔天再試
	const isRetry = stop && stop.isTemporary;
	state.failures = isRetry ? state.failures + 1 : 0;
	state.nextSearchAt = now + ((isRetry && state.failures < 3) || (!stop && !searches) ? 60 * MINUTE : DAY);
	try {
		saveEvergreenState(state);
	} catch (error) {
		notes.push(`圖卡題材的紀錄存檔失敗：${error.message}`);
	}
	if (stop && (stop.isSave || (!stop.isAi && (stop.isConfig || stop.isQuota)))) {
		notify([{ key: `evergreen:stop:${stop.message}:${toDate(now)}`, text: `⚠️ 找圖卡題材失敗：${stop.message}` }]);
	}
	if (failed.length) {
		notify([{ key: `evergreen:save:${now}`, text: `⚠️ 圖卡題材存檔失敗（可能是硬碟空間或權限問題）：\n${failed.map((item) => `- ${item}`).join('\n')}` }]);
	}
	if (added.length) {
		notify([{
			key: `evergreen:added:${now}`,
			text: [
				`🌱 **新增了 ${added.length} 個圖卡題材**`,
				added.map((item) => `• ${item.theme}：${item.title}`).join('\n'),
				`內容由 AI 依搜尋到的網頁整理，用到時會送審，請對照出處確認。\n不要的題材，到 materials\\${EVERGREEN_NAME} 把資料夾移走即可。`,
			].join(DIVIDER),
		}]);
	} else if (!stop && !failed.length && searches) {
		notify([{ key: `evergreen:none:${toDate(now)}`, text: `🌱 這次沒有找到適合的圖卡題材，明天再找。一直找不到的話，可以修改 ${EVERGREEN_NAME}\\題材設定.txt 的關鍵字。` }]);
	}
	notes.push(`圖卡題材：搜尋 ${searches} 次，新增 ${added.length} 個${stop ? `，中途停止：${stop.message}` : ''}`);
	return notes;
}
