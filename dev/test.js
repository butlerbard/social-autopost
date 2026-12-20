// 用模擬的 Meta 伺服器測試 workflows/publish.json，不會連線到 Meta，也不會發文
// 用法：node dev/test.js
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
		const body = Buffer.concat(b),
			u = q.url.split('?')[0].replace('/v26.0/', ''),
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
	if (first[0].json.convert) items = await fakeConvert(await runNode('列出照片', env, input(first)), env, input);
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
const tests = {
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
	async '插隊：通過後排到最近沒有貼文的日子，不動原排程'() {
		put('A');
		put('B');
		await ready(['A', 'B']);
		await exec(MON);
		put('[插隊] X');
		await exec('2026-12-22T14:30:00');
		assert.equal(st('[插隊] X').schedule.date, '');
		approve('[插隊] X');
		await exec('2026-12-22T15:30:00');
		assert.equal(st('[插隊] X').schedule.date, '2026-12-23');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-23T12:30:00');
		assert(isDone('[插隊] X'));
		assert.equal(st('B').schedule.date, '2026-12-28');
	},
	async '插隊：避開已排好的日子，兩篇分兩天'() {
		put('A');
		put('[插隊] X');
		put('[插隊] Y');
		await ready(['A', '[插隊] X', '[插隊] Y'], '2026-12-21T08:30:00');
		await exec('2026-12-21T09:30:00');
		assert.equal(st('[插隊] X').schedule.date, '2026-12-22');
		assert.equal(st('[插隊] Y').schedule.date, '2026-12-23');
	},
	async '插隊：過期前沒有空檔時不發並說明'() {
		put('[插隊] X', { files: note('2026-12-22 18:00') });
		await ready(['[插隊] X'], '2026-12-22T14:30:00');
		const o = await exec('2026-12-22T15:30:00');
		assert.equal(row(o, '[插隊] X').狀態, '排不進去');
		await exec('2026-12-23T12:30:00');
		assert.equal(calls.length, 0);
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
		const names = ['[指定 1-5] A', '[指定 2027-02-30] B', '[插隊][指定 2027-01-05] C'];
		names.forEach((name) => put(name));
		const o = await exec(MON);
		for (const name of names) assert.match(row(o, name).說明, /標記有誤/);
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
		const names = ['[指定 2027-01-05 A', '[插隊 B', '[插隊] [指定 2027-01-05 C'];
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
		const bad = ['指定 2027-01-05] A', '插隊] B'];
		const good = ['指定席活動', '2027 [霧峰] 走讀', '不插隊運動'];
		[...bad, ...good].forEach((name) => put(name));
		const o = await exec(MON);
		for (const name of bad) assert.match(row(o, name).說明, /標記有誤/, name);
		for (const name of good) assert.equal(row(o, name).狀態, '待審核', name);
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
	async '正式模式缺 token 會報錯'() {
		await assert.rejects(() => exec(MON, { META_PAGE_TOKEN: '' }));
	},
};
server.listen(0, '127.0.0.1', async () => {
	let bad = 0;
	for (const [name, t] of Object.entries(tests)) {
		base = fs.mkdtempSync(path.join(os.tmpdir(), 'social-'));
		fs.mkdirSync(base + '/已發布');
		calls = [];
		rule = null;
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
	console.log(bad ? `${bad} failed` : 'all passed');
	server.close();
	process.exit(bad ? 1 : 0);
});
