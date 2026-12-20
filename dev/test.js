// 用模擬的 Meta 伺服器測試 workflows/publish.json，不會連線到 Meta，也不會發文
// 用法：node dev/test.js
const vm = require('vm'),
	fs = require('fs'),
	path = require('path'),
	http = require('http'),
	os = require('os'),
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
	statusAtPublish;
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
async function exec(time, env = {}, node = '檢查並發布', extra = {}) {
	const rfs = real('fs'),
		rhttp = real('http');
	const sfs = new Proxy(
		{},
		{
			get:
				(_, k) =>
				(...a) =>
					rfs[k](...a.map(map)),
		},
	);
	const ctx = vm.createContext({
		Buffer,
		setTimeout: (f) => setTimeout(f, 0),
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
		`Object.getPrototypeOf = () => ({}); Date.now = () => ${T(time)}; (async () => {${codeOf(node)}\n})()`,
		ctx,
	);
	return JSON.parse(JSON.stringify(out));
}
const old = T('2026-12-19T10:00:00') / 1000;
function put(name, { text = '測試文案 😀\n#標籤', photos = 1, files = {} } = {}) {
	const d = path.join(base, name);
	fs.mkdirSync(d, { recursive: true });
	if (text !== null) fs.writeFileSync(path.join(d, 'text.txt'), text);
	for (let i = 1; i <= photos; i++)
		fs.writeFileSync(path.join(d, `${i}.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xe0, i]));
	for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c);
	for (const f of fs.readdirSync(d)) fs.utimesSync(path.join(d, f), old, old);
	fs.utimesSync(d, old, old);
}
const st = (name, done) =>
	JSON.parse(fs.readFileSync(path.join(base, done ? '已發布' : '', name, 'status.json'), 'utf8'));
const cnt = (k) => calls.filter((c) => c.key === k).length;
const row = (o, name) => o[0].json.rows.find((r) => r.資料夾名稱 === name);
const FEED = 'POST PG/feed',
	PUB = 'POST IG/media_publish',
	MON = '2026-12-21T12:30:00';
const tests = {
	async '試跑不呼叫 API、不寫狀態'() {
		put('A');
		const o = await exec(MON, { DRY_RUN: '' });
		assert.equal(calls.length, 0);
		assert(!fs.existsSync(base + '/A/status.json'));
		assert.match(o[0].json.結果[0], /試跑.*A/);
	},
	async '時間未到不發、週日仍補發、下週一不重發'() {
		put('A');
		await exec('2026-12-21T12:29:00');
		assert.equal(calls.length, 0);
		await exec('2026-12-27T23:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(cnt(PUB), 1);
		assert(fs.existsSync(base + '/已發布/A/published.txt'));
		await exec('2026-12-28T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async '一週只發一篇，隔週接著發'() {
		put('A');
		put('B');
		await exec(MON);
		await exec('2026-12-22T09:30:00');
		assert.equal(cnt(FEED), 1);
		await exec('2026-12-28T12:30:00');
		assert.equal(cnt(FEED), 2);
		assert.equal(st('B', true).week, '2026-12-28');
	},
	async '多張照片：輪播、順序、中文文案、token'() {
		put('A', { photos: 10 });
		await exec(MON);
		assert.equal(cnt('POST PG/photos'), 10);
		const up = calls
			.filter((c) => c.key === 'POST PG/photos')
			.map((c) => c.body.split('\r\n\r\n')[2].charCodeAt(4));
		assert.deepEqual(up, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		const feed = calls.find((c) => c.key === FEED);
		assert(feed.utf.includes('測試文案 😀\n#標籤'));
		assert(feed.utf.includes('attached_media[9]'));
		assert.equal(calls.filter((c) => c.key === 'POST IG/media' && c.utf.includes('CAROUSEL')).length, 1);
		assert(calls.every((c) => c.auth === 'Bearer TK'));
	},
	async 'IG 照片檢查失敗時 FB 也不發，最多試 5 次'() {
		put('A');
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
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON);
		assert.equal(st('A').fb.state, 'done');
		rule = null;
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(cnt(PUB), 2);
		assert(fs.existsSync(base + '/已發布/A'));
	},
	async 'FB 失敗只補 FB'() {
		put('A');
		rule = (k) => k === FEED && [400, { error: { message: 'x', code: 100 } }];
		await exec(MON);
		rule = null;
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 2);
		assert.equal(cnt(PUB), 1);
		assert(fs.existsSync(base + '/已發布/A'));
	},
	async '發布時斷線：結果不明，不自動重發也不換下一篇'() {
		put('A');
		put('B');
		rule = (k) => k === FEED && 'drop';
		await exec(MON);
		rule = null;
		const o = await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
		assert.equal(row(o, 'A').狀態, '需人工確認');
		await exec('2026-12-28T12:30:00');
		assert.equal(st('B', true).fb.state, 'done');
	},
	async 補發失敗跨週不補() {
		put('A');
		rule = (k) => k === PUB && [400, { error: { message: 'x', code: 9 } }];
		await exec(MON);
		rule = null;
		const o = await exec('2026-12-28T12:30:00');
		assert.equal(cnt(PUB), 1);
		assert.match(row(o, 'A').狀態, /逾期/);
	},
	async 送出前先寫入發布中() {
		put('A');
		rule = (k) => {
			if (k === FEED) statusAtPublish = st('A').fb.state;
		};
		await exec(MON);
		assert.equal(statusAtPublish, 'publishing');
	},
	async 有問題的素材跳過並寫明原因() {
		put('A', { text: null });
		put('B', { files: { 'x.heic': '1' } });
		put('C', { photos: 11 });
		put('D', { photos: 0, files: { 'a.jpg': 'PNG!' } });
		put('E', { text: Buffer.from([0xa4, 0xa4, 0xa4]) });
		put('F');
		const o = await exec(MON);
		for (const k of 'ABCDE') {
			assert.equal(row(o, k).狀態, '素材有問題');
		}
		assert(fs.existsSync(base + '/已發布/F'));
	},
	async 剛放入的素材先等待() {
		put('A');
		const t = T(MON) / 1000 - 60;
		fs.utimesSync(base + '/A', t, t);
		await exec(MON);
		assert.equal(calls.length, 0);
		await exec('2026-12-21T13:30:00');
		assert.equal(cnt(FEED), 1);
	},
	async 'status.json 損壞不發布'() {
		put('A', { files: { 'status.json': '{' } });
		const o = await exec(MON);
		assert.equal(calls.length, 0);
		assert.equal(row(o, 'A').狀態, '需人工確認');
	},
	async 兩次檢查同時執行只發一次() {
		put('A');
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
		fs.writeFileSync(base + '/.lock', String(T('2026-12-21T12:20:00')));
		await exec(MON);
		assert.equal(cnt(FEED), 0);
		await exec('2026-12-21T12:41:00');
		assert.equal(cnt(FEED), 1);
	},
	async '回應沒有貼文 ID 時停下確認'() {
		for (const k0 of [FEED, PUB]) {
			put(k0 === FEED ? 'A' : 'B');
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
		rule = (k) => k === 'POST IG/media' && [400, { error: { message: 'bad', code: 36003 } }];
		for (let i = 13; i < 20; i++) await exec(`2026-12-21T${i}:30:00`);
		assert.equal(st('A').attempts, 5);
		rule = null;
		await exec('2026-12-28T12:30:00');
		assert.equal(st('B', true).week, '2026-12-28');
		assert.equal(cnt(FEED), 1);
		const s = st('A');
		s.attempts = 0;
		fs.writeFileSync(base + '/A/status.json', JSON.stringify(s));
		await exec('2027-01-04T12:30:00');
		assert.equal(st('A', true).fb.state, 'done');
	},
	async 覆寫照片後先等待() {
		put('A');
		const x = T(MON) / 1000 - 60;
		fs.utimesSync(base + '/A/1.jpg', x, x);
		await exec(MON);
		assert.equal(calls.length, 0);
	},
	async 'status.json 異常只停下該篇'() {
		['null', '[]', '{}', '{"fb":{"state":"x"},"ig":{"state":"done"}}'].forEach((c, i) =>
			put('A' + i, { files: { 'status.json': c } }),
		);
		put('B');
		const o = await exec(MON);
		for (let i = 0; i < 4; i++) assert.equal(row(o, 'A' + i).狀態, '需人工確認');
		assert(fs.existsSync(base + '/已發布/B'));
		assert.equal(cnt(FEED), 1);
	},
	async 'text.txt 無法讀取只停下該篇'() {
		put('A', { text: null });
		fs.mkdirSync(base + '/A/text.txt');
		put('B');
		await exec(MON);
		assert(fs.existsSync(base + '/已發布/B'));
	},
	async 舊鎖過期時同時執行只發一次() {
		put('A');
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
		try {
			await t();
			console.log('PASS', name);
		} catch (e) {
			bad++;
			console.log('FAIL', name, '\n', e.stack.split('\n').slice(0, 6).join('\n'));
		}
		fs.rmSync(base, { recursive: true, force: true });
	}
	console.log(bad ? `${bad} failed` : 'all passed');
	server.close();
	process.exit(bad ? 1 : 0);
});
