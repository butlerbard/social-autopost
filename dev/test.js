// 用模擬的 Meta 伺服器測試 workflows/publish.json，不會連線到 Meta，也不會發文
// 用法：node dev/test.js（全部）
//       node dev/test.js 2/6（分成 6 組，只跑第 2 組；各組互不影響，可以同時執行）
//       node dev/test.js 圖卡（只跑名稱包含「圖卡」的測試）
const vm = require('vm'),
	fs = require('fs'),
	path = require('path'),
	http = require('http'),
	os = require('os'),
	crypto = require('crypto'),
	assert = require('assert');
const WF = JSON.parse(fs.readFileSync(path.join(__dirname, '../workflows/publish.json'), 'utf8'));
// 與 docker-compose.yml 的 NODE_FUNCTION_ALLOW_BUILTIN 一致；http 只供模擬伺服器使用
const real = (name) => {
	assert(['fs', 'path', 'https', 'http'].includes(name), `n8n 不允許使用模組 ${name}`);
	return require(name);
};
const codeOf = (n) => WF.nodes.find((x) => x.name === n).parameters.jsCode;
const T = (s) => Date.parse(s + '+08:00');
let base,
	calls,
	rule,
	n = 0,
	clock,
	statusAtPublish,
	convertRule,
	onceBeforePublish;
const server = http.createServer((q, r) => {
	const b = [];
	q.on('data', (c) => b.push(c));
	q.on('end', () => {
		const body = Buffer.concat(b);
		if (q.url.startsWith('/api/v10/')) return discordHandle(q, body, r);
		if (q.url.startsWith('/v1beta/models/')) return geminiHandle(q, body, r);
		if (q.url === '/search') return tavilyHandle(q, body, r);
		const u = q.url.split('?')[0].replace(/^\/v\d+\.0\//, ''),
			key = `${q.method} ${u}`;
		calls.push({
			key,
			body: body.toString('latin1'),
			utf: body.toString('utf8'),
			auth: q.headers.authorization,
		});
		const o = rule && rule(key);
		if (o === 'drop') return q.socket.destroy();
		if (o) {
			r.statusCode = o[0];
			return r.end(JSON.stringify(o[1]));
		}
		let d = { id: `id${++n}` };
		if (q.method === 'GET')
			d = q.url.includes('images')
				? {
						images: [
							{ width: 1, source: 'small' },
							{ width: 9, source: 'https://cdn/' + u },
						],
					}
				: q.url.includes('status_code')
					? { status_code: 'FINISHED' }
					: { permalink_url: 'fblink', permalink: 'iglink' };
		r.end(JSON.stringify(d));
	});
});
const map = (p) => (typeof p === 'string' && p.startsWith('/files/materials') ? base + p.slice(16) : p);
async function runNode(node, env, extra) {
	const rfs = real('fs'),
		rhttp = real('http');
	const sfs = new Proxy(
		{},
		{
			get:
				(_, k) =>
				(...a) => {
					// 總覽以外唯一會再次讀取 status.json 的時機，就是發布前的最後核對
					if (onceBeforePublish && k === 'readFileSync' && /status\.json$/.test(a[0]) && ++statusReads === 2) {
						const change = onceBeforePublish;
						onceBeforePublish = null;
						change();
					}
					if (k === 'existsSync' && a[0].startsWith('/home/node/.fonts/')) return !extra.noFonts;
					if (extra.failRename && k === 'renameSync' && a[1].endsWith('/圖卡-2.jpg')) throw new Error('模擬換檔中斷');
					if (extra.interrupt) extra.interrupt(k, ...a);
					return rfs[k](...a.map(map));
				},
		},
	);
	const getBinaryDataBuffer = async (index) => Buffer.from(extra.$input.all()[index].binary.data.content);
	const ctx = vm.createContext({
		Buffer,
		setTimeout: (f) => setTimeout(f, 0),
		now: () => clock,
		getBinaryDataBuffer,
		$execution: { mode: 'test' },
		...extra,
		$env: { DRY_RUN: 'false', FB_PAGE_ID: 'PG', IG_USER_ID: 'IG', META_PAGE_TOKEN: 'TK', ...env },
		require: (m) =>
			m === 'fs'
				? sfs
				: m === 'path'
					? path.posix
					: m === 'https'
						? {
								request: (o, c) =>
									rhttp.request({ ...o, hostname: '127.0.0.1', port: server.address().port }, c),
							}
						: real(m),
	});
	const out = await vm.runInContext(
		`Object.getPrototypeOf = () => ({}); Date.now = now; (async function () {${codeOf(node)}\n}).call({ helpers: { getBinaryDataBuffer } })`,
		ctx,
	);
	return node === '計算白邊' ? out : JSON.parse(JSON.stringify(out));
}
// 依流程的順序執行，只有三個 n8n 內建方塊（讀檔、Edit Image、寫檔）用假的
async function exec(time, env = {}, node = '', extra = {}) {
	clock = T(time);
	statusReads = 0;
	if (node) return runNode(node, env, extra);
	const first = await runNode('檢查並發布', env, extra);
	const refs = { $: (name) => (assert.equal(name, '檢查並發布'), { first: () => first[0] }) };
	const input = (items) => ({ ...extra, ...refs, $input: { first: () => items[0], all: () => items } });
	let items = first;
	if (first[0].json.cards) {
		items = await runNode('列出圖卡', env, input(first));
		items.forEach(({ json }, i) => {
			if (i === 1 && extra.draw === 'missing') return;
			const data = jpg(i + 1, extra.draw === 'size' ? 800 : 1080, 1080);
			fs.writeFileSync(map(json.output), extra.draw === 'broken' ? data.subarray(0, -2) : data);
		});
		if (extra.afterDraw) extra.afterDraw();
	}
	if (first[0].json.convert) items = await fakeConvert(await runNode('列出照片', env, input(items)), env, input);
	const out = await runNode('完成送審', env, input(items));
	// 檔案時間改回過去，避免真實時鐘影響「5 分鐘沒有變動」的判斷
	for (const d of fs.readdirSync(base)) settle(d);
	return out;
}
async function fakeConvert(photos, env, input) {
	// convertRule 收到原檔內容，回傳 null 代表轉檔失敗，回傳 Buffer 代表轉出的內容
	const shrunk = photos.map(({ json }) => {
		const content = fs.readFileSync(map(json.input));
		const made = convertRule ? convertRule('縮小', content, json) : undefined;
		const type = json.input.split('.').pop();
		const result = made === undefined ? (type === 'heic' ? jpg(content[content.length - 1]) : content) : made;
		return result ? { json: { fileName: path.basename(json.input) }, binary: { data: { content: result } } } : { json: { error: 'x' } };
	});
	lastBorders = await runNode('計算白邊', env, input(shrunk));
	return lastBorders.map(({ json, binary }) => {
		const source = binary.data.content;
		const normal = jpg(seedOf(source), json.width, json.height);
		const made = convertRule ? convertRule('存檔', normal, json) : undefined;
		const result = made === undefined ? normal : made;
		if (!result) return { json: { error: 'x' } };
		fs.writeFileSync(map(json.output), result);
		return { json: { ...json, fileName: json.output } };
	});
}
let lastBorders;
let statusReads = 0;
const segment = (marker, content) => {
	const head = Buffer.from([0xff, marker, 0, 0]);
	head.writeUInt16BE(content.length + 2, 2);
	return Buffer.concat([head, content]);
};
// 最小的 JPG：seed 用來分辨是哪一張
function jpg(seed, width = 1000, height = 1000, { extra = [], components = 3 } = {}) {
	const frame = Buffer.alloc(6 + components * 3, 8);
	frame.writeUInt16BE(height, 1);
	frame.writeUInt16BE(width, 3);
	frame[5] = components;
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		segment(0xe0, Buffer.from('JFIF\0')),
		...extra,
		segment(0xc0, frame),
		segment(0xda, Buffer.alloc(4)),
		Buffer.from([seed, 0xff, 0xd9]),
	]);
}
function png(width, height) {
	const b = Buffer.alloc(40);
	b.write('\x89PNG\r\n\x1a\n', 'latin1');
	b.writeUInt32BE(width, 16);
	b.writeUInt32BE(height, 20);
	return b;
}
const heic = (seed, brand = 'heic') =>
	Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}\0\0\0\0mif1heic`, 'latin1'), Buffer.from([seed])]);
// PNG 沒有 seed，假的轉檔一律給 7
const seedOf = (content) => (content[0] === 0x89 ? 7 : content[content.length - 3]);
const uploaded = () =>
	calls.filter((c) => c.key === 'POST PG/photos').map((c) => {
		const body = Buffer.from(c.body, 'latin1');
		return body[body.lastIndexOf(Buffer.from([0xff, 0xd9])) - 1];
	});
const old = T('2026-12-19T10:00:00') / 1000;
function settle(name) {
	const d = path.join(base, name);
	if (!fs.statSync(d).isDirectory()) return;
	for (const f of fs.readdirSync(d)) fs.utimesSync(path.join(d, f), old, old);
	fs.utimesSync(d, old, old);
}
function put(name, { text = '測試文案 😀\n#標籤', photos = 1, files = {} } = {}) {
	const d = path.join(base, name);
	fs.mkdirSync(d, { recursive: true });
	if (text !== null) fs.writeFileSync(path.join(d, 'text.txt'), text);
	for (let i = 1; i <= photos; i++)
		fs.writeFileSync(path.join(d, `${i}.jpg`), jpg(i));
	for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c);
	settle(name);
}
// 不用 fs.rmSync、fs.cpSync，因為 Windows 版 Node 24 遇到中文路徑會當掉
function removeDir(dir) {
	for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, f.name);
		f.isDirectory() ? removeDir(p) : fs.unlinkSync(p);
	}
	fs.rmdirSync(dir);
}
function copyDir(from, to) {
	fs.mkdirSync(to);
	for (const f of fs.readdirSync(from, { withFileTypes: true })) {
		const [a, b] = [path.join(from, f.name), path.join(to, f.name)];
		f.isDirectory() ? copyDir(a, b) : fs.copyFileSync(a, b);
	}
}
// 修改素材後讓檔案時間變舊，代表已經過了 5 分鐘
function edit(name, f, content) {
	fs.writeFileSync(path.join(base, name, f), content);
	settle(name);
}
const st = (name, done) =>
	JSON.parse(fs.readFileSync(path.join(base, done ? '已發布' : '', name, 'status.json'), 'utf8'));
function setStatus(name, change) {
	const s = st(name);
	change(s);
	edit(name, 'status.json', JSON.stringify(s));
}
const approve = (...names) =>
	names.forEach((name) => setStatus(name, (s) => (s.review.approved = s.review.version)));
// 先執行一次讓素材送審，再通過審核
async function ready(names, time = '2026-12-21T09:30:00') {
	await exec(time);
	approve(...names);
}
const cnt = (k) => calls.filter((c) => c.key === k).length;
const row = (o, name) => o[0].json.rows.find((r) => r.資料夾名稱 === name);
const isDone = (name) => fs.existsSync(path.join(base, '已發布', name));
const note = (limit, type = '宣傳') => ({ 'note.txt': `# 說明\n類型（宣傳／成果／故事／知識）：${type}\n最晚發布時間（例如 2027-01-14 18:00）：${limit}\n` });
const FEED = 'POST PG/feed',
	PUB = 'POST IG/media_publish',
	MON = '2026-12-21T12:30:00';
// ---------- 模擬的 Discord 伺服器（提醒用的文字頻道 CH、審核用的論壇 FORUM） ----------
const BOT = '900000000000000001',
	USER = '900000000000000002',
	OTHER = '900000000000000003',
	CH = '900000000000000010',
	FORUM = '900000000000000020',
	GUILD = '900000000000000030';
const DENV = { DISCORD_BOT_TOKEN: 'DT', DISCORD_CHANNEL_ID: CH, DISCORD_FORUM_ID: FORUM, DISCORD_USER_ID: USER };
const TAGS = { 待審核: '900000000000000101', 已通過: '900000000000000102', 已發佈: '900000000000000103', 不發佈: '900000000000000104', 需要處理: '900000000000000105' };
const strip = (t) => t.replace(/\uFE0F/g, '');
const idCmp = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
let dc;
function resetDiscord() {
	dc = { msgs: new Map(), threads: new Map(), seq: 0, time: 0, calls: [], rule: null, tags: Object.entries(TAGS).map(([name, id]) => ({ id, name })) };
}
// 編號和真正的 Discord 一樣帶有時間，而且一定越來越大
function newId() {
	dc.time = Math.max(dc.time, clock || T('2026-12-01T00:00:00'));
	return String(((BigInt(dc.time) - 1420070400000n) << 22n) + BigInt(++dc.seq));
}
function newMsg(author, fields = {}) {
	const id = fields.id || newId();
	const m = { id, channel_id: CH, author: { id: author, username: author, bot: author === BOT }, content: '', type: 0, embeds: [], attachments: [], files: [], reactions: new Map(), ...fields };
	dc.msgs.set(id, m);
	return m;
}
// Discord 的 ⏭️ 名稱帶有 FE0F
function react(m, emoji, user = USER) {
	const key = strip(emoji);
	if (!m.reactions.has(key)) m.reactions.set(key, { name: key === '⏭' ? '⏭️' : emoji, users: new Set() });
	m.reactions.get(key).users.add(user);
}
const unreact = (m, emoji, user = USER) => m.reactions.get(strip(emoji)).users.delete(user);
// 有 ref 時在 ref 所在的論壇貼文直接輸入；沒有 ref 時在提醒頻道輸入
const say = (content, ref, user = USER) => newMsg(user, { content, channel_id: ref ? ref.channel_id : CH });
// 用 Discord 的「回覆」功能回覆某則訊息
const sayReply = (content, ref, user = USER) =>
	newMsg(user, { content, channel_id: ref.channel_id, type: 19, message_reference: { message_id: ref.id } });
const view = (m) => {
	const { reactions, files, ...rest } = m;
	return {
		...rest,
		reactions: [...reactions.values()]
			.filter((x) => x.users.size)
			.map((x) => ({ emoji: { id: null, name: x.name }, count: x.users.size, count_details: { normal: x.users.size, burst: 0 }, me: x.users.has(BOT) })),
	};
};
const threadView = (t) => ({ ...t, thread_metadata: { ...t.thread_metadata } });
function parsePost(q, body) {
	const type = q.headers['content-type'] || '';
	if (type.startsWith('application/json')) return { payload: JSON.parse(body.toString('utf8')), files: [] };
	const boundary = Buffer.from('--' + type.split('boundary=')[1]);
	const parts = [];
	for (let at = body.indexOf(boundary); at >= 0; ) {
		const next = body.indexOf(boundary, at + boundary.length);
		if (next < 0) break;
		parts.push(body.subarray(at + boundary.length + 2, next - 2));
		at = next;
	}
	let payload = {};
	const files = [];
	for (const part of parts) {
		const split = part.indexOf('\r\n\r\n');
		const head = part.subarray(0, split).toString('utf8');
		const content = part.subarray(split + 4);
		if (head.includes('name="payload_json"')) payload = JSON.parse(content.toString('utf8'));
		else files.push({ head, content });
	}
	return { payload, files };
}
function messageFields(payload, files) {
	const ref = payload.message_reference;
	return {
		content: payload.content || '',
		embeds: payload.embeds || [],
		attachments: (payload.attachments || []).map((a) => ({ id: String(a.id), filename: a.filename })),
		files: files.map((f) => f.content),
		mentionUsers: (payload.allowed_mentions || {}).users || [],
		...(ref ? { type: 19, message_reference: ref } : {}),
	};
}
function discordHandle(q, body, r) {
	const [p, qs] = q.url.slice('/api/v10/'.length).split('?');
	const params = new URLSearchParams(qs || '');
	const key = `${q.method} ${p}`;
	const parsed = q.method === 'POST' || q.method === 'PATCH' ? parsePost(q, body) : { payload: {}, files: [] };
	dc.calls.push({ key, method: q.method, auth: q.headers.authorization, ua: q.headers['user-agent'], multipart: /multipart/.test(q.headers['content-type']), payload: parsed.payload });
	const send = (code, data) => {
		r.statusCode = code;
		r.setHeader('content-type', 'application/json');
		r.end(data === undefined ? '' : JSON.stringify(data));
	};
	let o = dc.rule && dc.rule(key, q.method, p, dc.calls[dc.calls.length - 1]);
	if (o === 'drop') return q.socket.destroy();
	if (o && o !== 'dropAfter') return send(o[0], o[1]);
	const reply = o === 'dropAfter' ? () => q.socket.destroy() : send;
	if (q.headers.authorization !== 'Bot DT') return send(401, { message: '401: Unauthorized', code: 0 });
	if (p === 'users/@me') return reply(200, { id: BOT, username: '審核小幫手', bot: true });
	const seg = p.split('/');
	const unknown = () => send(404, { message: 'Unknown Channel', code: 10003 });
	if (seg[0] === 'guilds') {
		if (seg[1] !== GUILD) return send(404, { message: 'Unknown Guild', code: 10004 });
		if (seg[2] === 'channels') return reply(200, [{ id: '700000000000000001', name: 'USR', type: 4 }, { id: '700000000000000002', name: 'abc', type: 0 }]);
		return reply(200, { threads: [...dc.threads.values()].filter((t) => !t.thread_metadata.archived).map(threadView), members: [] });
	}
	if (seg[0] !== 'channels') return unknown();
	const cid = seg[1];
	const thread = dc.threads.get(cid);
	if (cid === FORUM) {
		if (seg.length === 2) return reply(200, { id: FORUM, name: '社群貼文審核', type: 15, guild_id: GUILD, available_tags: dc.tags });
		if (seg[2] === 'threads' && seg.length === 3 && q.method === 'POST') {
			const { payload, files } = parsed;
			if ((payload.message.content || '').length > 2000 || !payload.name || payload.name.length > 100) return send(400, { message: 'Invalid Form Body', code: 50035 });
			const id = newId();
			const t = { id, type: 11, name: payload.name, parent_id: FORUM, owner_id: BOT, guild_id: GUILD, applied_tags: payload.applied_tags || [], auto_archive_duration: payload.auto_archive_duration, thread_metadata: { archived: false, locked: false } };
			dc.threads.set(id, t);
			const m = newMsg(BOT, { id, channel_id: id, ...messageFields(payload.message, files) });
			return reply(201, { ...threadView(t), message: view(m) });
		}
		if (seg[2] === 'threads' && seg[3] === 'archived') {
			return reply(200, { threads: [...dc.threads.values()].filter((t) => t.thread_metadata.archived).map(threadView), has_more: false });
		}
		return unknown();
	}
	if (cid !== CH && !thread) return unknown();
	if (seg.length === 2 && q.method === 'GET') return reply(200, thread ? threadView(thread) : { id: CH, name: '社群貼文提醒', type: 0, guild_id: GUILD });
	if (seg.length === 2 && q.method === 'PATCH' && thread) {
		const { payload } = parsed;
		if (thread.thread_metadata.locked) return send(403, { message: 'Missing Access', code: 50001 });
		if (thread.thread_metadata.archived && payload.archived !== false && (payload.name || payload.applied_tags)) return send(400, { message: 'Thread is archived', code: 50083 });
		if (payload.name !== undefined) thread.name = payload.name;
		if (payload.applied_tags) thread.applied_tags = payload.applied_tags;
		if (payload.archived !== undefined) thread.thread_metadata.archived = payload.archived;
		return reply(200, threadView(thread));
	}
	const inChannel = (m) => m.channel_id === cid;
	if (seg.length === 3 && q.method === 'GET') {
		const limit = Number(params.get('limit') || 50);
		let list = [...dc.msgs.values()].filter(inChannel).sort((a, b) => idCmp(a.id, b.id));
		list = params.get('after') ? list.filter((m) => idCmp(m.id, params.get('after')) > 0).slice(0, limit) : list.slice(-limit);
		return reply(200, list.reverse().map(view));
	}
	if (seg.length === 3 && q.method === 'POST') {
		const { payload, files } = parsed;
		if ((payload.content || '').length > 2000) return send(400, { message: 'Invalid Form Body', code: 50035 });
		if (thread && thread.thread_metadata.locked) return send(403, { message: 'Missing Access', code: 50001 });
		// 在封存的論壇貼文裡傳訊息，會自動解除封存（2026-12-22 實測）
		if (thread) thread.thread_metadata.archived = false;
		const m = newMsg(BOT, { channel_id: cid, ...messageFields(payload, files) });
		return reply(200, view(m));
	}
	const m = dc.msgs.get(seg[3]);
	if (!m || !inChannel(m)) return send(404, { message: 'Unknown Message', code: 10008 });
	if (seg.length === 4) return reply(200, view(m));
	const emoji = decodeURIComponent(seg[5]);
	if (seg.length === 7 && q.method === 'PUT') {
		react(m, emoji, BOT);
		r.statusCode = 204;
		return o === 'dropAfter' ? q.socket.destroy() : r.end();
	}
	if (seg.length === 7 && q.method === 'DELETE') {
		const x = m.reactions.get(strip(emoji));
		if (x) x.users.delete(BOT);
		r.statusCode = 204;
		return r.end();
	}
	const x = m.reactions.get(strip(emoji));
	return reply(200, [...(x ? x.users : [])].map((id) => ({ id, username: id })));
}
const dsync = (time, env = {}, extra = {}) => exec(time, { ...DENV, ...env }, '讀取 Discord 回應', extra);
const dexec = (time, env = {}, extra = {}) => exec(time, { ...DENV, ...env }, '', extra);
const reviews = () => [...dc.msgs.values()].filter((m) => m.author.id === BOT && m.content.includes('📝 **送審｜'));
const review = (name) => reviews().filter((m) => m.content.includes(`版**\n**${name}**\n`)).pop();
const botTexts = () => [...dc.msgs.values()].filter((m) => m.author.id === BOT && !m.content.includes('📝 **送審｜')).map((m) => m.content);
const said = (re) => botTexts().filter((t) => re.test(t)).length;
const seeds = (m) => m.files.map((f) => f[f.length - 3]);
// 這一篇的論壇貼文和它目前的標籤名稱
const threadOf = (name) => dc.threads.get(review(name).channel_id);
const tagOf = (name) => threadOf(name).applied_tags.map((id) => Object.keys(TAGS).find((k) => TAGS[k] === id));
const mineOn = (m) => [...m.reactions.values()].filter((x) => x.users.has(BOT)).length;
// 送審並在 Discord 貼出送審訊息
async function submitted(time = '2026-12-21T09:30:00', env = {}) {
	await dexec(time, env);
	await dsync(time.replace(':30:', ':32:'), env);
}
// ---------- 模擬的 Gemini ----------
// gm.rule(prompt, call) 可回傳 'drop'（斷線）、[狀態碼, 內容]，或要放進回應的 JSON 物件；沒有回傳時用預設的回應
let gm;
const FIXED_TAGS = ['#北溝復麗', '#朝陽科技大學', '#USR'];
const OPTIONAL_TAGS = ['#霧峰', '#北溝', '#桐林', '#吉峰', '#甲寅', '#社區關懷', '#共學廚房', '#青銀共學', '#生態保育', '#食農教育', '#在地小農', '#在地文史', '#地方創生', '#數位學習', '#永續發展'];
const PROJECT = [
	'計畫介紹：朝陽科技大學 USR 計畫「北溝復麗—文化、生態共融村」（台中市霧峰區北溝地區：桐林、吉峰、甲寅）',
	'圖卡署名：北溝復麗｜朝陽科技大學 USR',
	'固定標籤：' + FIXED_TAGS.join(' '),
	'可選標籤：' + OPTIONAL_TAGS.join(' '),
	'寫作要求：',
].join('\n');
const projectFile = () => base + '/計畫設定.txt';
const writeProject = (text) => fs.writeFileSync(projectFile(), text);
const OLD_SETTINGS = [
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
const GENV = { GEMINI_API_KEY: 'GK', GEMINI_MODEL: 'gemini-test' };
const DRAFT_OK = { opening: '一起來北溝走走吧！', body: '帶大家認識北溝溪的螢火蟲。', closing: '歡迎一起參加！', hashtags: ['#霧峰', '生態保育', '#不在清單'] };
const oldCaption = (prompt) => (/目前的貼文：\n---\n([\s\S]*?)\n---/.exec(prompt) || [])[1] || '';
function geminiHandle(q, body, r) {
	const payload = JSON.parse(body.toString('utf8'));
	const prompt = payload.contents[0].parts[0].text;
	const call = { path: q.url, key: q.headers['x-goog-api-key'], prompt, system: payload.systemInstruction.parts[0].text, body: body.toString('utf8') };
	gm.calls.push(call);
	let out = gm.rule ? gm.rule(prompt, call) : undefined;
	if (out === 'drop') return q.socket.destroy();
	if (Array.isArray(out)) {
		r.statusCode = out[0];
		return r.end(JSON.stringify(out[1]));
	}
	if (!out && prompt.startsWith('題材類別：')) out = { topics: [{ title: (/\[1\] 標題：(.*) 介紹/.exec(prompt) || [])[1], points: ['第一句重點。', '第二句重點。'], sources: [1] }] };
	if (!out) out = prompt.startsWith('請依下面的 note.txt') ? DRAFT_OK : { caption: oldCaption(prompt).replace(/\n(#[^\n]*)$/, '（新寫法）\n$1') };
	r.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] }, finishReason: 'STOP' }] }));
}
// ---------- 模擬的 Tavily ----------
// tv.rule(payload) 可回傳 'drop'（斷線）、[狀態碼, 內容] 或回應內容；沒有回傳時每次搜尋給 2 筆結果
let tv;
const TENV = { ...GENV, TAVILY_API_KEY: 'tvly-test' };
function tavilyHandle(q, body, r) {
	const payload = JSON.parse(body.toString('utf8'));
	tv.calls.push({ auth: q.headers.authorization, ...payload });
	let out = tv.rule ? tv.rule(payload) : undefined;
	if (out === 'drop') return q.socket.destroy();
	if (Array.isArray(out)) {
		r.statusCode = out[0];
		return r.end(JSON.stringify(out[1]));
	}
	if (!out) {
		const slug = encodeURIComponent(payload.query.replace(/\s+/g, '-'));
		out = { results: [1, 2].map((i) => ({ title: `${payload.query} 介紹${i}`, url: `https://www.example.gov.tw/${slug}/${i}`, content: `${payload.query} 的說明${i}`, score: 0.5 })) };
	}
	r.end(JSON.stringify(out));
}
const EG = () => `${base}/_主題圖卡`;
const topicsIn = () => (fs.existsSync(EG()) ? fs.readdirSync(EG()).filter((f) => fs.statSync(`${EG()}/${f}`).isDirectory()) : []);
const egState = () => JSON.parse(fs.readFileSync(`${base}/.evergreen.json`, 'utf8'));
const research = () => gm.calls.filter((c) => c.prompt.startsWith('題材類別：'));
function writeSettings(text) {
	fs.mkdirSync(EG(), { recursive: true });
	fs.writeFileSync(`${EG()}/題材設定.txt`, text);
}
const NOTE_FULL = '# 說明不要傳\n類型：宣傳\n主題：生態導覽\n日期和時間：2027-01-16 09:00\n地點：桐林社區\n重點：認識北溝溪的螢火蟲\n報名方式：https://forms.gle/x\n最晚發布時間：2027-01-14 18:00';
const draftOf = (name, n = 1) => fs.readFileSync(`${base}/${name}/draft-v${n}.txt`, 'utf8');
const caption = (m) => m.embeds[0].description;
const cardTime = '2026-12-21T08:30:00';
const cardNote = (points) => '# 圖卡主題：歷史\n# 出處：https://example.gov.tw/page\n類型：知識\n主題：北溝故事\n' + points.map((point) => '重點：' + point).join('\n');
function putCards(points = ['第一句。', '第二句。'], photos = 0) {
	const status = { evergreen: { slot: '2026-12-21', theme: '歷史', topic: '歷史-北溝故事' }, fb: { state: 'pending' }, ig: { state: 'pending' } };
	put('A', { text: null, photos, files: { 'note.txt': cardNote(points), 'status.json': JSON.stringify(status) } });
}
async function cardReview() {
	putCards();
	await dexec(cardTime, GENV);
	await submitted('2026-12-21T09:30:00', GENV);
	return review('A');
}

function stock(name = 'A', theme = '歷史', photos = 0) {
	put('_主題圖卡/' + name, { text: null, photos, files: { 'note.txt': cardNote(['甲。', '乙。']).replace('歷史', theme) } });
}
async function fillReview() {
	stock();
	await dexec(cardTime, GENV);
	await submitted('2026-12-21T09:30:00', GENV);
	return review('A');
}
const nextMonday = '2026-12-28T08:30:00';
const noFill = { ...GENV, EVERGREEN_LEAD_DAYS: '0' };
const tests = {
	async '計畫設定：沒開 Gemini 不需要檔案，試跑建立空白範本，不覆蓋已有檔案'() {
		fs.unlinkSync(projectFile());
		await submitted();
		assert(!fs.existsSync(projectFile()));
		assert.equal(said(/計畫設定/), 0);
		await exec(MON, { ...GENV, DRY_RUN: 'true' });
		const text = fs.readFileSync(projectFile(), 'utf8');
		assert.match(text, /^# /);
		assert.doesNotMatch(text, /北溝|霧峰|朝陽/);
		assert.deepEqual(text.split('\r\n').filter((line) => line && !line.startsWith('#')), ['計畫介紹：', '圖卡署名：', '固定標籤：', '可選標籤：', '寫作要求：']);
		await dsync(MON, GENV);
		assert.equal(said(/計畫設定還沒填好.*\*\*\n-\n.*第 \d+ 行「計畫介紹」.*圖卡署名/), 1);
		assert.equal(fs.readFileSync(projectFile(), 'utf8'), text);
	},
	async '計畫設定：換單位後初稿、標籤、找題材、每張圖卡都用新的設定，只讀一次'() {
		writeProject('\uFEFF#說明\n＃說明\n計畫介紹:海洋中心\n計畫介紹：東岸\n圖卡署名：海洋中心｜東岸\n固定標籤：＃海洋、海洋,海岸_2 #河口，海豚\n可選標籤：＃藻類 魚 蝦 蟹 貝 魚\n寫作要求:叫大家船長\n寫作要求：說早安');
		writeSettings('限定網站：gov.tw\n主題：海洋\n關鍵字：潮間帶');
		putCards();
		edit('A', 'note.txt', cardNote(['潮間帶。', '生物。']).replace('北溝故事', '潮間帶'));
		setStatus('A', (s) => s.evergreen.topic = '潮間帶');
		gm.rule = (p) => p.startsWith('請依下面') && { opening: '早安', body: '看海', closing: '再見', hashtags: ['＃藻類', '魚', '蝦', '蟹', '貝', '北溝'] };
		let reads = 0;
		const [out] = await exec(cardTime, TENV, '檢查並發布', { interrupt(k, file) {
			if (k === 'readFileSync' && String(file).endsWith('計畫設定.txt')) reads++;
		} });
		assert.equal(reads, 1);
		assert.equal(gm.calls.length, 2);
		for (const call of gm.calls) {
			assert.match(call.system, /海洋中心\n東岸/);
			assert.doesNotMatch(call.body, /北溝|朝陽|霧峰|桐林|吉峰|甲寅|USR/);
		}
		assert.match(gm.calls[0].system, /衝突.*以規則為準.*叫大家船長\n說早安.*不可編造.*個資.*只回覆指定格式的 JSON/s);
		assert.match(gm.calls[0].prompt, /#藻類 #魚 #蝦 #蟹 #貝/);
		assert.doesNotMatch(research()[0].body, /船長|早安/);
		assert.match(research()[0].system, /計畫介紹.*優先/);
		assert.match(draftOf('A'), /#海洋 #海岸_2 #河口 #海豚 #藻類 #魚 #蝦 #蟹$/);
		assert(out.json.cards.images.length >= 3 && out.json.cards.images.every((image) => image.signature === '海洋中心｜東岸'));
		assert(JSON.stringify(WF).includes('={{ $json.signature }}'));
	},
	async '計畫設定：空白標籤、只有固定、只有可選，沒有選項時不請 AI 選'() {
		gm.rule = () => ({ ...DRAFT_OK, closing: '歡迎！＃額外標籤' });
		for (const [name, tags, expected] of [['A', '固定標籤：\n可選標籤：', ''], ['B', '固定標籤：測試', '#測試'], ['C', '可選標籤：生態保育', '#生態保育']]) {
			writeProject('計畫介紹：社區\n圖卡署名：社區\n' + tags);
			put(name, { text: null, files: { 'note.txt': NOTE_FULL } });
			await exec(cardTime, GENV);
			assert.equal(gm.calls.at(-1).prompt.includes('hashtags'), name === 'C');
			assert.equal((draftOf(name).match(/#\S+/g) || []).join(' '), expected);
			assert(st(name).review);
		}
	},
	async '計畫設定：改設定不動已送審稿，重寫保留原本標籤、只加清單內的，保留網址'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL.replace('gle/x', 'gle/x#段落') } });
		await submitted(undefined, GENV);
		const original = draftOf('A');
		writeProject('計畫介紹：中心\n圖卡署名：中心\n固定標籤：中心\n可選標籤：導覽');
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert.equal(caption(review('A')), original);
		gm.rule = (prompt) => ({ caption: oldCaption(prompt) + ' ＃導覽 #其他' });
		react(review('A'), '🔄');
		await dsync('2026-12-21T10:32:00', GENV);
		assert.equal(draftOf('A', 2), original + ' ＃導覽');
		writeProject('計畫介紹：中心\n圖卡署名：中心');
		say('改短', review('A'));
		await dsync('2026-12-21T10:37:00', GENV);
		assert(draftOf('A', 3).startsWith(original + ' ＃導覽'));
		assert(!draftOf('A', 3).includes('#其他'));
		assert.match(draftOf('A', 3), /forms.gle\/x#段落/);
	},
	async '計畫設定：重寫保留使用者自己寫的標籤和意見要求的標籤，刪掉 AI 自己編的，不硬加固定標籤'() {
		put('A');
		await submitted(undefined, GENV);
		say('全文：來看螢火蟲\n\n#螢火蟲季', review('A'));
		await dsync('2026-12-21T09:37:00', GENV);
		await dsync('2026-12-21T09:42:00', GENV);
		gm.rule = () => ({ caption: '快來看螢火蟲\n\n#螢火蟲季 #夜遊 #亂編' });
		say('短一點，加上夜遊的標籤', review('A'));
		await dsync('2026-12-21T09:47:00', GENV);
		assert.equal(draftOf('A', 2), '快來看螢火蟲\n\n#螢火蟲季 #夜遊');
	},
	async '計畫設定：格式、字數、署名寬度、標籤上限與編碼錯誤都指出行號'() {
		const tags = (n) => Array.from({ length: n }, (_, i) => '字_' + i).join(' ');
		for (const [line, reason] of [
			['計畫說明：甲', /看不懂/], ['計畫介紹 甲', /看不懂/], ['圖卡署名：乙', /重複/],
			['計畫介紹：' + '甲'.repeat(500), /500/], ['寫作要求：' + '甲'.repeat(1000), /1000/],
			['固定標籤：甲-乙', /底線/], ['可選標籤：＃', /底線/], ['固定標籤：' + tags(9), /8 個/],
			['可選標籤：' + tags(61), /60 個/], [Buffer.from([255]), /UTF-8/],
		]) {
			writeProject(Buffer.concat([Buffer.from('計畫介紹：甲\n圖卡署名：乙\n寫作要求：丙\n'), Buffer.from(line)]));
			const [o] = await exec(cardTime, GENV);
			assert.match(o.json.結果[0], /第 4 行/);
			assert.match(o.json.結果[0], reason);
		}
		const valid = ['計畫介紹：' + '甲'.repeat(500), '寫作要求：' + '乙'.repeat(1000), '固定標籤：' + tags(8), '可選標籤：' + tags(60), '圖卡署名：' + '字'.repeat(30)].join('\n');
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		writeProject(valid + '字');
		await submitted(undefined, GENV);
		await dsync(MON, GENV);
		assert.equal(said(/第 5 行.*署名太長/), 1);
		assert.equal(gm.calls.length, 0);
		writeProject(valid);
		await dexec(MON, GENV);
		assert.equal(gm.calls.length, 1);
		writeProject(valid + '字');
		await dsync(MON, GENV);
		assert.equal(said(/第 5 行.*署名太長/), 2);
	},
	async '計畫設定：暫停初稿、補位和找題材，已有文案照常送審和使用全文'() {
		writeProject('');
		writeSettings(OLD_SETTINGS);
		stock('庫存');
		put('A');
		put('B', { text: null, files: { 'note.txt': NOTE_FULL } });
		await submitted(undefined, TENV);
		assert.deepEqual(topicsIn(), ['庫存']);
		assert.equal(tv.calls.length + gm.calls.length, 0);
		say('全文：手寫的新文案', review('A'));
		await dsync(MON, TENV);
		assert.equal(caption(review('A')), '手寫的新文案');
	},
	...Object.fromEntries(['🔄', '改短一點'].map((kind) => ['計畫設定：暫存要求並維持暫停，修好後重寫 ' + kind, async () => {
		put('A');
		await submitted();
		writeProject('計畫介紹：甲\n圖卡署名：');
		if (kind === '🔄') react(review('A'), kind);
		else say(kind, review('A'));
		await dsync('2026-12-21T09:37:00', GENV);
		await dexec(MON, GENV);
		assert(st('A').discord.hold && st('A').ai.request);
		assert.equal(st('A').ai.rewrites, 0);
		assert(!st('A').ai.fails);
		assert.equal(gm.calls.length + cnt(FEED), 0);
		writeProject('計畫介紹：海洋中心\n圖卡署名：中心\n寫作要求：說早安');
		let reads = 0;
		await dsync(MON, GENV, { interrupt(k, file) {
			if (k === 'readFileSync' && String(file).endsWith('計畫設定.txt')) reads++;
		} });
		assert.equal(reads, 1);
		assert.equal(st('A').ai.rewrites, 1);
		assert(!st('A').ai.request);
		assert.match(gm.calls[0].system, /海洋中心.*說早安.*不可編造/s);
		assert.doesNotMatch(gm.calls[0].body, /北溝|霧峰|朝陽/);
		if (kind !== '🔄') assert(gm.calls[0].prompt.includes(kind));
	}])),
	async '計畫設定：圖卡修改先保存，修好才畫，已送審和已通過不重畫'() {
		const m = await cardReview();
		writeProject('');
		say('圖卡2標題：新重點', m);
		await dexec('2026-12-21T10:30:00', GENV);
		const cards = st('A').cards;
		assert.equal(cards.items[1].title, '新重點');
		assert.equal(cards.fails, 0);
		assert.equal(cards.drawn, 1);
		await dsync('2026-12-21T10:32:00', GENV);
		assert.equal(said(/圖卡文字已保存.*修好後會重畫/s), 1);
		writeProject(PROJECT);
		await submitted('2026-12-21T11:30:00', GENV);
		assert.equal(st('A').cards.drawn, cards.version);
		react(review('A'), '✅');
		await dsync('2026-12-21T11:37:00', GENV);
		writeProject('計畫介紹：甲\n圖卡署名：乙');
		await dexec(MON, GENV);
		assert(isDone('A'));
		assert.equal(st('A', true).review.version, 2);
		assert.equal(gm.calls.length, 1);
	},
	...Object.fromEntries(['資料夾', '權限錯誤', '無法建立'].map((problem) => ['計畫設定：已通過照常發布 ' + problem, async () => {
		put('A');
		await ready(['A']);
		if (problem !== '權限錯誤') fs.unlinkSync(projectFile());
		if (problem === '資料夾') fs.mkdirSync(projectFile());
		const [o] = await exec(MON, GENV, '', { interrupt(k, file) {
			if (problem !== '資料夾' && ['readFileSync', 'writeFileSync'].includes(k) && String(file).endsWith('計畫設定.txt')) throw new Error('EACCES');
		} });
		assert.match(o.json.結果.join(''), /無法讀取或建立/);
		assert.equal(cnt(FEED), 1);
		if (problem === '資料夾') assert.deepEqual(fs.readdirSync(projectFile()), []);
	}])),
	async '補位：試跑、Discord 未設或錯誤、Gemini 不完整、停用、提前天數範圍'() {
		stock();
		for (const env of [GENV, DENV, { ...DENV, ...GENV, DRY_RUN: 'true' }, { ...DENV, ...GENV, DISCORD_USER_ID: 'x' },
			{ ...DENV, ...noFill }, { ...DENV, GEMINI_API_KEY: 'x' }]) {
			await exec(cardTime, env);
			assert.deepEqual(topicsIn(), ['A']);
		}
		for (const value of ['-1', '15', '1.5']) await assert.rejects(() => dexec(cardTime, { ...GENV, EVERGREEN_LEAD_DAYS: value }), /EVERGREEN_LEAD_DAYS/);
	},
	async '補位：缺字型提醒一次，仍可挑有照片的題材'() {
		stock();
		for (let i = 0; i < 2; i++) await dexec(cardTime, GENV, { noFonts: true });
		await dsync(cardTime, GENV);
		assert.equal(said(/缺少圖卡字型/), 1);
		stock('B', '歷史', 1);
		await dexec(cardTime, GENV, { noFonts: true });
		assert.deepEqual(topicsIn(), ['A']);
		assert(st('B').evergreen && !st('B').cards);
	},
	async '補位：今天含第 5 天、一週多天、指定、時間已到、舊紀錄、主題輪替和最久沒用'() {
		for (const name of ['A', 'B', 'C', 'D', 'E']) stock(name, name === 'D' ? '生態' : '歷史');
		put('[指定 2026-12-22] 活動');
		fs.writeFileSync(base + '/.evergreen.json', JSON.stringify({ theme: '之前', used: ['u'], titles: ['t'], cursors: { A: 2 } }));
		const env = { ...GENV, PUBLISH_DAYS: '1,2,3,4,6,7' };
		await dexec(MON, env);
		assert.deepEqual(egState().fill.dates, ['2026-12-23', '2026-12-24', '2026-12-26']);
		assert.deepEqual(['A', 'D', 'B'].map((n) => st(n).evergreen.slot), egState().fill.dates);
		assert.deepEqual(topicsIn(), ['C', 'E']);
		assert.deepEqual(egState().used, ['u']);
		assert.equal(egState().cursors.A, 2);
		assert.equal(egState().theme, '之前');
		await dexec('2026-12-27T09:30:00', { ...GENV, PUBLISH_DAYS: '7' });
		assert.equal(st('D').evergreen.slot, '2026-12-27');
		await dexec(nextMonday, { ...GENV, PUBLISH_DAYS: '1' });
		assert.equal(st('C').evergreen.slot, '2026-12-28');
	},
	async '補位：跨月隔週，先排一般貼文，素材有問題的不占位'() {
		stock();
		put('B');
		put('C', { photos: 0 });
		const env = { ...GENV, PLAN_AHEAD_DAY: '28', PUBLISH_DAYS: '1,4', PUBLISH_FIRST_DATE: '2026-12-21', PUBLISH_EVERY_WEEKS: '2', EVERGREEN_LEAD_DAYS: '14' };
		await dexec('2026-12-27T09:30:00', env);
		assert.equal(st('B').schedule.week, '2026-12-24');
		assert.equal(st('A').evergreen.slot, '2027-01-04');
	},
	async '補位：較晚的貼文等下一個空檔，❌ 讓出後遞補，取消時不能搶回'() {
		const m = await fillReview();
		stock('C');
		put('B');
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(st('B').schedule.week, '2026-12-28');
		react(m, '❌');
		put('Z');
		await dexec('2026-12-21T11:30:00', GENV);
		assert.equal(st('Z').schedule.week, '2026-12-21');
		unreact(m, '❌');
		await dsync(MON, GENV);
		assert.equal(said(/這天已排入其他貼文/), 1);
		assert.equal(st('A').schedule.week, '');
		assert.deepEqual(topicsIn(), ['C']);
	},
	async '訊息排版：送審訊息用「-」分段、編號在最後一行；回覆第一句是粗體標題，只有一句的照原樣'() {
		const m = await fillReview();
		const blocks = m.content.split('\n-\n');
		assert.equal(blocks[0], '📝 **送審｜第 1 版**\n**A**');
		assert.match(blocks[1], /^🗓️ 預定發布：\*\*12\/21（一）12:30\*\*\n🖼️ 照片：4 張\n📚 主題圖卡/);
		assert.equal(blocks[2], '⚠️ **請先對照出處，確認內容正確**');
		assert.equal(blocks[3], '**按圖示決定**\n✅ 通過\n⏭️ 這次不發\n❌ 放棄貼文\n🔄 請 AI 換一種寫法');
		assert.match(m.content, /\n#\S+-v1$/);
		react(m, '❌');
		await dsync(cardTime, GENV);
		assert.equal(said(/^\*\*已取消 12\/21（一）12:30 的發文，這篇不會改排其他日期\*\*\n-\n想恢復.*無法恢復。\n沒有恢復的話/), 1);
		unreact(m, '❌');
		await dsync(cardTime, GENV);
		assert.equal(said(/^已恢復 12\/21（一）12:30 的發文，按 ✅ 才會發布。$/), 1);
	},
	async '補位：取消 ❌ 恢復，⏭️ 不往後排，取消再按 ✅ 才恢復'() {
		const m = await fillReview();
		stock('B');
		for (const emoji of ['❌', '⏭️']) {
			react(m, emoji);
			await dexec(cardTime, GENV);
			assert.equal(st('A').schedule.week, '');
			assert(!st('A').schedule.skip);
			assert.deepEqual(topicsIn(), ['B']);
			unreact(m, emoji);
			await dsync(cardTime, GENV);
			assert.equal(st('A').schedule.week, emoji === '❌' ? '2026-12-21' : '');
		}
		react(m, '✅');
		await dsync(cardTime, GENV);
		assert.equal(st('A').schedule.week, '2026-12-21');
		assert.equal(said(/已取消 12\/21（一）12:30 的發文.*請在 12\/27（日） 以前取消.*12\/28（一） 會放回題材庫/s), 2);
	},
	async '補位：AI、圖卡、送審、本人 ✅ 才發布，成功不歸還'() {
		const m = await fillReview();
		assert.equal(gm.calls.length, 1);
		assert.equal(said(/已自動排入主題圖卡「/), 1);
		assert(m.content.includes('主題圖卡') && m.content.includes('對照出處') && !m.content.includes('照片已取得公開同意'));
		assert(JSON.stringify(m.embeds).includes('example.gov.tw/page'));
		assert.equal(st('A').cards.drawn, 1);
		react(m, '✅', OTHER);
		await dexec(MON, GENV);
		approve('A');
		await exec(MON, GENV);
		assert.equal(calls.length, 0);
		react(m, '✅');
		await dexec(MON, GENV);
		assert(isDone('A'));
		await dexec(nextMonday, GENV);
		assert.deepEqual(topicsIn(), []);
	},
	async '補位：通過但電腦沒開，Discord 讀取失敗先不歸還，重用換編號和論壇'() {
		const m = await fillReview();
		const id = st('A').id;
		react(m, '✅');
		await dsync(cardTime, GENV);
		dc.rule = () => [500, {}];
		await dexec(nextMonday, GENV);
		assert.equal(st('A').id, id);
		assert.equal(st('A').schedule.week, '');
		dc.rule = null;
		await dexec(nextMonday, GENV);
		assert.deepEqual(tagOf('A'), ['不發佈']);
		assert.notEqual(st('A').id, id);
		await submitted('2026-12-28T09:30:00', GENV);
		assert.notEqual(review('A').channel_id, m.channel_id);
		await dexec('2026-12-28T12:30:00', GENV);
		assert.equal(calls.length, 0);
		assert.equal(said(/沒有在 .* 發布，題材已放回題材庫/), 1);
	},
	async '補位：部分發布、結果不明、停止重試的不歸還；確定沒發出的歸還'() {
		await fillReview();
		for (const [state, attempts] of [['publishing', 0], ['done', 1], ['failed', 5]]) {
			setStatus('A', (s) => Object.assign(s, { fb: { state }, attempts }));
			await dexec(nextMonday, noFill);
			assert(st('A').evergreen);
		}
		setStatus('A', (x) => { Object.assign(x, { fb: { state: 'failed' }, attempts: 1 }); delete x.stopped; });
		await dexec(nextMonday, noFill);
		assert.deepEqual(topicsIn(), ['A']);
	},
	async '補位：沒寫圖卡主題的題材也能用，缺重點的不選'() {
		stock('A');
		stock('B');
		edit('_主題圖卡/A', 'note.txt', '類型：知識\n主題：只有主題');
		edit('_主題圖卡/B', 'note.txt', '類型：知識\n主題：自己放的\n重點：甲。\n重點：乙。');
		await dexec(cardTime, GENV);
		assert.equal(st('B').evergreen.theme, '主題圖卡');
		assert.deepEqual(topicsIn(), ['A']);
	},
	async '補位：沒有補位紀錄的題材，裡面的檔案一個都不刪'() {
		stock('A');
		fs.writeFileSync(`${EG()}/A/圖卡-1.jpg`, jpg(1));
		fs.writeFileSync(`${EG()}/A/draft-v1.txt`, '我的草稿');
		const before = fs.readdirSync(`${EG()}/A`).sort();
		await dexec(cardTime, noFill);
		assert.deepEqual(fs.readdirSync(`${EG()}/A`).sort(), before);
	},
	async '補位：使用者的貼文在等 AI 寫文案，或檔案剛放好，不搶它的空檔'() {
		stock('A');
		put('我的', { text: null, files: { 'note.txt': '類型：知識\n主題：自己的\n重點：甲。' } });
		await dexec(cardTime, GENV);
		assert.deepEqual(topicsIn(), ['A']);
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(st('我的').schedule.week, '2026-12-21');
		assert.deepEqual(topicsIn(), ['A']);
	},
	async '補位：按 ⏭️ 後改圖卡不處理，取消再按 ✅ 能恢復並發布'() {
		const m = await fillReview();
		react(m, '⏭️');
		await dsync('2026-12-21T09:37:00', GENV);
		say('圖卡1標題：新的', m);
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(said(/已取消發文，這次沒有處理/), 1);
		assert.equal(st('A').cards.version, 1);
		unreact(m, '⏭️');
		react(m, '✅');
		await dsync('2026-12-21T09:47:00', GENV);
		await dexec(MON, GENV);
		assert(isDone('A'));
	},
	async '補位：別篇的圖示讀不到，不影響過期的歸還'() {
		const m = await fillReview();
		put('B');
		await submitted('2026-12-21T10:30:00', noFill);
		const other = review('B').channel_id;
		dc.rule = (key) => (key.includes(other) && key.includes('/messages/') ? [403, { message: 'Missing Access', code: 50001 }] : undefined);
		await dexec(nextMonday, noFill);
		assert(topicsIn().includes('A'), m.id);
	},
	async '圖卡：一般貼文以「圖卡」開頭的修改意見照舊交給 AI'() {
		put('A');
		await submitted(undefined, GENV);
		say('圖卡上的日期改了，請同步文案', review('A'));
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert.equal(st('A').review.version, 2);
	},
	async '補位：空庫存仍提醒，逾期未審核或放棄只歸還一次'() {
		await submitted(cardTime, GENV);
		assert(said(/素材不足/));
		const m = await fillReview();
		react(m, '❌');
		await dexec(MON, GENV);
		await submitted(nextMonday, noFill);
		await submitted('2026-12-28T10:30:00', noFill);
		assert.equal(said(/沒有在 .* 發布，題材已放回題材庫/), 1);
		assert.deepEqual(fs.readdirSync(EG() + '/A'), ['note.txt']);
	},
	async '補位：到期但該篇圖示讀取失敗，保留到下次，標籤更新失敗有說明'() {
		const m = await fillReview();
		dc.rule = (key) => key === `GET channels/${m.channel_id}/messages/${m.id}` && [500, {}];
		await dexec(nextMonday, noFill);
		assert(st('A').evergreen);
		dc.rule = (key) => key.startsWith('PATCH channels/') && [403, {}];
		const result = await dexec(nextMonday, noFill);
		assert.deepEqual(topicsIn(), ['A']);
		assert.match(JSON.stringify(result), /未能改成「不發佈」/);
	},
	async '補位：使用者指定貼文後來才加入，只能在原空檔內順延'() {
		const m = await fillReview();
		const name = '[指定 2026-12-21] 新增';
		put(name);
		await submitted('2026-12-21T10:30:00', GENV);
		react(m, '✅');
		react(review(name), '✅');
		await dexec(MON, GENV);
		assert(isDone(name));
		assert.equal(st('A').schedule.date, '2026-12-22');
		assert.equal(st('A').schedule.week, '2026-12-21');
		await dexec(MON, { ...GENV, PUBLISH_DAYS: '1,2' });
		assert.equal(st('A').schedule.date, '2026-12-21');
		await dexec('2026-12-22T08:30:00', { ...noFill, PUBLISH_DAYS: '1,2' });
		assert.deepEqual(topicsIn(), ['A']);
		assert(!isDone('A'));
	},
	async '補位：到發布時間素材損壞，不會改排其他日期'() {
		await fillReview();
		edit('A', '圖卡-1.jpg', 'bad');
		put('B');
		await dexec(MON, GENV);
		assert.equal(st('B').schedule.week, '2026-12-21');
		assert.equal(st('A').schedule.week, '');
		edit('A', '圖卡-1.jpg', jpg(1, 1080, 1080));
		await dexec(MON, GENV);
		assert.equal(st('A').schedule.week, '');
	},
	async '補位：跨月空檔有自己的貼文就不補，同一週第二個才補'() {
		stock();
		put('B');
		const env = { ...GENV, PUBLISH_DAYS: '1,3', PLAN_AHEAD_DAY: '28', EVERGREEN_LEAD_DAYS: '14' };
		await dexec('2026-12-27T09:30:00', { ...env, PUBLISH_FIRST_DATE: '2027-01-04' });
		assert.equal(st('B').schedule.week, '2027-01-04');
		assert.equal(st('A').evergreen.slot, '2027-01-06');
	},
	async '補位：改發文日歸還，同名加編號，只清理程式產物'() {
		stock();
		put('A', { photos: 0 });
		await dexec(cardTime, GENV);
		assert.equal(st('A (2)').evergreen.topic, 'A');
		stock();
		for (const name of ['published.txt', 'status.json.tmp', '圖卡-12.jpg', 'draft-v32.txt', '原稿.txt', '圖卡-手繪.jpg', '1.jpg']) edit('A (2)', name, 'keep');
		await dexec(cardTime, { ...noFill, PUBLISH_DAYS: '2' });
		assert.deepEqual(fs.readdirSync(EG() + '/A (2)').sort(), ['note.txt', '原稿.txt', '圖卡-手繪.jpg', '1.jpg'].sort());
	},
	async '補位：紀錄損壞不移動，使用中的題材也排除重複，庫存只算未移出的'() {
		writeSettings(OLD_SETTINGS);
		stock();
		fs.writeFileSync(base + '/.evergreen.json', '{');
		await dexec(cardTime, GENV);
		assert.deepEqual(topicsIn(), ['A']);
		fs.writeFileSync(base + '/.evergreen.json', '{}');
		tv.rule = () => ({ results: ['page', 'other'].map((x) => ({ url: 'https://example.gov.tw/' + x, title: x, content: '內容' })) });
		await dexec(cardTime, { ...TENV, EVERGREEN_LOW: '1' });
		assert(research().length);
		assert(research()[0].prompt.includes('北溝故事') && !research()[0].prompt.includes('example.gov.tw/page'));
		assert.deepEqual(egState().fill.dates, ['2026-12-21']);
	},
	...Object.fromEntries(['status.json', '.evergreen.json', '移出', '移出後存檔', '歸還標記', '移回', '清理副本', '清理狀態'].map((step, index) => ['補位：中斷後接續 ' + step, async () => {
		if (index >= 4) await fillReview();
		else stock();
		let saves = 0;
		let failed = false;
		const interrupt = (method, from, to) => {
			if (failed || !['renameSync', 'unlinkSync'].includes(method)) return;
			const target = to || from;
			if (method === 'renameSync' && target.endsWith('/.evergreen.json')) saves++;
			if (![target.endsWith('/A/status.json'), saves === 1, target.endsWith('/materials/A'), saves === 2,
				target.endsWith('/A/status.json'), target.endsWith('/_主題圖卡/A'), target.includes('送審副本-v'), target.endsWith('/_主題圖卡/A/status.json')][index]) return;
			failed = true;
			throw new Error('模擬中斷');
		};
		const time = index >= 4 ? nextMonday : cardTime;
		const env = index >= 4 ? noFill : GENV;
		await dexec(time, env, { interrupt });
		assert(failed);
		if (fs.existsSync(base + '/A')) assert(st('A').evergreen);
		await dexec(time, env);
		if (index >= 4) assert.deepEqual(fs.readdirSync(EG() + '/A'), ['note.txt']);
		else {
			assert.equal(st('A').evergreen.slot, '2026-12-21');
			assert.deepEqual(egState().fill.dates, ['2026-12-21']);
			assert.deepEqual(topicsIn(), []);
		}
	}])),
	async '圖卡：接線、固定操作和字型'() {
		const next = (name, i = 0) => WF.connections[name].main[i][0].node;
		assert.equal(next('檢查並發布'), '有圖卡要畫？');
		assert.equal(next('有圖卡要畫？', 1), '有照片要轉檔？');
		let name = '有圖卡要畫？';
		for (const target of ['列出圖卡', '畫圖卡', '暫存圖卡', '有照片要轉檔？']) {
			assert.equal(WF.nodes.find((node) => node.name === name).onError, 'continueRegularOutput');
			assert.equal(next(name), target);
			name = target;
		}
		const draw = WF.nodes.find((node) => node.name === '畫圖卡');
		assert.equal(draw.typeVersion, 2);
		const ops = draw.parameters.operations.operations;
		assert.equal(ops[0].operation, 'create');
		assert.equal(ops[0].width, 1080);
		assert(ops.some((op) => op.color === '#f2d9a6'));
		for (const op of ops.filter((op) => op.operation === 'text')) {
			assert.match(op.font, /^\/home\/node\/\.fonts\/NotoSansTC-(Regular|Bold)\.otf$/);
			assert(op.positionX >= 90 && op.positionY && op.lineLength > 1000);
		}
	},
	async '圖卡：兩個重點、同批照片、主題色、出處和送審副本'() {
		put('_主題圖卡', { text: null, photos: 0, files: { '題材設定.txt': '限定網站：gov.tw\n主題：歷史\n顏色：#7a4b2a\n關鍵字：北溝' } });
		put('B');
		gm.rule = () => ({ ...DRAFT_OK, cover: '封面', headings: ['甲', '乙'], question: '你知道嗎？' });
		const m = await cardReview();
		assert.equal(gm.calls.length, 1);
		for (const key of ['cover', 'headings', 'question']) assert(gm.calls[0].prompt.includes(key));
		const { cards, review: r } = st('A');
		assert.equal(cards.color, '#7a4b2a');
		assert.deepEqual(cards.items.map((item) => item.title), ['封面', '甲', '乙', '你知道嗎？']);
		assert.equal(cards.items[3].body, '資料來源：example.gov.tw');
		assert.equal(cards.items[0].body, '');
		assert.match(JSON.stringify(m.embeds), /page （文章日期：不明）/);
		assert.doesNotMatch(JSON.stringify(m.embeds), /圖卡1內文/);
		assert.match(gm.calls[0].prompt, /不要問重點裡已經有答案的問題/);
		assert.equal(cards.drawn, cards.version);
		assert(r.source['圖卡-1.jpg'] && r.copy['04.jpg']);
		assert(m.content.length <= 2000 && m.content.includes('主題圖卡') && m.content.includes('請先對照出處，確認內容正確'));
		assert(!m.content.includes('照片已取得公開同意'));
		assert.match(JSON.stringify(m.embeds), /https:\/\/example.gov.tw\/page/);
		assert.match(JSON.stringify(m.embeds), /圖卡2內文：第一句。/);
		assert.match(review('B').content, /照片已取得公開同意/);
		assert(!review('B').content.includes('主題圖卡'));
	},
	async '圖卡：三、四、五個重點、備用文字、改 note 重新寫和畫'() {
		const points = ['第一', '第二', '第三'];
		putCards(points);
		gm.rule = () => ({ ...DRAFT_OK, cover: '字'.repeat(11), headings: [null], question: '字'.repeat(31) });
		for (let i = 3; i <= 5; i++) {
			edit('A', 'note.txt', cardNote(points));
			await exec(cardTime, GENV);
			const cards = st('A').cards;
			assert.equal(cards.color, '#2f5d50');
			assert.equal(cards.items.length, 5);
			assert.equal(cards.items[0].title, '北溝故事');
			assert.equal(cards.items[1].title, '重點 1');
			assert.equal(cards.items[4].kind, i === 3 ? 'end' : 'point');
			assert.equal(cards.items[4].body, i === 3 ? '資料來源：example.gov.tw' : '第4');
			assert.equal(cards.drawn, i - 2);
			points.push('第' + (i + 1));
		}
		assert.equal(gm.calls.length, 3);
	},
	async '圖卡：放不下的長句不截斷，失敗三次停止並通知'() {
		putCards(['字'.repeat(400), '短句']);
		for (let i = 0; i < 4; i++) {
			const out = await dexec(cardTime, GENV);
			assert.match(row(out, 'A').說明, /放不下/);
		}
		await dsync(cardTime);
		assert.equal(st('A').cards.fails, 3);
		assert.equal(said(/畫圖卡失敗 3 次/), 1);
		assert(!st('A').review);
	},
	async '圖卡：300 字的重點（題材的上限）完整放得下'() {
		putCards(['字'.repeat(300), '短句']);
		const image = (await exec(cardTime, GENV, '檢查並發布'))[0].json.cards.images[1];
		assert.equal(image.rows.map((r) => r.text).join(''), '字'.repeat(300));
		assert(image.rows.every((r) => r.y >= 430 && r.y <= 870));
	},
	async '圖卡：英文數字不拆、標點不在行首、長文縮小'() {
		const body = '內文'.repeat(36) + 'WWW，北溝12345678。'.repeat(6);
		putCards([body, '第二']);
		const first = await exec(cardTime, GENV, '檢查並發布');
		const image = first[0].json.cards.images[1];
		assert(image.bodySize < 52);
		assert(image.rows.every((r) => r.y >= 430 && r.y <= 870));
		const lines = image.rows.map((r) => r.text);
		assert.equal(lines.join(''), body);
		assert(!lines.some((line) => /^[，。]/.test(line)));
		assert.equal(lines.join('|').match(/WWW，/g).length, 6);
		assert.equal(lines.join('|').match(/12345678。/g).length, 6);
	},
	async '圖卡：缺字型只提醒一次，不計次數'() {
		putCards();
		for (let i = 0; i < 2; i++) await dexec(cardTime, GENV, { noFonts: true });
		await dsync(cardTime);
		assert.equal(st('A').cards.fails, 0);
		assert.equal(said(/docker compose up -d --force-recreate/), 1);
		await exec(cardTime, GENV);
		assert.equal(st('A').cards.drawn, 1);
	},
	async '圖卡：畫圖中斷、缺張、尺寸錯，未通過整組不生效'() {
		putCards();
		await exec(cardTime, GENV, '檢查並發布');
		for (const mode of ['missing', 'size']) await exec(cardTime, GENV, '', { draw: mode });
		assert.equal(st('A').cards.fails, 3);
		assert.match(st('A').cards.error, /尺寸/);
		assert(!fs.existsSync(base + '/A/圖卡-1.jpg'));
		await exec(cardTime, GENV);
		assert(!st('A').review);
	},
	async '圖卡：破損 JPG、畫圖時改版、重試成功'() {
		putCards();
		await exec(cardTime, GENV, '', { draw: 'broken' });
		assert.match(st('A').cards.error, /JPG/);
		await exec(cardTime, GENV, '', { afterDraw: () => setStatus('A', (s) => s.cards.version++) });
		assert.equal(st('A').cards.drawn, 0);
		assert(!st('A').review);
		await exec(cardTime, GENV);
		assert.equal(st('A').cards.drawn, 2);
		assert.equal(st('A').review.version, 1);
		assert.equal(st('A').review.approved, null);
	},
	async '等素材穩定：程式自己存狀態不重新計時；使用者剛改文字、剛放照片仍然要等'() {
		const realNow = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19);
		const ago = (file, seconds) => fs.utimesSync(`${base}/A/${file}`, Date.now() / 1000 - seconds, Date.now() / 1000 - seconds);
		put('A');
		await submitted(realNow());
		edit('A', 'text.txt', '改過一次');
		react(review('A'), '✅');
		await dsync(realNow());
		assert(Date.now() - fs.statSync(`${base}/A`).mtimeMs < 60000, '存狀態會更新資料夾時間');
		await dexec(realNow());
		assert.equal(st('A').review.version, 2);
		assert.equal(st('A').review.approved, null);
		// 剛改文字
		fs.writeFileSync(`${base}/A/text.txt`, '改過兩次');
		await dexec(realNow());
		assert.equal(st('A').review.version, 2);
		// 上面執行後檔案時間會變舊；複製進來的照片保留原本的舊時間，只看得出資料夾剛變動
		fs.writeFileSync(`${base}/A/2.jpg`, jpg(2));
		ago('2.jpg', 9999);
		ago('status.json', 60);
		await dexec(realNow());
		assert.equal(st('A').review.version, 2);
		// 放照片後，程式又存一次狀態，也不能忘記照片剛放進來
		fs.writeFileSync(`${base}/A/3.jpg`, jpg(3));
		ago('3.jpg', 9999);
		ago('status.json', 60);
		react(review('A'), '✅');
		await dsync(realNow());
		await dexec(realNow());
		assert.equal(st('A').review.version, 2);
		assert.equal(calls.length, 0);
	},
	async '圖卡：畫好馬上送審不用等；使用者剛換掉圖卡檔案仍然要等'() {
		const realNow = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19);
		putCards();
		await exec(realNow(), GENV);
		assert.equal(st('A').review.version, 1);
		assert.equal(Object.keys(st('A').review.copy).filter((name) => name.endsWith('.jpg')).length, 4);
		fs.writeFileSync(`${base}/A/圖卡-1.jpg`, jpg(9, 1080, 1080));
		await exec(realNow(), GENV);
		assert.equal(st('A').review.version, 1);
	},
	async '圖卡：使用者照片優先，新增照片後忽略舊圖卡'() {
		putCards(undefined, 1);
		await submitted(cardTime, GENV);
		assert(!st('A').cards);
		assert.doesNotMatch(gm.calls[0].prompt, /headings/);
		assert.match(review('A').content, /照片已取得公開同意/);
		fs.unlinkSync(base + '/A/1.jpg');
		await exec(cardTime, GENV);
		assert.equal(st('A').cards.drawn, 1);
		edit('A', '照片.jpg', jpg(8));
		await exec(cardTime, GENV);
		assert.deepEqual(Object.keys(st('A').review.source).filter((f) => f.endsWith('.jpg')), ['照片.jpg']);
	},
	async '圖卡：修改撤銷通過，多行指令、同圖重畫也要新版本，舊回覆無效'() {
		const m = await cardReview();
		react(m, '✅');
		await dsync('2026-12-21T10:00:00', GENV);
		assert.equal(st('A').review.approved, 1);
		say('圖卡１標題：新標\n圖卡2內文:第一行\n第二行', m);
		await dsync('2026-12-21T10:10:00', GENV);
		const s = st('A');
		assert.equal(s.review.approved, null);
		assert(s.discord.hold);
		assert.equal(s.cards.items[0].title, '新標');
		assert.equal(s.cards.items[1].body, '第一行\n第二行');
		await dexec(MON, GENV, { draw: 'missing' });
		assert.equal(st('A').review.version, 1);
		// 畫好的同一次就建立新版，仍要重新按 ✅
		await dexec(MON, GENV);
		assert.equal(st('A').review.version, 2);
		assert.equal(st('A').review.approved, null);
		assert.equal(st('A').review.cardVersion, 2);
		await dsync(MON, GENV);
		assert.equal(st('A').review.version, 2);
		assert.equal(st('A').review.draft, s.review.draft);
		sayReply('圖卡1標題：舊版', m);
		await dsync(MON, GENV);
		assert.equal(st('A').cards.items[0].title, '新標');
		assert.equal(calls.length, 0);
		assert.equal(gm.calls.length, 1);
	},
	async '圖卡：任何一項錯誤整則暫停，不交給 AI'() {
		const m = await cardReview();
		for (const bad of ['圖卡9內文：不存在', '圖卡1內文：', '圖卡1標題：' + '字'.repeat(100), '圖卡改一下']) {
			say('圖卡1標題：新標\n' + bad, m);
			await dsync(MON, GENV);
			assert.equal(st('A').cards.version, 1);
			assert(st('A').discord.hold);
		}
		assert.equal(gm.calls.length, 1);
	},
	async '圖卡：一般貼文收到圖卡指令要說明並暫停'() {
		put('A');
		await submitted(cardTime, GENV);
		say('圖卡1標題：改一下', review('A'));
		await dsync(MON, GENV);
		assert(st('A').discord.hold);
		assert(said(/沒有可修改的圖卡/));
		assert.equal(gm.calls.length, 0);
	},
	async '圖卡：重畫換檔途中失敗，舊版不能發布，改 note 會清掉手改文字'() {
		const m = await cardReview();
		say('圖卡1標題：手改', m);
		await dsync('2026-12-21T10:00:00', GENV);
		const out = await dexec('2026-12-21T10:30:00', GENV, { failRename: true });
		assert.match(row(out, 'A').說明, /換檔中斷/);
		assert.equal(st('A').cards.drawn, 0);
		approve('A');
		await exec(MON, GENV, '', { failRename: true });
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.version, 1);
		edit('A', 'note.txt', cardNote(['新重點', '另一個重點', '再一個']));
		await dexec(MON, GENV);
		assert.equal(st('A').cards.items[0].title, '北溝故事');
		assert.equal(st('A').cards.items[1].body, '新重點');
		assert.equal(gm.calls.length, 2);
	},
	async '圖卡：🔄 和意見只改文案，放棄後不接受圖卡指令'() {
		const m = await cardReview();
		const original = st('A').cards;
		react(m, '🔄');
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.version, 2);
		say('再活潑一點', review('A'));
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(st('A').review.version, 3);
		assert.equal(st('A').review.cardVersion, original.drawn);
		react(review('A'), '❌');
		await dsync('2026-12-21T09:47:00', GENV);
		say('圖卡1內文：放棄', review('A'));
		await dsync('2026-12-21T09:52:00', GENV);
		assert.deepEqual(st('A').cards, original);
		assert.equal(st('A').discord.decision, 'reject');
	},
	async '圖卡：只有新版本人通過才發布，已發布不再改'() {
		const m = await cardReview();
		say('圖卡2標題：新重點', m);
		await dexec('2026-12-21T10:30:00', GENV);
		await submitted('2026-12-21T11:30:00', GENV);
		assert.equal(st('A').review.version, 2);
		react(review('A'), '✅');
		await dexec(MON, GENV);
		assert(isDone('A'));
		say('圖卡1標題：已發布', review('A'));
		await dsync('2026-12-21T12:42:00', GENV);
		assert.equal(st('A', true).cards.version, 2);
	},
	async '圖卡：拒絕錯誤的補位和圖卡狀態'() {
		putCards();
		await exec(cardTime, GENV);
		const original = st('A');
		for (const change of [(s) => s.evergreen.slot = '2026-02-31', (s) => s.cards.items[0].kind = 'point', (s) => s.cards.drawn = 9, (s) => s.cards.error = 1]) {
			edit('A', 'status.json', JSON.stringify(original));
			setStatus('A', change);
			assert.match(row(await exec(cardTime, GENV), 'A').說明, /status.json/);
		}
	},
	// ---------- 審核關卡 ----------
	async '沒有通過審核一律不發布'() {
		put('A');
		for (const t of ['2026-12-21T09:30:00', MON, '2026-12-27T23:30:00']) await exec(t);
		assert.equal(calls.length, 0);
		const s = st('A');
		assert.equal(s.review.approved, null);
		assert(fs.existsSync(base + '/A/送審副本-v1/01.jpg'));
	},
	async '舊格式或不正確的通過紀錄都不算通過'() {
		const idle = { state: 'pending' };
		put('A', { files: { 'status.json': JSON.stringify({ fb: idle, ig: idle, attempts: 1, week: '2026-12-21' }) } });
		await exec(MON);
		await exec('2026-12-21T13:30:00');
		for (const bad of [true, '1', 0, 2, undefined]) {
			setStatus('A', (s) => (s.review.approved = bad));
			await exec('2026-12-21T14:30:00');
		}
		assert.equal(calls.length, 0);
	},
	async '通過後改文案、照片或增減照片都要重新送審'() {
		const changes = {
			A: () => edit('A', 'text.txt', '新文案'),
			B: () => edit('B', '1.jpg', jpg(99)),
			C: () => edit('C', '3.jpg', jpg(3)),
			D: () => fs.unlinkSync(base + '/D/2.jpg'),
			E: () => edit('E', 'note.txt', '重點：新的'),
		};
		for (const k of Object.keys(changes)) put(k, { photos: 2 });
		await ready(Object.keys(changes));
		for (const k of Object.keys(changes)) {
			changes[k]();
			settle(k);
		}
		const o = await exec('2027-01-20T09:30:00');
		assert.equal(calls.length, 0);
		for (const k of Object.keys(changes)) {
			assert.equal(row(o, k).狀態, '待審核', k);
			assert.equal(st(k).review.version, 2);
			assert(!fs.existsSync(`${base}/${k}/送審副本-v1`));
		}
	},
	async '素材剛改完還沒穩定時也不發'() {
		put('A');
		await ready(['A']);
		fs.writeFileSync(base + '/A/text.txt', '改到一半');
		const t = T(MON) / 1000 - 60;
		fs.utimesSync(base + '/A/text.txt', t, t);
		await exec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.version, 1);
	},
	async '送審副本不見或被改過就重新送審'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		removeDir(base + '/A/送審副本-v1');
		fs.writeFileSync(base + '/B/送審副本-v1/text.txt', '竄改');
		await exec('2026-12-28T12:30:00');
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.version, 2);
		assert.equal(st('B').review.version, 2);
	},
	async '改名後仍保留通過紀錄'() {
		put('A');
		await ready(['A']);
		fs.renameSync(base + '/A', base + '/改名');
		await exec(MON);
		assert.equal(cnt(FEED), 1);
		assert(isDone('改名'));
	},
	async '複製的資料夾兩份都停下來'() {
		put('A');
		await ready(['A']);
		copyDir(base + '/A', base + '/A - 複製');
		const o = await exec(MON);
		assert.equal(calls.length, 0);
		assert.equal(row(o, 'A').狀態, '需人工確認');
		assert.match(row(o, 'A - 複製').說明, /「A」是同一篇/);
		removeDir(base + '/A - 複製');
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '一個平台已發出後改素材，暫停補發'() {
		put('A');
		await ready(['A']);
		rule = (k) => k === FEED && [400, { error: { message: 'x', code: 100 } }];
		await exec(MON);
		rule = null;
		const original = fs.readFileSync(base + '/A/1.jpg');
		edit('A', '1.jpg', jpg(99));
		const o = await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(row(o, 'A').狀態, '部分發布（暫停補發）');
		edit('A', '1.jpg', original);
		await exec('2026-12-21T14:30:00');
		assert.equal(cnt(FEED), 2);
		assert(isDone('A'));
	},
	// ---------- 排程 ----------
	async '20 日起排到下個月底，依名稱排序並標示缺素材'() {
		put('A');
		put('B');
		let o = await exec('2026-12-19T09:30:00');
		assert.equal(row(o, 'A').預定日期, '2026-12-14');
		assert.equal(row(o, 'B').預定日期, '2026-12-21');
		assert.deepEqual(o[0].json.rows.filter((r) => r.狀態 === '缺素材').map((r) => r.預定日期), ['2026-12-28']);
		o = await exec('2026-12-20T09:30:00');
		assert.deepEqual(
			o[0].json.rows.filter((r) => r.狀態 === '缺素材').map((r) => r.預定日期),
			['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'],
		);
	},
	async '排滿後多的素材先排隊，不送審'() {
		for (let i = 1; i <= 7; i++) put('P' + i);
		const o = await exec('2026-12-21T09:30:00');
		assert.equal(row(o, 'P6').預定日期, '2027-01-25');
		assert.equal(row(o, 'P7').狀態, '排隊中');
		assert(!fs.existsSync(base + '/P7/status.json'));
	},
	async '重複執行不會重新送審或改日期'() {
		put('A');
		put('B');
		await exec('2026-12-21T09:30:00');
		const first = [st('A'), st('B')];
		await exec('2026-12-21T10:30:00');
		assert.deepEqual([st('A'), st('B')], first);
	},
	async '當週沒審核就重新排隊，通過後不用重審'() {
		put('A');
		await exec(MON);
		await exec('2026-12-28T09:30:00');
		assert.equal(st('A').schedule.week, '2026-12-28');
		assert.equal(st('A').review.version, 1);
		approve('A');
		await exec('2026-12-28T12:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '指定日期：同一週可以加發'() {
		put('A');
		put('[指定 2026-12-24] C');
		await ready(['A', '[指定 2026-12-24] C']);
		await exec(MON);
		await exec('2026-12-24T11:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-24T12:30:00');
		assert.equal(cnt(FEED), 2);
		assert(isDone('[指定 2026-12-24] C'));
	},
	async '指定日期：全形括號、沒有空白也能辨識'() {
		const names = ['【指定 2026-12-24】 A', '［指定 2026-12-25］ B', '[指定2026-12-26] C', '[ 指定  2026-12-27 ] D'];
		names.forEach((name) => put(name));
		const o = await exec(MON);
		names.forEach((name, i) => assert.equal(row(o, name).預定日期, `2026-12-${24 + i}`, name));
	},
	async '指定日期：排程後才加入，不動已排好的貼文'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		await exec(MON);
		const before = JSON.stringify(st('B').schedule);
		put('[指定 2026-12-23] X');
		await ready(['[指定 2026-12-23] X'], '2026-12-22T14:30:00');
		await exec('2026-12-22T15:30:00');
		assert.equal(JSON.stringify(st('B').schedule), before);
		await exec('2026-12-23T12:30:00');
		assert(isDone('[指定 2026-12-23] X'));
		assert.equal(cnt(FEED), 2);
		assert.equal(JSON.stringify(st('B').schedule), before);
	},
	async '指定日期撞到週一：指定的先發，每週那篇延到週二 12:30'() {
		put('A');
		put('[指定 2026-12-21] C');
		await ready(['A', '[指定 2026-12-21] C']);
		await exec(MON);
		assert(isDone('[指定 2026-12-21] C'));
		assert.equal(st('A').schedule.date, '2026-12-22');
		await exec('2026-12-21T13:30:00');
		await exec('2026-12-22T09:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-22T12:30:00');
		assert(isDone('A'));
	},
	async '加發錯過後開機補發，一天一篇，快過期的先發'() {
		put('[指定 2026-12-22] C');
		put('[指定 2026-12-23] D', { files: note('2026-12-31 18:00') });
		await ready(['[指定 2026-12-22] C', '[指定 2026-12-23] D']);
		await exec('2026-12-29T09:30:00');
		assert(isDone('[指定 2026-12-23] D'));
		await exec('2026-12-29T13:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-30T12:30:00');
		assert(isDone('[指定 2026-12-22] C'));
	},
	async '當天指定的優先於要補發的，即使後者較快過期'() {
		put('[指定 2026-12-22] C', { files: note('2026-12-31 18:00') });
		put('[指定 2026-12-29] D');
		await ready(['[指定 2026-12-22] C', '[指定 2026-12-29] D']);
		await exec('2026-12-29T12:30:00');
		assert(isDone('[指定 2026-12-29] D'));
		assert(!isDone('[指定 2026-12-22] C'));
	},
	async '發布途中原資料夾被改，仍使用審核過的副本'() {
		put('A', { photos: 2 });
		await ready(['A']);
		rule = (k) => {
			if (k !== 'POST PG/photos') return;
			fs.writeFileSync(base + '/A/2.jpg', jpg(99));
			fs.writeFileSync(base + '/A/text.txt', '沒審核的文案');
		};
		await exec(MON);
		assert.deepEqual(uploaded(), [1, 2]);
		assert(calls.find((c) => c.key === FEED).utf.includes('測試文案'));
	},
	async '改標記會改日期，不用重審'() {
		put('A');
		await ready(['A']);
		fs.renameSync(base + '/A', base + '/[指定 2026-12-23] A');
		await exec(MON);
		assert.equal(calls.length, 0);
		await exec('2026-12-23T12:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '標記寫錯時不發並說明'() {
		const names = ['[指定 1-5] A', '[指定 2027-02-30] B', '[指定 2027-01-05][指定 2027-01-06] C', '[指定] D', '[指定 明天] E'];
		const formats = ['[指定 2027.01.05] F', '【指定 2027 1 5】 G', '[指定 2027年01月05日] H', '[指定２０２７-０１-０５] I', '[指定 ２０２７-０１-０５] J', '[指定-2027-01-05] K', '[指定：2027-01-05] L',
			'[指定=2027-01-05] M', '【指定＝２０２７-０１-０５】N', '[指定_2027-01-05] O', '[指定（2027-01-05）] P'];
		[...names, ...formats].forEach((name) => put(name));
		const o = await exec(MON);
		for (const name of names) assert.match(row(o, name).說明, /標記有誤/, name);
		for (const name of formats) assert.match(row(o, name).說明, /標記有誤：日期要用半形數字/, name);
		assert.doesNotMatch(row(o, '[指定 明天] E').說明, /日期要用/);
	},
	async '上一篇補發另一平台時，不影響當天的新貼文'() {
		put('A');
		put('[指定 2026-12-22] C');
		await ready(['A', '[指定 2026-12-22] C']);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON);
		rule = null;
		await exec('2026-12-22T12:30:00');
		assert(isDone('[指定 2026-12-22] C'));
		await exec('2026-12-22T13:30:00');
		assert(isDone('A'));
	},
	// ---------- 最晚發布時間 ----------
	async '過期不發，也不占名額'() {
		put('A', { files: note('2026/12/21 12：00') });
		put('B');
		put('[指定 2026-12-22] C', { files: note('2026-12-22 18:00') });
		await ready(['B', '[指定 2026-12-22] C']);
		assert.equal(row(await exec('2026-12-21T09:30:00'), 'B').預定日期, '2026-12-21');
		const o = await exec('2026-12-22T18:30:00');
		assert.equal(row(o, '[指定 2026-12-22] C').狀態, '已過期');
		assert.equal(row(o, 'A').狀態, '已過期');
		assert(isDone('B'));
		assert.equal(cnt(FEED), 1);
	},
	async '準備照片途中過期，兩邊都不送出'() {
		put('[指定 2026-12-22] C', { files: note('2026-12-22 13:00') });
		await ready(['[指定 2026-12-22] C']);
		rule = (k) => {
			if (k === 'POST IG/media') clock = T('2026-12-22T13:01:00');
		};
		await exec('2026-12-22T12:59:00');
		assert.equal(cnt('POST IG/media'), 1);
		assert.equal(cnt(FEED) + cnt(PUB), 0);
	},
	async '宣傳沒填或填錯最晚發布時間會說明'() {
		put('A', { files: note('') });
		put('B', { files: note('額滿為止') });
		put('[指定 2026-12-24] C', { files: note('2026-12-24 09:00') });
		put('D', { files: note('', '成果') });
		const o = await exec(MON);
		assert.match(row(o, 'A').說明, /必須填寫/);
		assert.match(row(o, 'B').說明, /無法辨識/);
		assert.match(row(o, '[指定 2026-12-24] C').說明, /早於指定日期/);
		assert.equal(row(o, 'D').狀態, '待審核');
	},
	async 'FB 發出後、IG 送出前過期，IG 不送出'() {
		const name = '[指定 2026-12-22] C';
		put(name, { files: note('2026-12-22 13:00') });
		await ready([name]);
		rule = (k) => {
			if (k === FEED) clock = T('2026-12-22T13:01:00');
		};
		await exec('2026-12-22T12:59:00');
		rule = null;
		const o = await exec('2026-12-22T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(cnt(PUB), 0);
		assert.equal(row(o, name).狀態, '部分發布（已逾期）');
	},
	// ---------- Codex 審查後補上的情境 ----------
	async '狀態欄位互相矛盾時停下來'() {
		const name = '[指定 2027-01-05] A';
		const changes = [
			(s) => (s.schedule.date = ''),
			(s) => (s.schedule.week = '2026-12-21'),
			(s) => Object.assign(s.schedule, { kind: 'weekly', date: '2026-12-21', week: '' }),
			(s) => Object.assign(s.schedule, { kind: 'weekly', date: '2026-12-21', week: '2026-12-22' }),
			(s) => (s.attempts = -1),
		];
		put(name);
		await ready([name]);
		const good = fs.readFileSync(`${base}/${name}/status.json`);
		for (const change of changes) {
			edit(name, 'status.json', good);
			setStatus(name, change);
			const o = await exec(MON);
			assert.equal(row(o, name).狀態, '需人工確認', String(change));
		}
		assert.equal(calls.length, 0);
	},
	async '不刪除使用者放在同名資料夾裡的檔案'() {
		put('A');
		for (const d of ['送審副本-v1', '送審副本-v舊稿']) {
			fs.mkdirSync(`${base}/A/${d}`);
			fs.writeFileSync(`${base}/A/${d}/原稿.txt`, 'x');
		}
		settle('A');
		await exec('2026-12-21T09:30:00');
		edit('A', 'text.txt', '第二版');
		await exec('2026-12-21T10:30:00');
		assert.equal(st('A').review.version, 3);
		assert(!fs.existsSync(base + '/A/送審副本-v2'));
		for (const d of ['送審副本-v1', '送審副本-v舊稿']) assert(fs.existsSync(`${base}/A/${d}/原稿.txt`));
	},
	async '上傳途中副本也被改，仍發出審核過的內容'() {
		put('A', { photos: 2 });
		await ready(['A']);
		rule = (k) => {
			if (k === 'POST PG/photos')
				for (const d of ['A', 'A/送審副本-v1'])
					fs.writeFileSync(`${base}/${d}/${d === 'A' ? '2' : '02'}.jpg`, jpg(99));
		};
		await exec(MON);
		assert.deepEqual(uploaded(), [1, 2]);
	},
	async '上傳跨過午夜，隔天不會再發一篇'() {
		put('[指定 2026-12-21] A');
		put('[指定 2026-12-22] B');
		await ready(['[指定 2026-12-21] A', '[指定 2026-12-22] B']);
		rule = (k) => {
			if (k === 'POST IG/media') clock = T('2026-12-22T00:01:00');
		};
		await exec('2026-12-21T23:59:00');
		rule = null;
		await exec('2026-12-22T12:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-23T12:30:00');
		assert.equal(cnt(FEED), 2);
	},
	async '過期讓出名額後再延長期限，同一週仍只有一篇'() {
		put('A', { files: note('2026-12-21 13:00') });
		await exec('2026-12-21T09:30:00');
		put('B');
		await exec('2026-12-21T13:30:00');
		assert.equal(st('B').schedule.week, '2026-12-21');
		edit('A', 'note.txt', note('2027-01-31 18:00')['note.txt']);
		await exec('2026-12-21T14:30:00');
		assert.equal(st('A').schedule.week, '2026-12-28');
	},
	async '排定後素材壞掉，到發布時間才讓出那一週'() {
		put('A');
		await ready(['A']);
		fs.unlinkSync(base + '/A/text.txt');
		put('B');
		await exec('2026-12-21T10:30:00');
		assert.equal(st('A').schedule.week, '2026-12-21');
		assert.equal(st('B').schedule.week, '2026-12-28');
		put('C');
		await exec(MON);
		assert.equal(st('A').schedule.week, '');
		assert.equal(st('C').schedule.week, '2026-12-21');
	},
	async '週日有到期的新貼文時，仍會補發另一個平台'() {
		const name = '[指定 2026-12-27] B';
		put('A');
		put(name);
		await exec('2026-12-21T09:30:00');
		approve(name);
		await exec('2026-12-27T11:30:00');
		approve('A');
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec('2026-12-27T12:30:00');
		assert.equal(st(name).fb.state, 'done');
		rule = null;
		await exec('2026-12-27T13:30:00');
		assert(isDone(name));
		assert.equal(cnt(FEED), 1);
	},
	async '延到今天的指定貼文，不會搶走今天指定的'() {
		const [A, B, C] = ['[指定 2026-12-22] A', '[指定 2026-12-22] B', '[指定 2026-12-23] C'];
		put(A, { files: note('2026-12-22 18:00') });
		put(B, { files: note('2026-12-24 18:00') });
		put(C);
		await ready([A, B, C]);
		await exec('2026-12-22T12:30:00');
		assert(isDone(A));
		await exec('2026-12-23T12:30:00');
		assert(isDone(C));
		await exec('2026-12-24T12:30:00');
		assert(isDone(B));
	},
	async '標記缺括號、note.txt 漏冒號時停下來'() {
		const names = ['[指定 2027-01-05 A', '【指定 2027-01-05 B', '[指定 2027-01-05] [指定 2027-01-06 C', '[指定 2027-01-05 【霧峰】 F', '[指定 2027-01-05] 指定 2027-01-06] G', '活動 [指定', '封面【   指定', '[指定 2027-01-05] 花絮【指定', '【成果展 指定 2027-01-05] H', '[指定 2027-01-05] 【花絮 指定 2027-01-06] I', '[指定 2027-01-05] [指定=2027-01-06] J'];
		names.forEach((name) => put(name));
		put('D', { files: { 'note.txt': '類型 宣傳\n最晚發布時間 2026-12-20 18:00' } });
		put('E', { files: { 'note.txt': '類型（宣傳／成果）：成果\n最晚發布時間（例如 2027-01-14 18:00）：\n重點：有冒號' } });
		const o = await exec(MON);
		for (const name of names) assert.match(row(o, name).說明, /標記有誤/, name);
		assert.match(row(o, 'D').說明, /要加冒號/);
		assert.equal(row(o, 'E').狀態, '待審核');
	},
	async '已通過但整週沒開機，隔週直接發，不用重審也不會一次補好幾篇'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		await exec('2027-03-03T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(st('A', true).review.version, 1);
		await exec('2027-03-04T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '發布日改成週三或週日，跨年也正確'() {
		for (const [weekday, date, next] of [['3', '2026-12-30', '2027-01-06'], ['7', '2027-01-03', '2027-01-10']]) {
			for (const name of ['A', 'B']) put(name + weekday);
			const env = { PUBLISH_WEEKDAY: weekday };
			await exec('2026-12-28T09:30:00', env);
			assert.equal(st('A' + weekday).schedule.date, date);
			assert.equal(st('B' + weekday).schedule.date, next);
			approve('A' + weekday);
			await exec(`${date}T12:29:00`, env);
			assert(!isDone('A' + weekday));
			await exec(`${date}T12:30:00`, env);
			assert(isDone('A' + weekday));
			removeDir(`${base}/B${weekday}`);
			removeDir(`${base}/已發布/A${weekday}`);
		}
	},
	async '早上開機有漏發的貼文時，仍保留給今天指定的'() {
		const [A, B] = ['[指定 2026-12-22] A', '[指定 2026-12-23] B'];
		put(A);
		put(B, { files: note('2026-12-23 20:00') });
		await ready([A, B]);
		await exec('2026-12-23T09:30:00');
		assert.equal(calls.length, 0);
		await exec('2026-12-23T12:30:00');
		assert(isDone(B));
		await exec('2026-12-24T12:30:00');
		assert(isDone(A));
	},
	async '今天指定的還沒通過時，不擋其他貼文'() {
		put('[指定 2026-12-22] A');
		put('[指定 2026-12-23] B');
		await ready(['[指定 2026-12-22] A']);
		await exec('2026-12-23T09:30:00');
		assert(isDone('[指定 2026-12-22] A'));
	},
	async '標記只有右括號也停下來，一般名稱不受影響'() {
		const bad = ['指定 2027-01-05] A', '指定 2027-01-05】 B', '指定 2027.01.05] C', '指定 2027年01月05日】D', '指定2027年1月5日] E', '指定 ２０２７年０１月０５日】F', '指定 -2027-01-05] G', '指定 .2027.01.05］H', '指定：2027-01-05] I', '指定 2027-01-05 J', '指定2027-01-05 成果展 K',
			'成果展【場地指定 2027】 L', '[霧峰 指定 2027 走讀] M', '成果展【場地[霧峰]指定 2027】 N',
			'指定=2027-01-05] O', '指定_2027-01-05 成果展 P', '[指定 2027-01-05] 花絮 指定＝2027-01-06 Q'];
		const good = ['指定席活動', '2027 [霧峰] 走讀', '不指定日期', '[指定席] 音樂會', '【指定動作】成果展', '［指定曲］合唱', '【活動[指定席]音樂會】', 'Designated 指定Area', '[指定席] [指定 2027-01-05] 音樂會'];
		[...bad, ...good].forEach((name) => put(name));
		const o = await exec(MON);
		for (const name of bad) assert.match(row(o, name).說明, /標記有誤/, name);
		for (const name of good.slice(0, -1)) assert(['待審核', '排隊中'].includes(row(o, name).狀態) && !/標記有誤/.test(row(o, name).說明), name);
		assert.equal(row(o, '[指定席] [指定 2027-01-05] 音樂會').預定日期, '2027-01-05');
	},
	async 'note.txt 內文以「類型」開頭不會被誤擋'() {
		put('A', { files: { 'note.txt': '類型：故事\n重點：\n類型多元的地方活動吸引許多居民\n最晚發布時間還沒決定' } });
		put('B', { files: { 'note.txt': '類型 ：故事\n最晚發布時間 (例如 2027-01-14 18:00) : 2027-01-31 18:00' } });
		put('C', { files: { 'note.txt': '最晚發布時間2026-12-20 18:00' } });
		const o = await exec(MON);
		assert.equal(row(o, 'A').狀態, '待審核');
		assert.equal(row(o, 'B').狀態, '待審核');
		assert.match(row(o, 'C').說明, /要加冒號/);
	},
	async '快過期的補發先處理，新貼文下一次再發'() {
		const [A, B] = ['[指定 2026-12-22] A', '[指定 2026-12-23] B'];
		put(A, { files: note('2026-12-23 13:00') });
		put(B);
		await ready([A, B]);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec('2026-12-22T12:30:00');
		rule = null;
		await exec('2026-12-23T12:30:00');
		assert(isDone(A));
		assert(!isDone(B));
		await exec('2026-12-23T13:30:00');
		assert(isDone(B));
	},
	// ---------- 照片檢查和轉檔 ----------
	async 'SHA-256 和標準實作一致'() {
		const source = codeOf('檢查並發布');
		const code = source.slice(source.indexOf('const SHA_CONSTANTS'), source.indexOf('// ---------- 照片'));
		const sha256 = vm.runInNewContext(`${code}; sha256`, { Buffer });
		for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 300001]) {
			const content = crypto.randomBytes(size);
			assert.equal(sha256(content), crypto.createHash('sha256').update(content).digest('hex'), String(size));
		}
	},
	async 'HEIC、PNG、JPG 都轉成依序命名的 JPG，原檔不動'() {
		const files = { '1.HEIC': heic(1), '2.png': png(1000, 1000), '3.jpeg': jpg(3), '10.jpg': heic(4) };
		put('A', { photos: 0, files });
		await ready(['A']);
		assert.deepEqual(fs.readdirSync(base + '/A/送審副本-v1').sort(), ['01.jpg', '02.jpg', '03.jpg', '04.jpg', 'text.txt']);
		for (const [name, content] of Object.entries(files)) assert(fs.readFileSync(`${base}/A/${name}`).equals(content));
		await exec(MON);
		assert.deepEqual(uploaded(), [1, 7, 3, 4]);
		assert.equal(fs.readdirSync(base + '/.convert').length, 0);
	},
	async '送審後改副本的照片、換掉原檔或只改檔名都會重新送審'() {
		const changes = {
			A: () => fs.writeFileSync(base + '/A/送審副本-v1/01.jpg', jpg(50)),
			B: () => edit('B', '1.heic', heic(51)),
			C: () => fs.renameSync(base + '/C/1.heic', base + '/C/9.heic'),
			D: () => fs.writeFileSync(base + '/D/送審副本-v1/多的.txt', 'x'),
		};
		for (const k of Object.keys(changes)) put(k, { photos: 0, files: { '1.heic': heic(1) } });
		await ready(Object.keys(changes));
		for (const k of Object.keys(changes)) {
			changes[k]();
			settle(k);
		}
		await exec('2027-01-20T09:30:00');
		assert.equal(calls.length, 0);
		for (const k of Object.keys(changes)) {
			assert.equal(st(k).review.version, 2, k);
			assert.equal(st(k).review.approved, null);
		}
	},
	async '上一版只有 review 沒有雜湊值時，重新送審'() {
		put('A');
		await ready(['A']);
		setStatus('A', (s) => {
			delete s.review.source;
			delete s.review.copy;
		});
		await exec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.version, 2);
	},
	async '一張轉檔失敗，整篇不送審並說明，下一篇照常'() {
		put('A', { photos: 3 });
		put('B');
		for (const step of ['縮小', '存檔']) {
			convertRule = (at, content) => (at === step && seedOf(content) === 2 ? null : undefined);
			const o = await exec('2026-12-21T09:30:00');
			assert.equal(row(o, 'A').狀態, '素材有問題');
			assert.match(row(o, 'A').說明, /2\.jpg 無法轉成 JPG/);
			assert(!fs.existsSync(base + '/A/status.json'));
			assert.deepEqual(fs.readdirSync(base + '/A').filter((f) => f.startsWith('送審副本')), []);
			fs.unlinkSync(base + '/.convert-log.json');
		}
		assert.equal(st('B').review.version, 1);
	},
	async '轉檔失敗後不會每小時重試，一天後或換照片才再試'() {
		let tries = 0;
		convertRule = (at) => {
			if (at === '縮小') tries++;
			return null;
		};
		put('A');
		for (const t of ['T09:30:00', 'T10:30:00', 'T11:30:00']) await exec('2026-12-21' + t);
		assert.equal(tries, 1);
		await exec('2026-12-22T09:31:00');
		assert.equal(tries, 2);
		convertRule = null;
		edit('A', '1.jpg', Buffer.concat([jpg(5), Buffer.alloc(3)]));
		await exec('2026-12-22T10:30:00');
		assert.equal(st('A').review.version, 1);
	},
	async '轉出的 JPG 不完整、太大、尺寸或色彩不對都不送審'() {
		const bad = {
			截斷: (c) => c.subarray(0, c.length - 2),
			空檔: () => Buffer.alloc(0),
			畸形: () => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 2]),
			不是JPG: () => png(1000, 1000),
			太長: () => jpg(1, 3000, 3000),
			太直: () => jpg(1, 700, 1000),
			太橫: () => jpg(1, 2000, 1000),
			CMYK: () => jpg(1, 1000, 1000, { components: 4 }),
			超過8MB: (c) => Buffer.concat([c.subarray(0, -2), Buffer.alloc(8 * 1024 * 1024), c.subarray(-2)]),
		};
		for (const [name, change] of Object.entries(bad)) {
			put(name);
			convertRule = (at, content) => (at === '存檔' ? change(content) : undefined);
			const o = await exec('2026-12-21T09:30:00');
			assert.match(row(o, name).說明, /無法轉成 JPG/, name);
			assert(!fs.existsSync(`${base}/${name}/status.json`));
			removeDir(`${base}/${name}`);
		}
	},
	async '移除 GPS 等資訊，放回原本的色彩描述檔'() {
		const icc = (text) => segment(0xe2, Buffer.from(`ICC_PROFILE\0\x01\x01${' '.repeat(16)}RGB ${text}`, 'latin1'));
		const gps = [segment(0xe1, Buffer.from('Exif GPS')), segment(0xfe, Buffer.from('秘密註解')), segment(0xed, Buffer.from('IPTC 姓名'))];
		put('A', { photos: 0, files: { '1.jpg': jpg(1, 1000, 1000, { extra: [...gps, icc('ORIGINAL-P3')] }) } });
		convertRule = (at) => (at === '存檔' ? Buffer.concat([jpg(1, 1000, 1000, { extra: [...gps, icc('sRGB')] }), Buffer.from('尾端 GPS')]) : undefined);
		await exec('2026-12-21T09:30:00');
		const out = fs.readFileSync(base + '/A/送審副本-v1/01.jpg');
		for (const text of ['GPS', '秘密註解', 'IPTC', 'sRGB']) assert(!out.includes(text), text);
		assert(out.includes('JFIF') && out.includes('ORIGINAL-P3'));
		assert.equal(out[out.length - 3], 1);
	},
	async '白邊：符合 IG 比例，同一篇和第一張一致，不超過 2048'() {
		const cases = [
			[[1536, 2048], [2048, 1536]],
			[[2048, 1536], [1536, 2048], [2048, 307], [400, 400]],
			[[2048, 307], [307, 2048]],
			[[1638, 2048], [2048, 2048]],
			[[2048, 1072], [100, 2048]],
			[[1080, 1350], [1080, 1350]],
			[[795, 1000]],
			[[330, 200], [200, 330]],
		];
		for (const sizes of cases) {
			put('A', { photos: 0, files: Object.fromEntries(sizes.map(([w, h], i) => [`${i}.jpg`, jpg(i + 1, w, h)])) });
			const o = await exec('2026-12-21T09:30:00');
			assert.equal(row(o, 'A').狀態, '待審核', JSON.stringify(sizes));
			const made = lastBorders.map(({ json }) => json);
			made.forEach((m, i) => {
				const ratio = m.width / m.height;
				assert(ratio >= 0.8 && ratio <= 1.91 && Math.max(m.width, m.height) <= 2048);
				assert(Math.abs(ratio / (made[0].width / made[0].height) - 1) < 0.02);
				const [w, h] = sizes[i];
				const scale = [m.width / (w + m.borderWidth * 2), m.height / (h + m.borderHeight * 2)];
				assert(scale.every((x) => x <= 1.002) && Math.abs(scale[0] / scale[1] - 1) < 0.02, '不可變形或放大');
				assert(!m.borderWidth || !m.borderHeight);
			});
			removeDir(base + '/A');
		}
		// 手機直拍 3:4 補左右，剛好 4:5 不補
		put('A', { photos: 0, files: { '1.jpg': jpg(1, 1536, 2048) } });
		put('B', { photos: 0, files: { '1.jpg': jpg(1, 1080, 1350) } });
		await exec('2026-12-21T09:30:00');
		assert.deepEqual(lastBorders.map(({ json }) => [json.borderWidth, json.borderHeight, json.width, json.height]), [[52, 0, 1640, 2048], [0, 0, 1080, 1350]]);
	},
	async '不支援或壞掉的照片會說明原因'() {
		const bad = {
			'x.jfif': [jpg(1), /不支援的檔案：x\.jfif/],
			'x.avif': ['1', /不支援的檔案/],
			'x.MOV': ['1', /不支援的檔案/],
			'a.heic': [heic(1, 'avif'), /內容不是 JPG、PNG 或 HEIC/],
			'b.jpg': ['GIF89a 假的', /內容不是/],
			'c.jpg': [jpg(1).subarray(0, -2), /不完整或已損壞/],
			'd.jpg': [jpg(1, 1000, 1000, { components: 4 }), /CMYK/],
			'e.png': [png(20000, 20000), /1 億像素/],
			'g.heic': [Buffer.concat([heic(1), Buffer.from([0, 0, 0, 20]), Buffer.from('ispe'), Buffer.alloc(4), Buffer.from([0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20])]), /1 億像素/],
			'h.jpg': [Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 2]), /不完整或已損壞/],
			'i.heic': [Buffer.from('\0\0\0\x14ftypmif1heicmif1後面', 'latin1'), /內容不是/],
			'f.jpg': [Buffer.concat([jpg(1), Buffer.alloc(50 * 1024 * 1024)]), /50MB/],
			'1.heic': [heic(1), /1\.heic、1\.jpg 可能是同一張/],
		};
		Object.entries(bad).forEach(([f, [content]], i) => put('A' + i, { files: { [f]: content } }));
		const o = await exec('2026-12-21T09:30:00');
		Object.values(bad).forEach(([, reason], i) => assert.match(row(o, 'A' + i).說明, reason));
		assert.equal(fs.readdirSync(base).filter((f) => f === '.convert').length, 0);
	},
	async '原檔超過 8MB 可以轉檔'() {
		put('A', { photos: 0, files: { '1.jpg': Buffer.concat([jpg(1), Buffer.alloc(9 * 1024 * 1024)]) } });
		convertRule = (at) => (at === '縮小' ? jpg(1) : undefined);
		await exec('2026-12-21T09:30:00');
		assert.equal(st('A').review.version, 1);
	},
	async '轉檔期間原檔被改，不用舊的結果送審'() {
		put('A');
		convertRule = (at) => {
			if (at === '存檔') edit('A', '1.jpg', jpg(88));
		};
		await exec('2026-12-21T09:30:00');
		assert(!fs.existsSync(base + '/A/status.json'));
		convertRule = null;
		await exec('2026-12-21T10:30:00');
		approve('A');
		await exec(MON);
		assert.deepEqual(uploaded(), [88]);
	},
	async '轉檔時當機：不留半成品，3 次後停下並輪到下一篇'() {
		put('A');
		put('B');
		const crash = (time) => {
			clock = T(time);
			return runNode('檢查並發布', {}, {});
		};
		await crash('2026-12-21T07:00:00');
		assert(!fs.existsSync(base + '/.lock'));
		assert(!fs.existsSync(base + '/A/status.json'));
		// 中斷過的先單獨轉，不拖累其他貼文
		for (const t of ['07:10', '07:20']) {
			const o = await crash(`2026-12-21T${t}:00`);
			assert.deepEqual(o[0].json.convert.posts.map((p) => p.name), ['A']);
		}
		const o = await exec('2026-12-21T08:30:00');
		assert.match(row(o, 'A').說明, /連續 3 次沒有完成/);
		assert.equal(st('B').review.version, 1);
		assert.deepEqual(fs.readdirSync(base + '/.convert'), []);
	},
	async '轉檔當機不影響已通過的貼文發布'() {
		put('A');
		await ready(['A']);
		put('B');
		clock = T(MON);
		const o = await runNode('檢查並發布', {}, {});
		assert.equal(cnt(FEED), 1);
		assert.equal(o[0].json.convert.posts[0].name, 'B');
	},
	async '兩次檢查重疊時，同一篇只建立一個送審版本'() {
		put('A');
		clock = T('2026-12-21T09:30:00');
		const [a] = await runNode('檢查並發布', {}, {});
		await exec('2026-12-21T09:31:00');
		approve('A');
		const out = await runNode('完成送審', {}, { $: () => ({ first: () => a }), $input: { all: () => [a] } });
		assert.equal(st('A').review.version, 1);
		assert.equal(st('A').review.approved, 1);
		assert.equal(row(out, 'A').審核狀態, '已通過（第 1 版）');
	},
	async '完成送審時鎖住就略過，不寫入'() {
		put('A');
		convertRule = (at) => {
			if (at === '存檔') fs.writeFileSync(base + '/.lock', String(clock));
		};
		const o = await exec('2026-12-21T09:30:00');
		assert.equal(o[0].json.updateOverview, false);
		assert(!fs.existsSync(base + '/A/status.json'));
		assert(fs.existsSync(base + '/.lock'));
	},
	async '一次最多轉 30 張，其餘下次再轉'() {
		for (const k of 'ABCD') put(k, { photos: 10 });
		const o = await exec('2026-12-21T09:30:00');
		assert.equal(row(o, 'C').狀態, '待審核');
		assert.equal(row(o, 'D').狀態, '待轉檔');
		await exec('2026-12-21T10:30:00');
		assert.equal(st('D').review.version, 1);
	},
	async '試跑：手動執行才轉檔，排程執行不轉'() {
		put('A');
		let count = 0;
		convertRule = () => void count++;
		const auto = await exec('2026-12-21T09:30:00', { DRY_RUN: 'true' }, '', { $execution: { mode: 'trigger' } });
		assert.equal(count, 0);
		assert.match(row(auto, 'A').說明, /手動執行才會轉檔/);
		const manual = await exec('2026-12-21T09:31:00', { DRY_RUN: 'true' });
		assert.equal(count, 2);
		assert(manual[0].json.結果.some((x) => /1 張照片轉檔成功/.test(x)));
		assert.deepEqual(fs.readdirSync(base + '/A').sort(), ['1.jpg', 'text.txt']);
		assert.deepEqual(fs.readdirSync(base + '/.convert'), []);
	},
	async '副本寫到一半失敗，不留半成品也不更新狀態'() {
		put('A');
		fs.mkdirSync(base + '/A/status.json.tmp');
		settle('A');
		const o = await exec('2026-12-21T09:30:00');
		assert.match(row(o, 'A').說明, /無法儲存送審資料/);
		assert(!fs.existsSync(base + '/A/送審副本-v1'));
		assert(!fs.existsSync(base + '/A/status.json'));
	},
	async '前面幾篇一直存不進去，後面的仍會送審'() {
		for (const k of 'ABC') {
			put(k, { photos: 10 });
			fs.mkdirSync(`${base}/${k}/status.json.tmp`);
			settle(k);
		}
		put('D');
		let o;
		for (let i = 10; i < 22; i++) o = await exec(`2026-12-20T${i}:30:00`);
		assert.match(row(o, 'A').說明, /連續 3 次沒有完成/);
		assert.equal(st('D').review.version, 1);
	},
	async '中斷兩次後，第三次轉檔成功仍會送審'() {
		put('A');
		for (const t of ['07:00', '07:10']) {
			clock = T(`2026-12-21T${t}:00`);
			await runNode('檢查並發布', {}, {});
		}
		await exec('2026-12-21T07:20:00');
		assert.equal(st('A').review.version, 1);
	},
	async '刪不掉的舊暫存檔不擋其他照片轉檔'() {
		fs.mkdirSync(base + '/.convert/1-abc/子資料夾', { recursive: true });
		put('A');
		await exec('2026-12-21T09:30:00');
		assert.equal(st('A').review.version, 1);
	},
	async '發布前一刻新增照片或撤回通過，都不發布'() {
		const changes = {
			A: () => fs.writeFileSync(base + '/A/2.jpg', jpg(2)),
			B: () => setStatus('B', (s) => (s.review.approved = null)),
		};
		for (const [k, change] of Object.entries(changes)) {
			put(k);
			await ready([k]);
			onceBeforePublish = change;
			await exec(MON);
			assert.equal(onceBeforePublish, null);
			assert.equal(calls.length, 0, k);
			removeDir(`${base}/${k}`);
		}
	},
	async '每個轉檔方塊出錯都會繼續走到完成送審'() {
		let name = '列出照片';
		const path = [];
		while (name !== '完成送審') {
			name = WF.connections[name].main[0][0].node;
			path.push(name);
			if (name === '完成送審') break;
			const node = WF.nodes.find((x) => x.name === name);
			assert.equal(node.onError, 'continueRegularOutput', name);
			assert.equal(node.alwaysOutputData, true, name);
		}
		assert.equal(path.length, 6);
		assert.equal(WF.connections['有照片要轉檔？'].main[1][0].node, '完成送審');
	},
	// ---------- Discord 審核和通知 ----------
	async '送審訊息：預定日期、預覽圖、文案、原始重點、提醒和圖示，只貼一次'() {
		put('A', { photos: 2, files: { 'note.txt': '# 說明\n類型：成果\n重點：社區導覽\n' } });
		await submitted();
		const m = review('A');
		assert.match(m.content, /12\/21（一）12:30/);
		assert.match(m.content, /通過表示照片已取得公開同意/);
		assert.deepEqual(seeds(m), [1, 2]);
		assert.deepEqual(m.attachments.map((a) => a.filename), ['01.jpg', '02.jpg']);
		assert.equal(m.embeds[0].description, '測試文案 😀\n#標籤');
		assert.match(m.embeds[1].description, /重點：社區導覽/);
		assert(!m.embeds[1].description.includes('說明'));
		const mine = [...m.reactions.values()].filter((x) => x.users.has(BOT)).map((x) => strip(x.name)).sort();
		assert.deepEqual(mine, ['⏭', '✅', '❌', '🔄'].sort());
		await dsync('2026-12-21T09:37:00');
		await dexec('2026-12-21T10:30:00');
		assert.equal(reviews().length, 1);
		assert.equal(calls.length, 0);
		assert(dc.calls.every((c) => c.auth === 'Bot DT' && /^DiscordBot \(/.test(c.ua)));
	},
	async '按 ✅ 通過後發布，回覆預定時間，發布成功通知附連結'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').review.approved, 1);
		assert.equal(said(/已通過，預計 12\/21（一）12:30 發布/), 1);
		await dexec(MON);
		assert(isDone('A'));
		await dsync('2026-12-21T12:32:00');
		const done = botTexts().find((t) => t.includes('已發布「A」'));
		assert(done.startsWith(`<@${USER}>`) && done.includes('fblink') && done.includes('iglink'), done);
		await dsync('2026-12-21T12:37:00');
		assert.equal(said(/已發布「A」/), 1);
	},
	async 'Bot 自己和其他人的圖示都不算通過'() {
		put('A');
		await submitted();
		react(review('A'), '✅', OTHER);
		await dexec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.approved, null);
	},
	async '發布前取消 ✅ 就撤回通過，不發布'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		unreact(m, '✅');
		await dexec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.approved, null);
		await dsync('2026-12-21T12:32:00');
		assert.equal(said(/已撤回通過/), 1);
	},
	async '開機後先讀 Discord：關機期間按的 ✅ 當次就能發布'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dexec(MON);
		assert.equal(cnt(FEED), 1);
	},
	async '同時 ✅ 和 ❌ 停下詢問，只問一次；拿掉 ❌ 才通過'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		react(m, '❌');
		await dsync('2026-12-21T09:37:00');
		await dsync('2026-12-21T09:42:00');
		const o = await dexec(MON);
		assert.equal(calls.length, 0);
		assert.match(row(o, 'A').審核狀態, /圖示衝突/);
		assert.equal(said(/只留一個/), 1);
		unreact(m, '❌');
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '⏭️ 這次不發：讓出這週、排到之後，取消 ⏭️ 再按 ✅ 才發'() {
		put('A');
		put('B');
		await submitted();
		const m = review('A');
		react(m, '⏭️');
		await dsync('2026-12-21T09:37:00');
		assert.deepEqual([st('A').schedule.week, st('A').schedule.skip], ['', '2026-12-21']);
		assert.equal(said(/這次不發/), 1);
		await dexec('2026-12-21T10:30:00');
		assert.equal(st('A').schedule.week, '2027-01-04');
		assert.equal(st('B').schedule.week, '2026-12-28');
		await dexec(MON);
		assert.equal(calls.length, 0);
		unreact(m, '⏭️');
		react(m, '✅');
		await dsync('2026-12-21T12:37:00');
		assert.equal(st('A').schedule.skip, '2026-12-21');
		await dexec('2027-01-04T12:30:00');
		assert(isDone('A'));
	},
	async '❌ 放棄貼文：不排程、不發布、不提醒，讓出這一週；取消 ❌ 恢復待審核並重新排程'() {
		put('A');
		put('B');
		await submitted();
		const m = review('A');
		react(m, '❌');
		await dsync('2026-12-21T09:37:00');
		assert.equal(said(/已放棄這篇，不會排程也不會發布.*取消 ❌/s), 1);
		let o = await dexec('2026-12-21T10:30:00');
		assert.equal(row(o, 'A').狀態, '已放棄');
		assert.match(row(o, 'A').說明, /要恢復請在論壇貼文取消 ❌/);
		assert.equal(row(o, 'A').審核狀態, '已放棄（第 1 版）');
		assert.equal(st('A').schedule.week, '');
		assert.equal(st('B').schedule.week, '2026-12-28');
		assert(o[0].json.rows.some((r) => r.狀態 === '缺素材' && r.預定日期 === '2026-12-21'), '讓出的週次沒有其他貼文時標示缺素材');
		await dsync('2026-12-21T10:37:00');
		assert.deepEqual(tagOf('A'), ['不發佈']);
		await dexec(MON);
		await dsync('2026-12-21T12:32:00');
		assert.equal(calls.length, 0);
		assert.equal(said(/「A」.*還沒通過審核/), 0);
		unreact(m, '❌');
		await dsync('2026-12-21T12:37:00');
		assert.equal(said(/已恢復這篇，回到待審核/), 1);
		o = await dexec('2026-12-21T13:30:00');
		assert.equal(row(o, 'A').狀態, '待審核');
		assert.equal(st('A').schedule.week, '2026-12-21');
		react(m, '✅');
		await dsync('2026-12-21T13:37:00');
		assert.equal(st('A').review.approved, 1);
		assert.deepEqual(tagOf('A'), ['已通過']);
	},
	async '放棄後輸入意見、「全文：」或按 🔄 都不處理也不呼叫 AI；素材改了不重新送審，取消 ❌ 才送新版本'() {
		put('A');
		await submitted('2026-12-21T09:30:00', GENV);
		const m = review('A');
		react(m, '❌');
		await dsync('2026-12-21T09:37:00', GENV);
		say('改短一點', m);
		say('全文：新的文案', m);
		react(m, '🔄');
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(said(/這篇已放棄（❌），這次沒有處理/), 3);
		assert.equal(gm.calls.length, 0);
		assert(!st('A').ai || !st('A').ai.rewrites, '不用掉重寫次數');
		assert(!fs.existsSync(base + '/A/draft-v1.txt'));
		assert.equal(st('A').discord.decision, 'reject');
		fs.writeFileSync(base + '/A/text.txt', '改過的文案');
		settle('A');
		let o = await dexec('2026-12-21T10:30:00', GENV);
		await dsync('2026-12-21T10:32:00', GENV);
		assert.equal(st('A').review.version, 1, '放棄中素材改了不送新版本');
		assert.equal(row(o, 'A').狀態, '已放棄');
		assert.match(row(o, 'A').說明, /素材有修改/);
		unreact(m, '❌');
		unreact(m, '🔄');
		await dsync('2026-12-21T10:37:00', GENV);
		assert.equal(said(/已恢復這篇/), 1);
		await dexec('2026-12-21T11:30:00', GENV);
		await dsync('2026-12-21T11:32:00', GENV);
		assert.equal(st('A').review.version, 2);
		assert.equal(gm.calls.length, 0);
	},
	async '放棄後刪掉送審訊息或整則論壇貼文：重新貼出但維持放棄，在新訊息按 ✅ 才恢復'() {
		put('A');
		put('B');
		await submitted();
		react(review('A'), '❌');
		react(review('B'), '❌');
		await dsync('2026-12-21T09:37:00');
		dc.msgs.delete(review('A').id);
		const t = threadOf('B');
		dc.threads.delete(t.id);
		for (const [id, m] of dc.msgs) if (m.channel_id === t.id) dc.msgs.delete(id);
		await dsync('2026-12-21T09:42:00');
		await dsync('2026-12-21T09:47:00');
		for (const name of ['A', 'B']) {
			assert.match(review(name).content, /這篇已放棄。要恢復，請在這則按 ✅/, name);
			assert.equal(st(name).discord.keepReject, 1, name);
		}
		const o = await dexec('2026-12-21T10:30:00');
		assert.equal(row(o, 'A').狀態, '已放棄');
		assert.equal(row(o, 'B').狀態, '已放棄');
		assert.equal(st('A').schedule.week, '');
		await dsync('2026-12-21T10:32:00');
		await dexec(MON);
		assert.equal(cnt(FEED), 0);
		assert.equal(said(/已放棄這篇/), 1, '重新貼出時不再回覆（B 的回覆跟著論壇貼文刪掉了）');
		react(review('A'), '✅');
		await dsync('2026-12-21T12:37:00');
		assert.equal(st('A').discord.keepReject, undefined);
		await dexec('2026-12-21T13:30:00');
		assert(isDone('A'));
		react(review('B'), '❌');
		await dsync('2026-12-21T13:37:00');
		assert.equal(st('B').discord.decision, 'reject');
		assert.equal(said(/已放棄這篇/), 1, '在新訊息按 ❌ 不重複回覆');
	},
	async '放棄的貼文累積很多、Discord 呼叫次數不夠時：快要發布的先讀，照常發布；其他篇輪流讀'() {
		const names = Array.from({ length: 55 }, (_, i) => `[指定 ${new Date(Date.UTC(2027, 2, 1 + i)).toISOString().slice(0, 10)}] Z${i}`);
		put('A');
		names.forEach((name) => put(name));
		await dexec('2026-12-21T08:30:00');
		await dexec('2026-12-21T09:00:00');
		for (let i = 0; i < 12; i++) await dsync(`2026-12-21T09:${String(2 + i).padStart(2, '0')}:00`);
		assert(names.every((name) => review(name)), '全部都貼出送審訊息');
		names.forEach((name) => react(review(name), '❌'));
		for (let i = 0; i < 4; i++) await dsync(`2026-12-21T10:${String(2 + i * 5).padStart(2, '0')}:00`);
		assert(names.every((name) => st(name).discord.decision === 'reject'), '輪流讀，每一篇都讀得到');
		react(review('A'), '✅');
		await dsync('2026-12-21T11:02:00');
		assert.equal(st('A').discord.decision, 'approve');
		await dexec(MON);
		assert(isDone('A'));
	},
	async '有排隊中的 AI 重寫要求時按 ❌：取消要求，之後不呼叫 Gemini'() {
		put('A');
		await submitted('2026-12-21T09:30:00', GENV);
		const m = review('A');
		gm.rule = () => [429, { error: { message: 'quota' } }];
		say('改短一點', m);
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert(st('A').ai.request);
		gm.rule = null;
		react(m, '❌');
		await dsync('2026-12-21T09:42:00', GENV);
		assert(!st('A').ai.request);
		assert.equal(st('A').discord.decision, 'reject');
		assert(!st('A').discord.hold);
		await dsync('2026-12-21T11:42:00', GENV);
		assert.equal(gm.calls.length, 1, '額度恢復後也不重寫');
		assert.deepEqual(tagOf('A'), ['不發佈']);
	},
	async '放棄 AI 寫的貼文後改 note.txt：不再請 Gemini 寫初稿'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		await submitted('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		react(review('A'), '❌');
		await dsync('2026-12-21T09:37:00', GENV);
		edit('A', 'note.txt', NOTE_FULL.replace('桐林社區', '甲寅社區'));
		await dexec('2026-12-21T10:30:00', GENV);
		await dexec('2026-12-21T11:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert(!fs.existsSync(`${base}/A/draft-v2.txt`));
	},
	async '記下重寫要求後把 MAX_REWRITES 改成 0：不呼叫 Gemini，這篇維持暫停'() {
		put('A');
		await submitted('2026-12-21T09:30:00', GENV);
		const m = review('A');
		react(m, '✅');
		gm.rule = () => [429, { error: { message: 'quota' } }];
		say('改短一點', m);
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(gm.calls.length, 1);
		gm.rule = null;
		await dsync('2026-12-21T11:42:00', { ...GENV, MAX_REWRITES: '0' });
		assert.equal(gm.calls.length, 1);
		assert(!st('A').ai.request);
		assert.equal(said(/AI 重寫的上限已調整為 0 次/), 1);
		await dexec(MON, { ...GENV, MAX_REWRITES: '0' });
		assert.equal(cnt(FEED), 0, '仍然暫停，不照目前的文案發布');
	},
	async 'MAX_REWRITES=0 時送審訊息不寫「AI 會重寫」'() {
		put('A');
		await submitted('2026-12-21T09:30:00', { ...GENV, MAX_REWRITES: '0' });
		assert(!review('A').content.includes('AI 會重寫'));
		assert(review('A').content.includes('AI 重寫已關閉'));
	},
	async 'Discord 代碼：和頻道同名的 hashtag 換回文字，大小寫照原文，查清單失敗下次再讀'() {
		put('A', { text: '原文 #ABC' });
		await submitted();
		say('全文：新的文案\n#北溝 <#700000000000000001> <#700000000000000002>', review('A'));
		dc.rule = (key) => key === `GET guilds/${GUILD}/channels` && [500, {}];
		await dsync('2026-12-21T09:37:00');
		assert(!fs.existsSync(base + '/A/draft-v1.txt'));
		dc.rule = null;
		await dsync('2026-12-21T09:42:00');
		assert.equal(draftOf('A'), '新的文案\n#北溝 #USR #ABC');
	},
	async 'Discord 代碼：換不回來的頻道、提到的人和自訂表情不換文案，先暫停並說明'() {
		for (const [i, code] of ['<#799999999999999999>', '<@700000000000000003>', '<:smile:700000000000000004>'].entries()) {
			const name = 'A' + i;
			put(name);
			await submitted();
			react(review(name), '✅');
			say('全文：文案 ' + code, review(name));
			await dsync('2026-12-21T09:37:00');
			assert(!fs.existsSync(base + '/' + name + '/draft-v1.txt'), code);
			assert.equal(st(name).review.approved, null);
			assert(dc.calls.some((c) => c.payload && (c.payload.content || '').includes(code)), code);
		}
	},
	async 'Discord 代碼：文案已經有代碼時按 ✅ 不通過也不發布，重新貼「全文：」後可以通過'() {
		put('A', { text: '文案 <#700000000000000001>' });
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').review.approved, null);
		await dexec('2026-12-21T12:30:00');
		assert.equal(st('A').fb.state, 'pending');
		say('全文：文案 <#700000000000000001>', review('A'));
		await dsync('2026-12-21T12:37:00');
		assert.equal(draftOf('A'), '文案 #USR');
		react(review('A'), '✅');
		await dsync('2026-12-21T12:42:00');
		assert.equal(st('A').review.approved, 2);
	},
	async 'Discord 代碼：更新前已通過的，圖示讀取失敗也不會沿用舊的通過發布'() {
		put('A', { text: '文案 <#700000000000000001>' });
		await submitted();
		react(review('A'), '✅');
		const status = st('A');
		status.review.approved = 1;
		Object.assign(status.discord, { decision: 'approve', seen: ['✅'] });
		edit('A', 'status.json', JSON.stringify(status));
		let failed = 0;
		dc.rule = (key) => key.includes('/reactions/') && failed++ < 1 && [500, {}];
		await dexec('2026-12-21T12:30:00');
		assert(failed > 0);
		assert.equal(st('A').fb.state, 'pending');
		assert.equal(st('A').ig.state, 'pending');
	},
	async 'Discord 代碼：查頻道失敗時先不請 AI 重寫，後面的「全文：」不會遺失'() {
		put('A');
		await submitted(undefined, GENV);
		say('短一點', review('A'));
		say('全文：我的文案 <#700000000000000001>', review('A'));
		dc.rule = (key) => key === `GET guilds/${GUILD}/channels` && [500, {}];
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(gm.calls.length, 0);
		dc.rule = null;
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(draftOf('A'), '我的文案 #USR');
		assert.equal(gm.calls.length, 0);
	},
	async 'Discord 代碼：取消 ⏭️ 再按 ✅ 的主題圖卡，恢復空檔後可以用「全文：」修正'() {
		await fillReview();
		edit('A', 'draft-v1.txt', '文案 <#700000000000000001>');
		await dexec('2026-12-21T10:30:00', GENV);
		await dsync('2026-12-21T10:32:00', GENV);
		const m = review('A');
		react(m, '⏭️');
		await dsync('2026-12-21T10:37:00', GENV);
		assert.equal(st('A').schedule.week, '');
		unreact(m, '⏭️');
		react(m, '✅');
		await dsync('2026-12-21T10:42:00', GENV);
		assert.equal(st('A').schedule.week, '2026-12-21');
		assert.equal(st('A').review.approved, null);
		assert.equal(said(/還不能通過/), 1);
		say('全文：文案 <#700000000000000001>', m);
		await dsync('2026-12-21T10:47:00', GENV);
		assert.equal(draftOf('A', 2), '文案 #USR');
	},
	async '回覆「全文：」換文案：不改 text.txt，新版本重新送審，舊訊息失效'() {
		put('A', { photos: 2 });
		await submitted();
		const m1 = review('A');
		react(m1, '✅');
		say('全文：新的文案\n#新標籤', m1);
		await dsync('2026-12-21T09:37:00');
		assert.equal(fs.readFileSync(base + '/A/text.txt', 'utf8'), '測試文案 😀\n#標籤');
		assert.equal(fs.readFileSync(base + '/A/draft-v1.txt', 'utf8'), '新的文案\n#新標籤');
		const s = st('A');
		assert.deepEqual([s.review.version, s.review.approved, s.review.draft], [2, null, 'draft-v1.txt']);
		assert.equal(fs.readFileSync(base + '/A/送審副本-v2/text.txt', 'utf8'), '新的文案\n#新標籤');
		assert(!fs.existsSync(base + '/A/送審副本-v1'));
		const m2 = review('A');
		assert.notEqual(m2.id, m1.id);
		assert.equal(m2.embeds[0].description, '新的文案\n#新標籤');
		assert.deepEqual(seeds(m2), [1, 2]);
		assert.equal(said(/已換成你的文案\*\*\n-\n新的送審訊息稍後會貼在這裡/), 1);
		await dexec(MON);
		await dexec('2026-12-21T13:30:00');
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.version, 2);
		react(m2, '✅');
		await dexec('2026-12-21T14:30:00');
		assert(calls.find((c) => c.key === FEED).utf.includes('新的文案'));
		assert(!calls.find((c) => c.key === FEED).utf.includes('測試文案'));
		assert.deepEqual(uploaded(), [1, 2]);
	},
	async '換過文案後又改 text.txt，改用 text.txt 重新送審；改 draft 也會重新送審'() {
		put('A');
		put('B');
		await submitted();
		for (const k of ['A', 'B']) say('全文：草稿', review(k));
		await dsync('2026-12-21T09:37:00');
		edit('A', 'text.txt', '使用者改的');
		edit('B', 'draft-v1.txt', '改過的草稿');
		await dexec('2026-12-21T10:30:00');
		const a = st('A');
		assert.deepEqual([a.review.version, a.review.draft], [3, undefined]);
		assert.equal(fs.readFileSync(base + '/A/送審副本-v3/text.txt', 'utf8'), '使用者改的');
		assert.equal(st('B').review.version, 3);
		assert.equal(fs.readFileSync(base + '/B/送審副本-v3/text.txt', 'utf8'), '改過的草稿');
	},
	async '在提醒頻道輸入、一般意見、🔄、別人的訊息、回覆舊版：不猜測，各說明一次'() {
		put('A');
		await submitted();
		const m1 = review('A');
		say('隨便說說');
		say('第二張換掉', m1);
		say('全文：別人改的', m1, OTHER);
		say('', m1);
		react(m1, '🔄');
		await dsync('2026-12-21T09:37:00');
		assert.equal(said(/這個頻道只放通知/), 1);
		assert.equal(said(/依意見重寫需要 AI/), 1);
		assert.equal(said(/🔄 需要 AI/), 1);
		assert.equal(said(/Message Content Intent/), 1);
		assert(!fs.existsSync(base + '/A/draft-v1.txt'));
		const count = botTexts().length;
		await dsync('2026-12-21T09:42:00');
		assert.equal(botTexts().length, count);
		edit('A', 'text.txt', '第二版');
		await dexec('2026-12-21T10:30:00');
		await dsync('2026-12-21T10:32:00');
		sayReply('全文：舊的', m1);
		await dsync('2026-12-21T10:37:00');
		assert.equal(said(/舊版送審訊息的回應/), 1);
		assert(!fs.existsSync(base + '/A/draft-v1.txt'));
	},
	async '「全文：」太長或空白就不換，並說明原因'() {
		put('A');
		await submitted();
		say('全文：' + '字'.repeat(2201), review('A'));
		say('全文：  ', review('A'));
		await dsync('2026-12-21T09:37:00');
		assert.equal(said(/超過 IG 上限/), 1);
		assert.equal(said(/後面沒有文案/), 1);
		assert.equal(st('A').review.version, 1);
		assert.deepEqual(fs.readdirSync(base + '/A').filter((f) => f.startsWith('draft')), []);
	},
	async '素材改過、還沒重新送審時回覆「全文：」，不換並說明'() {
		put('A');
		await submitted();
		edit('A', '1.jpg', jpg(9));
		say('全文：新的', review('A'));
		await dsync('2026-12-21T09:37:00');
		assert.equal(said(/素材剛被修改/), 1);
		assert(!fs.existsSync(base + '/A/draft-v1.txt'));
		assert.equal(st('A').review.version, 1);
	},
	async '只有最新版訊息有效：素材改過後，舊訊息的 ✅ 不算'() {
		put('A');
		await submitted();
		const m1 = review('A');
		edit('A', 'text.txt', '第二版');
		await dexec('2026-12-21T10:30:00');
		react(m1, '✅');
		await dsync('2026-12-21T10:32:00');
		assert.equal(reviews().length, 2);
		await dexec(MON);
		assert.equal(calls.length, 0);
		react(review('A'), '✅');
		await dexec('2026-12-21T13:30:00');
		assert(calls.find((c) => c.key === FEED).utf.includes('第二版'));
	},
	async '送審訊息被刪除：撤回通過，重新貼一次'() {
		put('A');
		await submitted();
		const m1 = review('A');
		react(m1, '✅');
		await dsync('2026-12-21T09:37:00');
		dc.msgs.delete(m1.id);
		await dsync('2026-12-21T09:42:00');
		assert.equal(st('A').review.approved, null);
		assert.equal(reviews().length, 1);
		assert.match(review('A').content, /重新貼出/);
		await dexec(MON);
		assert.equal(calls.length, 0);
		await dsync('2026-12-21T12:37:00');
		assert.equal(reviews().length, 1);
	},
	async '讀不到 Discord（401、5xx、斷線）：不發新貼文、不當機，恢復後照常'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		const rules = [() => [401, { message: '401: Unauthorized', code: 0 }], () => [502, {}], () => 'drop'];
		for (const [i, make] of rules.entries()) {
			dc.rule = make;
			const before = dc.calls.length;
			const o = await dexec(`2026-12-21T12:3${i}:00`);
			assert.equal(calls.length, 0);
			assert.equal(row(o, '（Discord）').狀態, 'Discord 有問題');
			assert(dc.calls.length - before <= 2, '出錯時不可一直重試');
			await dsync(`2026-12-21T12:4${i}:00`);
		}
		assert.match(row(await dexec('2026-12-21T12:50:00'), '（Discord）').說明, /連線失敗/);
		dc.rule = null;
		const o = await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(row(o, '（Discord）'), undefined);
	},
	async '429：等待時間短就重試，太長就下次再試'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		let count = 0;
		dc.rule = (key) => key.startsWith('GET channels') && count++ < 1 && [429, { message: 'rate', retry_after: 0.5, global: false }];
		await dexec(MON);
		assert.equal(cnt(FEED), 1);
		put('B');
		await submitted('2026-12-21T14:30:00');
		react(review('B'), '✅');
		dc.rule = (key) => key.startsWith('GET channels') && [429, { message: 'rate', retry_after: 60, global: false }];
		await dexec('2026-12-28T12:30:00');
		assert.equal(cnt(FEED), 1);
		dc.rule = null;
		await dexec('2026-12-28T13:30:00');
		assert.equal(cnt(FEED), 2);
	},
	async '貼送審訊息時斷線：下次先確認，不重複貼'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = null;
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		assert.equal(reviews().length, 1);
		assert.equal(st('A').discord.messageId, undefined);
		await dsync('2026-12-21T09:37:00');
		assert.equal(reviews().length, 1);
		assert.equal(st('A').discord.messageId, review('A').id);
		assert.equal([...review('A').reactions.values()].filter((x) => x.users.has(BOT)).length, 4);
	},
	async '加圖示時中斷：下次補上缺少的圖示'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method) => method === 'PUT' && [500, {}];
		await dsync('2026-12-21T09:32:00');
		dc.rule = null;
		await dsync('2026-12-21T09:37:00');
		assert.equal(reviews().length, 1);
		assert.equal([...review('A').reactions.values()].filter((x) => x.users.has(BOT)).length, 4);
	},
	async 'Discord 送不出訊息不影響發布，通知恢復後補送一次'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		dc.rule = (key, method) => method === 'POST' && [500, { message: 'oops' }];
		await dexec(MON);
		assert(isDone('A'));
		await dsync('2026-12-21T12:32:00');
		await dsync('2026-12-21T12:37:00');
		dc.rule = null;
		await dsync('2026-12-21T12:42:00');
		await dsync('2026-12-21T12:47:00');
		assert.equal(said(/已發布「A」/), 1);
	},
	async '被拒絕的送審訊息不會每 5 分鐘重送，改了素材才再試'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => call.multipart && [400, { message: 'Invalid Form Body', code: 50035 }];
		await dsync('2026-12-21T09:32:00');
		await dsync('2026-12-21T09:37:00');
		assert.equal(dc.calls.filter((c) => c.multipart).length, 1);
		const o = await dexec('2026-12-21T10:30:00');
		assert.match(row(o, 'A').審核狀態, /Discord 送審訊息失敗/);
		dc.rule = null;
		edit('A', 'text.txt', '第二版');
		await dexec('2026-12-21T11:30:00');
		await dsync('2026-12-21T11:32:00');
		assert.equal(reviews().length, 1);
	},
	async '沒設定 Discord 照舊只看 status.json；只填一部分就不發新貼文'() {
		put('A');
		await ready(['A']);
		let o = await exec(MON);
		assert(isDone('A'));
		assert.equal(row(o, '（Discord）'), undefined);
		put('B');
		await ready(['B'], '2026-12-21T14:30:00');
		o = await exec('2026-12-28T12:30:00', { DISCORD_BOT_TOKEN: 'DT', DISCORD_CHANNEL_ID: CH });
		assert.equal(cnt(FEED), 1);
		assert.match(row(o, '（Discord）').說明, /設定不完整/);
		o = await exec('2026-12-28T13:30:00', { ...DENV, DISCORD_USER_ID: 'abc' });
		assert.equal(cnt(FEED), 1);
		assert.equal(dc.calls.length, 0);
	},
	async '試跑：每 5 分鐘的讀取不連線，手動執行只貼一則連線測試'() {
		put('A');
		await dsync('2026-12-21T09:30:00', { DRY_RUN: 'true' });
		assert.equal(dc.calls.length, 0);
		await dexec('2026-12-21T09:31:00', { DRY_RUN: 'true' }, { $execution: { mode: 'trigger' } });
		assert.equal(dc.calls.length, 0);
		const o = await dexec('2026-12-21T09:32:00', { DRY_RUN: 'true' });
		assert(o[0].json.結果.some((x) => /Discord 連線測試成功/.test(x)));
		assert.equal(said(/連線測試成功/), 1);
		assert.equal(reviews().length, 0);
		assert.deepEqual(fs.readdirSync(base + '/A').sort(), ['1.jpg', 'text.txt']);
		assert(!fs.existsSync(base + '/.discord.json'));
		dc.rule = () => [401, { message: '401: Unauthorized', code: 0 }];
		const bad = await dexec('2026-12-21T09:33:00', { DRY_RUN: 'true' });
		assert(bad[0].json.結果.some((x) => /連線測試失敗.*token 無效/.test(x)));
	},
	async '到發文時間仍未審核提醒一次；整週沒通過就通知並重新排隊'() {
		put('A');
		await submitted();
		for (const t of ['12:30', '13:30', '14:30']) {
			await dexec(`2026-12-21T${t}:00`);
			await dsync(`2026-12-21T${t.replace(':30', ':32')}:00`);
		}
		assert.equal(said(/⏰「A」預定 12\/21（一）12:30 發布，但還沒通過審核/), 1);
		await dexec('2026-12-28T09:30:00');
		await dsync('2026-12-28T09:32:00');
		assert.equal(said(/「A」預定 12\/21（一）12:30 的那一次沒有通過審核/), 1);
		assert.equal(said(/到 12\/27（日） 23:59 仍未通過，這次就不發/), 1);
		assert.equal(st('A').schedule.week, '2026-12-28');
	},
	async '已通過卻到補發期限都沒發出（例如電腦沒開）：通知一次並重新排隊'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		await dexec('2026-12-28T09:30:00');
		await dsync('2026-12-28T09:32:00');
		assert.equal(said(/「A」預定 12\/21（一）12:30 的那一次已通過，但到補發期限都沒有發出/), 1);
		assert.equal(st('A').schedule.week, '2026-12-28');
		await dexec('2026-12-28T12:30:00');
		assert(isDone('A'));
	},
	async 'PUBLISH_DAYS=1,4：每週兩個空檔，依序排入；錯過的補發到下一個發文日的前一天'() {
		const env = { PUBLISH_DAYS: '1,4' };
		put('A');
		put('B');
		put('C');
		let o = await exec('2026-12-21T09:30:00', env);
		assert.deepEqual(['A', 'B', 'C'].map((n) => st(n).schedule.week), ['2026-12-21', '2026-12-24', '2026-12-28']);
		assert(o[0].json.rows.some((r) => r.狀態 === '缺素材' && r.預定日期 === '2026-12-31'));
		approve('B');
		await exec('2026-12-23T23:30:00', env);
		assert.equal(st('A').schedule.week, '2026-12-21', '週一那篇補發到週三');
		o = await exec('2026-12-24T00:30:00', env);
		assert.equal(st('A').schedule.week, '2026-12-31', '過了週三就讓出，排到之後的空檔');
		await exec('2026-12-24T12:30:00', env);
		assert(isDone('B'));
	},
	async 'PUBLISH_EVERY_WEEKS=2：從 PUBLISH_FIRST_DATE 起隔週發，中間那週沒有空檔'() {
		const env = { PUBLISH_EVERY_WEEKS: '2', PUBLISH_FIRST_DATE: '2026-12-21' };
		put('A');
		put('B');
		const o = await exec('2026-12-21T09:30:00', env);
		assert.deepEqual([st('A').schedule.week, st('B').schedule.week], ['2026-12-21', '2027-01-04']);
		assert(!o[0].json.rows.some((r) => r.預定日期 === '2026-12-28'));
	},
	async '舊的 PUBLISH_WEEKDAY 照常使用；改了發文日後，原本的空檔重新排隊'() {
		put('A');
		await exec('2026-12-21T09:30:00', { PUBLISH_WEEKDAY: '3' });
		assert.equal(st('A').schedule.week, '2026-12-23');
		await exec('2026-12-21T10:30:00', { PUBLISH_DAYS: '2' });
		assert.equal(st('A').schedule.week, '2026-12-22');
	},
	async '.env 的設定填錯就停下並說明，不猜'() {
		const bad = {
			PUBLISH_DAYS: ['8', /PUBLISH_DAYS 必須是 1（週一）到 7/],
			PUBLISH_EVERY_WEEKS: ['2', /要填 PUBLISH_FIRST_DATE/],
			WAIT_MINUTES: ['abc', /WAIT_MINUTES 必須是 1 到 60 的整數/],
			MAX_REWRITES: ['-1', /MAX_REWRITES 必須是 0 到 10/],
		};
		for (const [name, [value, re]] of Object.entries(bad)) await assert.rejects(() => exec(MON, { [name]: value }), re, name);
		await assert.rejects(() => exec(MON, { PUBLISH_DAYS: '1', PUBLISH_FIRST_DATE: '2026-12-22' }), /PUBLISH_FIRST_DATE 必須是/);
	},
	async '.env 的發文時間晚於 23:30、DRY_RUN 拼錯、新舊發文日不同都會停下'() {
		await assert.rejects(() => exec(MON, { PUBLISH_TIME: '23:31' }), /PUBLISH_TIME 最晚只能填 23:30/);
		await assert.rejects(() => exec(MON, { DRY_RUN: 'flase' }), /DRY_RUN 只能填 true/);
		await assert.rejects(() => exec(MON, { PUBLISH_DAYS: '1', PUBLISH_WEEKDAY: '3' }), /請刪掉 PUBLISH_WEEKDAY/);
		await assert.rejects(() => exec(MON, { PUBLISH_WEEKDAY: '8' }), /PUBLISH_WEEKDAY 必須是 1/);
		await assert.rejects(() => exec(MON, { WAIT_MINUTES: 'x'.repeat(40) }), (e) => /內容太長，不顯示/.test(e.message) && !e.message.includes('xxxx'));
		put('A');
		await exec('2026-12-21T09:30:00', { PUBLISH_DAYS: '3', PUBLISH_WEEKDAY: ' 3 ', PUBLISH_TIME: '23:30 ', FB_PAGE_ID: ' PG ' });
		assert.equal(st('A').schedule.date, '2026-12-23');
		approve('A');
		await exec('2026-12-23T23:30:00', { PUBLISH_DAYS: '3', PUBLISH_TIME: '23:30 ', FB_PAGE_ID: ' PG ' });
		assert(isDone('A'));
		assert(calls.some((c) => c.key === FEED));
	},
	async '.env 設定錯誤：在 Discord 通知一次並停下，改好後再錯會再通知；試跑不通知'() {
		const bad = { PUBLISH_DAYS: '8' };
		const notices = () => said(/\.env 的設定有錯，系統已停止/);
		await assert.rejects(() => dsync('2026-12-21T09:32:00', bad), /PUBLISH_DAYS/);
		await assert.rejects(() => dexec('2026-12-21T09:30:00', bad), /PUBLISH_DAYS/);
		await assert.rejects(() => dsync('2026-12-21T09:37:00', bad), /PUBLISH_DAYS/);
		assert.equal(notices(), 1);
		assert.equal(dc.calls.filter((c) => c.key !== `POST channels/${CH}/messages`).length, 0, '設定錯誤時不讀取審核');
		assert.match(botTexts()[0], new RegExp(`^<@${USER}> `));
		await dsync('2026-12-21T09:42:00');
		await assert.rejects(() => dsync('2026-12-21T09:47:00', bad), /PUBLISH_DAYS/);
		assert.equal(notices(), 2);
		await assert.rejects(() => dsync('2026-12-21T09:52:00', { PUBLISH_TIME: '9:00' }), /PUBLISH_TIME/);
		assert.equal(notices(), 3, '不同的錯誤再通知');
		await assert.rejects(() => dsync('2026-12-21T09:57:00', { ...bad, DRY_RUN: 'true' }), /PUBLISH_DAYS/);
		await assert.rejects(() => exec('2026-12-21T10:02:00', bad), /PUBLISH_DAYS/);
		assert.equal(notices(), 3);
	},
	async '.env 設定錯誤的通知送不出去：下次再試'() {
		dc.rule = (k) => k === `POST channels/${CH}/messages` && [500, { message: 'x' }];
		await assert.rejects(() => dsync('2026-12-21T09:32:00', { PUBLISH_DAYS: '8' }), /PUBLISH_DAYS/);
		dc.rule = null;
		await assert.rejects(() => dsync('2026-12-21T09:37:00', { PUBLISH_DAYS: '8' }), /PUBLISH_DAYS/);
		assert.equal(said(/\.env 的設定有錯/), 1);
	},
	async 'WAIT_MINUTES 和 MAX_REWRITES 可以在 .env 調整'() {
		put('A');
		const t = T('2026-12-21T09:20:00') / 1000;
		fs.utimesSync(base + '/A/text.txt', t, t);
		let o = await exec('2026-12-21T09:30:00', { WAIT_MINUTES: '15' });
		assert.match(row(o, 'A').說明, /等檔案 15 分鐘沒有變動/);
		await submitted('2026-12-21T10:30:00', { ...GENV, MAX_REWRITES: '0' });
		say('改短一點', review('A'));
		await dsync('2026-12-21T10:37:00', { ...GENV, MAX_REWRITES: '0' });
		assert.equal(said(/已經請 AI 重寫 0 次，達到上限/), 1);
		assert.equal(gm.calls.length, 0);
	},
	async '素材不足提醒一次，有新的缺口才再提醒'() {
		put('A');
		await submitted();
		await dexec('2026-12-21T10:30:00');
		await dsync('2026-12-21T10:32:00');
		const stock = botTexts().filter((t) => t.includes('素材不足'));
		assert.equal(stock.length, 1);
		assert.match(stock[0], /12\/28（一）、1\/4（一）.*1\/25（一） 還沒有貼文/);
		await dexec('2027-01-20T09:30:00');
		await dsync('2027-01-20T09:32:00');
		const next = botTexts().filter((t) => t.includes('素材不足'));
		assert.equal(next.length, 2);
		assert(next[1].includes('2/1（一）') && !next[1].includes('1/25'));
	},
	async '發布失敗通知附原因'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		rule = (k) => k === 'POST IG/media' && [400, { error: { message: 'bad ratio', code: 36003 } }];
		await dexec(MON);
		await dsync('2026-12-21T12:32:00');
		assert.equal(said(/⚠️「A」發布失敗.*bad ratio/s), 1);
	},
	async '一次打很多則訊息，最多回覆 10 則，不會洗版'() {
		put('A');
		await submitted();
		for (let i = 0; i < 15; i++) say('第 ' + i + ' 則');
		await dsync('2026-12-21T09:37:00');
		await dsync('2026-12-21T09:42:00');
		assert.equal(said(/只放通知/), 10);
	},
	async '「讀取 Discord 回應」遇到鎖就略過'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		const before = dc.calls.length;
		fs.writeFileSync(base + '/.lock', String(T('2026-12-21T09:31:00')));
		await dsync('2026-12-21T09:32:00');
		assert.equal(dc.calls.length, before);
		assert(fs.existsSync(base + '/.lock'));
	},
	async 'status.json 的 draft 或 skip 被改壞就停下'() {
		put('A');
		await submitted();
		const good = fs.readFileSync(`${base}/A/status.json`);
		for (const change of [(s) => (s.review.draft = '../text.txt'), (s) => (s.schedule.skip = 'x')]) {
			edit('A', 'status.json', good);
			setStatus('A', change);
			const o = await dexec(MON);
			assert.equal(row(o, 'A').狀態, '需人工確認');
		}
		assert.equal(calls.length, 0);
	},
	// ---------- Codex 審查後補上的 Discord 情境 ----------
	async '啟用 Discord 前手動通過的，要在 Discord 重新按 ✅ 才發'() {
		put('A');
		await ready(['A']);
		await dexec(MON);
		assert.equal(calls.length, 0);
		await dsync('2026-12-21T12:32:00');
		assert.equal(reviews().length, 1);
		setStatus('A', (s) => (s.review.approved = s.review.version));
		await dexec('2026-12-21T13:30:00');
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.approved, null);
		react(review('A'), '✅');
		await dexec('2026-12-21T14:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '上傳期間在論壇貼文輸入文字先不發；文字當成修改意見而暫停，重新按 ✅ 才發；提醒頻道的訊息不影響'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		say('提醒頻道的閒聊');
		rule = (k) => {
			if (k === 'POST IG/media') say('今天天氣真好', review('A'));
		};
		await dexec(MON);
		rule = null;
		assert.equal(cnt(FEED), 0);
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 0);
		await dsync('2026-12-21T13:32:00');
		assert.equal(said(/依意見重寫需要 AI 寫文案，這個功能還沒啟用.*這篇先暫停/s), 1);
		unreact(review('A'), '✅');
		await dsync('2026-12-21T13:37:00');
		react(review('A'), '✅');
		await dexec('2026-12-21T14:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '第 5 次嘗試時 Discord 確認仍會通過'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		setStatus('A', (s) => (s.attempts = 4));
		await dexec(MON);
		assert.equal(cnt(FEED), 1);
	},
	async '按 ✅ 和讀不到內容的回覆同一輪讀到：仍暫停'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		say('', m);
		await dexec(MON);
		await dsync('2026-12-21T12:32:00');
		await dexec('2026-12-21T13:30:00');
		assert.equal(calls.length, 0);
		assert.equal(said(/已通過/), 0);
		unreact(m, '✅');
		await dsync('2026-12-21T13:32:00');
		react(m, '✅');
		await dexec('2026-12-21T14:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '讀取進度遺失時，中斷前那則送審訊息後的「全文：」也會處理'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = null;
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		const m = review('A');
		react(m, '✅');
		say('全文：馬上改', m);
		fs.unlinkSync(base + '/.discord.json');
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').review.draft, 'draft-v1.txt');
		await dexec(MON);
		assert.equal(calls.length, 0);
	},
	async '複製資料夾期間回覆換文案：移走複製品後也不沿用舊的 ✅'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		copyDir(base + '/A', base + '/A 複製');
		say('全文：新文案', m);
		await dsync('2026-12-21T09:42:00');
		assert.equal(said(/目前有問題/), 1);
		removeDir(base + '/A 複製');
		await dexec(MON);
		assert.equal(calls.length, 0);
		unreact(m, '✅');
		await dsync('2026-12-21T12:32:00');
		react(m, '✅');
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '.discord.json 寫不進去時不送出，也不會每次重送'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		const file = base + '/.discord.json';
		const real = fs.renameSync;
		fs.renameSync = (from, to) => {
			if (to.endsWith('.discord.json')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
			return real(from, to);
		};
		try {
			await dsync('2026-12-21T09:32:00');
			await dsync('2026-12-21T09:37:00');
		} finally {
			fs.renameSync = real;
		}
		assert.equal(said(/素材不足/), 0);
		await dsync('2026-12-21T09:42:00');
		assert.equal(said(/素材不足/), 1);
		assert(fs.existsSync(file));
	},
	async '.discord.json 結構不對（例如讀取進度不是數字）也當成損壞'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		fs.writeFileSync(base + '/.discord.json', JSON.stringify({ after: 'abc' }));
		await dexec(MON);
		assert.equal(calls.length, 0);
		fs.writeFileSync(base + '/.discord.json', '[]');
		await dexec('2026-12-21T13:30:00');
		assert.equal(calls.length, 0);
	},
	async '通過後素材改壞時通知'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		fs.unlinkSync(base + '/A/1.jpg');
		await dexec('2026-12-21T10:30:00');
		await dsync('2026-12-21T10:32:00');
		assert.equal(said(/「A」通過後素材有問題/), 1);
	},
	async '多個日期的素材不足通知被擠掉後，之後還會再通知'() {
		await dexec('2026-12-21T09:30:00');
		const state = JSON.parse(fs.readFileSync(base + '/.discord.json', 'utf8'));
		state.outbox.push(...Array.from({ length: 200 }, (x, i) => ({ text: '填充 ' + i })));
		fs.writeFileSync(base + '/.discord.json', JSON.stringify(state));
		await dexec('2026-12-21T10:30:00');
		const after = JSON.parse(fs.readFileSync(base + '/.discord.json', 'utf8'));
		assert(after.outbox.some((item) => /素材不足/.test(item.text)));
	},
	async '上傳照片期間撤回 ✅ 或換文案，都不公開發布'() {
		for (const change of [(m) => unreact(m, '✅'), (m) => say('全文：上傳時改的', m)]) {
			put('A');
			await submitted();
			const m = review('A');
			react(m, '✅');
			rule = (k) => {
				if (k === 'POST IG/media') change(m);
			};
			const o = await dexec(MON);
			rule = null;
			assert.equal(cnt(FEED) + cnt(PUB), 0);
			assert.equal(st('A').attempts, 0);
			assert(o[0].json.結果.some((x) => /發布前確認 Discord 時沒有通過/.test(x)));
			await dsync('2026-12-21T12:32:00');
			assert.equal(st('A').review.approved, null);
			calls = [];
			removeDir(base + '/A');
		}
	},
	async '發布前確認時讀不到 Discord 就不發'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		rule = (k) => {
			if (k === 'POST IG/media') dc.rule = () => [502, {}];
		};
		await dexec(MON);
		assert.equal(cnt(FEED) + cnt(PUB), 0);
		rule = null;
		dc.rule = null;
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '訊息很多時分頁讀完，第 11 則以後的「全文：」也會處理'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		for (let i = 0; i < 150; i++) say('閒聊 ' + i);
		say('全文：最後才改的', m);
		await dexec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.draft, 'draft-v1.txt');
		assert.equal(said(/只放通知/), 0);
		await dsync('2026-12-21T12:32:00');
		await dsync('2026-12-21T12:37:00');
		assert.equal(said(/只放通知/), 10);
		assert.equal(said(/已換成你的文案/), 1);
	},
	async '讀不到本人對送審訊息的回覆內容：先暫停，重新按 ✅ 才解除'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		say('', m);
		const o = await dexec(MON);
		assert.equal(calls.length, 0);
		assert.match(row(o, 'A').審核狀態, /讀不到你的回覆/);
		await dsync('2026-12-21T12:32:00');
		assert.equal(said(/Message Content Intent.*先不發布/s), 1);
		unreact(m, '✅');
		await dsync('2026-12-21T12:37:00');
		react(m, '✅');
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '貼出送審訊息後中斷，使用者馬上回覆「全文：」也不會漏掉'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = null;
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		const m = review('A');
		react(m, '✅');
		say('全文：馬上改', m);
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').review.draft, 'draft-v1.txt');
		assert.equal(reviews().length, 2);
	},
	async '一週發多天時按 ⏭️：同一週後面的發文日還空著就排進去'() {
		const env = { PUBLISH_DAYS: '1,4' };
		put('A');
		await submitted('2026-12-21T09:30:00', env);
		assert.equal(st('A').schedule.week, '2026-12-21');
		react(review('A'), '⏭️');
		await dsync('2026-12-21T09:37:00', env);
		await dexec('2026-12-21T10:30:00', env);
		assert.deepEqual([st('A').schedule.week, st('A').schedule.skip], ['2026-12-24', '2026-12-21']);
		assert.equal(said(/素材留到之後的發文日/), 1);
	},
	async '✅ 和 ⏭️ 衝突後拿掉 ✅：照樣讓出這週'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		react(m, '⏭️');
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').schedule.week, '2026-12-21');
		unreact(m, '✅');
		await dsync('2026-12-21T09:42:00');
		assert.deepEqual([st('A').schedule.week, st('A').schedule.skip], ['', '2026-12-21']);
	},
	async '取消 ⏭️ 時還沒重新排程，也不會排回讓出的那一週'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '⏭️');
		await dsync('2026-12-21T09:37:00');
		unreact(m, '⏭️');
		react(m, '✅');
		await dsync('2026-12-21T09:42:00');
		await dexec(MON);
		assert.equal(calls.length, 0);
		assert.equal(st('A').schedule.week, '2026-12-28');
	},
	async '別的執行占用過期鎖時，不會刪掉別人的鎖'() {
		put('A');
		await ready(['A']);
		rule = (k) => {
			if (k === FEED) fs.writeFileSync(base + '/.lock', `${clock} 別人`);
		};
		await exec(MON);
		assert.equal(fs.readFileSync(base + '/.lock', 'utf8'), `${T(MON)} 別人`);
	},
	async '加不上圖示不擋通知和其他送審訊息'() {
		put('A');
		put('B');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method) => method === 'PUT' && [403, { message: 'Missing Permissions', code: 50013 }];
		await dsync('2026-12-21T09:32:00');
		assert.equal(reviews().length, 2);
		assert.equal(said(/素材不足/), 1);
		dc.rule = null;
		await dsync('2026-12-21T09:37:00');
		assert.equal(reviews().length, 2);
		for (const m of reviews()) assert.equal([...m.reactions.values()].filter((x) => x.users.has(BOT)).length, 4);
	},
	async '貼出送審訊息後中斷，讀取進度又遺失時，在最近的訊息找回，不重貼'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = null;
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		fs.unlinkSync(base + '/.discord.json');
		say('閒聊');
		await dsync('2026-12-21T09:37:00');
		assert.equal(reviews().length, 1);
		assert.equal(st('A').discord.messageId, review('A').id);
	},
	async '通過後改素材、複製資料夾、過期都會通知'() {
		put('A');
		put('[指定 2026-12-22] B', { files: note('2026-12-22 18:00') });
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		edit('A', 'text.txt', '改過');
		await dexec('2026-12-21T10:30:00');
		copyDir(base + '/[指定 2026-12-22] B', base + '/B 複製');
		await dexec('2026-12-21T11:30:00');
		removeDir(base + '/B 複製');
		await dexec('2026-12-22T19:30:00');
		await dsync('2026-12-22T19:32:00');
		assert.equal(said(/「A」通過後素材被修改，已停止發布並重新送審/), 1);
		assert.equal(said(/「B 複製」和「\[指定 2026-12-22\] B」是同一篇/), 1);
		assert.equal(said(/「\[指定 2026-12-22\] B」已過期/), 1);
	},
	async 'DISCORD_USER_ID 填成 Bot 自己的 ID 時不通過'() {
		put('A');
		await submitted();
		const env = { DISCORD_USER_ID: BOT };
		const o = await dexec(MON, env);
		assert.equal(calls.length, 0);
		assert.match(row(o, '（Discord）').說明, /Bot 自己的 ID/);
	},
	async '429 要求等很久時，期間不再呼叫 Discord'() {
		put('A');
		await submitted();
		dc.rule = () => [429, { message: 'rate', retry_after: 600, global: true }];
		await dsync('2026-12-21T09:37:00');
		dc.rule = null;
		const before = dc.calls.length;
		await dsync('2026-12-21T09:42:00');
		await dexec('2026-12-21T09:45:00');
		assert.equal(dc.calls.length, before);
		await dsync('2026-12-21T09:48:00');
		assert(dc.calls.length > before);
	},
	async '.discord.json 損壞時不覆寫、不發新貼文'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		fs.writeFileSync(base + '/.discord.json', '{壞掉');
		const o = await dexec(MON);
		assert.equal(calls.length, 0);
		assert.equal(fs.readFileSync(base + '/.discord.json', 'utf8'), '{壞掉');
		assert.match(row(o, '（Discord）').說明, /損壞/);
	},
	// ---------- 論壇頻道 ----------
	async '論壇貼文：標題有預定日期、待審核標籤、7 天才封存；新版本貼在同一則論壇貼文，拿掉舊版的 Bot 圖示'() {
		put('A');
		put('[指定 2026-12-31] B');
		await submitted();
		const t = threadOf('A');
		assert.equal(t.name, '12/21 A');
		assert.deepEqual(tagOf('A'), ['待審核']);
		assert.equal(t.auto_archive_duration, 10080);
		assert.equal(review('A').id, t.id);
		assert.equal(threadOf('[指定 2026-12-31] B').name, '12/31 B');
		const m1 = review('A');
		say('全文：新的', m1);
		await dsync('2026-12-21T09:37:00');
		const m2 = review('A');
		assert.notEqual(m2.id, m1.id);
		assert.equal(m2.channel_id, t.id);
		assert.equal(dc.threads.size, 2);
		assert.match(m2.content, /這是最新版/);
		assert.match(m2.content, /輸入「全文：」再貼上完整文案/);
		assert.equal(mineOn(m1), 0);
		assert.equal(mineOn(m2), 4);
		const answer = [...dc.msgs.values()].find((m) => /已換成你的文案/.test(m.content));
		assert.equal(answer.channel_id, t.id);
	},
	async '標籤跟著狀態：✅ 已通過、❌ 不發佈、圖示衝突需要處理；發布後已發佈並封存，之後不再更新'() {
		put('A');
		put('B');
		put('C');
		await submitted();
		react(review('A'), '✅');
		react(review('B'), '❌');
		react(review('C'), '✅');
		react(review('C'), '⏭️');
		await dsync('2026-12-21T09:37:00');
		assert.deepEqual([tagOf('A'), tagOf('B'), tagOf('C')], [['已通過'], ['不發佈'], ['需要處理']]);
		await dexec(MON);
		assert(isDone('A'));
		await dsync('2026-12-21T12:32:00');
		const t = threadOf('A');
		assert.deepEqual(tagOf('A'), ['已發佈']);
		assert.equal(t.thread_metadata.archived, true);
		const done = [...dc.msgs.values()].find((m) => m.content.includes('已發布「A」'));
		assert.equal(done.channel_id, t.id);
		assert(done.content.startsWith(`<@${USER}>`));
		const before = dc.calls.length;
		await dsync('2026-12-21T12:37:00');
		assert(!dc.calls.slice(before).some((c) => c.key === `PATCH channels/${t.id}`));
	},
	async '改標題被 Discord 擋時只延後這一篇，標籤和其他篇照常，之後再改'() {
		put('A');
		put('B');
		await submitted();
		dc.rule = (key, method, p, call) => method === 'PATCH' && call.payload.name !== undefined && [429, { message: 'rate', retry_after: 600, global: false }];
		react(review('A'), '⏭️');
		react(review('B'), '✅');
		await dsync('2026-12-21T09:37:00');
		assert.equal(threadOf('A').name, '12/21 A');
		assert.deepEqual(tagOf('A'), ['不發佈']);
		assert.deepEqual(tagOf('B'), ['已通過']);
		assert.equal(said(/這次不發/), 1);
		const before = dc.calls.length;
		await dsync('2026-12-21T09:42:00');
		assert(dc.calls.length > before, '不可讓整個 Discord 停下來');
		assert(!dc.calls.slice(before).some((c) => c.method === 'PATCH'), '等待期間不再改標題');
		dc.rule = null;
		await dsync('2026-12-21T09:48:00');
		assert.equal(threadOf('A').name, 'A');
	},
	async '論壇貼文被刪除：撤回通過，開新的論壇貼文重新送審'() {
		put('A');
		await submitted();
		const t1 = threadOf('A');
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		dc.threads.delete(t1.id);
		for (const [id, m] of dc.msgs) if (m.channel_id === t1.id) dc.msgs.delete(id);
		await dsync('2026-12-21T09:42:00');
		assert.equal(st('A').review.approved, null);
		const t2 = threadOf('A');
		assert.notEqual(t2.id, t1.id);
		assert.match(review('A').content, /重新貼出/);
		await dexec(MON);
		assert.equal(calls.length, 0);
		react(review('A'), '✅');
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '論壇貼文被鎖定：通知改貼到提醒頻道，圖示照樣讀得到也能發布，總覽說明'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		threadOf('A').thread_metadata.locked = true;
		await dsync('2026-12-21T09:37:00');
		await dsync('2026-12-21T09:42:00');
		const notice = [...dc.msgs.values()].find((m) => m.author.id === BOT && /已通過/.test(m.content));
		assert.equal(notice.channel_id, CH);
		assert.match(notice.content, /「A」已通過/);
		const o = await dexec(MON);
		assert.equal(cnt(FEED), 1);
		assert.match(row(o, '（Discord）').說明, /論壇貼文無法更新/);
	},
	async '論壇 ID 找不到、兩個頻道填反或填成同一個：不發新貼文並說明'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		let o = await dexec(MON, { DISCORD_FORUM_ID: '900000000000000099' });
		assert.match(row(o, '（Discord）').說明, /找不到頻道/);
		o = await dexec('2026-12-21T13:30:00', { DISCORD_FORUM_ID: CH, DISCORD_CHANNEL_ID: FORUM });
		assert.match(row(o, '（Discord）').說明, /不是論壇頻道/);
		o = await dexec('2026-12-21T14:30:00', { DISCORD_FORUM_ID: CH });
		assert.match(row(o, '（Discord）').說明, /設定不完整/);
		o = await dexec('2026-12-21T14:40:00', { DISCORD_CHANNEL_ID: threadOf('A').id });
		assert.match(row(o, '（Discord）').說明, /要填提醒用的文字頻道/);
		assert.equal(calls.length, 0);
		await dexec('2026-12-21T15:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '論壇缺少標籤：照常送審和發布，總覽說明缺哪些'() {
		dc.tags = dc.tags.filter((t) => !['待審核', '需要處理'].includes(t.name));
		put('A');
		await submitted();
		assert.deepEqual(threadOf('A').applied_tags, []);
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00');
		assert.deepEqual(tagOf('A'), ['已通過']);
		const o = await dexec(MON);
		assert(isDone('A'));
		assert.match(row(o, '（Discord）').說明, /論壇缺少標籤：待審核、需要處理/);
	},
	async '封存的論壇貼文照常讀到「全文：」和 ✅'() {
		put('A');
		await submitted();
		const m = review('A');
		threadOf('A').thread_metadata.archived = true;
		say('全文：封存後改的', m);
		await dsync('2026-12-21T09:37:00');
		assert.equal(st('A').review.draft, 'draft-v1.txt');
		assert.equal(review('A').channel_id, m.channel_id);
		assert.equal(threadOf('A').thread_metadata.archived, false);
		threadOf('A').thread_metadata.archived = true;
		react(review('A'), '✅');
		await dexec(MON);
		assert.equal(cnt(FEED), 1);
	},
	async '在論壇貼文貼新版時中斷：下次在論壇貼文裡找回，不重貼'() {
		put('A');
		await submitted();
		edit('A', 'text.txt', '第二版');
		await dexec('2026-12-21T10:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = null;
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T10:32:00');
		assert.equal(reviews().length, 2);
		assert.equal(st('A').discord.messageId, undefined);
		await dsync('2026-12-21T10:37:00');
		assert.equal(reviews().length, 2);
		assert.equal(st('A').discord.messageId, review('A').id);
		assert.equal(mineOn(review('A')), 4);
		assert.equal(dc.threads.size, 1);
	},
	async '試跑的連線測試也檢查論壇和標籤，不在論壇開貼文'() {
		dc.tags = dc.tags.filter((t) => t.name !== '已發佈');
		const o = await dexec('2026-12-21T09:32:00', { DRY_RUN: 'true' });
		assert(o[0].json.結果.some((x) => /連線測試成功.*讀得到論壇「社群貼文審核」/.test(x)));
		assert(o[0].json.結果.some((x) => /論壇缺少標籤：已發佈/.test(x)));
		assert.equal(dc.threads.size, 0);
		const bad = await dexec('2026-12-21T09:33:00', { DRY_RUN: 'true', DISCORD_FORUM_ID: CH, DISCORD_CHANNEL_ID: FORUM });
		assert(bad[0].json.結果.some((x) => /連線測試失敗.*不是論壇頻道/.test(x)));
	},
	// ---------- Codex 審查論壇版後補上的情境 ----------
	async '已按 ✅ 後輸入「全文：」卻存不進去：暫停這篇，不發舊文案'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		say('全文：新的', m);
		const real = fs.writeFileSync;
		fs.writeFileSync = (file, ...rest) => {
			if (String(file).includes('draft-v')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
			return real(file, ...rest);
		};
		try {
			await dexec(MON);
		} finally {
			fs.writeFileSync = real;
		}
		assert.equal(calls.length, 0);
		assert.equal(st('A').review.approved, null);
		await dsync('2026-12-21T12:32:00');
		assert.equal(said(/沒有換文案：無法儲存.*先不發布/s), 1);
		say('全文：' + '字'.repeat(2201), m);
		await dsync('2026-12-21T12:37:00');
		assert.equal(said(/沒有換文案：.*超過 IG 上限.*先不發布/s), 1);
		unreact(m, '✅');
		await dsync('2026-12-21T12:42:00');
		react(m, '✅');
		await dexec('2026-12-21T13:30:00');
		assert(calls.find((c) => c.key === FEED).utf.includes('測試文案'));
	},
	async '最後確認讀圖示期間輸入「全文：」：這次不發'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		rule = (k) => {
			if (k === 'POST IG/media') {
				dc.rule = (key) => {
					if (key.includes('/reactions/')) {
						dc.rule = null;
						say('全文：讀圖示時改的', m);
					}
				};
			}
		};
		await dexec(MON);
		rule = null;
		assert.equal(cnt(FEED) + cnt(PUB), 0);
	},
	async '中斷後找論壇貼文時 Discord 暫時出錯：不重開，下次找到'() {
		put('A');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = (k) => /^GET channels\/\d+\/messages\/\d+$/.test(k) && [503, {}];
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		await dsync('2026-12-21T09:37:00');
		assert.equal(dc.threads.size, 1);
		assert.equal(st('A').discord.messageId, undefined);
		dc.rule = null;
		await dsync('2026-12-21T09:42:00');
		assert.equal(dc.threads.size, 1);
		assert.equal(st('A').discord.messageId, review('A').id);
	},
	async '改標籤被 Discord 擋時記下等待時間，期間不再試，其他篇照常'() {
		put('A');
		put('B');
		await submitted();
		dc.rule = (key, method, p, call) => method === 'PATCH' && call.payload.applied_tags && p.endsWith(threadOf('A').id) && [429, { message: 'rate', retry_after: 900, global: false }];
		react(review('A'), '✅');
		react(review('B'), '✅');
		await dsync('2026-12-21T09:37:00');
		assert.deepEqual(tagOf('A'), ['待審核']);
		assert.deepEqual(tagOf('B'), ['已通過']);
		const before = dc.calls.length;
		await dsync('2026-12-21T09:42:00');
		assert(!dc.calls.slice(before).some((c) => c.method === 'PATCH'));
		dc.rule = null;
		await dsync('2026-12-21T09:53:00');
		assert.deepEqual(tagOf('A'), ['已通過']);
	},
	async '一篇的論壇貼文讀不到時，只有那篇不發，其他篇照常'() {
		put('[指定 2026-12-21] A');
		put('B', { files: note('2026-12-27 18:00') });
		await submitted();
		react(review('[指定 2026-12-21] A'), '✅');
		react(review('B'), '✅');
		await dsync('2026-12-21T09:37:00');
		const ta = threadOf('[指定 2026-12-21] A').id;
		dc.rule = (key) => key === `GET channels/${ta}/messages` && [403, { message: 'Missing Access', code: 50001 }];
		const o = await dexec(MON);
		assert.equal(cnt(FEED), 1);
		assert(isDone('B'));
		assert(!isDone('[指定 2026-12-21] A'));
		assert(o[0].json.結果.some((x) => /論壇貼文讀取失敗，這次不發布這篇/.test(x)));
	},
	async '論壇貼文的新訊息超過 300 則：讀完前不發這篇，之後讀到最後的「全文：」'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		for (let i = 0; i < 320; i++) say('閒聊 ' + i, m);
		say('全文：最後才改的', m);
		await dexec(MON);
		assert.equal(calls.length, 0);
		await dsync('2026-12-21T12:32:00');
		assert.equal(st('A').review.draft, 'draft-v1.txt');
	},
	async 'FB 已發、IG 失敗後刪掉論壇貼文：IG 照樣補發'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		rule = (k) => k === PUB && [400, { error: { message: 'bad', code: 100 } }];
		await dexec(MON);
		rule = null;
		assert.equal(cnt(FEED), 1);
		const t = threadOf('A');
		dc.threads.delete(t.id);
		for (const [id, m] of dc.msgs) if (m.channel_id === t.id) dc.msgs.delete(id);
		await dsync('2026-12-21T12:32:00');
		await dexec('2026-12-21T13:30:00');
		assert.equal(cnt(PUB), 2);
		assert(isDone('A'));
	},
	async '已發布後改標籤暫時失敗：下次再試'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dexec(MON);
		assert(isDone('A'));
		const t = threadOf('A');
		dc.rule = (key) => key === `PATCH channels/${t.id}` && [502, {}];
		await dsync('2026-12-21T12:32:00');
		dc.rule = null;
		await dsync('2026-12-21T12:37:00');
		assert.deepEqual(tagOf('A'), ['已發佈']);
		assert.equal(t.thread_metadata.archived, true);
	},
	async '換文案時素材暫時讀不到：暫停這篇，不發舊文案'() {
		put('A');
		await submitted();
		const m = review('A');
		react(m, '✅');
		await dsync('2026-12-21T09:37:00');
		say('全文：新的', m);
		const real = fs.readFileSync;
		fs.readFileSync = (file, ...rest) => {
			if (String(file).includes('送審副本')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
			return real(file, ...rest);
		};
		try {
			await dsync('2026-12-21T09:42:00');
		} finally {
			fs.readFileSync = real;
		}
		await dexec(MON);
		assert.equal(calls.length, 0);
		await dsync('2026-12-21T12:32:00');
		assert.equal(said(/素材暫時無法讀取.*先不發布/s), 1);
	},
	async '找回論壇貼文時清單暫時讀不到：其他篇照常送審，下次再找'() {
		put('A');
		put('B');
		await dexec('2026-12-21T09:30:00');
		dc.rule = (key, method, p, call) => {
			if (call.multipart) {
				dc.rule = (k) => k.startsWith('GET guilds') && [503, {}];
				return 'dropAfter';
			}
		};
		await dsync('2026-12-21T09:32:00');
		await dsync('2026-12-21T09:37:00');
		assert.equal(dc.threads.size, 2);
		assert(review('B'));
		assert.equal(st('B').discord.messageId, review('B').id);
		assert.equal(st('A').discord.messageId, undefined);
		dc.rule = null;
		await dsync('2026-12-21T09:42:00');
		assert.equal(dc.threads.size, 2);
		assert.equal(st('A').discord.messageId, review('A').id);
	},
	// ---------- 第一階段的保護 ----------
	async '試跑不呼叫 API、不寫入任何檔案'() {
		put('A');
		const o = await exec('2026-12-21T09:30:00', { DRY_RUN: '' });
		assert.deepEqual(fs.readdirSync(base + '/A').sort(), ['1.jpg', 'text.txt']);
		assert.equal(row(o, 'A').預定日期, '2026-12-21');
		await ready(['A']);
		const before = st('A');
		const p = await exec(MON, { DRY_RUN: 'true' });
		assert.equal(calls.length, 0);
		assert.deepEqual(st('A'), before);
		assert(p[0].json.結果.some((x) => /試跑.*A/.test(x)));
	},
	async '時間未到不發、週日仍補發、下週一不重發'() {
		put('A');
		await ready(['A']);
		await exec('2026-12-21T12:29:00');
		assert.equal(calls.length, 0);
		await exec('2026-12-27T23:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(cnt(PUB), 1);
		assert(fs.existsSync(base + '/已發布/A/published.txt'));
		await exec('2026-12-28T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '每週的貼文一週只發一篇，隔週接著發'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		await exec(MON);
		await exec('2026-12-22T09:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-28T12:30:00');
		assert.equal(cnt(FEED), 2);
		assert.equal(st('B', true).schedule.week, '2026-12-28');
	},
	async '多張照片：輪播、順序、中文文案、token'() {
		put('A', { photos: 10 });
		await ready(['A']);
		await exec(MON);
		assert.equal(cnt('POST PG/photos'), 10);
		assert.deepEqual(uploaded(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		const feed = calls.find((c) => c.key === FEED);
		assert(feed.utf.includes('測試文案 😀\n#標籤'));
		assert(feed.utf.includes('attached_media[9]'));
		assert.equal(calls.filter((c) => c.key === 'POST IG/media' && c.utf.includes('CAROUSEL')).length, 1);
		assert(calls.every((c) => c.auth === 'Bearer TK'));
	},
	async 'IG 照片檢查失敗時 FB 也不發，最多試 5 次'() {
		put('A');
		await ready(['A']);
		rule = (k) => k === 'POST IG/media' && [400, { error: { message: 'bad ratio', code: 36003 } }];
		let o;
		for (let i = 0; i < 8; i++) o = await exec(`2026-12-22T0${i}:30:00`);
		assert.equal(cnt(FEED), 0);
		assert.equal(cnt('POST IG/media'), 5);
		assert.match(row(o, 'A').狀態, /停止重試/);
		assert.match(row(o, 'A').說明, /bad ratio/);
	},
	async '停止重試後調高 MAX_ATTEMPTS 也不會突然發出；attempts 改回 0 才再試'() {
		const name = '[指定 2026-12-22] A';
		put(name);
		await ready([name]);
		rule = (k) => k === 'POST IG/media' && [400, { error: { message: 'bad ratio', code: 36003 } }];
		for (let i = 0; i < 7; i++) await exec(`2026-12-22T${12 + i}:30:00`);
		assert.equal(cnt('POST IG/media'), 5);
		assert.equal(st(name).stopped, true);
		rule = null;
		const o = await exec('2027-01-25T12:30:00', { MAX_ATTEMPTS: '10' });
		assert.equal(cnt(FEED), 0);
		assert.match(row(o, name).狀態, /停止重試/);
		setStatus(name, (s) => (s.attempts = 0));
		await exec('2027-01-25T13:30:00', { MAX_ATTEMPTS: '10' });
		assert(isDone(name));
	},
	async '部分發布後改了發文日：補發期限照開始發布時的算，不會變長'() {
		put('A');
		await ready(['A']);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON, { PUBLISH_DAYS: '1,4' });
		assert.equal(st('A').fb.state, 'done');
		assert.equal(st('A').until, T('2026-12-24T00:00:00') - 1);
		rule = null;
		const o = await exec('2026-12-24T09:30:00', { PUBLISH_DAYS: '1' });
		assert.equal(cnt(PUB), 1);
		assert.equal(row(o, 'A').狀態, '部分發布（已逾期）');
	},
	async 'IG 發布失敗只補 IG'() {
		put('A');
		await ready(['A']);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON);
		assert.equal(st('A').fb.state, 'done');
		rule = null;
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(cnt(PUB), 2);
		assert(isDone('A'));
	},
	async 'FB 失敗只補 FB'() {
		put('A');
		await ready(['A']);
		rule = (k) => k === FEED && [400, { error: { message: 'x', code: 100 } }];
		await exec(MON);
		rule = null;
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 2);
		assert.equal(cnt(PUB), 1);
		assert(isDone('A'));
	},
	async '發布時斷線：結果不明，不自動重發也不換下一篇'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		rule = (k) => k === FEED && 'drop';
		await exec(MON);
		rule = null;
		const o = await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(st('A').ig.state, 'done');
		assert.equal(row(o, 'A').狀態, '需人工確認');
		await exec('2026-12-28T12:30:00');
		assert.equal(st('B', true).fb.state, 'done');
	},
	async 補發失敗跨週不補() {
		put('A');
		await ready(['A']);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON);
		rule = null;
		const o = await exec('2026-12-28T12:30:00');
		assert.equal(cnt(PUB), 1);
		assert.match(row(o, 'A').狀態, /逾期/);
	},
	async 送出前先寫入發布中() {
		put('A');
		await ready(['A']);
		rule = (k) => {
			if (k === FEED) statusAtPublish = st('A').fb.state;
		};
		await exec(MON);
		assert.equal(statusAtPublish, 'publishing');
	},
	async 有問題的素材跳過並寫明原因() {
		put('A', { text: null });
		put('B', { files: { 'x.webp': '1' } });
		put('C', { photos: 11 });
		put('D', { photos: 0, files: { 'a.jpg': 'PNG!' } });
		put('E', { text: Buffer.from([0xa4, 0xa4, 0xa4]) });
		put('F');
		await ready(['F']);
		const o = await exec(MON);
		for (const k of 'ABCDE') {
			assert.equal(row(o, k).狀態, '素材有問題');
		}
		assert(isDone('F'));
	},
	async 剛放入的素材先等待() {
		for (const target of ['/A', '/A/1.jpg']) {
			put('A');
			const t = T(MON) / 1000 - 60;
			fs.utimesSync(base + target, t, t);
			await exec(MON);
			assert(!fs.existsSync(base + '/A/status.json'));
		}
		await exec('2026-12-21T13:30:00');
		assert.equal(st('A').review.version, 1);
	},
	async 'status.json 異常只停下該篇'() {
		const idle = '{"state":"pending"}';
		const list = [
			'{', 'null', '[]', '{}', '{"fb":{"state":"x"},"ig":{"state":"done"}}',
			`{"fb":${idle},"ig":${idle},"review":{"version":1,"approved":1}}`,
			`{"id":"x","fb":${idle},"ig":${idle},"schedule":{"kind":"weekly","date":"2026-99-99","week":""},"review":{"version":1,"approved":1}}`,
		];
		list.forEach((c, i) => put('A' + i, { files: { 'status.json': c } }));
		put('B');
		await ready(['B']);
		const o = await exec(MON);
		list.forEach((_, i) => assert.equal(row(o, 'A' + i).狀態, '需人工確認', 'A' + i));
		assert(isDone('B'));
		assert.equal(cnt(FEED), 1);
	},
	async 兩次檢查同時執行只發一次() {
		put('A');
		await ready(['A']);
		await Promise.all([exec(MON), exec(MON)]);
		assert.equal(cnt(FEED), 1);
		assert(!fs.existsSync(base + '/.lock'));
	},
	async '總覽：寫入失敗不記錄、成功後不重寫'() {
		put('A');
		const e = (err, o) => ({
			$input: { first: () => ({ json: err ? { error: 'busy' } : {} }) },
			$: () => ({ first: () => o[0] }),
		});
		let o = await exec(MON, { DRY_RUN: 'true' });
		assert(o[0].json.updateOverview);
		fs.writeFileSync(base + '/總覽.xlsx', '');
		await exec(MON, {}, '記住總覽內容', e(true, o));
		assert((await exec(MON, { DRY_RUN: 'true' }))[0].json.updateOverview);
		await exec(MON, {}, '記住總覽內容', e(false, o));
		assert(!(await exec(MON, { DRY_RUN: 'true' }))[0].json.updateOverview);
	},
	async '當機留下的鎖 20 分鐘後失效'() {
		put('A');
		await ready(['A']);
		fs.writeFileSync(base + '/.lock', String(T('2026-12-21T12:20:00')));
		await exec(MON);
		assert.equal(cnt(FEED), 0);
		await exec('2026-12-21T12:41:00');
		assert.equal(cnt(FEED), 1);
	},
	async '回應沒有貼文 ID 時停下確認'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		for (const k0 of [FEED, PUB]) {
			rule = (k) => k === k0 && [200, {}];
			await exec(k0 === FEED ? MON : '2026-12-28T12:30:00');
		}
		assert.equal(st('A').fb.state, 'publishing');
		assert.equal(st('B').ig.state, 'publishing');
		rule = null;
		const c = cnt(FEED) + cnt(PUB);
		await exec('2026-12-28T13:30:00');
		assert.equal(cnt(FEED) + cnt(PUB), c);
	},
	async '失敗滿 5 次後隔週換下一篇，attempts 歸零可重試'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		rule = (k) => k === 'POST IG/media' && [400, { error: { message: 'bad', code: 36003 } }];
		for (let i = 13; i < 20; i++) await exec(`2026-12-21T${i}:30:00`);
		assert.equal(st('A').attempts, 5);
		rule = null;
		await exec('2026-12-28T12:30:00');
		assert(isDone('B'));
		assert.equal(cnt(FEED), 1);
		setStatus('A', (s) => (s.attempts = 0));
		await exec('2027-01-04T12:30:00');
		assert(isDone('A'));
	},
	async 'text.txt 無法讀取只停下該篇'() {
		put('A', { text: null });
		fs.mkdirSync(base + '/A/text.txt');
		put('B');
		await ready(['B']);
		await exec(MON);
		assert(isDone('B'));
	},
	async 舊鎖過期時同時執行只發一次() {
		put('A');
		await ready(['A'], '2026-12-21T09:00:00');
		fs.writeFileSync(base + '/.lock', String(T('2026-12-21T10:00:00')));
		await Promise.all([exec(MON), exec(MON)]);
		assert.equal(cnt(FEED), 1);
	},
	// ---------- 範例資料夾和 note.txt ----------
	async '範例資料夾：自動建立 note.txt 和使用說明，已存在不覆蓋，也不會送審'() {
		const ex = base + '/_範例（請複製）';
		await exec(MON, { DRY_RUN: 'true' });
		assert.match(fs.readFileSync(ex + '/note.txt', 'utf8'), /類型（宣傳／成果／故事／知識）：\r\n主題：/);
		assert.match(fs.readFileSync(ex + '/使用說明.txt', 'utf8'), /複製這個資料夾/);
		assert.match(fs.readFileSync(ex + '/使用說明.txt', 'utf8'), /公開同意/);
		fs.writeFileSync(ex + '/note.txt', '改過');
		fs.writeFileSync(ex + '/1.jpg', jpg(1));
		fs.writeFileSync(ex + '/text.txt', '文案');
		const o = await exec(MON);
		assert.equal(fs.readFileSync(ex + '/note.txt', 'utf8'), '改過');
		assert(!fs.existsSync(ex + '/status.json'));
		assert(!row(o, '_範例（請複製）'));
		removeDir(ex);
		await exec('2026-12-21T13:30:00');
		assert(fs.existsSync(ex + '/note.txt'));
	},
	async '有設定 Gemini 時：放入空白 note.txt 也提醒一次；沒填的 note.txt 不交給 AI，也不再通知'() {
		put('A', { text: null });
		await dexec(MON, GENV);
		assert.match(fs.readFileSync(base + '/A/note.txt', 'utf8'), /^# 填在冒號後面/);
		await dsync('2026-12-21T12:32:00', GENV);
		assert.equal(said(/「A」有照片但還沒有 note\.txt，已放入空白的 note\.txt/), 1);
		settle('A');
		let o = await dexec('2026-12-21T13:30:00', GENV);
		await dsync('2026-12-21T13:32:00', GENV);
		assert.equal(gm.calls.length, 0, '空白範本不呼叫 Gemini');
		assert.match(row(o, 'A').說明, /note\.txt 還沒填寫/);
		assert.equal(said(/「A」/), 1, '只通知最初那一次');
		fs.writeFileSync(base + '/A/note.txt', NOTE_FULL.replace('2027-01-14 18:00', '2027-12-31 18:00'));
		settle('A');
		o = await dexec('2026-12-21T14:30:00', GENV);
		assert.equal(gm.calls.length, 1, '填了內容就交給 AI');
	},
	async '有照片沒有 note.txt 和 text.txt：放入空白 note.txt 並提醒一次；試跑不放，已有的不覆蓋'() {
		put('A', { text: null });
		put('B', { text: null, photos: 0, files: { 'a.txt': 'x' } });
		put('C', { text: null, files: { 'note.txt': '自己寫的' } });
		put('D');
		let o = await exec(MON, { ...DENV, DRY_RUN: 'true' });
		assert(!fs.existsSync(base + '/A/note.txt'));
		assert.match(row(o, 'A').說明, /缺少 note\.txt，請照「_範例（請複製）」/);
		o = await dexec(MON);
		assert.match(fs.readFileSync(base + '/A/note.txt', 'utf8'), /^# 填在冒號後面/);
		assert(!fs.existsSync(base + '/B/note.txt'));
		assert.equal(fs.readFileSync(base + '/C/note.txt', 'utf8'), '自己寫的');
		assert(!fs.existsSync(base + '/D/note.txt'));
		assert.match(row(o, 'A').說明, /note\.txt 缺少或看不懂：類型、主題、重點/);
		await dsync('2026-12-21T12:32:00');
		fs.unlinkSync(base + '/A/note.txt');
		await dexec('2026-12-21T13:30:00');
		await dsync('2026-12-21T13:32:00');
		assert.equal(said(/「A」有照片但還沒有 note\.txt，已放入空白的 note\.txt/), 1);
		assert(fs.existsSync(base + '/A/note.txt'));
		assert.equal(said(/「A」note\.txt 缺少/), 0);
		// 已送審過的，刪掉 text.txt 和 note.txt 也不放範本
		await submitted('2026-12-21T14:30:00');
		fs.unlinkSync(base + '/D/text.txt');
		settle('D');
		await dexec('2026-12-21T15:30:00');
		assert(!fs.existsSync(base + '/D/note.txt'));
	},
	async 'note.txt 有問題時在 Discord 說明一次，問題改變才再說明，剛改過的先等'() {
		put('A', { text: null, files: { 'note.txt': '類型：宣傳\n主題：導覽\n重點：螢火蟲' } });
		await dexec(MON);
		await dexec('2026-12-21T13:30:00');
		await dsync('2026-12-21T13:32:00');
		assert.equal(said(/「A」note\.txt 缺少或看不懂：日期和時間、地點、最晚發布時間/), 1);
		fs.writeFileSync(base + '/A/note.txt', '類型：宣傳\n主題：導覽\n日期和時間：2027-01-16\n地點：桐林\n重點：螢火蟲\n最晚發布時間：2027-01-14 18:00');
		await dexec('2026-12-21T14:30:00');
		await dsync('2026-12-21T14:32:00');
		assert.equal(said(/「A」note\.txt 缺少或看不懂：日期和時間，/), 1);
		fs.writeFileSync(base + '/A/note.txt', '類型：宣傳\n主題：導覽\n日期和時間：2027-01-16 09:00\n地點：桐林\n重點：螢火蟲\n最晚發布時間：2027-01-14 18:00');
		const t = T('2026-12-21T15:28:00') / 1000;
		fs.utimesSync(base + '/A/note.txt', t, t);
		await dexec('2026-12-21T15:30:00');
		await dsync('2026-12-21T15:32:00');
		assert.equal(said(/沒有設定 Gemini/), 0);
		await dexec('2026-12-21T16:30:00');
		await dsync('2026-12-21T16:32:00');
		assert.equal(said(/「A」note\.txt 已填好，但沒有設定 Gemini/), 1);
	},
	async 'note.txt 必填項目依類型檢查，缺少或看不懂就停下並列出項目'() {
		const cases = {
			宣傳缺: '類型：宣傳\n主題：導覽\n重點：螢火蟲',
			宣傳齊: '類型：宣傳\n主題：導覽\n日期和時間：2027-01-16 09:00\n地點：桐林\n重點：螢火蟲\n最晚發布時間：2027-01-14 18:00',
			成果齊: '類型：成果\n主題：導覽\n日期和時間：2027/1/16\n地點：桐林\n重點：螢火蟲',
			故事齊: '類型：故事\n主題：老茶園\n重點：種了五十年',
			看不懂: '類型：活動\n主題：導覽\n日期和時間：下週六早上\n地點：桐林\n重點：螢火蟲\n最晚發布時間：1/14',
			宣傳日期錯: '類型：宣傳\n主題：導覽\n日期和時間：下週六早上\n地點：桐林\n重點：螢火蟲\n最晚發布時間：1/14',
			整段: '1/16 早上九點在桐林社區辦生態導覽，名額 20 人。\n報名到 1/14 晚上六點。',
			補上項目: '類型：宣傳\n主題：導覽\n日期和時間：2027-01-16 09:00\n地點：桐林\n最晚發布時間：2027-01-14 18:00\n\n1/16 早上九點在桐林社區辦生態導覽。',
			不認識的項目: '類型：故事\n主題：老茶園\n備註：去年秋天拍的',
		};
		for (const [name, content] of Object.entries(cases)) put(name, { text: null, files: { 'note.txt': content } });
		put('有文案', { files: { 'note.txt': '類型：故事\n隨便寫' } });
		const o = await exec(MON);
		const ai = /note\.txt 已填好，但沒有設定 Gemini/;
		assert.match(row(o, '宣傳缺').說明, /缺少或看不懂：日期和時間、地點、最晚發布時間，/);
		for (const name of ['宣傳齊', '成果齊', '故事齊', '補上項目', '不認識的項目']) assert.match(row(o, name).說明, ai, name);
		assert.match(row(o, '看不懂').說明, /缺少或看不懂：類型，/);
		assert.match(row(o, '宣傳日期錯').說明, /缺少或看不懂：日期和時間、最晚發布時間，/);
		assert.match(row(o, '整段').說明, /缺少或看不懂：類型、主題，/);
		for (const name of Object.keys(cases)) assert(!fs.existsSync(`${base}/${name}/送審副本-v1`), name);
		assert.equal(row(o, '有文案').狀態, '待審核');
	},
	// ---------- Gemini 寫文案 ----------
	async 'AI 初稿：只有 note.txt 時請 Gemini 寫，日期地點報名由程式填入；不傳照片和說明行；試跑不呼叫'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		put('B');
		let o = await exec(MON, { ...GENV, DRY_RUN: 'true' });
		assert.equal(gm.calls.length, 0);
		assert.match(row(o, 'A').說明, /試跑時不呼叫 AI/);
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		const [c] = gm.calls;
		assert.equal(c.key, 'GK');
		assert.match(c.path, /^\/v1beta\/models\/gemini-test:generateContent/);
		assert(c.prompt.includes('認識北溝溪的螢火蟲') && !c.prompt.includes('說明不要傳') && !c.body.includes('inlineData'));
		assert(!gm.calls.some((x) => x.prompt.includes('測試文案')), '有 text.txt 的不傳');
		const d = draftOf('A');
		assert.equal(d, '一起來北溝走走吧！\n\n📌 生態導覽\n📅 時間：1/16（六） 09:00\n📍 地點：桐林社區\n📝 報名：https://forms.gle/x\n\n帶大家認識北溝溪的螢火蟲。\n\n歡迎一起參加！\n\n#北溝復麗 #朝陽科技大學 #USR #霧峰 #生態保育');
		assert.equal(fs.readFileSync(`${base}/A/送審副本-v1/text.txt`, 'utf8'), d);
		assert.equal(st('A').review.draft, 'draft-v1.txt');
		await dsync('2026-12-21T09:32:00', GENV);
		assert.equal(caption(review('A')), d);
		assert.match(review('A').content, /🔄 請 AI 換一種寫法/);
		assert(!review('A').content.includes('AI 從 note.txt 整理'));
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(gm.calls.length, 1, '寫好後不重寫');
		o = await dexec('2026-12-21T11:30:00', { GEMINI_MODEL: 'gemini-x' });
		assert.equal(row(o, 'A').審核狀態, '待審核（第 1 版）', '拿掉金鑰後已寫好的草稿照常使用');
	},
	async 'GEMINI_MODEL 空白時不使用 AI（程式沒有預設模型），提醒頻道通知一次'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		const env = { GEMINI_API_KEY: 'GK', GEMINI_MODEL: '  ' };
		let o = await dexec('2026-12-21T09:30:00', env);
		await dsync('2026-12-21T09:32:00', env);
		assert.equal(gm.calls.length, 0);
		assert.match(row(o, 'A').說明, /沒有設定 Gemini（\.env 的 GEMINI_API_KEY 和 GEMINI_MODEL）/);
		assert.equal(said(/GEMINI_MODEL 是空白/), 1);
		o = await dexec('2026-12-21T10:30:00', env);
		await dsync('2026-12-21T10:32:00', env);
		assert.equal(said(/GEMINI_MODEL 是空白/), 1, '只通知一次');
		await dexec('2026-12-21T11:30:00', GENV);
		assert.equal(gm.calls.length, 1, '填了模型就使用 AI');
		assert(gm.calls[0].path.includes('/models/gemini-test:generateContent'));
	},
	async 'AI 整理沒照格式的 note.txt：送審列出 AI 補上的項目請你確認；AI 也找不到就停下，改了 note.txt 才再試'() {
		put('A', { text: null, files: { 'note.txt': '1/16 早上九點在桐林社區辦生態導覽，名額 20 人。報名到 1/14 晚上六點。' } });
		put('B', { text: null, files: { 'note.txt': '想介紹一下北溝。' } });
		gm.rule = (p) => p.includes('桐林社區辦')
			? { ...DRAFT_OK, type: '宣傳', topic: '生態導覽', date: '2027-01-16', time: '09:00', place: '桐林社區', deadline: '2027-01-14 18:00' }
			: { ...DRAFT_OK, type: '故事', topic: '' };
		const o = await dexec('2026-12-21T09:30:00', GENV);
		await dsync('2026-12-21T09:32:00', GENV);
		const m = review('A').content;
		assert.match(m, /🤖 \*\*AI 從 note\.txt 整理的資料，請確認：\*\*\n・類型：宣傳\n・主題：生態導覽\n・日期和時間：2027-01-16 09:00\n・地點：桐林社區\n・最晚發布時間：2027-01-14 18:00/);
		assert.match(m, /最晚發布：2027-01-14 18:00/);
		assert.match(row(o, 'B').說明, /note\.txt 缺少「主題」，AI 也找不到，請在 note\.txt 補上/);
		assert(!fs.existsSync(`${base}/B/draft-v1.txt`));
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(gm.calls.length, 2, 'AI 也找不到的不重試');
		await dsync('2026-12-21T10:32:00', GENV);
		assert.equal(said(/「B」note\.txt 缺少「主題」，AI 也找不到/), 1);
		gm.rule = () => ({ ...DRAFT_OK, type: '故事', topic: '北溝' });
		edit('B', 'note.txt', '想介紹一下北溝的老茶園。');
		await dexec('2026-12-21T11:30:00', GENV);
		assert(fs.existsSync(`${base}/B/draft-v1.txt`));
		assert.equal(st('A').review.approved, null);
	},
	async 'AI 寫了日期或網址時重寫一次，還是不行記失敗；3 次後停止並提醒，改了 note.txt 才再試'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		gm.rule = () => ({ ...DRAFT_OK, body: '1/16 見！' });
		let o = await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 2);
		assert(gm.calls[1].prompt.includes('上一次的結果不符合規則：寫了日期或時間'));
		assert.match(row(o, 'A').說明, /等待 AI 寫文案，上次失敗：寫出的文案不符合規則/);
		gm.rule = () => ({ ...DRAFT_OK, closing: '詳見 https://x.com' });
		await dexec('2026-12-21T10:30:00', GENV);
		o = await dexec('2026-12-21T11:30:00', GENV);
		assert.equal(gm.calls.length, 6);
		assert.match(row(o, 'A').說明, /AI 寫文案失敗 3 次，已停止：寫出的文案不符合規則（寫了網址）。修改 note\.txt 後會再試/);
		await dexec('2026-12-21T12:30:00', GENV);
		assert.equal(gm.calls.length, 6);
		await dsync('2026-12-21T12:32:00', GENV);
		assert.equal(said(/「A」AI 寫文案失敗 3 次/), 1);
		gm.rule = null;
		edit('A', 'note.txt', NOTE_FULL + '\n多一句');
		await dexec('2026-12-21T13:30:00', GENV);
		assert(fs.existsSync(`${base}/A/draft-v1.txt`));
	},
	async 'Gemini 額度用完暫停一小時並提醒一次，之後自動再試；斷線不算失敗次數；金鑰錯誤暫停 6 小時'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		put('B', { text: null, files: { 'note.txt': NOTE_FULL.replace('生態導覽', '茶園導覽') } });
		gm.rule = () => [429, { error: { message: 'Resource exhausted' } }];
		let o = await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 1, '額度用完就不再呼叫其他篇');
		assert.match(row(o, 'A').說明, /Gemini 暫停使用到 2026-12-21 10:30（額度用完或太頻繁/);
		await dsync('2026-12-21T09:32:00', GENV);
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert.equal(said(/Gemini 暫停使用 1 小時：額度用完/), 1);
		gm.rule = () => 'drop';
		await dexec('2026-12-21T10:31:00', GENV);
		assert.equal(st('A').ai.fails, 0);
		gm.rule = () => [400, { error: { message: 'API key not valid. Please pass a valid API key.' } }];
		o = await dexec('2026-12-21T11:31:00', GENV);
		assert.match(row(o, 'A').說明, /Gemini 暫停使用到 2026-12-21 17:31（設定有誤，請確認 \.env 的 GEMINI_API_KEY/);
		gm.rule = null;
		const n = gm.calls.length;
		await dexec('2026-12-21T17:00:00', GENV);
		assert.equal(gm.calls.length, n);
		await dexec('2026-12-21T17:32:00', GENV);
		assert(fs.existsSync(`${base}/A/draft-v1.txt`) && fs.existsSync(`${base}/B/draft-v1.txt`));
	},
	async '🔄 和修改意見：先暫停，AI 重寫後在同一則論壇貼文貼新版本；最多 3 次；沒設定 AI 照舊說明'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.approved, 1);
		react(review('A'), '🔄');
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(said(/收到 🔄，AI 會換一種寫法（第 1 次，最多 3 次）/), 1);
		assert.equal(said(/AI 已重寫（存成 draft-v1\.txt/), 1);
		assert.equal(st('A').review.version, 2);
		assert.equal(st('A').review.approved, null);
		assert.equal(caption(review('A')), '測試文案 😀（新寫法）\n#標籤');
		assert(gm.calls[0].prompt.startsWith('請把下面的貼文換一種語氣'));
		assert.equal(threadOf('A').id, review('A').channel_id);
		say('改短一點', review('A'));
		await dsync('2026-12-21T09:47:00', GENV);
		assert(gm.calls[1].prompt.includes('使用者的意見：改短一點'));
		assert.equal(st('A').review.version, 3);
		say('再活潑一點', review('A'));
		await dsync('2026-12-21T09:52:00', GENV);
		assert.equal(st('A').review.version, 4);
		say('最後一次', review('A'));
		await dsync('2026-12-21T09:57:00', GENV);
		assert.equal(said(/已經請 AI 重寫 3 次，達到上限/), 1);
		assert.equal(gm.calls.length, 3);
		assert.equal(st('A').review.version, 4);
		put('B');
		await submitted('2026-12-21T10:30:00');
		react(review('B'), '🔄');
		await dsync('2026-12-21T10:37:00');
		assert.equal(said(/🔄 需要 AI 寫文案，這個功能還沒啟用/), 1);
	},
	async 'AI 改寫改了日期或網址就不採用，這篇維持暫停；額度用完時保留要求，之後自動重寫'() {
		put('A', { text: '12/28 在桐林見 https://x.com\n#標籤' });
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		gm.rule = () => ({ caption: '在桐林見\n#標籤' });
		say('換個說法', review('A'));
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(gm.calls.length, 2);
		assert.equal(said(/AI 沒有換成新的文案：改寫的結果不符合規則（日期、時間或網址和原本的不同）/), 1);
		assert.equal(st('A').review.version, 1);
		assert.equal(st('A').review.approved, null);
		await dexec(MON, GENV);
		assert.equal(cnt(FEED), 0, '暫停的不發布');
		gm.rule = () => [429, { error: { message: 'quota' } }];
		say('再換一次', review('A'));
		await dsync('2026-12-21T12:42:00', GENV);
		assert.equal(said(/AI 暫時無法重寫/), 1);
		await dsync('2026-12-21T12:47:00', GENV);
		assert.equal(said(/AI 暫時無法重寫|Gemini 暫停使用到/), 1, '只說明一次');
		gm.rule = () => ({ caption: '12/28 在桐林見，換個說法 https://x.com\n#標籤' });
		await dsync('2026-12-21T13:47:00', GENV);
		assert.equal(st('A').review.version, 2);
		assert.equal(said(/AI 已重寫/), 1);
	},
	async 'AI 寫的貼文通過後又改了 note.txt：重寫初稿並重新送審，原本的通過失效'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		await submitted(undefined, GENV);
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.approved, 1);
		edit('A', 'note.txt', NOTE_FULL.replace('螢火蟲', '螢火蟲和青蛙'));
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(gm.calls.length, 2);
		assert(gm.calls[1].prompt.includes('青蛙'));
		assert.equal(st('A').review.version, 2);
		assert.equal(st('A').review.draft, 'draft-v2.txt');
		assert.equal(st('A').review.approved, null);
	},
	async 'AI 寫的貼文再按 🔄：新版本用重寫的草稿，之後的檢查不會換回初稿'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		await submitted(undefined, GENV);
		react(review('A'), '🔄');
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.draft, 'draft-v2.txt');
		assert.match(draftOf('A', 2), /（新寫法）\n#北溝復麗/);
		assert.match(review('A').content, /AI 從 note\.txt 整理|第 2 版/);
		await dexec('2026-12-21T10:30:00', GENV);
		await dsync('2026-12-21T10:32:00', GENV);
		assert.equal(st('A').review.version, 2, '沒有換回初稿重新送審');
		assert.equal(caption(review('A')), draftOf('A', 2));
		assert.equal(gm.calls.length, 2);
	},
	async 'note.txt 剛改過 5 分鐘內先不請 AI 寫'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		const t = T('2026-12-21T09:28:00') / 1000;
		fs.utimesSync(base + '/A/note.txt', t, t);
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 0);
		await dexec('2026-12-21T10:30:00', GENV);
		assert.equal(gm.calls.length, 1);
	},
	async '等待中的重寫要求，遇到新版本（例如用「全文：」換過）就作廢，不會改到新版'() {
		put('A');
		await submitted();
		gm.rule = () => [429, { error: { message: 'quota' } }];
		say('換個說法', review('A'));
		await dsync('2026-12-21T09:37:00', GENV);
		say('全文：我自己寫的文案', review('A'));
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(st('A').review.version, 2);
		gm.rule = null;
		await dsync('2026-12-21T10:42:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert.equal(st('A').review.version, 2);
		assert(!st('A').ai.request);
	},
	// ---------- Codex 審查步驟 5 後補上的情境 ----------
	async '上傳期間按 🔄，發布前最後確認擋下，不發舊文案'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		rule = (k) => {
			if (k === 'POST IG/media') react(review('A'), '🔄');
		};
		await dexec(MON, GENV);
		rule = null;
		assert.equal(cnt(FEED), 0);
	},
	async '重寫達到上限後再提出修改，也先暫停，不照舊文案發布'() {
		put('A');
		await submitted();
		setStatus('A', (s) => (s.ai = { rewrites: 3 }));
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.approved, 1);
		say('報名地點寫錯了', review('A'));
		await dsync('2026-12-21T09:42:00', GENV);
		assert.equal(said(/達到上限，這次沒有重寫\*\*\n-\n這篇先暫停/), 1);
		await dexec(MON, GENV);
		assert.equal(cnt(FEED), 0);
		assert.equal(gm.calls.length, 0);
	},
	async '等 AI 重寫期間改動圖示也不解除暫停，不發舊文案'() {
		put('A');
		await submitted();
		react(review('A'), '✅');
		await dsync('2026-12-21T09:37:00', GENV);
		gm.rule = () => [429, { error: { message: 'quota' } }];
		say('換個說法', review('A'));
		await dsync('2026-12-21T09:42:00', GENV);
		unreact(review('A'), '✅');
		await dsync('2026-12-21T09:47:00', GENV);
		react(review('A'), '✅');
		await dsync('2026-12-21T09:52:00', GENV);
		assert.equal(st('A').review.approved, null);
		await dexec(MON, GENV);
		assert.equal(cnt(FEED), 0);
	},
	async 'AI 補上的最晚發布時間，部分發布後補發時照樣使用'() {
		const name = '[指定 2026-12-22] A';
		put(name, { text: null, files: { 'note.txt': '12/22 下午一點報名截止的導覽活動。' } });
		gm.rule = () => ({ ...DRAFT_OK, type: '宣傳', topic: '導覽', date: '2026-12-26', time: '09:00', place: '桐林', deadline: '2026-12-22 13:00' });
		await exec('2026-12-21T09:30:00', GENV);
		approve(name);
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec('2026-12-22T12:30:00', GENV);
		rule = null;
		assert.equal(cnt(FEED), 1);
		const o = await exec('2026-12-22T13:30:00', GENV);
		assert.equal(cnt(PUB), 1);
		assert.equal(row(o, name).狀態, '部分發布（已逾期）');
	},
	async 'Gemini 連線失敗暫停 15 分鐘，不會每次都重試'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		gm.rule = () => 'drop';
		await dexec('2026-12-21T09:30:00', GENV);
		await dexec('2026-12-21T09:40:00', GENV);
		assert.equal(gm.calls.length, 1);
		gm.rule = null;
		await dexec('2026-12-21T09:46:00', GENV);
		assert.equal(gm.calls.length, 2);
		assert(fs.existsSync(`${base}/A/draft-v1.txt`));
	},
	async 'AI 改寫只改了完整日期的「日」也不採用'() {
		put('A', { text: '2027-01-16 在桐林見\n#標籤' });
		await submitted();
		gm.rule = () => ({ caption: '2027-01-19 在桐林見，換個說法\n#標籤' });
		say('換個說法', review('A'));
		await dsync('2026-12-21T09:37:00', GENV);
		assert.equal(st('A').review.version, 1);
		assert.equal(said(/日期、時間或網址和原本的不同/), 1);
	},
	async '寫初稿期間另一篇的 note.txt 被改：那篇這次不寫，下次用新內容寫'() {
		put('A', { text: null, files: { 'note.txt': NOTE_FULL } });
		put('B', { text: null, files: { 'note.txt': NOTE_FULL.replace('桐林社區', '甲寅社區') } });
		gm.rule = (p) => {
			if (p.includes('地點：桐林社區')) fs.writeFileSync(`${base}/B/note.txt`, NOTE_FULL.replace('桐林社區', '吉峰社區'));
		};
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(gm.calls.length, 1);
		assert(!fs.existsSync(`${base}/B/draft-v1.txt`));
		gm.rule = null;
		await dexec('2026-12-21T10:30:00', GENV);
		assert.match(draftOf('B'), /吉峰社區/);
	},
	async '宣傳的時間寫在重點裡：AI 補上時間並列出請你確認'() {
		put('A', { text: null, files: { 'note.txt': '類型：宣傳\n主題：導覽\n日期和時間：2027-01-16\n地點：桐林\n重點：早上九點集合\n最晚發布時間：2027-01-14 18:00' } });
		gm.rule = () => ({ ...DRAFT_OK, date: '2027-01-16', time: '09:00' });
		await dexec('2026-12-21T09:30:00', GENV);
		assert.match(draftOf('A'), /📅 時間：1\/16（六） 09:00/);
		assert.deepEqual(st('A').ai.guessed, ['日期和時間']);
	},
	async 'AI 寫好初稿的同一次檢查就送審（不用等 5 分鐘）'() {
		const name = '[指定 2027-12-31] A';
		put(name, { text: null, files: { 'note.txt': NOTE_FULL.replace('2027-01-14 18:00', '2027-12-31 18:00') } });
		const realNow = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19);
		await dexec(realNow, GENV);
		assert(fs.existsSync(`${base}/${name}/draft-v1.txt`));
		assert.equal(st(name).review.version, 1);
	},
	async 'Docker 掛載的資料夾不能改檔案時間：AI 照樣寫好並在同一次檢查送審，不算失敗'() {
		const name = '[指定 2027-12-31] A';
		put(name, { text: null, files: { 'note.txt': NOTE_FULL.replace('2027-01-14 18:00', '2027-12-31 18:00') } });
		const realNow = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19);
		const utimes = fs.utimesSync;
		fs.utimesSync = (...a) => {
			if (new Error().stack.includes('at settle')) return utimes(...a);
			throw Object.assign(new Error('EPERM: operation not permitted, utime'), { code: 'EPERM' });
		};
		try {
			await dexec(realNow, GENV);
		} finally {
			fs.utimesSync = utimes;
		}
		assert.deepEqual(fs.readdirSync(`${base}/${name}`).filter((f) => f.startsWith('draft-')), ['draft-v1.txt']);
		assert.equal(st(name).ai.draft, 'draft-v1.txt');
		assert(!st(name).ai.fails && !st(name).ai.error);
		assert.equal(st(name).review.version, 1);
		assert.equal(gm.calls.length, 1);
	},
	async 'AI 初稿沒有寫內容時重寫一次，不算使用者的重寫次數；一直沒寫就不送審'() {
		putCards();
		let count = 0;
		gm.rule = () => ({ ...DRAFT_OK, body: ++count === 1 ? ' ' : DRAFT_OK.body });
		await dexec(cardTime, GENV);
		assert.equal(gm.calls.length, 2);
		assert(gm.calls[1].prompt.includes('沒有寫 body'));
		assert(draftOf('A').includes(DRAFT_OK.body));
		assert.equal(st('A').ai.rewrites, 0);
		gm.rule = () => ({ ...DRAFT_OK, body: undefined });
		edit('A', 'note.txt', cardNote(['改過。', '乙。']));
		await dexec('2026-12-21T09:30:00', GENV);
		assert.equal(st('A').ai.fails, 1);
		assert(!st('A').ai.draft);
		assert.equal(reviews().length, 0);
	},
	// ---------- 圖卡題材 ----------
	async '圖卡題材：沒有題材時放入設定檔、照設定搜尋並存成題材，出處只用搜尋結果，在 Discord 通知'() {
		await dexec(MON, TENV);
		const settings = fs.readFileSync(`${EG()}/題材設定.txt`, 'utf8');
		assert(settings.includes('\r\n限定網站：gov.tw、edu.tw\r\n') && !/^主題：/m.test(settings));
		assert.equal(tv.calls.length, 0);
		await dsync(MON, TENV);
		assert.equal(said(/題材設定.*還沒填/), 1);
		writeSettings(OLD_SETTINGS);
		await dexec(MON, TENV);
		// 主題輪流，每個主題用 2 行關鍵字，最多 6 次：生態 2、歷史 2、農業 1，銀髮要 2 次會超過，留到下次
		assert.deepEqual(tv.calls.map((c) => c.query), ['霧峰 北溝 生態', '桐林 九九峰 動物 植物', '霧峰 北溝 故宮 文物', '桐林 吉峰 甲寅 地名由來', '霧峰 桐林 農業 特產']);
		assert(tv.calls.every((c) => c.auth === 'Bearer tvly-test' && c.include_domains.join() === 'gov.tw,edu.tw'));
		assert.equal(research().length, 3);
		assert(research()[0].system.includes('只能根據提供的搜尋結果'));
		assert.deepEqual(topicsIn().sort(), ['農業與產業-霧峰 桐林 農業 特產', '歷史與文化-霧峰 北溝 故宮 文物', '生態與自然-霧峰 北溝 生態'].sort());
		const note = fs.readFileSync(`${EG()}/生態與自然-霧峰 北溝 生態/note.txt`, 'utf8');
		assert(note.includes('# 出處：https://www.example.gov.tw/%E9%9C%A7%E5%B3%B0-%E5%8C%97%E6%BA%9D-%E7%94%9F%E6%85%8B/1 （文章日期：不明）\r\n'));
		assert(note.includes('類型：知識\r\n主題：霧峰 北溝 生態\r\n重點：第一句重點。\r\n重點：第二句重點。'));
		assert(!note.includes('/2'));
		// 不會被排程或送審
		assert.equal(reviews().length, 0);
		assert.equal(egState().theme, '銀髮生活');
		assert.equal(egState().nextSearchAt, T(MON) + 24 * 3600 * 1000);
		await dsync('2026-12-21T12:32:00', TENV);
		assert.equal(said(/新增了 3 個圖卡題材/), 1);
		assert.equal(said(/生態與自然：霧峰 北溝 生態/), 1);
	},
	async '圖卡題材：新的文章排前面，日期不明的排最後，日期寫進出處'() {
		writeSettings('限定網站：gov.tw\n主題：歷史\n關鍵字：北溝');
		const page = (n, date) => ({ title: `文章${n}`, url: `https://a.gov.tw/${n}`, content: `內容${n}`, published_date: date });
		tv.rule = () => ({ results: [page(1, null), page(2, 'Mon, 24 Jul 2023 00:00:00 GMT'), page(3, '看不懂'), page(4, 'Thu, 06 Nov 2025 00:00:00 GMT')] });
		gm.rule = () => ({ topics: [{ title: '新題材', points: ['第一句。', '第二句。'], sources: [1, 3] }] });
		await dexec(MON, TENV);
		assert.equal(tv.calls[0].include_published_date, true);
		const [call] = research();
		assert.deepEqual([...call.prompt.matchAll(/標題：(文章\d)\n日期：(\S+)/g)].map((m) => m[1] + m[2]), ['文章42025-11-06', '文章22023-07-24', '文章1不明', '文章3不明']);
		assert(call.system.includes('不要寫會隨時間改變的內容') && call.system.includes('優先選日期較新的'));
		const note = fs.readFileSync(`${EG()}/歷史-新題材/note.txt`, 'utf8');
		assert(note.includes('# 出處：https://a.gov.tw/4 （文章日期：2025-11-06）\r\n# 出處：https://a.gov.tw/1 （文章日期：不明）'));
	},
	async '圖卡：出處有文章日期時送審訊息照樣列出，圖卡只寫網域'() {
		putCards();
		edit('A', 'note.txt', cardNote(['甲。', '乙。']).replace('/page', '/page （文章日期：2025-11-06）'));
		await dexec(cardTime, GENV);
		await submitted('2026-12-21T09:30:00', GENV);
		assert.match(JSON.stringify(review('A').embeds), /https:\/\/example.gov.tw\/page （文章日期：2025-11-06）/);
		assert.equal(st('A').cards.items[3].body, '資料來源：example.gov.tw');
	},
	async '圖卡題材：一天內不重找；隔天從下一個主題接著找，用過的網址不再交給 Gemini'() {
		writeSettings(OLD_SETTINGS);
		await dexec(MON, TENV);
		await dexec('2026-12-21T18:30:00', TENV);
		assert.equal(tv.calls.length, 5);
		tv.calls = [];
		gm.calls = [];
		await dexec('2026-12-22T12:30:00', TENV);
		assert.deepEqual(tv.calls.map((c) => c.query), ['霧峰 社區照顧關懷據點 長輩', '台中 銀髮 健康促進 活動', '霧峰 北溝 生態', '桐林 九九峰 動物 植物', '霧峰 北溝 故宮 文物', '桐林 吉峰 甲寅 地名由來']);
		const eco = research().find((c) => c.prompt.startsWith('題材類別：生態與自然'));
		const slug = encodeURIComponent('霧峰-北溝-生態');
		assert(!eco.prompt.includes(`${slug}/1`) && eco.prompt.includes(`${slug}/2`));
		assert(eco.prompt.includes('已經有的題材（不要重複）：') && eco.prompt.includes('霧峰 北溝 故宮 文物'));
		assert(topicsIn().includes('銀髮生活-霧峰 社區照顧關懷據點 長輩'));
		assert.equal(topicsIn().length, 4);
	},
	async '圖卡題材：已有 EVERGREEN_LOW 個題材就不找'() {
		writeSettings(OLD_SETTINGS);
		for (let i = 1; i <= 2; i++) {
			fs.mkdirSync(`${EG()}/題材${i}`, { recursive: true });
			fs.writeFileSync(`${EG()}/題材${i}/note.txt`, `主題：題材${i}`);
		}
		fs.mkdirSync(`${EG()}/沒有 note 的資料夾`);
		await dexec(MON, { ...TENV, EVERGREEN_LOW: '2' });
		assert.equal(tv.calls.length, 0);
		await dexec('2026-12-21T13:30:00', { ...TENV, EVERGREEN_LOW: '3' });
		assert.equal(tv.calls.length, 5);
		assert(research()[0].prompt.includes('題材1、題材2'));
	},
	async '圖卡題材：使用者自訂的主題、關鍵字和限定網站'() {
		writeSettings('# 說明\n限定網站：https://Example.org/ , npm.gov.tw\n\n主題：自訂主題\n顏色：\n關鍵字：甲　乙   丙\n');
		await dexec(MON, TENV);
		assert.deepEqual(tv.calls.map((c) => [c.query, c.include_domains.join()]), [['甲 乙 丙', 'example.org,npm.gov.tw']]);
		assert.deepEqual(topicsIn(), ['自訂主題-甲 乙 丙']);
	},
	async '圖卡題材：題材設定.txt 寫錯時說明第幾行，暫停找題材'() {
		const cases = [
			['限定網站：gov.tw\n主題：A\n關鍵：x\n', /第 3 行看不懂：「關鍵：x」/],
			['限定網站：gov.tw\n關鍵字：x\n', /第 2 行的「關鍵字：」上面沒有「主題：」/],
			['限定網站：gov.tw\n主題：A\n顏色：綠色\n關鍵字：x\n', /第 3 行的顏色「綠色」格式不對/],
			['限定網站：gov.tw\n主題：A\n關鍵字：x\n主題：B\n', /第 4 行的主題「B」下面沒有「關鍵字：」/],
			['主題：A\n關鍵字：x\n', /缺少「限定網站：」/],
			['限定網站：gov.tw\n限定網站：edu.tw\n主題：A\n關鍵字：x\n', /第 2 行又寫了一次/],
			['限定網站：政府網站\n主題：A\n關鍵字：x\n', /「政府網站」不是網站名稱/],
			['限定網站：gov.tw\n主題：A\n關鍵字：x\n主題：A\n關鍵字：y\n', /第 4 行的主題「A」重複了/],
			['限定網站：gov.tw\n# 只有說明\n', /還沒填.*主題/, /題材設定\.txt 還沒填/],
		];
		for (const [i, [text, re, result = /題材設定\.txt 有錯/]] of cases.entries()) {
			writeSettings(text);
			const o = await dexec(`2026-12-21T0${i}:30:00`, TENV);
			assert(o[0].json.結果.some((t) => result.test(t)), text);
			await dsync(`2026-12-21T0${i}:32:00`, TENV);
			assert.equal(said(re), 1, String(re));
		}
		assert.equal(tv.calls.length, 0);
		assert(!fs.existsSync(`${base}/.evergreen.json`));
	},
	async '圖卡題材：Gemini 回覆的出處不在搜尋結果、格式不對或重複的題材都不收'() {
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && {
			topics: [
				{ title: '出處超出範圍', points: ['句子。', '句子。'], sources: [3] },
				{ title: '出處是網址', points: ['句子。', '句子。'], sources: ['https://fake.gov.tw'] },
				{ title: '沒有出處', points: ['句子。', '句子。'], sources: [] },
				{ title: '只有一句重點', points: ['句子。'], sources: [1] },
				{ title: '重點太多', points: ['一。', '二。', '三。', '四。', '五。'], sources: [1] },
				{ title: '這是一個超過三十個字的題材名稱這是一個超過三十個字的題材名稱啊', points: ['句子。', '句子。'], sources: [1] },
				{ title: '可以用的題材', points: ['句子。', '地點：句子開頭像項目名稱。'], sources: [2, 2] },
				{ title: '可以用的題材！', points: ['重複。', '重複。'], sources: [1] },
				{ title: '和上一個用同一個網頁', points: ['句子。', '句子。'], sources: [2] },
			],
		};
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		await dexec(MON, TENV);
		assert.deepEqual(topicsIn(), ['A-可以用的題材']);
		const note = fs.readFileSync(`${EG()}/A-可以用的題材/note.txt`, 'utf8');
		assert.equal(note.match(/# 出處：/g).length, 1);
		assert(note.includes('# 出處：https://www.example.gov.tw/x/2'));
		// 每句都有「重點：」，不會被當成「地點」
		assert(note.includes('重點：句子。\r\n重點：地點：句子開頭像項目名稱。'));
	},
	async '圖卡題材：題材名稱有不能當資料夾名稱的字元、同名時加編號'() {
		fs.mkdirSync(`${EG()}/A-一半二`, { recursive: true });
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && { topics: [{ title: '一半/二', points: ['句子。', '句子。'], sources: [1] }] };
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		await dexec(MON, TENV);
		assert(topicsIn().includes('A-一半二（2）'));
		// Windows 的保留名稱、截斷後結尾是句點
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && { topics: [{ title: prompt.includes('CON') ? '資料' : '資料二', points: ['句子。', '句子。'], sources: [2] }] };
		writeSettings(`限定網站：gov.tw\n主題：CON.甲\n關鍵字：y\n主題：${'乙'.repeat(59)}.丙\n關鍵字：z\n`);
		await dexec('2026-12-22T12:30:00', TENV);
		assert(topicsIn().includes('題材-CON.甲-資料'));
		// 截到 60 個字剛好以句點結尾，去掉句點
		assert(topicsIn().includes('乙'.repeat(59)));
	},
	async '圖卡題材：Tavily 金鑰錯誤時通知、隔天再試，發布照常'() {
		writeSettings(OLD_SETTINGS);
		put('A');
		await ready(['A']);
		tv.rule = () => [401, { detail: { error: 'Unauthorized' } }];
		const o = await exec(MON, TENV);
		assert.equal(cnt(FEED), 1);
		assert(o[0].json.結果.some((t) => /中途停止：Tavily 金鑰無效/.test(t)));
		assert.equal(tv.calls.length, 1);
		assert.equal(egState().nextSearchAt, T(MON) + 24 * 3600 * 1000);
		assert.equal(topicsIn().length, 0);
	},
	async '圖卡題材：Tavily 暫時連不上，一小時後再試；額度用完時通知'() {
		writeSettings(OLD_SETTINGS);
		tv.rule = () => [500, {}];
		await dexec(MON, TENV);
		assert.equal(egState().nextSearchAt, T(MON) + 3600 * 1000);
		await dexec('2026-12-21T13:00:00', TENV);
		assert.equal(tv.calls.length, 1);
		// 連續 3 次暫時失敗就改成隔天
		await dexec('2026-12-21T13:30:00', TENV);
		await dexec('2026-12-21T14:30:00', TENV);
		assert.equal(tv.calls.length, 3);
		assert.equal(egState().nextSearchAt, T('2026-12-21T14:30:00') + 24 * 3600 * 1000);
		tv.rule = () => [432, { detail: { error: 'limit' } }];
		await dexec('2026-12-22T14:30:00', TENV);
		assert.equal(tv.calls.length, 4);
		assert.equal(egState().failures, 0);
		await dsync('2026-12-22T14:32:00', TENV);
		assert.equal(said(/找圖卡題材失敗：Tavily 這個月的免費額度用完了/), 1);
	},
	async '圖卡題材：Gemini 太忙或斷線時一小時後再試，連續 3 次改成隔天，恢復後從同一個主題接著找'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n主題：B\n關鍵字：y\n');
		const busy = (theme, reply) => (prompt) => prompt.startsWith('題材類別：' + theme) && reply;
		// A 找到了，B 遇到太忙
		gm.rule = busy('B', [503, { error: { message: 'high demand' } }]);
		await dexec(MON, TENV);
		assert.equal(topicsIn().length, 1);
		assert.equal(egState().theme, 'B');
		assert.equal(egState().nextSearchAt, T(MON) + 3600 * 1000);
		gm.rule = busy('B', 'drop');
		await dexec('2026-12-21T13:30:00', TENV);
		assert.equal(egState().failures, 2);
		assert.equal(egState().nextSearchAt, T('2026-12-21T14:30:00'));
		await dexec('2026-12-21T14:30:00', TENV);
		assert.equal(egState().nextSearchAt, T('2026-12-21T14:30:00') + 24 * 3600 * 1000);
		// 一共搜尋 A 一次、B 三次，已完成的主題不重複花點數
		assert.deepEqual(tv.calls.map((c) => c.query), ['x', 'y', 'y', 'y']);
		gm.rule = null;
		await dexec('2026-12-22T14:30:00', TENV);
		assert.equal(tv.calls[4].query, 'y');
		assert.equal(egState().failures, 0);
		assert(egState().titles.length >= 2);
	},
	async '圖卡題材：Gemini 回覆無法解析時隔天再試，不每小時重花搜尋點數'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && [200, { candidates: [{ content: { parts: [{ text: '不是 JSON' }] } }] }];
		await dexec('2026-12-22T12:30:00', TENV);
		assert.equal(egState().nextSearchAt, T('2026-12-22T12:30:00') + 24 * 3600 * 1000);
		await dexec('2026-12-22T13:30:00', TENV);
		assert.equal(tv.calls.length, 1);
	},
	async '圖卡題材：同一篇文章的網址參數順序不同、多了 sms 或 #，只算一次；用過的下次也認得'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		tv.rule = () => ({
			results: [
				{ title: '文章', url: 'https://www.wra.gov.tw/epaper/Article_Detail.aspx?s=1171&n=30173', content: '內容一' },
				{ title: '同一篇', url: 'https://WWW.wra.gov.tw/epaper/Article_Detail.aspx?n=30173&s=1171&sms=9942#top', content: '內容二' },
				{ title: '另一篇', url: 'https://www.wra.gov.tw/epaper/Article_Detail.aspx?n=30173&s=1172', content: '內容三' },
			],
		});
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && { topics: [{ title: '題材', points: ['句子。', '句子。'], sources: [1] }] };
		await dexec(MON, TENV);
		assert(!research()[0].prompt.includes('內容二') && research()[0].prompt.includes('內容三'));
		await dexec('2026-12-22T12:30:00', TENV);
		assert(!research()[1].prompt.includes('內容一') && !research()[1].prompt.includes('內容二') && research()[1].prompt.includes('內容三'));
	},
	async '圖卡題材：搜尋到一半失敗時，關鍵字只往後移成功的行數，下次從同一個主題接著找'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：a1\n關鍵字：a2\n關鍵字：a3\n主題：B\n關鍵字：b1\n');
		tv.rule = (payload) => (payload.query === 'a2' ? [500, {}] : undefined);
		await dexec(MON, TENV);
		assert.deepEqual(tv.calls.map((c) => c.query), ['a1', 'a2']);
		assert.equal(egState().cursors.A, 1);
		assert.equal(egState().theme, '');
		assert.equal(research().length, 0);
		tv.rule = null;
		await dexec('2026-12-21T13:30:00', TENV);
		assert.deepEqual(tv.calls.slice(2).map((c) => c.query), ['a2', 'a3', 'b1']);
	},
	async '圖卡題材：題材移走後不再找同名的；紀錄檔壞掉時從 note.txt 補回用過的網址'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && { topics: [{ title: '北溝故宮', points: ['句子。', '句子。'], sources: [1] }] };
		await dexec(MON, TENV);
		assert.deepEqual(topicsIn(), ['A-北溝故宮']);
		fs.renameSync(`${EG()}/A-北溝故宮`, `${base}/_移走`);
		tv.rule = () => ({ results: [{ title: '別的網頁', url: 'https://other.gov.tw/1', content: '內容' }] });
		await dexec('2026-12-22T12:30:00', TENV);
		assert.equal(topicsIn().length, 0);
		assert(research()[1].prompt.includes('已經有的題材（不要重複）：北溝故宮'));
		// 紀錄檔壞掉：用過的網址從現有題材的「# 出處：」補回來
		fs.renameSync(`${base}/_移走`, `${EG()}/A-北溝故宮`);
		fs.writeFileSync(`${base}/.evergreen.json`, '{壞掉');
		tv.rule = null;
		await dexec('2026-12-23T12:30:00', TENV);
		assert(!research()[2].prompt.includes('example.gov.tw/x/1') && research()[2].prompt.includes('example.gov.tw/x/2'));
	},
	async '圖卡題材：題材存檔失敗時通知原因，不留下不完整的題材，也不說「沒有找到」'() {
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		const write = fs.writeFileSync;
		fs.writeFileSync = (file, ...rest) => {
			if (String(file).endsWith('note.txt.tmp')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
			return write(file, ...rest);
		};
		try {
			await dexec(MON, TENV);
		} finally {
			fs.writeFileSync = write;
		}
		assert.equal(topicsIn().length, 0);
		await dsync('2026-12-21T12:32:00', TENV);
		assert.equal(said(/圖卡題材存檔失敗.*\n- 霧峰|圖卡題材存檔失敗[\s\S]*ENOSPC/), 1);
		assert.equal(said(/沒有找到適合的圖卡題材/), 0);
	},
	async '圖卡題材：設定檔改好後再寫錯同樣的地方，會再通知'() {
		writeSettings('限定網站：gov.tw\n主題：A\n');
		await dexec(MON, TENV);
		await dsync('2026-12-21T12:32:00', TENV);
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n');
		await dexec('2026-12-21T13:30:00', TENV);
		writeSettings('限定網站：gov.tw\n主題：A\n');
		await dexec('2026-12-22T13:30:00', TENV);
		await dsync('2026-12-22T13:32:00', TENV);
		assert.equal(said(/主題「A」下面沒有「關鍵字：」/), 2);
	},
	async '圖卡題材：Tavily 拒絕搜尋要求（400）時通知檢查設定，隔天再試'() {
		writeSettings(OLD_SETTINGS);
		tv.rule = () => [400, { detail: { error: 'bad' } }];
		await dexec(MON, TENV);
		assert.equal(egState().nextSearchAt, T(MON) + 24 * 3600 * 1000);
		await dsync('2026-12-21T12:32:00', TENV);
		assert.equal(said(/Tavily 拒絕這次搜尋（HTTP 400）/), 1);
	},
	async '圖卡題材：Gemini 額度用完時暫停，不存題材'() {
		gm.rule = (prompt) => prompt.startsWith('題材類別：') && [429, { error: { message: 'quota' } }];
		writeSettings('限定網站：gov.tw\n主題：A\n關鍵字：x\n主題：B\n關鍵字：y\n');
		await dexec(MON, TENV);
		assert.equal(tv.calls.length, 1);
		assert.equal(topicsIn().length, 0);
		assert.equal(egState().nextSearchAt, T(MON) + 24 * 3600 * 1000);
	},
	async '圖卡題材：試跑、沒有 Tavily 金鑰、EVERGREEN_LOW=0 都不找，也不建立設定檔'() {
		await exec(MON, { ...TENV, DRY_RUN: 'true' });
		await dexec('2026-12-21T13:30:00', GENV);
		await dexec('2026-12-21T14:30:00', { ...TENV, EVERGREEN_LOW: '0' });
		assert.equal(tv.calls.length, 0);
		assert(!fs.existsSync(EG()));
		await assert.rejects(() => exec(MON, { ...TENV, EVERGREEN_LOW: '51' }), /EVERGREEN_LOW 必須是 0 到 50/);
	},
	async '圖卡題材：有 Tavily 金鑰但沒設定 Gemini 時通知一次'() {
		await dexec(MON, { TAVILY_API_KEY: 'tvly-test' });
		await dexec('2026-12-21T13:30:00', { TAVILY_API_KEY: 'tvly-test' });
		await dsync('2026-12-21T13:32:00', { TAVILY_API_KEY: 'tvly-test' });
		assert.equal(tv.calls.length, 0);
		assert.equal(said(/已填 \.env 的 TAVILY_API_KEY，但沒有設定 Gemini/), 1);
	},
	async '正式模式缺 token 會報錯'() {
		await assert.rejects(() => exec(MON, { META_PAGE_TOKEN: '' }));
	},
};
server.listen(0, '127.0.0.1', async () => {
	let bad = 0;
	const only = process.argv[2] || '';
	const shard = /^(\d+)\/(\d+)$/.exec(only);
	const chosen = Object.entries(tests).filter(([name], index) => (shard ? index % Number(shard[2]) === Number(shard[1]) - 1 : name.includes(only)));
	assert(chosen.length, `沒有符合「${only}」的測試`);
	for (const [name, t] of chosen) {
		base = fs.mkdtempSync(path.join(os.tmpdir(), 'social-'));
		fs.mkdirSync(base + '/已發布');
		writeProject(PROJECT);
		calls = [];
		rule = null;
		resetDiscord();
		gm = { calls: [], rule: null };
		tv = { calls: [], rule: null };
		convertRule = null;
		try {
			await t();
			console.log('PASS', name);
		} catch (e) {
			bad++;
			console.log('FAIL', name, '\n', e.stack.split('\n').slice(0, 6).join('\n'));
		}
		removeDir(base);
	}
	console.log(bad ? `${bad} failed` : 'all passed', `（${chosen.length} 項）`);
	server.close();
	process.exit(bad ? 1 : 0);
});
