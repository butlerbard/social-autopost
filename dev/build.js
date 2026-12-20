// 把 main.js、rows.js、remember.js 包進 n8n 流程檔
// 用法：node dev/build.js
const fs = require('fs');
const path = require('path');
const code = (f) => fs.readFileSync(`${__dirname}/${f}`, 'utf8').trimEnd();
const node = (id, name, type, typeVersion, position, parameters, extra = {}) => ({
	id,
	name,
	type: `n8n-nodes-base.${type}`,
	typeVersion,
	position,
	parameters,
	...extra,
});
const main = (name) => ({ main: [[{ node: name, type: 'main', index: 0 }]] });
const wf = {
	name: '社群自動發文（第一階段）',
	nodes: [
		node('a1', '每小時檢查', 'scheduleTrigger', 1.2, [0, 0], {
			rule: { interval: [{ field: 'hours', hoursInterval: 1, triggerAtMinute: 30 }] },
		}),
		node('a2', 'n8n 啟動時檢查', 'n8nTrigger', 1, [0, 200], { events: ['init'] }),
		node('a3', '手動執行', 'manualTrigger', 1, [0, 400], {}),
		node('b1', '檢查並發布', 'code', 2, [260, 200], {
			mode: 'runOnceForAllItems',
			language: 'javaScript',
			jsCode: code('main.js'),
		}),
		node('b2', '總覽有變動才繼續', 'code', 2, [520, 200], {
			mode: 'runOnceForAllItems',
			language: 'javaScript',
			jsCode: code('rows.js'),
		}),
		node('b3', '轉成 Excel', 'convertToFile', 1.1, [780, 200], {
			operation: 'xlsx',
			binaryPropertyName: 'data',
			options: { fileName: '總覽.xlsx', sheetName: '總覽' },
		}),
		node(
			'b4',
			'寫入總覽',
			'readWriteFile',
			1,
			[1040, 200],
			{ operation: 'write', fileName: '/files/materials/總覽.xlsx', dataPropertyName: 'data', options: {} },
			{ onError: 'continueRegularOutput' },
		),
		node('b5', '記住總覽內容', 'code', 2, [1300, 200], {
			mode: 'runOnceForAllItems',
			language: 'javaScript',
			jsCode: code('remember.js'),
		}),
	],
	connections: {
		每小時檢查: main('檢查並發布'),
		'n8n 啟動時檢查': main('檢查並發布'),
		手動執行: main('檢查並發布'),
		檢查並發布: main('總覽有變動才繼續'),
		總覽有變動才繼續: main('轉成 Excel'),
		'轉成 Excel': main('寫入總覽'),
		寫入總覽: main('記住總覽內容'),
	},
	settings: { executionOrder: 'v1', timezone: 'Asia/Taipei' },
	active: false,
};
fs.writeFileSync(
	path.join(__dirname, '../workflows/publish.json'),
	JSON.stringify(wf, null, '\t') + '\n',
	'utf8',
);
