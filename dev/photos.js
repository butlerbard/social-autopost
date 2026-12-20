// 把要轉檔的照片列成一張一筆，交給後面的方塊處理
return $input.first().json.convert.photos.map((photo) => ({ json: photo }));
