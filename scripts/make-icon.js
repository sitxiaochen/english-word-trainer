'use strict';

// 将 assets/icon.png 包装为单条目 256x256 PNG 压缩的 icon.ico（Windows 应用图标）
const fs = require('fs');
const path = require('path');

const assets = path.join(__dirname, '..', 'assets');
const png = fs.readFileSync(path.join(assets, 'icon.png'));
const pngLen = png.length;

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(1, 4); // count

const entry = Buffer.alloc(16);
entry.writeUInt8(0, 0);   // width 256
entry.writeUInt8(0, 1);   // height 256
entry.writeUInt8(0, 2);   // palette
entry.writeUInt8(0, 3);   // reserved
entry.writeUInt16LE(1, 4); // planes
entry.writeUInt16LE(32, 6); // bit count
entry.writeUInt32LE(pngLen, 8);
entry.writeUInt32LE(22, 12);

fs.writeFileSync(path.join(assets, 'icon.ico'), Buffer.concat([header, entry, png]));
console.log('icon.ico generated (' + (22 + pngLen) + ' bytes)');
