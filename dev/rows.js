// 內容沒有變動時不輸出資料，後面的 Excel 步驟就不會執行
const { updateOverview, rows } = $input.first().json;
return updateOverview ? rows.map((row) => ({ json: row })) : [];
