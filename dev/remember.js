// Excel 寫入成功才記住這次的內容；若檔案正開著而寫入失敗，下次檢查會再試
const fs = require('fs');

if ($input.first().json.error) {
	return [{ json: { 總覽: '總覽.xlsx 無法寫入（可能正開著），下次檢查再更新' } }];
}
const { rows } = $('檢查並發布').first().json;
fs.writeFileSync('/files/materials/.overview-cache.json', JSON.stringify(rows), 'utf8');
return [{ json: { 總覽: '總覽.xlsx 已更新' } }];
